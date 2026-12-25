import test from 'node:test';
import assert from 'node:assert/strict';
import type { ServicePresentation, ServiceTrust } from '@ec-clinical/platform-identity/enterprise';
import type { RunCommandMessage } from '../src/command-outbox-store.js';
import {
  createRunCommandProcessor,
  type RunCommandProcessorOptions,
  type RunCommandProcessorPorts,
} from '../src/run-command/run-command-processor.js';
import {
  BIND_KNOWLEDGE_KIND,
  createBindKnowledgeHandler,
  decodeBindCommand,
  encodeBindCommand,
  failClosedDeadBindCommands,
  type BindAttempt,
  type BindApplyResult,
  type BindKnowledgePayload,
  type BindKnowledgeHandlerPorts,
  type BindKnowledgeSweepPorts,
} from '../src/run-command/bind-knowledge-handler.js';
import type { RunKnowledgeBindingRequest, RunKnowledgeBindingResult } from '../src/service.js';

const now = '2026-01-01T00:00:10.000Z';

/** 能通过身份内核的最小服务认证器；测试只按用例覆盖关心的字段。 */
const validPresentation: ServicePresentation = {
  subjectService: 'control-plane',
  audience: 'knowledge-service',
  keyId: 'key-1',
  purposes: [BIND_KNOWLEDGE_KIND],
  notBefore: '2026-01-01T00:00:00.000Z',
  notAfter: '2026-01-02T00:00:00.000Z',
  delegation: { subject: 'operator-1', kind: 'operator' },
};

/** 与认证器配套的信任配置：上游、受众、用途三者对齐即接受。 */
const validTrust: ServiceTrust = {
  trustedUpstreams: ['control-plane'],
  audience: 'knowledge-service',
  acceptedPurposes: [BIND_KNOWLEDGE_KIND],
};

/** 一份绑定结果的固定形状；测试只断言它在端口间原样传递。 */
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
    // C-48：入队侧强制必填，夹具统一带租户；缺租户路径由显式用例单独覆盖。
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

/** 把 encode 结果铺成一条消息；测试只改关心的列（默认为已认领形态，处理器收到的正是它）。 */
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

/** 正文与消息一次成型；两个 overrides 分别作用于正文与消息列。 */
function messageOf(
  payloadOverrides: Partial<BindKnowledgePayload> = {},
  messageOverrides: Partial<RunCommandMessage> = {},
): RunCommandMessage {
  return claimedMessage(encodeBindCommand(bindPayload(payloadOverrides)), messageOverrides);
}

/** 处理器假端口：身份与绑定尝试按用例注入，并记录 bind/写回/关闭/审计的完整调用。 */
class FakeHandlerPorts implements BindKnowledgeHandlerPorts {
  readonly bindRequests: RunKnowledgeBindingRequest[] = [];
  readonly applied: { runId: string; expectedRevision: number; binding: RunKnowledgeBindingResult }[] = [];
  readonly failedRuns: { runId: string; code: string; expectedRevision: number }[] = [];
  readonly events: Record<string, unknown>[] = [];
  applyResult: BindApplyResult = 'APPLIED';
  presentationOverride: ServicePresentation | undefined = validPresentation;
  trustOverride: ServiceTrust = validTrust;
  attempts: BindAttempt[] = [];

  bind(request: RunKnowledgeBindingRequest): BindAttempt {
    this.bindRequests.push(request);
    const attempt = this.attempts.shift();
    if (attempt === undefined) throw new Error('no bind attempt configured');
    return attempt;
  }

  presentation(): ServicePresentation | undefined {
    return this.presentationOverride;
  }

  trust(): ServiceTrust {
    return this.trustOverride;
  }

  purpose(): string {
    return BIND_KNOWLEDGE_KIND;
  }

  applyBinding(runId: string, expectedRevision: number, binding: RunKnowledgeBindingResult): BindApplyResult {
    this.applied.push({ runId, expectedRevision, binding });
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

/** 失败关闭清理的假端口：死信命令与 Run 状态按用例注入，记录关闭与审计调用。 */
class FakeSweepPorts implements BindKnowledgeSweepPorts {
  readonly failedRuns: { runId: string; code: string; expectedRevision: number }[] = [];
  readonly events: Record<string, unknown>[] = [];

  constructor(
    private readonly dead: RunCommandMessage[],
    private readonly runs: Map<string, { state: string; revision: number }>,
  ) {}

  deadBindCommands(limit: number): RunCommandMessage[] {
    return this.dead.slice(0, limit);
  }

  runStateAndRevision(runId: string): { state: string; revision: number } | undefined {
    return this.runs.get(runId);
  }

  failRun(runId: string, code: string, expectedRevision: number): void {
    this.failedRuns.push({ runId, code, expectedRevision });
  }

  audit(event: Record<string, unknown>): void {
    this.events.push(event);
  }
}

/** 处理器侧的内存假端口：单条命令按发件箱状态机推进，够跑一遍 tick。 */
class SingleCommandProcessorPorts implements RunCommandProcessorPorts {
  state: 'PENDING' | 'CLAIMED' | 'DONE' = 'PENDING';
  claimedEpoch = 0;
  acked = false;

  constructor(private readonly message: RunCommandMessage) {}

  due(at: string, limit: number): RunCommandMessage[] {
    return this.state === 'PENDING' && this.message.nextAttemptAt <= at ? [this.message].slice(0, limit) : [];
  }

  claim(messageId: string, claimedBy: string, at: string, leaseMs: number): RunCommandMessage | undefined {
    if (this.state !== 'PENDING' || messageId !== this.message.messageId) return undefined;
    this.state = 'CLAIMED';
    this.claimedEpoch += 1;
    return {
      ...this.message,
      state: 'CLAIMED',
      attempts: this.message.attempts + 1,
      claimEpoch: this.claimedEpoch,
      claimedBy,
      claimExpiresAt: new Date(Date.parse(at) + leaseMs).toISOString(),
    };
  }

  ack(messageId: string, claimEpoch: number): boolean {
    if (this.state !== 'CLAIMED' || this.claimedEpoch !== claimEpoch || messageId !== this.message.messageId) {
      return false;
    }
    this.state = 'DONE';
    this.acked = true;
    return true;
  }

  retry(): 'PENDING' | 'DEAD' | false {
    return false;
  }

  reclaimExpired(): number {
    return 0;
  }
}

/** 固定参数的处理器选项；退避与租约用默认值即可。 */
function optionsOf(overrides: Partial<RunCommandProcessorOptions> = {}): RunCommandProcessorOptions {
  return {
    workerId: 'worker-1',
    leaseMs: 30_000,
    maxAttempts: 2,
    batchSize: 10,
    backoffMs: () => 0,
    ...overrides,
  };
}

test('encode 产出规范化正文与 sha256 摘要，decode 还原同一正文', () => {
  const payload = bindPayload();
  const encoded = encodeBindCommand(payload);
  assert.equal(encoded.payloadVersion, 1);
  assert.match(encoded.payloadDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual(decodeBindCommand(claimedMessage(encoded)), payload);
});

test('schema 或 kind 不符抛 RUN_COMMAND_FORMAT_INVALID', () => {
  const wrongSchema = bindPayload({ schema: 'dsh.run-command/2' as unknown as 'dsh.run-command/1' });
  const wrongKind = bindPayload({ kind: 'run.cancel' as unknown as 'run.bind-knowledge' });
  assert.throws(() => decodeBindCommand(claimedMessage(encodeBindCommand(wrongSchema))), /RUN_COMMAND_FORMAT_INVALID/);
  assert.throws(() => decodeBindCommand(claimedMessage(encodeBindCommand(wrongKind))), /RUN_COMMAND_FORMAT_INVALID/);
});

test('bound 落为 DONE 并把 expectedRevision 交给 applyBinding', async () => {
  const ports = new FakeHandlerPorts();
  ports.attempts = [{ kind: 'bound', binding: validBinding }];
  const outcome = await createBindKnowledgeHandler(ports)(messageOf());
  assert.equal(outcome, 'DONE');
  assert.deepEqual(ports.applied, [{ runId: 'run-1', expectedRevision: 7, binding: validBinding }]);
  assert.equal(ports.events[0].event, 'RUN_KNOWLEDGE_BINDING_APPLIED');
});

test('绑定服务不可用返回重试并带 lastError', async () => {
  const ports = new FakeHandlerPorts();
  ports.attempts = [{ kind: 'unavailable', detail: 'KNOWLEDGE_HTTP_TIMEOUT' }];
  const outcome = await createBindKnowledgeHandler(ports)(messageOf());
  assert.deepEqual(outcome, {
    retry: { nextAttemptAt: '2026-01-01T00:00:11.000Z', lastError: 'KNOWLEDGE_HTTP_TIMEOUT' },
  });
});

test('绑定结果无效把拒绝码透传给 failRun 并审计失败关闭', async () => {
  const ports = new FakeHandlerPorts();
  ports.attempts = [{ kind: 'invalid', code: 'BIND_SCOPE_MISMATCH' }];
  const outcome = await createBindKnowledgeHandler(ports)(messageOf());
  assert.equal(outcome, 'DONE');
  assert.deepEqual(ports.failedRuns, [{ runId: 'run-1', code: 'BIND_SCOPE_MISMATCH', expectedRevision: 7 }]);
  assert.equal(ports.events[0].event, 'RUN_KNOWLEDGE_BINDING_FAILED_CLOSED');
  assert.equal(ports.applied.length, 0);
});

test('无效结果的码全空白时回退 RUN_KNOWLEDGE_BINDING_INVALID', async () => {
  const ports = new FakeHandlerPorts();
  ports.attempts = [{ kind: 'invalid', code: '   ' }];
  const outcome = await createBindKnowledgeHandler(ports)(messageOf());
  assert.equal(outcome, 'DONE');
  assert.deepEqual(ports.failedRuns, [
    { runId: 'run-1', code: 'RUN_KNOWLEDGE_BINDING_INVALID', expectedRevision: 7 },
  ]);
});

test('无服务认证器返回重试且不调用绑定', async () => {
  const ports = new FakeHandlerPorts();
  ports.presentationOverride = undefined;
  ports.attempts = [{ kind: 'bound', binding: validBinding }];
  const outcome = await createBindKnowledgeHandler(ports)(messageOf());
  assert.deepEqual(outcome, {
    retry: {
      nextAttemptAt: '2026-01-01T00:00:11.000Z',
      lastError: 'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE',
    },
  });
  assert.equal(ports.bindRequests.length, 0);
});

test('受众不符被身份内核拒绝为重试且不调用绑定', async () => {
  const ports = new FakeHandlerPorts();
  ports.presentationOverride = { ...validPresentation, audience: 'other-audience' };
  ports.attempts = [{ kind: 'bound', binding: validBinding }];
  const outcome = await createBindKnowledgeHandler(ports)(messageOf());
  assert.deepEqual(outcome, {
    retry: { nextAttemptAt: '2026-01-01T00:00:11.000Z', lastError: 'SERVICE_AUDIENCE_MISMATCH' },
  });
  assert.equal(ports.bindRequests.length, 0);
});

test('摘要不符判死并审计拒收，不触碰绑定与 Run', async () => {
  const ports = new FakeHandlerPorts();
  ports.attempts = [{ kind: 'bound', binding: validBinding }];
  const message = messageOf({}, { payloadDigest: 'f'.repeat(64) });
  const outcome = await createBindKnowledgeHandler(ports)(message);
  assert.equal(outcome, 'DEAD');
  assert.equal(ports.bindRequests.length, 0);
  assert.equal(ports.failedRuns.length, 0);
  assert.deepEqual(ports.events[0], {
    event: 'RUN_COMMAND_REJECTED',
    messageId: 'm-1',
    runId: 'run-1',
    code: 'RUN_COMMAND_FORMAT_INVALID',
  });
});

test('同一命令重复投递两次都 DONE 且幂等键一致', async () => {
  const ports = new FakeHandlerPorts();
  ports.attempts = [
    { kind: 'bound', binding: validBinding },
    { kind: 'bound', binding: validBinding },
  ];
  const handler = createBindKnowledgeHandler(ports);
  const message = messageOf();
  assert.equal(await handler(message), 'DONE');
  assert.equal(await handler(message), 'DONE');
  assert.deepEqual(ports.bindRequests.map((request) => request.idempotencyKey), ['idem-1', 'idem-1']);
  assert.equal(ports.applied.length, 2);
});

test('失败关闭把仍 QUEUED 的 Run 结为服务不可用', async () => {
  const dead = messageOf({}, { state: 'DEAD' });
  const ports = new FakeSweepPorts([dead], new Map([['run-1', { state: 'QUEUED', revision: 9 }]]));
  assert.equal(await failClosedDeadBindCommands(ports, 10), 1);
  assert.deepEqual(ports.failedRuns, [
    { runId: 'run-1', code: 'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE', expectedRevision: 9 },
  ]);
  assert.equal(ports.events[0].event, 'RUN_KNOWLEDGE_BINDING_DEAD_LETTERED');
});

test('已不是 QUEUED 或已不存在的 Run 在失败关闭中被跳过', async () => {
  const deadFailed = messageOf({ runId: 'run-1' }, { messageId: 'm-1', state: 'DEAD' });
  const deadMissing = messageOf({ runId: 'run-2' }, { messageId: 'm-2', state: 'DEAD' });
  const ports = new FakeSweepPorts(
    [deadFailed, deadMissing],
    new Map([['run-1', { state: 'FAILED', revision: 9 }]]),
  );
  assert.equal(await failClosedDeadBindCommands(ports, 10), 0);
  assert.equal(ports.failedRuns.length, 0);
  assert.equal(ports.events.length, 0);
});

test('与命令处理器串跑：入队命令经一次 tick 落为 DONE', async () => {
  const ports = new FakeHandlerPorts();
  ports.attempts = [{ kind: 'bound', binding: validBinding }];
  const pending = claimedMessage(encodeBindCommand(bindPayload()), {
    state: 'PENDING',
    attempts: 0,
    nextAttemptAt: now,
    claimedBy: null,
    claimExpiresAt: null,
    claimEpoch: 0,
  });
  const store = new SingleCommandProcessorPorts(pending);
  const processor = createRunCommandProcessor(store, optionsOf());
  processor.register(BIND_KNOWLEDGE_KIND, createBindKnowledgeHandler(ports));
  assert.deepEqual(await processor.tick(now), { reclaimed: 0, claimed: 1, done: 1, retried: 0, dead: 0 });
  assert.equal(store.state, 'DONE');
  assert.equal(store.acked, true);
  assert.deepEqual(ports.applied, [{ runId: 'run-1', expectedRevision: 7, binding: validBinding }]);
});
