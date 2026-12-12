/** 控制面步骤失败处置接线（FAL-05）：把 decideStepFailure 的三分支（重试一次 → 按可降级
 *  角色表补位 → 标记未过 QC）接到队形步骤的终态失败回调。只读队形快照并落步骤补丁与审计，
 *  不建 Run、不派发：重试分支把步骤退回 PENDING，由既有队形泵按 attempts+1 重新认领。 */

import type { FormationSnapshot, FormationStepPatch } from '../formation-store.js';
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

/** 用途：按 FAL-05 处置一次步骤终态失败。
 *  规则：最近一次尝试首次失败（attempts=1）→ 退回 PENDING 重试一次；重试仍失败且步骤在
 *  可降级表内 → DEGRADED 并写补位角色；否则保持 FAILED 并登记未过 QC（下游不被放行）。
 *  参数：ports 为同步端口；target 为该 Run 冻结的队形步骤身份。
 *  返回：处置结论；队形/步骤缺失、步骤非 FAILED 或回调属于旧尝试时返回 IGNORED。 */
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
  const details = {
    formationId: target.formationId,
    stepId: step.stepId,
    roleId: step.roleId,
    attempts: step.attempts,
  };
  // 拦截类失败（FAL-11 受试者数据等）按 fault 目录的 no-retry 语义立即停止，不重试、不降级。
  if (target.reason !== undefined && target.reason.startsWith('SUBJECT_DATA_BLOCKED')) {
    ports.audit(AUDIT_ACTOR, 'FORMATION_STEP_NOT_QC_PASSED', target.formationId, {
      ...details,
      reason: 'SUBJECT_DATA_BLOCKED',
    });
    return 'NOT_QC_PASSED';
  }
  const decision = decideStepFailure({
    attempts: step.attempts - 1,
    stepId: step.stepId,
    failedRole: step.roleId,
    degradableMap: degradableOf(snapshot.formation.degradable),
  });
  if (decision.action === 'retry') {
    const patched = ports.formationStepUpdate(target.formationId, step.stepId, {
      state: 'PENDING',
      updatedAt: at,
    });
    if (!patched) return 'IGNORED';
    ports.audit(AUDIT_ACTOR, 'FORMATION_STEP_RETRY', target.formationId, details);
    return 'RETRY';
  }
  if (decision.action === 'degrade' && step.kind === 'contribution' && decision.role !== undefined) {
    const patched = ports.formationStepUpdate(target.formationId, step.stepId, {
      state: 'DEGRADED',
      degradedTo: decision.role,
      updatedAt: at,
    });
    if (!patched) return 'IGNORED';
    ports.audit(AUDIT_ACTOR, 'FORMATION_STEP_DEGRADED', target.formationId, {
      ...details,
      degradedTo: decision.role,
      vacancyNoted: true,
    });
    return 'DEGRADED';
  }
  // 不可降级（或步骤种类不在降级之列）：保持 FAILED，下游依赖不满足，候选保持未放行。
  ports.audit(AUDIT_ACTOR, 'FORMATION_STEP_NOT_QC_PASSED', target.formationId, details);
  return 'NOT_QC_PASSED';
}
