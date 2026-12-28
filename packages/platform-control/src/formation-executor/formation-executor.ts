/** 队形执行器（formation-executor）：在编排计划与持久队形之间做纯编排——建队形、按就绪步骤认领并
 *  建步骤 Run、终态回写、UNKNOWN 按证据解除。所有落库与建 Run 都经 FormationExecutorPorts；模块
 *  不直接接触存储、不取系统时钟。落库端口全部是同步函数（接线方可用一个事务包住），异步的只有
 *  派发。错误分两类：本模块自造的配置错误用控制面 PlatformError，内核给出的错误码用内核自己的
 *  FormationError，不做 instanceof 判断也不包装。 */

import {
  FormationError,
  MAX_STEP_ATTEMPTS,
  claimStep,
  createFormation,
  markStep,
  readySteps,
  replaceStep,
  resolveUnknownStep,
  schedulerProgressV2Enabled,
  type Formation,
  type FormationScenarioInput,
  type OrchestrationPlan,
  type ResolutionDisposition,
  type StepOutcome,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type {
  FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord, FormationStepState,
  FormationHandoffRecord,
} from '../formation-store.js';
import type {
  FormationAttemptOutcome, FormationStepAttemptRecord,
} from '../formation-attempt-store.js';
import type { FormationId } from '../scenarios/formations.js';
import type { Principal } from '../policy.js';
import {
  attemptsStarted, escalationLevelOf, formationRecordOf, stepPatches, stepRecordsOf, toFormation,
  type FormationStepWithLevel,
} from './formation-mapping.js';
import { toFormationView, type FormationView } from './formation-view.js';
import {
  decideRound, fallbackOf, ruleOf, type EscalationFallback, type FindingLevel,
} from './escalation-ladder.js';

/** 建一次步骤 Run 的请求：步骤号与尝试号确定 runId，由端口按契约落 Run 行。
 *  contextSegments 为 ORC-11 的强制分段结果：有值时随 Run 输入冻结，不整篇装入。 */
export interface StepRunRequest {
  formationId: string;
  workId: string;
  planId: string;
  stepId: string;
  roleId: string;
  attempt: number;
  contextSegments?: readonly unknown[];
}

/** 步骤 Run 的终态结果：outputRevision 为步骤产物的修订号，artifactDigest 为交接件摘要。
 *  failureReason/timedOut 供 EL-06 开关开启时识别超时耗尽（可选，缺省不影响既有行为）。 */
export interface StepRunResult {
  outcome: StepOutcome;
  outputRevision?: number;
  artifactDigest?: string;
  failureReason?: string;
  timedOut?: boolean;
}

/** 队形执行器依赖的端口：队形与尝试的落库、场景与步骤 Run 的建立和派发；全部落库函数同步。 */
export interface FormationExecutorPorts {
  /** 插入队形头行与全部步骤行（接线方以同一事务包裹后续写入）。 */
  formationInsert(formation: FormationRecord, steps: readonly FormationStepRecord[]): void;
  /** 读取队形快照；队形不存在返回 undefined。 */
  formationGet(formationId: string): FormationSnapshot | undefined;
  /** 按增量补丁更新一个步骤行；命中返回 true。 */
  formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean;
  /** 追加一条交接记录。 */
  formationHandoffAppend(handoff: FormationHandoffRecord): void;
  /** 插入一次步骤尝试（未结算时 outcome 与 settledAt 为 null）。 */
  formationAttemptInsert(record: FormationStepAttemptRecord): void;
  /** 只在尚未结算时写入结局；返回是否改动一行。 */
  formationAttemptSettle(
    formationId: string,
    stepId: string,
    attempt: number,
    outcome: FormationAttemptOutcome,
    settledAt: string,
  ): boolean;
  /** 按 runId 回查尝试；没有返回 undefined。 */
  formationAttemptByRun(runId: string): FormationStepAttemptRecord | undefined;
  /** 按场景号取建队形所需信息；场景未登记返回 undefined。 */
  scenarioOf(scenarioId: string): FormationScenarioInput | undefined;
  /** 为一次尝试建立步骤 Run，返回已创建 Run 的真实 runId。 */
  createStepRun(request: StepRunRequest): string;
  /** 派发一次步骤 Run；单个派发失败以异常表达。 */
  dispatchStepRun(runId: string): Promise<void>;
  /** IDN-03：释放一个步骤的认领槽（撤权派发失败时归还该步）；未注入时撤权路径只计失败。 */
  formationStepRelease?(formationId: string, stepId: string, runId: string): boolean;
  /** 取步骤 Run 的终态结果；尚未产生结果返回 undefined。 */
  runResultOf(runId: string): StepRunResult | undefined;
  /** 当前时刻（UTC ISO 8601），由接线方注入，模块不读系统时钟。 */
  now(): string;
  /** EL-06 开关 SCHEDULER_PROGRESS_V2 的显式注入；缺省读环境变量（默认关，关闭时行为不变）。 */
  progressV2?: boolean;
  /** K12/K15/K16：协作修订计划复核门禁。返回 undefined=该队形无修订计划（普通无计划队形兼容，不误阻）；
   *  false=缺 wiring/缺计划或最新物化未完成/目标不符，暂不派复核；true=当前物化与目标已核，放行复核；
   *  抛出（含服务层审计写失败）由内核预检整批上抛且本批零创建，不吞错。 */
  reviewReadyOf?(formationId: string, stepId: string): boolean | undefined;
  /** R1-C/r1（QA02）：派步预检核本步角色卡现值。未注入按旧语义放行（合成夹具与评测路径不受影响）；
   *  注入即强制：false=未核验，暂缓该步（保持 PENDING、本拍不建 Run，核验恢复后下一拍按原规则
   *  派发，可恢复），其他合法步不受影响；检查抛出=异常不放行，整批上抛且本批零创建（K16 同语义）。 */
  roleCardVerified?(roleId: string): boolean;
  /** R1-C/r1（QA02）：角色卡暂缓/放行的受控审计通道（去重与清签名由注入方负责，避免逐拍无界刷屏）；
   *  blocked=true 记暂缓、false 清该步签名（恢复后再次撤卡按首次重记）；未注入时只暂缓不留痕。 */
  roleCardGateAudit?(formationId: string, stepId: string, roleId: string, blocked: boolean): void;
}

/** 读取开关：端口显式注入优先，否则读环境变量 SCHEDULER_PROGRESS_V2（默认关）。 */
const progressV2Of = (ports: FormationExecutorPorts): boolean =>
  ports.progressV2 ?? schedulerProgressV2Enabled(process.env);

/** 已终态的步骤状态：不会再被调度，也不会占用认领槽位。 */
const TERMINAL_STEP_STATES: readonly FormationStepState[] = [
  'DONE', 'FAILED', 'CANCELLED', 'SKIPPED', 'DEGRADED',
];

/** 内核结局与尝试结局同域：逐值映射，任一域新增取值都会在此处暴露为类型错误。 */
const ATTEMPT_OUTCOME: Readonly<Record<StepOutcome, FormationAttemptOutcome>> = {
  DONE: 'DONE',
  FAILED: 'FAILED',
  UNKNOWN: 'UNKNOWN',
  CANCELLED: 'CANCELLED',
};

/** 一次成功认领的登记项：runId 为 createStepRun 返回的真实 runId，attempt 用于交接号与尝试行。 */
interface LaunchedStep {
  stepId: string;
  roleId: string;
  attempt: number;
  runId: string;
}

/** 把端口返回的数字修订号转成队形与交接使用的文本修订号；缺省保持缺省。 */
const revisionOf = (value: number | undefined): string | undefined =>
  value === undefined ? undefined : String(value);

/** 统计当前占用调度名额的 RUNNING 步骤数（UNKNOWN 占槽由认领互斥保证）。 */
const runningCountOf = (formation: Formation): number =>
  formation.steps.filter((step) => step.state === 'RUNNING').length;

/** 把两次队形之间的步骤补丁逐个落到步骤行；无变化的步骤不产生补丁。R2：strict（仅
 *  launchReadySteps 建单分支启用）时补丁未命中（formationStepUpdate 返回 false）即按
 *  FORMATION_STEP_PATCH_MISSED 上抛，交外层同步事务整批回滚；其余调用方维持原忽略语义不变。 */
const applyStepPatches = (
  ports: { formationStepUpdate: FormationExecutorPorts['formationStepUpdate'] },
  formationId: string,
  before: Formation,
  after: Formation,
  options?: { strict?: boolean },
): void => {
  for (const change of stepPatches(formationId, before, after)) {
    const written = ports.formationStepUpdate(formationId, change.stepId, change.patch);
    if (options?.strict === true && !written) {
      throw new PlatformError('FORMATION_STEP_PATCH_MISSED', `${formationId}:${change.stepId}`);
    }
  }
};

/** 把两次队形之间新开始的尝试逐个落成尝试行，认领时刻统一取入参 at。 */
const insertStartedAttempts = (
  ports: FormationExecutorPorts,
  formationId: string,
  before: Formation,
  after: Formation,
  at: string,
): void => {
  for (const started of attemptsStarted(formationId, before, after)) {
    ports.formationAttemptInsert({
      formationId,
      stepId: started.stepId,
      attempt: started.attempt,
      runId: started.runId,
      outcome: null,
      claimedAt: at,
      settledAt: null,
    });
  }
};

/** 步骤 DONE 后给每个直接下游追加一条交接记录；没有输出修订即无锁定依据，不追加。 */
const appendDownstreamHandoffs = (
  ports: FormationExecutorPorts,
  formationId: string,
  formation: Formation,
  terminal: { stepId: string; runId: string; attempt: number; outputRevision?: string },
  artifactDigest: string | undefined,
  createdAt: string,
): void => {
  const revision = terminal.outputRevision;
  if (revision === undefined) return;
  for (const step of formation.steps) {
    if (!step.dependsOn.includes(terminal.stepId)) continue;
    ports.formationHandoffAppend({
      handoffId: `${formationId}:${terminal.stepId}:${terminal.attempt}:${step.stepId}`,
      formationId,
      fromStep: terminal.stepId,
      toStep: step.stepId,
      runId: terminal.runId,
      ...(artifactDigest !== undefined ? { artifactDigest } : {}),
      revision,
      createdAt,
    });
  }
};

/** 按编排计划建队形：场景未登记抛 FORMATION_SCENARIO_UNKNOWN；成功后落头行与步骤行并返回视图。
 *  队形种类由调用方判定并随入参传入，原样写进 formation_kind 列；发起人写进 initiated_by /
 *  initiator_kind，队形内所有步骤 Run 都以发起人作创建主体（服务主体过不了创建决策门）。 */
export function startFormation(
  ports: FormationExecutorPorts,
  input: {
    formationId: string;
    workId: string;
    plan: OrchestrationPlan;
    formationKind: FormationId;
    initiator: { actorId: string; kind: Principal['kind'] };
    /** 按步骤号注入的升级级别；未知步骤号忽略，缺省则所有步骤不带级别。 */
    escalationLevels?: Readonly<Record<string, string>>;
  },
): FormationView {
  const scenario = ports.scenarioOf(input.plan.scenarioId);
  if (scenario === undefined) {
    throw new PlatformError('FORMATION_SCENARIO_UNKNOWN', input.plan.scenarioId);
  }
  const formation = createFormation(input.plan, scenario);
  // 建队形返回即深冻结，不能改返回值：另建一份带级别与计划步预算的步骤表交落库，
  // 两者都由映射层交叉类型携带（SCN-07：步骤预算随队形账本留存）。
  const stepsWithLevel: FormationStepWithLevel[] = formation.steps.map((step) => {
    const level = input.escalationLevels?.[step.stepId];
    const planStep = input.plan.steps.find((item) => item.stepId === step.stepId);
    const budgetJson = planStep === undefined ? undefined : JSON.stringify(planStep.budget);
    return {
      ...step,
      ...(level === undefined ? {} : { escalationLevel: level }),
      ...(budgetJson === undefined ? {} : { budgetJson }),
    };
  });
  ports.formationInsert(
    formationRecordOf(input.formationId, input.workId, formation, input.formationKind, input.initiator),
    stepRecordsOf(input.formationId, { ...formation, steps: stepsWithLevel }),
  );
  return toFormationView(formation, input.formationId);
}

/** 按 formationId 从快照还原 runtime 队形；不存在返回 undefined。 */
export function formationOf(
  ports: FormationExecutorPorts,
  formationId: string,
): Formation | undefined {
  const snapshot = ports.formationGet(formationId);
  return snapshot === undefined ? undefined : toFormation(snapshot);
}

/** 读队形的纯数据视图；不存在返回 undefined。 */
export function formationStepView(
  ports: FormationExecutorPorts,
  formationId: string,
): FormationView | undefined {
  const formation = formationOf(ports, formationId);
  return formation === undefined ? undefined : toFormationView(formation, formationId);
}

/** 已用尽轮次的步骤：级别、已用尝试数与兜底方式，供接线方转入兜底处置。 */
export interface ExhaustedStep {
  readonly stepId: string;
  readonly level: FindingLevel;
  readonly attempts: number;
  readonly fallback: EscalationFallback;
}

/** 可再尝试的步骤状态（C-39）：只统计这两档——PENDING 还没起跑，FAILED 可按内核重试规则
 *  再认领；DONE/DEGRADED 等终态不得覆写，RUNNING/UNKNOWN 的认领租约仍在（markStep 也只认
 *  RUNNING），提前降级会改写在跑步骤并留下占槽无主。 */
export const RETRYABLE_STEP_STATES: readonly FormationStepState[] = ['PENDING', 'FAILED'];

/** 找出已用尽发现级别轮次上限的步骤：无级别或未知级别的步骤不算，未到上限的也不算，
 *  非 PENDING/FAILED（终态或在跑）的步骤同样不算（C-39）。纯函数，只读入参。
 *  v2 开启时补充：供稿步骤尝试已耗尽（attempts ≥ MAX_STEP_ATTEMPTS）但无级别规则可用时，
 *  仍按兜底 mark-not-qc-passed 纳入降级，避免耗尽供稿永久卡在 FAILED。 */
export function exhaustedSteps(
  formation: Formation,
  options?: { progressV2?: boolean },
): ExhaustedStep[] {
  const exhausted: ExhaustedStep[] = [];
  const seen = new Set<string>();
  for (const step of formation.steps) {
    if (!RETRYABLE_STEP_STATES.includes(step.state)) continue;
    const level = escalationLevelOf(step);
    if (level === undefined || ruleOf(level) === undefined) continue;
    const decision = decideRound(level, step.attempts);
    if (decision === undefined || !decision.exhausted) continue;
    seen.add(step.stepId);
    exhausted.push({
      stepId: step.stepId,
      level: decision.level,
      attempts: step.attempts,
      fallback: fallbackOf(level) as EscalationFallback,
    });
  }
  if (options?.progressV2 === true) {
    for (const step of formation.steps) {
      if (seen.has(step.stepId)) continue;
      if (!RETRYABLE_STEP_STATES.includes(step.state)) continue;
      if (step.kind !== 'contribution' || step.attempts < MAX_STEP_ATTEMPTS) continue;
      const levelText = escalationLevelOf(step);
      const level = (levelText ?? 'blocking') as FindingLevel;
      const fallback = (levelText === undefined ? undefined : fallbackOf(levelText))
        ?? 'mark-not-qc-passed';
      exhausted.push({
        stepId: step.stepId,
        level,
        attempts: step.attempts,
        fallback: fallback as EscalationFallback,
      });
    }
  }
  return exhausted;
}

/** A01 主责依赖闸入参的步骤最小面：runtime 队形步骤与快照步骤行皆结构满足。 */
export interface LeadGateStep {
  readonly stepId: string;
  readonly kind: string;
  readonly state: string;
  readonly dependsOn: readonly string[];
}

/** A01 主责依赖闸（导出纯函数，存量派发路径复用同一谓词）：按真实图 kind/dependsOn 判断 stepId
 *  的上游闭包内是否存在未 DONE 的主责（lead）步骤——主责 PENDING/RUNNING/UNKNOWN/FAILED 均视为
 *  未完成，经降级供稿等终态上游「就绪」的下游步骤都不得越过主责派发；主责 DONE 且上游完备返回
 *  false（放行）。R2：上游闭包内出现真实图不存在的悬空 id 时完成性不可证，返回 true 阻断收口
 *  （fail-closed）；目标 stepId 自身不在图中保持原语义返回 false。纯函数只读入参、不依赖目标
 *  步骤自身状态（PENDING/RUNNING 皆可判），与 launchReadySteps 的 reviewBlocked 同口径。 */
export function hasIncompleteLeadUpstream(
  steps: readonly LeadGateStep[],
  stepId: string,
): boolean {
  const stepById = new Map(steps.map((item) => [item.stepId, item]));
  const target = stepById.get(stepId);
  if (target === undefined) return false;
  const incompleteLeadIds = new Set(steps
    .filter((item) => item.kind === 'lead' && item.state !== 'DONE')
    .map((item) => item.stepId));
  const seen = new Set<string>();
  const stack: string[] = [...target.dependsOn];
  while (stack.length > 0) {
    const upstreamId = stack.pop();
    if (upstreamId === undefined || seen.has(upstreamId)) continue;
    seen.add(upstreamId);
    const upstream = stepById.get(upstreamId);
    if (upstream === undefined) return true;
    if (incompleteLeadIds.has(upstreamId)) return true;
    stack.push(...upstream.dependsOn);
  }
  return false;
}

/** 在并发上限内认领全部拓扑就绪步骤：先建步骤 Run 取真实 runId，再以它认领，全部认领完成后
 *  统一落步骤补丁与尝试行（activeRunId 与尝试行都记真实 runId），返回这些真实 runId。认领是
 *  落库前的并发闸：内核拒绝认领即按其错误码上抛（R2：不再静默 continue——那会留下 Run 已建而
 *  步骤不落账的孤儿并幂等活锁），由外层同步事务整批回滚；补丁未命中同样上抛。没有可认领步骤
 *  或建步骤 Run 抛错时批次零落库。已用尽发现级别轮次的步骤直接跳过：不建 Run、不认领、不落账。
 *  K16：先对本批全部可派步骤统一预检复核门（reviewReadyOf），再按原顺序/限额创建；复核门抛出
 *  （含服务层审计写失败）时原样上抛且本批零创建，不吞错、不越过阻塞。
 *  A01：主责（lead）未 DONE 时，经降级供稿等终态上游「就绪」的下游步骤暂缓派发——按真实图
 *  kind/dependsOn 判上游闭包，不硬编码步骤号，不阻无关并行；主责 DONE 后下一次泵自然放行。
 *  R2：认领拒绝与补丁未命中一律上抛（不静默 continue/忽略），交外层同步事务整批回滚后同号
 *  重试不重；上游 id 悬空一并由导出谓词阻断。 */
export function launchReadySteps(
  ports: FormationExecutorPorts,
  formationId: string,
  contextSegments?: Readonly<Record<string, readonly unknown[]>>,
): string[] {
  const snapshot = ports.formationGet(formationId);
  if (snapshot === undefined) return [];
  const before = toFormation(snapshot);
  const progressV2 = progressV2Of(ports);
  const ready = readySteps(before, {
    runningCount: runningCountOf(before),
    maxConcurrency: before.maxConcurrency,
  }, { progressV2 });
  const exhaustedIds = new Set(exhaustedSteps(before, { progressV2 }).map((item) => item.stepId));
  // A01/R2：下游步骤不得越过未完成主责启动（内核 readySteps 只按依赖终态判就绪，预算零尝试把
  // 供稿落 DEGRADED 后 integrate 会在主责未 DONE 时被误放行），也不得经悬空上游 id 收口——
  // 两类一律复用导出纯谓词 hasIncompleteLeadUpstream 判定（存量派发同一闸；目标自身未知保持
  // 原语义不误判）；主责 DONE 且上游完备即放行，与主责无依赖关系的并行步骤不受影响。
  // K9/CR02 + K10/CR03：独立复核只在同轮无其它未决步骤（PENDING/RUNNING/UNKNOWN）且主笔已 DONE 时
  // 放行——协作续作把主笔重开为 PENDING/RUNNING 期间不派 review，保证「仅物化完成允许本轮独立 QC」；
  // SKIPPED/CANCELLED 等真正终态与普通队形不再被误阻（旧单 run 队形在复核就绪时本就满足）。
  const reviewBlocked = before.steps.some((item) => item.kind !== 'review'
    && (item.state === 'PENDING' || item.state === 'RUNNING' || item.state === 'UNKNOWN'
      || (item.kind === 'lead' && item.state !== 'DONE')));
  // K16：批内统一先预检所有可派步骤的复核门，再按原顺序创建；预检抛错（含审计写失败）即整批中止，
  // 此前不建任何 Run（不得先建前面步骤 Run 再因后续复核门异常留下半批）。
  const dispatchable: (typeof ready)[number][] = [];
  for (const step of ready) {
    if (exhaustedIds.has(step.stepId)) continue;
    if (hasIncompleteLeadUpstream(before.steps, step.stepId)) continue;
    if (step.kind === 'review') {
      if (reviewBlocked) continue;
      // K12/K16：修订计划复核派发前核最新物化完成与目标；无计划（undefined）按旧行为兼容放行；
      // false 暂缓该步（不越过其它可派步骤），抛出则整批上抛且本批零创建。
      if (ports.reviewReadyOf?.(formationId, step.stepId) === false) continue;
    }
    // R1-C/r1（QA02）：派步预检核本步角色卡现值，早于 Run 创建；未注入按旧语义放行，注入即强制。
    // false=未核验：暂缓该步（保持 PENDING、本拍不建 Run、核验恢复后下一拍按原规则派发，可恢复；
    // 不改已启动结算），其他合法步保原规则；检查抛出=异常不放行，整批上抛且本批零创建。
    if (ports.roleCardVerified !== undefined) {
      const blocked = ports.roleCardVerified(step.roleId) === false;
      ports.roleCardGateAudit?.(formationId, step.stepId, step.roleId, blocked);
      if (blocked) continue;
    }
    dispatchable.push(step);
  }
  const claimedAt = ports.now();
  const launched: LaunchedStep[] = [];
  let after = before;
  for (const step of dispatchable) {
    const attempt = step.attempts + 1;
    const runId = ports.createStepRun({
      formationId,
      workId: snapshot.formation.workId,
      planId: before.planId,
      stepId: step.stepId,
      roleId: step.roleId,
      attempt,
      ...(contextSegments?.[step.stepId] === undefined ? {} : { contextSegments: contextSegments[step.stepId] }),
    });
    const claimed = claimStep(after, { stepId: step.stepId, runId });
    if (!claimed.ok) {
      // R2：认领拒绝不再静默 continue——Run 已建而步骤不落账会留孤儿 Run 并幂等活锁；
      // 按内核错误码原样上抛，交外层同步事务整批回滚（含已建 Run），重试同号不重。
      throw new FormationError(claimed.code);
    }
    after = claimed.formation;
    launched.push({ stepId: step.stepId, roleId: step.roleId, attempt, runId });
  }
  if (launched.length === 0) return [];
  applyStepPatches(ports, formationId, before, after, { strict: true });
  insertStartedAttempts(ports, formationId, before, after, claimedAt);
  return launched.map((item) => item.runId);
}

/** 把已用尽轮次的步骤置为 DEGRADED 并返回它们；无超限返回空数组。落库以 escalation:<兜底> 记
 *  降级去向——degradedTo 列语义是补位角色号，这里的前缀标明该步走的是兜底而非真实补位。
 *  C-39：只对可再尝试状态（PENDING/FAILED）的步骤落 DEGRADED；落库前按快照现值再核一次状态，
 *  状态已离开可再尝试集合的步骤跳过并如实从返回清单剔除，绝不覆写 DONE/RUNNING 步骤。 */
export function degradeExhaustedSteps(
  ports: FormationExecutorPorts,
  formationId: string,
): ExhaustedStep[] {
  const snapshot = ports.formationGet(formationId);
  if (snapshot === undefined) return [];
  const formation = toFormation(snapshot);
  const exhausted = exhaustedSteps(formation, { progressV2: progressV2Of(ports) });
  if (exhausted.length === 0) return [];
  const at = ports.now();
  const stepById = new Map(formation.steps.map((step) => [step.stepId, step]));
  const degraded: ExhaustedStep[] = [];
  for (const item of exhausted) {
    const step = stepById.get(item.stepId);
    if (step === undefined || !RETRYABLE_STEP_STATES.includes(step.state)) continue;
    ports.formationStepUpdate(formationId, item.stepId, {
      state: 'DEGRADED',
      degradedTo: `escalation:${item.fallback}`,
      updatedAt: at,
    });
    degraded.push(item);
  }
  return degraded;
}

/** 逐个派发步骤 Run：单个抛错计入 failed 并继续，其余照常派发。IDN-03：派发遇成员撤权
 *  （ACCESS_REVOKED）时归还该步骤的认领槽，让该步随停编排例程收尾；归还失败也吞掉
 *  （不外抛、不中断整拍），其余错误维持现状只计失败。 */
export async function dispatchStepRuns(
  ports: FormationExecutorPorts,
  runIds: readonly string[],
): Promise<{ dispatched: number; failed: number }> {
  let dispatched = 0;
  let failed = 0;
  for (const runId of runIds) {
    try {
      await ports.dispatchStepRun(runId);
      dispatched += 1;
    } catch (error) {
      if (error instanceof PlatformError && error.code === 'ACCESS_REVOKED') {
        try {
          const attempt = ports.formationAttemptByRun(runId);
          if (attempt !== undefined) {
            ports.formationStepRelease?.(attempt.formationId, attempt.stepId, runId);
          }
        } catch {
          // 归还失败不外抛：整轮泵不能因单个撤权派发崩掉。
        }
      }
      failed += 1;
    }
  }
  return { dispatched, failed };
}

/** 步骤 Run 终态回写：找得到未结算尝试才推进队形；取不到结果按 UNKNOWN 处理。以一次
 *  attemptSettle 作为唯一栅栏，结算成功才落步骤补丁并给下游追加交接。 */
export function onStepRunTerminal(
  ports: FormationExecutorPorts,
  runId: string,
): 'SETTLED' | 'IGNORED' {
  const attempt = ports.formationAttemptByRun(runId);
  if (attempt === undefined || attempt.outcome !== null) return 'IGNORED';
  const formation = formationOf(ports, attempt.formationId);
  if (formation === undefined) return 'IGNORED';
  const result = ports.runResultOf(runId);
  const outcome: StepOutcome = result === undefined ? 'UNKNOWN' : result.outcome;
  const outputRevision = revisionOf(result?.outputRevision);
  const settledAt = ports.now();
  if (progressV2Of(ports)) {
    const target = formation.steps.find((step) => step.stepId === attempt.stepId);
    const timedOut = result?.timedOut === true || /TIMEOUT/i.test(result?.failureReason ?? '');
    const hasContribution = result?.outputRevision !== undefined
      || (typeof result?.artifactDigest === 'string' && result.artifactDigest !== '');
    let degradedReason: string | undefined;
    if (target?.kind === 'contribution') {
      if (outcome === 'DONE' && !hasContribution) {
        degradedReason = 'NO_CONTRIBUTION';
      } else if (outcome === 'FAILED' && attempt.attempt >= MAX_STEP_ATTEMPTS) {
        degradedReason = timedOut ? 'TIMEOUT' : 'CONTRIBUTION_FAILED';
      }
    }
    if (degradedReason !== undefined && target !== undefined) {
      if (target.state !== 'RUNNING' || target.activeRunId !== runId) return 'IGNORED';
      const settled = ports.formationAttemptSettle(
        attempt.formationId,
        attempt.stepId,
        attempt.attempt,
        'FAILED',
        settledAt,
      );
      if (!settled) return 'IGNORED';
      ports.formationStepUpdate(attempt.formationId, attempt.stepId, {
        state: 'DEGRADED',
        activeRunId: null,
        degradedTo: `escalation:${degradedReason.toLowerCase()}`,
        updatedAt: settledAt,
      });
      return 'SETTLED';
    }
  }
  const marked = markStep(formation, {
    stepId: attempt.stepId,
    runId,
    outcome,
    outputRevision,
  });
  if (!marked.ok) return 'IGNORED';
  const settled = ports.formationAttemptSettle(
    attempt.formationId,
    attempt.stepId,
    attempt.attempt,
    ATTEMPT_OUTCOME[outcome],
    settledAt,
  );
  if (!settled) return 'IGNORED';
  applyStepPatches(ports, attempt.formationId, formation, marked.formation);
  if (outcome === 'DONE') {
    appendDownstreamHandoffs(
      ports,
      attempt.formationId,
      marked.formation,
      { stepId: attempt.stepId, runId, attempt: attempt.attempt, outputRevision },
      result?.artifactDigest,
      settledAt,
    );
  }
  return 'SETTLED';
}

/** UNKNOWN 步骤按证据解除：按 runId 找回尝试后调内核处置并落补丁；尝试或队形缺失返回 IGNORED，
 *  内核拒绝（证据缺失、步骤非 UNKNOWN、认领过期）按内核错误类与错误码原样抛出。 */
export function resolveStepUnknown(
  ports: FormationExecutorPorts,
  input: {
    runId: string;
    disposition: ResolutionDisposition;
    evidenceRef: string;
    outputRevision?: number;
  },
): 'RESOLVED' | 'IGNORED' {
  const attempt = ports.formationAttemptByRun(input.runId);
  if (attempt === undefined) return 'IGNORED';
  const formation = formationOf(ports, attempt.formationId);
  if (formation === undefined) return 'IGNORED';
  const resolved = resolveUnknownStep(formation, {
    stepId: attempt.stepId,
    runId: input.runId,
    disposition: input.disposition,
    evidenceRef: input.evidenceRef,
    outputRevision: revisionOf(input.outputRevision),
  });
  if (!resolved.ok) {
    throw new FormationError(resolved.code);
  }
  applyStepPatches(ports, attempt.formationId, formation, resolved.formation);
  return 'RESOLVED';
}

/** 队形是否已收束：全部步骤到终态（PENDING/RUNNING/UNKNOWN 任一存在即未完成）。 */
export function isFormationComplete(formation: Formation): boolean {
  return formation.steps.every((step) => TERMINAL_STEP_STATES.includes(step.state));
}

/** K10/CR04 步骤补丁 CAS 期望（旧态/activeRunId/attempts 全部逐项匹配才写入）。 */
export interface FormationStepCasExpectation {
  state: FormationStepState;
  activeRunId?: string;
  attempts: number;
}

/** K9/K10 协作续作重开所需的最小端口（控制面存储委托的结构子集；K10 起重开必须带 CAS）。 */
export interface CollaborationContinuationPorts {
  formationGet(formationId: string): FormationSnapshot | undefined;
  formationStepCas(
    formationId: string,
    stepId: string,
    patch: FormationStepPatch,
    expected: FormationStepCasExpectation,
  ): boolean;
}

export type CollaborationContinuationTarget = 'lead' | 'review';

export interface CollaborationContinuationResult {
  opened: boolean;
  reason: 'OPENED' | 'ALREADY_OPEN' | 'FORMATION_MISSING' | 'FORMATION_INACTIVE'
    | 'STEP_MISSING' | 'STATE_NOT_REOPENABLE' | 'ACTIVE_RUN_PRESENT' | 'CAS_CONFLICT';
  stepId?: string;
  attempt?: number;
}

/** K9/K10 协作续作重开（PC 侧既有补丁守卫，不动 runtime 导出）：只在队形 ACTIVE 且未请求取消时，
 *  把真实拓扑中合法终态且无 active 的目标步骤经既有 stepPatches 守卫重开为 PENDING（不改 attempts）：
 *  - target=lead 只从 DONE 重开（整合完成待主笔续作物化 / QC 退回待主笔续作修订）；
 *  - target=review 从 DONE（显式退回判词跑完）或 FAILED 重开（QC 退回后新物化完成，开启下一轮独立复核）。
 *  K10/CR04：写入必须带期望旧态/activeRunId/attempts 的 CAS；CAS 失败即重读快照确认是否被并发
 *  续作（已 PENDING/RUNNING/UNKNOWN → ALREADY_OPEN 幂等恢复），否则 CAS_CONFLICT 拒绝且零改写。
 *  重复/迟到/取消/STOPPED/非合法终态/有 activeRunId 一律不多开；下一次 launchReadySteps 才以
 *  attempts+1 建真实新 attempt Run，并由既有 claim/尝试唯一键防重启重复派发。 */
export function applyCollaborationContinuation(
  ports: CollaborationContinuationPorts,
  formationId: string,
  target: CollaborationContinuationTarget,
): CollaborationContinuationResult {
  const snapshot = ports.formationGet(formationId);
  if (snapshot === undefined) return { opened: false, reason: 'FORMATION_MISSING' };
  if (snapshot.formation.state !== 'ACTIVE' || snapshot.formation.cancelRequested === 1) {
    return { opened: false, reason: 'FORMATION_INACTIVE' };
  }
  const step = snapshot.steps.find((item) => item.kind === target);
  if (step === undefined) return { opened: false, reason: 'STEP_MISSING' };
  if (step.state === 'PENDING' || step.state === 'RUNNING' || step.state === 'UNKNOWN') {
    return { opened: false, reason: 'ALREADY_OPEN', stepId: step.stepId };
  }
  const legal = target === 'lead'
    ? step.state === 'DONE'
    : (step.state === 'DONE' || step.state === 'FAILED');
  if (!legal) return { opened: false, reason: 'STATE_NOT_REOPENABLE', stepId: step.stepId };
  if (step.activeRunId !== undefined) return { opened: false, reason: 'ACTIVE_RUN_PRESENT', stepId: step.stepId };
  const before = toFormation(snapshot);
  const after = replaceStep(before, step.stepId, (item) => ({ ...item, state: 'PENDING', activeRunId: undefined }));
  const expected: FormationStepCasExpectation = {
    state: step.state,
    ...(step.activeRunId === undefined ? {} : { activeRunId: step.activeRunId }),
    attempts: step.attempts,
  };
  let patched = false;
  for (const change of stepPatches(formationId, before, after)) {
    if (change.stepId !== step.stepId) continue;
    patched = ports.formationStepCas(formationId, change.stepId, change.patch, expected);
  }
  if (patched) return { opened: true, reason: 'OPENED', stepId: step.stepId, attempt: step.attempts + 1 };
  // K10/CR04：CAS 失败后重读快照幂等恢复（并发者已把目标置为进行中）——不叠加 attempt。
  const afterConflict = ports.formationGet(formationId)?.steps.find((item) => item.kind === target);
  if (afterConflict !== undefined
    && (afterConflict.state === 'PENDING' || afterConflict.state === 'RUNNING' || afterConflict.state === 'UNKNOWN')) {
    return { opened: false, reason: 'ALREADY_OPEN', stepId: afterConflict.stepId };
  }
  return { opened: false, reason: 'CAS_CONFLICT', stepId: step.stepId };
}

/** K10/CR01 异常扣留的步骤落既有可恢复 UNKNOWN 态（K10 服务层在协作写/续作失败时调用）：
 *  仅在尝试未结算、步骤仍为 RUNNING 且 activeRunId===runId 时，经内核 markStep 置 UNKNOWN（保留
 *  activeRunId 占槽，防重派）并结算尝试为 UNKNOWN；返回是否落账。之后只可按证据走 resolveUnknownStep，
 *  不给假 RUNNING、不自动放行下游/复核。 */
export type WithheldSettleOutcome = 'SETTLED_UNKNOWN' | 'LATE_OR_TERMINAL' | 'ROLLED_BACK';

export interface WithheldStepSettlePorts {
  formationGet(formationId: string): FormationSnapshot | undefined;
  formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean;
  /** K13：步骤 CAS（旧态/activeRunId/attempts 全部匹配才写）；扣留必须以 CAS 防并发覆盖。 */
  formationStepCas(
    formationId: string,
    stepId: string,
    patch: FormationStepPatch,
    expected: FormationStepCasExpectation,
  ): boolean;
  formationAttemptByRun(runId: string): FormationStepAttemptRecord | undefined;
  formationAttemptSettle(
    formationId: string,
    stepId: string,
    attempt: number,
    outcome: FormationAttemptOutcome,
    settledAt: string,
  ): boolean;
  /** K12/K13：接线方同步事务（同库同连接）；注入时读、CAS 与 attempt 结算全部在事务内执行。 */
  transaction?<T>(run: () => T): T;
}

export function settleWithheldStepAsUnknown(
  ports: WithheldStepSettlePorts,
  runId: string,
  at: string,
): WithheldSettleOutcome {
  const run = (inTransaction: boolean): WithheldSettleOutcome => {
    // K13：attempt/step 的读取与校验全部在事务内（避免事务外读到旧态再写）；迟到/终态返回 LATE_OR_TERMINAL。
    const attempt = ports.formationAttemptByRun(runId);
    if (attempt === undefined || attempt.outcome !== null) return 'LATE_OR_TERMINAL';
    const snapshot = ports.formationGet(attempt.formationId);
    if (snapshot === undefined) return 'LATE_OR_TERMINAL';
    const current = snapshot.steps.find((item) => item.stepId === attempt.stepId);
    if (current === undefined || current.state !== 'RUNNING' || current.activeRunId !== runId) return 'LATE_OR_TERMINAL';
    const before = toFormation(snapshot);
    const marked = markStep(before, { stepId: attempt.stepId, runId, outcome: 'UNKNOWN' });
    if (!marked.ok) return 'LATE_OR_TERMINAL';
    const changes = stepPatches(attempt.formationId, before, marked.formation)
      .filter((change) => change.stepId === attempt.stepId);
    if (changes.length === 0) return 'LATE_OR_TERMINAL';
    const afterStep = marked.formation.steps.find((item) => item.stepId === attempt.stepId);
    const expected: FormationStepCasExpectation = {
      state: current.state,
      ...(current.activeRunId === undefined ? {} : { activeRunId: current.activeRunId }),
      attempts: current.attempts,
    };
    let patched = false;
    for (const change of changes) {
      patched = ports.formationStepCas(attempt.formationId, change.stepId, change.patch, expected);
    }
    if (!patched) {
      // CAS 未命中（并发改写）：未落任何行；事务路径抛哨兵回滚，非事务路径无副作用。
      if (inTransaction) throw new PlatformError('WITHHELD_SETTLE_ROLLED_BACK', `run=${runId} step=${attempt.stepId} stage=step`);
      return 'ROLLED_BACK';
    }
    const settled = ports.formationAttemptSettle(attempt.formationId, attempt.stepId, attempt.attempt, 'UNKNOWN', at);
    if (!settled) {
      if (inTransaction) throw new PlatformError('WITHHELD_SETTLE_ROLLED_BACK', `run=${runId} step=${attempt.stepId} stage=attempt`);
      // K14：无事务回滚只对刚更新后的快照做 CAS 恢复；冲突不覆盖后继、不能证明安全即显式拒绝
      // （不假报 ROLLED_BACK），生产事务路径仍抛哨兵整体回滚。
      if (afterStep === undefined) {
        throw new PlatformError('WITHHELD_SETTLE_ROLLBACK_FAILED', `run=${runId} step=${attempt.stepId} stage=rollback`);
      }
      const rollbackExpected: FormationStepCasExpectation = {
        state: afterStep.state,
        ...(afterStep.activeRunId === undefined ? {} : { activeRunId: afterStep.activeRunId }),
        attempts: afterStep.attempts,
      };
      const restored = ports.formationStepCas(attempt.formationId, attempt.stepId, {
        state: current.state,
        activeRunId: current.activeRunId ?? null,
        updatedAt: current.updatedAt,
      }, rollbackExpected);
      if (!restored) throw new PlatformError('WITHHELD_SETTLE_ROLLBACK_FAILED', `run=${runId} step=${attempt.stepId} stage=rollback`);
      return 'ROLLED_BACK';
    }
    return 'SETTLED_UNKNOWN';
  };
  if (ports.transaction === undefined) return run(false);
  try {
    return ports.transaction(() => run(true));
  } catch (error) {
    if (error instanceof PlatformError && error.code === 'WITHHELD_SETTLE_ROLLED_BACK') return 'ROLLED_BACK';
    throw error;
  }
}
