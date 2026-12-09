/** ADR-0005 D2 / T04：学习个案捕获——FAILED/UNKNOWN 终态先持久入队（受限键集合，只有标识与摘要），
 *  泵投递给 sink（幂等、退避重试、死信 PAYLOAD_SHAPE_INVALID、人工重放 + 审计）；
 *  SUCCEEDED/CANCELLED/无知识插件不入队；知识投递失败永不改业务 Run 状态。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformControlService, type KnowledgeCaptureEvent, type RunExecutor, type RunOutcome } from '../src/service.js';
import { configureControlService } from '../src/bootstrap.js';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { createApprovedAbstractionChecker, type SafeSeed } from '@ec-clinical/platform-knowledge/safety';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:outbox', kind: 'operator', orgId: 'acme', region: 'eu' };
const supervisor: Principal = { actorId: 'service:outbox', kind: 'service' };

const validatorPrincipal = { actorId: 'exec:control-suite', kind: 'validator' as const };
const outcomeOf = (status: RunOutcome['status']): RunOutcome =>
  status === 'succeeded'
    ? ({ status, exitProven: true, cleanedUp: true, finishReason: 'completed', descendantsDone: true, consumedThrough: 1 } as RunOutcome)
    : ({ status, error: 'WORKER_FAILED', exitProven: true, cleanedUp: true });

class OutcomeExecutor implements RunExecutor {
  readonly kind = 'outcome';
  constructor(private readonly outcome: RunOutcome) {}
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return {
      launchId: input.launchId ?? 'launch-outbox',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(this.outcome),
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

/** cancel() 触发时才以 cancelled 结局收尾的执行器（结局立即兑现的运行等不到取消）。 */
class CancellableExecutor implements RunExecutor {
  readonly kind = 'outcome';
  private settle?: (outcome: RunOutcome) => void;
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    const outcome = new Promise<RunOutcome>((resolve) => {
      this.settle = resolve;
    });
    return { launchId: input.launchId ?? 'launch-outbox', fencingToken: input.fencingToken ?? 1, outcome };
  }
  async cancel(): Promise<boolean> {
    this.settle?.({ status: 'cancelled', exitProven: true, cleanedUp: true });
    return true;
  }
}

const waitFor = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not reach a terminal state');
};

/** 声明知识域的合成应用（与 run-learning-binding 同形夹具）。 */
function knowledgeDraft(id = 'kn-app'): ReturnType<typeof draft> {
  const base = draft(id);
  return { ...base, descriptor: { ...base.descriptor, knowledgePluginId: 'kn-p' } };
}

const safeSeed = (id: string): SafeSeed => ({
  knowledgeId: id,
  topics: ['row-logic'],
  cardMeta: null,
  abstraction: {
    applicability: ['Run learning case synthetic fixture'],
    method: 'Mark each synthetic duplicate member by an explicit key without filtering other rows.',
    validationStrategy: 'narrow claim',
    limitations: ['Synthetic only; not a clinical claim.'],
    syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }],
    version: '1.0.0',
  },
});

interface Ctx {
  root: string;
  dbPath: string;
  service: PlatformControlService;
  knowledge: KnowledgeService;
}

const setup = async (outcome: RunOutcome, options: { sink?: boolean } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-learning-'));
  const knowledgePath = join(root, 'platform', 'knowledge.sqlite');
  const knowledge = new KnowledgeService(knowledgePath, {
    safetyChecker: createApprovedAbstractionChecker([{
      abstraction: safeSeed('acme.method').abstraction,
      topics: safeSeed('acme.method').topics,
    }]),
  });
  const context = { pluginId: 'kn-p', orgId: 'acme', region: 'eu' };
  const captured = knowledge.capture(context, safeSeed('acme.method'));
  knowledge.registerValidator('kn-p', {
    id: 'suite-acme', version: '1', knowledgeIds: ['acme.method'],
    coverage: [{ knowledgeId: 'acme.method', candidateDigest: captured.contentDigest, claims: [...(captured.claims ?? [])] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  await knowledge.validate(context, 'acme.method', captured.revision, 'suite-acme', validatorPrincipal);
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor(outcome), undefined, {
    requireArtifacts: false,
  });
  configureControlService(service, {
    knowledgeStorePath: knowledgePath,
    knowledgeScope: { mode: 'enterprise', orgId: 'acme', region: 'eu' },
  });
  service.registerApp(knowledgeDraft(), operator);
  service.registerApp(draft('plain-app'), operator);
  service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator);
  service.setDefaultRelease('plain-app', '1.0.0', { expectedRevision: null }, operator);
  const dbPath = join(root, 'control.sqlite');
  return { root, dbPath, service, knowledge };
};

const teardown = async (ctx: Ctx) => {
  ctx.service.close();
  ctx.knowledge.close();
  await rm(ctx.root, { recursive: true, force: true });
};

/** 每次用独立 Work：同一 Work 同时最多一个非终态 Run。 */
const terminalRun = async (service: PlatformControlService, appId = 'kn-app'): Promise<string> => {
  const work = service.createWork({ projectId: 'SYN-001', appId, appVersion: '1.0.0', title: '学习个案' }, operator);
  const run = service.createWorkRun(work.workId, {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  await waitFor(service, run.runId);
  return run.runId;
};

const rowsIn = (dbPath: string): Array<Record<string, unknown>> => {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare('SELECT * FROM knowledge_capture_outbox ORDER BY created_at').all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
};

test('FAILED 且绑定知识的运行终态恰好入队一行；payload 只有标识与摘要（键集合与值形态受限）', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const delivered: Array<{ event: KnowledgeCaptureEvent; context: Record<string, unknown> }> = [];
    ctx.service.setKnowledgeCaptureSink((input) => {
      delivered.push(input);
    });
    const runId = await terminalRun(ctx.service);
    const rows = rowsIn(ctx.dbPath);
    assert.equal(rows.length, 1, '恰好一条学习个案事件');
    const row = rows[0];
    assert.equal(row.kind, 'run.failed');
    assert.equal(row.event_id, `${runId}:terminal`);
    const payload = JSON.parse(String(row.payload)) as Record<string, unknown>;
    const allowed = new Set(['eventId', 'contributor', 'projectionVersion', 'kind', 'runId', 'pluginId', 'projectId', 'inputDigest', 'artifactDigest']);
    assert.ok(Object.keys(payload).every((key) => allowed.has(key)), `payload 键 ⊆ 允许集：${Object.keys(payload)}`);
    // 标识/摘要形态字段：字符串 ≤200，且不含路径分隔符与空白（ contributor/projectionVersion/kind 是固定枚举值）。
    for (const key of ['eventId', 'runId', 'pluginId', 'projectId', 'inputDigest', 'artifactDigest'] as const) {
      const value = payload[key];
      if (value === undefined) continue;
      if (typeof value !== 'string') assert.fail(`${key} 必须是字符串`);
      assert.ok(value.length <= 200, `${key} ≤ 200`);
      assert.doesNotMatch(value, /[/\\\s]/, `${key} 不含路径分隔符/空白`);
    }
    assert.equal(payload.contributor, 'platform-control');
    assert.equal(payload.projectionVersion, 'l01-case/1');
    assert.equal(payload.kind, 'run.failed');
    assert.equal(payload.pluginId, 'kn-p');
    assert.equal(payload.projectId, 'SYN-001');

    const first = await ctx.service.drainKnowledgeCaptureOutbox();
    assert.equal(first.claimed, 1);
    assert.equal(first.done, 1);
    const second = await ctx.service.drainKnowledgeCaptureOutbox();
    assert.equal(second.claimed, 0, 'DONE 消息不复活、不重复交付');
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].event.runId, runId);
    assert.equal(delivered[0].event.pluginId, 'kn-p');
    assert.equal(delivered[0].context.pluginId, 'kn-p');
    assert.equal(delivered[0].context.projectId, 'SYN-001');
    assert.equal(delivered[0].context.orgId, 'acme', '租户取运行记录绑定范围');
    assert.equal(delivered[0].context.region, 'eu');
    assert.equal(rowsIn(ctx.dbPath).filter((r) => r.state === 'DONE').length, 1);
    assert.equal(ctx.service.getRun(runId, operator).snapshot.state, 'FAILED');
  } finally {
    await teardown(ctx);
  }
});

test('SUCCEEDED / CANCELLED / 未绑定知识的运行不入队', async () => {
  const succeeded = await setup(outcomeOf('succeeded'));
  try {
    const runId = await terminalRun(succeeded.service);
    assert.equal(succeeded.service.getRun(runId, operator).snapshot.state, 'SUCCEEDED');
    assert.equal(rowsIn(succeeded.dbPath).length, 0, 'SUCCEEDED 不产生学习个案');
    // 无知识插件的应用同样不入队（即使终态是 FAILED）。
    const noKnowledge = await setup(outcomeOf('failed'));
    try {
      const plainRun = await terminalRun(noKnowledge.service, 'plain-app');
      assert.equal(noKnowledge.service.getRun(plainRun, operator).snapshot.state, 'FAILED');
      assert.equal(rowsIn(noKnowledge.dbPath).length, 0, '无 knowledge.pluginId 不入队');
    } finally {
      await teardown(noKnowledge);
    }
  } finally {
    await teardown(succeeded);
  }
});

test('CANCELLED 终态不入队（学习个案只来自 FAILED/UNKNOWN）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-learning-'));
  const dbPath = join(root, 'control.sqlite');
  const knowledgePath = join(root, 'platform', 'knowledge.sqlite');
  const knowledge = new KnowledgeService(knowledgePath, {
    safetyChecker: createApprovedAbstractionChecker([{ abstraction: safeSeed('acme.method').abstraction, topics: safeSeed('acme.method').topics }]),
  });
  knowledge.close();
  try {
    const service = new PlatformControlService(dbPath, new CancellableExecutor(), undefined, { requireArtifacts: false });
    try {
      configureControlService(service, {
        knowledgeStorePath: knowledgePath,
        knowledgeScope: { mode: 'enterprise', orgId: 'acme', region: 'eu' },
      });
      service.registerApp(knowledgeDraft(), operator);
      service.setDefaultRelease('kn-app', '1.0.0', { expectedRevision: null }, operator);
      const work = service.createWork({ projectId: 'SYN-001', appId: 'kn-app', appVersion: '1.0.0', title: '取消' }, operator);
      const run = service.createWorkRun(work.workId, {}, operator);
      await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
      const revision = service.getRun(run.runId, operator).snapshot.revision;
      await service.cancelRun(run.runId, revision, operator);
      const state = await waitFor(service, run.runId);
      assert.equal(state, 'CANCELLED');
      const db = new DatabaseSync(dbPath);
      try {
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge_capture_outbox').get()?.n, 0, 'CANCELLED 不产生学习个案');
      } finally {
        db.close();
      }
    } finally {
      service.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('sink 返回 RETRY_REQUIRED → attempts+1 退避；连续失败到预算 → DEAD + 审计；Run 状态不变', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    ctx.service.setKnowledgeCaptureSink(() => ({ outcome: 'RETRY_REQUIRED' }));
    const runId = await terminalRun(ctx.service);
    assert.equal(ctx.service.getRun(runId, operator).snapshot.state, 'FAILED', '知识投递失败不改业务 Run 状态');
    // 退避间隔 60s × 2^attempts 复合增长：第 i 次失败的到期时刻为 60s × (2^i − 1)。
    for (let attempt = 1; attempt <= 4; attempt++) {
      const drained = await ctx.service.drainKnowledgeCaptureOutbox({ now: new Date(Date.now() + 60_000 * (2 ** attempt - 1)) });
      assert.equal(drained.retried, 1, `第 ${attempt} 次失败进入退避`);
    }
    const budget = await ctx.service.drainKnowledgeCaptureOutbox({ now: new Date(Date.now() + 60_000 * (2 ** 5 - 1)) });
    assert.equal(budget.dead, 1, 'attempts 达到 5 → 死信');
    assert.equal(budget.retried, 0);
    const rows = rowsIn(ctx.dbPath);
    assert.equal(rows.filter((row) => row.state === 'DEAD').length, 1, 'attempts ≥ 5 死信');
    const dead = rows.find((row) => row.state === 'DEAD');
    assert.match(String(dead?.last_error), /KNOWLEDGE_PROJECTION_RETRY_REQUIRED/);
    assert.ok(
      ctx.service.audit(0, 50, operator).items.some((entry) => entry.action === 'KNOWLEDGE_CAPTURE_DEAD_LETTERED'),
      '死信审计留痕',
    );
    // 人工重放：run.reconcile 授权 + 审计；死信回到队列，正常 sink 后无丢失交付。
    assert.throws(
      () => ctx.service.replayKnowledgeCaptureDeadLetters({ actorId: 'service:no', kind: 'service' }),
      /run\.reconcile|PLATFORM_AUTHORIZATION_DENIED/,
      '重放需要 run.reconcile 授权',
    );
    const replayed = ctx.service.replayKnowledgeCaptureDeadLetters(operator);
    assert.equal(replayed.replayed, 1);
    assert.ok(
      ctx.service.audit(0, 50, operator).items.some((entry) => entry.action === 'KNOWLEDGE_CAPTURE_DEAD_LETTER_REPLAYED'),
      '重放审计留痕',
    );
    const delivered: KnowledgeCaptureEvent[] = [];
    ctx.service.setKnowledgeCaptureSink(({ event }) => {
      delivered.push(event);
    });
    const finalDrain = await ctx.service.drainKnowledgeCaptureOutbox();
    assert.equal(finalDrain.done, 1);
    assert.equal(delivered[0].runId, runId);
  } finally {
    await teardown(ctx);
  }
});

test('sink 抛错同样退避重试；恢复后事件不丢失', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    let attempts = 0;
    const delivered: KnowledgeCaptureEvent[] = [];
    ctx.service.setKnowledgeCaptureSink(({ event }) => {
      attempts++;
      if (attempts === 1) throw new Error('sink-down');
      delivered.push(event);
    });
    const runId = await terminalRun(ctx.service);
    const first = await ctx.service.drainKnowledgeCaptureOutbox({ now: new Date(Date.now() + 60_000) });
    assert.equal(first.retried, 1, '第一次投递失败进入退避');
    const second = await ctx.service.drainKnowledgeCaptureOutbox({ now: new Date(Date.now() + 5 * 60_000) });
    assert.equal(second.done, 1);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].runId, runId);
    assert.equal(ctx.service.getRun(runId, operator).snapshot.state, 'FAILED');
  } finally {
    await teardown(ctx);
  }
});

test('payload 键集合超出允许集（篡改多出一个键）→ 死信 PAYLOAD_SHAPE_INVALID', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const delivered: KnowledgeCaptureEvent[] = [];
    ctx.service.setKnowledgeCaptureSink(({ event }) => {
      delivered.push(event);
    });
    await terminalRun(ctx.service);
    const db = new DatabaseSync(ctx.dbPath);
    try {
      const pending = db.prepare("SELECT message_id, payload FROM knowledge_capture_outbox WHERE state='PENDING'").get() as
        | { message_id: string; payload: string }
        | undefined;
      assert.ok(pending, '有待投递行');
      const tampered = { ...(JSON.parse(pending.payload) as Record<string, unknown>), reason: 'SYNTHETIC_TAMPER_MARKER' };
      db.prepare('UPDATE knowledge_capture_outbox SET payload=? WHERE message_id=?').run(JSON.stringify(tampered), pending.message_id);
    } finally {
      db.close();
    }
    const drained = await ctx.service.drainKnowledgeCaptureOutbox();
    assert.equal(drained.dead, 1, '形状越界的 payload 直接死信');
    assert.equal(drained.done, 0);
    assert.equal(delivered.length, 0, '越界 payload 不投递给 sink');
    const rows = rowsIn(ctx.dbPath);
    assert.match(String(rows.find((row) => row.state === 'DEAD')?.last_error), /PAYLOAD_SHAPE_INVALID/);
    const audit = ctx.service.audit(0, 50, operator).items.find((entry) => entry.action === 'KNOWLEDGE_CAPTURE_DEAD_LETTERED');
    assert.ok(audit, '拦截留审计');
    assert.equal((audit?.details as { reason?: string }).reason, 'PAYLOAD_SHAPE_INVALID');
    assert.equal(JSON.stringify(audit?.details).includes('SYNTHETIC_TAMPER_MARKER'), false, '拦截记录不含被拦原文');
  } finally {
    await teardown(ctx);
  }
});

test('服务重启后 DONE 事件不复活、队列无重复行', async () => {
  const ctx = await setup(outcomeOf('failed'));
  const path = join(ctx.root, 'control.sqlite');
  const knowledgePath = join(ctx.root, 'platform', 'knowledge.sqlite');
  try {
    ctx.service.setKnowledgeCaptureSink(() => undefined);
    await terminalRun(ctx.service);
    await ctx.service.drainKnowledgeCaptureOutbox();
    ctx.service.close();
    const reopened = new PlatformControlService(path, new OutcomeExecutor(outcomeOf('failed')), undefined, { requireArtifacts: false });
    try {
      configureControlService(reopened, {
        knowledgeStorePath: knowledgePath,
        knowledgeScope: { mode: 'enterprise', orgId: 'acme', region: 'eu' },
      });
      const counts = reopened.knowledgeCaptureOutboxStatus();
      assert.equal(counts.DONE, 1, 'DONE 不复活');
      assert.equal(Object.values(counts).reduce((total, count) => total + count, 0), 1, '无重复行');
      const idle = await reopened.drainKnowledgeCaptureOutbox();
      assert.deepEqual(idle, { claimed: 0, done: 0, retried: 0, dead: 0 });
    } finally {
      reopened.close();
    }
  } finally {
    ctx.knowledge.close();
    await rm(ctx.root, { recursive: true, force: true });
  }
});
