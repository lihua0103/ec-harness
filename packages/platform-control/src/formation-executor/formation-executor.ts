/** 队形执行器（formation-executor）：在编排计划与持久队形之间做纯编排——建队形、按就绪步骤认领并
 *  建步骤 Run、终态回写、UNKNOWN 按证据解除。所有落库与建 Run 都经 FormationExecutorPorts；模块
 *  不直接接触存储、不取系统时钟。落库端口全部是同步函数（接线方可用一个事务包住），异步的只有
 *  派发。错误分两类：本模块自造的配置错误用控制面 PlatformError，内核给出的错误码用内核自己的
 *  FormationError，不做 instanceof 判断也不包装。 */

import {
  FormationError,
  claimStep,
  createFormation,
  markStep,
  readySteps,
  resolveUnknownStep,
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

/** 步骤 Run 的终态结果：outputRevision 为步骤产物的修订号，artifactDigest 为交接件摘要。 */
export interface StepRunResult {
  outcome: StepOutcome;
  outputRevision?: number;
  artifactDigest?: string;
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
}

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

/** 把两次队形之间的步骤补丁逐个落到步骤行；无变化的步骤不产生补丁。 */
const applyStepPatches = (
  ports: FormationExecutorPorts,
  formationId: string,
  before: Formation,
  after: Formation,
): void => {
  for (const change of stepPatches(formationId, before, after)) {
    ports.formationStepUpdate(formationId, change.stepId, change.patch);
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
  return toFormationView(formation);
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
  return formation === undefined ? undefined : toFormationView(formation);
}

/** 已用尽轮次的步骤：级别、已用尝试数与兜底方式，供接线方转入兜底处置。 */
export interface ExhaustedStep {
  readonly stepId: string;
  readonly level: FindingLevel;
  readonly attempts: number;
  readonly fallback: EscalationFallback;
}

/** 找出已用尽发现级别轮次上限的步骤：无级别或未知级别的步骤不算，未到上限的也不算。
 *  纯函数，只读入参。 */
export function exhaustedSteps(formation: Formation): ExhaustedStep[] {
  const exhausted: ExhaustedStep[] = [];
  for (const step of formation.steps) {
    const level = escalationLevelOf(step);
    if (level === undefined || ruleOf(level) === undefined) continue;
    const decision = decideRound(level, step.attempts);
    if (decision === undefined || !decision.exhausted) continue;
    exhausted.push({
      stepId: step.stepId,
      level: decision.level,
      attempts: step.attempts,
      fallback: fallbackOf(level) as EscalationFallback,
    });
  }
  return exhausted;
}

/** 在并发上限内认领全部拓扑就绪步骤：先建步骤 Run 取真实 runId，再以它认领，全部认领完成后
 *  统一落步骤补丁与尝试行（activeRunId 与尝试行都记真实 runId），返回这些真实 runId。认领仍是
 *  落库前的并发闸：内核拒绝认领的步骤不落账（其 Run 已建但不落账）；没有可认领步骤或建步骤
 *  Run 抛错时批次零落库。已用尽发现级别轮次的步骤直接跳过：不建 Run、不认领、不落账。 */
export function launchReadySteps(
  ports: FormationExecutorPorts,
  formationId: string,
  contextSegments?: Readonly<Record<string, readonly unknown[]>>,
): string[] {
  const snapshot = ports.formationGet(formationId);
  if (snapshot === undefined) return [];
  const before = toFormation(snapshot);
  const ready = readySteps(before, {
    runningCount: runningCountOf(before),
    maxConcurrency: before.maxConcurrency,
  });
  const exhaustedIds = new Set(exhaustedSteps(before).map((item) => item.stepId));
  const claimedAt = ports.now();
  const launched: LaunchedStep[] = [];
  let after = before;
  for (const step of ready) {
    if (exhaustedIds.has(step.stepId)) continue;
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
    if (!claimed.ok) continue;
    after = claimed.formation;
    launched.push({ stepId: step.stepId, roleId: step.roleId, attempt, runId });
  }
  if (launched.length === 0) return [];
  applyStepPatches(ports, formationId, before, after);
  insertStartedAttempts(ports, formationId, before, after, claimedAt);
  return launched.map((item) => item.runId);
}

/** 把已用尽轮次的步骤置为 DEGRADED 并返回它们；无超限返回空数组。落库以 escalation:<兜底> 记
 *  降级去向——degradedTo 列语义是补位角色号，这里的前缀标明该步走的是兜底而非真实补位。 */
export function degradeExhaustedSteps(
  ports: FormationExecutorPorts,
  formationId: string,
): ExhaustedStep[] {
  const snapshot = ports.formationGet(formationId);
  if (snapshot === undefined) return [];
  const exhausted = exhaustedSteps(toFormation(snapshot));
  if (exhausted.length === 0) return [];
  const at = ports.now();
  for (const item of exhausted) {
    ports.formationStepUpdate(formationId, item.stepId, {
      state: 'DEGRADED',
      degradedTo: `escalation:${item.fallback}`,
      updatedAt: at,
    });
  }
  return exhausted;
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
  const marked = markStep(formation, {
    stepId: attempt.stepId,
    runId,
    outcome,
    outputRevision,
  });
  if (!marked.ok) return 'IGNORED';
  const settledAt = ports.now();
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
