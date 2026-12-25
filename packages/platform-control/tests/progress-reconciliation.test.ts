/** EL-06 M7 恢复对账纯决策（非 PG）：launchId/runId 区分、scope 归属核实、UNKNOWN/全局停/抽查/待决
 *  PARK 不擅结算、真实贡献 0 降级、永久/瞬态失败分开。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyReconcileError,
  isPermanentRecoveryError,
  realContributionsOfRun,
  resolveRecoveryAction,
  runScopeOf,
  scopeMatches,
  toReconcileResult,
  type RecoveryRunView,
} from '../src/scheduling/progress-reconciliation.js';

const scope = { tenantId: 't1', projectId: 'p1' };
const run = (over: Partial<RecoveryRunView> = {}): RecoveryRunView => ({
  runId: 'run-1',
  idempotencyKey: 'kreview:case-1:1',
  snapshot: { state: 'QUEUED' },
  knowledge: { orgId: 't1' },
  workspace: { projectId: 'p1' },
  artifacts: [{ name: 'a.md' }],
  ...over,
});

test('scope 归属：可信 tenant/project 必须等于作业 scope，不等只 PARK 不接管', () => {
  assert.deepEqual(runScopeOf(run()), scope);
  assert.equal(scopeMatches(run(), scope), true);
  assert.equal(scopeMatches(run({ knowledge: { orgId: 't2' } }), scope), false, '跨租户不匹配');
  assert.equal(scopeMatches(run({ workspace: { projectId: 'p2' } }), scope), false, '跨项目不匹配');
  assert.equal(scopeMatches(run({ knowledge: {}, workspace: {} }), scope), false, '缺可信 scope 视为不匹配');
  assert.deepEqual(
    resolveRecoveryAction({ jobId: 'kreview:case-1:1', scope, run: run({ knowledge: { orgId: 'other' } }) }),
    { kind: 'PARKED', reason: 'SCOPE_MISMATCH' },
  );
});

test('受控/未知状态只 PARK：全局停、抽查保留、待决、UNKNOWN、活动 Run 均不结算不派发', () => {
  const base = { jobId: 'kreview:case-1:1', scope };
  assert.deepEqual(resolveRecoveryAction({ ...base, run: run(), globalStopActive: true }), { kind: 'PARKED', reason: 'GLOBAL_STOP' });
  assert.deepEqual(resolveRecoveryAction({ ...base, run: run(), spotCheckHold: true }), { kind: 'PARKED', reason: 'SPOT_CHECK_HOLD' });
  assert.deepEqual(resolveRecoveryAction({ ...base, run: run(), pendingDecision: true }), { kind: 'PARKED', reason: 'PENDING_DECISION' });
  assert.deepEqual(resolveRecoveryAction({ ...base, run: run({ snapshot: { state: 'UNKNOWN' } }) }), { kind: 'PARKED', reason: 'UNKNOWN' });
  assert.deepEqual(resolveRecoveryAction({ ...base, run: run({ snapshot: { state: 'RUNNING' } }) }), { kind: 'PARKED', reason: 'ACTIVE' });
  for (const action of [
    resolveRecoveryAction({ ...base, run: run({ snapshot: { state: 'UNKNOWN' } }) }),
  ]) {
    assert.equal(toReconcileResult(action).kind, 'PARKED', 'UNKNOWN 不得当作 FAILED/MISSING');
  }
});

test('真实贡献：SUCCEEDED 按 artifacts 计数，0 贡献降级 DEGRADED；FAILED 才是 FAILED', () => {
  assert.equal(realContributionsOfRun(run({ artifacts: [] })), 0);
  assert.equal(realContributionsOfRun(run({ artifacts: undefined, result: { artifacts: [{}, {}] } })), 2);
  const base = { jobId: 'run-1', scope };
  assert.deepEqual(
    resolveRecoveryAction({ ...base, run: run({ snapshot: { state: 'SUCCEEDED' } }) }),
    { kind: 'SETTLED', runId: 'run-1', state: 'COMPLETED', contributions: 1 },
  );
  assert.deepEqual(
    resolveRecoveryAction({ ...base, run: run({ snapshot: { state: 'SUCCEEDED' }, artifacts: [] }) }),
    { kind: 'SETTLED', runId: 'run-1', state: 'DEGRADED', contributions: 0 },
    '真实贡献 0 不得计 COMPLETED',
  );
  assert.deepEqual(
    resolveRecoveryAction({ ...base, run: run({ snapshot: { state: 'FAILED' } }) }),
    { kind: 'SETTLED', runId: 'run-1', state: 'FAILED', contributions: 0 },
  );
  assert.deepEqual(
    resolveRecoveryAction({ ...base, run: run({ snapshot: { state: 'QUEUED' } }) }),
    { kind: 'DISPATCH', runId: 'run-1', scope },
  );
});

test('永久与瞬态分开：已知 launch 前缀查无 Run → 永久死信；普通缺失/未知错误 → 瞬态退避', () => {
  assert.deepEqual(
    resolveRecoveryAction({ jobId: 'kreview:case-1:1', scope }),
    { kind: 'PERMANENT_FAILURE', reasonCode: 'RECOVERY_RUN_NOT_FOUND' },
  );
  assert.deepEqual(
    resolveRecoveryAction({ jobId: 'kcurate:case-1:1', scope }),
    { kind: 'PERMANENT_FAILURE', reasonCode: 'RECOVERY_RUN_NOT_FOUND' },
  );
  assert.deepEqual(
    resolveRecoveryAction({ jobId: 'run-unknown', scope }),
    { kind: 'TRANSIENT_FAILURE', reasonCode: 'RECOVERY_RUN_MISSING' },
  );
  assert.equal(isPermanentRecoveryError('SCHEDULER_SCOPE_INVALID'), true);
  assert.equal(isPermanentRecoveryError('EXECUTOR_BUSY'), false);
  assert.deepEqual(classifyReconcileError(Object.assign(new Error('x'), { code: 'RECOVERY_RUN_NOT_OWNED' })),
    { kind: 'PERMANENT_FAILURE', reasonCode: 'RECOVERY_RUN_NOT_OWNED' });
  assert.deepEqual(classifyReconcileError(Object.assign(new Error('x'), { code: 'EXECUTOR_BUSY' })), { kind: 'MISSING' });
});
