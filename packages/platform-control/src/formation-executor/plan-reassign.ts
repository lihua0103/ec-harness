/** 编排计划改派（WB-04 / ORC-02 的服务端落地）：按与工作台预览 `computeReassign` 相同的
 *  规则产出新版本计划。只改未开始步骤；修订号不符拒改（PLAN_REVISION_CONFLICT）、步骤
 *  已启动拒改（STEP_ALREADY_STARTED）、引用计划里不存在的步骤拒改（STEP_NOT_FOUND）。
 *  纯函数：不读库、不写库，全部写入经端口（旧版本 CAS 置 SUPERSEDED、新版本落库）。
 *
 *  合同来源：packages/platform-workbench/src/view-models/plan-reassign.ts 的 `ReassignOutcome`
 *  （改派预览的返回同构）；控制面在此之上多两个服务端判定码：PLAN_NOT_FOUND（该 Work 没有
 *  活动计划）与 REASSIGN_INPUT_INVALID（改动清单为空或有空的 toRoleId）。
 */
import type { OrchestrationPlan, PlanStep } from '@ec-clinical/platform-runtime';
import type { OrchestrationPlanRecord } from '../orchestration-plan-store.js';
import {
  createFrozenRoleContextStrict,
  hasFrozenRoleContext,
  isFrozenRoleContextError,
  parseFrozenPlanStrict,
  type FrozenOrchestrationPlan,
} from '../scenarios/frozen-role-runtime.js';

/** 该 Work 没有活动计划。 */
export const PLAN_NOT_FOUND = 'PLAN_NOT_FOUND';

/** 改动清单为空或有空的 toRoleId。 */
export const REASSIGN_INPUT_INVALID = 'REASSIGN_INPUT_INVALID';

/** 计划修订号不符：拒改，什么都不动。 */
export const PLAN_REVISION_CONFLICT = 'PLAN_REVISION_CONFLICT';

/** 试图改派已启动的步骤：拒改，这些步骤只列入 untouched。 */
export const STEP_ALREADY_STARTED = 'STEP_ALREADY_STARTED';

/** 改派引用了计划里不存在的步骤：拒改。 */
export const STEP_NOT_FOUND = 'STEP_NOT_FOUND';

/** 拒改错误码。 */
export type ReassignErrorCode =
  | typeof PLAN_NOT_FOUND
  | typeof REASSIGN_INPUT_INVALID
  | typeof PLAN_REVISION_CONFLICT
  | typeof STEP_ALREADY_STARTED
  | typeof STEP_NOT_FOUND;

/** 一条改派：把步骤改派到另一角色。 */
export interface ReassignChange {
  /** 步骤 id。 */
  stepId: string;
  /** 改派到的角色 id。 */
  toRoleId: string;
}

/** 一条审计记录：改派前后角色。 */
export interface ReassignAuditEntry {
  stepId: string;
  fromRoleId: string;
  toRoleId: string;
}

/** 审计摘要：changes 与 affectedSteps 一一对应，逐项可对账。 */
export interface ReassignAuditSummary {
  planId: string;
  fromRevision: number;
  toRevision: number;
  changes: readonly ReassignAuditEntry[];
}

/** 改派结果：成功带受影响与未受影响步骤、新修订号与审计摘要；失败带错误码。 */
export type ReassignOutcome = {
  ok: true;
  /** 被改派的步骤：只有未开始且实际换了岗位的步骤。 */
  affectedSteps: readonly string[];
  /** 未受影响步骤：已启动的步骤。 */
  untouchedSteps: readonly string[];
  /** 改派后的计划修订号；无生效改派时保持原修订号。 */
  newPlanRevision: number;
  auditSummary: ReassignAuditSummary;
} | {
  ok: false;
  code: ReassignErrorCode;
  /** 拒改时列入 untouched 的已启动步骤（仅 STEP_ALREADY_STARTED 返回）。 */
  untouchedSteps?: readonly string[];
};

/** 改派输入。 */
export interface ReassignInput {
  workId: string;
  changes: readonly ReassignChange[];
  /** 调用方读到的计划修订号。 */
  expectedPlanRevision: number;
}

/** 改派端口：读活动计划与步骤启动事实，写入旧版本 CAS 与新版本落库。 */
export interface ReassignPorts {
  activePlanOf(workId: string): OrchestrationPlanRecord | undefined;
  stepStartedOf(workId: string, stepId: string): boolean;
  /** 新计划文档的摘要，由端口决定规范化口径。 */
  digestOf(plan: OrchestrationPlan): string;
  now(): string;
  /** 旧版本 CAS 置 SUPERSEDED：返回 false 表示修订号已被并发改派抢先。 */
  supersedePlan(planId: string, version: number): boolean;
  saveNewPlan(record: OrchestrationPlanRecord): void;
}

/** 一条生效改动：带改派前后的角色，供审计与新文档共用。 */
interface EffectiveChange {
  stepId: string;
  fromRoleId: string;
  toRoleId: string;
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

/** 拒改结果；untouchedSteps 只在需要时出现。 */
const failOf = (code: ReassignErrorCode, untouchedSteps?: readonly string[]): ReassignOutcome =>
  deepFreeze(untouchedSteps === undefined ? { ok: false, code } : { ok: false, code, untouchedSteps });

/** 成功结果：新修订号只在有生效改动时加 1。 */
const succeedOf = (
  plan: OrchestrationPlanRecord,
  affectedSteps: readonly string[],
  untouchedSteps: readonly string[],
  changes: readonly EffectiveChange[],
): ReassignOutcome => deepFreeze({
  ok: true,
  affectedSteps,
  untouchedSteps,
  newPlanRevision: plan.version + (changes.length > 0 ? 1 : 0),
  auditSummary: { planId: plan.planId, fromRevision: plan.version, toRevision: plan.version + (changes.length > 0 ? 1 : 0), changes },
});

/** 计划文档解析（改派先校原）：无 frozenRoleContext 键的历史文档沿用原宽松合同（合法 JSON 且有
 *  steps 数组，损坏按无文档 → STEP_NOT_FOUND）；声明该键（含非法 null）必须严格解析，坏件或旧运行时
 *  缺能力抛 PlatformError，不降级、不吞为 STEP_NOT_FOUND。 */
const planDocumentOf = (document: string): FrozenOrchestrationPlan | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(document);
  } catch {
    return undefined;
  }
  if (!hasFrozenRoleContext(parsed)) {
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { steps?: unknown }).steps)) {
      return undefined;
    }
    return parsed as FrozenOrchestrationPlan;
  }
  return parseFrozenPlanStrict(parsed);
};

/** 输入合法性：改动清单为空或有空的 toRoleId 都拒绝。 */
const isInvalidInput = (changes: readonly ReassignChange[]): boolean =>
  changes.length === 0 || changes.some((change) => change.toRoleId.trim() === '');

/** 已启动步骤清单：按计划步骤顺序，逐个问端口。 */
const startedStepsOf = (
  steps: readonly PlanStep[],
  startedOf: (stepId: string) => boolean,
): string[] => steps.filter((step) => startedOf(step.stepId)).map((step) => step.stepId);

/** 逐条校验改动，与工作台预览同一顺序：引用计划里没有的步骤 → STEP_NOT_FOUND；步骤已
 *  启动 → STEP_ALREADY_STARTED（带全部已启动步骤）。合法返回 undefined。 */
const rejectedChangeOf = (
  steps: readonly PlanStep[],
  changes: readonly ReassignChange[],
  startedOf: (stepId: string) => boolean,
): ReassignOutcome | undefined => {
  const stepIds = new Set(steps.map((step) => step.stepId));
  for (const change of changes) {
    if (!stepIds.has(change.stepId)) return failOf(STEP_NOT_FOUND);
    if (startedOf(change.stepId)) return failOf(STEP_ALREADY_STARTED, startedStepsOf(steps, startedOf));
  }
  return undefined;
};

/** 生效改动：同一步骤多条以最后一条为准（保持首次出现顺序）；与现有岗位相同的改动不算生效。 */
const effectiveChangesOf = (changes: readonly ReassignChange[], steps: readonly PlanStep[]): EffectiveChange[] => {
  const lastByStep = new Map<string, ReassignChange>();
  for (const change of changes) lastByStep.set(change.stepId, change);
  const roleByStepId = new Map(steps.map((step): [string, string] => [step.stepId, step.roleId]));
  const effective: EffectiveChange[] = [];
  for (const [stepId, change] of lastByStep) {
    const fromRoleId = roleByStepId.get(stepId);
    if (fromRoleId === undefined || fromRoleId === change.toRoleId) continue;
    effective.push({ stepId, fromRoleId, toRoleId: change.toRoleId });
  }
  return effective;
};

/** 新计划文档：原文档的拷贝，只改受影响步骤的 roleId，version 加 1、补 parentVersion；
 *  原计划带 frozenRoleContext 时按真实改派版重新绑定（供材不变、执行清单取新步骤，
 *  供材混入执行或错配抛 FrozenRoleContextError）。 */
const newDocumentOf = (
  version: number,
  changes: readonly EffectiveChange[],
  document: FrozenOrchestrationPlan,
): FrozenOrchestrationPlan => {
  const { frozenRoleContext: previousContext, ...base } = document;
  const toRoleByStepId = new Map(changes.map((change): [string, string] => [change.stepId, change.toRoleId]));
  const steps = document.steps.map((step) => {
    const toRoleId = toRoleByStepId.get(step.stepId);
    return toRoleId === undefined ? step : { ...step, roleId: toRoleId };
  });
  const nextBase = { ...base, version: version + 1, parentVersion: version, steps };
  if (previousContext === undefined) return nextBase;
  const executionRoles = [...new Set(steps.map((step) => step.roleId))];
  const frozenRoleContext = createFrozenRoleContextStrict({
    scenarioId: previousContext.scenarioId,
    scenarioDigest: previousContext.scenarioDigest,
    supplierRoles: previousContext.supplierRoles,
    executionRoles,
    planWithoutContext: nextBase as unknown as Record<string, unknown>,
  });
  return { ...nextBase, frozenRoleContext };
};

/** 改派后的新计划版本行：旧版本行不动，SUPERSEDED 由端口在 CAS 里落。 */
const newRecordOf = (
  ports: ReassignPorts,
  workId: string,
  plan: OrchestrationPlanRecord,
  changes: readonly EffectiveChange[],
  newPlan: OrchestrationPlan,
): OrchestrationPlanRecord => ({
  workId,
  planId: plan.planId,
  version: plan.version + 1,
  parentVersion: plan.version,
  scenarioId: plan.scenarioId,
  triggerObservationRef: null,
  changeReason: `reassign:${changes.length}`,
  status: 'ACTIVE',
  digest: ports.digestOf(newPlan),
  document: JSON.stringify(newPlan),
  createdAt: ports.now(),
});

/** 执行一次改派：先按预览规则判定，全部通过才先 CAS 置旧版本、再落新版本；CAS 失败时
 *  尚未写任何新数据。没有生效改派时返回成功但什么都不写。 */
export function reassignPlan(ports: ReassignPorts, input: ReassignInput): ReassignOutcome {
  const plan = ports.activePlanOf(input.workId);
  if (plan === undefined) return failOf(PLAN_NOT_FOUND);
  if (input.expectedPlanRevision !== plan.version) return failOf(PLAN_REVISION_CONFLICT);
  if (isInvalidInput(input.changes)) return failOf(REASSIGN_INPUT_INVALID);
  const document = planDocumentOf(plan.document);
  if (document === undefined) return failOf(STEP_NOT_FOUND);
  const startedOf = (stepId: string): boolean => ports.stepStartedOf(input.workId, stepId);
  const untouchedSteps = startedStepsOf(document.steps, startedOf);
  const rejected = rejectedChangeOf(document.steps, input.changes, startedOf);
  if (rejected !== undefined) return rejected;
  const changes = effectiveChangesOf(input.changes, document.steps);
  if (changes.length === 0) {
    return succeedOf(plan, [], untouchedSteps, []);
  }
  let newPlan: OrchestrationPlan;
  try {
    newPlan = newDocumentOf(plan.version, changes, document);
  } catch (error) {
    if (isFrozenRoleContextError(error)) return failOf(REASSIGN_INPUT_INVALID);
    throw error;
  }
  if (!ports.supersedePlan(plan.planId, plan.version)) return failOf(PLAN_REVISION_CONFLICT);
  ports.saveNewPlan(newRecordOf(ports, input.workId, plan, changes, newPlan));
  return succeedOf(plan, changes.map((change) => change.stepId), untouchedSteps, changes);
}
