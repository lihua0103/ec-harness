/** R1-C/r1（QA01）：计划修订原子写入（ORC-12 落库职责抽离，纯同步）。
 *  旧版 CAS 置 SUPERSEDED、插入下一版、成功审计三写按注入的同连接同步事务执行
 *  （与 budgetTransaction 同口径：action 纯同步、绝不跨 await）；任一失败整体回滚、
 *  异常原样上抛交调用方原控错。CAS 失配（expected 不符）返回 CONFLICT：零写入、零审计，
 *  调用方本拍不得基于过期计划派发。未注入事务时按直写路径兼容（内存端口与测试夹具）。 */
import type { OrchestrationPlanRecord } from '../orchestration-plan-store.js';

/** 修订原子写入依赖：计划 CAS、计划插入、审计与可选同连接同步事务。 */
export interface PlanRevisionWriteDeps {
  orchestrationPlanStatusSet(
    planId: string,
    version: number,
    status: OrchestrationPlanRecord['status'],
    expected: OrchestrationPlanRecord['status'],
  ): boolean;
  orchestrationPlanInsert(record: OrchestrationPlanRecord): void;
  audit(actorId: string, action: string, target: string, details: Record<string, unknown>): void;
  /** 同连接同步事务（接线方注入 store.transaction）；未注入时直写（内存端口兼容）。 */
  transaction?: <T>(action: () => T) => T;
}

/** 修订写入入参：actorId/formationId 用于审计；activePlan 为被修订的旧版记录。 */
export interface PlanRevisionWriteInput {
  actorId: string;
  formationId: string;
  activePlan: OrchestrationPlanRecord;
  nextVersion: number;
  marker: string;
  state: string;
  at: string;
}

/** 用途：把旧版计划 CAS 置 SUPERSEDED 并插入下一版 ACTIVE 记录，成功后记修订审计。
 *  参数：deps 见 PlanRevisionWriteDeps；input 见 PlanRevisionWriteInput。
 *  返回：'REVISED'=三写已在同一事务边界内完成；'CONFLICT'=CAS 失配（并发已处置旧计划），
 *  本调用零写入零审计。落库/审计异常原样上抛：注入事务时整体回滚（含审计），未注入直写路径
 *  由调用方按原有控错处理（本模块不吞错）。 */
export function writePlanRevision(
  deps: PlanRevisionWriteDeps,
  input: PlanRevisionWriteInput,
): 'REVISED' | 'CONFLICT' {
  const persist = (): 'REVISED' | 'CONFLICT' => {
    if (!deps.orchestrationPlanStatusSet(input.activePlan.planId, input.activePlan.version, 'SUPERSEDED', 'ACTIVE')) {
      return 'CONFLICT';
    }
    deps.orchestrationPlanInsert({
      ...input.activePlan,
      version: input.nextVersion,
      parentVersion: input.activePlan.version,
      changeReason: input.marker,
      status: 'ACTIVE',
      createdAt: input.at,
    });
    deps.audit(input.actorId, 'FORMATION_PLAN_REVISED', input.formationId, {
      formationId: input.formationId,
      planId: input.activePlan.planId,
      parentVersion: input.activePlan.version,
      version: input.nextVersion,
      changeReason: input.marker,
      state: input.state,
    });
    return 'REVISED';
  };
  return deps.transaction === undefined ? persist() : deps.transaction(persist);
}
