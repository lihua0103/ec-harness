/** H03-03 项目账本与 A2（P 泳道）：五角色正反例、自动立账、失败/QC 开案、
 *  不同项目红标不出经验侧、预算触顶、租约过期、重复投递、无自批准。
 *  全部合成夹具，临时目录 sqlite。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunOutcome } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

// ── 五角色主体（actorId 前缀区分）──────────────────────────────────────────
const planner: Principal = { actorId: 'planner:alice', kind: 'service' };
const executor: Principal = { actorId: 'executor:bob', kind: 'service' };
const observer: Principal = { actorId: 'observer:carol', kind: 'service' };
const critic: Principal = { actorId: 'critic:dave', kind: 'service' };
const learner: Principal = { actorId: 'learner:eve', kind: 'service' };
const operator: Principal = { actorId: 'session:test', kind: 'operator', orgId: 'acme', region: 'eu' };
const supervisor: Principal = { actorId: 'service:sup', kind: 'service' };

// ── 执行器：按配置产出终态 ─────────────────────────────────────────────────
const outcomeOf = (status: RunOutcome['status']): RunOutcome =>
  status === 'succeeded'
    ? ({ status, exitProven: true, cleanedUp: true, finishReason: 'completed', descendantsDone: true, consumedThrough: 1 } as RunOutcome)
    : ({ status, error: 'WORKER_FAILED', exitProven: true, cleanedUp: true });

class OutcomeExecutor implements RunExecutor {
  readonly kind = 'outcome';
  constructor(private readonly outcome: RunOutcome) {}
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return {
      launchId: input.launchId ?? 'launch-test',
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(this.outcome),
    };
  }
  async cancel(): Promise<boolean> {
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

interface Ctx {
  root: string;
  service: PlatformControlService;
}

const setup = async (outcome: RunOutcome): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-ledger-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new OutcomeExecutor(outcome), undefined, {
    requireArtifacts: false,
  });
  service.registerApp(draft('ledger-app'), operator);
  service.setDefaultRelease('ledger-app', '1.0.0', { expectedRevision: null }, operator);
  return { root, service };
};

const teardown = async (ctx: Ctx) => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

/** 创建一个终态 Run 并返回 runId。 */
const terminalRun = async (
  service: PlatformControlService,
  projectId = 'SYN-A',
  appId = 'ledger-app',
): Promise<string> => {
  const work = service.createWork({ projectId, appId, appVersion: '1.0.0', title: '账本测试' }, operator);
  const run = service.createWorkRun(work.workId, {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  await waitFor(service, run.runId);
  return run.runId;
};

const expectCode = (code: string, fn: () => unknown): void => {
  try {
    fn();
    assert.fail(`expected PlatformError ${code}`);
  } catch (error) {
    assert.ok(error instanceof PlatformError, `expected PlatformError, got ${error}`);
    assert.equal((error as PlatformError).code, code);
  }
};

// ═══════════════════════════════════════════════════════════════════════════
// 1. 五角色正反例
// ═══════════════════════════════════════════════════════════════════════════

test('五角色：ledgerOpen 仅 Observer/Critic 可立账，Planner/Executor/Learner 拒绝', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const runId = await terminalRun(ctx.service);
    // 正例：Observer 可立账
    const ledger = ctx.service.ledgerOpen(observer, { runId });
    assert.equal(ledger.status, 'OPEN');
    assert.equal(ledger.runId, runId);
    // 正例：Critic 也可立账（另一个 Run）
    const runId2 = await terminalRun(ctx.service, 'SYN-A');
    const ledger2 = ctx.service.ledgerOpen(critic, { runId: runId2 });
    assert.equal(ledger2.status, 'OPEN');
    // 反例：Planner 拒绝
    expectCode('LEDGER_ACCESS_DENIED', () => ctx.service.ledgerOpen(planner, { runId }));
    // 反例：Executor 拒绝
    expectCode('LEDGER_ACCESS_DENIED', () => ctx.service.ledgerOpen(executor, { runId }));
    // 反例：Learner 拒绝
    expectCode('LEDGER_ACCESS_DENIED', () => ctx.service.ledgerOpen(learner, { runId }));
  } finally {
    await teardown(ctx);
  }
});

test('五角色：ledgerSeal 仅 Observer，ledgerReview 仅 Critic', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const runId = await terminalRun(ctx.service);
    const ledger = ctx.service.ledgerOpen(observer, { runId });
    // 反例：Planner 不能封存
    expectCode('LEDGER_ACCESS_DENIED', () => ctx.service.ledgerSeal(planner, { ledgerId: ledger.ledgerId, expectedVersion: 1 }));
    // 反例：Critic 不能封存
    expectCode('LEDGER_ACCESS_DENIED', () => ctx.service.ledgerSeal(critic, { ledgerId: ledger.ledgerId, expectedVersion: 1 }));
    // 正例：Observer 封存
    const sealed = ctx.service.ledgerSeal(observer, { ledgerId: ledger.ledgerId, expectedVersion: 1 });
    assert.equal(sealed.status, 'SEALED');
    assert.equal(sealed.version, 2);
    // 反例：Planner 不能复核
    expectCode('LEDGER_ACCESS_DENIED', () => ctx.service.ledgerReview(planner, { ledgerId: ledger.ledgerId, expectedVersion: 2 }));
    // 反例：Observer 不能复核
    expectCode('LEDGER_ACCESS_DENIED', () => ctx.service.ledgerReview(observer, { ledgerId: ledger.ledgerId, expectedVersion: 2 }));
    // 正例：Critic 复核
    const reviewed = ctx.service.ledgerReview(critic, { ledgerId: ledger.ledgerId, expectedVersion: 2 });
    assert.equal(reviewed.status, 'REVIEWED');
    assert.equal(reviewed.version, 3);
    assert.equal(reviewed.reviewedBy, critic.actorId);
  } finally {
    await teardown(ctx);
  }
});

test('五角色：episodeOpen 仅 Planner，episodeClaim/Propose/Settle 仅 Learner', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const runId = await terminalRun(ctx.service);
    // 反例：Observer 不能开案
    expectCode('EPISODE_ACCESS_DENIED', () => ctx.service.episodeOpen(observer, {
      sourceEventId: 'evt-1', runId, pluginId: 'kn-p', signal: 'FAILED',
    }));
    // 正例：Planner 开案
    const episode = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-1', runId, pluginId: 'kn-p', signal: 'FAILED',
    });
    assert.equal(episode.state, 'PENDING_ANALYSIS');
    // 反例：Planner 不能领取
    expectCode('EPISODE_ACCESS_DENIED', () => ctx.service.episodeClaim(planner, { episodeId: episode.episodeId }));
    // 反例：Observer 不能领取
    expectCode('EPISODE_ACCESS_DENIED', () => ctx.service.episodeClaim(observer, { episodeId: episode.episodeId }));
    // 正例：Learner 领取
    const claimed = ctx.service.episodeClaim(learner, { episodeId: episode.episodeId });
    assert.equal(claimed.record.state, 'LEASED');
    assert.ok(claimed.claimEpoch >= 1);
    assert.ok(claimed.expiresAt);
    // 反例：Critic 不能提交结论
    expectCode('EPISODE_ACCESS_DENIED', () => ctx.service.episodePropose(critic, {
      episodeId: episode.episodeId, claimEpoch: claimed.claimEpoch,
      decision: 'NO_REUSE', decisionDigest: 'd1',
    }));
    // 正例：Learner 提交结论
    const proposed = ctx.service.episodePropose(learner, {
      episodeId: episode.episodeId, claimEpoch: claimed.claimEpoch,
      decision: 'NO_REUSE', decisionDigest: 'd1',
    });
    assert.equal(proposed.state, 'NO_REUSABLE_CONCLUSION');
    // 反例：Planner 不能结算
    const episode2 = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-2', runId, pluginId: 'kn-p', signal: 'FAILED',
    });
    const claimed2 = ctx.service.episodeClaim(learner, { episodeId: episode2.episodeId });
    expectCode('EPISODE_ACCESS_DENIED', () => ctx.service.episodeSettle(planner, {
      episodeId: episode2.episodeId, claimEpoch: claimed2.claimEpoch, reason: 'test',
    }));
    // 正例：Learner 结算
    const settled = ctx.service.episodeSettle(learner, {
      episodeId: episode2.episodeId, claimEpoch: claimed2.claimEpoch, reason: 'budget-exhausted',
    });
    assert.equal(settled.state, 'DEAD_LETTER');
  } finally {
    await teardown(ctx);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. 自动立账
// ═══════════════════════════════════════════════════════════════════════════

test('自动立账：据 Run 终态事实立账，幂等 runId+inputRevision', async () => {
  const ctx = await setup(outcomeOf('succeeded'));
  try {
    const runId = await terminalRun(ctx.service);
    const ledger1 = ctx.service.ledgerOpen(observer, { runId });
    assert.equal(ledger1.status, 'OPEN');
    assert.equal(ledger1.entries.length, 1);
    assert.equal(ledger1.entries[0].kind, 'METHOD_APPLIED');
    assert.equal(ledger1.entries[0].outcome, 'APPLIED');
    // 幂等：同 runId+inputRevision 重复立账返回同一条
    const ledger2 = ctx.service.ledgerOpen(observer, { runId });
    assert.equal(ledger2.ledgerId, ledger1.ledgerId);
    assert.equal(ledger2.version, ledger1.version);
    // 只有一条账本
    const ledgers = ctx.service.projectLedgers('SYN-A', operator);
    assert.equal(ledgers.length, 1);
  } finally {
    await teardown(ctx);
  }
});

test('自动立账：非终态 Run 拒绝立账', async () => {
  const ctx = await setup(outcomeOf('succeeded'));
  try {
    const work = ctx.service.createWork({ projectId: 'SYN-A', appId: 'ledger-app', appVersion: '1.0.0', title: '非终态' }, operator);
    const run = ctx.service.createWorkRun(work.workId, {}, operator);
    // Run 还在 QUEUED，不是终态
    expectCode('LEDGER_RUN_NOT_TERMINAL', () => ctx.service.ledgerOpen(observer, { runId: run.runId }));
  } finally {
    await teardown(ctx);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. 失败/QC 开案
// ═══════════════════════════════════════════════════════════════════════════

test('失败开案：FAILED Run 可按 failed 信号开案', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const runId = await terminalRun(ctx.service);
    const episode = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-fail', runId, pluginId: 'kn-p', signal: 'FAILED',
    });
    assert.equal(episode.state, 'PENDING_ANALYSIS');
    assert.equal(episode.runId, runId);
    assert.equal(episode.pluginId, 'kn-p');
  } finally {
    await teardown(ctx);
  }
});

test('QC 开案：QC 信号可对已终态 Run 开案', async () => {
  const ctx = await setup(outcomeOf('succeeded'));
  try {
    const runId = await terminalRun(ctx.service);
    const episode = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-qc', runId, pluginId: 'kn-p', signal: 'QC',
    });
    assert.equal(episode.state, 'PENDING_ANALYSIS');
    // 信号不匹配：FAILED 信号对 SUCCEEDED Run 拒绝
    expectCode('EPISODE_SIGNAL_CONFLICT', () => ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-mismatch', runId, pluginId: 'kn-p', signal: 'FAILED',
    }));
  } finally {
    await teardown(ctx);
  }
});

test('纠正开案：CORRECTION 信号可对已终态 Run 开案', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const runId = await terminalRun(ctx.service);
    const episode = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-corr', runId, pluginId: 'kn-p', signal: 'CORRECTION',
    });
    assert.equal(episode.state, 'PENDING_ANALYSIS');
  } finally {
    await teardown(ctx);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. 不同项目红标不出经验侧
// ═══════════════════════════════════════════════════════════════════════════

test('红标隔离：不同项目的 Run 不能立到另一个项目的账本', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const runId = await terminalRun(ctx.service, 'SYN-A');
    // 正例：同项目立账
    const ledger = ctx.service.ledgerOpen(observer, { runId, projectId: 'SYN-A' });
    assert.equal(ledger.projectId, 'SYN-A');
    // 反例：不同项目拒绝
    expectCode('LEDGER_SCOPE_ACCESS_DENIED', () => ctx.service.ledgerOpen(observer, {
      runId, projectId: 'SYN-B',
    }));
  } finally {
    await teardown(ctx);
  }
});

test('红标隔离：不同项目的 Run 不能开案到另一个项目', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const runId = await terminalRun(ctx.service, 'SYN-A');
    // 反例：不同项目开案拒绝
    expectCode('EPISODE_PROJECT_ACCESS_DENIED', () => ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-cross', runId, pluginId: 'kn-p', projectId: 'SYN-B', signal: 'FAILED',
    }));
    // 正例：同项目开案
    const episode = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-same', runId, pluginId: 'kn-p', projectId: 'SYN-A', signal: 'FAILED',
    });
    assert.equal(episode.projectId, 'SYN-A');
  } finally {
    await teardown(ctx);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 5. 预算触顶
// ═══════════════════════════════════════════════════════════════════════════

test('预算触顶：预算耗尽后领取拒绝 BUDGET_EXHAUSTED', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const runId = await terminalRun(ctx.service);
    // budgetMax=0：任何正成本领取都触顶
    const episode = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-budget', runId, pluginId: 'kn-p', signal: 'FAILED', budgetMax: 0,
    });
    expectCode('BUDGET_EXHAUSTED', () => ctx.service.episodeClaim(learner, {
      episodeId: episode.episodeId, budgetCost: 1,
    }));
    // 预算未被动过（used 仍为 0）
    const after = ctx.service.learningEpisode(episode.episodeId, operator);
    assert.equal(after.budget.used, 0);
    assert.equal(after.state, 'PENDING_ANALYSIS');
    // budgetMax=2，成本 3 也触顶
    const ep2 = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-budget2', runId, pluginId: 'kn-p', signal: 'FAILED', budgetMax: 2,
    });
    expectCode('BUDGET_EXHAUSTED', () => ctx.service.episodeClaim(learner, {
      episodeId: ep2.episodeId, budgetCost: 3,
    }));
    // 成本 2 恰好用满
    const c = ctx.service.episodeClaim(learner, { episodeId: ep2.episodeId, budgetCost: 2 });
    assert.equal(c.record.budget.used, 2);
  } finally {
    await teardown(ctx);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 6. 租约过期
// ═══════════════════════════════════════════════════════════════════════════

test('租约过期：回收后旧持有者提交被 STALE_LEASE 拒绝', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const runId = await terminalRun(ctx.service);
    const episode = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-lease', runId, pluginId: 'kn-p', signal: 'FAILED',
    });
    // 领取一个短租约
    const claimed = ctx.service.episodeClaim(learner, { episodeId: episode.episodeId, leaseTtlMs: 50 });
    assert.equal(claimed.record.state, 'LEASED');
    const oldEpoch = claimed.claimEpoch;
    // 等租约过期
    await new Promise((resolve) => setTimeout(resolve, 80));
    // 回收过期租约
    const reclaimed = ctx.service.episodeReclaimExpired();
    assert.ok(reclaimed >= 1, '至少回收一条');
    const afterReclaim = ctx.service.learningEpisode(episode.episodeId, operator);
    assert.equal(afterReclaim.state, 'PENDING_ANALYSIS');
    // 旧持有者带旧 epoch 提交 → STALE_LEASE
    expectCode('STALE_LEASE', () => ctx.service.episodePropose(learner, {
      episodeId: episode.episodeId, claimEpoch: oldEpoch, decision: 'NO_REUSE', decisionDigest: 'old',
    }));
    // 新持有者领取后正常提交
    const reclaimed2 = ctx.service.episodeClaim(learner, { episodeId: episode.episodeId });
    assert.ok(reclaimed2.claimEpoch > oldEpoch, '新 epoch 更大');
    const proposed = ctx.service.episodePropose(learner, {
      episodeId: episode.episodeId, claimEpoch: reclaimed2.claimEpoch, decision: 'NO_REUSE', decisionDigest: 'new',
    });
    assert.equal(proposed.state, 'NO_REUSABLE_CONCLUSION');
  } finally {
    await teardown(ctx);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 7. 重复投递
// ═══════════════════════════════════════════════════════════════════════════

test('重复投递：同 eventId+contributor+projectionVersion 幂等开案', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const runId = await terminalRun(ctx.service);
    const e1 = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-dup', runId, pluginId: 'kn-p', signal: 'FAILED',
      contributor: 'platform-control', projectionVersion: 'l01-case/1',
    });
    assert.equal(e1.state, 'PENDING_ANALYSIS');
    // 重复投递：同键返回同一条
    const e2 = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-dup', runId, pluginId: 'kn-p', signal: 'FAILED',
      contributor: 'platform-control', projectionVersion: 'l01-case/1',
    });
    assert.equal(e2.episodeId, e1.episodeId);
    assert.equal(e2.createdAt, e1.createdAt);
    // 不同 contributor 是新案
    const e3 = ctx.service.episodeOpen(planner, {
      sourceEventId: 'evt-dup', runId, pluginId: 'kn-p', signal: 'FAILED',
      contributor: 'other', projectionVersion: 'l01-case/1',
    });
    assert.notEqual(e3.episodeId, e1.episodeId);
  } finally {
    await teardown(ctx);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 8. 无自批准
// ═══════════════════════════════════════════════════════════════════════════

test('无自批准：立账人不能复核自己的账本', async () => {
  const ctx = await setup(outcomeOf('failed'));
  try {
    const runId = await terminalRun(ctx.service);
    // Observer 立账
    const ledger = ctx.service.ledgerOpen(observer, { runId });
    ctx.service.ledgerSeal(observer, { ledgerId: ledger.ledgerId, expectedVersion: 1 });
    // Observer 不能复核自己的账本（但 Observer 本来就不能复核，先测角色）
    // 用 Critic 立账，Critic 自己复核 → 自批准拒绝
    const runId2 = await terminalRun(ctx.service, 'SYN-A');
    const ledger2 = ctx.service.ledgerOpen(critic, { runId: runId2 });
    ctx.service.ledgerSeal(observer, { ledgerId: ledger2.ledgerId, expectedVersion: 1 });
    // Critic 复核自己立的账 → LEDGER_SELF_APPROVAL_ACCESS_DENIED
    expectCode('LEDGER_SELF_APPROVAL_ACCESS_DENIED', () => ctx.service.ledgerReview(critic, {
      ledgerId: ledger2.ledgerId, expectedVersion: 2,
    }));
    // 另一个 Critic 可以复核
    const otherCritic: Principal = { actorId: 'critic:frank', kind: 'service' };
    const reviewed = ctx.service.ledgerReview(otherCritic, {
      ledgerId: ledger2.ledgerId, expectedVersion: 2,
    });
    assert.equal(reviewed.status, 'REVIEWED');
    assert.equal(reviewed.reviewedBy, otherCritic.actorId);
  } finally {
    await teardown(ctx);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 9. 杀进程重启恢复（租约过期回收 + 重复投递幂等）
// ═══════════════════════════════════════════════════════════════════════════

test('重启恢复：claim 后重启，租约过期回收、重复投递幂等', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-ledger-restart-'));
  const dbPath = join(root, 'control.sqlite');
  let service1: PlatformControlService | null = null;
  let service2: PlatformControlService | null = null;
  try {
    // 第一个进程：创建 Run、开案、领取
    service1 = new PlatformControlService(dbPath, new OutcomeExecutor(outcomeOf('failed')), undefined, {
      requireArtifacts: false,
    });
    service1.registerApp(draft('ledger-app'), operator);
    service1.setDefaultRelease('ledger-app', '1.0.0', { expectedRevision: null }, operator);
    const runId = await terminalRun(service1, 'SYN-A');
    const episode = service1.episodeOpen(planner, {
      sourceEventId: 'evt-restart', runId, pluginId: 'kn-p', signal: 'FAILED',
    });
    const claimed = service1.episodeClaim(learner, { episodeId: episode.episodeId, leaseTtlMs: 50 });
    const oldEpoch = claimed.claimEpoch;
    service1.close(); // 杀进程
    service1 = null;

    // 等租约过期
    await new Promise((resolve) => setTimeout(resolve, 80));

    // 第二个进程：重启后回收 + 幂等
    service2 = new PlatformControlService(dbPath, new OutcomeExecutor(outcomeOf('failed')), undefined, {
      requireArtifacts: false,
    });
    const svc2 = service2;
    // 重复投递幂等
    const e2 = svc2.episodeOpen(planner, {
      sourceEventId: 'evt-restart', runId, pluginId: 'kn-p', signal: 'FAILED',
    });
    assert.equal(e2.episodeId, episode.episodeId, '重启后重复投递返回同一条');
    // 租约过期回收
    const reclaimed = svc2.episodeReclaimExpired();
    assert.ok(reclaimed >= 1, '重启后回收过期租约');
    const afterReclaim = svc2.learningEpisode(episode.episodeId, operator);
    assert.equal(afterReclaim.state, 'PENDING_ANALYSIS');
    // 旧 epoch 被拒
    expectCode('STALE_LEASE', () => svc2.episodePropose(learner, {
      episodeId: episode.episodeId, claimEpoch: oldEpoch, decision: 'NO_REUSE', decisionDigest: 'old',
    }));
    // 新 epoch 可正常领取
    const newClaim = svc2.episodeClaim(learner, { episodeId: episode.episodeId });
    assert.ok(newClaim.claimEpoch > oldEpoch);
    service2.close();
    service2 = null;
  } finally {
    if (service2) service2.close();
    if (service1) service1.close();
    await rm(root, { recursive: true, force: true });
  }
});