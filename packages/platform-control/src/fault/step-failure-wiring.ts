/** 控制面步骤失败处置接线（FAL-05）：把 decideStepFailure 的三分支（重试一次 → 按可降级
 *  角色表补位 → 标记未过 QC）接到队形步骤的终态失败回调。只读队形快照并落步骤补丁与审计，
 *  不建 Run、不派发：重试分支把步骤退回 PENDING，由既有队形泵按 attempts+1 重新认领。 */

import type { FormationSnapshot, FormationStepPatch, FormationStepRecord } from '../formation-store.js';
import { decideStepFailure } from './fault-disposition.js';

/** 一次失败终态对应的步骤身份（由 Run 冻结的 context.formation 给出）。 */
export interface StepFailureTarget {
  readonly formationId: string;
  readonly stepId: string;
  readonly roleId: string;
  readonly attempt: number;
  /** Run 的失败原因；用于识别 no-retry 的拦截类失败（如 SUBJECT_DATA_BLOCKED）。 */
  readonly reason?: string;
}

/** 接线端口：队形读、步骤补丁与审计；全部同步，时间由调用方注入。 */
export interface StepFailurePorts {
  formationGet(formationId: string): FormationSnapshot | undefined;
  formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean;
  audit(actorId: string, action: string, target: string, details: Record<string, unknown>): void;
  now(): string;
}

/** 处置结论：重试、降级、标记未过 QC，或该终态不归本接线处置。 */
export type StepFailureDisposition = 'RETRY' | 'DEGRADED' | 'NOT_QC_PASSED' | 'IGNORED';

const AUDIT_ACTOR = 'service:formation-executor';

/** 解析 degradable 列；列损坏按无补位角色处理（失败处置不能因坏行中断 Run 终态落库）。 */
const degradableOf = (text: string): Readonly<Record<string, string>> => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const map: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') map[key] = value;
    }
    return map;
  } catch {
    return {};
  }
};

/** 取失败原因码：reason 冒号前的码段；缺省或空串返回 undefined。 */
const failureReasonCodeOf = (reason: string | undefined): string | undefined => {
  if (reason === undefined || reason === '') return undefined;
  const cut = reason.indexOf(':');
  return cut > 0 ? reason.slice(0, cut) : reason;
};

/** 是否为 no-retry 的受试者数据拦截类失败。 */
const isSubjectDataBlocked = (reason: string | undefined): boolean =>
  reason !== undefined && reason.startsWith('SUBJECT_DATA_BLOCKED');

/** 可降级供稿的补位角色：仅供稿步骤且步骤号在 degradable 表内、角色非空时命中。 */
const degradableRoleOf = (
  step: FormationStepRecord,
  degradableMap: Readonly<Record<string, string>>,
): string | undefined => {
  if (step.kind !== 'contribution') return undefined;
  const role = degradableMap[step.stepId];
  return typeof role === 'string' && role !== '' ? role : undefined;
};

/** 失败审计详情：带步骤身份与已试次数，有失败原因时保留原原因码。 */
const failureDetailsOf = (
  formationId: string,
  step: FormationStepRecord,
  reason: string | undefined,
): Record<string, unknown> => {
  const reasonCode = failureReasonCodeOf(reason);
  return {
    formationId,
    stepId: step.stepId,
    roleId: step.roleId,
    attempts: step.attempts,
    ...(reasonCode === undefined ? {} : { reason: reasonCode }),
  };
};

/** 首次失败退回 PENDING 重试一次并留审计。 */
const retryStep = (
  ports: StepFailurePorts,
  target: StepFailureTarget,
  step: FormationStepRecord,
  at: string,
): StepFailureDisposition => {
  const patched = ports.formationStepUpdate(target.formationId, step.stepId, {
    state: 'PENDING',
    updatedAt: at,
  });
  if (!patched) return 'IGNORED';
  ports.audit(
    AUDIT_ACTOR,
    'FORMATION_STEP_RETRY',
    target.formationId,
    failureDetailsOf(target.formationId, step, target.reason),
  );
  return 'RETRY';
};

/** 置 DEGRADED 并写补位角色，原失败原因码随降级审计保留。 */
const degradeStep = (
  ports: StepFailurePorts,
  target: StepFailureTarget,
  step: FormationStepRecord,
  at: string,
  role: string,
): StepFailureDisposition => {
  const patched = ports.formationStepUpdate(target.formationId, step.stepId, {
    state: 'DEGRADED',
    degradedTo: role,
    updatedAt: at,
  });
  if (!patched) return 'IGNORED';
  ports.audit(AUDIT_ACTOR, 'FORMATION_STEP_DEGRADED', target.formationId, {
    ...failureDetailsOf(target.formationId, step, target.reason),
    degradedTo: role,
    vacancyNoted: true,
  });
  return 'DEGRADED';
};

/** 保持 FAILED 并登记未过 QC。 */
const markNotQcPassed = (
  ports: StepFailurePorts,
  target: StepFailureTarget,
  step: FormationStepRecord,
): StepFailureDisposition => {
  ports.audit(
    AUDIT_ACTOR,
    'FORMATION_STEP_NOT_QC_PASSED',
    target.formationId,
    failureDetailsOf(target.formationId, step, target.reason),
  );
  return 'NOT_QC_PASSED';
};

/** 用途：按 FAL-05 处置一次步骤终态失败。
 *  规则：最近一次尝试首次失败（attempts=1）→ 退回 PENDING 重试一次；重试仍失败且步骤在
 *  可降级表内 → DEGRADED 并写补位角色；可降级供稿遇 no-retry 拦截类失败也直接 DEGRADED，
 *  原失败原因码随审计保留。其余不可降级供稿或非供稿步骤保持 FAILED 并登记未过 QC。
 *  参数：ports 为同步端口；target 为该 Run 冻结的队形步骤身份。
 *  返回：处置结论；队形/步骤缺失、步骤非 FAILED（含 CANCELLED）或回调属于旧尝试时返回 IGNORED。 */
export function applyStepFailureDisposition(
  ports: StepFailurePorts,
  target: StepFailureTarget,
): StepFailureDisposition {
  const snapshot = ports.formationGet(target.formationId);
  if (snapshot === undefined) return 'IGNORED';
  const step = snapshot.steps.find((item) => item.stepId === target.stepId);
  if (step === undefined || step.state !== 'FAILED') return 'IGNORED';
  // 只处置最近一次尝试的终态：旧尝试晚到的回调不得改状态。
  if (step.attempts !== target.attempt || step.attempts < 1) return 'IGNORED';
  const at = ports.now();
  const degradableMap = degradableOf(snapshot.formation.degradable);
  const degradableRole = degradableRoleOf(step, degradableMap);
  // 拦截类失败（FAL-11 受试者数据等）按 fault 目录的 no-retry 语义停止，不重试；
  // 可降级供稿仍落 DEGRADED，其余步骤保持 FAILED。
  if (isSubjectDataBlocked(target.reason)) {
    return degradableRole === undefined
      ? markNotQcPassed(ports, target, step)
      : degradeStep(ports, target, step, at, degradableRole);
  }
  const decision = decideStepFailure({
    attempts: step.attempts - 1,
    stepId: step.stepId,
    failedRole: step.roleId,
    degradableMap,
  });
  if (decision.action === 'retry') return retryStep(ports, target, step, at);
  if (decision.action === 'degrade' && step.kind === 'contribution' && decision.role !== undefined) {
    return degradeStep(ports, target, step, at, decision.role);
  }
  // 不可降级（或步骤种类不在降级之列）：保持 FAILED，下游依赖不满足，候选保持未放行。
  return markNotQcPassed(ports, target, step);
}
