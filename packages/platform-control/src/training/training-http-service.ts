/** 训练控制面服务（U-01～U-04）：把训练台账的状态机与双臂合同包成带鉴权、带修订号保护的用例层。
 *
 *  只依赖注入的最小口：台账转调 training.ts，不自行落盘；动作名收在本模块（'training.read' /
 *  'training.manage'），不动 policy.ts。母本摘要只以存在性外发——视图去掉 masterDigest，改给
 *  masterDigestPresent。写操作都带 expectedRevision（记录 canonicalJson 的 sha256 前 16 位）：
 *  先读当前记录算修订号，不相等即抛 TRAINING_REVISION_STALE 且零写入，相等才转调台账。
 *  http.ts 与 service.ts 的接线由后续任务完成。 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';
import { AuthorizationError } from '../policy.js';
import {
  ALS_EXEMPTION_STATUSES,
  CLASSIFICATION_CATEGORIES,
  CLASSIFICATION_DISPOSITIONS,
  SCORE_COLUMNS,
  TrainingError,
  roundGateReasons,
  scoreReportOf,
} from '../training.js';
import type { Principal, ResourceScope } from '../policy.js';
import type {
  AlsExemptionStatus,
  ArmMode,
  ArmState,
  BaselineItem,
  ClassificationItem,
  ClassificationItemInput,
  RoundKind,
  RunArm,
  ScoreColumn,
  ScoreReport,
  TrainingInput,
  TrainingProject,
  TrainingProjectState,
  TrainingRound,
  TrainingRoundState,
} from '../training.js';

/** 训练面的两个动作：读（项目/轮次/差值）与治理（登记、冻结、推进、双臂、评分）。 */
export type TrainingServiceAction = 'training.read' | 'training.manage';

/** 台账端口：只声明本服务用到的方法，TrainingLedger 结构兼容即可。 */
export interface TrainingLedgerPort {
  projectRegister(input: {
    codeName: string; controlledDir: string; inputs: TrainingInput[];
    masterDigest?: string; alsExemption?: { status: AlsExemptionStatus; reason?: string }; now?: string;
  }): TrainingProject;
  /** U-01 项目级 ALS 豁免裁定（PENDING 起 R1 禁跑）。 */
  projectAlsExemptionSet(projectId: string, input: { status: AlsExemptionStatus; reason?: string; decidedBy?: string }, options?: { now?: string }): TrainingProject;
  baselineFreeze(projectId: string, baseline: Record<string, BaselineItem>, options?: { now?: string }): TrainingProject;
  baselineRecompute(projectId: string, baseline: Record<string, BaselineItem>, options?: { now?: string }): TrainingProject;
  projectTransition(projectId: string, to: TrainingProjectState): TrainingProject;
  projectGet(projectId: string): TrainingProject;
  projectList(): TrainingProject[];
  roundCreate(projectId: string, kind: RoundKind): TrainingRound;
  roundMissingGates(roundId: string): string[];
  roundTransition(roundId: string, to: TrainingRoundState): TrainingRound;
  acceptanceSet(roundId: string, key: string, verdict: string): TrainingRound;
  processAuditMark(roundId: string, done: boolean): TrainingRound;
  classificationCoverageSet(roundId: string, coverage: number): TrainingRound;
  /** U-04 差异复盘录入：按 itemId 覆盖写，返回更新后的轮次。 */
  classificationItemRecord(roundId: string, input: ClassificationItemInput): TrainingRound;
  roundStopEvent(roundId: string, event: string): TrainingRound;
  roundGet(roundId: string): TrainingRound;
  roundList(projectId?: string): TrainingRound[];
  armGet(armId: string): RunArm | undefined;
  armPlan(roundId: string, knowledgeMode: ArmMode, spec: ArmPlanSpec): RunArm;
  armBind(armId: string, binding: ArmBinding): RunArm;
  armTransition(armId: string, to: ArmState): RunArm;
  armScore(armId: string, score: Record<string, number | null>, options?: { column?: ScoreColumn }): RunArm;
  armDelta(roundId: string, metric: string): ArmDelta | undefined;
}

/** 双臂计划时的冻结项：模型路由、评分器版本，双臂必须相同。 */
export interface ArmPlanSpec {
  budget?: string;
  modelSelectionId?: string;
  modelRuntimeBundleDigest?: string;
  scorerVersion?: string;
}

/** 双臂绑定入参：五项冻结指纹必填，仅知识模式不同（OFF 臂不承载快照）。 */
export interface ArmBinding {
  runId: string;
  snapshotDigest?: string;
  inputManifestDigest: string;
  taskBookHash: string;
  modelSelectionId: string;
  modelRuntimeBundleDigest: string;
  scorerVersion: string;
  /** U-06：评分列（baseline/regression/blind）；缺省按回归列计。 */
  column?: ScoreColumn;
}

/** R5 双臂差值：两臂同一指标分开出数，delta = on - off。 */
export interface ArmDelta {
  off: number | null;
  on: number | null;
  delta: number | null;
}

/** 登记入参：母本摘要只在登记时给出，此后仅以存在性外发；ALS 豁免口径缺省 PENDING。 */
export interface RegisterProjectInput {
  codeName: string;
  controlledDir: string;
  inputs: TrainingInput[];
  masterDigest?: string;
  alsExemption?: { status: AlsExemptionStatus; reason?: string };
}

/** 项目对外视图：母本摘要本身不外发，只报是否存在；revision 用于写操作的乐观并发。 */
export type ProjectView = Omit<TrainingProject, 'masterDigest'> & {
  masterDigestPresent: boolean;
  revision: string;
};

/** 臂对外视图：臂记录本身没有修订号字段，对外补一个（口径同 trainingRevisionOf）。 */
export type ArmView = RunArm & { revision: string };

/** 轮次对外视图：带修订号与当前缺失的前置闸（空数组即可推进）；每个臂也带自己的修订号。
 *  gateReasons 是缺失闸的人读原因（U-01：ALS 未定夺时 H-12 带原因），前端在编号旁显示。 */
export type RoundView = Omit<TrainingRound, 'arms'> & {
  arms: ArmView[];
  revision: string;
  missingGates: string[];
  gateReasons?: Record<string, string>;
};

/** 服务依赖：台账端口、鉴权口与可选时钟（登记/冻结的时间戳走它）。 */
export interface TrainingServiceDeps {
  ledger: TrainingLedgerPort;
  authorize(principal: Principal, action: TrainingServiceAction, resource?: ResourceScope): void;
  now?(): string;
}

const PROJECT_STATES: readonly TrainingProjectState[] = ['DRAFT', 'REGISTERED', 'BASELINE_FROZEN', 'ACTIVE', 'SUSPENDED', 'CLOSED', 'ABORTED'];
const ROUND_STATES: readonly TrainingRoundState[] = ['PENDING', 'READY', 'RUNNING', 'REVIEW', 'ACCEPTED', 'INVALID', 'NOT_RUN', 'ABORTED'];
const ARM_STATES: readonly ArmState[] = ['PLANNED', 'BOUND', 'DISPATCHED', 'TERMINATED', 'SCORED', 'NOT_RUN'];
const ROUND_KINDS: readonly RoundKind[] = ['R0', 'R1', 'R2', 'R3', 'R4', 'R5'];
const BASELINE_KEYS = ['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'];

/** 形状不符统一的失败码：入参来自 JSON，类型不能只靠编译期。 */
const invalid = (detail: string): PlatformError => new PlatformError('TRAINING_INPUT_INVALID', detail);

/** 普通对象判定，规范化 JSON 递归用。 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 规范化 JSON：对象键排序、丢弃 undefined，作为记录修订号的确定性文本（同 audit-recorder 口径）。 */
const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (!isRecord(value)) throw invalid('记录含不可序列化的值');
  const entries = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${entries.join(',')}}`;
};

/** 记录修订号：canonicalJson 的 sha256 前 16 位。台账无 revision 字段，靠内容摘要做乐观并发。
 *  臂也没有单独的读口，视图里的臂修订号同样由这里按臂记录内容算出。 */
export const trainingRevisionOf = (record: unknown): string =>
  createHash('sha256').update(canonicalJson(record), 'utf8').digest('hex').slice(0, 16);

const revisionOf = trainingRevisionOf;

/** 必填非空文本；缺失或空白即 INVALID。 */
const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(`${field} 必须是非空字符串`);
  return value;
};

/** 枚举成员校验：取值必须落在给定清单内，否则 INVALID。 */
const requireOneOf = <T extends string>(value: unknown, allowed: readonly T[], field: string): T => {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw invalid(`${field} 必须是 ${allowed.join('/')} 之一`);
  }
  return value as T;
};

/** 项目视图转换：剥掉母本摘要，只留存在性，并附上当前记录修订号。 */
const projectViewOf = (project: TrainingProject): ProjectView => {
  const { masterDigest, ...visible } = project;
  return {
    ...visible,
    masterDigestPresent: typeof masterDigest === 'string' && masterDigest !== '',
    revision: revisionOf(project),
  };
};

/** 臂视图转换：附上按臂记录内容算出的修订号，写臂时用它做乐观并发。 */
const armViewOf = (arm: RunArm): ArmView => ({ ...arm, revision: revisionOf(arm) });

/** 轮次视图转换：附上修订号与缺失闸清单（缺失闸由台账按项目内其他轮次现算），
 *  gateReasons 由项目 ALS 豁免口径现算（PENDING 时 R1 的 H-12 带原因）。 */
const roundViewOf = (round: TrainingRound, missingGates: string[], gateReasons: Record<string, string>): RoundView => ({
  ...round,
  arms: round.arms.map(armViewOf),
  revision: revisionOf(round),
  missingGates: [...missingGates],
  gateReasons: { ...gateReasons },
});

/** 台账缺失记录的错误码归一到本服务的 TRAINING_NOT_FOUND，其余 TrainingError 原样透传。 */
const viaLedger = <T>(call: () => T): T => {
  try {
    return call();
  } catch (error) {
    if (error instanceof TrainingError && /_NOT_FOUND$/.test(error.code)) {
      throw new PlatformError('TRAINING_NOT_FOUND', `训练记录不存在：${error.code}`);
    }
    throw error;
  }
};

/** 基线形状校验：必须是九项键齐备的对象，每项带 hash/value 文本（台账另有齐备性复核）。 */
const requireBaseline = (baseline: unknown, field: string): Record<string, BaselineItem> => {
  if (!isRecord(baseline)) throw invalid(`${field} 必须是对象`);
  for (const key of BASELINE_KEYS) {
    const item = baseline[key];
    if (!isRecord(item) || typeof item.hash !== 'string' || typeof item.value !== 'string') {
      throw invalid(`${field}.${key} 必须带 hash 与 value 文本`);
    }
  }
  return baseline as Record<string, BaselineItem>;
};

/** score 形状校验：值是有限数字或 null（指标未跑时留 null，不伪装 0）。 */
const requireScore = (score: unknown, field: string): Record<string, number | null> => {
  if (!isRecord(score)) throw invalid(`${field} 必须是对象`);
  for (const [key, value] of Object.entries(score)) {
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw invalid(`${field}.${key} 必须是有限数字或 null`);
    }
  }
  return score as Record<string, number | null>;
};

/** 差异复盘入参归一：分类/处置必须落在白名单，itemId 非空；依据可选（给了就必须非空）。 */
const classificationItemOf = (input: unknown, recordedBy: string): ClassificationItemInput => {
  if (!isRecord(input)) throw invalid('input 必须是对象');
  const itemId = requireText(input.itemId, 'itemId');
  const category = requireOneOf(input.category, CLASSIFICATION_CATEGORIES, 'category');
  const disposition = requireOneOf(input.disposition, CLASSIFICATION_DISPOSITIONS, 'disposition');
  const evidenceRef = input.evidenceRef === undefined ? undefined : requireText(input.evidenceRef, 'evidenceRef');
  return { itemId, category, disposition, ...(evidenceRef === undefined ? {} : { evidenceRef }), recordedBy };
};

/** 登记入参归一：文本、输入清单与摘要先在服务面校验，形状不对不惊动台账。 */
const registerInputOf = (input: unknown): {
  codeName: string; controlledDir: string; inputs: TrainingInput[]; masterDigest?: string;
  alsExemption?: { status: AlsExemptionStatus; reason?: string };
} => {
  if (!isRecord(input)) throw invalid('input 必须是对象');
  const codeName = requireText(input.codeName, 'codeName');
  const controlledDir = requireText(input.controlledDir, 'controlledDir');
  if (!Array.isArray(input.inputs) || input.inputs.length === 0) throw invalid('inputs 必须是非空数组');
  const inputs = input.inputs.map((item, index): TrainingInput => {
    if (!isRecord(item)) throw invalid(`inputs[${index}] 必须是对象`);
    const sha256 = requireText(item.sha256, `inputs[${index}].sha256`);
    if (!/^[a-f0-9]{64}$/i.test(sha256)) throw invalid(`inputs[${index}].sha256 必须是 64 位十六进制`);
    return {
      logicalName: requireText(item.logicalName, `inputs[${index}].logicalName`),
      sha256,
      type: requireText(item.type, `inputs[${index}].type`),
      ...(typeof item.desensStatus === 'string' ? { desensStatus: item.desensStatus } : {}),
    };
  });
  const masterDigest = input.masterDigest === undefined ? undefined : requireText(input.masterDigest, 'masterDigest');
  const alsExemption = input.alsExemption === undefined ? undefined : alsExemptionOf(input.alsExemption);
  return {
    codeName,
    controlledDir,
    inputs,
    ...(masterDigest === undefined ? {} : { masterDigest }),
    ...(alsExemption === undefined ? {} : { alsExemption }),
  };
};

/** ALS 豁免裁定入参归一：状态必须在三档白名单内，理由可选（给了就必须非空）。 */
const alsExemptionOf = (input: unknown): { status: AlsExemptionStatus; reason?: string } => {
  if (!isRecord(input)) throw invalid('alsExemption 必须是对象');
  const status = requireOneOf(input.status, ALS_EXEMPTION_STATUSES, 'status');
  const reason = input.reason === undefined ? undefined : requireText(input.reason, 'reason');
  return { status, ...(reason === undefined ? {} : { reason }) };
};

/** 双臂计划规格归一：四个冻结项都是可选文本，缺省即不记录。 */
const armPlanSpecOf = (spec: unknown): ArmPlanSpec => {
  if (!isRecord(spec)) throw invalid('spec 必须是对象');
  const plan: ArmPlanSpec = {};
  if (spec.budget !== undefined) plan.budget = requireText(spec.budget, 'spec.budget');
  if (spec.modelSelectionId !== undefined) plan.modelSelectionId = requireText(spec.modelSelectionId, 'spec.modelSelectionId');
  if (spec.modelRuntimeBundleDigest !== undefined) plan.modelRuntimeBundleDigest = requireText(spec.modelRuntimeBundleDigest, 'spec.modelRuntimeBundleDigest');
  if (spec.scorerVersion !== undefined) plan.scorerVersion = requireText(spec.scorerVersion, 'spec.scorerVersion');
  return plan;
};

/** 绑定入参归一：五项冻结指纹必填，快照摘要给了就带上（OFF 臂给了由台账拒）。 */
const armBindingOf = (binding: unknown): ArmBinding => {
  if (!isRecord(binding)) throw invalid('binding 必须是对象');
  const bound: ArmBinding = {
    runId: requireText(binding.runId, 'binding.runId'),
    inputManifestDigest: requireText(binding.inputManifestDigest, 'binding.inputManifestDigest'),
    taskBookHash: requireText(binding.taskBookHash, 'binding.taskBookHash'),
    modelSelectionId: requireText(binding.modelSelectionId, 'binding.modelSelectionId'),
    modelRuntimeBundleDigest: requireText(binding.modelRuntimeBundleDigest, 'binding.modelRuntimeBundleDigest'),
    scorerVersion: requireText(binding.scorerVersion, 'binding.scorerVersion'),
  };
  if (binding.snapshotDigest !== undefined) bound.snapshotDigest = requireText(binding.snapshotDigest, 'binding.snapshotDigest');
  if (binding.column !== undefined) bound.column = requireOneOf(binding.column, SCORE_COLUMNS, 'binding.column');
  return bound;
};

/** 服务内部共用口径：台账转调、修订号比对与轮次视图，一次构造多处复用。 */
interface TrainingContext {
  deps: TrainingServiceDeps;
  nowOption(): { now?: string };
  mustProject(projectId: string): TrainingProject;
  mustRound(roundId: string): TrainingRound;
  mustArm(armId: string): RunArm;
  assertRevisionMatches(current: string, expected: unknown): void;
  /** C-05：按 roundId 反查所属项目后做带 {projectId} 的鉴权；轮次不存在即 TRAINING_NOT_FOUND。 */
  authorizeRound(roundId: unknown, action: TrainingServiceAction, principal: Principal): string;
  /** C-05：按 armId 反查所属轮次的项目后做带 {projectId} 的鉴权；臂缺失即 TRAINING_NOT_FOUND。 */
  authorizeArm(armId: unknown, action: TrainingServiceAction, principal: Principal): string;
  roundView(roundId: string): RoundView;
}

const contextOf = (deps: TrainingServiceDeps): TrainingContext => {
  const mustRound = (roundId: string): TrainingRound => viaLedger(() => deps.ledger.roundGet(roundId));
  return {
    deps,
    nowOption: () => (deps.now === undefined ? {} : { now: deps.now() }),
    mustProject: (projectId) => viaLedger(() => deps.ledger.projectGet(projectId)),
    mustRound,
    mustArm: (armId) => {
      const arm = deps.ledger.armGet(armId);
      if (arm === undefined) throw new PlatformError('TRAINING_NOT_FOUND', `训练臂 ${armId} 不存在`);
      return arm;
    },
    /** 修订号比对：不一致即 TRAINING_REVISION_STALE；此前不调用任何写方法，保证零写入。 */
    assertRevisionMatches(current, expected) {
      const want = requireText(expected, 'expectedRevision');
      if (current === want) return;
      throw new PlatformError('TRAINING_REVISION_STALE', `修订号已过期：期望 ${want}，当前 ${current}`);
    },
    authorizeRound(roundId, action, principal) {
      const id = requireText(roundId, 'roundId');
      const round = mustRound(id);
      deps.authorize(principal, action, { projectId: round.projectId });
      return id;
    },
    authorizeArm(armId, action, principal) {
      const id = requireText(armId, 'armId');
      const arm = deps.ledger.armGet(id);
      if (arm === undefined) throw new PlatformError('TRAINING_NOT_FOUND', `训练臂 ${id} 不存在`);
      const round = mustRound(arm.roundId);
      deps.authorize(principal, action, { projectId: round.projectId });
      return id;
    },
    roundView: (roundId) => {
      const round = mustRound(roundId);
      const project = viaLedger(() => deps.ledger.projectGet(round.projectId));
      return roundViewOf(round, viaLedger(() => deps.ledger.roundMissingGates(roundId)), roundGateReasons(project, round));
    },
  };
};

/** 项目域（U-01/U-02）：登记、九项基线首冻与重算、状态推进。 */
const projectMethodsOf = (ctx: TrainingContext) => {
  const { deps } = ctx;
  return {
    /** 项目清单（training.read）：逐条转视图，不外发母本摘要。
     *  C-05：按可见项目过滤——逐项目做带 {projectId} 的鉴权，被策略拒绝的不进清单
     *  （与 service.visibleProjectIds 的逐项目探测同口径；策略未限定项目时全部可见）。 */
    listProjects(principal: Principal): ProjectView[] {
      // 空清单也必须先做动作级授权：逐项目过滤会被空集合短路，绝不能因此对无权限主体回 200。
      deps.authorize(principal, 'training.read');
      return viaLedger(() => deps.ledger.projectList()).filter((project) => {
        try {
          deps.authorize(principal, 'training.read', { projectId: project.projectId });
          return true;
        } catch (error) {
          if (error instanceof AuthorizationError) return false;
          throw error;
        }
      }).map(projectViewOf);
    },

    /** 项目详情（training.read）：缺失即 TRAINING_NOT_FOUND。 */
    getProject(projectId: string, principal: Principal): ProjectView {
      deps.authorize(principal, 'training.read', { projectId });
      return projectViewOf(ctx.mustProject(requireText(projectId, 'projectId')));
    },

    /** 项目登记（training.manage）：形状先在服务面校验，业务规则交给台账。 */
    registerProject(input: RegisterProjectInput, principal: Principal): ProjectView {
      deps.authorize(principal, 'training.manage');
      const fields = registerInputOf(input);
      return projectViewOf(viaLedger(() => deps.ledger.projectRegister({ ...fields, ...ctx.nowOption() })));
    },

    /** 九项基线首冻（training.manage）：REGISTERED 专用，缺项由台账拒绝。 */
    freezeBaseline(projectId: string, baseline: Record<string, BaselineItem>, principal: Principal): ProjectView {
      deps.authorize(principal, 'training.manage', { projectId });
      const id = requireText(projectId, 'projectId');
      const items = requireBaseline(baseline, 'baseline');
      return projectViewOf(viaLedger(() => deps.ledger.baselineFreeze(id, items, ctx.nowOption())));
    },

    /** 基线重算（training.manage）：另起新列（baselineVersion+1），旧轮次不混算。 */
    recomputeBaseline(projectId: string, baseline: Record<string, BaselineItem>, principal: Principal): ProjectView {
      deps.authorize(principal, 'training.manage', { projectId });
      const id = requireText(projectId, 'projectId');
      const items = requireBaseline(baseline, 'baseline');
      return projectViewOf(viaLedger(() => deps.ledger.baselineRecompute(id, items, ctx.nowOption())));
    },

    /** 项目状态推进（training.manage）：先读后比再写，修订号不符零写入。 */
    transitionProject(projectId: string, to: TrainingProjectState, expectedRevision: string, principal: Principal): ProjectView {
      deps.authorize(principal, 'training.manage', { projectId });
      const id = requireText(projectId, 'projectId');
      const target = requireOneOf(to, PROJECT_STATES, 'to');
      ctx.assertRevisionMatches(revisionOf(ctx.mustProject(id)), expectedRevision);
      return projectViewOf(viaLedger(() => deps.ledger.projectTransition(id, target)));
    },

    /** ALS 豁免裁定（training.manage，U-01/H-12）：三档白名单，裁定人取当前操作者。 */
    setAlsExemption(projectId: string, input: unknown, principal: Principal): ProjectView {
      deps.authorize(principal, 'training.manage', { projectId });
      const id = requireText(projectId, 'projectId');
      const exemption = alsExemptionOf(input);
      return projectViewOf(viaLedger(() => deps.ledger.projectAlsExemptionSet(
        id,
        { ...exemption, decidedBy: principal.actorId },
        ctx.nowOption(),
      )));
    },
  };
};

/** 轮次读（U-03）：清单与详情，视图都带修订号与缺失闸。 */
const roundReadMethodsOf = (ctx: TrainingContext) => {
  const { deps } = ctx;
  return {
    /** 轮次清单（training.read）：projectId 省略即全部，逐条带缺失闸与闸原因。 */
    listRounds(projectId: string | undefined, principal: Principal): RoundView[] {
      deps.authorize(principal, 'training.read', projectId === undefined ? undefined : { projectId });
      return viaLedger(() => deps.ledger.roundList(projectId))
        .map((round) => roundViewOf(
          round,
          viaLedger(() => deps.ledger.roundMissingGates(round.roundId)),
          roundGateReasons(ctx.mustProject(round.projectId), round),
        ));
    },

    /** 轮次详情（training.read）：缺失即 TRAINING_NOT_FOUND；带项目范围鉴权（C-05）。 */
    getRound(roundId: string, principal: Principal): RoundView {
      const id = ctx.authorizeRound(roundId, 'training.read', principal);
      return ctx.roundView(id);
    },

    /** 差异复盘清单（training.read，U-04）：逐条副本，缺失轮次即 TRAINING_NOT_FOUND；带项目范围鉴权（C-05）。 */
    listClassificationItems(roundId: string, principal: Principal): ClassificationItem[] {
      const id = ctx.authorizeRound(roundId, 'training.read', principal);
      const round = viaLedger(() => deps.ledger.roundGet(id));
      return (round.classificationItems ?? []).map((item) => ({ ...item }));
    },

    /** 评分报告（training.read，U-06）：三列分层指标 + 三类误报 + 阶段门/泛化门，缺数如实列 missing；带项目范围鉴权（C-05）。 */
    getScoreReport(roundId: string, principal: Principal): ScoreReport {
      const id = ctx.authorizeRound(roundId, 'training.read', principal);
      const round = viaLedger(() => deps.ledger.roundGet(id));
      return scoreReportOf(round);
    },

  };
};

/** 轮次写（U-03）：建轮、状态推进、验收/审计/覆盖率/停止事件，全部先鉴权再比修订号。 */
const roundWriteMethodsOf = (ctx: TrainingContext) => {
  const { deps } = ctx;
  return {
    /** 建轮（training.manage）：项目须已冻结基线，R0..R5 各一轮由台账拦重。 */
    createRound(projectId: string, kind: RoundKind, principal: Principal): RoundView {
      deps.authorize(principal, 'training.manage', { projectId });
      const id = requireText(projectId, 'projectId');
      const round = viaLedger(() => deps.ledger.roundCreate(id, requireOneOf(kind, ROUND_KINDS, 'kind')));
      return ctx.roundView(round.roundId);
    },

    /** 轮次状态推进（training.manage）：修订号相符才动；带项目范围鉴权（C-05）。
     *  C-40：推进到 READY 必须前置闸全过（同 roundReadinessSet 口径），缺失即 TRAINING_GATE_UNMET，
     *  不再允许绕闸直接 READY。 */
    transitionRound(roundId: string, to: TrainingRoundState, expectedRevision: string, principal: Principal): RoundView {
      const id = ctx.authorizeRound(roundId, 'training.manage', principal);
      const target = requireOneOf(to, ROUND_STATES, 'to');
      ctx.assertRevisionMatches(revisionOf(ctx.mustRound(id)), expectedRevision);
      if (target === 'READY') {
        const missing = viaLedger(() => deps.ledger.roundMissingGates(id));
        if (missing.length > 0) throw new PlatformError('TRAINING_GATE_UNMET', missing.join(','));
      }
      viaLedger(() => deps.ledger.roundTransition(id, target));
      return ctx.roundView(id);
    },

    /** 轮次停止事件（training.manage）：事件文本原样追加到 stopEvents；带项目范围鉴权（C-05）。 */
    stopRound(roundId: string, event: string, expectedRevision: string, principal: Principal): RoundView {
      const id = ctx.authorizeRound(roundId, 'training.manage', principal);
      const text = requireText(event, 'event');
      ctx.assertRevisionMatches(revisionOf(ctx.mustRound(id)), expectedRevision);
      viaLedger(() => deps.ledger.roundStopEvent(id, text));
      return ctx.roundView(id);
    },

    /** 单项验收结论（training.manage）：键与结论都按非空文本存；带项目范围鉴权（C-05）。 */
    setAcceptance(roundId: string, key: string, verdict: string, expectedRevision: string, principal: Principal): RoundView {
      const id = ctx.authorizeRound(roundId, 'training.manage', principal);
      const acceptanceKey = requireText(key, 'key');
      const acceptanceVerdict = requireText(verdict, 'verdict');
      ctx.assertRevisionMatches(revisionOf(ctx.mustRound(id)), expectedRevision);
      viaLedger(() => deps.ledger.acceptanceSet(id, acceptanceKey, acceptanceVerdict));
      return ctx.roundView(id);
    },

    /** 过程审计标记（training.manage）：GATE_R2_PROCESS_AUDIT 的输入；带项目范围鉴权（C-05）。 */
    markProcessAudit(roundId: string, done: boolean, expectedRevision: string, principal: Principal): RoundView {
      const id = ctx.authorizeRound(roundId, 'training.manage', principal);
      if (typeof done !== 'boolean') throw invalid('done 必须是布尔值');
      ctx.assertRevisionMatches(revisionOf(ctx.mustRound(id)), expectedRevision);
      viaLedger(() => deps.ledger.processAuditMark(id, done));
      return ctx.roundView(id);
    },

    /** 六分类覆盖率（training.manage）：0..1，台账再核一次范围；带项目范围鉴权（C-05）。 */
    setClassificationCoverage(roundId: string, coverage: number, expectedRevision: string, principal: Principal): RoundView {
      const id = ctx.authorizeRound(roundId, 'training.manage', principal);
      if (typeof coverage !== 'number' || !Number.isFinite(coverage) || coverage < 0 || coverage > 1) {
        throw invalid('coverage 必须是 0..1 的有限数字');
      }
      ctx.assertRevisionMatches(revisionOf(ctx.mustRound(id)), expectedRevision);
      viaLedger(() => deps.ledger.classificationCoverageSet(id, coverage));
      return ctx.roundView(id);
    },

    /** 差异复盘录入（training.manage，U-04）：六分类与四处置按白名单校验，itemId 重复即覆盖；带项目范围鉴权（C-05）。 */
    recordClassificationItem(roundId: string, input: unknown, principal: Principal): RoundView {
      const id = ctx.authorizeRound(roundId, 'training.manage', principal);
      const item = classificationItemOf(input, principal.actorId);
      viaLedger(() => deps.ledger.classificationItemRecord(id, item));
      return ctx.roundView(id);
    },
  };
};

/** 双臂域（U-04 / FR-004）：计划、绑定、推进、评分与差值。 */
const armMethodsOf = (ctx: TrainingContext) => {
  const { deps } = ctx;
  return {
    /** 双臂计划（training.manage）：一轮最多两条、模式不重复，冻结项原样记录；带项目范围鉴权（C-05）。 */
    planArms(roundId: string, knowledgeMode: ArmMode, spec: ArmPlanSpec, principal: Principal): ArmView {
      const id = ctx.authorizeRound(roundId, 'training.manage', principal);
      const mode = requireOneOf(knowledgeMode, ['OFF', 'ON'] as const, 'knowledgeMode');
      return armViewOf(viaLedger(() => deps.ledger.armPlan(id, mode, armPlanSpecOf(spec))));
    },

    /** 绑定 Run 与冻结指纹（training.manage）：五项指纹必填，OFF 臂禁带快照；带项目范围鉴权（C-05）。 */
    bindArm(armId: string, binding: ArmBinding, principal: Principal): ArmView {
      const id = ctx.authorizeArm(armId, 'training.manage', principal);
      return armViewOf(viaLedger(() => deps.ledger.armBind(id, armBindingOf(binding))));
    },

    /** 臂状态推进（training.manage）：修订号按臂记录内容算，不符零写入；带项目范围鉴权（C-05）。 */
    transitionArm(armId: string, to: ArmState, expectedRevision: string, principal: Principal): ArmView {
      const id = ctx.authorizeArm(armId, 'training.manage', principal);
      const target = requireOneOf(to, ARM_STATES, 'to');
      ctx.assertRevisionMatches(revisionOf(ctx.mustArm(id)), expectedRevision);
      return armViewOf(viaLedger(() => deps.ledger.armTransition(id, target)));
    },

    /** 臂评分（training.manage）：仅 TERMINATED 可打分，指标值可留 null；column 可在此归列（U-06）；带项目范围鉴权（C-05）。 */
    scoreArm(armId: string, score: Record<string, number | null>, principal: Principal, options: { column?: ScoreColumn } = {}): ArmView {
      const id = ctx.authorizeArm(armId, 'training.manage', principal);
      const column = options.column === undefined ? undefined : requireOneOf(options.column, SCORE_COLUMNS, 'column');
      return armViewOf(viaLedger(() => deps.ledger.armScore(id, requireScore(score, 'score'), column === undefined ? {} : { column })));
    },

    /** 双臂差值（training.read）：两臂都出分才给数，否则 undefined；带项目范围鉴权（C-05）。 */
    armDelta(roundId: string, metric: string, principal: Principal): ArmDelta | undefined {
      const id = ctx.authorizeRound(roundId, 'training.read', principal);
      return viaLedger(() => deps.ledger.armDelta(id, requireText(metric, 'metric')));
    },
  };
};

/** 对外服务面：每个方法都先鉴权，读方法返回视图，写方法返回更新后的视图。 */
export interface TrainingService {
  listProjects(principal: Principal): ProjectView[];
  getProject(projectId: string, principal: Principal): ProjectView;
  registerProject(input: RegisterProjectInput, principal: Principal): ProjectView;
  freezeBaseline(projectId: string, baseline: Record<string, BaselineItem>, principal: Principal): ProjectView;
  recomputeBaseline(projectId: string, baseline: Record<string, BaselineItem>, principal: Principal): ProjectView;
  transitionProject(projectId: string, to: TrainingProjectState, expectedRevision: string, principal: Principal): ProjectView;
  setAlsExemption(projectId: string, input: unknown, principal: Principal): ProjectView;
  listRounds(projectId: string | undefined, principal: Principal): RoundView[];
  getRound(roundId: string, principal: Principal): RoundView;
  createRound(projectId: string, kind: RoundKind, principal: Principal): RoundView;
  transitionRound(roundId: string, to: TrainingRoundState, expectedRevision: string, principal: Principal): RoundView;
  stopRound(roundId: string, event: string, expectedRevision: string, principal: Principal): RoundView;
  setAcceptance(roundId: string, key: string, verdict: string, expectedRevision: string, principal: Principal): RoundView;
  markProcessAudit(roundId: string, done: boolean, expectedRevision: string, principal: Principal): RoundView;
  setClassificationCoverage(roundId: string, coverage: number, expectedRevision: string, principal: Principal): RoundView;
  listClassificationItems(roundId: string, principal: Principal): ClassificationItem[];
  recordClassificationItem(roundId: string, input: unknown, principal: Principal): RoundView;
  getScoreReport(roundId: string, principal: Principal): ScoreReport;
  planArms(roundId: string, knowledgeMode: ArmMode, spec: ArmPlanSpec, principal: Principal): ArmView;
  bindArm(armId: string, binding: ArmBinding, principal: Principal): ArmView;
  transitionArm(armId: string, to: ArmState, expectedRevision: string, principal: Principal): ArmView;
  scoreArm(armId: string, score: Record<string, number | null>, principal: Principal, options?: { column?: ScoreColumn }): ArmView;
  armDelta(roundId: string, metric: string, principal: Principal): ArmDelta | undefined;
}

/** 构造训练服务：三个域的方法合到一个对象，每个方法都先鉴权再动台账。 */
export function createTrainingService(deps: TrainingServiceDeps): TrainingService {
  const ctx = contextOf(deps);
  return { ...projectMethodsOf(ctx), ...roundReadMethodsOf(ctx), ...roundWriteMethodsOf(ctx), ...armMethodsOf(ctx) };
}
