/** 控制面 → 工作台的「计划活动」入参纯映射（只做字段映射，不读库、不写库、无副作用）。
 *
 *  合同来源：packages/platform-workbench/src/view-models/plan-activity.ts 的 `PlanActivityInput`
 *  （`buildPlanActivityView` 的入参同构）。控制面不 import 工作台包，这里只做同构镜像。
 *  三个红线字段（rawThinking / restrictedBaselines / otherSubjectCredentials）不进本形状：
 *  裁剪发生在服务端，红线字段根本不会出现在给工作台的响应里。evidence 与 knowledgeGaps
 *  在控制面没有数据来源，构造时不设。
 */
import type { FormationRecord, FormationSnapshot } from '../formation-store.js';
import type { OrchestrationPlanRecord } from '../orchestration-plan-store.js';
import type { RunRecord } from '../store.js';

/** 一个角色当前的目标（同工作台 PlanRoleGoal）。 */
export interface PlanRoleGoalShape {
  roleId: string;
  goal: string;
  /** 目标所属项目；缺省表示不限项目。 */
  projectId?: string;
}

/** 计划的一个版本：改策前后两版靠 revision 与 triggerEvidence 定位（同工作台 PlanVersionRecord）。 */
export interface PlanVersionRecordShape {
  revision: number;
  triggerEvidence?: string;
}

/** 选用工具或证据引用（同工作台 PlanEvidenceItem）；控制面暂无来源，仅保留合同形状。 */
export interface PlanEvidenceItemShape {
  name: string;
  origin: 'model-suggestion' | 'executed-tool-result';
}

/** 一个工件及复核结论（同工作台 PlanArtifactRecord）。 */
export interface PlanArtifactRecordShape {
  artifactId: string;
  revision: number;
  projectId?: string;
  reviewConclusion?: string;
  supersededBy?: string;
}

/** 计划活动输入（同工作台 PlanActivityInput，但不含三个红线字段）。 */
export interface PlanActivityInputShape {
  workId: string;
  roleGoals?: readonly PlanRoleGoalShape[];
  planVersions?: readonly PlanVersionRecordShape[];
  decisionSummary?: string;
  evidence?: readonly PlanEvidenceItemShape[];
  knowledgeGaps?: readonly string[];
  observedResults?: readonly string[];
  changeOrStopReason?: string;
  artifacts?: readonly PlanArtifactRecordShape[];
}

/** goalOf 收到的步骤快照：队形步骤自带 kind/position；计划步骤没有 kind，传空串。 */
export interface GoalStepShape {
  stepId: string;
  roleId: string;
  kind: string;
  position: number;
  outputs: readonly string[];
}

/** 计划文档里的步骤：只取映射需要的字段；文档损坏按无步骤处理，不猜测。 */
interface PlanDocumentStep {
  stepId: string;
  roleId: string;
  outputs: readonly string[];
}

/** formations 头行上的 v5 编排列（见 formation-mapping 的 FormationRow）：JSON 数组文本或已解析数组。 */
interface FormationDecisionColumns {
  degradations?: unknown;
  resolutions?: unknown;
  cancelRequested?: unknown;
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

/** 参与映射的计划：status='ACTIVE' 中 version 最高的一版；没有 ACTIVE 取 version 最高的一版。 */
const displayPlanOf = (plans: readonly OrchestrationPlanRecord[]): OrchestrationPlanRecord | undefined => {
  const byVersionDesc = [...plans].sort((left, right) => right.version - left.version);
  return byVersionDesc.find((plan) => plan.status === 'ACTIVE') ?? byVersionDesc[0];
};

/** 计划文档里的步骤列表：stepId/roleId 缺失或类型不符的条目跳过，不猜测。 */
const planStepsOf = (document: string): PlanDocumentStep[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(document);
  } catch {
    return [];
  }
  const steps = (parsed as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return [];
  return steps.flatMap((step): PlanDocumentStep[] => {
    if (typeof step !== 'object' || step === null) return [];
    const record = step as { stepId?: unknown; roleId?: unknown; outputs?: unknown };
    if (typeof record.stepId !== 'string' || typeof record.roleId !== 'string') return [];
    const outputs = Array.isArray(record.outputs)
      ? record.outputs.filter((output): output is string => typeof output === 'string')
      : [];
    return [{ stepId: record.stepId, roleId: record.roleId, outputs }];
  });
};

/** 计划文档里同号步骤的产出；队形步骤不带产出，缺号按空数组。 */
const outputsOf = (plan: OrchestrationPlanRecord | undefined, stepId: string): readonly string[] =>
  plan === undefined ? [] : planStepsOf(plan.document).find((step) => step.stepId === stepId)?.outputs ?? [];

/** 头行上的降级/裁定/取消标记：按结构读取 v5 编排列，未升级的库缺列时按无处置处理。 */
const decisionColumnsOf = (formation: FormationSnapshot | undefined): FormationDecisionColumns => {
  const head = formation?.formation as (FormationRecord & FormationDecisionColumns) | undefined;
  return {
    degradations: head?.degradations,
    resolutions: head?.resolutions,
    cancelRequested: head?.cancelRequested,
  };
};

/** 数出降级/裁定记录条数：数组取长度，JSON 文本解析后取长度；缺列或损坏按 0，不猜测。 */
const countOf = (value: unknown): number => {
  const parsed = typeof value === 'string'
    ? (() => {
      try {
        return JSON.parse(value) as unknown;
      } catch {
        return undefined;
      }
    })()
    : value;
  return Array.isArray(parsed) ? parsed.length : 0;
};

/** 取消标记：行里是布尔或 SQLite 的 0/1，其余取值一律按未请求处理。 */
const cancelRequestedOf = (value: unknown): boolean => value === true || value === 1;

/** roleGoals：队形步骤各一条；没有队形时用计划步骤（kind 传空串，position 取数组下标）。 */
const roleGoalsOf = (
  plans: readonly OrchestrationPlanRecord[],
  formation: FormationSnapshot | undefined,
  goalOf: (step: GoalStepShape) => string,
): PlanRoleGoalShape[] => {
  if (formation === undefined) {
    const display = displayPlanOf(plans);
    if (display === undefined) return [];
    return planStepsOf(display.document).map((step, position): PlanRoleGoalShape => ({
      roleId: step.roleId,
      goal: goalOf({ stepId: step.stepId, roleId: step.roleId, kind: '', position, outputs: step.outputs }),
    }));
  }
  const display = displayPlanOf(plans);
  return formation.steps.map((step): PlanRoleGoalShape => ({
    roleId: step.roleId,
    goal: goalOf({
      stepId: step.stepId, roleId: step.roleId, kind: step.kind, position: step.position,
      outputs: outputsOf(display, step.stepId),
    }),
  }));
};

/** planVersions：全部计划按版本升序；触发证据优先观察引用，其次变化原因，两者都缺不设键。 */
const planVersionsOf = (plans: readonly OrchestrationPlanRecord[]): PlanVersionRecordShape[] =>
  [...plans]
    .sort((left, right) => left.version - right.version)
    .map((plan): PlanVersionRecordShape => {
      const triggerEvidence = plan.triggerObservationRef ?? plan.changeReason ?? undefined;
      return { revision: plan.version, ...(triggerEvidence === undefined ? {} : { triggerEvidence }) };
    });

/** observedResults：队形步骤按 position 升序各一条「<stepId>: <state>」。 */
const observedResultsOf = (formation: FormationSnapshot | undefined): string[] =>
  formation === undefined
    ? []
    : [...formation.steps]
      .sort((left, right) => left.position - right.position)
      .map((step) => `${step.stepId}: ${step.state}`);

/** decisionSummary：队形有降级或裁定才给一条汇总；两者都为 0 时省略。 */
const decisionSummaryOf = (formation: FormationSnapshot | undefined): string | undefined => {
  const columns = decisionColumnsOf(formation);
  const degradations = countOf(columns.degradations);
  const resolutions = countOf(columns.resolutions);
  return degradations === 0 && resolutions === 0 ? undefined : `degradations=${degradations}; resolutions=${resolutions}`;
};

/** changeOrStopReason：队形头行请求了取消才给 'cancel-requested'，否则省略。 */
const changeOrStopReasonOf = (formation: FormationSnapshot | undefined): string | undefined =>
  cancelRequestedOf(decisionColumnsOf(formation).cancelRequested) ? 'cancel-requested' : undefined;

/** 记录体里的队形步骤身份（runs.ts 的 FormationStepIdentity 扩展键位置）；普通 Run 不带。 */
const hasFormationIdentity = (run: RunRecord): boolean => {
  const context = run.context as (NonNullable<RunRecord['context']> & { formation?: unknown }) | undefined;
  return context?.formation !== undefined && context?.formation !== null;
};

/** artifacts：带队形身份的 Run × 该 Run 的工件；artifactId 以 runId 作前缀避免跨 Run 重名。 */
const artifactRowsOf = (
  runs: readonly RunRecord[],
  artifactsOf: (runId: string) => readonly { name: string; digest: string }[],
): PlanArtifactRecordShape[] => {
  const rows: PlanArtifactRecordShape[] = [];
  for (const run of runs) {
    if (!hasFormationIdentity(run)) continue;
    for (const artifact of artifactsOf(run.runId)) {
      rows.push({ artifactId: `${run.runId}:${artifact.name}`, revision: run.snapshot.revision });
    }
  }
  return rows;
};

/** 构建计划活动输入：纯映射，空数组一律省略，返回值深冻结，不修改任何入参。 */
export function buildPlanActivityInput(input: {
  workId: string;
  plans: readonly OrchestrationPlanRecord[];
  formation: FormationSnapshot | undefined;
  goalOf(step: GoalStepShape): string;
  runs: readonly RunRecord[];
  artifactsOf(runId: string): readonly { name: string; digest: string }[];
}): PlanActivityInputShape {
  const roleGoals = roleGoalsOf(input.plans, input.formation, input.goalOf);
  const planVersions = planVersionsOf(input.plans);
  const observedResults = observedResultsOf(input.formation);
  const artifacts = artifactRowsOf(input.runs, input.artifactsOf);
  const decisionSummary = decisionSummaryOf(input.formation);
  const changeOrStopReason = changeOrStopReasonOf(input.formation);
  return deepFreeze({
    workId: input.workId,
    ...(roleGoals.length > 0 ? { roleGoals } : {}),
    ...(planVersions.length > 0 ? { planVersions } : {}),
    ...(decisionSummary === undefined ? {} : { decisionSummary }),
    ...(observedResults.length > 0 ? { observedResults } : {}),
    ...(changeOrStopReason === undefined ? {} : { changeOrStopReason }),
    ...(artifacts.length > 0 ? { artifacts } : {}),
  });
}
