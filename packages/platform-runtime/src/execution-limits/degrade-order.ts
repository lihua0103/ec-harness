/** 预算耗尽的降级顺序（ORC-06、FAL-09）：先停会诊角色，再停第二轮自修（attempt ≥ 2 的
 *  未完成步骤），再停可降级的供稿岗位（主笔补位并标注「缺某岗供稿」）。确定性校验、
 *  来源清单与独立复核不在降级之列：这些步骤若进入停止清单即 DEGRADE_PROTECTED；
 *  复核未跑则 releaseAllowed=false 并在 notDone 标注，候选不放行。只产计划，不改队形。 */

import { Formation, FormationStep } from '../formation/formation-state.js';

export type DegradeTier = 'consult' | 'self-repair' | 'contribution';

export interface DegradeStop {
  readonly stepId: string;
  readonly roleId: string;
  readonly tier: DegradeTier;
  /** 仅供稿降级有值：补位角色（来自场景可降级角色表）。 */
  readonly substitute?: string;
  /** 交付物上要标注的说明；供稿降级含「缺某岗供稿」。 */
  readonly note: string;
}

export interface DegradeNotDone {
  readonly stepId: string;
  readonly roleId: string;
  readonly note: string;
}

export interface DegradePlan {
  /** 停止顺序：会诊角色 → 第二轮自修 → 可降级供稿；同层内按队形步骤声明顺序。 */
  readonly stopOrder: readonly DegradeStop[];
  /** 因停止而未做的部分，含「复核未跑，不放行」标注。 */
  readonly notDone: readonly DegradeNotDone[];
  /** 独立复核已完成才允许放行；无复核步骤的队形不受此约束。 */
  readonly releaseAllowed: boolean;
}

/** 角色表：会诊角色按 roleId 识别（队形内核未建模会诊步骤类型）；protectedStepIds
 *  补充确定性校验、来源清单等额外不可降级步骤（独立复核按 kind='review' 识别）。 */
export interface DegradeRoleTable {
  readonly consultRoleIds?: readonly string[];
  readonly protectedStepIds?: readonly string[];
}

export class DegradeOrderError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** 仍会推进的步骤状态：终态（DONE/FAILED/CANCELLED/DEGRADED/SKIPPED）无可停止的动作。 */
const STOPPABLE_STATES: ReadonlySet<FormationStep['state']> = new Set(['PENDING', 'RUNNING', 'UNKNOWN']);

const SELF_REPAIR_MIN_ATTEMPTS = 2;

/** 规划预算耗尽后的停止顺序。exhausted=false 时无停止项（notDone 仅反映复核是否已跑）；
 *  exhausted=true 时按会诊、自修、供稿三层各取未在更早层命中的未完成步骤；任何进入
 *  停止清单的保护步骤（确定性校验、来源清单、独立复核）即
 *  DegradeOrderError('DEGRADE_PROTECTED')。队形与角色表入参均不被改动。 */
export function planDegradation(formation: Formation, exhausted: boolean, roles?: DegradeRoleTable): DegradePlan {
  const consultRoleIds = roles?.consultRoleIds ?? [];
  const extraProtected = roles?.protectedStepIds ?? [];
  const review = formation.steps.find((step) => step.kind === 'review');
  const protectedIds = new Set<string>([
    ...extraProtected,
    ...(review ? [review.stepId] : []),
  ]);
  const stoppable = exhausted
    ? formation.steps.filter((step) => STOPPABLE_STATES.has(step.state))
    : [];
  const taken = new Set<string>();
  const tiers: readonly { tier: DegradeTier; steps: readonly FormationStep[] }[] = [
    {
      tier: 'consult',
      steps: stoppable.filter((step) => !taken.has(step.stepId) && consultRoleIds.includes(step.roleId)),
    },
    {
      tier: 'self-repair',
      steps: stoppable.filter((step) => !taken.has(step.stepId) && step.attempts >= SELF_REPAIR_MIN_ATTEMPTS),
    },
    {
      tier: 'contribution',
      steps: stoppable.filter((step) => !taken.has(step.stepId) && formation.degradable[step.stepId] !== undefined),
    },
  ];
  const stopOrder: DegradeStop[] = [];
  for (const { tier, steps } of tiers) {
    for (const step of steps) {
      if (taken.has(step.stepId)) continue;
      taken.add(step.stepId);
      if (protectedIds.has(step.stepId)) {
        throw new DegradeOrderError('DEGRADE_PROTECTED', `步骤 ${step.stepId} 属不可降级集合（确定性校验、来源清单、独立复核），不得进入停止清单`);
      }
      stopOrder.push(buildStop(step, tier, formation));
    }
  }
  const notDone: DegradeNotDone[] = stopOrder.map((stop) => ({
    stepId: stop.stepId,
    roleId: stop.roleId,
    note: stop.note,
  }));
  const reviewDone = review !== undefined && review.state === 'DONE';
  if (review && !reviewDone) {
    notDone.push({
      stepId: review.stepId,
      roleId: review.roleId,
      note: '独立复核未跑，不放行',
    });
  }
  return {
    stopOrder: stopOrder.map((stop) => Object.freeze({ ...stop })),
    notDone: notDone.map((item) => Object.freeze({ ...item })),
    releaseAllowed: review === undefined || reviewDone,
  };
}

const buildStop = (step: FormationStep, tier: DegradeTier, formation: Formation): DegradeStop => {
  if (tier === 'contribution') {
    const substitute = formation.degradable[step.stepId];
    return {
      stepId: step.stepId,
      roleId: step.roleId,
      tier,
      substitute,
      note: `预算耗尽，停止可降级供稿岗位；缺${step.roleId}供稿（补位：${substitute}）`,
    };
  }
  if (tier === 'self-repair') {
    return { stepId: step.stepId, roleId: step.roleId, tier, note: '预算耗尽，停止第二轮自修' };
  }
  return { stepId: step.stepId, roleId: step.roleId, tier, note: '预算耗尽，停止会诊角色步骤' };
};
