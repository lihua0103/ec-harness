/** 控制面 → 工作台的「计划快照」纯映射（E3 响应；只做字段映射，不读库、不写库、无副作用）。
 *
 *  合同来源：packages/platform-workbench/src/view-models/plan-reassign.ts 的
 *  `Omit<ComputeReassignInput, 'changes'>`（改派预览 `computeReassign` 的入参同构）。
 *  控制面不 import 工作台包，这里只做同构镜像：plan.revision 与 expectedPlanRevision
 *  都取计划记录的 version；步骤执行状态由队形步骤状态与活动 Run 状态共同推导。
 */
import { PlatformError } from '../registry.js';
import type { FormationSnapshot, FormationStepRecord } from '../formation-store.js';
import type { OrchestrationPlanRecord } from '../orchestration-plan-store.js';
import { hasFrozenRoleContext, parseFrozenPlanStrict } from '../scenarios/frozen-role-runtime.js';

/** 步骤执行状态（同工作台 PlanStepExecutionState）：not-started 待启动；queued 已排队定序；running 运行中。 */
export type PlanStepExecutionState = 'not-started' | 'queued' | 'running';

/** 计划快照里的一个步骤（同工作台 PlanStepRecord）。 */
export interface PlanSnapshotStep {
  stepId: string;
  roleId: string;
}

/** 编排计划快照（同工作台 OrchestrationPlanSnapshot）。 */
export interface PlanSnapshotPlan {
  planId: string;
  revision: number;
  steps: readonly PlanSnapshotStep[];
}

/** 计划快照（E3 响应）：改派预览入参去掉 changes 后的同构形状。 */
export interface PlanSnapshotShape {
  plan: PlanSnapshotPlan;
  /** stepId → 执行状态；只含计划里有的步骤。 */
  stepStates: Readonly<Record<string, PlanStepExecutionState>>;
  /** 调用方读到的计划修订号；改派按它与活动计划的 version 比对。 */
  expectedPlanRevision: number;
}

/** 深冻结：返回值与其嵌套数组、对象一律只读，之后改动源数据也影响不到返回值。 */
const deepFreeze = <T>(value: T): T => {
  if (Array.isArray(value)) {
    value.forEach(deepFreeze);
    return Object.freeze(value);
  }
  if (typeof value === 'object' && value !== null) {
    Object.values(value as Record<string, unknown>).forEach(deepFreeze);
    return Object.freeze(value);
  }
  return value;
};

/** 历史（无 frozenRoleContext 键）文档：沿用原宽松投影，只取 stepId/roleId，损坏或缺失 steps 按无步骤。 */
const legacyPlanStepsOf = (parsed: unknown): PlanSnapshotStep[] => {
  const steps = (parsed as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return [];
  return steps.flatMap((step): PlanSnapshotStep[] => {
    if (typeof step !== 'object' || step === null) return [];
    const record = step as { stepId?: unknown; roleId?: unknown };
    return typeof record.stepId === 'string' && typeof record.roleId === 'string'
      ? [{ stepId: record.stepId, roleId: record.roleId }]
      : [];
  });
};

/** 计划文档投影：无冻结声明（缺失该键）走原处理；声明了 frozenRoleContext（含非法 null）必须
 *  严格解析并核对身份版本，坏件或旧运行时缺能力显式 PlatformError，不静默降级为空步骤。 */
const planDocumentOf = (plan: OrchestrationPlanRecord): PlanSnapshotStep[] => {
  let raw: unknown;
  try {
    raw = JSON.parse(plan.document);
  } catch {
    return [];
  }
  if (!hasFrozenRoleContext(raw)) return legacyPlanStepsOf(raw);
  const parsed = parseFrozenPlanStrict(raw);
  if (parsed.planId !== plan.planId
    || parsed.version !== plan.version
    || parsed.scenarioId !== plan.scenarioId) {
    throw new PlatformError('ORCHESTRATION_PLAN_MISMATCH', `${plan.planId}`);
  }
  return parsed.steps.map((step) => ({ stepId: step.stepId, roleId: step.roleId }));
};

/** 单步执行状态：队形里没有 → 未开始；PENDING 无活动 Run → 未开始；有活动 Run 按该 Run
 *  状态映射（RUNNING 算运行中，其余含查不到的 Run 都算已排队——PENDING 带活动认领本身就是
 *  已定序的证据）；PENDING 以外的队形状态都算已开始。 */
const stepStateOf = (
  step: FormationStepRecord | undefined,
  runStateOf: (runId: string) => string | undefined,
): PlanStepExecutionState => {
  if (step === undefined) return 'not-started';
  if (step.state !== 'PENDING') return 'running';
  if (step.activeRunId === undefined) return 'not-started';
  return runStateOf(step.activeRunId) === 'RUNNING' ? 'running' : 'queued';
};

/** 构建计划快照：纯映射，返回值深冻结，不修改任何入参。 */
export function planSnapshotOf(input: {
  plan: OrchestrationPlanRecord;
  formation: FormationSnapshot | undefined;
  runStateOf(runId: string): string | undefined;
}): PlanSnapshotShape {
  const steps = planDocumentOf(input.plan);
  const formationByStepId = new Map<string, FormationStepRecord>(
    (input.formation?.steps ?? []).map((step) => [step.stepId, step]),
  );
  const stepStates: Record<string, PlanStepExecutionState> = {};
  for (const step of steps) {
    stepStates[step.stepId] = stepStateOf(formationByStepId.get(step.stepId), input.runStateOf);
  }
  return deepFreeze({
    plan: { planId: input.plan.planId, revision: input.plan.version, steps },
    stepStates,
    expectedPlanRevision: input.plan.version,
  });
}
