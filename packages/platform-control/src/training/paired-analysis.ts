/** EL-16 配对分析：主/副表、失败分母、准入、污染整簇阻断与工程/临床判定分离。
 *
 *  口径：
 *  - 臂至少包括 collaboration（合著）、single-run、fixed-script，每臂须有独立快照；
 *    缺失任一臂快照按 INSUFFICIENT_EVIDENCE 拒绝；
 *  - 主表按 case × 臂取首次结果：首次失败（含 PARTIAL）记 0，仅表示该 case×臂未成功，
 *    不表示给草稿打临床分；副表保留全部 attempt，重试不回填主表（applyAttempt 恒返回 mainBackfilled:false）；
 *  - 每臂至少 20 个不同配对样本仅为准入，不构成统计充分证明；
 *  - 技术失败率与临床语义退化率分列，技术失败保留在分母；
 *  - 敏感性分析预先固化：排除法/最差法/最优法；
 *  - 污染核对（seen IDs、独立母本摘要、作者重叠）任一命中即整簇阻断 CLUSTER_CONTAMINATED_BLOCKED；
 *  - 工程净改善下界 > 0 只输出「工程净改善待医学统计复核」，不得写成临床意义；
 *    临床意义须预登记 δ、下界 > δ 且安全闸通过，否则 CLINICAL_SIGNIFICANCE_UNDECIDED。 */
import { PlatformError } from '../registry.js';

export const PAIRED_ARM_KINDS = ['collaboration', 'single-run', 'fixed-script'] as const;
export type PairedArmKind = (typeof PAIRED_ARM_KINDS)[number];

export const MIN_PAIRED_SAMPLES_PER_ARM = 20;

export const ENGINEERING_REVIEW_LABEL = '工程净改善待医学统计复核';
export const ENGINEERING_NOT_IMPROVED_LABEL = '未观察到工程净改善';
export const ENGINEERING_INSUFFICIENT_LABEL = '证据不足';

export const REQUIRED_SENSITIVITY_METHODS = ['exclude', 'worst-case', 'best-case'] as const;

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requireToken(value: unknown, field: string): string {
  if (typeof value !== 'string' || !TOKEN.test(value)) {
    throw new PlatformError('PAIRED_ANALYSIS_INVALID', field);
  }
  return value;
}

function invalid(message: string): never {
  throw new PlatformError('PAIRED_ANALYSIS_INVALID', message);
}

/** 每臂独立快照：缺任一必备臂或快照摘要按 INSUFFICIENT_EVIDENCE 拒绝。 */
export interface PairedArmSnapshot {
  armId: string;
  kind: PairedArmKind | string;
  /** 该臂独立快照摘要（数据/应用/预算/模型策略/知识版本/角色版本）。 */
  snapshotDigest: string;
}

export function validateArmSnapshots(snapshots: readonly PairedArmSnapshot[]): readonly PairedArmSnapshot[] {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', '缺少臂快照');
  }
  const ids = new Set<string>();
  const kinds = new Set<string>();
  const normalized: PairedArmSnapshot[] = [];
  for (const raw of snapshots) {
    if (!isPlainObject(raw)) invalid('snapshot');
    const armId = requireToken(raw.armId, 'armId');
    const kind = requireToken(raw.kind, 'kind');
    if (ids.has(armId)) invalid('duplicate armId');
    ids.add(armId);
    kinds.add(kind);
    if (typeof raw.snapshotDigest !== 'string' || raw.snapshotDigest.trim() === '') {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', `缺失臂快照: ${armId}`);
    }
    normalized.push(Object.freeze({ armId, kind, snapshotDigest: raw.snapshotDigest }));
  }
  for (const required of PAIRED_ARM_KINDS) {
    if (!kinds.has(required)) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', `缺少 ${required} 臂快照`);
    }
  }
  return Object.freeze(normalized);
}

export interface PairedAttemptInput {
  caseId: string;
  armId: string;
  clusterId: string;
  /** 第几次尝试（1 起，递增）。 */
  attempt: number;
  /** COMPLETE 才可能成功；PARTIAL/FAILED/TIMEOUT 等首次即计失败 0。 */
  outcome: 'COMPLETE' | 'PARTIAL' | 'FAILED' | 'TIMEOUT' | string;
  passed?: boolean;
  technicalFailure?: boolean;
  clinicalDegradation?: boolean;
  clinicalCriticalError?: boolean;
  /** 可信执行 Run id（评测闸强制要求非空；配对内核保留原样用于副表追溯）。 */
  runId?: string;
}

export interface PairedMainCell {
  caseId: string;
  armId: string;
  clusterId: string;
  firstAttempt: number;
  outcome: string;
  /** 1 = 首次成功；0 = 首次失败（含 PARTIAL），仅表示该 case×臂未成功。 */
  mainValue: 0 | 1;
  failed: boolean;
  partial: boolean;
  technicalFailure: boolean;
  clinicalDegradation: boolean;
  clinicalCriticalError: boolean;
  /** 首次失败计 0 不表示给草稿打临床分。 */
  failureCountsAsZero: boolean;
}

export interface PairedAttemptRecord extends PairedAttemptInput {
  /** 是否这一条构成主表首次结果。 */
  mainCell: boolean;
  /** 恒为 false：任何尝试都不回填主表。 */
  mainBackfilled: false;
}

export interface ApplyAttemptResult {
  applied: boolean;
  duplicate: boolean;
  mainRecorded: boolean;
  /** 恒为 false：重试不回填主表。 */
  mainBackfilled: false;
  reason?: 'DUPLICATE_ATTEMPT';
  record?: PairedAttemptRecord;
}

export interface PairedArmSummary {
  armId: string;
  kind: string;
  snapshotDigest: string;
  /** 主表 cell 数（按 case 去重）。 */
  samples: number;
  mainSuccesses: number;
  mainSuccessRate: number;
  /** 技术失败数与失败率：分母包含技术失败样本。 */
  technicalFailures: number;
  technicalFailureRate: number;
  /** 临床语义退化数与退化率：分母包含技术失败样本。 */
  clinicalDegradations: number;
  clinicalDegradationRate: number;
  /** 副表全部 attempt 数。 */
  attempts: number;
}

export interface PairedAdmission {
  admitted: boolean;
  code?: 'INSUFFICIENT_EVIDENCE';
  minSamplesPerArm: number;
  pairedSampleCount: number;
  perArmSamples: Readonly<Record<string, number>>;
  /** 20 对仅为准入，不构成统计充分证明。 */
  statisticalSufficiency: false;
  note: string;
}

export interface PairedSummary {
  arms: readonly PairedArmSummary[];
  pairedSampleCount: number;
  admission: PairedAdmission;
  statisticalSufficiency: false;
}

export interface PairedAnalysis {
  applyAttempt(attempt: PairedAttemptInput): ApplyAttemptResult;
  mainTable(): readonly PairedMainCell[];
  secondaryTable(): readonly PairedAttemptRecord[];
  snapshots(): readonly PairedArmSnapshot[];
  summary(): PairedSummary;
}

/** 主表/副表键采用 JSON 数组编码，避免任何分隔符拼接导致的跨输入键碰撞。 */
const cellKey = (caseId: string, armId: string): string => JSON.stringify([caseId, armId]);
const attemptKey = (caseId: string, armId: string, attempt: number): string =>
  JSON.stringify([caseId, armId, attempt]);

function isSuccessful(attempt: PairedAttemptInput): boolean {
  return attempt.outcome === 'COMPLETE' && attempt.passed === true;
}

/** 同身份 attempt 载荷签名：同 (case,arm,attempt) 携带不同结果/字段时不得静默丢弃或覆盖。 */
function attemptSignatureOf(attempt: PairedAttemptInput): string {
  const record = attempt as unknown as Record<string, unknown>;
  const entries = Object.keys(attempt).sort().map((key) => [key, record[key]]);
  return JSON.stringify(entries);
}

/** 创建配对分析表：主表只接受首次结果，副表保留全部 attempt。 */
export function createPairedAnalysis(input: {
  snapshots: readonly PairedArmSnapshot[];
  minSamplesPerArm?: number;
}): PairedAnalysis {
  if (!isPlainObject(input)) invalid('input');
  const snapshots = validateArmSnapshots(input.snapshots);
  const minSamplesPerArm = Math.max(
    MIN_PAIRED_SAMPLES_PER_ARM,
    typeof input.minSamplesPerArm === 'number' && Number.isSafeInteger(input.minSamplesPerArm)
      ? input.minSamplesPerArm
      : MIN_PAIRED_SAMPLES_PER_ARM,
  );
  const armIds = new Set(snapshots.map((snapshot) => snapshot.armId));
  const main = new Map<string, PairedMainCell>();
  const secondary: PairedAttemptRecord[] = [];
  const seenAttempts = new Set<string>();
  const attemptSignatures = new Map<string, string>();
  const caseCluster = new Map<string, string>();

  const applyAttempt: PairedAnalysis['applyAttempt'] = (attempt) => {
    if (!isPlainObject(attempt)) invalid('attempt');
    const caseId = requireToken(attempt.caseId, 'caseId');
    const armId = requireToken(attempt.armId, 'armId');
    const clusterId = requireToken(attempt.clusterId, 'clusterId');
    if (!armIds.has(armId)) invalid('undeclared arm');
    if (typeof attempt.outcome !== 'string' || attempt.outcome.trim() === '') invalid('outcome');
    if (typeof attempt.attempt !== 'number' || !Number.isSafeInteger(attempt.attempt) || attempt.attempt < 1) {
      invalid('attempt');
    }
    const existingCluster = caseCluster.get(caseId);
    if (existingCluster !== undefined && existingCluster !== clusterId) invalid('case cluster mismatch');
    caseCluster.set(caseId, clusterId);
    const aKey = attemptKey(caseId, armId, attempt.attempt);
    const signature = attemptSignatureOf(attempt);
    if (seenAttempts.has(aKey)) {
      if (attemptSignatures.get(aKey) !== signature) {
        invalid('duplicate attempt conflict');
      }
      return Object.freeze({
        applied: false,
        duplicate: true,
        mainRecorded: false,
        mainBackfilled: false as const,
        reason: 'DUPLICATE_ATTEMPT' as const,
      });
    }
    seenAttempts.add(aKey);
    attemptSignatures.set(aKey, signature);
    const succeeded = isSuccessful(attempt);
    const key = cellKey(caseId, armId);
    const existingMain = main.get(key);
    // S6/r2/S7b：主表只能由 attempt 1 且尚无主记录时确立（首败计 0），不按数组首个或最小序号选取；
    // isFirst 已排除 existingMain 存在的情形，无需撤销旧主记录标记；重试（attempt > 1）仅进副表、
    // 不顶替主表；缺 attempt 1 时由调用方拒。
    const isFirst = attempt.attempt === 1 && existingMain === undefined;
    const record: PairedAttemptRecord = Object.freeze({
      ...attempt,
      caseId,
      armId,
      clusterId,
      mainCell: isFirst,
      mainBackfilled: false as const,
    });
    secondary.push(record);
    if (isFirst) {
      main.set(key, Object.freeze({
        caseId,
        armId,
        clusterId,
        firstAttempt: attempt.attempt,
        outcome: attempt.outcome,
        mainValue: succeeded ? 1 : 0,
        failed: !succeeded,
        partial: attempt.outcome === 'PARTIAL',
        technicalFailure: attempt.technicalFailure === true,
        clinicalDegradation: attempt.clinicalDegradation === true,
        clinicalCriticalError: attempt.clinicalCriticalError === true,
        failureCountsAsZero: !succeeded,
      }));
    }
    return Object.freeze({
      applied: true,
      duplicate: false,
      mainRecorded: isFirst,
      mainBackfilled: false as const,
      record,
    });
  };

  const mainTable = (): readonly PairedMainCell[] => Object.freeze([...main.values()]);
  const secondaryTable = (): readonly PairedAttemptRecord[] => Object.freeze([...secondary]);

  const admissionOf = (rows: readonly PairedMainCell[]): PairedAdmission => {
    const perArm: Record<string, number> = {};
    const casesByArm = new Map<string, Set<string>>();
    for (const row of rows) {
      const set = casesByArm.get(row.armId) ?? new Set<string>();
      set.add(row.caseId);
      casesByArm.set(row.armId, set);
    }
    for (const snapshot of snapshots) {
      perArm[snapshot.armId] = casesByArm.get(snapshot.armId)?.size ?? 0;
    }
    let paired = 0;
    if (snapshots.length > 0 && rows.length > 0) {
      const first = casesByArm.get(snapshots[0]!.armId) ?? new Set<string>();
      for (const caseId of first) {
        if (snapshots.every((snapshot) => casesByArm.get(snapshot.armId)?.has(caseId) === true)) paired++;
      }
    }
    const admitted = snapshots.every((snapshot) => perArm[snapshot.armId]! >= minSamplesPerArm)
      && paired >= minSamplesPerArm;
    return Object.freeze({
      admitted,
      ...(admitted ? {} : { code: 'INSUFFICIENT_EVIDENCE' as const }),
      minSamplesPerArm,
      pairedSampleCount: paired,
      perArmSamples: Object.freeze(perArm),
      statisticalSufficiency: false as const,
      note: '每臂至少 20 个不同配对样本仅为准入，不构成统计充分证明',
    });
  };

  const summary = (): PairedSummary => {
    const rows = mainTable();
    const armSummaries: PairedArmSummary[] = snapshots.map((snapshot) => {
      const armRows = rows.filter((row) => row.armId === snapshot.armId);
      const samples = armRows.length;
      const successes = armRows.filter((row) => row.mainValue === 1).length;
      const technicalFailures = armRows.filter((row) => row.technicalFailure).length;
      const clinicalDegradations = armRows.filter((row) => row.clinicalDegradation).length;
      const rate = (count: number): number => (samples === 0 ? 0 : count / samples);
      return Object.freeze({
        armId: snapshot.armId,
        kind: snapshot.kind,
        snapshotDigest: snapshot.snapshotDigest,
        samples,
        mainSuccesses: successes,
        mainSuccessRate: rate(successes),
        technicalFailures,
        technicalFailureRate: rate(technicalFailures),
        clinicalDegradations,
        clinicalDegradationRate: rate(clinicalDegradations),
        attempts: secondary.filter((item) => item.armId === snapshot.armId).length,
      });
    });
    const admission = admissionOf(rows);
    return Object.freeze({
      arms: Object.freeze(armSummaries),
      pairedSampleCount: admission.pairedSampleCount,
      admission,
      statisticalSufficiency: false as const,
    });
  };

  return {
    applyAttempt,
    mainTable,
    secondaryTable,
    snapshots: () => snapshots,
    summary,
  };
}

/* ---------- 污染核对：任一命中整簇阻断 ---------- */

export interface ContaminationCluster {
  clusterId: string;
  /** 簇内样本 ID（若未单列 seenIds，则用样本 ID 与已知 seen 比对）。 */
  sampleIds?: readonly string[];
  seenIds?: readonly string[];
  /** 独立母本摘要。 */
  masterDigests?: readonly string[];
  independentMasterDigest?: string;
  authors?: readonly string[];
}

export interface ContaminationHit {
  clusterId: string;
  kind: 'SEEN_IDS' | 'MASTER_DIGEST' | 'AUTHOR_OVERLAP';
  overlapCount: number;
}

export interface ContaminationCheckResult {
  blocked: boolean;
  code: 'CLUSTER_CONTAMINATED_BLOCKED' | null;
  blockedClusters: readonly string[];
  hits: readonly ContaminationHit[];
  /** 未命中的整簇保留；命中簇整簇阻断，不按单样本剔除。 */
  retainedClusters: readonly ContaminationCluster[];
}

function intersectionCount(left: readonly string[] | undefined, right: ReadonlySet<string>): number {
  if (!left || left.length === 0) return 0;
  let count = 0;
  for (const item of left) if (right.has(item)) count++;
  return count;
}

/** 污染核对：三源（seen IDs、独立母本摘要、已知作者）必须显式给出，缺失不得按空集合放行；
 *  任一命中即整簇阻断。 */
export function checkClusterContamination(input: {
  clusters: readonly ContaminationCluster[];
  seenIds: readonly string[];
  knownMasterDigests: readonly string[];
  knownAuthors: readonly string[];
}): ContaminationCheckResult {
  if (!isPlainObject(input) || !Array.isArray(input.clusters)) invalid('clusters');
  for (const field of ['seenIds', 'knownMasterDigests', 'knownAuthors'] as const) {
    const source = input[field];
    if (!Array.isArray(source) || !source.every((item) => typeof item === 'string' && item.trim() !== '')) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', `污染核对缺少来源: ${field}`);
    }
  }
  const seen = new Set(input.seenIds);
  const digests = new Set(input.knownMasterDigests);
  const authors = new Set(input.knownAuthors);
  const hits: ContaminationHit[] = [];
  const blockedClusters: string[] = [];
  const retainedClusters: ContaminationCluster[] = [];
  for (const rawCluster of input.clusters) {
    if (!rawCluster || typeof rawCluster !== 'object' || Array.isArray(rawCluster)) invalid('cluster');
    const cluster = rawCluster as ContaminationCluster;
    if (typeof cluster.clusterId !== 'string' || cluster.clusterId.trim() === '') invalid('cluster');
    const clusterHits: ContaminationHit[] = [];
    const seenOverlap = Math.max(
      intersectionCount(cluster.seenIds, seen),
      intersectionCount(cluster.sampleIds, seen),
    );
    if (seenOverlap > 0) {
      clusterHits.push(Object.freeze({ clusterId: cluster.clusterId, kind: 'SEEN_IDS' as const, overlapCount: seenOverlap }));
    }
    const clusterDigests = [
      ...(cluster.masterDigests ?? []),
      ...(cluster.independentMasterDigest !== undefined ? [cluster.independentMasterDigest] : []),
    ];
    const digestOverlap = intersectionCount(clusterDigests, digests);
    if (digestOverlap > 0) {
      clusterHits.push(Object.freeze({ clusterId: cluster.clusterId, kind: 'MASTER_DIGEST' as const, overlapCount: digestOverlap }));
    }
    const authorOverlap = intersectionCount(cluster.authors, authors);
    if (authorOverlap > 0) {
      clusterHits.push(Object.freeze({ clusterId: cluster.clusterId, kind: 'AUTHOR_OVERLAP' as const, overlapCount: authorOverlap }));
    }
    if (clusterHits.length > 0) {
      blockedClusters.push(cluster.clusterId);
      hits.push(...clusterHits);
    } else {
      retainedClusters.push(cluster);
    }
  }
  const blocked = blockedClusters.length > 0;
  return Object.freeze({
    blocked,
    code: blocked ? 'CLUSTER_CONTAMINATED_BLOCKED' as const : null,
    blockedClusters: Object.freeze(blockedClusters),
    hits: Object.freeze(hits),
    retainedClusters: Object.freeze(retainedClusters),
  });
}

/** 需要直接抛出阻断码的调用方使用；任一命中整簇阻断。 */
export function assertClustersNotContaminated(input: {
  clusters: readonly ContaminationCluster[];
  seenIds: readonly string[];
  knownMasterDigests: readonly string[];
  knownAuthors: readonly string[];
}): ContaminationCheckResult {
  const result = checkClusterContamination(input);
  if (result.blocked) {
    throw new PlatformError('CLUSTER_CONTAMINATED_BLOCKED', `污染簇整簇阻断: ${result.blockedClusters.join(',')}`);
  }
  return result;
}

/* ---------- 敏感性分析：预先固定排除法/最差法/最优法 ---------- */

export interface SensitivityPair {
  caseId: string;
  clusterId: string;
  /** 主表结果（1 成功 / 0 失败）。 */
  treatment: number;
  control: number;
  technicalFailure?: boolean;
}

export interface SensitivityEstimate {
  method: 'exclude' | 'worst-case' | 'best-case';
  meanDifference: number | null;
  pairs: number;
}

export interface SensitivityResult {
  /** 预登记固化的方法顺序。 */
  preRegisteredMethods: readonly string[];
  estimates: Readonly<Record<'exclude' | 'worst-case' | 'best-case', SensitivityEstimate>>;
}

function normalizeSensitivityPlan(plan: unknown): string[] {
  const methods = Array.isArray(plan)
    ? plan
    : isPlainObject(plan) && Array.isArray(plan.methods) ? plan.methods : undefined;
  if (!methods) invalid('sensitivity plan');
  const normalized = methods.map((method) => String(method).trim().toLowerCase());
  for (const required of REQUIRED_SENSITIVITY_METHODS) {
    if (!normalized.includes(required)) invalid(`sensitivity plan missing ${required}`);
  }
  return normalized;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** 预设敏感性分析：排除法（剔除技术失败配对）、最差法（失败按对处理臂最不利）、
 *  最优法（失败按对处理臂最有利）；计划须预先包含三种方法。 */
export function sensitivityAnalysis(input: {
  pairs: readonly SensitivityPair[];
  plan: readonly string[] | { methods: readonly string[] };
}): SensitivityResult {
  if (!isPlainObject(input) || !Array.isArray(input.pairs)) invalid('pairs');
  const preRegisteredMethods = normalizeSensitivityPlan(input.plan);
  const pairs = input.pairs.map((rawPair) => {
    if (!rawPair || typeof rawPair !== 'object' || Array.isArray(rawPair)) invalid('pair');
    const pair = rawPair as SensitivityPair;
    if (typeof pair.treatment !== 'number' || !Number.isFinite(pair.treatment)
        || typeof pair.control !== 'number' || !Number.isFinite(pair.control)) invalid('pair');
    return pair;
  });
  const excludeValues = pairs.filter((pair) => pair.technicalFailure !== true)
    .map((pair) => pair.treatment - pair.control);
  const worstValues = pairs.map((pair) => pair.technicalFailure === true
    ? 0 - 1
    : pair.treatment - pair.control);
  const bestValues = pairs.map((pair) => pair.technicalFailure === true
    ? 1 - 0
    : pair.treatment - pair.control);
  const estimate = (method: SensitivityEstimate['method'], values: readonly number[]): SensitivityEstimate =>
    Object.freeze({ method, meanDifference: mean(values), pairs: values.length });
  return Object.freeze({
    preRegisteredMethods: Object.freeze(preRegisteredMethods),
    estimates: Object.freeze({
      exclude: estimate('exclude', excludeValues),
      'worst-case': estimate('worst-case', worstValues),
      'best-case': estimate('best-case', bestValues),
    }),
  });
}

/* ---------- 放行判定：工程净改善与临床意义分离 ---------- */

export interface EngineeringImprovementVerdict {
  status: 'ENGINEERING_IMPROVEMENT' | 'NO_ENGINEERING_IMPROVEMENT' | 'INSUFFICIENT_EVIDENCE';
  code?: 'INSUFFICIENT_EVIDENCE';
  engineeringImprovement: boolean;
  clinicalSignificance: false;
  label: string;
  lowerBound: number | null;
  clusters: number;
  minClusters: number;
  medicalStatReviewRequired: true;
  note: string;
}

/** 工程判据：簇数不足 INSUFFICIENT_EVIDENCE；单侧 95% 下界 > 0 只输出「工程净改善待医学统计复核」，
 *  恒 clinicalSignificance=false，不得写成临床意义。 */
export function engineeringImprovementVerdict(input: {
  lowerBound: number;
  clusters: number;
  minClusters: number;
}): EngineeringImprovementVerdict {
  if (!isPlainObject(input)) invalid('verdict input');
  const { lowerBound, clusters, minClusters } = input;
  if (typeof clusters !== 'number' || !Number.isInteger(clusters) || clusters < 0
      || typeof minClusters !== 'number' || !Number.isInteger(minClusters) || minClusters < 1) {
    invalid('clusters');
  }
  if (clusters < minClusters || typeof lowerBound !== 'number' || !Number.isFinite(lowerBound)) {
    return Object.freeze({
      status: 'INSUFFICIENT_EVIDENCE' as const,
      code: 'INSUFFICIENT_EVIDENCE' as const,
      engineeringImprovement: false as const,
      clinicalSignificance: false as const,
      label: ENGINEERING_INSUFFICIENT_LABEL,
      lowerBound: typeof lowerBound === 'number' && Number.isFinite(lowerBound) ? lowerBound : null,
      clusters,
      minClusters,
      medicalStatReviewRequired: true as const,
      note: '簇数不足或下界不可估，按证据不足阻断',
    });
  }
  const improved = lowerBound > 0;
  return Object.freeze({
    status: improved ? 'ENGINEERING_IMPROVEMENT' as const : 'NO_ENGINEERING_IMPROVEMENT' as const,
    engineeringImprovement: improved,
    clinicalSignificance: false as const,
    label: improved ? ENGINEERING_REVIEW_LABEL : ENGINEERING_NOT_IMPROVED_LABEL,
    lowerBound,
    clusters,
    minClusters,
    medicalStatReviewRequired: true as const,
    note: improved ? '仅代表工程净改善，待医学统计复核，不代表临床意义' : '未观察到工程净改善',
  });
}

export interface ClinicalSafetyGate {
  /** 临床关键错误新增数，必须为 0。 */
  newCriticalClinicalErrors: number;
  /** 旧场景是否退化；必须无退化。 */
  oldScenarioDegradation: boolean;
}

export interface ClinicalSignificanceVerdict {
  status: 'CLINICAL_SIGNIFICANCE_SUPPORTED' | 'CLINICAL_SIGNIFICANCE_UNDECIDED';
  code?: 'CLINICAL_SIGNIFICANCE_UNDECIDED';
  clinicalSignificance: boolean;
  reason: string;
  lowerBound: number | null;
  delta: number | null;
  safetyGatePassed: boolean;
}

/** 临床意义判据：未预登记 δ、下界 ≤ δ 或安全闸未过（临床关键错误新增非 0、旧场景退化）
 *  一律 CLINICAL_SIGNIFICANCE_UNDECIDED，不得由工程下界 > 0 推导。 */
export function clinicalSignificanceVerdict(input: {
  lowerBound: number;
  delta: number | null | undefined;
  safetyGate: ClinicalSafetyGate | null | undefined;
}): ClinicalSignificanceVerdict {
  if (!isPlainObject(input)) invalid('verdict input');
  const { lowerBound, delta, safetyGate } = input;
  const finiteLower = typeof lowerBound === 'number' && Number.isFinite(lowerBound) ? lowerBound : null;
  // S5/r2：δ 须为有限正数；未登记、非有限或 ≤0 一律按未预登记处理（不得充当临床阈值）。
  const finiteDelta = typeof delta === 'number' && Number.isFinite(delta) && delta > 0 ? delta : null;
  const safetyGatePassed = isPlainObject(safetyGate)
    && safetyGate.newCriticalClinicalErrors === 0
    && safetyGate.oldScenarioDegradation === false;
  const undecided = (reason: string): ClinicalSignificanceVerdict => Object.freeze({
    status: 'CLINICAL_SIGNIFICANCE_UNDECIDED' as const,
    code: 'CLINICAL_SIGNIFICANCE_UNDECIDED' as const,
    clinicalSignificance: false as const,
    reason,
    lowerBound: finiteLower,
    delta: finiteDelta,
    safetyGatePassed,
  });
  if (finiteDelta === null) return undecided('未预登记临床意义 δ');
  if (finiteLower === null) return undecided('下界不可估');
  if (!safetyGatePassed) return undecided('安全闸未过（临床关键错误新增须为 0 且旧场景无退化）');
  if (finiteLower <= finiteDelta) return undecided('单侧 95% 下界未超过预登记 δ');
  return Object.freeze({
    status: 'CLINICAL_SIGNIFICANCE_SUPPORTED' as const,
    clinicalSignificance: true as const,
    reason: '下界超过预登记 δ 且安全闸通过，仍须人类医学统计复核',
    lowerBound: finiteLower,
    delta: finiteDelta,
    safetyGatePassed: true,
  });
}
