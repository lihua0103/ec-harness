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
 *  NOT_RUN（TRN-03）：未执行或交证缺项时的终态，轮次与臂都可落；它既不是通过也不是失败，
 *  不接受评分、不进 ACCEPTED，下游闸按「未通过」自然阻断。
 *  前置闸（§3.2 约束）：R1←R0 ACCEPTED；R2←R1 结构验收 PASS；R3←R2 过程审计已出；
 *  R4←R3 分类 100% + H-09 部署门；R5←候选已激活发布 + H-06/H-07。
 *  INVALID 轮不进收敛曲线（台账标记 excludedFromCurve）；基线变化 = 另起新列（baselineVersion+1），
 *  不提供原地改值（U-02 合同）。 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type TrainingProjectState = 'DRAFT' | 'REGISTERED' | 'BASELINE_FROZEN' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED' | 'ABORTED';
export type TrainingRoundState = 'PENDING' | 'READY' | 'RUNNING' | 'REVIEW' | 'ACCEPTED' | 'INVALID' | 'NOT_RUN' | 'ABORTED';
export type ArmState = 'PLANNED' | 'BOUND' | 'DISPATCHED' | 'TERMINATED' | 'SCORED' | 'NOT_RUN';
export type RoundKind = 'R0' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5';
export type ArmMode = 'OFF' | 'ON';

/** 训练可用队形（TRN-02）：与场景队形封闭清单同口径；对练（sparring）用于轮次训练。 */
export const TRAINING_FORMATION_IDS = [
  'coauthor', 'single-direct', 'production-qc', 'review-board', 'relay', 'consult', 'sparring',
] as const;
export type TrainingFormationId = typeof TRAINING_FORMATION_IDS[number];

/** 判断一个值是否为训练允许的队形 ID（封闭枚举；未知值一律 false）。 */
export const isTrainingFormationId = (value: unknown): value is TrainingFormationId =>
  typeof value === 'string' && (TRAINING_FORMATION_IDS as readonly string[]).includes(value);

/** 评分列（U-06 / FR-012）：基线列 / 回归列 / 盲测列；旧臂记录无 column 字段时归回归列。 */
export const SCORE_COLUMNS = ['baseline', 'regression', 'blind'] as const;
export type ScoreColumn = typeof SCORE_COLUMNS[number];

export interface TrainingInput { logicalName: string; sha256: string; type: string; desensStatus?: string; }
export interface BaselineItem { hash: string; value: string; }

/** ALS 豁免口径（U-01 / H-12）：未定夺即 PENDING；EXEMPT = SHC 已裁定豁免，REQUIRED = 必须执行。 */
export const ALS_EXEMPTION_STATUSES = ['PENDING', 'EXEMPT', 'REQUIRED'] as const;
export type AlsExemptionStatus = typeof ALS_EXEMPTION_STATUSES[number];
/** 已定夺的 ALS 豁免口径（C-41）：H-12 只认这两档；PENDING（含缺省）一律算闸未过。 */
const ALS_EXEMPTION_DECIDED_STATUSES: readonly AlsExemptionStatus[] = ['EXEMPT', 'REQUIRED'];

/** 项目级 ALS 豁免裁定记录：谁在何时按什么理由定夺（PENDING 起 R1 禁跑）。 */
export interface AlsExemption {
  status: AlsExemptionStatus;
  reason?: string;
  decidedAt?: string;
  decidedBy?: string;
}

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
  /** ALS 豁免口径（U-01 / H-12）：缺省 PENDING，R1 起禁跑并显示原因。 */
  alsExemption?: AlsExemption;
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
  /** 评分指标键约定（U-06）：`precision.<layer>`、`recall.<layer>`（layer ∈ EC/MR/Dynamic）、
   *  `fp.omission`、`fp.fabrication`、`fp.duplication`；值为 0..1 或 null（缺数不伪装 0）。 */
  score?: Record<string, number | null>;
  /** 该臂评分归入的列（U-06）：缺省按回归列计（旧记录向后兼容）。 */
  column?: ScoreColumn;
  state: ArmState;
  /** FR-004：OFF 臂必须如实标注结构化禁用，不得伪装零命中。 */
  knowledgeAnnotation?: 'disabled-by-arm';
  /** FR-004 冻结项：模型路由（selectionId + runtimeBundleDigest），双臂必须相同。 */
  modelSelectionId?: string;
  modelRuntimeBundleDigest?: string;
  /** FR-004 冻结项：评分器版本（脚本 digest），双臂必须相同。 */
  scorerVersion?: string;
  /** TRN-03：NOT_RUN 落库原因码（未执行/缺证）；其他状态不写。 */
  notRunReason?: string;
}

/** R3 六分类（需求书 FR-009：项目特例/业务误判/工具Bug/评分Bug/模板问题/可迁移方法）。
 *  出处 docs/clinical-doc/附件/依据文档/DVP-KNOWLEDGE-TRAINING-SYSTEM-REQUIREMENTS.md §FR-009。 */
export const CLASSIFICATION_CATEGORIES = [
  'project-exception',
  'business-misjudgment',
  'tool-bug',
  'scoring-bug',
  'template-issue',
  'transferable-method',
] as const;
export type ClassificationCategory = typeof CLASSIFICATION_CATEGORIES[number];

/** 处置四类（同 §FR-009「处置路径」：转工单 / 评分器改版 / 项目范围记录 / 候选知识）。 */
export const CLASSIFICATION_DISPOSITIONS = ['ticket', 'scorer-revision', 'project-scope', 'candidate'] as const;
export type ClassificationDisposition = typeof CLASSIFICATION_DISPOSITIONS[number];

/** 一条差异复盘记录：六分类 + 处置去向 + 依据/目标 + 录用人时（U-04）。 */
export interface ClassificationItem {
  itemId: string;
  category: ClassificationCategory;
  disposition: ClassificationDisposition;
  /** 依据/去向：工单号、候选 knowledgeId 或不动理由（FR-009 每行必填分类/依据/去向）。 */
  evidenceRef?: string;
  recordedAt: string;
  recordedBy: string;
}

/** 录入入参：同一 itemId 覆盖写（同一条差异重录以最后一次为准）。 */
export interface ClassificationItemInput {
  itemId: string;
  category: ClassificationCategory;
  disposition: ClassificationDisposition;
  evidenceRef?: string;
  recordedBy: string;
  now?: string;
}

/** 交证缺项的稳定原因码：缺任一项时轮次只能 NOT_RUN（不得判 PASS，也不得判 FAIL）。 */
export const ROUND_ATTESTATION_INCOMPLETE = 'TRAINING_ROUND_ATTESTATION_INCOMPLETE';

/** 交证字段键（缺项清单按此顺序逐条列出，前端与测试共用同一口径）。 */
export const ROUND_ATTESTATION_FIELDS = [
  'armInputDigests.off',
  'armInputDigests.on',
  'executionEnvironment',
  'masterIsolation',
  'scoreDenominator',
  'conclusion',
] as const;
export type RoundAttestationField = typeof ROUND_ATTESTATION_FIELDS[number];

/** 轮次交证（TRN-03）：两臂输入摘要、执行环境、母本隔离标记、评分分母与结论。
 *  需求原文「四项均按原票取证；任一未跑标 NOT_RUN 并阻断相应验收」，缺证不可认定达到 90%。 */
export interface RoundAttestation {
  /** 两臂输入摘要：OFF 臂与 ON 臂各一份（同一输入清单的指纹）。 */
  armInputDigests?: { off?: string; on?: string };
  /** 执行环境标识（节点/环境名）。 */
  executionEnvironment?: string;
  /** 母本隔离标记：只有 ISOLATED 算交证齐备（SHARED 等于未隔离）。 */
  masterIsolation?: 'ISOLATED' | 'SHARED';
  /** 评分分母（参与评分的样本数）。 */
  scoreDenominator?: number;
  /** 本轮结论（人读文本，按原票判据写）。 */
  conclusion?: string;
}

/** 空白判定：台账来自 JSON，字段缺失时是 undefined，先判类型。 */
const isBlankText = (value: unknown): boolean => typeof value !== 'string' || value.trim() === '';

/** 交证缺项清单：空数组 = 齐备可判 PASS；逐项按 ROUND_ATTESTATION_FIELDS 顺序列出。 */
export function attestationMissingOf(attestation: RoundAttestation | undefined): RoundAttestationField[] {
  const missing: RoundAttestationField[] = [];
  const digests = attestation?.armInputDigests;
  if (isBlankText(digests?.off)) missing.push('armInputDigests.off');
  if (isBlankText(digests?.on)) missing.push('armInputDigests.on');
  if (isBlankText(attestation?.executionEnvironment)) missing.push('executionEnvironment');
  if (attestation?.masterIsolation !== 'ISOLATED') missing.push('masterIsolation');
  const denominator = attestation?.scoreDenominator;
  if (typeof denominator !== 'number' || !Number.isInteger(denominator) || denominator <= 0) {
    missing.push('scoreDenominator');
  }
  if (isBlankText(attestation?.conclusion)) missing.push('conclusion');
  return missing;
}

/** 轮次交证的判定结论：齐备 = PASS；缺项 = NOT_RUN（阻断，既不是通过也不是失败）。 */
export interface RoundAttestationVerdict {
  roundId: string;
  verdict: 'PASS' | 'NOT_RUN';
  /** 缺项清单；PASS 时为空数组。 */
  missing: RoundAttestationField[];
  /** 判定后的轮次状态（缺项时已落 NOT_RUN）。 */
  state: TrainingRoundState;
  /** 缺项时的稳定原因码。 */
  reasonCode?: typeof ROUND_ATTESTATION_INCOMPLETE;
}

export interface TrainingRound {
  roundId: string;
  projectId: string;
  kind: RoundKind;
  state: TrainingRoundState;
  /** 本轮的训练队形（TRN-02）：缺省为单人对练以外按项目声明；对练轮显式声明 sparring。 */
  formation?: TrainingFormationId;
  /** 轮次创建时冻结的基线列版本（基线重算后旧轮不混入新列）。 */
  baselineVersion: number;
  arms: RunArm[];
  /** 逐项验收记录（键=验收项编号，值=PASS/FAIL/未跑/…），R3 分类覆盖率单独记。 */
  acceptance: Record<string, string>;
  /** R3 六分类覆盖率（0..1）：H-06/R4 闸用。无逐条记录时的回退值，见 classificationCoverageOf。 */
  classificationCoverage?: number;
  /** R3 差异复盘逐条记录（U-04）：有记录时覆盖率由条目现算，旧数字字段仅作回退。 */
  classificationItems?: ClassificationItem[];
  processAuditDone?: boolean;
  /** 判无效标记：不进收敛曲线，产物按轮归档不删除（§3.3）。 */
  excludedFromCurve?: boolean;
  /** TRN-03 交证：缺项时该轮只能落 NOT_RUN（不改 PASS/FAIL 语义）。 */
  attestation?: RoundAttestation;
  /** TRN-03：NOT_RUN 的原因（未执行/缺证清单）；其他状态不写。 */
  notRunReason?: string;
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
  PENDING: ['READY', 'NOT_RUN', 'ABORTED'],
  READY: ['RUNNING', 'NOT_RUN', 'ABORTED'],
  RUNNING: ['REVIEW', 'NOT_RUN', 'ABORTED'],
  REVIEW: ['ACCEPTED', 'INVALID', 'NOT_RUN'],
  ACCEPTED: [],
  INVALID: [],
  NOT_RUN: [],
  ABORTED: [],
};
const ARM_TRANSITIONS: Record<ArmState, ArmState[]> = {
  PLANNED: ['BOUND', 'NOT_RUN'],
  BOUND: ['DISPATCHED', 'NOT_RUN'],
  DISPATCHED: ['TERMINATED', 'NOT_RUN'],
  TERMINATED: ['SCORED'],
  SCORED: [],
  NOT_RUN: [],
};

/** 可交证的轮次状态（未终态）；终态轮次（ACCEPTED/INVALID/ABORTED/NOT_RUN）拒判。 */
const ROUND_OPEN_STATES: readonly TrainingRoundState[] = ['PENDING', 'READY', 'RUNNING', 'REVIEW'];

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

/** R1 前置闸人读原因（U-01 / H-12）：ALS 豁免口径未定夺时 H-12 给原因，裁定后不再给。 */
export function roundGateReasons(project: TrainingProject, round: TrainingRound): Record<string, string> {
  const reasons: Record<string, string> = {};
  if (round.kind === 'R1' && (project.alsExemption?.status ?? 'PENDING') === 'PENDING') {
    reasons['H-12'] = 'ALS 豁免口径未定夺（H-12）';
  }
  return reasons;
}

/** R3 分类覆盖率（U-04）：有逐条复盘记录时 = 已录处置条数 / 条目总数；无记录时回退既有数字字段。
 *  录入口强制 category/disposition 必填，故每条已存记录都算已处置；R4 闸与前端进度条共用本口径。 */
export function classificationCoverageOf(round: TrainingRound): number {
  const items = round.classificationItems;
  if (items !== undefined && items.length > 0) {
    const recorded = items.filter((item) => item.disposition.trim() !== '').length;
    return recorded / items.length;
  }
  return round.classificationCoverage ?? 0;
}

// ── 评分报告（U-06 / FR-012）──────────────────────────────────────
/** 分层主指标三层（需求书 FR-012：EC / MR / Dynamic，各层 precision 与 recall，行集口径）。 */
export const SCORE_LAYERS = ['EC', 'MR', 'Dynamic'] as const;
export type ScoreLayer = typeof SCORE_LAYERS[number];

/** 三类误报（FR-012：关键遗漏 / 虚构 / 重复误报按模式计数，另报项不并入主指标）。 */
export const FALSE_POSITIVE_KINDS = ['omission', 'fabrication', 'duplication'] as const;
export type FalsePositiveKind = typeof FALSE_POSITIVE_KINDS[number];

/** 门阈值（FR-012）：P2 阶段门三层双指标 ≥70%；P3 泛化门 ≥90%（90% 为 DEV-D07 签署后回填占位）。 */
export const SCORE_GATE_THRESHOLDS = {
  stage: { precision: 0.7, recall: 0.7 },
  generalization: { precision: 0.9, recall: 0.9 },
} as const;

/** 一层一列的指标单元：缺数据即 null（不伪装 0）。 */
export interface ScoreMetricCell { precision: number | null; recall: number | null; }

/** 一列的聚合结果：多臂同键取中位数，另附该列基线 hash 与评分器版本（U-06 每列可见）。 */
export interface ScoreColumnReport {
  /** 归入该列的臂数（含未出分臂）。 */
  armCount: number;
  /** 已出分的臂数。 */
  scoredArmCount: number;
  /** 轮次基线列版本（旧轮次不混入新列）。 */
  baselineVersion: number;
  /** 该列各臂输入清单摘要（基线 hash），去重排序。 */
  baselineHashes: string[];
  /** 该列评分器版本（脚本 digest），去重排序。 */
  scorerVersions: string[];
  layers: Record<ScoreLayer, ScoreMetricCell>;
  falsePositives: Record<FalsePositiveKind, number | null>;
}

/** 门判定：阈值、结论与未达标项（逐层逐指标列出，差距明细可见）。 */
export interface ScoreGateReport {
  precisionThreshold: number;
  recallThreshold: number;
  passed: boolean;
  failures: string[];
}

/** 评分报告：三列对照 + 分层指标 + 三类误报 + 阶段门/泛化门 + 缺数清单。 */
export interface ScoreReport {
  roundId: string;
  columns: Record<ScoreColumn, ScoreColumnReport>;
  layers: ScoreLayer[];
  falsePositives: FalsePositiveKind[];
  /** P2 阶段门（70%，回归列）。 */
  gate: ScoreGateReport;
  /** P3 泛化门（90%，盲测列）；未出数时如实未过，不预填达标。 */
  generalizationGate: ScoreGateReport;
  /** 缺数据项：`<列>:<指标键>`，逐项列出便于 UI 显示「无数据」。 */
  missing: string[];
}

/** 中位数：空数组给 null；偶数个取中间两数均值（多臂同键的聚合口径）。 */
const medianOf = (values: number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** 去重排序后的非空文本（列元信息用）。 */
const uniqueText = (values: Array<string | undefined>): string[] =>
  [...new Set(values.filter((value): value is string => typeof value === 'string' && value !== ''))].sort();

/** 门判定：三层 precision/recall 全部 ≥ 阈值才通过（FR-012「三层双指标」）；缺数按未达标计。 */
const scoreGateOf = (column: ScoreColumnReport, thresholds: { precision: number; recall: number }): ScoreGateReport => {
  const failures: string[] = [];
  for (const layer of SCORE_LAYERS) {
    const cell = column.layers[layer];
    if (cell.precision === null || cell.precision < thresholds.precision) failures.push(`precision.${layer}`);
    if (cell.recall === null || cell.recall < thresholds.recall) failures.push(`recall.${layer}`);
  }
  return {
    precisionThreshold: thresholds.precision,
    recallThreshold: thresholds.recall,
    passed: failures.length === 0,
    failures,
  };
};

/** R4/R5 盲测 90% 泛化门（TRN-03）：只有 R4/R5 有这道门，判定口径与泛化门相同（盲测列三层双指标
 *  ≥90%，缺数按未达标）；其余轮次返回 undefined，表示本轮不适用而不是通过。纯函数。 */
export function blindTestGateOf(round: TrainingRound): ScoreGateReport | undefined {
  if (round.kind !== 'R4' && round.kind !== 'R5') return undefined;
  return scoreGateOf(scoreReportOf(round).columns.blind, SCORE_GATE_THRESHOLDS.generalization);
}

/** 评分报告（U-06）：按 column 聚合各臂 score 的中位数（多臂同键取中位数，缺数据置 null）。
 *  阶段门判回归列、泛化门判盲测列；门判据按需求书 FR-012 原文（三层双指标全部达标）。 */
export function scoreReportOf(round: TrainingRound): ScoreReport {
  const missing: string[] = [];
  const columns = {} as Record<ScoreColumn, ScoreColumnReport>;
  for (const column of SCORE_COLUMNS) {
    const arms = round.arms.filter((arm) => (arm.column ?? 'regression') === column);
    const valuesOf = (key: string): number[] => arms
      .map((arm) => arm.score?.[key])
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    const layers = {} as Record<ScoreLayer, ScoreMetricCell>;
    for (const layer of SCORE_LAYERS) {
      const precision = medianOf(valuesOf(`precision.${layer}`));
      const recall = medianOf(valuesOf(`recall.${layer}`));
      layers[layer] = { precision, recall };
      if (precision === null) missing.push(`${column}:precision.${layer}`);
      if (recall === null) missing.push(`${column}:recall.${layer}`);
    }
    const falsePositives = {} as Record<FalsePositiveKind, number | null>;
    for (const kind of FALSE_POSITIVE_KINDS) falsePositives[kind] = medianOf(valuesOf(`fp.${kind}`));
    columns[column] = {
      armCount: arms.length,
      scoredArmCount: arms.filter((arm) => arm.score !== undefined).length,
      baselineVersion: round.baselineVersion,
      baselineHashes: uniqueText(arms.map((arm) => arm.inputManifestDigest)),
      scorerVersions: uniqueText(arms.map((arm) => arm.scorerVersion)),
      layers,
      falsePositives,
    };
  }
  return {
    roundId: round.roundId,
    columns,
    layers: [...SCORE_LAYERS],
    falsePositives: [...FALSE_POSITIVE_KINDS],
    gate: scoreGateOf(columns.regression, SCORE_GATE_THRESHOLDS.stage),
    generalizationGate: scoreGateOf(columns.blind, SCORE_GATE_THRESHOLDS.generalization),
    missing,
  };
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
    masterDigest?: string; alsExemption?: { status: AlsExemptionStatus; reason?: string }; now?: string;
  }): TrainingProject {
    if (!input.codeName?.trim() || !input.controlledDir?.trim()) throw new TrainingError('TRAINING_PROJECT_INPUT_INVALID');
    if (!Array.isArray(input.inputs) || input.inputs.length === 0 ||
        input.inputs.some((i) => !i.logicalName?.trim() || !/^[a-f0-9]{64}$/i.test(i.sha256 ?? '') || !i.type?.trim())) {
      throw new TrainingError('TRAINING_PROJECT_INPUT_INVALID');
    }
    const createdAt = input.now ?? this.now();
    const exemptionStatus = input.alsExemption?.status ?? 'PENDING';
    const project: TrainingProject = {
      projectId: this.nextId('tp'),
      codeName: input.codeName,
      controlledDir: input.controlledDir,
      inputs: input.inputs.map((i) => ({ ...i })),
      ...(input.masterDigest !== undefined ? { masterDigest: input.masterDigest } : {}),
      alsExemption: {
        status: exemptionStatus,
        ...(input.alsExemption?.reason !== undefined ? { reason: input.alsExemption.reason } : {}),
        ...(exemptionStatus === 'PENDING' ? {} : { decidedAt: createdAt }),
      },
      baselineVersion: 1,
      state: 'REGISTERED',
      createdAt,
    };
    this.data.projects.push(project);
    this.save();
    return project;
  }

  /** 项目级 ALS 豁免裁定（U-01 / H-12）：PENDING 起 R1 禁跑，裁定后记录理由与裁定人。
   *  C-41：状态在台账层再做白名单校验，非法取值显式拒绝，不落未知档。 */
  projectAlsExemptionSet(projectId: string, input: { status: AlsExemptionStatus; reason?: string; decidedBy?: string }, options: { now?: string } = {}): TrainingProject {
    if (!(ALS_EXEMPTION_STATUSES as readonly string[]).includes(input.status)) {
      throw new TrainingError(`TRAINING_EXEMPTION_STATUS_INVALID:${String(input.status)}`);
    }
    const p = this.project(projectId);
    p.alsExemption = {
      status: input.status,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      decidedAt: options.now ?? this.now(),
      ...(input.decidedBy !== undefined ? { decidedBy: input.decidedBy } : {}),
    };
    this.save();
    return { ...p };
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
  /** 建轮次（TRN-02）：formation 可选，必须在训练队形白名单内（含对练 sparring）；
   *  缺省不声明队形，行为与旧调用逐字一致。 */
  roundCreate(projectId: string, kind: RoundKind, options: { formation?: string } = {}): TrainingRound {
    const p = this.project(projectId);
    if (!['BASELINE_FROZEN', 'ACTIVE', 'SUSPENDED'].includes(p.state)) throw new TrainingError('TRAINING_ROUND_NOT_ALLOWED');
    if (this.data.rounds.some((r) => r.projectId === projectId && r.kind === kind)) {
      throw new TrainingError('TRAINING_ROUND_EXISTS');
    }
    if (options.formation !== undefined && !isTrainingFormationId(options.formation)) {
      throw new TrainingError('TRAINING_FORMATION_INVALID');
    }
    const round: TrainingRound = {
      roundId: this.nextId('tr'),
      projectId,
      kind,
      state: 'PENDING',
      ...(options.formation !== undefined ? { formation: options.formation } : {}),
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
        if (!r3 || classificationCoverageOf(r3) < 1) missing.push(gate);
      } else if (gate === 'GATE_R4_PUBLISHED') {
        const r4 = this.data.rounds.find((x) => x.projectId === r.projectId && x.kind === 'R4');
        if (!r4 || r4.acceptance['published'] !== 'PASS') missing.push(gate);
      } else if (gate === 'H-12') {
        // C-41：H-12 只看项目 ALS 豁免裁定（EXEMPT/REQUIRED 才算过），不接受调用方自填
        // acceptance['H-12']='PASS' 放行；裁定状态缺省按 PENDING 处理。
        const status = this.project(r.projectId).alsExemption?.status ?? 'PENDING';
        if (!(ALS_EXEMPTION_DECIDED_STATUSES as readonly string[]).includes(status)) missing.push(gate);
      } else if (gate === 'H-06' || gate === 'H-07' || gate === 'H-09' || gate === 'H-08' || gate === 'H-04' || gate === 'H-05' || gate === 'H-03' || gate === 'PRE_R0_ENV') {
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
    // DEV-02：闸检查下沉到台账层——任何到 READY 的推进（不只 HTTP 层的 transitionRound）都必须
    // 前置闸全过；错误码与 roundReadinessSet / HTTP 409 同一（TRAINING_GATE_UNMET + 缺失项清单）。
    if (to === 'READY') {
      const missing = this.roundMissingGates(roundId);
      if (missing.length > 0) throw new TrainingError(`TRAINING_GATE_UNMET:${missing.join(',')}`);
    }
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
  /** R3 差异复盘录入（U-04）：按 itemId 覆盖写，同一差异重录以最后一次为准。 */
  classificationItemRecord(roundId: string, input: ClassificationItemInput): TrainingRound {
    const r = this.round(roundId);
    const item: ClassificationItem = {
      itemId: input.itemId,
      category: input.category,
      disposition: input.disposition,
      ...(input.evidenceRef !== undefined ? { evidenceRef: input.evidenceRef } : {}),
      recordedAt: input.now ?? this.now(),
      recordedBy: input.recordedBy,
    };
    const items = r.classificationItems ?? [];
    const index = items.findIndex((entry) => entry.itemId === item.itemId);
    if (index >= 0) items[index] = item;
    else items.push(item);
    r.classificationItems = items;
    this.save();
    return r;
  }
  roundStopEvent(roundId: string, event: string): TrainingRound {
    const r = this.round(roundId);
    r.stopEvents.push(event);
    this.save();
    return r;
  }

  // ── TRN-03 交证与 NOT_RUN ────────────────────────────────────────
  /** 只读：当前交证的缺项清单（空 = 齐备）。 */
  roundAttestationMissing(roundId: string): RoundAttestationField[] {
    return attestationMissingOf(this.round(roundId).attestation);
  }

  /** 落交证并判定：两臂输入摘要、执行环境、母本隔离标记、评分分母与结论齐备 → PASS；
   *  缺任一项 → 轮次落 NOT_RUN 终态并记 acceptance.attestation=NOT_RUN，返回缺项清单。
   *  NOT_RUN 既不算通过也不算失败：不写 FAIL、不设 excludedFromCurve（那是 INVALID 的口径），
   *  下游闸按「非 PASS / 非 ACCEPTED」自然阻断。只有未终态的轮次可交证（PENDING/READY/RUNNING/
   *  REVIEW）；已 ACCEPTED/INVALID/ABORTED/NOT_RUN 一律拒判（零写入）——缺证轮不能事后补成 PASS。 */
  roundAttest(roundId: string, attestation: RoundAttestation): RoundAttestationVerdict {
    const r = this.round(roundId);
    if (!ROUND_OPEN_STATES.includes(r.state)) {
      throw new TrainingError(`TRAINING_ROUND_ATTESTATION_CLOSED:${r.state}`);
    }
    r.attestation = {
      ...(attestation.armInputDigests !== undefined ? { armInputDigests: { ...attestation.armInputDigests } } : {}),
      ...(attestation.executionEnvironment !== undefined ? { executionEnvironment: attestation.executionEnvironment } : {}),
      ...(attestation.masterIsolation !== undefined ? { masterIsolation: attestation.masterIsolation } : {}),
      ...(attestation.scoreDenominator !== undefined ? { scoreDenominator: attestation.scoreDenominator } : {}),
      ...(attestation.conclusion !== undefined ? { conclusion: attestation.conclusion } : {}),
    };
    const missing = attestationMissingOf(r.attestation);
    if (missing.length === 0) {
      r.acceptance['attestation'] = 'PASS';
      this.save();
      return { roundId, verdict: 'PASS', missing, state: r.state };
    }
    if (!ROUND_TRANSITIONS[r.state].includes('NOT_RUN')) {
      throw new TrainingError(`TRAINING_ROUND_TRANSITION_INVALID:${r.state}->NOT_RUN`);
    }
    r.acceptance['attestation'] = 'NOT_RUN';
    r.notRunReason = `${ROUND_ATTESTATION_INCOMPLETE}:${missing.join(',')}`;
    r.state = 'NOT_RUN';
    this.save();
    return { roundId, verdict: 'NOT_RUN', missing, state: r.state, reasonCode: ROUND_ATTESTATION_INCOMPLETE };
  }

  /** 未执行即落 NOT_RUN（不伪造交证）：记原因码，轮次转 NOT_RUN 终态。 */
  roundMarkNotRun(roundId: string, reason: string): TrainingRound {
    const r = this.round(roundId);
    if (r.state !== 'NOT_RUN') {
      if (!ROUND_TRANSITIONS[r.state].includes('NOT_RUN')) {
        throw new TrainingError(`TRAINING_ROUND_TRANSITION_INVALID:${r.state}->NOT_RUN`);
      }
      r.state = 'NOT_RUN';
    }
    r.notRunReason = reason;
    this.save();
    return { ...r, arms: r.arms.map((arm) => ({ ...arm })) };
  }

  /** 臂级 NOT_RUN：未执行或缺证的臂落 NOT_RUN 终态；此后不得评分（armScore 只接受 TERMINATED）。 */
  armMarkNotRun(armId: string, reason: string): RunArm {
    const arm = this.data.rounds.flatMap((r) => r.arms).find((a) => a.armId === armId);
    if (!arm) throw new TrainingError('TRAINING_ARM_NOT_FOUND');
    if (arm.state !== 'NOT_RUN') {
      if (!ARM_TRANSITIONS[arm.state].includes('NOT_RUN')) {
        throw new TrainingError(`TRAINING_ARM_TRANSITION_INVALID:${arm.state}->NOT_RUN`);
      }
      arm.state = 'NOT_RUN';
    }
    arm.notRunReason = reason;
    this.save();
    return { ...arm };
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
    /** U-06：评分列（缺省按回归列计），可在绑定时指定。 */
    column?: ScoreColumn;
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
    if (binding.column !== undefined) {
      if (!SCORE_COLUMNS.includes(binding.column)) throw new TrainingError('TRAINING_SCORE_COLUMN_INVALID');
      arm.column = binding.column;
    }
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
  armScore(armId: string, score: Record<string, number | null>, options: { column?: ScoreColumn } = {}): RunArm {
    const arm = this.data.rounds.flatMap((r) => r.arms).find((a) => a.armId === armId);
    if (!arm) throw new TrainingError('TRAINING_ARM_NOT_FOUND');
    if (arm.state !== 'TERMINATED') throw new TrainingError('TRAINING_ARM_SCORE_NOT_ALLOWED');
    if (options.column !== undefined) {
      if (!SCORE_COLUMNS.includes(options.column)) throw new TrainingError('TRAINING_SCORE_COLUMN_INVALID');
      arm.column = options.column;
    }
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
