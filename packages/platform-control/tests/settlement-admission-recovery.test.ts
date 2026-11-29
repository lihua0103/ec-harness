// D20 验收（泳道 P）：结算/恢复语义。
// 结算 —— 取消在途或终态之后，新输入与答复一律拒绝并写审计（不落库、不静默丢弃）；
//        迟到/旧 fencing token 的写入不能绑定 Run、不能改写终态。
// 恢复 —— A 案（DEV-S1 决策 1 / R1–R3）：自动路径只对账+清租约，孤儿只置 UNKNOWN，
//        不自动重建 Run、不重发输入、不改写 FAILED/SUCCEEDED；人工确认后由操作者手动新建。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type RunLaunch,
  type RunOutcome,
  type UserQuestionRequest,
  type UserQuestionResult,
} from '../src/service.js';
import type { AuditEntry } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:d20-recovery', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:d20-recovery', kind: 'service' };

const question = (requestId: string): UserQuestionRequest => ({
  requestId,
  sessionId: `session-${requestId}`,
  questions: [{ id: 'q1', question: '是否继续？', options: [{ label: '是' }, { label: '否' }] }],
});

interface DispatchInput {
  launchId?: string;
  fencingToken?: number;
  onUserQuestion?: (request: UserQuestionRequest, context: { signal: AbortSignal }) => Promise<UserQuestionResult>;
}

class ScriptedExecutor implements RunExecutor {
  readonly kind = 'scripted';
  readonly launches: string[] = [];
  readonly cancelCalls: string[] = [];
  readonly questionResults: Array<Promise<UserQuestionResult>> = [];
  cancelResult = false;
  /** 0 = 返回本次派发应得的 fencing token；-1 = 返回旧 token（陈旧写入）。 */
  fencingDelta = 0;
  questionRequest?: UserQuestionRequest;
  outcome?: { promise: Promise<RunOutcome>; resolve: (outcome: RunOutcome) => void };

  async dispatch(input: DispatchInput): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-${this.launches.length + 1}`;
    this.launches.push(launchId);
    if (this.questionRequest && input.onUserQuestion) {
      this.questionResults.push(input.onUserQuestion(this.questionRequest, { signal: new AbortController().signal }));
    }
    return {
      launchId,
      fencingToken: (input.fencingToken ?? 0) + this.fencingDelta,
      ...(this.outcome ? { outcome: this.outcome.promise } : {}),
    };
  }
  async cancel(launchId: string): Promise<boolean> {
    this.cancelCalls.push(launchId);
    return this.cancelResult;
  }
}

const deferredOutcome = () => {
  let resolve!: (outcome: RunOutcome) => void;
  const promise = new Promise<RunOutcome>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};
const flush = () => new Promise((resolve) => setImmediate(resolve));

const code = (expected: string) => (error: unknown) =>
  (error as { code?: unknown } | null)?.code === expected;

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d20-recovery-'));
  const executor = new ScriptedExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, {
    requireArtifacts: false,
  });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '结算工作' }, operator);
  return { root, executor, service, work };
};

const audits = (service: PlatformControlService): AuditEntry[] => service.audit(0, 100, operator).items;
const findAudit = (items: AuditEntry[], action: string): AuditEntry | undefined =>
  items.find((entry) => entry.action === action);
const detail = (entry: AuditEntry | undefined): Record<string, unknown> =>
  (entry?.details ?? {}) as Record<string, unknown>;

test('D20: input appended after a cancel request is refused, audited and never persisted', async () => {
  const { root, service, work } = await setup();
  try {
    const run = service.createWorkRun(work.workId, { goal: '取消在途' }, operator);
    await service.dispatchOutbox(supervisor, { limit: 5 });
    // cancelResult=false：取消在途（已请求、未结算），Run 保持 STARTING 且 cancelRequested=true。
    const cancelled = await service.cancelRun(run.runId, service.getRun(run.runId, operator).snapshot.revision, operator);
    assert.equal(cancelled.cancelSettled, false);
    const inFlight = service.getRun(run.runId, operator);
    assert.equal(inFlight.snapshot.state, 'STARTING');
    assert.equal(inFlight.snapshot.cancelRequested, true);

    assert.throws(
      () => service.appendInput(run.runId, { goal: '取消后的补充' }, operator),
      code('RUN_CANCEL_REQUESTED'),
    );
    assert.equal(service.inputs(run.runId, 0, 10, operator).total, 1, '被拒输入不落库');
    const rejected = findAudit(audits(service), 'RUN_INPUT_REJECTED');
    assert.ok(rejected, '拒绝写审计');
    assert.equal(rejected.actor, operator.actorId);
    assert.equal(rejected.target, run.runId);
    assert.equal(detail(rejected).code, 'RUN_CANCEL_REQUESTED');
    assert.equal(detail(rejected).cancelRequested, true);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: input appended to a terminal run is refused and audited', async () => {
  const { root, service, work } = await setup();
  try {
    const run = service.createWorkRun(work.workId, { goal: '终态' }, operator);
    await service.cancelRun(run.runId, run.snapshot.revision, operator);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'CANCELLED');
    assert.throws(
      () => service.appendInput(run.runId, { goal: '终态后的补充' }, operator),
      code('RUN_TERMINAL'),
    );
    const rejected = audits(service).find(
      (entry) => entry.action === 'RUN_INPUT_REJECTED' && entry.target === run.runId,
    );
    assert.equal(detail(rejected).state, 'CANCELLED');
    assert.equal(service.inputs(run.runId, 0, 10, operator).total, 1);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: answers are refused after a cancel request and after a terminal state, both audited', async () => {
  const { root, executor, service, work } = await setup();
  try {
    executor.questionRequest = question('req-cancel');
    const run = service.createWorkRun(work.workId, { goal: '问题在途' }, operator);
    await service.dispatchOutbox(supervisor, { limit: 5 });
    const pending = service.interactions(run.runId, operator);
    assert.equal(pending.length, 1, '原生问题已持久入待答队列');
    const interactionId = pending[0].interactionId;

    // 取消在途：问题被结算为 CANCELLED，但答复路由仍然必须先拒绝（不能落到「非待答」的泛化错误）。
    await service.cancelRun(run.runId, service.getRun(run.runId, operator).snapshot.revision, operator);
    assert.throws(
      () => service.answerInteraction(interactionId, { answers: [{ id: 'q1', selected: ['是'] }] }, operator),
      code('INTERACTION_RUN_CANCEL_REQUESTED'),
    );
    const cancelRejected = audits(service).find(
      (entry) => entry.action === 'RUN_ANSWER_REJECTED' && detail(entry).code === 'INTERACTION_RUN_CANCEL_REQUESTED',
    );
    assert.ok(cancelRejected, '取消后的答复拒绝写审计');
    assert.equal(cancelRejected.actor, operator.actorId);
    assert.equal(cancelRejected.target, run.runId);

    // 终态：结算完成的 CANCELLED Run 同样拒绝答复（码区分终态与取消在途）。
    executor.cancelResult = true;
    executor.questionRequest = question('req-terminal');
    const second = service.createWorkRun(
      service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '终态答复工作' }, operator).workId,
      { goal: '终态答复' },
      operator,
    );
    await service.dispatchOutbox(supervisor, { limit: 5 });
    const secondInteraction = service.interactions(second.runId, operator)[0].interactionId;
    await service.cancelRun(second.runId, service.getRun(second.runId, operator).snapshot.revision, operator);
    assert.equal(service.getRun(second.runId, operator).snapshot.state, 'CANCELLED');
    assert.throws(
      () => service.answerInteraction(secondInteraction, { answers: [{ id: 'q1', selected: ['是'] }] }, operator),
      code('INTERACTION_RUN_TERMINAL'),
    );
    const terminalRejected = audits(service).find(
      (entry) => entry.action === 'RUN_ANSWER_REJECTED' && detail(entry).code === 'INTERACTION_RUN_TERMINAL',
    );
    assert.equal(detail(terminalRejected).state, 'CANCELLED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: a worker returning an old fencing token cannot bind or be redispatched', async () => {
  const { root, executor, service, work } = await setup();
  try {
    const run = service.createWorkRun(work.workId, { goal: '旧 token' }, operator);
    executor.fencingDelta = -1; // 返回 0（旧 token），而不是本次派发的 fencing token。
    await assert.rejects(
      service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      code('DISPATCH_BINDING_MISMATCH'),
    );
    const after = service.getRun(run.runId, operator);
    assert.equal(after.snapshot.state, 'UNKNOWN', 'a mismatched binding is never a safe retryable state');
    assert.equal(service.attempts(run.runId, operator)[0]?.state, 'UNKNOWN', 'the uncertain attempt is retained');
    const launches = [...executor.launches];
    await assert.rejects(
      service.dispatchRun(run.runId, after.snapshot.revision, supervisor),
      code('RUN_DISPATCH_STATE_INVALID'),
    );
    assert.deepEqual(executor.launches, launches, 'no second launch after a binding mismatch');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: a late outcome from the cancelled attempt cannot rewrite the terminal state', async () => {
  const { root, executor, service, work } = await setup();
  try {
    const outcome = deferredOutcome();
    executor.outcome = outcome;
    executor.cancelResult = true;
    const run = service.createWorkRun(work.workId, { goal: '迟到成果' }, operator);
    await service.dispatchOutbox(supervisor, { limit: 5 });
    await service.cancelRun(run.runId, service.getRun(run.runId, operator).snapshot.revision, operator);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'CANCELLED');

    // 旧尝试随后才报告「成功」：不得改写终态、不得登记成果。
    outcome.resolve({
      status: 'succeeded',
      exitProven: true,
      cleanedUp: true,
      descendantsDone: true,
      consumedThrough: 1,
      finalResponse: '迟到结果',
      artifacts: [{ name: 'late.xlsx', digest: 'd'.repeat(64), bytes: 10 }],
    });
    await flush();
    const stored = service.getRun(run.runId, operator);
    assert.equal(stored.snapshot.state, 'CANCELLED', '终态不被迟到成果改写');
    assert.equal(service.artifacts(run.runId, operator).length, 0, '迟到成果不登记');
    assert.equal(stored.result, null);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20/R1-R3: orphan reconciliation only marks UNKNOWN and clears leases — never restarts', async () => {
  const { root, executor, service, work } = await setup();
  try {
    const run = service.createWorkRun(work.workId, { goal: '孤儿运行' }, operator);
    await service.dispatchOutbox(supervisor, { limit: 5 });
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'STARTING');
    assert.equal(executor.launches.length, 1);

    assert.deepEqual(service.reconcileOrphans(supervisor), { failed: 1 });
    const orphan = service.getRun(run.runId, operator);
    assert.equal(orphan.snapshot.state, 'UNKNOWN', '只置 UNKNOWN');
    assert.equal(orphan.snapshot.reason, 'HOST_RESTARTED_RECONCILIATION_REQUIRED');
    assert.equal(orphan.reconciledAt, undefined, '自动路径不做人工对账确认');
    const reconciled = findAudit(audits(service), 'RUN_ORPHAN_RECONCILED');
    assert.ok(reconciled, '对账动作写审计');
    assert.equal(reconciled.target, run.runId);
    assert.equal(detail(reconciled).autoRestart, false);
    assert.equal(detail(reconciled).outcome, 'UNKNOWN');

    // 再跑一次：不再有孤儿可对账；也没有任何自动重建/重新派发。
    assert.deepEqual(service.reconcileOrphans(supervisor), { failed: 0 });
    assert.deepEqual(service.reconcileExpiredLaunches(supervisor), { reconciled: 0 });
    const tick = await service.dispatchOutbox(supervisor, { limit: 5 });
    assert.equal(tick.dispatched, 0, 'UNKNOWN 不自动重新派发');
    assert.equal(executor.launches.length, 1, '没有新的执行');
    assert.equal(service.runsForWork(work.workId, 0, 10, operator).total, 1, '没有自动重建的 Run');
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'UNKNOWN', 'UNKNOWN 保持 UNKNOWN');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20/R3: after the operator confirms, a NEW run may be created manually; the old UNKNOWN is kept', async () => {
  const { root, executor, service, work } = await setup();
  try {
    const run = service.createWorkRun(work.workId, { goal: '人工对账' }, operator);
    await service.dispatchOutbox(supervisor, { limit: 5 });
    service.reconcileOrphans(supervisor);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'UNKNOWN');
    assert.throws(() => service.retryRun(run.runId, operator), code('RUN_RETRY_NOT_TERMINAL_FAILURE'));

    const reconciled = service.reconcileUnknown(run.runId, operator);
    assert.equal(reconciled.snapshot.state, 'UNKNOWN', '人工对账不重写史实');
    assert.ok(reconciled.reconciledAt, '人工确认事实被记录');

    const next = service.createWorkRun(work.workId, { goal: '新的运行' }, operator);
    assert.notEqual(next.runId, run.runId, '重新开展 = 新 Run');
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'UNKNOWN', '旧 Run 原样保留');
    const tick = await service.dispatchOutbox(supervisor, { limit: 5 });
    assert.equal(tick.dispatched, 1, '只派发新的 Run');
    assert.equal(executor.launches.length, 2);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});