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
import type { FormationSnapshot } from '../formation-store.js';
import type { OrchestrationPlanRecord } from '../orchestration-plan-store.js';
import { planCanonicalJson, planDigestOf } from '../orchestration-plan-digest.js';
import { formationForScenario } from '../scenarios/formations.js';
import { planFromScenario } from '../scenarios/plan-from-scenario.js';
import type { Scenario } from '../scenarios/scenario-schema.js';
import { budgetExhausted, planBudgetDegradation } from '../autonomy/budget-degrade-wiring.js';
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

/** start 的入参：显式计划、场景号或队形实例号指定；都缺省时用应用默认场景生成计划。 */
export interface FormationStartInput {
  plan?: OrchestrationPlan;
  scenarioId?: string;
  formationId?: string;
  /** 按步骤号注入的升级级别；未知步骤号忽略，缺省则所有步骤不带级别。 */
  escalationLevels?: Readonly<Record<string, string>>;
}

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

/** 用途：装配队形服务；全部落库与建 Run 都经 deps，模块自身不接触存储。
 *  参数：deps 为服务依赖。
 *  返回：start / get / pump / onRunTerminal 四个入口。 */
export const createFormationService = (deps: FormationServiceDeps): FormationControlService => {
  /** 显式入口：开关、两道活动约束、定计划、计划入库、建队形、审计一拍完成，返回队形视图。 */
  const start = (workId: string, input: FormationStartInput, principal: Principal): FormationView => {
    if (!deps.enabled()) throw new PlatformError('FORMATION_DISABLED');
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
    const formationId = input.formationId ?? `form-${randomUUID()}`;
    const plan = input.plan ?? planFromScenario({ scenario, planId: `plan-${formationId}`, version: 1 });
    const formationKind = formationForScenario(scenario);
    // 计划按 (planId, version) 不可变入库：已存在就复用，否则以本次摘要与规范文档落一版。
    if (deps.orchestrationPlanGet(plan.planId, plan.version) === undefined) {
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
    const view = formationStepView(ports, formationId);
    if (view === undefined) throw new PlatformError('FORMATION_NOT_FOUND', formationId);
    return view;
  };

  /** 读 Work 最新队形的纯数据视图；没有队形即 FORMATION_NOT_FOUND。 */
  const get = (workId: string): FormationView => {
    const snapshot = deps.formationLatestByWork(workId);
    if (snapshot === undefined) throw new PlatformError('FORMATION_NOT_FOUND', workId);
    const view = formationStepView(createFormationPorts(deps), snapshot.formation.formationId);
    if (view === undefined) throw new PlatformError('FORMATION_NOT_FOUND', snapshot.formation.formationId);
    return view;
  };

  /** 队形泵：对每个活动队形依次放行就绪步骤并派发；单个队形出错只审计并继续，不中断整拍。 */
  const pump = async (principal: Principal): Promise<FormationPumpResult> => {
    if (!deps.enabled()) return { formations: 0, launched: 0, deferred: 0, dispatched: 0, failed: 0 };
    const snapshots = deps.formationListActive();
    let launched = 0;
    let deferred = 0;
    let dispatched = 0;
    let failed = 0;
    for (const snapshot of snapshots) {
      const formationId = snapshot.formation.formationId;
      try {
        const ports = createFormationPorts(deps, { initiator: initiatorOf(snapshot), principal });
        // FAL-09：预算耗尽即按内核顺序降级（先停会诊、再停第二轮自修、再停可降级供稿）。
        // used.steps 取已到终态的步骤数（不按 attempts 求和，重试不重复计数）；
        // token 用量账本尚未接入控制面，tokens 传 0，该维度判据当前不生效；
        // 时长按队形创建时刻到本次泵的墙钟差计。
        const planRecord = deps.orchestrationPlanGet(snapshot.formation.planId, snapshot.formation.planVersion);
        if (planRecord !== undefined) {
          const formation = formationOf(ports, formationId);
          if (formation !== undefined) {
            const plan = parseOrchestrationPlan(JSON.parse(planRecord.document));
            const terminal = new Set(['DONE', 'FAILED', 'CANCELLED', 'SKIPPED', 'DEGRADED']);
            const used = {
              steps: snapshot.steps.filter((step) => terminal.has(step.state)).length,
              tokens: 0,
              durationMs: Math.max(0, Date.parse(deps.now()) - Date.parse(snapshot.formation.createdAt)),
            };
            const input = { formation, planBudget: plan.budget, used };
            if (budgetExhausted(input)) {
              const outcome = planBudgetDegradation(input);
              // 停止清单里的步骤落 SKIPPED（既有终态）：下游依赖不再满足，本次泵也不会再认领它们；
              // 只停内核列出的步骤，确定性校验、来源清单与独立复核不在其中。
              const at = deps.now();
              for (const stop of outcome.plan.stopOrder) {
                ports.formationStepUpdate(formationId, stop.stepId, { state: 'SKIPPED', updatedAt: at });
              }
              deps.audit(principal.actorId, 'FORMATION_BUDGET_EXHAUSTED', formationId, {
                formationId,
                usedSteps: used.steps,
                maxSteps: plan.budget.maxSteps,
                releaseAllowed: outcome.releaseAllowed,
                stopped: outcome.plan.stopOrder.map((stop) => ({ stepId: stop.stepId, tier: stop.tier })),
                notDone: outcome.plan.notDone.map((item) => item.stepId),
              });
            }
          }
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
        const runIds = launchReadySteps(ports, formationId);
        launched += runIds.length;
        // 绑定未决的步骤 Run 先不派发：run.bind-knowledge 命令写回绑定、补入派发消息后，
        // 下一次泵按 runBindingPending=false 放行；推迟的只计数，不算失败。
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

  /** 步骤 Run 终态回写：普通 Run（无队形身份）直接返回；结算失败只审计，绝不向外抛
   *  （回调跑在 Run 终态落库的同一事务里，不能影响状态迁移）。 */
  const onRunTerminal = (record: RunRecord): void => {
    if (!deps.enabled()) return;
    const identity = formationIdentityOf(record);
    if (identity === undefined) return;
    if (deps.formationAttemptByRun(record.runId) === undefined) return;
    try {
      onStepRunTerminal(createFormationPorts(deps), record.runId);
    } catch (error) {
      deps.audit('service:formation-executor', 'FORMATION_STEP_SETTLE_FAILED', record.runId, {
        runId: record.runId,
        formationId: identity.formationId,
        stepId: identity.stepId,
        attempt: identity.attempt,
        code: errorCodeOf(error),
      });
    }
  };

  return { start, get, pump, onRunTerminal };
};
