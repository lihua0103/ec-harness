/** 训练系统实体与轮次前置闸引擎（需求书 FR-001/FR-004/§3.2，P1-P1+P1-P4，单写者=训练系统票）。
 *
 *  载体选择（§6.1 允许"store 新表或训练台账 JSON"）：本模块用**JSON 台账文件**落盘（原子写：
 *  临时文件+rename），不触碰 PlatformControlStore——训练状态是编排层事实，Run 本体仍走既有
 *  runs 存储（RunArm.runId 引用，不改 Run 合同 §3.2）。服务面接线（PlatformControlService 暴露
 *  与审计）由服务装配票单独完成；本模块自带持久化与全部状态机，独立可测。
 *
 *  状态机（§3.2）：
 *  TrainingProject: DRAFT → REGISTERED → BASELINE_FROZEN → ACTIVE → (SUSPENDED ⇄ ACTIVE) → CLOSED | ABORTED
 *  TrainingRound:   PENDING → READY → RUNNING → REVIEW → ACCEPTED | INVALID | ABORTED（R0..R5 各一轮）
 *  RunArm:          PLANNED → BOUND → DISPATCHED → TERMINATED → SCORED
 *  前置闸（§3.2 约束）：R1←R0 ACCEPTED；R2←R1 结构验收 PASS；R3←R2 过程审计已出；
 *  R4←R3 分类 100% + H-09 部署门；R5←候选已激活发布 + H-06/H-07。
 *  INVALID 轮不进收敛曲线（台账标记 excludedFromCurve）；基线变化 = 另起新列（baselineVersion+1），
 *  不提供原地改值（U-02 合同）。 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type TrainingProjectState = 'DRAFT' | 'REGISTERED' | 'BASELINE_FROZEN' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED' | 'ABORTED';
export type TrainingRoundState = 'PENDING' | 'READY' | 'RUNNING' | 'REVIEW' | 'ACCEPTED' | 'INVALID' | 'ABORTED';
export type ArmState = 'PLANNED' | 'BOUND' | 'DISPATCHED' | 'TERMINATED' | 'SCORED';
export type RoundKind = 'R0' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5';
export type ArmMode = 'OFF' | 'ON';

export interface TrainingInput { logicalName: string; sha256: string; type: string; desensStatus?: string; }
export interface BaselineItem { hash: string; value: string; }

export interface TrainingProject {
  projectId: string;
  codeName: string;
  controlledDir: string;
  inputs: TrainingInput[];
  /** 母本摘要只进评分端字段（仅存在性登记，生成端不可读——B-4/B-5）。 */
  masterDigest?: string;
  /** C-1..C-9 九项基线；frozen 后修改入口只有 recomputeBaseline（另起新列）。 */
  baseline?: Record<string, BaselineItem>;
  baselineFrozenAt?: string;
  /** 基线列版本：recompute 递增，旧轮次按其 baselineVersion 归列，不混算。 */
  baselineVersion: number;
  state: TrainingProjectState;
  createdAt: string;
}

export interface RunArm {
  armId: string;
  roundId: string;
  knowledgeMode: ArmMode;
  runId?: string;
  snapshotDigest?: string;
  inputManifestDigest?: string;
  taskBookHash?: string;
  budget?: string;
  score?: Record<string, number | null>;
  state: ArmState;
  /** FR-004：OFF 臂必须如实标注结构化禁用，不得伪装零命中。 */
  knowledgeAnnotation?: 'disabled-by-arm';
  /** FR-004 冻结项：模型路由（selectionId + runtimeBundleDigest），双臂必须相同。 */
  modelSelectionId?: string;
  modelRuntimeBundleDigest?: string;
  /** FR-004 冻结项：评分器版本（脚本 digest），双臂必须相同。 */
  scorerVersion?: string;
}

export interface TrainingRound {
  roundId: string;
  projectId: string;
  kind: RoundKind;
  state: TrainingRoundState;
  /** 轮次创建时冻结的基线列版本（基线重算后旧轮不混入新列）。 */
  baselineVersion: number;
  arms: RunArm[];
  /** 逐项验收记录（键=验收项编号，值=PASS/FAIL/未跑/…），R3 分类覆盖率单独记。 */
  acceptance: Record<string, string>;
  /** R3 六分类覆盖率（0..1）：H-06/R4 闸用。 */
  classificationCoverage?: number;
  processAuditDone?: boolean;
  /** 判无效标记：不进收敛曲线，产物按轮归档不删除（§3.3）。 */
  excludedFromCurve?: boolean;
  stopEvents: string[];
  ledgerRef?: string;
  createdAt: string;
}

export interface TrainingLedgerData {
  version: 1;
  projects: TrainingProject[];
  rounds: TrainingRound[];
}

const ROUND_ORDER: RoundKind[] = ['R0', 'R1', 'R2', 'R3', 'R4', 'R5'];

const PROJECT_TRANSITIONS: Record<TrainingProjectState, TrainingProjectState[]> = {
  DRAFT: ['REGISTERED', 'ABORTED'],
  REGISTERED: ['BASELINE_FROZEN', 'ABORTED'],
  BASELINE_FROZEN: ['ACTIVE', 'ABORTED'],
  ACTIVE: ['SUSPENDED', 'CLOSED', 'ABORTED'],
  SUSPENDED: ['ACTIVE', 'ABORTED'],
  CLOSED: [],
  ABORTED: [],
};
const ROUND_TRANSITIONS: Record<TrainingRoundState, TrainingRoundState[]> = {
  PENDING: ['READY', 'ABORTED'],
  READY: ['RUNNING', 'ABORTED'],
  RUNNING: ['REVIEW', 'ABORTED'],
  REVIEW: ['ACCEPTED', 'INVALID'],
  ACCEPTED: [],
  INVALID: [],
  ABORTED: [],
};
const ARM_TRANSITIONS: Record<ArmState, ArmState[]> = {
  PLANNED: ['BOUND'],
  BOUND: ['DISPATCHED'],
  DISPATCHED: ['TERMINATED'],
  TERMINATED: ['SCORED'],
  SCORED: [],
};

export class TrainingError extends Error {
  constructor(readonly code: string) { super(code); }
}

/** 前置闸枚举（缺失项逐条给编号，U-03 合同：未过闸推进禁用并列出缺失项）。 */
export function roundGateIds(kind: RoundKind): string[] {
  switch (kind) {
    case 'R0': return ['PRE_R0_ENV'];                                   // §2.2 环境前置（机械核验由执行票出证）
    case 'R1': return ['GATE_R0_ACCEPTED', 'H-12'];
    case 'R2': return ['GATE_R1_STRUCTURE_PASS', 'H-08', 'H-04'];
    case 'R3': return ['GATE_R2_PROCESS_AUDIT', 'H-05', 'H-03'];
    case 'R4': return ['GATE_R3_CLASSIFIED_100', 'H-09'];
    case 'R5': return ['GATE_R4_PUBLISHED', 'H-06', 'H-07', 'H-09'];
    default: return [];
  }
}

export class TrainingLedger {
  private data: TrainingLedgerData;
  private serial = 0;

  constructor(
    private readonly filePath: string,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.data = this.load();
  }

  private load(): TrainingLedgerData {
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as TrainingLedgerData;
      if (raw && raw.version === 1 && Array.isArray(raw.projects) && Array.isArray(raw.rounds)) return raw;
    } catch { /* 首次使用或损坏即重建空台账（诚实空态）；损坏恢复走外部备份。 */ }
    return { version: 1, projects: [], rounds: [] };
  }

  private save(): void {
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.filePath);
  }

  private project(projectId: string): TrainingProject {
    const p = this.data.projects.find((x) => x.projectId === projectId);
    if (!p) throw new TrainingError('TRAINING_PROJECT_NOT_FOUND');
    return p;
  }
  private round(roundId: string): TrainingRound {
    const r = this.data.rounds.find((x) => x.roundId === roundId);
    if (!r) throw new TrainingError('TRAINING_ROUND_NOT_FOUND');
    return r;
  }
  private nextId(prefix: string): string {
    this.serial += 1;
    return `${prefix}-${Date.now().toString(36)}-${this.serial}`;
  }

  // ── 项目（FR-001）──────────────────────────────────────────────
  projectRegister(input: {
    codeName: string; controlledDir: string; inputs: TrainingInput[];
    masterDigest?: string; now?: string;
  }): TrainingProject {
    if (!input.codeName?.trim() || !input.controlledDir?.trim()) throw new TrainingError('TRAINING_PROJECT_INPUT_INVALID');
    if (!Array.isArray(input.inputs) || input.inputs.length === 0 ||
        input.inputs.some((i) => !i.logicalName?.trim() || !/^[a-f0-9]{64}$/i.test(i.sha256 ?? '') || !i.type?.trim())) {
      throw new TrainingError('TRAINING_PROJECT_INPUT_INVALID');
    }
    const project: TrainingProject = {
      projectId: this.nextId('tp'),
      codeName: input.codeName,
      controlledDir: input.controlledDir,
      inputs: input.inputs.map((i) => ({ ...i })),
      ...(input.masterDigest !== undefined ? { masterDigest: input.masterDigest } : {}),
      baselineVersion: 1,
      state: 'REGISTERED',
      createdAt: input.now ?? this.now(),
    };
    this.data.projects.push(project);
    this.save();
    return project;
  }

  /** R0 基线冻结（U-02：任一项缺失不可冻结；冻结后无原地改值入口）。 */
  baselineFreeze(projectId: string, baseline: Record<string, BaselineItem>, options: { now?: string } = {}): TrainingProject {
    const p = this.project(projectId);
    if (p.state !== 'REGISTERED') throw new TrainingError('TRAINING_BASELINE_FREEZE_NOT_ALLOWED');
    const required = ['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'];
    const missing = required.filter((k) => !baseline[k] || !String(baseline[k].hash).trim() || !String(baseline[k].value).trim());
    if (missing.length) throw new TrainingError(`TRAINING_BASELINE_INCOMPLETE:${missing.join(',')}`);
    p.baseline = Object.fromEntries(Object.entries(baseline).map(([k, v]) => [k, { hash: String(v.hash), value: String(v.value) }]));
    p.baselineFrozenAt = options.now ?? this.now();
    p.state = 'BASELINE_FROZEN';
    this.save();
    return p;
  }

  /** 基线变化 = 另起新列：递增 baselineVersion，旧轮次保留旧列归属（§3.3，不混算）。
 *  不走 baselineFreeze（那是 REGISTERED 专用的首冻入口）；同样强制九项齐备，不提供原地改值。 */
  baselineRecompute(projectId: string, baseline: Record<string, BaselineItem>, options: { now?: string } = {}): TrainingProject {
    const p = this.project(projectId);
    if (p.state !== 'BASELINE_FROZEN' && p.state !== 'ACTIVE' && p.state !== 'SUSPENDED') {
      throw new TrainingError('TRAINING_BASELINE_RECOMPUTE_NOT_ALLOWED');
    }
    const required = ['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'];
    const missing = required.filter((k) => !baseline[k] || !String(baseline[k].hash).trim() || !String(baseline[k].value).trim());
    if (missing.length) throw new TrainingError(`TRAINING_BASELINE_INCOMPLETE:${missing.join(',')}`);
    p.baselineVersion += 1;
    p.baseline = Object.fromEntries(Object.entries(baseline).map(([k, v]) => [k, { hash: String(v.hash), value: String(v.value) }]));
    p.baselineFrozenAt = options.now ?? this.now();
    this.save();
    return { ...p };
  }

  projectTransition(projectId: string, to: TrainingProjectState): TrainingProject {
    const p = this.project(projectId);
    if (!PROJECT_TRANSITIONS[p.state].includes(to)) throw new TrainingError(`TRAINING_PROJECT_TRANSITION_INVALID:${p.state}->${to}`);
    p.state = to;
    this.save();
    return p;
  }
  projectGet(projectId: string): TrainingProject { return { ...this.project(projectId) }; }
  projectList(): TrainingProject[] { return this.data.projects.map((p) => ({ ...p })); }

  // ── 轮次与前置闸（§3.2）─────────────────────────────────────────
  roundCreate(projectId: string, kind: RoundKind): TrainingRound {
    const p = this.project(projectId);
    if (!['BASELINE_FROZEN', 'ACTIVE', 'SUSPENDED'].includes(p.state)) throw new TrainingError('TRAINING_ROUND_NOT_ALLOWED');
    if (this.data.rounds.some((r) => r.projectId === projectId && r.kind === kind)) {
      throw new TrainingError('TRAINING_ROUND_EXISTS');
    }
    const round: TrainingRound = {
      roundId: this.nextId('tr'),
      projectId,
      kind,
      state: 'PENDING',
      baselineVersion: p.baselineVersion,
      arms: [],
      acceptance: {},
      stopEvents: [],
      createdAt: this.now(),
    };
    this.data.rounds.push(round);
    this.save();
    return round;
  }

  /** 前置闸评估：返回缺失闸编号列表（空 = READY 可推进）。 */
  roundMissingGates(roundId: string): string[] {
    const r = this.round(roundId);
    const missing: string[] = [];
    for (const gate of roundGateIds(r.kind)) {
      if (gate === 'GATE_R0_ACCEPTED') {
        const r0 = this.data.rounds.find((x) => x.projectId === r.projectId && x.kind === 'R0');
        if (!r0 || r0.state !== 'ACCEPTED') missing.push(gate);
      } else if (gate === 'GATE_R1_STRUCTURE_PASS') {
        const r1 = this.data.rounds.find((x) => x.projectId === r.projectId && x.kind === 'R1');
        if (!r1 || r1.acceptance['structure'] !== 'PASS') missing.push(gate);
      } else if (gate === 'GATE_R2_PROCESS_AUDIT') {
        const r2 = this.data.rounds.find((x) => x.projectId === r.projectId && x.kind === 'R2');
        if (!r2 || !r2.processAuditDone) missing.push(gate);
      } else if (gate === 'GATE_R3_CLASSIFIED_100') {
        const r3 = this.data.rounds.find((x) => x.projectId === r.projectId && x.kind === 'R3');
        if (!r3 || (r3.classificationCoverage ?? 0) < 1) missing.push(gate);
      } else if (gate === 'GATE_R4_PUBLISHED') {
        const r4 = this.data.rounds.find((x) => x.projectId === r.projectId && x.kind === 'R4');
        if (!r4 || r4.acceptance['published'] !== 'PASS') missing.push(gate);
      } else if (gate === 'H-06' || gate === 'H-07' || gate === 'H-09' || gate === 'H-12' || gate === 'H-08' || gate === 'H-04' || gate === 'H-05' || gate === 'H-03' || gate === 'PRE_R0_ENV') {
        if (r.acceptance[gate] !== 'PASS') missing.push(gate);
      }
    }
    return missing;
  }

  /** 推进到 READY：仅当前置闸全过（缺失时显式拒绝并带缺失项）。 */
  roundReadinessSet(roundId: string): TrainingRound {
    const r = this.round(roundId);
    const missing = this.roundMissingGates(roundId);
    if (missing.length) throw new TrainingError(`TRAINING_GATE_UNMET:${missing.join(',')}`);
    return this.roundTransition(roundId, 'READY');
  }

  roundTransition(roundId: string, to: TrainingRoundState): TrainingRound {
    const r = this.round(roundId);
    if (!ROUND_TRANSITIONS[r.state].includes(to)) throw new TrainingError(`TRAINING_ROUND_TRANSITION_INVALID:${r.state}->${to}`);
    if (to === 'RUNNING') {
      const p = this.project(r.projectId);
      if (p.state === 'SUSPENDED') throw new TrainingError('TRAINING_PROJECT_SUSPENDED');
    }
    r.state = to;
    if (to === 'INVALID') r.excludedFromCurve = true;
    this.save();
    return r;
  }

  acceptanceSet(roundId: string, key: string, verdict: string): TrainingRound {
    const r = this.round(roundId);
    r.acceptance[key] = verdict;
    this.save();
    return r;
  }
  processAuditMark(roundId: string, done: boolean): TrainingRound {
    const r = this.round(roundId);
    r.processAuditDone = done;
    this.save();
    return r;
  }
  classificationCoverageSet(roundId: string, coverage: number): TrainingRound {
    if (!(coverage >= 0 && coverage <= 1)) throw new TrainingError('TRAINING_COVERAGE_INVALID');
    const r = this.round(roundId);
    r.classificationCoverage = coverage;
    this.save();
    return r;
  }
  roundStopEvent(roundId: string, event: string): TrainingRound {
    const r = this.round(roundId);
    r.stopEvents.push(event);
    this.save();
    return r;
  }
  roundGet(roundId: string): TrainingRound { return { ...this.round(roundId), arms: this.round(roundId).arms.map((a) => ({ ...a })) }; }
  roundList(projectId?: string): TrainingRound[] {
    return this.data.rounds.filter((r) => !projectId || r.projectId === projectId).map((r) => ({ ...r, arms: r.arms.map((a) => ({ ...a })) }));
  }
  /** H01-04：按 armId 取训练臂（只读副本）——控制面 OFF 臂先验授权校验（存在性/模式/状态）。 */
  armGet(armId: string): RunArm | undefined {
    for (const round of this.data.rounds) {
      const arm = round.arms.find((a) => a.armId === armId);
      if (arm) return { ...arm };
    }
    return undefined;
  }

  // ── 双臂（FR-004 / P1-P4）───────────────────────────────────────
  armPlan(roundId: string, knowledgeMode: ArmMode, spec: {
    budget?: string;
    /** FR-004 冻结项：模型路由（selectionId + runtimeBundleDigest），双臂必须相同。 */
    modelSelectionId?: string;
    modelRuntimeBundleDigest?: string;
    /** FR-004 冻结项：评分器版本（脚本 digest），双臂必须相同。 */
    scorerVersion?: string;
  } = {}): RunArm {
    const r = this.round(roundId);
    if (r.arms.some((a) => a.knowledgeMode === knowledgeMode)) throw new TrainingError('TRAINING_ARM_DUPLICATE');
    if (r.arms.length >= 2) throw new TrainingError('TRAINING_ARM_LIMIT');
    const arm: RunArm = {
      armId: this.nextId('ta'),
      roundId,
      knowledgeMode,
      ...(spec.budget !== undefined ? { budget: spec.budget } : {}),
      ...(spec.modelSelectionId !== undefined ? { modelSelectionId: spec.modelSelectionId } : {}),
      ...(spec.modelRuntimeBundleDigest !== undefined ? { modelRuntimeBundleDigest: spec.modelRuntimeBundleDigest } : {}),
      ...(spec.scorerVersion !== undefined ? { scorerVersion: spec.scorerVersion } : {}),
      // FR-004：OFF 臂显式结构化禁用标注，绝不伪装"零命中"。
      ...(knowledgeMode === 'OFF' ? { knowledgeAnnotation: 'disabled-by-arm' as const } : {}),
      state: 'PLANNED',
    };
    r.arms.push(arm);
    this.save();
    return { ...arm };
  }

  /** 绑定 Run 与基线指纹：双臂必须同输入/同任务书/同模型路由/同评分器版本，仅 knowledgeMode 不同（FR-004 等价校验）。
   *  H02-03：五项冻结指纹（inputManifestDigest/taskBookHash/modelSelectionId/modelRuntimeBundleDigest/
   *  scorerVersion）两臂均服务端冻结、每项必填——任一臂缺项即拒绝（ON 缺/OFF 缺/双缺/错值），
   *  杜绝「缺项臂无有效评分」。OFF 臂不承载快照（禁用检索），ON 臂必须有固定快照。 */
  armBind(armId: string, binding: {
    runId: string; snapshotDigest?: string; inputManifestDigest?: string; taskBookHash?: string;
    /** FR-004：模型路由指纹（selectionId + runtimeBundleDigest），双臂必须相同。 */
    modelSelectionId?: string;
    modelRuntimeBundleDigest?: string;
    /** FR-004：评分器版本，双臂必须相同。 */
    scorerVersion?: string;
  }): RunArm {
    const arm = this.data.rounds.flatMap((r) => r.arms).find((a) => a.armId === armId);
    if (!arm) throw new TrainingError('TRAINING_ARM_NOT_FOUND');
    if (arm.state !== 'PLANNED') throw new TrainingError(`TRAINING_ARM_TRANSITION_INVALID:${arm.state}->BOUND`);
    const round = this.round(arm.roundId);
    const twin = round.arms.find((a) => a.armId !== armId);
    // H02-03：五项冻结指纹每项必填（服务端冻结，不接受缺省）。
    const REQUIRED_FINGERPRINTS = ['inputManifestDigest', 'taskBookHash', 'modelSelectionId', 'modelRuntimeBundleDigest', 'scorerVersion'] as const;
    for (const key of REQUIRED_FINGERPRINTS) {
      if (binding[key] === undefined || binding[key] === '') {
        throw new TrainingError(`TRAINING_ARM_FINGERPRINT_REQUIRED:${key}`);
      }
    }
    // FR-004：OFF 臂绑定空快照（禁用检索），不得承载任何已发布知识快照摘要；ON 臂必须有固定快照。
    if (arm.knowledgeMode === 'OFF' && binding.snapshotDigest !== undefined && binding.snapshotDigest !== '') {
      throw new TrainingError('TRAINING_ARM_OFF_SNAPSHOT_FORBIDDEN');
    }
    if (arm.knowledgeMode === 'ON' && (binding.snapshotDigest === undefined || binding.snapshotDigest === '')) {
      throw new TrainingError('TRAINING_ARM_ON_SNAPSHOT_REQUIRED');
    }
    if (twin && twin.state !== 'PLANNED') {
      const same = (k: 'inputManifestDigest' | 'taskBookHash' | 'modelSelectionId' | 'modelRuntimeBundleDigest' | 'scorerVersion') =>
        (binding[k] ?? '') === (twin[k] ?? '');
      if (!same('inputManifestDigest')) throw new TrainingError('TRAINING_ARM_BASELINE_MISMATCH:inputManifestDigest');
      if (!same('taskBookHash')) throw new TrainingError('TRAINING_ARM_BASELINE_MISMATCH:taskBookHash');
      if (!same('modelSelectionId')) throw new TrainingError('TRAINING_ARM_BASELINE_MISMATCH:modelSelectionId');
      if (!same('modelRuntimeBundleDigest')) throw new TrainingError('TRAINING_ARM_BASELINE_MISMATCH:modelRuntimeBundleDigest');
      if (!same('scorerVersion')) throw new TrainingError('TRAINING_ARM_BASELINE_MISMATCH:scorerVersion');
    }
    arm.runId = binding.runId;
    if (binding.snapshotDigest !== undefined) arm.snapshotDigest = binding.snapshotDigest;
    arm.inputManifestDigest = binding.inputManifestDigest;
    arm.taskBookHash = binding.taskBookHash;
    arm.modelSelectionId = binding.modelSelectionId;
    arm.modelRuntimeBundleDigest = binding.modelRuntimeBundleDigest;
    arm.scorerVersion = binding.scorerVersion;
    arm.state = 'BOUND';
    this.save();
    return { ...arm };
  }
  armTransition(armId: string, to: ArmState): RunArm {
    const arm = this.data.rounds.flatMap((r) => r.arms).find((a) => a.armId === armId);
    if (!arm) throw new TrainingError('TRAINING_ARM_NOT_FOUND');
    if (!ARM_TRANSITIONS[arm.state].includes(to)) throw new TrainingError(`TRAINING_ARM_TRANSITION_INVALID:${arm.state}->${to}`);
    arm.state = to;
    this.save();
    return { ...arm };
  }
  armScore(armId: string, score: Record<string, number | null>): RunArm {
    const arm = this.data.rounds.flatMap((r) => r.arms).find((a) => a.armId === armId);
    if (!arm) throw new TrainingError('TRAINING_ARM_NOT_FOUND');
    if (arm.state !== 'TERMINATED') throw new TrainingError('TRAINING_ARM_SCORE_NOT_ALLOWED');
    arm.score = { ...score };
    arm.state = 'SCORED';
    this.save();
    return { ...arm };
  }

  /** R5 双臂差值证据（FR-004 验收：两臂指标分开出数，差值=知识启用效果证据）。 */
  armDelta(roundId: string, metric: string): { off: number | null; on: number | null; delta: number | null } | undefined {
    const round = this.round(roundId);
    const off = round.arms.find((a) => a.knowledgeMode === 'OFF');
    const on = round.arms.find((a) => a.knowledgeMode === 'ON');
    if (!off?.score || !on?.score) return undefined;
    const o = off.score[metric] ?? null;
    const n = on.score[metric] ?? null;
    return { off: o, on: n, delta: o !== null && n !== null ? n - o : null };
  }
}

/** 轮次推进顺序工具（R0..R5），供服务面/UI 使用。 */
export const TRAINING_ROUND_ORDER = ROUND_ORDER;
