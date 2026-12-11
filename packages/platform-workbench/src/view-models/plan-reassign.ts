/** WB-04 / ORC-02 编排计划改派的视图模型（纯数据，不依赖 React）。
 *
 *  改派只改变未开始步骤；运行中与已排队定序的步骤不受影响、内容不改，只列入
 *  untouched（架构 R11）。计划修订号不符拒改（PLAN_REVISION_CONFLICT）；试图改派
 *  已启动（运行中或已排队定序）的步骤拒改（STEP_ALREADY_STARTED）；引用计划里
 *  不存在的步骤拒改（STEP_NOT_FOUND）。成功结果的 affectedSteps 与
 *  auditSummary.changes 一一对应，可逐项与审计对账（WB-04：改派后 Run 记录与审计一致）。
 */

/** 步骤执行状态：not-started 待启动；queued 已排队定序；running 运行中。 */
export type PlanStepExecutionState = 'not-started' | 'queued' | 'running';

/** 计划快照里的一个步骤。 */
export interface PlanStepRecord {
  /** 步骤 id。 */
  stepId: string;
  /** 当前绑定角色。 */
  roleId: string;
}

/** 编排计划快照（只读）。 */
export interface OrchestrationPlanSnapshot {
  /** 计划 id。 */
  planId: string;
  /** 当前计划修订号。 */
  revision: number;
  /** 步骤清单。 */
  steps: readonly PlanStepRecord[];
}

/** 步骤状态账：stepId → 执行状态；缺记录的步骤按 not-started 处理。 */
export type PlanStepStateBook = Readonly<Record<string, PlanStepExecutionState>>;

/** 一条改派：把步骤改派到另一角色。 */
export interface ReassignChange {
  /** 步骤 id。 */
  stepId: string;
  /** 改派到的角色 id。 */
  toRoleId: string;
}

/** 计划修订号不符：拒改，什么都不动。 */
export const PLAN_REVISION_CONFLICT = 'PLAN_REVISION_CONFLICT';

/** 试图改派已启动（运行中或已排队定序）的步骤：拒改，这些步骤只列入 untouched。 */
export const STEP_ALREADY_STARTED = 'STEP_ALREADY_STARTED';

/** 改派引用了计划里不存在的步骤：拒改。 */
export const STEP_NOT_FOUND = 'STEP_NOT_FOUND';

/** 拒改错误码。 */
export type ReassignErrorCode =
  | typeof PLAN_REVISION_CONFLICT
  | typeof STEP_ALREADY_STARTED
  | typeof STEP_NOT_FOUND;

/** 一条审计记录：改派前后角色。 */
export interface ReassignAuditEntry {
  /** 步骤 id。 */
  stepId: string;
  /** 改派前角色。 */
  fromRoleId: string;
  /** 改派后角色。 */
  toRoleId: string;
}

/** 审计摘要：changes 与 affectedSteps 一一对应，逐项可对账。 */
export interface ReassignAuditSummary {
  /** 计划 id。 */
  planId: string;
  /** 改派前修订号。 */
  fromRevision: number;
  /** 改派后修订号。 */
  toRevision: number;
  /** 实际生效的改派记录。 */
  changes: readonly ReassignAuditEntry[];
}

/** 改派结果：成功带受影响与未受影响步骤、新修订号与审计摘要；失败带错误码。 */
export type ReassignOutcome =
  | {
      ok: true;
      /** 被改派的步骤：只有未开始步骤。 */
      affectedSteps: readonly string[];
      /** 未受影响步骤：运行中与已排队定序的步骤。 */
      untouchedSteps: readonly string[];
      /** 改派后的计划修订号；无生效改派时保持原修订号。 */
      newPlanRevision: number;
      /** 审计摘要，与 affectedSteps 一一对应。 */
      auditSummary: ReassignAuditSummary;
    }
  | {
      ok: false;
      /** 拒改错误码。 */
      code: ReassignErrorCode;
      /** 拒改时列入 untouched 的已启动步骤（仅 STEP_ALREADY_STARTED 返回）。 */
      untouchedSteps?: readonly string[];
    };

/** 改派计算输入。 */
export interface ComputeReassignInput {
  /** 计划快照。 */
  plan: OrchestrationPlanSnapshot;
  /** 步骤状态账。 */
  stepStates: PlanStepStateBook;
  /** 改派清单；同一步骤多条时最后一条生效。 */
  changes: readonly ReassignChange[];
  /** 调用方读到的计划修订号。 */
  expectedPlanRevision: number;
}

/** 计算一次改派：只影响未开始步骤，结果可逐项与审计摘要对账。 */
export function computeReassign(input: ComputeReassignInput): ReassignOutcome {
  const { plan, stepStates, changes, expectedPlanRevision } = input;
  if (expectedPlanRevision !== plan.revision) {
    return { ok: false, code: PLAN_REVISION_CONFLICT };
  }

  const stepById = new Map(plan.steps.map((step) => [step.stepId, step]));
  const stateOf = (stepId: string): PlanStepExecutionState => stepStates[stepId] ?? 'not-started';
  const startedSteps = plan.steps
    .filter((step) => stateOf(step.stepId) !== 'not-started')
    .map((step) => step.stepId);

  for (const change of changes) {
    if (!stepById.has(change.stepId)) return { ok: false, code: STEP_NOT_FOUND };
    if (stateOf(change.stepId) !== 'not-started') {
      return { ok: false, code: STEP_ALREADY_STARTED, untouchedSteps: startedSteps };
    }
  }

  // 同一步骤多条改派时最后一条生效；affectedSteps 保留首次出现的顺序。
  const lastChangeByStep = new Map<string, ReassignChange>();
  const affectedSteps: string[] = [];
  for (const change of changes) {
    if (!lastChangeByStep.has(change.stepId)) affectedSteps.push(change.stepId);
    lastChangeByStep.set(change.stepId, change);
  }

  const auditChanges: ReassignAuditEntry[] = [];
  for (const stepId of affectedSteps) {
    const step = stepById.get(stepId);
    const change = lastChangeByStep.get(stepId);
    if (step === undefined || change === undefined) continue; // 上方已校验存在；仅为类型完整兜底。
    auditChanges.push({ stepId, fromRoleId: step.roleId, toRoleId: change.toRoleId });
  }

  const newPlanRevision = auditChanges.length > 0 ? plan.revision + 1 : plan.revision;
  return {
    ok: true,
    affectedSteps,
    untouchedSteps: startedSteps,
    newPlanRevision,
    auditSummary: {
      planId: plan.planId,
      fromRevision: plan.revision,
      toRevision: newPlanRevision,
      changes: auditChanges,
    },
  };
}
