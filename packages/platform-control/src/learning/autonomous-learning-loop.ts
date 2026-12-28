/** 平台级自主编排学习闭环（生成 → 对照评分 → 学习轮 → 验证/激活 → 下一轮）：
 *  - 状态持久化在控制面既有 task_state_events/task_state_latest（owner='autonomous-learning-loop'），
 *    每次迁移一个事件，revision 单调递增，幂等 messageId 防重复；
 *  - 由控制面调度器每拍推进一次（异步端口：建工作/发起策略型队形/读队形/评分/激活）；
 *  - 停止条件：达到目标 overallRatio、达到最大轮次、失败码或人工停止、墙钟超时；
 *  - 每步落控制面审计（actor 为调度主体）；不依赖任何 CLI 脚本触发。
 *  评分器与激活器经部署配置的模块/端口注入；本模块不写死项目路径、业务口径或阈值。 */
import { randomUUID } from 'node:crypto';
import type { PgConnection } from '../pg/pg-connection.js';
import { latestTaskState } from '../task-state/task-state-ingest.js';
import { PlatformError } from '../registry.js';

export const LEARNING_LOOP_OWNER = 'autonomous-learning-loop';
export const LEARNING_LOOP_SCHEMA = 'dsh.autonomous-learning-loop/1';

export type LearningLoopPhase =
  | 'PLANNED'
  | 'GENERATING'
  | 'SCORING'
  | 'LEARNING'
  | 'ACTIVATING'
  | 'COMPLETED'
  | 'STOPPED'
  | 'FAILED';

export const TERMINAL_LOOP_PHASES: readonly LearningLoopPhase[] = ['COMPLETED', 'STOPPED', 'FAILED'];

export interface LearningLoopMetrics {
  readonly overallRatio: number | null;
  readonly metrics?: Record<string, unknown>;
  readonly failureCode?: string;
}

export interface LearningLoopActivation {
  readonly candidates: number;
  readonly activated: number;
  readonly withheld: number;
  readonly failureCode?: string;
  /** 激活所需前置事实尚未就绪（如评审判断尚未落库）；闭环保持当前阶段等待下一拍，不计失败。 */
  readonly notReady?: boolean;
  readonly detail?: unknown;
}

export interface LearningLoopRound {
  readonly round: number;
  readonly startedAt: string;
  generationWorkId?: string;
  generationFormationId?: string;
  generationDoneAt?: string;
  learningWorkId?: string;
  learningFormationId?: string;
  learningDoneAt?: string;
  score?: LearningLoopMetrics;
  activation?: LearningLoopActivation;
}

export interface LearningLoopState {
  readonly schema: typeof LEARNING_LOOP_SCHEMA;
  readonly loopId: string;
  readonly phase: LearningLoopPhase;
  readonly currentRound: number;
  readonly rounds: readonly LearningLoopRound[];
  readonly stopReason?: string;
  readonly failureCode?: string;
  /** FAILED/STOPPED 发生时所处阶段；RESUME 据此回到该阶段继续（缺省按轮次记录推断）。 */
  readonly failedPhase?: LearningLoopPhase;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: number;
}

/** 单个学习闭环的部署配置（数据资产：项目路径/目标模板/阈值/上限，全部来自部署配置）。 */
export interface AutonomousLearningLoopConfig {
  readonly loopId: string;
  readonly enabled?: boolean;
  readonly projectId: string;
  readonly workspaceId?: string;
  readonly appId: string;
  readonly appVersion: string;
  readonly generationScenarioId: string;
  readonly learningScenarioId: string;
  readonly targetOverallRatio: number;
  /** 用户口径（2026-12-28）：全部 sheet 逐项一致率门槛；配置后/评分器返回 sheets 时必须全部 sheet ≥ 该值才 TARGET_REACHED。 */
  readonly targetPerSheetRatio?: number;
  readonly maxRounds: number;
  readonly maxWallMs?: number;
  readonly context: Readonly<Record<string, string>>;
  readonly generationGoalTemplate: string;
  readonly learningGoalTemplate: string;
  readonly scorerModule?: string;
  /** 发起主体（默认部署配置；操作员或服务主体，审计按此 actor 记账）。 */
  readonly principal?: { readonly actorId: string; readonly kind: 'operator' | 'service' };
  readonly activator?: {
    readonly candidatesPathTemplate: string;
    readonly activationPathTemplate: string;
    readonly knowledgeBaseUrl?: string;
    /** V2.1：统一知识库验证/发布的服务凭据环境变量名（缺省 DSH_KNOWLEDGE_SERVICE_TOKEN）。 */
    readonly serviceTokenEnv?: string;
  };
}

export interface LoopFormationStepView {
  readonly stepId: string;
  readonly roleId: string;
  readonly state: string;
  readonly runId?: string | null;
}

export interface LoopFormationView {
  readonly formationId?: string;
  readonly steps: readonly LoopFormationStepView[];
}

export interface LearningLoopWorkPort {
  createWork(
    input: {
      projectId: string;
      workspaceId?: string;
      appId: string;
      appVersion: string;
      title: string;
      goal: string;
      batch?: string;
    },
    idempotencyKey: string,
    config: AutonomousLearningLoopConfig,
  ): Promise<{ workId: string }>;
  startFormation(workId: string, scenarioId: string, config: AutonomousLearningLoopConfig): Promise<LoopFormationView>;
  getFormation(workId: string, config: AutonomousLearningLoopConfig): Promise<LoopFormationView | undefined>;
}

export interface LearningLoopScorerPort {
  score(input: {
    config: AutonomousLearningLoopConfig;
    state: LearningLoopState;
    round: LearningLoopRound;
    formation: LoopFormationView;
    context: Record<string, string>;
  }): Promise<LearningLoopMetrics>;
}

export interface LearningLoopActivatorPort {
  activate(input: {
    config: AutonomousLearningLoopConfig;
    state: LearningLoopState;
    round: LearningLoopRound;
    formation: LoopFormationView;
    context: Record<string, string>;
    reviewJudgment: unknown;
  }): Promise<LearningLoopActivation>;
}

export interface AutonomousLearningLoopRunner {
  tick(): Promise<{ loops: number; advanced: number; errors: number }>;
  stateOf(loopId: string): LearningLoopState | undefined;
  stop(loopId: string, reason: string): LearningLoopState | undefined;
}

export interface AutonomousLearningLoopRunnerOptions {
  readonly db: PgConnection;
  readonly loops: readonly AutonomousLearningLoopConfig[];
  readonly principal: { actorId: string };
  readonly work: LearningLoopWorkPort;
  readonly scorerFor: (config: AutonomousLearningLoopConfig) => LearningLoopScorerPort | undefined;
  readonly activatorFor: (config: AutonomousLearningLoopConfig) => LearningLoopActivatorPort | undefined;
  readonly reviewJudgmentOf?: (runId: string) => unknown;
  readonly audit: (actorId: string, action: string, target: string, details: Record<string, unknown>) => void;
  readonly now?: () => string;
}

const TERMINAL_STEP_STATES = new Set(['DONE', 'FAILED', 'CANCELLED', 'SKIPPED', 'DEGRADED']);
const FAILED_STEP_STATES = new Set(['FAILED', 'CANCELLED']);

const isFinal = (formation: LoopFormationView): boolean =>
  formation.steps.length > 0 && formation.steps.every((step) => TERMINAL_STEP_STATES.has(step.state));

const failedSteps = (formation: LoopFormationView): LoopFormationStepView[] =>
  formation.steps.filter((step) => FAILED_STEP_STATES.has(step.state));

const renderTemplate = (template: string, context: Record<string, string>, label: string): string => {
  const missing = new Set<string>();
  const result = template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, key: string) => {
    const value = context[key];
    if (value === undefined) {
      missing.add(key);
      return '';
    }
    return value;
  });
  if (missing.size > 0) throw new PlatformError('LEARNING_LOOP_TEMPLATE_VARIABLE_MISSING', `${label}:${[...missing].join(',')}`);
  return result;
};

const renderContextValues = (raw: Record<string, string>): Record<string, string> => {
  let current = { ...raw };
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    const next: Record<string, string> = {};
    for (const [key, value] of Object.entries(current)) {
      const rendered = value.replace(/{{s*([A-Za-z0-9_.-]+)s*}}/g, (match, name: string) => {
        const hit = current[name];
        return hit === undefined ? match : hit;
      });
      if (rendered !== value) changed = true;
      next[key] = rendered;
    }
    current = next;
    if (!changed) break;
  }
  return current;
};

const initialContext = (config: AutonomousLearningLoopConfig, round: number): Record<string, string> => {
  const offset = Number.parseInt(config.context.roundNumberOffset ?? '0', 10);
  const prefix = config.context.roundTagPrefix ?? 'R';
  const label = `${prefix}${Number.isFinite(offset) ? offset + round : round}`;
  return renderContextValues({
    ...config.context,
    loopId: config.loopId,
    round: String(round),
    roundId: label,
    roundTag: label,
  });
};

const parseState = (payload: string): LearningLoopState => {
  const raw = JSON.parse(payload) as LearningLoopState;
  if (!raw || raw.schema !== LEARNING_LOOP_SCHEMA || typeof raw.loopId !== 'string') {
    throw new PlatformError('LEARNING_LOOP_STATE_INVALID', 'payload');
  }
  return raw;
};

/** 读最新闭环保留状态；没有返回 undefined。 */
export function learningLoopStateOf(db: PgConnection, loopId: string): LearningLoopState | undefined {
  const latest = latestTaskState(db, LEARNING_LOOP_OWNER, loopId);
  return latest === undefined ? undefined : parseState(latest.payload);
}

/** 列出全部闭环最新状态（按 loopId 升序）。 */
export function listLearningLoopStates(db: PgConnection): LearningLoopState[] {
  const rows = db.prepare('SELECT task_id, payload FROM task_state_latest WHERE owner=? ORDER BY task_id').all(LEARNING_LOOP_OWNER) as Array<Record<string, unknown>>;
  return rows.map((row) => parseState(String(row.payload)));
}

/** 持久化一次状态迁移：revision 递增 + 幂等 messageId 事件写入 events 并推进 latest 投影。 */
export function saveLearningLoopState(
  db: PgConnection,
  state: Omit<LearningLoopState, 'revision' | 'updatedAt' | 'schema'>,
  operation: string,
  at: string,
): LearningLoopState {
  const previous = learningLoopStateOf(db, state.loopId);
  const revision = (previous?.revision ?? 0) + 1;
  const next: LearningLoopState = {
    ...state,
    schema: LEARNING_LOOP_SCHEMA,
    updatedAt: at,
    revision,
  };
  db.prepare(
    `INSERT INTO task_state_events(message_id,task_id,owner,revision,operation,payload,created_at)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(message_id) DO NOTHING`,
  ).run(`${state.loopId}:r${revision}:${operation}`, state.loopId, LEARNING_LOOP_OWNER, revision, operation, JSON.stringify(next), at);
  db.prepare(
    `INSERT INTO task_state_latest(owner,task_id,revision,payload,updated_at) VALUES(?,?,?,?,?)
     ON CONFLICT(owner,task_id) DO UPDATE SET revision=excluded.revision, payload=excluded.payload, updated_at=excluded.updated_at
     WHERE excluded.revision > task_state_latest.revision`,
  ).run(LEARNING_LOOP_OWNER, state.loopId, revision, JSON.stringify(next), at);
  return next;
}

const validateLoopConfig = (config: AutonomousLearningLoopConfig): void => {
  const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
  if (!text(config.loopId)) throw new PlatformError('LEARNING_LOOP_CONFIG_INVALID', 'loopId');
  for (const key of ['projectId', 'appId', 'appVersion', 'generationScenarioId', 'learningScenarioId', 'generationGoalTemplate', 'learningGoalTemplate'] as const) {
    if (!text(config[key])) throw new PlatformError('LEARNING_LOOP_CONFIG_INVALID', `${config.loopId}.${key}`);
  }
  if (typeof config.targetOverallRatio !== 'number' || !Number.isFinite(config.targetOverallRatio) || config.targetOverallRatio <= 0 || config.targetOverallRatio > 1) {
    throw new PlatformError('LEARNING_LOOP_CONFIG_INVALID', `${config.loopId}.targetOverallRatio`);
  }
  if (config.targetPerSheetRatio !== undefined && (typeof config.targetPerSheetRatio !== 'number' || !Number.isFinite(config.targetPerSheetRatio) || config.targetPerSheetRatio <= 0 || config.targetPerSheetRatio > 1)) {
    throw new PlatformError('LEARNING_LOOP_CONFIG_INVALID', `${config.loopId}.targetPerSheetRatio`);
  }
  if (!Number.isSafeInteger(config.maxRounds) || config.maxRounds < 1 || config.maxRounds > 100) {
    throw new PlatformError('LEARNING_LOOP_CONFIG_INVALID', `${config.loopId}.maxRounds`);
  }
  if (config.maxWallMs !== undefined && (!Number.isSafeInteger(config.maxWallMs) || config.maxWallMs < 1)) {
    throw new PlatformError('LEARNING_LOOP_CONFIG_INVALID', `${config.loopId}.maxWallMs`);
  }
  if (!config.context || typeof config.context !== 'object' || Array.isArray(config.context)) {
    throw new PlatformError('LEARNING_LOOP_CONFIG_INVALID', `${config.loopId}.context`);
  }
  for (const [key, value] of Object.entries(config.context)) {
    if (typeof value !== 'string') throw new PlatformError('LEARNING_LOOP_CONFIG_INVALID', `${config.loopId}.context.${key}`);
  }
};

const initialState = (loopId: string, at: string): Omit<LearningLoopState, 'revision' | 'updatedAt' | 'schema'> => ({
  loopId,
  phase: 'PLANNED',
  currentRound: 1,
  rounds: [],
  createdAt: at,
});

/** 创建闭环运行器：每次 tick 对每个启用闭环推进一个状态迁移（异步端口在外层 await）。 */
export function createAutonomousLearningLoopRunner(options: AutonomousLearningLoopRunnerOptions): AutonomousLearningLoopRunner {
  const loops = options.loops.filter((config) => config.enabled !== false);
  for (const config of loops) validateLoopConfig(config);
  const now = options.now ?? (() => new Date().toISOString());

  const persist = (state: Omit<LearningLoopState, 'revision' | 'updatedAt' | 'schema'>, operation: string, auditDetails: Record<string, unknown> = {}): LearningLoopState => {
    const at = now();
    const saved = saveLearningLoopState(options.db, state, operation, at);
    options.audit(options.principal.actorId, 'LEARNING_LOOP_STATE', saved.loopId, {
      phase: saved.phase,
      currentRound: saved.currentRound,
      revision: saved.revision,
      operation,
      ...auditDetails,
    });
    return saved;
  };

  const withRound = (state: LearningLoopState, round: number, patch: (current: LearningLoopRound | undefined) => LearningLoopRound): LearningLoopRound[] => {
    const rounds = [...state.rounds];
    const index = rounds.findIndex((entry) => entry.round === round);
    const next = patch(index >= 0 ? rounds[index] : undefined);
    if (index >= 0) rounds[index] = next;
    else rounds.push(next);
    return rounds;
  };

  const advance = async (config: AutonomousLearningLoopConfig, current: LearningLoopState): Promise<LearningLoopState> => {
    const at = now();
    if (TERMINAL_LOOP_PHASES.includes(current.phase)) return current;
    if (config.maxWallMs !== undefined) {
      const elapsed = Date.parse(at) - Date.parse(current.createdAt);
      if (Number.isFinite(elapsed) && elapsed > config.maxWallMs) {
        return persist({ ...stripState(current), phase: 'STOPPED', stopReason: 'MAX_WALL_TIME_EXCEEDED', failedPhase: current.phase }, 'STOP', {
          stopReason: 'MAX_WALL_TIME_EXCEEDED', elapsedMs: elapsed,
        });
      }
    }
    const round = current.currentRound;
    const context = initialContext(config, round);

    if (current.phase === 'PLANNED') {
      if (round > config.maxRounds) {
        return persist({ ...stripState(current), phase: 'STOPPED', stopReason: 'MAX_ROUNDS_REACHED', failedPhase: current.phase }, 'STOP', { stopReason: 'MAX_ROUNDS_REACHED' });
      }
      const goal = renderTemplate(config.generationGoalTemplate, context, 'generationGoalTemplate');
      const work = await options.work.createWork(
        {
          projectId: config.projectId,
          ...(config.workspaceId === undefined ? {} : { workspaceId: config.workspaceId }),
          appId: config.appId,
          appVersion: config.appVersion,
          title: `${config.context.projectName ?? config.projectId} 学习闭环 ${config.loopId} 第${round}轮生成`,
          goal,
          batch: context.roundTag,
        },
        `learning-loop:${config.loopId}:${round}:generation`,
        config,
      );
      const formation = await options.work.startFormation(work.workId, config.generationScenarioId, config);
      const rounds = withRound(current, round, (entry) => ({
        ...(entry ?? { round, startedAt: at }),
        generationWorkId: work.workId,
        ...(formation.formationId === undefined ? {} : { generationFormationId: formation.formationId }),
      }));
      return persist({ ...stripState(current), phase: 'GENERATING', rounds }, 'GENERATION_STARTED', {
        round, workId: work.workId, formationId: formation.formationId,
      });
    }

    if (current.phase === 'GENERATING') {
      const entry = current.rounds.find((item) => item.round === round);
      if (entry?.generationWorkId === undefined) {
        return persist({ ...stripState(current), phase: 'FAILED', failureCode: 'GENERATION_WORK_MISSING', stopReason: 'GENERATION_WORK_MISSING', failedPhase: current.phase }, 'FAILED', { round });
      }
      const formation = await options.work.getFormation(entry.generationWorkId, config);
      if (formation === undefined) return current;
      // 失败步骤会阻塞依赖它的下游（下游永不就绪），队形可能永远不到“全步骤终态”；观察到失败步骤即按失败收口，
      // 不让闭环悬停在 GENERATING。
      const failed = failedSteps(formation);
      if (failed.length > 0) {
        const failureCode = `GENERATION_FAILED:${failed.map((step) => step.stepId).join(',')}`;
        const rounds = withRound(current, round, (item) => ({ ...(item ?? { round, startedAt: at }), generationDoneAt: at }));
        return persist({ ...stripState(current), phase: 'FAILED', failureCode, stopReason: failureCode, failedPhase: current.phase, rounds }, 'FAILED', { round, failureCode });
      }
      if (!isFinal(formation)) return current;
      const rounds = withRound(current, round, (item) => ({ ...(item ?? { round, startedAt: at }), generationDoneAt: at }));
      return persist({ ...stripState(current), phase: 'SCORING', rounds }, 'GENERATION_TERMINAL', {
        round, steps: formation.steps.map((step) => ({ stepId: step.stepId, state: step.state })),
      });
    }

    if (current.phase === 'SCORING') {
      const entry = current.rounds.find((item) => item.round === round);
      if (entry?.generationWorkId === undefined) {
        return persist({ ...stripState(current), phase: 'FAILED', failureCode: 'GENERATION_WORK_MISSING', stopReason: 'GENERATION_WORK_MISSING', failedPhase: current.phase }, 'FAILED', { round });
      }
      const formation = await options.work.getFormation(entry.generationWorkId, config);
      const scorer = options.scorerFor(config);
      if (scorer === undefined) {
        return persist({ ...stripState(current), phase: 'FAILED', failureCode: 'SCORER_UNAVAILABLE', stopReason: 'SCORER_UNAVAILABLE', failedPhase: current.phase }, 'FAILED', { round });
      }
      if (formation === undefined) return current;
      let score: LearningLoopMetrics;
      try {
        score = await scorer.score({ config, state: current, round: entry, formation, context });
      } catch (error) {
        const failureCode = error instanceof PlatformError ? error.code : 'SCORING_FAILED';
        const rounds = withRound(current, round, (item) => ({ ...(item ?? { round, startedAt: at }), score: { overallRatio: null, failureCode } }));
        return persist({ ...stripState(current), phase: 'FAILED', failureCode, stopReason: failureCode, failedPhase: current.phase, rounds }, 'FAILED', { round, failureCode });
      }
      if (score.failureCode !== undefined || score.overallRatio === null) {
        const failureCode = score.failureCode ?? 'SCORING_NO_METRIC';
        const rounds = withRound(current, round, (item) => ({ ...(item ?? { round, startedAt: at }), score }));
        return persist({ ...stripState(current), phase: 'FAILED', failureCode, stopReason: failureCode, failedPhase: current.phase, rounds }, 'FAILED', { round, failureCode });
      }
      const rounds = withRound(current, round, (item) => ({ ...(item ?? { round, startedAt: at }), score }));
      return persist({ ...stripState(current), phase: 'LEARNING', rounds }, 'SCORED', {
        round, overallRatio: score.overallRatio, targetOverallRatio: config.targetOverallRatio,
      });
    }

    if (current.phase === 'LEARNING') {
      const entry = current.rounds.find((item) => item.round === round);
      if (entry?.learningWorkId === undefined) {
        const goal = renderTemplate(config.learningGoalTemplate, context, 'learningGoalTemplate');
        const work = await options.work.createWork(
          {
            projectId: config.projectId,
            ...(config.workspaceId === undefined ? {} : { workspaceId: config.workspaceId }),
            appId: config.appId,
            appVersion: config.appVersion,
            title: `${config.context.projectName ?? config.projectId} 学习闭环 ${config.loopId} 第${round}轮学习`,
            goal,
            batch: context.roundTag,
          },
          `learning-loop:${config.loopId}:${round}:learning`,
          config,
        );
        const formation = await options.work.startFormation(work.workId, config.learningScenarioId, config);
        const rounds = withRound(current, round, (item) => ({
          ...(item ?? { round, startedAt: at }),
          learningWorkId: work.workId,
          ...(formation.formationId === undefined ? {} : { learningFormationId: formation.formationId }),
        }));
        return persist({ ...stripState(current), rounds }, 'LEARNING_STARTED', {
          round, workId: work.workId, formationId: formation.formationId,
        });
      }
      const formation = await options.work.getFormation(entry.learningWorkId, config);
      if (formation === undefined) return current;
      const failed = failedSteps(formation);
      if (failed.length > 0) {
        const failureCode = `LEARNING_FAILED:${failed.map((step) => step.stepId).join(',')}`;
        const rounds = withRound(current, round, (item) => ({ ...(item ?? { round, startedAt: at }), learningDoneAt: at }));
        return persist({ ...stripState(current), phase: 'FAILED', failureCode, stopReason: failureCode, failedPhase: current.phase, rounds }, 'FAILED', { round, failureCode });
      }
      if (!isFinal(formation)) return current;
      const rounds = withRound(current, round, (item) => ({ ...(item ?? { round, startedAt: at }), learningDoneAt: at }));
      return persist({ ...stripState(current), phase: 'ACTIVATING', rounds }, 'LEARNING_TERMINAL', {
        round, steps: formation.steps.map((step) => ({ stepId: step.stepId, state: step.state })),
      });
    }

    if (current.phase === 'ACTIVATING') {
      const entry = current.rounds.find((item) => item.round === round);
      if (entry?.learningWorkId === undefined) {
        return persist({ ...stripState(current), phase: 'FAILED', failureCode: 'LEARNING_WORK_MISSING', stopReason: 'LEARNING_WORK_MISSING', failedPhase: current.phase }, 'FAILED', { round });
      }
      const formation = await options.work.getFormation(entry.learningWorkId, config);
      const activator = options.activatorFor(config);
      if (formation === undefined) return current;
      if (activator === undefined) {
        return persist({ ...stripState(current), phase: 'FAILED', failureCode: 'ACTIVATOR_UNAVAILABLE', stopReason: 'ACTIVATOR_UNAVAILABLE', failedPhase: current.phase }, 'FAILED', { round });
      }
      // 独立复核判断只取已完成的 clinical.qc 独立步骤：该 Run 不得同时是非 QC 步骤的 Run（防自审）。
      let reviewJudgment: unknown = undefined;
      const qcSteps = formation.steps.filter((step) => step.roleId === 'clinical.qc' && step.state === 'DONE'
        && typeof step.runId === 'string' && step.runId.length > 0);
      const reviewStep = qcSteps.find((step) => !formation.steps.some((other) => other.roleId !== 'clinical.qc' && other.runId === step.runId));
      if (reviewStep !== undefined && options.reviewJudgmentOf !== undefined) {
        reviewJudgment = options.reviewJudgmentOf(reviewStep.runId as string);
      }
      let activation: LearningLoopActivation;
      try {
        activation = await activator.activate({ config, state: current, round: entry, formation, context, reviewJudgment });
      } catch (error) {
        const failureCode = error instanceof PlatformError ? error.code : 'ACTIVATION_FAILED';
        const rounds = withRound(current, round, (item) => ({ ...(item ?? { round, startedAt: at }), activation: { candidates: 0, activated: 0, withheld: 0, failureCode } }));
        return persist({ ...stripState(current), phase: 'FAILED', failureCode, stopReason: failureCode, failedPhase: current.phase, rounds }, 'FAILED', { round, failureCode });
      }
      if (activation.notReady === true) return current;
      const rounds = withRound(current, round, (item) => ({ ...(item ?? { round, startedAt: at }), activation }));
      if (activation.failureCode !== undefined) {
        return persist({ ...stripState(current), phase: 'FAILED', failureCode: activation.failureCode, stopReason: activation.failureCode, failedPhase: current.phase, rounds }, 'FAILED', {
          round, failureCode: activation.failureCode, activation,
        });
      }
      const overallRatio = entry.score?.overallRatio ?? null;
      const scoreMetrics = entry.score?.metrics as { sheets?: unknown; perSheetTargetRatio?: unknown } | undefined;
      const rawSheets = Array.isArray(scoreMetrics?.sheets) ? scoreMetrics.sheets as Array<{ sheet?: unknown; matchRate?: unknown }> : undefined;
      const perSheetTarget = config.targetPerSheetRatio
        ?? (typeof scoreMetrics?.perSheetTargetRatio === 'number' ? scoreMetrics.perSheetTargetRatio : 0.8);
      const perSheetRequired = config.targetPerSheetRatio !== undefined || rawSheets !== undefined;
      const sheetsBelowTarget = rawSheets === undefined ? [] : rawSheets
        .filter((s) => typeof s?.matchRate !== 'number' || s.matchRate < perSheetTarget)
        .map((s) => ({ sheet: String(s?.sheet ?? ''), matchRate: typeof s?.matchRate === 'number' ? s.matchRate : null }));
      const perSheetPass = !perSheetRequired || (rawSheets !== undefined && rawSheets.length > 0 && sheetsBelowTarget.length === 0);
      if (overallRatio !== null && overallRatio >= config.targetOverallRatio && perSheetPass) {
        return persist({ ...stripState(current), phase: 'COMPLETED', stopReason: 'TARGET_REACHED', rounds }, 'COMPLETED', {
          round, overallRatio, targetOverallRatio: config.targetOverallRatio,
          targetPerSheetRatio: perSheetRequired ? perSheetTarget : undefined, perSheetPass, sheetsBelowTarget, activation,
        });
      }
      if (round >= config.maxRounds) {
        return persist({ ...stripState(current), phase: 'STOPPED', stopReason: 'MAX_ROUNDS_REACHED', failedPhase: current.phase, rounds }, 'STOP', {
          round, overallRatio, targetOverallRatio: config.targetOverallRatio,
          targetPerSheetRatio: perSheetRequired ? perSheetTarget : undefined, perSheetPass, sheetsBelowTarget, activation,
        });
      }
      return persist({ ...stripState(current), phase: 'PLANNED', currentRound: round + 1, rounds }, 'NEXT_ROUND', {
        round, nextRound: round + 1, overallRatio, targetOverallRatio: config.targetOverallRatio,
        targetPerSheetRatio: perSheetRequired ? perSheetTarget : undefined, perSheetPass, sheetsBelowTarget, activation,
      });
    }

    return current;
  };

  const stripState = (state: LearningLoopState): Omit<LearningLoopState, 'revision' | 'updatedAt' | 'schema'> => ({
    loopId: state.loopId,
    phase: state.phase,
    currentRound: state.currentRound,
    rounds: state.rounds,
    ...(state.stopReason === undefined ? {} : { stopReason: state.stopReason }),
    ...(state.failureCode === undefined ? {} : { failureCode: state.failureCode }),
    ...(state.failedPhase === undefined ? {} : { failedPhase: state.failedPhase }),
    createdAt: state.createdAt,
  });

  // 失败退避：限流/临时故障不得按拍重试（避免每秒撞模型网关并刷审计）；按失败类别指数退避，成功推进即复位。
  const retryState = new Map<string, { failures: number; nextAtMs: number }>();
  const resetBackoff = (loopId: string): void => { retryState.delete(loopId); };

  return {
    async tick() {
      let advanced = 0;
      let errors = 0;
      for (const config of loops) {
        const backoff = retryState.get(config.loopId);
        const nowMs = Date.now();
        if (backoff !== undefined && nowMs < backoff.nextAtMs) continue;
        try {
          const existing = learningLoopStateOf(options.db, config.loopId);
          const current = existing ?? saveLearningLoopState(options.db, initialState(config.loopId, now()), 'CREATED', now());
          if (existing === undefined) {
            options.audit(options.principal.actorId, 'LEARNING_LOOP_STATE', config.loopId, { phase: current.phase, currentRound: current.currentRound, revision: current.revision, operation: 'CREATED' });
          }
          if (TERMINAL_LOOP_PHASES.includes(current.phase)) { resetBackoff(config.loopId); continue; }
          const next = await advance(config, current);
          resetBackoff(config.loopId);
          if (next.revision !== current.revision) advanced += 1;
        } catch (error) {
          errors += 1;
          const message = error instanceof Error ? error.message.slice(0, 300) : 'UNKNOWN';
          const rateLimited = /http-429|rate.?limit|too many requests/i.test(message);
          const failures = (backoff?.failures ?? 0) + 1;
          const delayMs = Math.min((rateLimited ? 90_000 : 30_000) * 2 ** (failures - 1), rateLimited ? 600_000 : 300_000);
          retryState.set(config.loopId, { failures, nextAtMs: nowMs + delayMs });
          options.audit(options.principal.actorId, 'LEARNING_LOOP_TICK_FAILED', config.loopId, {
            error: message,
            retryInMs: delayMs,
            ...(error instanceof PlatformError ? { code: error.code } : {}),
          });
        }
      }
      return { loops: loops.length, advanced, errors };
    },
    stateOf(loopId) {
      return learningLoopStateOf(options.db, loopId);
    },
    stop(loopId, reason) {
      const current = learningLoopStateOf(options.db, loopId);
      if (current === undefined || TERMINAL_LOOP_PHASES.includes(current.phase)) return current;
      return persist({ ...stripState(current), phase: 'STOPPED', stopReason: reason || 'MANUAL_STOP', failedPhase: current.phase }, 'STOP', { stopReason: reason || 'MANUAL_STOP' });
    },
  };
}

/** 生成幂等标识（仅用于日志/测试夹具，不参与状态一致性）。 */
export const learningLoopEventId = (): string => randomUUID();

/** 从轮次记录推断可恢复阶段（旧状态缺 failedPhase 时用；只读记录里的真实进度事实）。 */
function inferResumePhase(state: LearningLoopState): LearningLoopPhase {
  if (state.failedPhase !== undefined && !TERMINAL_LOOP_PHASES.includes(state.failedPhase)) return state.failedPhase;
  const round = state.rounds.find((entry) => entry.round === state.currentRound)
    ?? state.rounds[state.rounds.length - 1];
  if (round === undefined) return 'PLANNED';
  if (round.learningDoneAt !== undefined) return 'ACTIVATING';
  if (round.learningWorkId !== undefined) return 'LEARNING';
  if (round.generationDoneAt !== undefined) return 'SCORING';
  if (round.generationWorkId !== undefined) return 'GENERATING';
  return 'PLANNED';
}

/** 恢复一个 FAILED/STOPPED 闭环：清失败码与停止原因，回到中断前阶段由调度拍继续推进；
 *  保留既有 round 记录与幂等键（已建工作/队形不重建）。COMPLETED 终态不可恢复（返回原状态）。 */
export function resumeLearningLoopState(
  db: PgConnection,
  loopId: string,
  _reason: string,
  at: string,
): LearningLoopState | undefined {
  const current = learningLoopStateOf(db, loopId);
  if (current === undefined) return undefined;
  if (current.phase !== 'FAILED' && current.phase !== 'STOPPED') return current;
  const phase = inferResumePhase(current);
  const {
    stopReason: _stop, failureCode: _failure, failedPhase: _failedPhase,
    createdAt: createdAt, loopId: id, currentRound, rounds, schema: _schema, revision: _revision, updatedAt: _updatedAt,
  } = current as LearningLoopState & { rounds: readonly LearningLoopRound[] };
  return saveLearningLoopState(db, {
    loopId: id, phase, currentRound, rounds, createdAt,
  }, 'RESUME', at);
}

/** 校验单个闭环配置（供部署配置校验复用）。 */
export { validateLoopConfig as validateAutonomousLearningLoopConfig };
