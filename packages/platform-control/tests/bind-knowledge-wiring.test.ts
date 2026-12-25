import test from 'node:test';
import assert from 'node:assert/strict';
import type { RunCommandMessage } from '../src/command-outbox-store.js';
import {
  BIND_KNOWLEDGE_KIND,
  createBindKnowledgeHandler,
  encodeBindCommand,
  type BindAttempt,
  type BindKnowledgePayload,
} from '../src/run-command/bind-knowledge-handler.js';
import {
  BIND_PURPOSE,
  createBindKnowledgeHandlerPorts,
  createBindSweepPorts,
  type BindKnowledgeWiringDeps,
} from '../src/run-command/bind-knowledge-wiring.js';
import type { RunKnowledgeBindingRequest, RunKnowledgeBindingResult } from '../src/service.js';

const now = '2026-01-01T00:00:10.000Z';

/** 一份绑定结果的固定形状；测试只改关心的字段。 */
const validBinding: RunKnowledgeBindingResult = {
  bindId: 'bind-1',
  bindDigest: 'sha256:bind-1',
  bindingEpoch: 3,
  snapshotDigest: 'sha256:snap-1',
  total: 2,
  issuedAt: now,
  validUntil: '2026-01-02T00:00:00.000Z',
  pluginId: 'plugin-1',
};

/** 一条绑定命令正文；测试只改关心的字段。 */
function bindPayload(overrides: Partial<BindKnowledgePayload> = {}): BindKnowledgePayload {
  return {
    schema: 'dsh.run-command/1',
    kind: 'run.bind-knowledge',
    runId: 'run-1',
    expectedRevision: 7,
    // C-48：入队侧强制必填，夹具统一带租户。
    tenantId: 'org-1',
    request: {
      idempotencyKey: 'idem-1',
      appId: 'app-1',
      appVersion: '1.0.0',
      releaseDigest: 'sha256:release-1',
      pluginId: 'plugin-1',
      projectId: 'proj-1',
      scope: { orgId: 'org-1' },
      actorId: 'actor-1',
    },
    ...overrides,
  };
}

/** 把 encode 结果铺成一条已认领消息（处理器收到的正是这个形态）。 */
function claimedMessage(
  encoded: { payload: string; payloadDigest: string; payloadVersion: number },
  overrides: Partial<RunCommandMessage> = {},
): RunCommandMessage {
  return {
    messageId: 'm-1',
    kind: BIND_KNOWLEDGE_KIND,
    runId: 'run-1',
    idempotencyKey: 'idem-1',
    payloadVersion: encoded.payloadVersion,
    payloadDigest: encoded.payloadDigest,
    payload: encoded.payload,
    state: 'CLAIMED',
    attempts: 1,
    nextAttemptAt: now,
    claimedBy: 'worker-1',
    claimExpiresAt: '2026-01-01T00:00:40.000Z',
    claimEpoch: 1,
    lastError: null,
    expectedRevision: 7,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/** 记录调用的假部署依赖；bind 尝试、写回结果与身份配置按用例注入。 */
class FakeDeps implements BindKnowledgeWiringDeps {
  readonly bindRequests: RunKnowledgeBindingRequest[] = [];
  readonly applied: { runId: string; binding: RunKnowledgeBindingResult }[] = [];
  readonly failedRuns: { runId: string; code: string; expectedRevision: number }[] = [];
  readonly events: Record<string, unknown>[] = [];
  attempts: BindAttempt[] = [];
  applyResult: 'APPLIED' | 'SAME' | 'CONFLICT' = 'APPLIED';
  serviceIdentity:
    | {
        subjectService: string;
        audience: string;
        keyId: string;
        delegation?: { subject: string; kind: 'operator' | 'service' };
      }
    | undefined = {
    subjectService: 'control-plane',
    audience: 'knowledge-service',
    keyId: 'key-1',
    delegation: { subject: 'operator-1', kind: 'operator' },
  };

  bind(request: RunKnowledgeBindingRequest): BindAttempt {
    this.bindRequests.push(request);
    const attempt = this.attempts.shift();
    if (attempt === undefined) throw new Error('no bind attempt configured');
    return attempt;
  }

  apply(runId: string, binding: RunKnowledgeBindingResult): 'APPLIED' | 'SAME' | 'CONFLICT' {
    this.applied.push({ runId, binding });
    return this.applyResult;
  }

  failRun(runId: string, code: string, expectedRevision: number): void {
    this.failedRuns.push({ runId, code, expectedRevision });
  }

  audit(event: Record<string, unknown>): void {
    this.events.push(event);
  }

  backoffMs(): number {
    return 1000;
  }

  now(): string {
    return now;
  }
}

test('身份合法时 bind 被调用且绑定写回端口、purpose 映射为知识绑定', async () => {
  const deps = new FakeDeps();
  const ports = createBindKnowledgeHandlerPorts(deps);
  assert.equal(ports.purpose(), BIND_PURPOSE);
  deps.attempts = [{ kind: 'bound', binding: validBinding }];
  const outcome = await createBindKnowledgeHandler(ports)(claimedMessage(encodeBindCommand(bindPayload())));
  assert.equal(outcome, 'DONE');
  assert.equal(deps.bindRequests.length, 1);
  assert.deepEqual(deps.applied, [{ runId: 'run-1', binding: validBinding }]);
  assert.equal(deps.events[0].event, 'RUN_KNOWLEDGE_BINDING_APPLIED');
});

test('无服务身份时不调 bind 并按服务不可用重试', async () => {
  const deps = new FakeDeps();
  deps.serviceIdentity = undefined;
  deps.attempts = [{ kind: 'bound', binding: validBinding }];
  const outcome = await createBindKnowledgeHandler(createBindKnowledgeHandlerPorts(deps))(
    claimedMessage(encodeBindCommand(bindPayload())),
  );
  assert.deepEqual(outcome, {
    retry: { nextAttemptAt: '2026-01-01T00:00:11.000Z', lastError: 'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE' },
  });
  assert.equal(deps.bindRequests.length, 0);
});

test('身份缺 delegation 时内核拒绝为重试且不调 bind', async () => {
  const deps = new FakeDeps();
  deps.serviceIdentity = { subjectService: 'control-plane', audience: 'knowledge-service', keyId: 'key-1' };
  deps.attempts = [{ kind: 'bound', binding: validBinding }];
  const outcome = await createBindKnowledgeHandler(createBindKnowledgeHandlerPorts(deps))(
    claimedMessage(encodeBindCommand(bindPayload())),
  );
  assert.deepEqual(outcome, {
    retry: { nextAttemptAt: '2026-01-01T00:00:11.000Z', lastError: 'SERVICE_DELEGATION_SUBJECT_MISSING' },
  });
  assert.equal(deps.bindRequests.length, 0);
});

test('invalid 的拒绝码透传到 failRun', async () => {
  const deps = new FakeDeps();
  deps.attempts = [{ kind: 'invalid', code: 'BIND_SCOPE_MISMATCH' }];
  const outcome = await createBindKnowledgeHandler(createBindKnowledgeHandlerPorts(deps))(
    claimedMessage(encodeBindCommand(bindPayload())),
  );
  assert.equal(outcome, 'DONE');
  assert.deepEqual(deps.failedRuns, [{ runId: 'run-1', code: 'BIND_SCOPE_MISMATCH', expectedRevision: 7 }]);
});

test('SAME 写回折算为内核 APPLIED', async () => {
  const deps = new FakeDeps();
  deps.applyResult = 'SAME';
  deps.attempts = [{ kind: 'bound', binding: validBinding }];
  const outcome = await createBindKnowledgeHandler(createBindKnowledgeHandlerPorts(deps))(
    claimedMessage(encodeBindCommand(bindPayload())),
  );
  assert.equal(outcome, 'DONE');
  assert.equal(deps.events[0].applyResult, 'APPLIED');
});

test('sweep 端口原样透传', () => {
  const dead = claimedMessage(encodeBindCommand(bindPayload()), { state: 'DEAD' });
  const limits: number[] = [];
  const ports = createBindSweepPorts({
    deadBindCommands(limit) {
      limits.push(limit);
      return [dead];
    },
    runStateAndRevision: (runId) => (runId === 'run-1' ? { state: 'QUEUED', revision: 7 } : undefined),
    failRun: () => {},
    audit: () => {},
  });
  assert.equal(ports.deadBindCommands(5).length, 1);
  assert.deepEqual(limits, [5]);
  assert.deepEqual(ports.runStateAndRevision('run-1'), { state: 'QUEUED', revision: 7 });
  assert.equal(ports.runStateAndRevision('run-x'), undefined);
});
