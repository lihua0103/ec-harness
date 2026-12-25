/** 队形端口装配（formation-ports）：把控制面的存储委托与 Run 服务面接成 FormationExecutorPorts。
 *  端口只做装配与透传：runId 全程原样传递，内核认领、派发、终态回查用的都是 createStepRun
 *  返回的真实 runId；队形头行的第 5 级编排列由 formation-store 落库并读回，这里不再还原。 */
import type { FormationScenarioInput, OrchestrationPlan } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type {
  FormationHandoffRecord, FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../formation-store.js';
import type {
  FormationAttemptOutcome, FormationStepAttemptRecord,
} from '../formation-attempt-store.js';
import type { Principal } from '../policy.js';
import type { FormationExecutorPorts, StepRunRequest, StepRunResult } from './formation-executor.js';

/** 端口依赖：存储委托与 Run 服务面的最小形状；主体由装配选项绑定，deps 不感知调用方。 */
export interface FormationPortsDeps {
  formationInsert(formation: FormationRecord, steps: readonly FormationStepRecord[]): void;
  formationGet(formationId: string): FormationSnapshot | undefined;
  formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean;
  formationHandoffAppend(handoff: FormationHandoffRecord): void;
  formationAttemptInsert(record: FormationStepAttemptRecord): void;
  formationAttemptSettle(
    formationId: string,
    stepId: string,
    attempt: number,
    outcome: FormationAttemptOutcome,
    settledAt: string,
  ): boolean;
  formationAttemptByRun(runId: string): FormationStepAttemptRecord | undefined;
  /** 该 Run 的绑定命令是否仍未决（run.bind-knowledge PENDING/CLAIMED）；未决的步骤 Run 由泵
   *  推迟派发，绑定写回并补入派发消息后才放行。 */
  runBindingPending(runId: string): boolean;
  /** 按场景号与计划文档取建队形所需信息；场景未登记返回 undefined。 */
  scenarioOf(scenarioId: string, plan: OrchestrationPlan): FormationScenarioInput | undefined;
  /** 为一次尝试建立步骤 Run，返回已创建 Run 的真实 runId；创建主体是队形发起人。 */
  createStepRun(request: StepRunRequest, initiator: Principal): string;
  /** 派发一次步骤 Run；失败以异常表达。 */
  dispatchStepRun(runId: string, principal: Principal): Promise<void>;
  /** 取步骤 Run 的终态结果；Run 不存在或未到终态返回 undefined。 */
  runResultOf(runId: string): StepRunResult | undefined;
  /** K13/K15/K16：协作修订计划复核门禁（可选）；undefined=无修订计划兼容，false=缺 wiring/缺计划或
   *  物化未完成/目标不符暂缓；抛出（含服务层审计写失败）由内核整批上抛且本批零创建，不吞错。 */
  reviewReadyOf?(formationId: string, stepId: string): boolean | undefined;
  now(): string;
}

/** 端口装配选项：startFormation 绑定计划与发起人；pump 绑定派发主体。缺省项只有对应的
 *  内核入口会用到（startFormation 解析场景/建 Run；pump 派发），其余入口不触碰。 */
export interface FormationPortsOptions {
  /** 绑定 ports.scenarioOf 的计划文档（只有 startFormation 会解析场景）。 */
  plan?: OrchestrationPlan;
  /** 绑定 ports.createStepRun 的创建主体（队形发起人）。 */
  initiator?: Principal;
  /** 绑定 ports.dispatchStepRun 的派发主体。 */
  principal?: Principal;
}

/** 用途：把存储委托与 Run 服务面接成队形执行器端口；scenarioOf/createStepRun/dispatchStepRun
 *  按选项绑定计划与主体，其余原样透传（runId 不做任何翻译）。
 *  参数：deps 为端口依赖，options 为绑定选项。
 *  返回：可交内核使用的端口对象。 */
export const createFormationPorts = (
  deps: FormationPortsDeps,
  options: FormationPortsOptions = {},
): FormationExecutorPorts => ({
  formationInsert: (formation, steps) => deps.formationInsert(formation, steps),
  formationGet: (formationId) => deps.formationGet(formationId),
  formationStepUpdate: (formationId, stepId, patch) => deps.formationStepUpdate(formationId, stepId, patch),
  formationHandoffAppend: (handoff) => deps.formationHandoffAppend(handoff),
  formationAttemptInsert: (record) => deps.formationAttemptInsert(record),
  formationAttemptSettle: (formationId, stepId, attempt, outcome, settledAt) =>
    deps.formationAttemptSettle(formationId, stepId, attempt, outcome, settledAt),
  formationAttemptByRun: (runId) => deps.formationAttemptByRun(runId),
  scenarioOf: (scenarioId) => (options.plan === undefined ? undefined : deps.scenarioOf(scenarioId, options.plan)),
  createStepRun: (request) => {
    if (options.initiator === undefined) throw new PlatformError('FORMATION_INITIATOR_MISSING');
    return deps.createStepRun(request, options.initiator);
  },
  dispatchStepRun: (runId) => {
    if (options.principal === undefined) throw new PlatformError('FORMATION_INITIATOR_MISSING');
    return deps.dispatchStepRun(runId, options.principal);
  },
  runResultOf: (runId) => deps.runResultOf(runId),
  ...(deps.reviewReadyOf === undefined
    ? {}
    : { reviewReadyOf: (formationId: string, stepId: string) => deps.reviewReadyOf?.(formationId, stepId) }),
  now: () => deps.now(),
});
