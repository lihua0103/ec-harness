/** A01-W2 队形泵周期审计去重测试（r3）：真实 createFormationService + 内存 deps（真实 runtime 内核
 *  计划、真实 start/pump 调用链）。验证队形无变化且语义已稳定的空拍不再逐拍重写预算停单 /
 *  计划评估 / 上下文分段三类审计；首次、实质变化（含逐步骤状态迁移与真实计量）与实际停单必记；
 *  budgetTransaction 注入时步骤落库、QUEUED 同步取消及其审计与预算审计同事务：审计写失败、
 *  提交失败、步骤落库失败均整体回滚（不吞、不记假停单），下一拍按同语义重试；事件消失后
 *  同态重现按首次重记；重启（同库新服务实例）首拍重记。
 *  预算取值全部显式：dvp.produce 场景声明 maxTotalTokens=4,000,000（scenarios.v1），扩限只升不降
 *  （budget-extension.ts mergeBudgetExtension），扩限用 base+1；分段用显式小阈值（overrides
 *  maxTokens=100/120）配 stepBudget=300 tokens 的有界步骤预算，不用数量级缩放。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { OrchestrationPlan } from '@ec-clinical/platform-runtime';
import type { Principal } from '../src/policy.js';
import type {
  FormationHandoffRecord, FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';
import type { BudgetExtensionField } from '../src/autonomy/budget-extension.js';
import type { ContextBudgetConfig } from '../src/orchestration/context-budget.js';
import { budgetStopResolution, createFormationService, type FormationServiceDeps } from '../src/formation-executor/formation-service.js';
import type { StepRunRequest } from '../src/formation-executor/formation-executor.js';
import { formationScenarioInput, planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { SCENARIOS_V1 } from '../src/scenarios/templates.v1.js';

const FORMATION_ID = 'form.a01';
const WORK_ID = 'work.a01';
const AT = '2026-12-24T00:00:00.000Z';
const PRINCIPAL: Principal = { actorId: 'operator.a01', kind: 'operator' };

/** 内存队形库：快照、尝试、交接、Run、计划版本、审计流水、注入故障与可变预算输入。 */
interface FakeStore {
  formations: Map<string, FormationSnapshot>;
  attempts: FormationStepAttemptRecord[];
  handoffs: FormationHandoffRecord[];
  runs: Map<string, { request: StepRunRequest; dispatched: boolean }>;
  plans: Map<string, OrchestrationPlanRecord>;
  audits: Array<{ actorId: string; action: string; target: string; details: Record<string, unknown> }>;
  failActions: Set<string>;
  tokenUsage: number;
  budgetExtension: Partial<Record<BudgetExtensionField, number>> | undefined;
  contextOverrides: Readonly<Record<string, ContextBudgetConfig>> | undefined;
  /** r3：budgetTransaction 提交失败模拟（action 已执行、提交抛错）。 */
  failCommit: boolean;
  /** r3：步骤落库失败模拟（formationStepUpdate 对这些步骤返回 false）。 */
  stepUpdateFail: Set<string>;
  /** R1-C/r1（QA01）：计划状态 CAS 失配模拟（orchestrationPlanStatusSet 恒返回 false）。 */
  planCasFail: boolean;
  /** R1-C/r1（QA01）：计划插入故障模拟（orchestrationPlanInsert 抛错）。 */
  planInsertFail: boolean;
}

const createStore = (): FakeStore => ({
  formations: new Map(),
  attempts: [],
  handoffs: [],
  runs: new Map(),
  plans: new Map(),
  audits: [],
  failActions: new Set(),
  tokenUsage: 0,
  budgetExtension: undefined,
  contextOverrides: undefined,
  failCommit: false,
  stepUpdateFail: new Set(),
  planCasFail: false,
  planInsertFail: false,
});

/** 把步骤补丁落到内存步骤行（与 formation-store 增量补丁同形）。 */
const patchedStep = (current: FormationStepRecord, patch: FormationStepPatch): FormationStepRecord => ({
  ...current,
  ...(patch.state !== undefined ? { state: patch.state } : {}),
  ...(patch.activeRunId !== undefined ? { activeRunId: patch.activeRunId ?? undefined } : {}),
  ...(patch.outputRevision !== undefined ? { outputRevision: patch.outputRevision } : {}),
  ...(patch.inputRevision !== undefined ? { inputRevision: patch.inputRevision } : {}),
  ...(patch.degradedTo !== undefined ? { degradedTo: patch.degradedTo } : {}),
  ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
  updatedAt: patch.updatedAt,
});

/** 装配真实 createFormationService 的内存 deps：内置 dvp.produce 场景 + 场景派生计划走真实 start。
 *  FormationPortsDeps 的完整形状由生产接线（src/service.ts）保证；此处提供泵路径用到的全部端口。
 *  useBudgetTransaction=true 时注入真实回滚语义的同步事务：快照队形与审计流水，action 抛错
 *  （含模拟提交失败）即整体还原并原样上抛——与 PG store.transaction（同连接 BEGIN/ROLLBACK，
 *  事务内 audit 直接追加）同成败语义。 */
const buildService = (
  store: FakeStore,
  stepBudget?: { tokens: number; durationMs: number },
  useBudgetTransaction = false,
  launchTransaction?: FormationServiceDeps['launchTransaction'],
  roleCardVerified?: FormationServiceDeps['roleCardVerified'],
): { store: FakeStore; service: ReturnType<typeof createFormationService>; plan: OrchestrationPlan; start: () => void } => {
  const scenario = SCENARIOS_V1.find((item) => item.id === 'dvp.produce');
  assert.ok(scenario !== undefined, '内置场景 dvp.produce 必须存在');
  const plan = planFromScenario({
    scenario,
    planId: 'plan.a01',
    version: 1,
    ...(stepBudget === undefined ? {} : { stepBudget }),
  });
  const deps = {
    enabled: (): boolean => true,
    now: (): string => AT,
    audit: (actorId: string, action: string, target: string, details: Record<string, unknown>): void => {
      if (store.failActions.has(action)) throw new Error(`AUDIT_WRITE_FAILED ${action}`);
      store.audits.push({ actorId, action, target, details });
    },
    formationLatestByWork: (workId: string): FormationSnapshot | undefined =>
      [...store.formations.values()].reverse().find((item) => item.formation.workId === workId),
    formationListActive: (): FormationSnapshot[] =>
      [...store.formations.values()].filter((item) => item.formation.state === 'ACTIVE'),
    formationGet: (formationId: string): FormationSnapshot | undefined => store.formations.get(formationId),
    formationInsert: (formation: FormationRecord, steps: readonly FormationStepRecord[]): void => {
      store.formations.set(formation.formationId, {
        formation,
        steps: steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn] })),
      });
    },
    formationStepUpdate: (formationId: string, stepId: string, patch: FormationStepPatch): boolean => {
      if (store.stepUpdateFail.has(stepId)) return false;
      const snapshot = store.formations.get(formationId);
      const index = snapshot?.steps.findIndex((step) => step.stepId === stepId) ?? -1;
      const current = snapshot?.steps[index];
      if (snapshot === undefined || index < 0 || current === undefined) return false;
      snapshot.steps[index] = patchedStep(current, patch);
      return true;
    },
    formationHandoffAppend: (handoff: FormationHandoffRecord): void => { store.handoffs.push(handoff); },
    formationAttemptInsert: (record: FormationStepAttemptRecord): void => { store.attempts.push(record); },
    formationAttemptSettle: (
      formationId: string,
      stepId: string,
      attempt: number,
      outcome: FormationAttemptOutcome,
      settledAt: string,
    ): boolean => {
      const target = store.attempts.find((item) => item.formationId === formationId && item.stepId === stepId
        && item.attempt === attempt && item.outcome === null);
      if (target === undefined) return false;
      target.outcome = outcome;
      target.settledAt = settledAt;
      return true;
    },
    formationAttemptByRun: (runId: string): FormationStepAttemptRecord | undefined =>
      store.attempts.find((item) => item.runId === runId),
    scenarioOf: (scenarioId: string, _plan: OrchestrationPlan) =>
      (scenarioId === scenario.id ? formationScenarioInput(scenario, plan) : undefined),
    scenarioById: (id: string) => (id === scenario.id ? scenario : undefined),
    defaultScenarioIdOf: (): string | undefined => undefined,
    activeRunForWork: (): undefined => undefined,
    orchestrationPlanGet: (planId: string, version: number): OrchestrationPlanRecord | undefined =>
      store.plans.get(`${planId}@${String(version)}`),
    orchestrationPlanInsert: (record: OrchestrationPlanRecord): void => {
      if (store.planInsertFail) throw new Error('PLAN_INSERT_FAILED');
      store.plans.set(`${record.planId}@${String(record.version)}`, record);
    },
    orchestrationPlanList: (workId: string): OrchestrationPlanRecord[] =>
      [...store.plans.values()].filter((record) => record.workId === workId).sort((a, b) => a.version - b.version),
    orchestrationPlanActive: (workId: string): OrchestrationPlanRecord | undefined => {
      const active = [...store.plans.values()]
        .filter((record) => record.workId === workId && record.status === 'ACTIVE')
        .sort((a, b) => a.version - b.version);
      return active[active.length - 1];
    },
    orchestrationPlanStatusSet: (
      planId: string,
      version: number,
      status: OrchestrationPlanRecord['status'],
      expected: OrchestrationPlanRecord['status'],
    ): boolean => {
      if (store.planCasFail) return false;
      const record = store.plans.get(`${planId}@${String(version)}`);
      if (record === undefined || record.status !== expected) return false;
      record.status = status;
      return true;
    },
    roleExists: (): boolean => true,
    usageTokensForWork: (): number => store.tokenUsage,
    budgetExtensionForWork: (): Partial<Record<BudgetExtensionField, number>> | undefined => store.budgetExtension,
    get contextBudgetOverrides() { return store.contextOverrides; },
    runBindingPending: (): boolean => false,
    createStepRun: (request: StepRunRequest, _initiator: Principal): string => {
      const runId = `${request.formationId}:${request.stepId}:${String(request.attempt)}`;
      store.runs.set(runId, { request, dispatched: false });
      return runId;
    },
    dispatchStepRun: async (runId: string, _principal: Principal): Promise<void> => {
      const run = store.runs.get(runId);
      if (run !== undefined) run.dispatched = true;
    },
    runResultOf: (): undefined => undefined,
    ...(useBudgetTransaction ? {
      budgetTransaction: <T>(action: () => T): T => {
        const before = new Map<string, FormationSnapshot>();
        for (const [key, snap] of store.formations) {
          before.set(key, { formation: { ...snap.formation }, steps: snap.steps.map((step) => ({ ...step })) });
        }
        // R1-C/r1（QA01）：计划行同库同连接，事务快照一并覆盖（含 status 原位突变，按行浅克隆还原）。
        const plansBefore = new Map<string, OrchestrationPlanRecord>();
        for (const [key, record] of store.plans) plansBefore.set(key, { ...record });
        const auditsBefore = store.audits.length;
        try {
          const result = action();
          if (store.failCommit) throw new Error('BUDGET_TX_COMMIT_FAILED');
          return result;
        } catch (error) {
          store.formations.clear();
          for (const [key, snap] of before) store.formations.set(key, snap);
          store.plans.clear();
          for (const [key, record] of plansBefore) store.plans.set(key, record);
          store.audits.length = auditsBefore;
          throw error;
        }
      },
    } : {}),
    ...(launchTransaction === undefined ? {} : { launchTransaction }),
    ...(roleCardVerified === undefined ? {} : { roleCardVerified }),
  };
  const service = createFormationService(deps as unknown as FormationServiceDeps);
  const start = (): void => {
    service.start(WORK_ID, { plan, formationId: FORMATION_ID }, PRINCIPAL);
  };
  return { store, service, plan, start };
};

/** 把预算推到必然耗尽：用量取「主路径基线与计划 maxTokens」较大者的 10 倍（NFR-13 倍数上限内必超）。
 *  dvp.produce：基线=8 步 ×600,000=4,800,000，计划 maxTokens=4,000,000 → 用量 48,000,001。 */
const exhaustBudget = (store: FakeStore, plan: OrchestrationPlan): void => {
  const baselineTokens = plan.steps.reduce((sum, step) => sum + step.budget.tokens, 0);
  store.tokenUsage = Math.max(baselineTokens, plan.budget.maxTokens ?? 0) * 10 + 1;
};

const budgetAudits = (store: FakeStore): Array<Record<string, unknown>> =>
  store.audits.filter((item) => item.action === 'FORMATION_BUDGET_EXHAUSTED').map((item) => item.details);

const countOf = (store: FakeStore, action: string): number =>
  store.audits.filter((item) => item.action === action).length;

const stepRow = (store: FakeStore, stepId: string): FormationStepRecord => {
  const row = store.formations.get(FORMATION_ID)?.steps.find((item) => item.stepId === stepId);
  assert.ok(row !== undefined, `步骤 ${stepId} 必须存在`);
  return row;
};

test('A01 停单到空与无变化分离：首拍实际停单必记，停单收敛拍重记一次，已稳定空拍零新增', async () => {
  const store = createStore();
  const { service, plan, start } = buildService(store);
  start();
  exhaustBudget(store, plan);
  await service.pump(PRINCIPAL);
  const first = budgetAudits(store)[0];
  assert.ok(first !== undefined, '首拍预算耗尽必记一次');
  assert.ok(Array.isArray(first.stopped) && (first.stopped as unknown[]).length >= 1, '首拍带真实非空 stopped');
  assert.equal(first.usedSteps, 0, '首拍计量为停单前快照');
  assert.ok(countOf(store, 'FORMATION_PLAN_REVISED') >= 1, '评估非 PENDING 时生成一次计划修订');
  // 停单到空/状态收敛：步骤与计量实质变化 → 该拍如实重记一次（不是空拍）。
  await service.pump(PRINCIPAL);
  const second = budgetAudits(store)[1];
  assert.ok(second !== undefined, '停单后的状态收敛拍如实重记');
  assert.ok(
    second.usedSteps !== first.usedSteps
    || JSON.stringify(second.stopped) !== JSON.stringify(first.stopped),
    '重记由步骤实质变化驱动（usedSteps 或停止清单不同）',
  );
  // 已稳定空拍双次：语义逐字相同的两拍零新增（payload 含真实计量、不含纯墙钟，固定钟下逐字相等）。
  await service.pump(PRINCIPAL);
  const third = budgetAudits(store)[2];
  assert.ok(third === undefined, '已稳定空拍不重写预算停单审计');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 0, '空拍无吞错留痕');
  const stoppedState = stepRow(store, 'contribute-1').state;
  assert.ok(stoppedState === 'SKIPPED' || stoppedState === 'DEGRADED', '停单落库保持终态');
});

test('A01 实质变化必记：扩限 base+1 抬高限值重记；重新可停的步骤实际停单必记（不受签名去重约束）', async () => {
  const store = createStore();
  const { service, plan, start } = buildService(store);
  start();
  exhaustBudget(store, plan);
  await service.pump(PRINCIPAL);
  await service.pump(PRINCIPAL);
  await service.pump(PRINCIPAL);
  assert.equal(budgetAudits(store).length, 2, '进入本用例前语义已稳定（停单+收敛各记一次）');
  // 扩限只升不降（budget-extension.ts:90-106）：base+1 是唯一有效扩限方向；用量 10 倍基线仍超限。
  store.budgetExtension = { maxTokens: (plan.budget.maxTokens ?? 0) + 1 };
  await service.pump(PRINCIPAL);
  const raised = budgetAudits(store)[2];
  assert.ok(raised !== undefined, '限值实质变化必记');
  assert.equal(raised.maxTokens, (plan.budget.maxTokens ?? 0) + 1, '新审计带合并后的扩限值');
  const snapshot = store.formations.get(FORMATION_ID);
  assert.ok(snapshot !== undefined);
  // 首拍审计内容副本：固定首拍 stopped 清单（{stepId,tier,state:SKIPPED|DEGRADED,degradedTo?}[]）再重开。
  const first = budgetAudits(store)[0];
  assert.ok(first !== undefined, '首拍预算审计必在');
  const firstAuditText = JSON.stringify(first);
  type StoppedProjection = { stepId: string; tier: string; state: string; degradedTo?: string };
  const firstStopped = JSON.parse(JSON.stringify(first.stopped)) as StoppedProjection[];
  assert.ok(firstStopped.length >= 1, '首拍停单清单非空');
  assert.ok(firstStopped.some((entry) => entry.stepId === 'contribute-1'), '停单清单含主路径 contribute-1');
  const targetIds = new Set<string>();
  for (const entry of firstStopped) {
    assert.ok(stepRow(store, entry.stepId), `停单目标 ${entry.stepId} 是真实步骤`);
    assert.ok(entry.state === 'SKIPPED' || entry.state === 'DEGRADED', `停单目标 ${entry.stepId} 终态合法`);
    targetIds.add(entry.stepId);
  }
  // 实际停单必记（force）：仅重开首拍实际停过的目标为 PENDING——PENDING 在可停集合
  // （degrade-order.ts:48-49 STOPPABLE_STATES=PENDING/RUNNING/UNKNOWN，FAILED 终态不在其中），
  // 本拍真实落库停单 → hasWritableStop 强制写（formation-service.ts:785-800），不受签名去重约束；
  // 独立复核等非目标不重开、不被误停。
  const othersBefore = snapshot.steps
    .filter((row) => !targetIds.has(row.stepId))
    .map((row) => ({ stepId: row.stepId, state: row.state, degradedTo: row.degradedTo }));
  // 小函数复用：重开目标置 PENDING、stepId 排序副本、核对某拍投影/实体/非目标/首审。
  const reopenTargetsToPending = (): void => {
    for (const entry of firstStopped) stepRow(store, entry.stepId).state = 'PENDING';
  };
  const sortedByStepId = (entries: StoppedProjection[]): StoppedProjection[] =>
    [...entries].sort((a, b) => (a.stepId < b.stepId ? -1 : a.stepId > b.stepId ? 1 : 0));
  const assertForceBeat = (details: Record<string, unknown>, label: string): void => {
    const stopped = JSON.parse(JSON.stringify(details.stopped)) as StoppedProjection[];
    assert.ok(stopped.length >= 1, `${label} 停单投影非空`);
    assert.deepEqual(
      sortedByStepId(stopped),
      sortedByStepId(firstStopped),
      `${label} stopped 与首拍停止投影精确一致（顺序无契约，按 stepId 排序副本比较，不改原对象）`,
    );
    for (const entry of firstStopped) {
      const row = stepRow(store, entry.stepId);
      assert.equal(row.state, entry.state, `${label} 目标 ${entry.stepId} 重新落相同终态`);
      if (entry.state === 'DEGRADED') {
        assert.ok(
          typeof entry.degradedTo === 'string' && entry.degradedTo.trim() !== '',
          `${label} 降级目标 ${entry.stepId} 首拍投影去向为非空字符串（先拍投影再比实体，防 undefined 假绿）`,
        );
        assert.equal(row.degradedTo, entry.degradedTo, `${label} 降级目标 ${entry.stepId} 降级去向与首拍审计精确一致`);
      }
    }
    assert.deepEqual(
      snapshot.steps
        .filter((row) => !targetIds.has(row.stepId))
        .map((row) => ({ stepId: row.stepId, state: row.state, degradedTo: row.degradedTo })),
      othersBefore,
      `${label} 非目标（独立复核等）状态逐项不变`,
    );
    assert.equal(JSON.stringify(budgetAudits(store)[0]), firstAuditText, `${label} 首条审计未被改写`);
  };
  // 第4拍：仅重开目标为 PENDING 并实际停单，必记一次；投影与首拍精确一致。
  reopenTargetsToPending();
  await service.pump(PRINCIPAL);
  assert.equal(budgetAudits(store).length, 4, '重开目标本拍实际停单必记（第4拍）');
  const fourth = budgetAudits(store)[3];
  assert.ok(fourth !== undefined, '第4拍 force 停单审计在');
  assertForceBeat(fourth, '第4拍');
  const fourthAuditText = JSON.stringify(fourth);
  // 第5拍：再次同样重开 PENDING——入拍逐步骤状态表（目标 PENDING、非目标不变）与预算计量
  // （usedSteps/usedTokens/角色计量）同第4拍，语义签名逐项相同（签名只排除纯墙钟，
  // formation-service.ts:742-760），仍必须多记一条：证明重记来自 force 而非状态变化刷签名。
  reopenTargetsToPending();
  await service.pump(PRINCIPAL);
  assert.equal(budgetAudits(store).length, 5, '同签名 force 仍必记（第5拍）');
  const fifth = budgetAudits(store)[4];
  assert.ok(fifth !== undefined, '第5拍 force 停单审计在');
  assert.equal(fifth.reason, fourth.reason, '第5拍与第4拍停单原因一致');
  assert.equal(fifth.usedSteps, fourth.usedSteps, '第5拍与第4拍入拍步骤计量一致');
  assert.equal(fifth.usedTokens, fourth.usedTokens, '第5拍与第4拍用量计量一致');
  assert.equal(fifth.releaseAllowed, fourth.releaseAllowed, '第5拍与第4拍放行判定一致');
  assert.equal(JSON.stringify(fifth.stopped), JSON.stringify(fourth.stopped), '第5拍与第4拍停止投影逐字一致');
  assert.equal(JSON.stringify(fifth.notDone), JSON.stringify(fourth.notDone), '第5拍与第4拍未完成清单一致');
  assert.equal(JSON.stringify(fifth.roleStepTokens), JSON.stringify(fourth.roleStepTokens), '第5拍与第4拍角色计量一致');
  assertForceBeat(fifth, '第5拍');
  assert.equal(JSON.stringify(budgetAudits(store)[3]), fourthAuditText, '第4拍审计未被第5拍改写');
  // 第6拍（负例）：独立把相同目标置为 FAILED——FAILED 是终态，不在可停集合（degrade-order.ts:48-49），
  // 本拍无可停单（stopped=[]）且目标实体保持 FAILED 不被覆写；逐步骤状态表实质变化仍如实记一次。
  for (const entry of firstStopped) stepRow(store, entry.stepId).state = 'FAILED';
  await service.pump(PRINCIPAL);
  assert.equal(budgetAudits(store).length, 6, 'FAILED 状态实质变化如实记一次（第6拍）');
  const sixth = budgetAudits(store)[5];
  assert.ok(sixth !== undefined, '第6拍审计在');
  assert.deepEqual(sixth.stopped, [], 'FAILED 终态不可再停：本拍 stopped 为空投影');
  for (const entry of firstStopped) {
    assert.equal(stepRow(store, entry.stepId).state, 'FAILED', `目标 ${entry.stepId} 保持 FAILED 不被覆写`);
  }
  assert.deepEqual(
    snapshot.steps
      .filter((row) => !targetIds.has(row.stepId))
      .map((row) => ({ stepId: row.stepId, state: row.state, degradedTo: row.degradedTo })),
    othersBefore,
    '第6拍非目标状态逐项不变',
  );
  assert.equal(JSON.stringify(budgetAudits(store)[0]), firstAuditText, '首条审计未被改写');
});

test('A01 r3 事务回滚：预算审计写失败整体回滚步骤落库，下一拍按同语义重试成功', async () => {
  const store = createStore();
  const { service, plan, start } = buildService(store, undefined, true);
  start();
  exhaustBudget(store, plan);
  store.failActions.add('FORMATION_BUDGET_EXHAUSTED');
  await service.pump(PRINCIPAL);
  assert.equal(budgetAudits(store).length, 0, '审计写失败零预算停单审计');
  assert.equal(stepRow(store, 'contribute-1').state, 'PENDING', '审计抛错随事务整体回滚（步骤未停）');
  assert.ok(countOf(store, 'FORMATION_PUMP_FAILED') >= 1, '回滚异常显式留痕');
  store.failActions.delete('FORMATION_BUDGET_EXHAUSTED');
  await service.pump(PRINCIPAL);
  const retry = budgetAudits(store)[0];
  assert.ok(retry !== undefined, '下一拍按同语义重试并落审计');
  assert.ok(Array.isArray(retry.stopped) && (retry.stopped as unknown[]).length >= 1, '重试审计带真实非空 stopped');
  const state = stepRow(store, 'contribute-1').state;
  assert.ok(state === 'SKIPPED' || state === 'DEGRADED', '重试拍真实停单落终态');
});

test('A01 r3 事务提交失败：action 已执行但提交抛错同样回滚，下一拍重试成功', async () => {
  const store = createStore();
  const { service, plan, start } = buildService(store, undefined, true);
  start();
  exhaustBudget(store, plan);
  store.failCommit = true;
  await service.pump(PRINCIPAL);
  assert.equal(budgetAudits(store).length, 0, '提交失败回滚含已写的停单审计');
  assert.equal(stepRow(store, 'contribute-1').state, 'PENDING', '提交失败整体回滚（步骤未停）');
  assert.ok(countOf(store, 'FORMATION_PUMP_FAILED') >= 1, '提交失败显式留痕');
  store.failCommit = false;
  await service.pump(PRINCIPAL);
  assert.equal(budgetAudits(store).length, 1, '下一拍按同语义重试成功');
  const retry = budgetAudits(store)[0];
  assert.ok(retry !== undefined && Array.isArray(retry.stopped) && (retry.stopped as unknown[]).length >= 1);
});

test('A01 r3 落库失败不记假停单：stepUpdate 返回 false 抛错回滚，重试拍不把失败当真实停单', async () => {
  const store = createStore();
  const { service, plan, start } = buildService(store, undefined, true);
  start();
  exhaustBudget(store, plan);
  store.stepUpdateFail.add('contribute-1');
  await service.pump(PRINCIPAL);
  assert.equal(budgetAudits(store).length, 0, '落库失败零审计（不记假停单）');
  assert.equal(stepRow(store, 'contribute-1').state, 'PENDING', '失败步骤未被落终态');
  assert.ok(countOf(store, 'FORMATION_PUMP_FAILED') >= 1, '落库失败抛错留痕');
  store.stepUpdateFail.delete('contribute-1');
  await service.pump(PRINCIPAL);
  assert.equal(budgetAudits(store).length, 1, '下一拍重试成功');
  const state = stepRow(store, 'contribute-1').state;
  assert.ok(state === 'SKIPPED' || state === 'DEGRADED', '重试后真实停单落终态');
});

test('A01 分段：实质不变空拍去重；同数量不同内容重记；事件消失清签名、同态重现按首次重记', async () => {
  const store = createStore();
  const { service, start, plan } = buildService(store, { tokens: 300, durationMs: 60000 });
  start();
  const overridesFor = (maxTokens: number): Readonly<Record<string, ContextBudgetConfig>> =>
    Object.fromEntries(plan.steps.map((step) => [step.roleId, { maxTokens, segmentPolicy: 'fixed-window' }]));
  const snapshot = store.formations.get(FORMATION_ID);
  assert.ok(snapshot !== undefined);
  // 并发上限压到 1 并占用唯一认领槽，保持其余 7 步持续 PENDING（每拍分段重算的前提）。
  (snapshot.formation as { maxConcurrency: number }).maxConcurrency = 1;
  const blocker = snapshot.steps.find((row) => row.state === 'PENDING');
  assert.ok(blocker !== undefined);
  blocker.state = 'RUNNING';
  blocker.activeRunId = 'run.a01.block';
  blocker.attempts = 1;
  store.contextOverrides = overridesFor(100);
  await service.pump(PRINCIPAL);
  assert.equal(countOf(store, 'FORMATION_CONTEXT_SEGMENTED'), 1, '首拍分段审计必记');
  assert.equal(countOf(store, 'FORMATION_CONTEXT_SOURCE_MISSING'), 1, '来源未注入时缺口审计同拍必记');
  const firstSegmented = store.audits.find((item) => item.action === 'FORMATION_CONTEXT_SEGMENTED');
  const firstMissing = store.audits.find((item) => item.action === 'FORMATION_CONTEXT_SOURCE_MISSING');
  assert.ok(firstSegmented !== undefined && firstMissing !== undefined, '两条首记审计均在');
  const segmentedText = JSON.stringify(firstSegmented.details);
  const missingText = JSON.stringify(firstMissing.details);
  await service.pump(PRINCIPAL);
  assert.equal(countOf(store, 'FORMATION_CONTEXT_SEGMENTED'), 1, '分段实质不变的空拍不重写');
  assert.equal(countOf(store, 'FORMATION_CONTEXT_SOURCE_MISSING'), 1, '缺口审计同签名去重');
  assert.equal(JSON.stringify(firstSegmented.details), segmentedText, '同态重复拍不改写首条分段审计内容');
  assert.equal(JSON.stringify(firstMissing.details), missingText, '同态重复拍不改写首条缺口审计内容');
  // 同数量不同内容：maxTokens 100→120，300 tokens 仍切 3 段，但区间边界不同 → 必须重记。
  const segmentCountOf = (details: Record<string, unknown>): number =>
    (details.steps as Array<{ segments: unknown[] }>).reduce((sum, entry) => sum + entry.segments.length, 0);
  const countAt100 = segmentCountOf(firstSegmented.details);
  store.contextOverrides = overridesFor(120);
  await service.pump(PRINCIPAL);
  const secondSegments = store.audits.filter((item) => item.action === 'FORMATION_CONTEXT_SEGMENTED')[1];
  assert.ok(secondSegments !== undefined, '分段内容变化重记');
  assert.equal(segmentCountOf(secondSegments.details), countAt100, '段数相同而内容不同仍被识别');
  // 事件消失：全部步骤离开 PENDING → 分段审计消失且签名清空；同态重现（步骤回 PENDING）→ 按首次重记。
  for (const row of snapshot.steps) {
    if (row.state === 'PENDING') row.state = 'RUNNING';
  }
  await service.pump(PRINCIPAL);
  assert.equal(countOf(store, 'FORMATION_CONTEXT_SEGMENTED'), 2, '分段事件消失不写审计');
  const revived = snapshot.steps.find((row) => row.stepId === 'review');
  assert.ok(revived !== undefined);
  revived.state = 'PENDING';
  await service.pump(PRINCIPAL);
  assert.equal(countOf(store, 'FORMATION_CONTEXT_SEGMENTED'), 3, '同态重现不被旧签名误吞');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 0);
});

test('A01 重启首拍重记：同库新服务实例签名内存态清空，下一拍按首次重记预算停单审计', async () => {
  const store = createStore();
  const first = buildService(store);
  first.start();
  exhaustBudget(store, first.plan);
  await first.service.pump(PRINCIPAL);
  await first.service.pump(PRINCIPAL);
  await first.service.pump(PRINCIPAL);
  assert.equal(budgetAudits(store).length, 2, '同实例停单+收敛后空拍不重写');
  const second = buildService(store);
  await second.service.pump(PRINCIPAL);
  assert.equal(budgetAudits(store).length, 3, '重启（新实例）首拍重记');
});

test('A01 r4 双路一致：注入与不注入 budgetTransaction 均发首拍预算审计，重复空拍无新增', async () => {
  for (const useBudgetTransaction of [false, true]) {
    const store = createStore();
    const { service, plan, start } = buildService(store, undefined, useBudgetTransaction);
    start();
    exhaustBudget(store, plan);
    await service.pump(PRINCIPAL);
    assert.equal(budgetAudits(store).length, 1, `首拍预算审计必发（tx=${String(useBudgetTransaction)}）`);
    // 收敛拍：首拍停单后停单清单/计量收敛，实质变化如实重记一次；先收敛再比较稳定空拍。
    await service.pump(PRINCIPAL);
    const stable = budgetAudits(store).length;
    await service.pump(PRINCIPAL);
    assert.equal(budgetAudits(store).length, stable, `稳定空拍无新增（tx=${String(useBudgetTransaction)}）`);
  }
});

test('A01 W1c：launchTransaction 注入时启动在同步批事务内、createStepRun 带真实发起人、提交后才派发；未注入保持原行为', async () => {
  for (const useLaunchTx of [false, true]) {
    const store = createStore();
    const txCalls: string[] = [];
    const createdInTx: Array<{ request: StepRunRequest; initiator: Principal | undefined }> = [];
    const launchTx: NonNullable<FormationServiceDeps['launchTransaction']> = (formationId, launch) => {
      txCalls.push(formationId);
      return launch((request, initiator) => {
        assert.ok(initiator !== undefined, '事务内 createStepRun 必须带发起人（不丢身份）');
        assert.equal(initiator.actorId, 'operator.a01', '发起人 actorId 真实传递且非空');
        assert.equal(initiator.kind, 'operator', '发起人 kind 真实传递');
        createdInTx.push({ request, initiator });
        const runId = `${request.formationId}:${request.stepId}:${String(request.attempt)}`;
        store.runs.set(runId, { request, dispatched: false });
        return runId;
      });
    };
    const { service, start } = buildService(store, undefined, false, useLaunchTx ? launchTx : undefined);
    start();
    await service.pump(PRINCIPAL);
    assert.equal(txCalls.length, useLaunchTx ? 1 : 0, `注入时启动在事务回调内（tx=${String(useLaunchTx)}）`);
    assert.equal(createdInTx.length, useLaunchTx ? store.runs.size : 0, `事务内真实创建（tx=${String(useLaunchTx)}）`);
    assert.ok(store.runs.size >= 1, `完成建 Run 与认领（tx=${String(useLaunchTx)}）`);
    const dispatched = [...store.runs.values()].filter((run) => run.dispatched).length;
    assert.equal(dispatched, store.runs.size, `派发发生在事务退出后（tx=${String(useLaunchTx)}）`);
  }
});

/** R1-C/r4 测试夹具：可回滚 launchTransaction 假件——真实回调次序（launch(factory) 一次进入、
 *  逐请求建 Run、批中抛错即整批还原并原样上抛），还原覆盖审计流水、Run、队形快照与尝试行，
 *  与 PG store.transaction 同连接 BEGIN/ROLLBACK 同成败语义。 */
const rollbackableLaunchTxOf = (store: FakeStore): {
  box: { failOnStepId: string | undefined };
  tx: NonNullable<FormationServiceDeps['launchTransaction']>;
} => {
  const box: { failOnStepId: string | undefined } = { failOnStepId: undefined };
  const tx: NonNullable<FormationServiceDeps['launchTransaction']> = (formationId, launch) => {
    const auditsMark = store.audits.length;
    const attemptsMark = store.attempts.length;
    const formationsMark = new Map(store.formations);
    const runsMark = new Set(store.runs.keys());
    try {
      return launch((request) => {
        if (request.stepId === box.failOnStepId) throw new Error(`simulated mid-batch failure: ${request.stepId}`);
        const runId = `${request.formationId}:${request.stepId}:${String(request.attempt)}`;
        store.runs.set(runId, { request, dispatched: false });
        return runId;
      });
    } catch (error) {
      store.audits.length = auditsMark;
      store.attempts.length = attemptsMark;
      store.formations = new Map(formationsMark);
      for (const runId of [...store.runs.keys()]) {
        if (!runsMark.has(runId)) store.runs.delete(runId);
      }
      throw error;
    }
  };
  return { box, tx };
};

test('R1-C r4 CR-01 同事务回滚不留暂存键：暂缓审计随批回滚、下一拍补记恰一次、再拍零重记', async () => {
  const store = createStore();
  const verified = new Set<string>();
  const { box, tx } = rollbackableLaunchTxOf(store);
  const { service, plan, start } = buildService(store, undefined, false, tx, (roleId) => verified.has(roleId));
  for (const step of plan.steps) verified.add(step.roleId);
  start();
  const [stepA, stepB] = twoTargetsOf(store);
  verified.delete(stepA.roleId);
  isolateTwoReady(store, plan, [stepA.stepId, stepB.stepId]);
  box.failOnStepId = stepB.stepId;
  await service.pump(PRINCIPAL).catch(() => undefined);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 0, '回滚抹掉本拍暂缓审计且 memo 不留键');
  box.failOnStepId = undefined;
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, '下一拍按首次重记恰一次');
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, '再拍持续暂缓零重记（无嵌套回滚残留）');
});

test('R1-C r4 CR-01 放行清键进暂存：清键批失败回滚不清已提交键、重撤不重记，成功放行真清后再撤按首次重记', async () => {
  const store = createStore();
  const verified = new Set<string>();
  const { box, tx } = rollbackableLaunchTxOf(store);
  const { service, plan, start } = buildService(store, undefined, false, tx, (roleId) => verified.has(roleId));
  for (const step of plan.steps) verified.add(step.roleId);
  start();
  const [stepA, stepB] = twoTargetsOf(store);
  verified.delete(stepA.roleId);
  isolateTwoReady(store, plan, [stepA.stepId, stepB.stepId]);
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, 'A 暂缓键随提交生效');
  verified.add(stepA.roleId);
  box.failOnStepId = stepB.stepId;
  await service.pump(PRINCIPAL).catch(() => undefined);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, '放行清键随批回滚：已提交键不清');
  verified.delete(stepA.roleId);
  box.failOnStepId = undefined;
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, '键仍在：重撤不重记');
  verified.add(stepA.roleId);
  await service.pump(PRINCIPAL);
  const rowA = stepRow(store, stepA.stepId);
  rowA.state = 'PENDING';
  rowA.attempts = 0;
  verified.delete(stepA.roleId);
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 2, '成功放行真清键后，再撤按首次重记');
});

test('A01 r5 budgetStopResolution 纯函数：substitute 优先于场景 degradable 表，均无落 SKIPPED 不带去向', () => {
  // 独立常量纯输入，与真实泵断言分开（禁伪造真实场景）；角色值沿用场景口径：
  // scenarios.v1.ts:19 contribute-1 仲裁 clinical.dm-lead、:11 主笔 clinical.dm-programmer。
  const degradable = { 'contribute-1': 'clinical.dm-lead' };
  assert.deepEqual(
    budgetStopResolution({ stepId: 'contribute-1' }, degradable),
    { state: 'DEGRADED', degradedTo: 'clinical.dm-lead' },
    'contribute-1 命中 degradable 表且无 substitute → DEGRADED + 表内去向',
  );
  assert.deepEqual(
    budgetStopResolution({ stepId: 'contribute-1', substitute: 'clinical.dm-programmer' }, degradable),
    { state: 'DEGRADED', degradedTo: 'clinical.dm-programmer' },
    '显式 substitute 优先于 degradable 表 → DEGRADED + substitute 值',
  );
  assert.deepEqual(
    budgetStopResolution({ stepId: 'contribute-1' }, {}),
    { state: 'SKIPPED' },
    'substitute 与 degradable 表均无 → SKIPPED 且不带 degradedTo',
  );
});

test('R1-C QA01 计划修订 CAS 失配：零插入零成功审计、旧版保持 ACTIVE、本拍不基于过期计划派发，恢复拍按首次出修订', async () => {
  const store = createStore();
  store.planCasFail = true;
  const { service, plan, start } = buildService(store);
  start();
  exhaustBudget(store, plan);
  const runsBefore = store.runs.size;
  const result = await service.pump(PRINCIPAL);
  assert.equal(result.launched, 0, 'CAS 失配拍不启动（本拍不基于过期计划派发）');
  assert.equal(store.runs.size, runsBefore, 'CAS 失配拍零新建 Run');
  assert.equal(countOf(store, 'FORMATION_PLAN_REVISED'), 0, 'CAS 失配不记成功审计');
  assert.equal(store.plans.has('plan.a01@2'), false, 'CAS 失配零插入');
  const v1 = store.plans.get('plan.a01@1');
  assert.ok(v1 !== undefined && v1.status === 'ACTIVE', 'CAS 失配后旧版保持 ACTIVE');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 0, 'CAS 失配是良性并发失败，不作泵故障留痕');
  assert.equal(countOf(store, 'FORMATION_PLAN_EVALUATED'), 1, '评估审计照常留痕');
  // 恢复拍：CAS 通过即按首次出修订（同一评估语义此前未记成功）。
  store.planCasFail = false;
  await service.pump(PRINCIPAL);
  assert.equal(countOf(store, 'FORMATION_PLAN_REVISED'), 1, '恢复拍成功出一次修订审计');
  const v2 = store.plans.get('plan.a01@2');
  assert.ok(v2 !== undefined && v2.status === 'ACTIVE' && v2.parentVersion === 1, '恢复拍插入 v2 ACTIVE 且指向 v1');
  assert.equal(store.plans.get('plan.a01@1')?.status, 'SUPERSEDED', '恢复拍旧版置 SUPERSEDED');
});

test('R1-C QA01 计划修订插入故障（注入事务）：整体回滚旧版保持 ACTIVE，异常按泵级控错留痕', async () => {
  const store = createStore();
  const { service, plan, start } = buildService(store, undefined, true);
  start();
  store.planInsertFail = true;
  exhaustBudget(store, plan);
  const result = await service.pump(PRINCIPAL);
  assert.equal(result.launched, 0, '落库异常拍不启动');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 1, '异常不吞，泵级留痕');
  assert.equal(countOf(store, 'FORMATION_PLAN_REVISED'), 0, '失败路径不记成功审计');
  assert.equal(store.plans.has('plan.a01@2'), false, '事务回滚零残留新版');
  assert.equal(store.plans.get('plan.a01@1')?.status, 'ACTIVE', '事务回滚旧版还原为 ACTIVE');
});

test('R1-C QA01 计划修订审计故障（注入事务）：审计写失败整体回滚，不吞错', async () => {
  const store = createStore();
  store.failActions.add('FORMATION_PLAN_REVISED');
  const { service, plan, start } = buildService(store, undefined, true);
  start();
  exhaustBudget(store, plan);
  const result = await service.pump(PRINCIPAL);
  assert.equal(result.launched, 0, '审计异常拍不启动');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 1, '异常不吞，泵级留痕');
  assert.equal(countOf(store, 'FORMATION_PLAN_REVISED'), 0, '审计写失败零残留审计');
  assert.equal(store.plans.has('plan.a01@2'), false, '审计写失败回滚零插入');
  assert.equal(store.plans.get('plan.a01@1')?.status, 'ACTIVE', '审计写失败回滚旧版还原');
});

test('R1-C QA02 派步前角色卡现值核验：注入即强制、暂缓可恢复、受控审计不逐拍刷屏、其他合法步保原规则', async () => {
  const store = createStore();
  const verified = new Set<string>();
  const { service, plan, start } = buildService(store, undefined, false, undefined, (roleId) => verified.has(roleId));
  for (const step of plan.steps) verified.add(step.roleId);
  start();
  const first = plan.steps[0];
  assert.ok(first !== undefined, '场景计划必有首步');
  // 撤卡先于首拍：该步（就绪可派）被暂缓，其他合法步保原规则照常派发。
  const othersBefore = plan.steps.filter((step) => step.stepId !== first.stepId).map((step) => step.roleId);
  for (const roleId of new Set(othersBefore)) verified.add(roleId);
  verified.delete(first.roleId);
  const result = await service.pump(PRINCIPAL);
  assert.equal(store.runs.has(`${FORMATION_ID}:${first.stepId}:1`), false, '撤卡步本拍不建 Run');
  assert.equal(stepRow(store, first.stepId).state, 'PENDING', '撤卡步保持 PENDING（可恢复）');
  const blockedFirst = () =>
    store.audits.filter((item) => item.action === 'FORMATION_STEP_ROLECARD_BLOCKED'
      && item.details.stepId === first.stepId).length;
  assert.equal(blockedFirst(), 1, '撤卡暂缓留受控审计（首次）');
  assert.ok(result.launched >= 0, '泵正常返回');
  // 重复暂缓拍：审计零新增（无界刷屏被去重拦下）。
  await service.pump(PRINCIPAL);
  assert.equal(blockedFirst(), 1, '同态暂缓拍不重复刷审计');
  assert.equal(store.runs.has(`${FORMATION_ID}:${first.stepId}:1`), false, '持续撤卡不建 Run');
  // 恢复：核验放行后下一拍按原规则派发（可恢复），暂缓签名清除，之后再撤卡按首次重记。
  verified.add(first.roleId);
  await service.pump(PRINCIPAL);
  assert.ok(store.runs.has(`${FORMATION_ID}:${first.stepId}:1`), '核验恢复后按原规则派发');
  assert.equal(blockedFirst(), 1, '恢复拍不新增暂缓审计');
  assert.notEqual(stepRow(store, first.stepId).state, 'PENDING', '恢复后步骤进入认领态');
  verified.delete(first.roleId);
  await service.pump(PRINCIPAL);
  assert.equal(blockedFirst(), 1, '签名已清，之后同语义重撤按需重记（本拍无新可派实例则不重复）');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 0, '角色卡门不引入泵故障');
});

test('R1-C QA02 未装配角色卡核验口：延续旧语义照常派发（明确未注入不改变行为）', async () => {
  const store = createStore();
  const { service, plan, start } = buildService(store);
  start();
  assert.ok(plan.steps.length >= 1, '场景计划非空');
  await service.pump(PRINCIPAL);
  assert.ok(store.runs.size >= 1, '未装配时按旧语义派发');
  assert.equal(countOf(store, 'FORMATION_STEP_ROLECARD_BLOCKED'), 0, '未装配无角色卡审计');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 0, '未装配路径无故障');
});

/** R1-C/r3（CR-01）夹具：取队形内可同拍就绪的前两个非复核步骤（互不传递依赖——传递依赖会触发
 *  「主责未完成下游不得启动」存量闸导致候选永不入就绪集；行级 kind 按字段判断，stepId 'review'
 *  兜底），供双撤/一放一撤等门禁用例构造确定的就绪集。 */
const twoTargetsOf = (store: FakeStore): [FormationStepRecord, FormationStepRecord] => {
  const snapshot = store.formations.get(FORMATION_ID);
  assert.ok(snapshot !== undefined, '队形快照必须存在');
  const isReview = (row: FormationStepRecord): boolean =>
    (row as { kind?: string }).kind === 'review' || row.stepId === 'review';
  const rows = snapshot.steps.filter((row) => !isReview(row));
  const upstreamOf = (stepId: string): Set<string> => {
    const seen = new Set<string>();
    const walk = (id: string): void => {
      const row = snapshot.steps.find((item) => item.stepId === id);
      for (const dep of row?.dependsOn ?? []) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        walk(dep);
      }
    };
    walk(stepId);
    return seen;
  };
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];
      if (a === undefined || b === undefined) continue;
      if (upstreamOf(a.stepId).has(b.stepId) || upstreamOf(b.stepId).has(a.stepId)) continue;
      return [a, b];
    }
  }
  assert.ok(false, '场景必有可同拍就绪的两个非复核步骤');
  throw new Error('unreachable');
};

/** R1-C/r3（CR-01）夹具：队形内仅保留 keep 两步 PENDING（其余置 DONE）、并发上限抬到全量，
 *  使两步同拍就绪且因暂缓不派发而逐拍稳定就绪（门禁逐拍可见、状态确定）。 */
const isolateTwoReady = (store: FakeStore, plan: OrchestrationPlan, keep: [string, string]): void => {
  const snapshot = store.formations.get(FORMATION_ID);
  assert.ok(snapshot !== undefined, '队形快照必须存在');
  (snapshot.formation as { maxConcurrency: number }).maxConcurrency = Math.max(plan.steps.length, 2);
  for (const row of snapshot.steps) {
    if (row.stepId === keep[0] || row.stepId === keep[1]) {
      row.state = 'PENDING';
      row.activeRunId = undefined;
    } else {
      row.state = 'DONE';
      row.activeRunId = undefined;
    }
  }
};

const rolecardBlockedCountOf = (store: FakeStore, stepId: string): number =>
  store.audits.filter((item) => item.action === 'FORMATION_STEP_ROLECARD_BLOCKED'
    && item.details.stepId === stepId).length;

test('R1-C CR-01 双撤各自去重：两步同时暂缓各记一次，多拍稳定零刷屏、零建Run、无泵故障', async () => {
  const store = createStore();
  const verified = new Set<string>();
  const { service, plan, start } = buildService(store, undefined, false, undefined, (roleId) => verified.has(roleId));
  for (const step of plan.steps) verified.add(step.roleId);
  start();
  const [stepA, stepB] = twoTargetsOf(store);
  verified.delete(stepA.roleId);
  verified.delete(stepB.roleId);
  isolateTwoReady(store, plan, [stepA.stepId, stepB.stepId]);
  await service.pump(PRINCIPAL);
  await service.pump(PRINCIPAL);
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, '步骤A持续暂缓只记一次');
  assert.equal(rolecardBlockedCountOf(store, stepB.stepId), 1, '步骤B持续暂缓只记一次');
  assert.equal(countOf(store, 'FORMATION_STEP_ROLECARD_BLOCKED'), 2, '双撤合计恰两条（旧单槽逐拍覆盖刷屏已修）');
  assert.equal(store.runs.size, 0, '持续撤卡零建Run（不派）');
  assert.equal(stepRow(store, stepA.stepId).state, 'PENDING', '暂缓步A保持PENDING可恢复');
  assert.equal(stepRow(store, stepB.stepId).state, 'PENDING', '暂缓步B保持PENDING可恢复');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 0, '门禁不引入泵故障');
});

test('R1-C CR-01 一放一撤多拍与恢复重撤：放行只清本键不扰他键、不新增恢复审计，再撤按首次重记', async () => {
  const store = createStore();
  const verified = new Set<string>();
  const { service, plan, start } = buildService(store, undefined, false, undefined, (roleId) => verified.has(roleId));
  for (const step of plan.steps) verified.add(step.roleId);
  start();
  const [stepA, stepB] = twoTargetsOf(store);
  verified.delete(stepA.roleId);
  isolateTwoReady(store, plan, [stepA.stepId, stepB.stepId]);
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, 'A暂缓首记一次');
  assert.ok(store.runs.has(`${FORMATION_ID}:${stepB.stepId}:1`), 'B放行照常建Run派发');
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, 'B放行拍不移除A键：A持续暂缓不重记');
  assert.equal(countOf(store, 'FORMATION_STEP_ROLECARD_BLOCKED'), 1, '多拍零恢复审计、零重复');
  // 恢复重撤：A核验放行派发后，重置回待派并再撤卡——键已随放行移除，再拒按首次重记。
  verified.add(stepA.roleId);
  await service.pump(PRINCIPAL);
  assert.ok(store.runs.has(`${FORMATION_ID}:${stepA.stepId}:1`), 'A恢复后按原规则派发');
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, '恢复拍不新增暂缓审计');
  const rowA = stepRow(store, stepA.stepId);
  assert.notEqual(rowA.state, 'PENDING', '恢复后步骤离开待派态');
  verified.delete(stepA.roleId);
  rowA.state = 'PENDING';
  rowA.attempts = 0;
  rowA.activeRunId = undefined;
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 2, '恢复后再撤按首次重记（键已随放行移除）');
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 2, '再撤后持续拒绝不重复');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 0, '全程无泵故障');
});

test('R1-C CR-01 暂缓审计写失败：整批零建Run、外部撤卡语义不变、恢复拍按同语义重试恰一次', async () => {
  const store = createStore();
  const verified = new Set<string>();
  const { service, plan, start } = buildService(store, undefined, false, undefined, (roleId) => verified.has(roleId));
  for (const step of plan.steps) verified.add(step.roleId);
  start();
  const [stepA, stepB] = twoTargetsOf(store);
  verified.delete(stepA.roleId);
  isolateTwoReady(store, plan, [stepA.stepId, stepB.stepId]);
  store.failActions.add('FORMATION_STEP_ROLECARD_BLOCKED');
  const result = await service.pump(PRINCIPAL);
  assert.equal(result.dispatched, 0, '审计抛错拍零派发');
  assert.equal(store.runs.size, 0, '预检抛错整批零创建（K16：不派）');
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 0, '写失败不入键不留半条审计');
  assert.equal(stepRow(store, stepA.stepId).state, 'PENDING', '审计失败不改外部撤卡（暂缓步保持待派）');
  assert.equal(stepRow(store, stepB.stepId).state, 'PENDING', '合法步同批零创建（无半批残留）');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 1, '异常显式留痕不吞错');
  assert.equal(countOf(store, 'FORMATION_PLAN_REVISED'), 0, '失败拍不发布成功标记');
  store.failActions.delete('FORMATION_STEP_ROLECARD_BLOCKED');
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, '下一拍按同语义重试恰记一次');
  assert.ok(store.runs.has(`${FORMATION_ID}:${stepB.stepId}:1`), '合法步恢复拍照常派发');
  assert.equal(store.runs.has(`${FORMATION_ID}:${stepA.stepId}:1`), false, '暂缓步恢复拍仍零建Run');
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, '重试成功后持续拒绝去重');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 1, '恢复拍无新故障');
});

test('R1-C CR-01 同角色跨步/跨队形分键与终态清理：互不覆盖，失活剪键后按首次重记', async () => {
  const store = createStore();
  const verified = new Set<string>();
  const { service, plan, start } = buildService(store, undefined, false, undefined, (roleId) => verified.has(roleId));
  for (const step of plan.steps) verified.add(step.roleId);
  start();
  const [stepA, stepB] = twoTargetsOf(store);
  const sharedRole = stepA.roleId;
  // 同角色不同步：夹具把B行角色改写为与A相同，双步同角色同时暂缓，各自成键不相互覆盖。
  isolateTwoReady(store, plan, [stepA.stepId, stepB.stepId]);
  stepB.roleId = sharedRole;
  verified.delete(sharedRole);
  await service.pump(PRINCIPAL);
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 1, '同角色步骤A只记一次');
  assert.equal(rolecardBlockedCountOf(store, stepB.stepId), 1, '同角色步骤B只记一次');
  assert.equal(countOf(store, 'FORMATION_STEP_ROLECARD_BLOCKED'), 2, '同角色跨步两键不相互覆盖');
  // 跨队形：同场景第二队形（独立 planId 避 C-42 撞键）同角色同步骤号同时暂缓，按队形分键互不影响。
  verified.add(sharedRole);
  const scenarioF2 = SCENARIOS_V1.find((item) => item.id === 'dvp.produce');
  assert.ok(scenarioF2 !== undefined, '内置场景 dvp.produce 必须存在');
  const plan2 = planFromScenario({ scenario: scenarioF2, planId: 'plan.a01.f2', version: 1 });
  const WORK2 = 'work.a01.f2';
  const FORMATION2 = 'form.a01.f2';
  service.start(WORK2, { plan: plan2, formationId: FORMATION2 }, PRINCIPAL);
  const snapshot2 = store.formations.get(FORMATION2);
  assert.ok(snapshot2 !== undefined, '第二队形快照必须存在');
  const target2 = snapshot2.steps.find((row) => row.stepId === stepA.stepId);
  assert.ok(target2 !== undefined, '同场景第二队形含同步骤号');
  (snapshot2.formation as { maxConcurrency: number }).maxConcurrency = Math.max(plan2.steps.length, 2);
  for (const row of snapshot2.steps) {
    if (row.stepId === target2.stepId) {
      row.state = 'PENDING';
      row.activeRunId = undefined;
    } else {
      row.state = 'DONE';
      row.activeRunId = undefined;
    }
  }
  target2.roleId = sharedRole;
  verified.delete(sharedRole);
  await service.pump(PRINCIPAL);
  assert.equal(store.audits.filter((item) => item.action === 'FORMATION_STEP_ROLECARD_BLOCKED'
    && item.target === FORMATION2).length, 1, '队形2同键独立首记');
  assert.equal(store.audits.filter((item) => item.action === 'FORMATION_STEP_ROLECARD_BLOCKED'
    && item.target === FORMATION_ID).length, 2, '队形1原有两键不受队形2影响');
  await service.pump(PRINCIPAL);
  assert.equal(countOf(store, 'FORMATION_STEP_ROLECARD_BLOCKED'), 3, '双队形多拍零刷屏');
  // 终态清理：队形1失活离开活动清单被剪键；复活同键输入再拍按首次重记（与重启同语义的实例内对照）。
  const snap1 = store.formations.get(FORMATION_ID);
  assert.ok(snap1 !== undefined);
  (snap1.formation as { state: string }).state = 'STOPPED';
  await service.pump(PRINCIPAL);
  (snap1.formation as { state: string }).state = 'ACTIVE';
  await service.pump(PRINCIPAL);
  assert.equal(rolecardBlockedCountOf(store, stepA.stepId), 3, '队形1剪键后A按首次重记（2+1，队形2同步骤号独立计）');
  assert.equal(store.audits.filter((item) => item.action === 'FORMATION_STEP_ROLECARD_BLOCKED').length, 5, '清理后总量恰为5（1+1+1+重记2）');
  assert.equal(countOf(store, 'FORMATION_PUMP_FAILED'), 0, '全程无泵故障');
});
