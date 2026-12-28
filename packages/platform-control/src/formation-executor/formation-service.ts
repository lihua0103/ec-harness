/** 队形服务装配（formation-service）：start / get / pump / onRunTerminal 四个入口，把队形内核
 *  接到控制面——开关、活动约束、计划入库与审计都在这一层，内核调用一律经 createFormationPorts。
 *  内核的认领/尝试/交接行以 formationId:stepId:attempt 记账；Run 行以真实 runId 落库，终态
 *  回写直接用 Run 自身的 runId 查尝试行。本模块不直接接触存储，一律走
 *  deps；开关关闭时 get/pump/onRunTerminal 零操作，start 以 FORMATION_DISABLED 拒绝。 */
import { randomUUID } from 'node:crypto';
import { parseOrchestrationPlan, type OrchestrationPlan } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';
import type { RunRecord } from '../store.js';
import type { FormationSnapshot, FormationStepState } from '../formation-store.js';
import type { OrchestrationPlanRecord } from '../orchestration-plan-store.js';
import { planCanonicalJson, planDigestOf } from '../orchestration-plan-digest.js';
import { formationForScenario, assertRoleBounds } from '../scenarios/formations.js';
import { decideRelay, relayRegistrationKey, type RelayRegistration } from '../scenarios/relay-open.js';
import { planFromScenario } from '../scenarios/plan-from-scenario.js';
import type { Scenario } from '../scenarios/scenario-schema.js';
import type { AutonomousPlanner } from '../scenarios/autonomous-planner.js';
import { optionalGapContinuation, optionalScenarioGaps } from '../autonomy/decision-gap.js';
import {
  budgetExhausted,
  budgetExhaustionReason,
  multiplierCapOf,
  planBudgetDegradation,
} from '../autonomy/budget-degrade-wiring.js';
import { contextBudgetFor, segment, type ContextBudgetConfig } from '../orchestration/context-budget.js';
import { pinSegmentSource, type SegmentSourceRef } from '../orchestration/context-source.js';
import { depthLimitViolation } from '../orchestration/plan-depth.js';
import { mergeBudgetExtension, type BudgetExtensionField } from '../autonomy/budget-extension.js';
import { RETRYABLE_STEP_STATES } from './formation-executor.js';
import { evaluatePlan } from '../orchestration/plan-evaluation.js';
import { validatePlan } from '../orchestration/plan-validator.js';
import {
  degradeExhaustedSteps,
  dispatchStepRuns,
  formationOf,
  formationStepView,
  launchReadySteps,
  onStepRunTerminal,
  startFormation,
} from './formation-executor.js';
import type { FormationView } from './formation-view.js';
import { createFormationPorts, type FormationPortsDeps } from './formation-ports.js';
import { writePlanRevision } from './plan-revision-write.js';

/** start 的入参：显式计划、场景号或队形实例号指定；都缺省时用应用默认场景生成计划。 */
export interface FormationStartInput {
  plan?: OrchestrationPlan;
  scenarioId?: string;
  formationId?: string;
  /** 按步骤号注入的升级级别；未知步骤号忽略，缺省则所有步骤不带级别。 */
  escalationLevels?: Readonly<Record<string, string>>;
  /** ORC-12：调用方对同一计划的第几次提交（0 起）。小于 2 时非法计划按可修复拒绝并给出下一
   *  次提交号；达到 2 才降到已验合约的保守队形（带审计标注），不接受更大值。 */
  planAttempt?: number;
}

/** ORC-12 的重出上限：两次修复机会之后转保守队形。 */
export const PLAN_REPAIR_LIMIT = 2;

/** 一次泵的结论：formations 为参与泵的活动队形数，launched/dispatched/failed 为累计计数，
 *  deferred 为绑定未决而推迟派发的步骤 Run 数（只计数，不算失败）。 */
export interface FormationPumpResult {
  formations: number;
  launched: number;
  deferred: number;
  dispatched: number;
  failed: number;
}

/** 队形服务的最小面：控制面只经这四个入口驱动队形执行。 */
export interface FormationControlService {
  start(workId: string, input: FormationStartInput, principal: Principal): FormationView;
  /** 策略型场景的异步入口：未显式给计划时调用 Harness 规划器，校验/冻结/审计后由 start 落库。 */
  startAutonomous(workId: string, input: FormationStartInput, principal: Principal): Promise<FormationView>;
  get(workId: string): FormationView;
  pump(principal: Principal): Promise<FormationPumpResult>;
  onRunTerminal(record: RunRecord): void;
}

/** 服务依赖：端口依赖之上再加活动约束、计划入库、场景解析与审计所需的最小面。 */
export interface FormationServiceDeps extends FormationPortsDeps {
  formationLatestByWork(workId: string): FormationSnapshot | undefined;
  formationListActive(): FormationSnapshot[];
  orchestrationPlanGet(planId: string, version: number): OrchestrationPlanRecord | undefined;
  orchestrationPlanInsert(record: OrchestrationPlanRecord): void;
  /** 该 Work 最新的非终态 Run；没有返回 undefined（WORK_ACTIVE_RUN_EXISTS 判定用）。 */
  activeRunForWork(workId: string): RunRecord | undefined;
  /** 按场景号取已登记场景；未登记返回 undefined。 */
  scenarioById(scenarioId: string): Scenario | undefined;
  /** 该 Work 所属应用发布描述声明的默认场景号；未声明返回 undefined。 */
  defaultScenarioIdOf(workId: string): string | undefined;
  /** 落一条控制面审计（主体/动作/对象/详情）。 */
  audit(actorId: string, action: string, target: string, details: Record<string, unknown>): void;
  /** 该 Work 已上报用量的 token 合计（input+output）；无报告或非全部 COMPLETE 返回 undefined，
   *  不填 0（NFR-13 token 账本读口）。 */
  usageTokensForWork?(workId: string): number | undefined;
  /** SCN-08：该 Work 按角色聚合的 token（input+output）；某角色用量未知时不写该键，缺省视为未知。 */
  usageTokensByRoleForWork?(workId: string): Readonly<Record<string, number>> | undefined;
  /** ORC-12：该 Work 当前参与调度的计划版本；未注入时不做评估后重规划（只写审计）。 */
  orchestrationPlanActive?(workId: string): OrchestrationPlanRecord | undefined;
  /** ORC-12：该 Work 的全部计划版本（升序）；重规划查重用。 */
  orchestrationPlanList?(workId: string): OrchestrationPlanRecord[];
  /** ORC-12：计划状态 CAS（把旧版置 SUPERSEDED）；未注入时不做评估后重规划。 */
  orchestrationPlanStatusSet?(
    planId: string,
    version: number,
    status: OrchestrationPlanRecord['status'],
    expected: OrchestrationPlanRecord['status'],
  ): boolean;
  /** 岗位字典查询（ORC-01 派发前校验）；未注入时按“岗位存在”放行。 */
  roleExists?(roleId: string): boolean;
  /** 自主编排规划器（部署注入）：策略型场景由它调用 Harness 编排者按岗位目录产出计划。 */
  autonomousPlanner?: AutonomousPlanner;
  /** Work 原目标（供规划器组装请求）。 */
  workGoalOf?(workId: string): string | undefined;
  /** ORC-01：该 Work 已封存输入的可解析证据集合（工件名）；未注入时不校验证据引用存在性。 */
  workEvidenceRefs?(workId: string): readonly string[];
  /** ROL-08：未经业务与 QA 核验的角色卡不得进生产队形；返回 true 表示已核验可用。
   *  未注入时按“角色卡可用”放行（合成夹具与评测路径不受影响）。 */
  roleCardVerified?(roleId: string): boolean;
  /** 按角色的上下文预算覆盖（ORC-11）；未注入时用文档化默认值。 */
  contextBudgetOverrides?: Readonly<Record<string, ContextBudgetConfig>>;
  /** ORC-06：该 Work 已登记的预算扩限（只读）；未注入时按计划声明预算判定，不隐式放宽。 */
  budgetExtensionForWork?(workId: string): Partial<Record<BudgetExtensionField, number>> | undefined;
  /** ORC-11 / KNW-23：该 Work 冻结的输入来源（文档标识 + 修订 + 摘要）；未注入或取不到时
   *  片段来源不可固定，泵只发分段信号、不装入全文。 */
  contextSourceForWork?(workId: string): SegmentSourceRef | undefined;
  /** SCN-05：跨应用接力登记（部署配置注入）与交接留痕端口；未注入时按未登记处理，
   *  跨应用接力一律拒绝，应用内接力不受影响。 */
  relayRegistrations?(): readonly RelayRegistration[];
  workAppOf?(workId: string): string | undefined;
  relayHandoff?(input: {
    formationId: string;
    scenarioId: string;
    fromAppId: string;
    toAppId: string;
    stepId: string;
    registrationKey: string;
    at: string;
  }): void;
  /** ORC-07：责任岗位的预检清单（只含已验证缺陷模式）；未注入时无预检项。 */
  defectPrecheckFor?(roleId: string): ReadonlyArray<{ patternId: string; kind: string; summary: string }>;
  /** IDN-03：该队形发起人在所属企业项目是否已被撤权；返回 true 表示已撤权，泵应停止编排。
   *  未注入时按「在册」处理，泵行为不变。 */
  membershipRevokedOf?(workId: string, initiatedBy: string): boolean;
  /** IDN-03：队形头行状态回写（STOPPED 为封存终态）；未注入时停编排例程只取消步骤、不封存头行。 */
  formationStateUpdate?(formationId: string, state: string): boolean;
  /** IDN-03：撤权派发失败时归还步骤认领槽（dispatchStepRuns 撤权路径用）；未注入时只计失败。 */
  formationStepRelease?(formationId: string, stepId: string, runId: string): boolean;
  /** IDN-03：读一个 Run 的当前状态（QUEUED 判定用）；未注入时按已派发处理，不取消。 */
  runStateOf?(runId: string): string | undefined;
  /** IDN-03：把仍处 QUEUED 的 Run 取消为 CANCELLED（revision 护栏 + run_events 留痕）；
   *  未注入时跳过取消，只置步骤 CANCELLED。 */
  runStateCancel?(runId: string, actorId: string): boolean;
  /** C-38：把仍非终态的步骤 Run 走完整取消流程（QUEUED 之外的 STARTING/RUNNING 等）；
   *  返回是否取消成功；未注入时预算降级只清槽 + 取消 QUEUED，派发中的如实审计后保持现状。 */
  runCancel?(runId: string, actorId: string): Promise<boolean>;
  /** A01-W2 r3（CR05/06/07）：预算停单同步事务（同库同连接，接线方注入 store.transaction）。
   *  注入时步骤落库、QUEUED 同步取消及其审计、预算停单审计在同一事务内，任一失败整体回滚、
   *  下一拍按同语义重试；action 必须纯同步（绝不跨 await）。未注入时按直写路径兼容
   *  （内存端口与测试夹具），落库校验失败仍抛错回滚语义一致。 */
  budgetTransaction?<T>(action: () => T): T;
  /** W1c（QA01）：启动批外层同步事务（同库同连接，接线方注入 store.transaction）。
   *  注入时 launch 在事务内执行：对本批以仅覆盖 createStepRun 的端口跑同步 launchReadySteps
   * （建 Run、认领、落补丁与尝试行），executor 认领失败抛错即整批回滚、下一拍重试，不留孤儿；
   * 派发（dispatchStepRuns）只在提交后。未注入时保持原直写行为。 */
  launchTransaction?(
    formationId: string,
    launch: (createStepRun: FormationPortsDeps['createStepRun']) => string[],
  ): string[];
  /** 队形执行开关（部署配置 formation.enabled）；关闭时所有入口零操作。 */
  enabled(): boolean;
}

/** Run 记录体上冻结的队形步骤身份（runs.ts 写入 context.formation）；普通 Run 不带。 */
interface FrozenFormationIdentity {
  formationId: string;
  planId: string;
  stepId: string;
  roleId: string;
  attempt: number;
}

/** 用途：从 Run 记录体取冻结的队形步骤身份；没有或形状不符返回 undefined，不猜测。
 *  参数：record 为运行记录。
 *  返回：队形步骤身份，或 undefined。 */
const formationIdentityOf = (record: RunRecord): FrozenFormationIdentity | undefined => {
  const context = record.context as (RunRecord['context'] & { formation?: FrozenFormationIdentity }) | undefined;
  const identity = context?.formation;
  if (identity === undefined || typeof identity !== 'object') return undefined;
  const { formationId, stepId, attempt } = identity;
  if (typeof formationId !== 'string' || typeof stepId !== 'string' || typeof attempt !== 'number') {
    return undefined;
  }
  return identity;
};

/** 用途：取队形发起人主体；存量行没有发起人（initiatedBy 空串）即拒绝，绝不回落到服务主体
 *  （服务主体过不了创建决策门）。
 *  参数：snapshot 为队形快照。
 *  返回：发起人主体。 */
const initiatorOf = (snapshot: FormationSnapshot): Principal => {
  const formation = snapshot.formation;
  if (!formation.initiatedBy) throw new PlatformError('FORMATION_INITIATOR_MISSING');
  return { actorId: formation.initiatedBy, kind: formation.initiatorKind ?? 'operator' };
};

/** 用途：取错误的稳定码：带 code 字段的错误（控制面 PlatformError、内核 FormationError）取码，
 *  其余按消息截断，无法判定如实写 UNKNOWN。
 *  参数：error 为捕获到的错误。
 *  返回：错误码文本。 */
const errorCodeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (typeof code === 'string' && code) return code;
  if (error instanceof Error) return error.message.slice(0, 120);
  return 'UNKNOWN';
};

/** SCN-08 的按角色+步骤 token 事实：只承载纯计算，泵据此判断场景声明上限。
 *  declared 表示场景是否声明了预算；overStepCap 只在声明 maxTokensPerStep 且某角色用量超限时为真；
 *  某角色用量未知（undefined）时该步 tokens 不写键、totalTokens 为 undefined，不以 0 冒充。 */
export interface RoleStepBudgetFacts {
  declared: boolean;
  byStep: Array<{ stepId: string; roleId: string; tokens?: number }>;
  totalTokens?: number;
  overStepCap: boolean;
}

/** 用途：按「角色+步骤」归集 token 并对照场景声明的单步上限。纯函数，不改入参、不读时钟。
 *  参数：plan 取步骤号与角色；usageByRole 为角色到 token 的映射；scenarioBudget 为场景声明。
 *  返回：每步用量、合计（全已知时）与是否越过单步上限。 */
export function roleStepBudgetFacts(
  plan: { steps: ReadonlyArray<{ stepId: string; roleId: string }> },
  usageByRole: Readonly<Record<string, number>> | undefined,
  scenarioBudget: Scenario['budget'] | undefined,
): RoleStepBudgetFacts {
  const byStep = plan.steps.map((step) => {
    const tokens = usageByRole?.[step.roleId];
    return { stepId: step.stepId, roleId: step.roleId, ...(tokens === undefined ? {} : { tokens }) };
  });
  const allKnown = byStep.every((entry) => entry.tokens !== undefined);
  const totalTokens = allKnown ? byStep.reduce((sum, entry) => sum + (entry.tokens ?? 0), 0) : undefined;
  const limit = scenarioBudget?.maxTokensPerStep;
  const overStepCap = limit !== undefined
    && byStep.some((entry) => entry.tokens !== undefined && entry.tokens > limit);
  return { declared: scenarioBudget !== undefined, byStep, ...(totalTokens === undefined ? {} : { totalTokens }), overStepCap };
}

/** ORC-12 的重规划判定：评估结果非 PENDING 且尚无记录该结果的新修订时，给出下一版本。
 *  marker 带评估状态；shouldRevise 为假时不写库。纯函数，不改入参。 */
export interface PlanRevisionDecision {
  shouldRevise: boolean;
  marker: string;
  nextVersion: number;
}

/** 用途：评估结果变化时是否生成新计划修订。
 *  参数：plan 为当前计划；records 为该 Work 已有计划版本；state 为本次评估状态。
 *  返回：marker、下一版本号与是否应生成。 */
export function planRevisionDecision(
  plan: { planId: string; version: number },
  records: ReadonlyArray<{ planId: string; version: number; changeReason: string | null }>,
  state: 'ACHIEVED' | 'NEEDS_MORE' | 'PENDING' | 'STOP',
): PlanRevisionDecision {
  const marker = `plan-evaluation:${state}`;
  const samePlan = records.filter((record) => record.planId === plan.planId);
  const nextVersion = samePlan.reduce((max, record) => Math.max(max, record.version), plan.version) + 1;
  const alreadyRecorded = records.some((record) => record.planId === plan.planId && record.changeReason === marker);
  return { shouldRevise: state !== 'PENDING' && !alreadyRecorded, marker, nextVersion };
}

/** 预算停单步骤可写性（DEV-03，对照 C-38/C-39）：只允许两类现值落 SKIPPED——可再尝试状态
 *  （PENDING/FAILED，C-39 同集合），或仍持有认领的在跑状态（RUNNING/UNKNOWN 且带 activeRunId，
 *  按 C-38 清槽并取消其 Run）。终态（DONE/SKIPPED/DEGRADED/CANCELLED）与无主的在跑状态一律
 *  不得覆写。纯函数，便于测试。 */
export const budgetStopWritable = (
  state: FormationStepState | undefined,
  activeRunId?: string,
): boolean => {
  if (state === undefined) return false;
  if (RETRYABLE_STEP_STATES.includes(state)) return true;
  return (state === 'RUNNING' || state === 'UNKNOWN') && activeRunId !== undefined;
};

/** 预算停单的落库状态与降级去向（R12 死锁修复）：停止清单命中可降级供稿——contribution 层
 *  （stop.substitute 有值）或 consult/self-repair 层命中场景 degradable 表里的供稿步骤——时落
 *  DEGRADED，degradedTo 记补位角色；整合门禁（canIntegrate/integrationInputs）只认 DONE/DEGRADED
 *  的供稿，落 SKIPPED 会让 integrate 永远 PENDING、队形永不终态。非供稿层保持 SKIPPED。
 *  纯函数，便于测试。 */
export const budgetStopResolution = (
  stop: { readonly stepId: string; readonly substitute?: string },
  degradable: Readonly<Record<string, string>>,
): { state: 'DEGRADED' | 'SKIPPED'; degradedTo?: string } => {
  const degradedTo = stop.substitute ?? degradable[stop.stepId];
  if (degradedTo === undefined) return { state: 'SKIPPED' };
  return { state: 'DEGRADED', degradedTo };
};

/** 用途：装配队形服务；全部落库与建 Run 都经 deps，模块自身不接触存储。
 *  参数：deps 为服务依赖。
 *  返回：start / get / pump / onRunTerminal 四个入口。 */
export const createFormationService = (deps: FormationServiceDeps): FormationControlService => {
  /** A01-W2：泵周期审计（预算停单/计划评估/上下文分段/R1-C QA02 角色卡暂缓）的已记语义签名，按 formationId 分键；
   *  null 表示该类事件本拍不存在（签名清空，事件同态重现时按首次重记，不被旧签名误吞）。
   *  R1-C/r3（CR-01）：rolecard 类别不再存单槽签名，改存该队形当前持续暂缓的 stepId×roleId
   *  复合无碰撞键集合（各自去重、不缓存授权态，见 auditRolecardHoldOnce/releaseRolecardHold）。
   *  实例内存态：重启即空，下一拍按首次重记；每拍泵先按活动清单剪键，内存有界于活动队形数。
   *  签名用真实结构规范化：预算含原因/限值/真实 token 与步骤计量/角色计量/停止清单/逐步骤
   *  状态表（只排除纯墙钟流逝），评估含状态与理由，分段含来源与每段完整区间内容。 */
  const pumpAuditMemo = new Map<string, {
    budget: string | null;
    evaluation: string | null;
    segment: string | null;
    rolecard: Set<string>;
  }>();
  /** 用途：泵周期审计条件写：签名与已记一致且非强制时跳过（队形无变化的空拍不再逐拍写审计）；
   *  signature=null 时只清该类签名不写审计；写失败原样上抛且不更新签名（budgetTransaction
   *  注入时步骤落库与审计同事务回滚，下一拍按同语义重试），写成功才更新缓存。
   *  参数：formationId 队形号；category 三类签名之一；signature 本次语义签名（null=事件不存在）；
   *  force 是否强制写；write 实际写审计的回调。
   *  返回：是否实际写了审计。 */
  const auditOncePerSemantics = (
    formationId: string,
    category: 'budget' | 'evaluation' | 'segment',
    signature: string | null,
    force: boolean,
    write: () => void,
  ): boolean => {
    const memo = pumpAuditMemo.get(formationId)
      ?? { budget: null, evaluation: null, segment: null, rolecard: new Set<string>() };
    if (signature === null) {
      if (memo[category] !== null) {
        memo[category] = null;
        pumpAuditMemo.set(formationId, memo);
      }
      return false;
    }
    if (!force && memo[category] === signature) return false;
    write();
    memo[category] = signature;
    pumpAuditMemo.set(formationId, memo);
    return true;
  };
  /** R1-C/r3（CR-01）：角色卡暂缓审计按 stepId×roleId 复合无碰撞键各自去重，不再共用单槽签名
   *  （旧单槽下多步同时暂缓每拍相互覆盖、一放一撤反复清签名导致审计逐拍刷屏）。键用 JSON 数组
   *  编码，对任意字符串对单射，不用可碰撞的冒号拼接。仅存持续暂缓键：授权不缓存（派发每步
   *  实时查现值），权威放行只移除本键、不新增恢复审计；持续拒绝只记一次，恢复后再拒按首次重记；
   *  写失败原样上抛且不入键（budgetTransaction 注入时与步骤落库同事务回滚，下一拍按同语义重试）；
   *  失活清退复用 pumpAuditMemo 按队形剪键，重启即空沿首次重记语义。
   *  参数：formationId 队形号；stepId/roleId 暂缓步骤与角色；write 实际写审计的回调。
   *  返回：是否实际写了审计。 */
  const rolecardHoldKey = (stepId: string, roleId: string): string => JSON.stringify([stepId, roleId]);
  /** R1-C/r4（CR-01）：同事务暂缓审计的提交边界暂存。launchTransaction 注入时，派步预检的暂缓
   *  审计写与建 Run+认领同处 store.transaction（本文件 launchWithPorts→launchTransaction 接线，
   *  同步执行绝不跨 await），write() 落库随外层事务同生共死：memo 键必须等外层提交成功才发布、
   *  回滚即整体丢弃——新增键不留、已提交键不清。暂存随本次事务批调用栈生灭（finally 清指针），
   *  非跨拍全局；嵌套进入即抛错 fail-closed；无事务直写路径不经暂存，保持原行为。 */
  let activeRolecardHoldStaging: { formationId: string; ops: Map<string, boolean> } | undefined;
  const stagingForFormation = (formationId: string): Map<string, boolean> | undefined =>
    activeRolecardHoldStaging !== undefined && activeRolecardHoldStaging.formationId === formationId
      ? activeRolecardHoldStaging.ops
      : undefined;
  const auditRolecardHoldOnce = (
    formationId: string,
    stepId: string,
    roleId: string,
    write: () => void,
  ): boolean => {
    const memo = pumpAuditMemo.get(formationId)
      ?? { budget: null, evaluation: null, segment: null, rolecard: new Set<string>() };
    const key = rolecardHoldKey(stepId, roleId);
    // R1-C/r4（CR-01）：去重按生效视图判定=已提交键∪本批暂存键；放行清键后同批重撤按首次重记。
    const staging = stagingForFormation(formationId);
    const stagedHeld = staging?.get(key);
    if (stagedHeld !== undefined ? stagedHeld : memo.rolecard.has(key)) return false;
    write();
    if (staging !== undefined) {
      staging.set(key, true);
    } else {
      memo.rolecard.add(key);
      pumpAuditMemo.set(formationId, memo);
    }
    return true;
  };
  /** R1-C/r3（CR-01）：权威放行只移除本步骤×角色的暂缓键；无键即无操作（不建队形条目、
   *  不新增恢复审计、不影响同队形其他暂缓键）。
   *  R1-C/r4（CR-01）：事务批内放行清键同样进本批暂存，提交成功才作用 memo；回滚不清已提交键。 */
  const releaseRolecardHold = (formationId: string, stepId: string, roleId: string): void => {
    const key = rolecardHoldKey(stepId, roleId);
    const staging = stagingForFormation(formationId);
    if (staging !== undefined) {
      staging.set(key, false);
      return;
    }
    pumpAuditMemo.get(formationId)?.rolecard.delete(key);
  };
  /** R1-C/r4（CR-01）：launchTransaction 提交边界装饰——进入事务批前建本批暂存，外层提交成功
   *  （launchTransaction 返回，此时 store.transaction 已提交）才把暂存键发布进 memo；任何失败
   *  不发布、finally 清指针后原样上抛（不吞错）。已知边界：提交成功后 afterCommit 队列
   *  （service.ts:1973）抛错时无法区分已提交，按失败丢弃暂存——审计行已在库，下一拍同键重记
   *  一次（重复可见、不静默丢失），已提交键不受影响。 */
  const launchTransactionWithRolecardHoldStaging = (
    launchTransaction: NonNullable<FormationServiceDeps['launchTransaction']>,
    formationId: string,
    launch: (createStepRun: FormationPortsDeps['createStepRun']) => string[],
  ): string[] => {
    if (activeRolecardHoldStaging !== undefined) {
      throw new PlatformError('FORMATION_ROLECARD_STAGING_NESTED', formationId);
    }
    const staging = { formationId, ops: new Map<string, boolean>() };
    activeRolecardHoldStaging = staging;
    try {
      const runIds = launchTransaction(formationId, launch);
      if (staging.ops.size !== 0) {
        const memo = pumpAuditMemo.get(formationId)
          ?? { budget: null, evaluation: null, segment: null, rolecard: new Set<string>() };
        for (const [key, held] of staging.ops) {
          if (held) memo.rolecard.add(key);
          else memo.rolecard.delete(key);
        }
        pumpAuditMemo.set(formationId, memo);
      }
      return runIds;
    } finally {
      if (activeRolecardHoldStaging === staging) activeRolecardHoldStaging = undefined;
    }
  };
  /** IDN-03：发起人撤权的停编排例程（对单个队形，一次且幂等）：PENDING 步骤置 CANCELLED；
   *  已认领但 Run 仍未派发（QUEUED）的步骤，取消 Run、清空 active_run_id 并把步骤置 CANCELLED；
   *  已派发（STARTING/RUNNING）与 UNKNOWN 的步骤做完当前步不动。全部步骤处置完把队形头行
   *  置 STOPPED（封存终态：重新授权后不自动恢复）并留审计。已在 STOPPED 的队形直接跳过；
   *  例程异常由调用方审计（FORMATION_STOPPED_FAILED），绝不影响 Run 终态迁移。 */
  const stopFormationForRevocation = (snapshot: FormationSnapshot, actorId: string): void => {
    const formation = snapshot.formation;
    if (formation.state === 'STOPPED') return;
    const formationId = formation.formationId;
    const at = deps.now();
    for (const step of snapshot.steps) {
      if (step.state === 'PENDING') {
        deps.formationStepUpdate(formationId, step.stepId, { state: 'CANCELLED', updatedAt: at });
        continue;
      }
      const runId = step.activeRunId;
      if (runId === undefined || deps.runStateOf?.(runId) !== 'QUEUED') continue;
      deps.runStateCancel?.(runId, actorId);
      // 生产接线不写 formation_step_claims，槽位只由步骤行的 active_run_id 表达，置 CANCELLED 时一并清空。
      deps.formationStepUpdate(formationId, step.stepId, { state: 'CANCELLED', activeRunId: null, updatedAt: at });
    }
    deps.formationStateUpdate?.(formationId, 'STOPPED');
    deps.audit(actorId, 'FORMATION_STOPPED_ACCESS_REVOKED', formationId, {
      formationId,
      workId: formation.workId,
      initiatedBy: formation.initiatedBy,
    });
  };
  /** AC05-A：计划回执——按 (planId, version) 读持久记录，并以视图身份（work/planId/version/scenarioId）
   *  核对后才附加真实已接受摘要；start 与 get 同源，缺记录、跨 Work、错版、空摘要一律不带（不伪造）。 */
  const withPlanReceipt = (workId: string, view: FormationView): FormationView => {
    const record = deps.orchestrationPlanGet(view.planId, view.planVersion);
    if (record === undefined) return view;
    if (record.workId !== workId || record.planId !== view.planId || record.version !== view.planVersion
      || record.scenarioId !== view.scenarioId) return view;
    if (typeof record.digest !== 'string' || record.digest.length === 0) return view;
    return Object.freeze({ ...view, planDigest: record.digest });
  };
  /** 显式入口：开关、两道活动约束、定计划、计划入库、建队形、审计一拍完成，返回队形视图。 */
  const start = (workId: string, input: FormationStartInput, principal: Principal): FormationView => {
    if (!deps.enabled()) throw new PlatformError('FORMATION_DISABLED');
    // ORC-12：计划重出次数必须是 0..2 的整数；入参非法先于任何状态检查被拒。
    const planAttempt = input.planAttempt ?? 0;
    if (!Number.isSafeInteger(planAttempt) || planAttempt < 0 || planAttempt > PLAN_REPAIR_LIMIT) {
      throw new PlatformError('FORMATION_PLAN_ATTEMPT_INVALID', String(input.planAttempt));
    }
    // 该 Work 有不带队形身份的活动 Run 即拒绝；队形步骤 Run（带身份）不算，普通 Run 互斥保留。
    const activeRun = deps.activeRunForWork(workId);
    if (activeRun !== undefined && formationIdentityOf(activeRun) === undefined) {
      throw new PlatformError('WORK_ACTIVE_RUN_EXISTS', `${activeRun.runId}:${activeRun.snapshot.state}`);
    }
    // 同一 Work 同时只允许一个活动队形。
    const activeFormation = deps.formationListActive().find((snapshot) => snapshot.formation.workId === workId);
    if (activeFormation !== undefined) {
      throw new PlatformError('FORMATION_ACTIVE_EXISTS', activeFormation.formation.formationId);
    }
    // 定场景与队形种类：显式计划优先，其次声明的场景号，最后应用默认场景；全都没有即拒绝。
    const scenarioId = input.plan !== undefined
      ? input.plan.scenarioId
      : (input.scenarioId ?? deps.defaultScenarioIdOf(workId));
    if (scenarioId === undefined) throw new PlatformError('FORMATION_SCENARIO_UNKNOWN', workId);
    const scenario = deps.scenarioById(scenarioId);
    if (scenario === undefined) throw new PlatformError('FORMATION_SCENARIO_UNKNOWN', scenarioId);
    const workAppId = deps.workAppOf?.(workId);
    if ((deps.workAppOf && (!workAppId || !scenario.apps.includes(workAppId))) ||
        (input.scenarioId !== undefined && input.scenarioId !== scenarioId)) {
      throw new PlatformError('SCENARIO_INVALID', '队形场景与工作应用或计划声明不一致');
    }
    // AUT-03：场景未声明的可选信息不阻断草拟——按标注继续（不转等待、也不据此拒绝），
    // 标注随队形审计留存；缺可选信息与「会改变放行结论的缺口」分属不同处置，后者仍由决策门拒绝。
    const optionalGaps = optionalGapContinuation(optionalScenarioGaps(scenario));
    const formationId = input.formationId ?? `form-${randomUUID()}`;
    let plan = input.plan ?? planFromScenario({ scenario, planId: `plan-${formationId}`, version: 1 });
    const formationKind = formationForScenario(scenario, plan);
    // 角色上下限沿用场景侧稳定码（SCENARIO_ROLE_*），先于计划校验执行；计划校验只兜非角色问题。
    assertRoleBounds(
      scenario,
      [...new Set(plan.steps.map((step) => step.roleId))],
      deps.roleExists ?? (() => true),
    );
    // ROL-08：未经业务与 QA 核验的角色卡不得进生产队形（部署注入核验读口后生效）。
    if (deps.roleCardVerified !== undefined) {
      for (const roleId of [...new Set(plan.steps.map((step) => step.roleId))]) {
        if (!deps.roleCardVerified(roleId)) throw new PlatformError('ROLE_CARD_UNVERIFIED', roleId);
      }
    }
    // ORC-01：派发前重新校验计划（版本/步骤号/依赖/角色范围/证据引用/完成条件）；不通过时按
    // ORC-12 处置——调用方计划给两次修复机会，第三次降到已验合约的保守队形并留审计。
    const planContext = {
      roleExists: deps.roleExists ?? (() => true),
      ...(scenario.allowedRoles === undefined ? {} : { allowedRoles: scenario.allowedRoles }),
      ...(deps.workEvidenceRefs === undefined ? {} : { knownEvidenceRefs: deps.workEvidenceRefs(workId) }),
      scenarioInputArtifacts: scenario.inputArtifacts,
    };
    let planCheck = validatePlan(plan, planContext);
    if (!planCheck.ok) {
      const rejected = planCheck.problems.map((problem) => `${problem.code}:${problem.stepId ?? '-'}`).join(',');
      if (planAttempt < PLAN_REPAIR_LIMIT) {
        deps.audit(principal.actorId, 'ORCHESTRATION_PLAN_REPAIR_REQUESTED', formationId, {
          workId, scenarioId, planId: plan.planId, planVersion: plan.version,
          attempt: planAttempt, nextAttempt: planAttempt + 1, problems: rejected,
        });
        throw new PlatformError('ORCHESTRATION_PLAN_REPAIR_REQUIRED', `${planAttempt + 1}:${rejected}`);
      }
      // 两次修复后仍不成计划：转已验合约的保守队形（按场景生成），计划未采用的事实入审计。
      plan = planFromScenario({ scenario, planId: `plan-${formationId}`, version: 1 });
      planCheck = validatePlan(plan, planContext);
      if (!planCheck.ok) {
        throw new PlatformError(
          'ORCHESTRATION_PLAN_INVALID',
          planCheck.problems.map((problem) => `${problem.code}:${problem.stepId ?? '-'}`).join(','),
        );
      }
      deps.audit(principal.actorId, 'FORMATION_PLAN_FALLBACK_CONSERVATIVE', formationId, {
        workId, scenarioId, rejectedProblems: rejected, planId: plan.planId, planVersion: plan.version,
      });
    }
    // ORC-06：场景签发最大深度时，依赖链超过限额即拒绝——不静默删步骤、也不换成更浅的计划。
    const depthViolation = depthLimitViolation(plan, scenario.budget?.maxDepth);
    if (depthViolation !== null) {
      deps.audit(principal.actorId, 'FORMATION_PLAN_DEPTH_EXCEEDED', formationId, {
        workId,
        scenarioId,
        planId: plan.planId,
        planVersion: plan.version,
        depth: depthViolation.depth,
        maxDepth: depthViolation.maxDepth,
      });
      throw new PlatformError(
        'ORCHESTRATION_PLAN_DEPTH_EXCEEDED',
        `${depthViolation.depth}/${depthViolation.maxDepth}`,
      );
    }
    // SCN-05：接力队形按「场景×源应用×目标应用」逐个开放；跨应用未登记即拒绝，应用内不设卡。
    // 登记来自部署配置（服务侧注入），运行期不新增通道；放行后交接留痕供「跑通一次交接」核对。
    const relayPairs: Array<{ fromAppId: string; toAppId: string; registrationKey: string }> = [];
    const relayStepId = plan.steps[0]?.stepId ?? 'relay-1';
    if (formationKind === 'relay') {
      const fromAppId = workAppId;
      const targets = fromAppId === undefined ? [] : scenario.apps.filter((appId) => appId !== fromAppId);
      if (fromAppId === undefined && scenario.apps.length > 0) {
        deps.audit(principal.actorId, 'FORMATION_RELAY_DENIED', formationId, {
          workId, scenarioId, code: 'RELAY_NOT_REGISTERED', reason: 'source-app-unknown',
        });
        throw new PlatformError('RELAY_NOT_REGISTERED', `${scenarioId}:unknown-source-app`);
      }
      for (const toAppId of targets) {
        const decision = decideRelay(deps.relayRegistrations?.() ?? [], {
          scenarioId,
          fromAppId: fromAppId as string,
          toAppId,
          stepId: relayStepId,
        });
        if (!decision.ok || decision.registration === undefined) {
          const code = decision.ok ? 'RELAY_NOT_REGISTERED' : decision.code;
          deps.audit(principal.actorId, 'FORMATION_RELAY_DENIED', formationId, {
            workId, scenarioId, fromAppId, toAppId, code,
          });
          throw new PlatformError('RELAY_NOT_REGISTERED', `${scenarioId}:${fromAppId}->${toAppId}`);
        }
        relayPairs.push({
          fromAppId: fromAppId as string,
          toAppId,
          registrationKey: relayRegistrationKey(decision.registration),
        });
      }
    }
    // ORC-01：场景声明了输入工件但计划没有任何步骤消费它们时，如实标注证据缺口（不阻断草拟，
    // 也不虚构映射），供编排者补证或提交待确认。
    const declaredInputs = new Set(scenario.inputArtifacts);
    const consumedInputs = plan.steps.some((step) =>
      [...step.inputs, ...step.evidenceRefs].some((ref) => declaredInputs.has(ref)));
    if (declaredInputs.size > 0 && !consumedInputs) {
      deps.audit(principal.actorId, 'FORMATION_EVIDENCE_GAP_ANNOTATED', formationId, {
        workId, scenarioId, planId: plan.planId, planVersion: plan.version,
        unusedInputs: [...declaredInputs],
      });
    }
    // 计划按 (planId, version) 不可变入库：已存在就复用，否则以本次摘要与规范文档落一版。
    // C-42：命中复用前核对 workId/场景/摘要——跨 Work 撞键或同键改稿一律拒绝（fail-closed），
    // 绝不把别的 Work 的计划行拿来当本次的执行依据。
    const existingPlan = deps.orchestrationPlanGet(plan.planId, plan.version);
    if (existingPlan === undefined) {
      deps.orchestrationPlanInsert({
        workId,
        planId: plan.planId,
        version: plan.version,
        parentVersion: null,
        scenarioId,
        triggerObservationRef: null,
        changeReason: 'formation-start',
        status: 'ACTIVE',
        digest: planDigestOf(plan),
        document: planCanonicalJson(plan),
        createdAt: deps.now(),
      });
    } else if (
      existingPlan.workId !== workId
      || existingPlan.scenarioId !== scenarioId
      || existingPlan.digest !== planDigestOf(plan)
    ) {
      throw new PlatformError(
        'ORCHESTRATION_PLAN_INVALID',
        `计划 ${plan.planId}@${String(plan.version)} 已存在且归属/摘要与本次启动不一致（workId=${workId}, scenarioId=${scenarioId}）`,
      );
    }
    const ports = createFormationPorts(deps, { plan, initiator: principal });
    startFormation(ports, {
      formationId,
      workId,
      plan,
      formationKind,
      initiator: { actorId: principal.actorId, kind: principal.kind },
      ...(input.escalationLevels === undefined ? {} : { escalationLevels: input.escalationLevels }),
    });
    deps.audit(principal.actorId, 'FORMATION_STARTED', formationId, {
      workId,
      formationId,
      planId: plan.planId,
      planVersion: plan.version,
      formationKind,
      scenarioId,
      initiatedBy: principal.actorId,
      initiatorKind: principal.kind,
      ...(input.escalationLevels === undefined ? {} : { escalationLevels: input.escalationLevels }),
    });
    // AUT-03：可选缺口带标注继续草拟的证据行；无缺口时不写，避免审计里出现空标注。
    if (optionalGaps.codes.length > 0) {
      deps.audit(principal.actorId, 'FORMATION_STARTED_WITH_OPTIONAL_GAPS', formationId, {
        workId,
        scenarioId,
        conclusion: optionalGaps.conclusion,
        gaps: optionalGaps.codes,
        annotations: optionalGaps.annotations,
      });
    }
    // SCN-05：放行的跨应用接力逐条落交接留痕（注册键已由登记冻结），再留一条审计。
    for (const pair of relayPairs) {
      deps.relayHandoff?.({
        formationId,
        scenarioId,
        fromAppId: pair.fromAppId,
        toAppId: pair.toAppId,
        stepId: relayStepId,
        registrationKey: pair.registrationKey,
        at: deps.now(),
      });
    }
    if (relayPairs.length > 0) {
      deps.audit(principal.actorId, 'FORMATION_RELAY_HANDOFF_RECORDED', formationId, {
        workId, scenarioId, stepId: relayStepId, pairs: relayPairs,
      });
    }
    const view = formationStepView(ports, formationId);
    if (view === undefined) throw new PlatformError('FORMATION_NOT_FOUND', formationId);
    return withPlanReceipt(workId, view);
  };

  /** 读 Work 最新队形的纯数据视图；没有队形即 FORMATION_NOT_FOUND。 */
  const get = (workId: string): FormationView => {
    const snapshot = deps.formationLatestByWork(workId);
    if (snapshot === undefined) throw new PlatformError('FORMATION_NOT_FOUND', workId);
    const view = formationStepView(createFormationPorts(deps), snapshot.formation.formationId);
    if (view === undefined) throw new PlatformError('FORMATION_NOT_FOUND', snapshot.formation.formationId);
    return withPlanReceipt(snapshot.formation.workId, view);
  };

  /** 队形泵：对每个活动队形依次放行就绪步骤并派发；单个队形出错只审计并继续，不中断整拍。 */
  const pump = async (principal: Principal): Promise<FormationPumpResult> => {
    if (!deps.enabled()) return { formations: 0, launched: 0, deferred: 0, dispatched: 0, failed: 0 };
    const snapshots = deps.formationListActive();
    // A01-W2：按活动清单剪除不在泵范围的签名键，签名内存有界于本实例活动队形数（审计历史不删）。
    const activeFormationIds = new Set(snapshots.map((snapshot) => snapshot.formation.formationId));
    // A01-W2：签名随队形离开活动清单一并剪除（审计历史不删，内存有界）。
    for (const key of [...pumpAuditMemo.keys()]) {
      if (!activeFormationIds.has(key)) pumpAuditMemo.delete(key);
    }
    let launched = 0;
    let deferred = 0;
    let dispatched = 0;
    let failed = 0;
    for (const snapshot of snapshots) {
      const formationId = snapshot.formation.formationId;
      // IDN-03：封存终态（STOPPED）的队形不再编排，重新授权也不自动恢复（恢复需显式重建队形）。
      if (snapshot.formation.state === 'STOPPED') continue;
      // IDN-03：发起人已被撤权的队形立即停止编排并封存；例程异常只审计 FORMATION_STOPPED_FAILED，
      // 不中断本轮其他队形。未注入判定通道（membershipRevokedOf）时行为不变。
      const initiatedBy = snapshot.formation.initiatedBy;
      if (initiatedBy && deps.membershipRevokedOf?.(snapshot.formation.workId, initiatedBy) === true) {
        try {
          stopFormationForRevocation(snapshot, principal.actorId);
        } catch (error) {
          deps.audit(principal.actorId, 'FORMATION_STOPPED_FAILED', formationId, {
            formationId,
            workId: snapshot.formation.workId,
            initiatedBy,
            code: errorCodeOf(error),
          });
        }
        continue;
      }
      try {
        const ports = {
          ...createFormationPorts(deps, { initiator: initiatorOf(snapshot), principal }),
          // IDN-03：撤权派发失败时归还步骤认领槽（端口可选，未注入则只计失败）。
          ...(deps.formationStepRelease === undefined ? {} : { formationStepRelease: deps.formationStepRelease }),
          // K13：协作修订计划复核物化门（可选）；无计划时 undefined，保持非计划队形兼容。
          ...(deps.reviewReadyOf === undefined ? {} : { reviewReadyOf: deps.reviewReadyOf }),
          // R1-C/r1（QA02）：派步预检核角色卡现值（可选）；未注入按旧语义放行，注入即强制，
          // 派发每步实时查现值、授权不缓存。
          // R1-C/r3（CR-01）：暂缓经 auditRolecardHoldOnce 按 stepId×roleId 复合键各自去重
          // （多步同时暂缓不再共用单槽逐拍覆盖刷屏）；核验放行只移除本键（releaseRolecardHold，
          // 不新增恢复审计、不扰同队形他键），持续拒绝只记一次，恢复后再拒按首次重记；
          // 审计写失败原样上抛（整批零创建，下一拍按同语义重试）。
          ...(deps.roleCardVerified === undefined ? {} : {
            roleCardVerified: deps.roleCardVerified,
            roleCardGateAudit: (gateFormationId: string, stepId: string, roleId: string, blocked: boolean): void => {
              if (blocked) {
                auditRolecardHoldOnce(gateFormationId, stepId, roleId, () => {
                  deps.audit(principal.actorId, 'FORMATION_STEP_ROLECARD_BLOCKED', gateFormationId, {
                    formationId: gateFormationId,
                    workId: snapshot.formation.workId,
                    stepId,
                    roleId,
                  });
                });
              } else {
                releaseRolecardHold(gateFormationId, stepId, roleId);
              }
            },
          }),
        };
        /** ORC-11：本次泵为待派发步骤算出的强制分段，随步骤 Run 输入冻结。 */
        let contextSegmentsByStep: Record<string, readonly unknown[]> | undefined;
        // R1-C/r1（QA01）：计划修订 CAS 失配（并发已处置旧计划）时置位——本拍不基于过期计划
        // 派发：跳过本队形的启动与派发，下一拍以最新活跃计划重评，不改在途结算。
        let planRevisionConflict = false;
        // FAL-09：预算耗尽即按内核顺序降级（先停会诊、再停第二轮自修、再停可降级供稿）。
        // used.steps 取已到终态的步骤数（不按 attempts 求和，重试不重复计数）；
        // token 取该 Work 的用量报告合计，未上报（UNKNOWN/PARTIAL）时记 0，该维度不判；
        // 时长按队形创建时刻到本次泵的墙钟差计。
        // NFR-13：主路径基线取计划各步骤声明预算之和（控制面无主路径实测用量存储），
        // 实际用量相对基线超过 token 5 倍或耗时 3 倍即超限。
        const planRecord = deps.orchestrationPlanGet(snapshot.formation.planId, snapshot.formation.planVersion);
        if (planRecord !== undefined) {
          const formation = formationOf(ports, formationId);
          if (formation !== undefined) {
            const plan = parseOrchestrationPlan(JSON.parse(planRecord.document));
            const terminal = new Set(['DONE', 'FAILED', 'CANCELLED', 'SKIPPED', 'DEGRADED']);
            const baseline = plan.steps.reduce(
              (sum, step) => ({
                tokens: sum.tokens + step.budget.tokens,
                durationMs: sum.durationMs + step.budget.durationMs,
              }),
              { tokens: 0, durationMs: 0 },
            );
            const used = {
              steps: snapshot.steps.filter((step) => terminal.has(step.state)).length,
              tokens: deps.usageTokensForWork?.(snapshot.formation.workId) ?? 0,
              durationMs: Math.max(0, Date.parse(deps.now()) - Date.parse(snapshot.formation.createdAt)),
            };
            // NFR-13：场景声明预算时按「场景上限 / 主路径基线」换算倍数上限；未声明回退固定 5 倍/3 倍。
            const scenario = deps.scenarioById(plan.scenarioId);
            // SCN-08：按「角色+步骤」归集 token；场景声明单步上限时据此判定，否则回退现有倍数。
            const roleStepFacts = roleStepBudgetFacts(
              plan,
              deps.usageTokensByRoleForWork?.(snapshot.formation.workId),
              scenario?.budget,
            );
            const measuredTokens = roleStepFacts.declared && roleStepFacts.totalTokens !== undefined
              ? roleStepFacts.totalTokens
              : deps.usageTokensForWork?.(snapshot.formation.workId) ?? 0;
            used.tokens = measuredTokens;
            const multiplierCap = multiplierCapOf(baseline, scenario?.budget);
            // ORC-06：已登记的扩限只抬高上限（不静默放宽，也不下调）；合并结果同时进判定与审计。
            const planBudget = mergeBudgetExtension(
              plan.budget,
              deps.budgetExtensionForWork?.(snapshot.formation.workId),
            );
            const input = { formation, planBudget, used, baseline, multiplierCap };
            const overStepCap = roleStepFacts.overStepCap;
            // A01-W2：预算耗尽事件本拍不存在即清预算签名（事件同态重现按首次重记）。
            if (!(budgetExhausted(input) || overStepCap)) {
              auditOncePerSemantics(formationId, 'budget', null, false, () => {});
            }
            if (budgetExhausted(input) || overStepCap) {
              const outcome = planBudgetDegradation(input);
              // 停止清单里的步骤按 R12 语义落终态：可降级供稿落 DEGRADED（degradedTo 记补位角色，
              // 整合门禁据此放行，队形可推进到 integrate/review），其余（会诊、非供稿自修）落
              // SKIPPED；只停内核列出的步骤，确定性校验、来源清单与独立复核不在其中。
              // C-38：落终态同时清 activeRunId（释放认领槽，槽位由步骤行表达），并取消该步
              // 仍处 QUEUED 的步骤 Run（runStateCancel，与 IDN-03 同口径）；已派发的走注入的
              // runCancel 完整取消流程，未注入时如实审计后保持现状，绝不留下占槽又无主的 Run。
              // A01-W2 r4（CR05-07/CR08-10）：停止清单落终态 + QUEUED 同步取消及其审计 + 预算审计
              // 由唯一 persist 回调一次执行（纯同步，绝不跨 await）；事务端口注入时同事务（任一
              // 失败整体回滚、下一拍按同语义重试），未注入时直写（内存端口/夹具兼容）。
              // 步骤落库逐条校验返回值，写不进即抛错（不把失败当真实停单）。
              const at = deps.now();
              const runStopWrites = (): Array<{ runId: string; stepId: string }> => {
                const externalCancels: Array<{ runId: string; stepId: string }> = [];
                for (const stop of outcome.plan.stopOrder) {
                  const step = snapshot.steps.find((row) => row.stepId === stop.stepId);
                  // DEV-03（对照 C-38/C-39）：快照可能过期，落库前按存储现值复核状态——只有可再尝试
                  // （PENDING/FAILED）或仍持有认领（RUNNING/UNKNOWN 且带 activeRunId，C-38 清槽）的
                  // 步骤才落终态；终态与无主在跑步骤跳过不覆写。
                  const current = deps.formationGet?.(formationId)?.steps.find((row) => row.stepId === stop.stepId);
                  if (!budgetStopWritable(current?.state, current?.activeRunId)) continue;
                  const runId = current?.activeRunId ?? step?.activeRunId;
                  const resolution = budgetStopResolution(stop, formation.degradable);
                  const updated = ports.formationStepUpdate(
                    formationId,
                    stop.stepId,
                    {
                      state: resolution.state,
                      ...(resolution.degradedTo !== undefined ? { degradedTo: resolution.degradedTo } : {}),
                      ...(runId !== undefined ? { activeRunId: null } : {}),
                      updatedAt: at,
                    },
                  );
                  if (!updated) throw new PlatformError('FORMATION_BUDGET_STOP_WRITE_FAILED', `${formationId}:${stop.stepId}`);
                  if (runId === undefined) continue;
                  const runState = deps.runStateOf?.(runId);
                  if (runState === 'QUEUED') {
                    const cancelled = deps.runStateCancel?.(runId, principal.actorId) === true;
                    deps.audit(principal.actorId, 'FORMATION_STEP_SKIP_RUN_QUEUED_CANCEL', runId, {
                      formationId, stepId: stop.stepId, cancelled,
                    });
                  } else if (runState === undefined || !['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(runState)) {
                    // 未注入 runStateOf 时按已派发处理（同 IDN-03 口径）；终态 Run 不再取消。
                    externalCancels.push({ runId, stepId: stop.stepId });
                  }
                }
                return externalCancels;
              };
              // A01-W2：预算停单审计的语义签名——只含原因/限值/停止清单/未完成清单等实质，
              // 排除纯流逝（usedTokens/usedDurationMs/逐拍用量明细）；planDigestOf 锁计划本体。
              const exhaustionReason = overStepCap && budgetExhaustionReason(input) === 'NONE'
                ? 'STEP_ROLE_CAP'
                : budgetExhaustionReason(input);
              const stoppedProjection = outcome.plan.stopOrder.map((stop) => {
                const resolution = budgetStopResolution(stop, formation.degradable);
                return {
                  stepId: stop.stepId,
                  tier: stop.tier,
                  state: resolution.state,
                  ...(resolution.degradedTo !== undefined ? { degradedTo: resolution.degradedTo } : {}),
                };
              });
              const notDoneSteps = outcome.plan.notDone.map((item) => item.stepId);
              // A01-W2（r2 复审）：签名含真实计量与步骤实质——usedSteps/usedTokens/角色计量、
              // 停止清单、notDone 与逐步骤状态表（任何状态迁移都改变签名），只排除纯墙钟流逝
              // （usedDurationMs 不进签名）；planDigestOf 锁计划本体。
              const budgetSignature = [
                exhaustionReason,
                planBudget.maxSteps,
                planBudget.maxTokens,
                planBudget.maxDurationMs,
                scenario?.budget?.maxTokensPerStep ?? null,
                overStepCap,
                outcome.releaseAllowed,
                used.steps,
                used.tokens,
                JSON.stringify(roleStepFacts.byStep),
                JSON.stringify(stoppedProjection),
                JSON.stringify(notDoneSteps),
                JSON.stringify(Object.fromEntries(snapshot.steps.map((row) => [row.stepId, row.state] as const))),
                planDigestOf(plan),
              ].join('|');
              const emitBudgetAudit = (): void => {
                deps.audit(principal.actorId, 'FORMATION_BUDGET_EXHAUSTED', formationId, {
                  formationId,
                  reason: exhaustionReason,
                  usedSteps: used.steps,
                  maxSteps: planBudget.maxSteps,
                  usedTokens: used.tokens,
                  maxTokens: planBudget.maxTokens,
                  usedDurationMs: used.durationMs,
                  maxDurationMs: planBudget.maxDurationMs,
                  baselineTokens: baseline.tokens,
                  baselineDurationMs: baseline.durationMs,
                  // SCN-08：按角色+步骤的计量与场景单步上限一并留证，未知角色不填 0。
                  roleStepTokens: roleStepFacts.byStep,
                  stepTokenLimit: scenario?.budget?.maxTokensPerStep ?? null,
                  overStepCap,
                  releaseAllowed: outcome.releaseAllowed,
                  // R12：停止清单逐项带落库终态；供稿降级附 degradedTo（补位角色），供追溯核对。
                  stopped: stoppedProjection,
                  notDone: notDoneSteps,
                });
              };
              // A01-W2：存在可写停单步骤（真实停单必记，以落库校验通过的真实成功为准）时强制写；
              // 否则语义未变的空拍整块跳过（不写步骤、不写审计）。
              const hasWritableStop = outcome.plan.stopOrder.some((stop) => {
                const current = deps.formationGet?.(formationId)?.steps.find((row) => row.stepId === stop.stepId);
                return budgetStopWritable(current?.state, current?.activeRunId);
              });
              if (hasWritableStop || pumpAuditMemo.get(formationId)?.budget !== budgetSignature) {
                // A01-W2 r4（CR08/CR10）：唯一同步 persist 回调，只调用一次——步骤落库、QUEUED
                // 同步取消及其审计、预算审计一起执行；两路只选其一：注入 budgetTransaction 时
                // 包进事务（任一失败整体回滚、下一拍按同语义重试），未注入时直写（内存端口兼容），
                // 同样必发预算审计；签名只排除纯时间流逝。提交成功才更新签名缓存。
                const persist = (): Array<{ runId: string; stepId: string }> => {
                  const cancels = runStopWrites();
                  emitBudgetAudit();
                  return cancels;
                };
                let externalCancels: Array<{ runId: string; stepId: string }> = [];
                const recorded = auditOncePerSemantics(formationId, 'budget', budgetSignature, hasWritableStop, () => {
                  externalCancels = deps.budgetTransaction === undefined
                    ? persist()
                    : deps.budgetTransaction(persist);
                });
                // 外部 runCancel（异步完整取消流程）只在事务提交成功后执行，绝不跨 await 进事务；
                // 每个 Run 仅尝试一次：失败如实审计（cancelled:false + 错误码），不吞不误报，
                // 步骤已按提交落终态，下一拍不再重试（收敛）。
                for (const item of recorded ? externalCancels : []) {
                  let cancelled = false;
                  let cancelCode: string | undefined;
                  try {
                    cancelled = await deps.runCancel?.(item.runId, principal.actorId) === true;
                  } catch (error) {
                    cancelCode = errorCodeOf(error);
                  }
                  deps.audit(principal.actorId, 'FORMATION_STEP_SKIP_RUN_CANCEL', item.runId, {
                    formationId,
                    stepId: item.stepId,
                    cancelled,
                    ...(cancelCode === undefined ? {} : { code: cancelCode }),
                  });
                }
              }
            } else {
              // A01-W2：预算耗尽事件消失（恢复未耗尽）即清签名；事件同态重现按首次重记。
              auditOncePerSemantics(formationId, 'budget', null, false, () => {});
            }
            // ORC-12：计划达成评估——按步骤终态与预算事实判定四态，结论落审计（不改步骤、不派发）。
            const evaluation = evaluatePlan(plan, {
              stepStates: Object.fromEntries(snapshot.steps.map((step) => [step.stepId, step.state])),
              ...(budgetExhausted(input) || overStepCap ? { budgetExhausted: true } : {}),
            });
            if (evaluation.state === 'PENDING') {
              // A01-W2：评估事件本拍不存在（PENDING）即清评估签名；同态重现按首次重记。
              auditOncePerSemantics(formationId, 'evaluation', null, false, () => {});
            }
            if (evaluation.state !== 'PENDING') {
              // A01-W2：评估审计按（计划×状态×理由）语义签名去重；状态或理由实质变化必记。
              const evaluationSignature = [
                plan.planId,
                plan.version,
                evaluation.state,
                JSON.stringify(evaluation.reasons),
                planDigestOf(plan),
              ].join('|');
              auditOncePerSemantics(formationId, 'evaluation', evaluationSignature, false, () => {
                deps.audit(principal.actorId, 'FORMATION_PLAN_EVALUATED', formationId, {
                  formationId,
                  planId: plan.planId,
                  planVersion: plan.version,
                  state: evaluation.state,
                  reasons: evaluation.reasons,
                });
              });
              // ORC-12：评估结果变化时生成新计划修订（同一 planId 的下一版），旧版 CAS 置 SUPERSEDED；
              // 同一评估结果已记录过就不再重复出修订，避免每拍都写入。
              // R1-C/r1（QA01）：修订三写（CAS/插入/成功审计）抽离 plan-revision-write.ts 原子执行，
              // 注入 budgetTransaction 时同一事务，任一失败整体回滚、异常原样上抛；CAS 失配返回
              // CONFLICT（零写入零审计），本拍不基于过期计划派发。
              const activePlan = deps.orchestrationPlanActive?.(snapshot.formation.workId) ?? planRecord;
              const records = deps.orchestrationPlanList?.(snapshot.formation.workId) ?? [activePlan];
              const decision = planRevisionDecision(activePlan, records, evaluation.state);
              if (decision.shouldRevise && deps.orchestrationPlanList !== undefined
                && deps.orchestrationPlanInsert !== undefined && deps.orchestrationPlanStatusSet !== undefined) {
                const outcome = writePlanRevision(
                  {
                    orchestrationPlanStatusSet: deps.orchestrationPlanStatusSet,
                    orchestrationPlanInsert: deps.orchestrationPlanInsert,
                    audit: deps.audit,
                    ...(deps.budgetTransaction === undefined ? {} : { transaction: deps.budgetTransaction }),
                  },
                  {
                    actorId: principal.actorId,
                    formationId,
                    activePlan,
                    nextVersion: decision.nextVersion,
                    marker: decision.marker,
                    state: evaluation.state,
                    at: deps.now(),
                  },
                );
                if (outcome === 'CONFLICT') planRevisionConflict = true;
              }
            }
            // ORC-11：派发前按角色上下文预算切分步骤输入；超限强制分段并留审计，不整篇装入。
            // 分段结果另按步骤号收进 Run 输入（contextSegments），不改表结构。
            const contextSegments: Array<Record<string, unknown>> = [];
            contextSegmentsByStep = {};
            // ORC-11 / KNW-23：本拍固定一次来源，所有分段共用同一冻结身份；取不到时如实标 null，
            // 分段只作「改用抽取工具」的信号，不装入全文、也不回落到实时检索。
            const sourcePin = pinSegmentSource(deps.contextSourceForWork?.(snapshot.formation.workId));
            for (const step of plan.steps) {
              const row = snapshot.steps.find((item) => item.stepId === step.stepId);
              if (row === undefined || row.state !== 'PENDING') continue;
              const budget = contextBudgetFor(step.roleId, deps.contextBudgetOverrides);
              const segmentation = segment(step.budget.tokens, budget);
              if (!segmentation.forced) continue;
              const entry = {
                stepId: step.stepId,
                roleId: step.roleId,
                maxTokens: budget.maxTokens,
                segmentPolicy: budget.segmentPolicy,
                budgetSource: budget.source,
                segments: segmentation.segments,
                // 每个装入片段按同一冻结来源固定；null 表示来源不可固定，片段不得直接装入。
                source: sourcePin.ok ? sourcePin.source : null,
                loadable: sourcePin.ok,
              };
              contextSegments.push(entry);
              contextSegmentsByStep[step.stepId] = [entry];
            }
            if (contextSegments.length === 0) contextSegmentsByStep = undefined;
            // A01-W2：分段事件本拍不存在（无可分段步骤）即清分段签名；同态重现按首次重记。
            if (contextSegments.length === 0) {
              auditOncePerSemantics(formationId, 'segment', null, false, () => {});
            }
            if (contextSegments.length > 0) {
              // A01-W2（CR01 复审 r2）：来源与分段用真实结构规范化（JSON 深序列化），不用 String()
              // 折叠对象；SEGMENTED 与 SOURCE_MISSING 同拍成对写、成对去重；每段完整区间入签名，
              // 同数量不同内容、来源变动均可识别。
              const segmentSignature = JSON.stringify({
                plan: planDigestOf(plan),
                source: sourcePin.ok ? sourcePin.source : { missing: sourcePin.code },
                steps: contextSegments,
              });
              auditOncePerSemantics(formationId, 'segment', segmentSignature, false, () => {
                deps.audit(principal.actorId, 'FORMATION_CONTEXT_SEGMENTED', formationId, {
                  formationId,
                  planId: plan.planId,
                  planVersion: plan.version,
                  source: sourcePin.ok ? sourcePin.source : null,
                  sourceMissing: !sourcePin.ok,
                  steps: contextSegments,
                });
                // 来源不可固定的分段单独留一条缺口审计：只发信号、不装入全文。
                if (!sourcePin.ok) {
                  deps.audit(principal.actorId, 'FORMATION_CONTEXT_SOURCE_MISSING', formationId, {
                    formationId,
                    workId: snapshot.formation.workId,
                    code: sourcePin.code,
                    steps: contextSegments.map((entry) => entry.stepId),
                    loadFullText: false,
                  });
                }
              });
            }
          }
        }
        // ORC-07：验证后的缺陷模式进入责任岗位的预检清单，随步骤 Run 输入冻结（只提醒复核，
        // 不改变档位、不驱动判定）；与分段同走 contextSegments 这一条通道。
        const precheckFacts: Array<{ stepId: string; roleId: string; patterns: number }> = [];
        for (const row of snapshot.steps) {
          if (row.state !== 'PENDING') continue;
          const items = deps.defectPrecheckFor?.(row.roleId) ?? [];
          if (items.length === 0) continue;
          const entry = { kind: 'precheck', roleId: row.roleId, items };
          contextSegmentsByStep = {
            ...(contextSegmentsByStep ?? {}),
            [row.stepId]: [...(contextSegmentsByStep?.[row.stepId] ?? []), entry],
          };
          precheckFacts.push({ stepId: row.stepId, roleId: row.roleId, patterns: items.length });
        }
        if (precheckFacts.length > 0) {
          deps.audit(principal.actorId, 'FORMATION_PRECHECK_INJECTED', formationId, {
            formationId,
            workId: snapshot.formation.workId,
            steps: precheckFacts,
          });
        }
        // 先转降级再放行：超轮次步骤落 DEGRADED（终态，视同 DONE 解锁下游）并留审计，随后放行不再认领它。
        const exhausted = degradeExhaustedSteps(ports, formationId);
        for (const item of exhausted) {
          deps.audit(principal.actorId, 'FORMATION_STEP_EXHAUSTED', formationId, {
            formationId,
            stepId: item.stepId,
            level: item.level,
            attempts: item.attempts,
            fallback: item.fallback,
          });
        }
        // W1c（QA01）：启动批外层同步事务接点——注入时 launch 在事务内执行，本批端口仅覆盖
        // createStepRun（保留原 ports 的 initiator/formationStepRelease/reviewReadyOf 定制与
        // 上下文分段，不改全局）；认领失败抛错整批回滚、下一拍重试，不留孤儿 Run；
        // 未注入时保持原行为。派发只在事务提交后。
        const launchWithPorts = (createStepRun: FormationPortsDeps['createStepRun']): string[] =>
          launchReadySteps(
            { ...ports, createStepRun: (request: Parameters<FormationPortsDeps['createStepRun']>[0]) => createStepRun(request, initiatorOf(snapshot)) },
            formationId,
            contextSegmentsByStep,
          );
        const runIds = planRevisionConflict
          ? []
          : deps.launchTransaction === undefined
            ? launchReadySteps(ports, formationId, contextSegmentsByStep)
            : launchTransactionWithRolecardHoldStaging(deps.launchTransaction, formationId, launchWithPorts);
        launched += runIds.length;
        // 绑定未决的步骤 Run 先不派发：run.bind-knowledge 命令写回绑定、补入派发消息后，
        // 下一次泵按 runBindingPending=false 放行；推迟的只计数，不算失败。派发只在提交后。
        const ready = runIds.filter((runId) => !deps.runBindingPending(runId));
        deferred += runIds.length - ready.length;
        const result = await dispatchStepRuns(ports, ready);
        dispatched += result.dispatched;
        failed += result.failed;
      } catch (error) {
        deps.audit(principal.actorId, 'FORMATION_PUMP_FAILED', formationId, {
          formationId,
          code: errorCodeOf(error),
        });
      }
    }
    return { formations: snapshots.length, launched, deferred, dispatched, failed };
  };

  /** 步骤 Run 终态回写：普通 Run（无队形身份）直接返回。C-37：结算与步骤补丁/交接在同一
   *  Run 终态事务里是同一原子单元——回写失败即带审计原样外抛，让 Run 终态事务整体回滚
   *  （Run 保持非终态、终态事件可重试），绝不吞错后照常提交：那会让尝试行已结算而步骤
   *  永久卡在 RUNNING/旧状态、下游交接缺失。IDN-03：结算成功后若发起人已被撤权，对该队形
   *  执行停编排例程（幂等）；例程异常只审计 FORMATION_STOPPED_FAILED，绝不影响 Run 终态迁移。 */
  const onRunTerminal = (record: RunRecord): void => {
    if (!deps.enabled()) return;
    const identity = formationIdentityOf(record);
    if (identity === undefined) return;
    if (deps.formationAttemptByRun(record.runId) === undefined) return;
    let settled: 'SETTLED' | 'IGNORED';
    try {
      settled = onStepRunTerminal(createFormationPorts(deps), record.runId);
    } catch (error) {
      deps.audit('service:formation-executor', 'FORMATION_STEP_SETTLE_FAILED', record.runId, {
        runId: record.runId,
        formationId: identity.formationId,
        stepId: identity.stepId,
        attempt: identity.attempt,
        code: errorCodeOf(error),
      });
      throw error;
    }
    if (settled !== 'SETTLED') return;
    try {
      const snapshot = deps.formationGet(identity.formationId);
      const initiatedBy = snapshot?.formation.initiatedBy;
      if (snapshot === undefined || !initiatedBy) return;
      if (deps.membershipRevokedOf?.(snapshot.formation.workId, initiatedBy) === true) {
        // 审计主体用队形发起人（本回调无 principal）；例程自身幂等，重复命中时静默跳过。
        stopFormationForRevocation(snapshot, initiatedBy);
      }
    } catch (error) {
      deps.audit('service:formation-executor', 'FORMATION_STOPPED_FAILED', identity.formationId, {
        runId: record.runId,
        formationId: identity.formationId,
        stepId: identity.stepId,
        code: errorCodeOf(error),
      });
    }
  };

  /** 策略型场景异步入口：解析场景 → 若 planningMode=autonomous 且未显式给计划则调用 Harness
   *  规划器（从全量岗位目录选角与分工）→ 审计提案 → 交 start 统一校验/冻结/落库；
   *  非策略型场景直接走同步 start（模板场景行为不变）。 */
  const startAutonomous = async (workId: string, input: FormationStartInput, principal: Principal): Promise<FormationView> => {
    if (!deps.enabled()) throw new PlatformError('FORMATION_DISABLED');
    if (input.plan !== undefined) return start(workId, input, principal);
    const scenarioId = input.scenarioId ?? deps.defaultScenarioIdOf(workId);
    if (scenarioId === undefined) throw new PlatformError('FORMATION_SCENARIO_UNKNOWN', workId);
    const scenario = deps.scenarioById(scenarioId);
    if (scenario === undefined) throw new PlatformError('FORMATION_SCENARIO_UNKNOWN', scenarioId);
    if (scenario.planningMode !== 'autonomous') return start(workId, input, principal);
    const workAppId = deps.workAppOf?.(workId);
    if ((deps.workAppOf && (!workAppId || !scenario.apps.includes(workAppId)))
      || (input.scenarioId !== undefined && input.scenarioId !== scenarioId)) {
      throw new PlatformError('SCENARIO_INVALID', '队形场景与工作应用或计划声明不一致');
    }
    const activeRun = deps.activeRunForWork(workId);
    if (activeRun !== undefined && formationIdentityOf(activeRun) === undefined) {
      throw new PlatformError('WORK_ACTIVE_RUN_EXISTS', `${activeRun.runId}:${activeRun.snapshot.state}`);
    }
    const activeFormation = deps.formationListActive().find((snapshot) => snapshot.formation.workId === workId);
    if (activeFormation !== undefined) throw new PlatformError('FORMATION_ACTIVE_EXISTS', activeFormation.formation.formationId);
    const planner = deps.autonomousPlanner;
    if (planner === undefined) throw new PlatformError('AUTONOMOUS_PLANNER_UNAVAILABLE', scenarioId);
    const formationId = input.formationId ?? `form-${randomUUID()}`;
    const planId = `plan-${formationId}`;
    const planned = await planner.plan({
      workId,
      goal: deps.workGoalOf?.(workId) ?? '',
      appId: workAppId ?? scenario.apps.at(0) ?? '',
      scenario,
      inputArtifacts: scenario.inputArtifacts,
      planId,
      planVersion: 1,
    });
    deps.audit(principal.actorId, 'AUTONOMOUS_PLAN_PROPOSED', formationId, {
      workId,
      scenarioId,
      planId,
      attempts: planned.attempts,
      steps: planned.plan.steps.map((step) => ({ stepId: step.stepId, roleId: step.roleId, dependsOn: step.dependsOn })),
      ...(planned.rationale === undefined ? {} : { rationale: planned.rationale }),
    });
    return start(workId, { ...input, formationId, plan: planned.plan, scenarioId }, principal);
  };

  return { start, startAutonomous, get, pump, onRunTerminal };
};
