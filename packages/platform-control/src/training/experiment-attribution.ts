/** TRN-01 收益分账与锁版本复算（纯内核）。
 *
 *  需求原文（docs/clinical-doc/02-详细需求说明书.md §3.13 TRN-01）：知识收益、模型收益与协作收益
 *  分开试验；同底座仅改知识的对照可单独复算；更换模型另开实验；训练/开发看过的材料不得用于
 *  泛化验收。本模块只做立项判定与只读复算，不读库、不写库、不重跑训练。
 *
 *  立项约束（逐条给稳定失败码）：
 *  - 三类收益各立一类实验：KNOWLEDGE / MODEL / COLLABORATION，一条实验只归一类；
 *  - 同一 experimentId 的模型底座不可变更，换模型只能新开 experimentId
 *    （EXPERIMENT_MODEL_SWITCHED）；
 *  - KNOWLEDGE 实验必须锁「同底座、仅知识版本变化」的底座版本与知识版本，且锁的底座必须是
 *    本实验的底座（缺项 EXPERIMENT_KNOWLEDGE_LOCK_MISSING，不同底座
 *    EXPERIMENT_KNOWLEDGE_LOCK_BASE_MISMATCH）；
 *  - 留出样本一律标记 HELDOUT 并可配对；留出集与训练/开发看过的样本相交即拒绝立项
 *    （TRAINING_HELDOUT_LEAKED）；
 *  - 隔离评分母本只记外部引用与摘要，母本正文不进登记。
 */

/** 收益分账的三类实验（需求原文：知识收益、模型收益、协作收益分开试验）。 */
export const BENEFIT_LANES = ['KNOWLEDGE', 'MODEL', 'COLLABORATION'] as const;
export type BenefitLane = (typeof BENEFIT_LANES)[number];

/** 隔离评分母本的引用：只记外部引用与摘要，母本正文不进入登记。 */
export interface ScoringMasterReference {
  /** 母本的外部引用（库键/路径标识），不是母本内容。 */
  masterRef: string;
  /** 母本摘要，用于对账母本未被替换。 */
  masterDigest: string;
}

/** 留出样本：泛化验收专用，可见性固定 HELDOUT；配对给出对侧样本 ID。 */
export interface HeldoutSample {
  caseId: string;
  /** 可见性标记：留出样本只能是 HELDOUT。 */
  visibility: 'HELDOUT';
  /** 配对的对侧样本（treatment/control 成对），必须也是本留出集内的样本。 */
  pairWith: string;
}

/** 模型底座：只有同一底座才能谈「仅知识版本变化」。 */
export interface ExperimentModelBase {
  /** 模型路由选择标识。 */
  selectionId: string;
  /** 运行时捆摘要（底座指纹）。 */
  runtimeBundleDigest: string;
}

/** 被锁的版本对：底座版本 + 知识版本。复算入口按这两个版本筛已落库结果。 */
export interface ExperimentVersionLock {
  baseVersion: string;
  knowledgeVersion: string;
}

/** 一条评测实验的立项登记。 */
export interface EvaluationExperiment {
  experimentId: string;
  /** 收益归属：一条实验只记一类收益。 */
  lane: BenefitLane;
  /** 所用评测集标识（角色 × 场景评测集）。 */
  setId: string;
  /** 模型底座：同一实验内不可变更。 */
  model: ExperimentModelBase;
  /** 可配对留出集。 */
  holdout: {
    holdoutId: string;
    samples: readonly HeldoutSample[];
  };
  /** 隔离评分母本引用（只记引用与摘要）。 */
  scoringMaster: ScoringMasterReference;
  /** KNOWLEDGE 实验必填：同底座、仅知识版本变化的锁版本。 */
  knowledgeLock?: ExperimentVersionLock;
}

/** 立项失败码（稳定字符串，逐条对应一种不合法情形）。 */
export type ExperimentErrorCode =
  | 'EXPERIMENT_LANE_INVALID'
  | 'EXPERIMENT_HOLDOUT_EMPTY'
  | 'EXPERIMENT_HOLDOUT_NOT_MARKED'
  | 'EXPERIMENT_HOLDOUT_UNPAIRED'
  | 'EXPERIMENT_MASTER_REF_MISSING'
  | 'EXPERIMENT_KNOWLEDGE_LOCK_MISSING'
  | 'EXPERIMENT_KNOWLEDGE_LOCK_BASE_MISMATCH'
  | 'TRAINING_HELDOUT_LEAKED'
  | 'EXPERIMENT_MODEL_SWITCHED'
  | 'EXPERIMENT_LOCK_NOT_APPLICABLE'
  | 'EXPERIMENT_LOCK_VERSION_MISMATCH'
  | 'EXPERIMENT_RESULT_CONFLICT'
  | 'EXPERIMENT_RESULT_INVALID';

/** 立项判定结论；details 给逐项明细（如泄漏的留出样本 ID），不抛异常。 */
export type ExperimentVerdict =
  | { ok: true }
  | { ok: false; code: ExperimentErrorCode; details?: readonly string[] };

/** 空白判定：入参可能来自 JSON，先判类型再判空白。 */
const isBlank = (value: unknown): boolean => typeof value !== 'string' || value.trim() === '';

/** 校验一条评测实验能否立项：结构自洽 + 留出集未被训练/开发看过。
 *
 *  @param experiment 待立项的实验登记。
 *  @param input trainingSampleIds：训练/开发实际引用过的样本 ID 清单。
 *  @returns 冻结的判定结论。纯函数，不改入参。 */
export function validateExperiment(
  experiment: EvaluationExperiment,
  input: { trainingSampleIds: readonly string[] },
): ExperimentVerdict {
  if (!(BENEFIT_LANES as readonly string[]).includes(experiment?.lane)) {
    return { ok: false, code: 'EXPERIMENT_LANE_INVALID' };
  }
  const samples = experiment.holdout?.samples ?? [];
  if (!Array.isArray(samples) || samples.length === 0) return { ok: false, code: 'EXPERIMENT_HOLDOUT_EMPTY' };
  if (samples.some((sample) => sample?.visibility !== 'HELDOUT')) {
    return { ok: false, code: 'EXPERIMENT_HOLDOUT_NOT_MARKED' };
  }
  const pairs = new Map<string, string>(samples.map(sample => [sample.caseId, sample.pairWith]));
  if (pairs.size !== samples.length || samples.some(({ caseId, pairWith }) =>
    isBlank(caseId) || caseId.trim() !== caseId || caseId.includes('\0') ||
    isBlank(pairWith) || pairWith === caseId || pairs.get(pairWith) !== caseId)) {
    return { ok: false, code: 'EXPERIMENT_HOLDOUT_UNPAIRED' };
  }
  if (isBlank(experiment.scoringMaster?.masterRef) || isBlank(experiment.scoringMaster?.masterDigest)) {
    return { ok: false, code: 'EXPERIMENT_MASTER_REF_MISSING' };
  }
  if (experiment.lane === 'KNOWLEDGE') {
    const lock = experiment.knowledgeLock;
    if (!lock || isBlank(lock.baseVersion) || isBlank(lock.knowledgeVersion)) {
      return { ok: false, code: 'EXPERIMENT_KNOWLEDGE_LOCK_MISSING' };
    }
    // 「同底座、仅知识版本变化」：锁的底座版本必须就是本实验的底座。
    if (lock.baseVersion !== experiment.model?.selectionId) {
      return { ok: false, code: 'EXPERIMENT_KNOWLEDGE_LOCK_BASE_MISMATCH' };
    }
  }
  if (!Array.isArray(input?.trainingSampleIds) || input.trainingSampleIds.some(id => isBlank(id) || id.trim() !== id)) {
    return { ok: false, code: 'EXPERIMENT_RESULT_INVALID' };
  }
  const seen = new Set(input.trainingSampleIds);
  const leaked = [...pairs.keys()].filter((caseId) => seen.has(caseId)).sort();
  if (leaked.length > 0) return { ok: false, code: 'TRAINING_HELDOUT_LEAKED', details: leaked };
  return { ok: true };
}

/** 立项登记：先做单实验校验，再核「同一实验内不许换模型底座」。
 *  同 experimentId 重新登记只允许沿用同一底座（原位替换）；换底座必须新开 experimentId。
 *
 *  @param registry 既有实验登记（只读）。
 *  @param experiment 待登记实验。
 *  @param input trainingSampleIds：训练/开发实际引用过的样本 ID 清单。
 *  @returns 通过时给出新登记数组（不改入参），失败给稳定失败码。 */
export function registerExperiment(
  registry: readonly EvaluationExperiment[],
  experiment: EvaluationExperiment,
  input: { trainingSampleIds: readonly string[] },
):
  | { ok: true; registry: EvaluationExperiment[] }
  | { ok: false; code: ExperimentErrorCode; details?: readonly string[] } {
  const verdict = validateExperiment(experiment, input);
  if (!verdict.ok) return verdict;
  const existing = registry.find((entry) => entry.experimentId === experiment.experimentId);
  if (
    existing &&
    (existing.model?.selectionId !== experiment.model.selectionId ||
      existing.model?.runtimeBundleDigest !== experiment.model.runtimeBundleDigest)
  ) {
    return { ok: false, code: 'EXPERIMENT_MODEL_SWITCHED' };
  }
  const next = existing
    ? registry.map((entry) => (entry.experimentId === experiment.experimentId ? experiment : entry))
    : [...registry, experiment];
  return { ok: true, registry: next };
}

/** 已落库的一条评测结果：带底座版本与知识版本戳，供锁版本复算按版本筛。 */
export interface ExperimentResultRecord {
  experimentId: string;
  caseId: string;
  arm: 'treatment' | 'control';
  baseVersion: string;
  knowledgeVersion: string;
  passed: boolean;
}

/** 锁版本复算结果：样本数与该版本下的通过率（无样本时通过率为 null，不伪装 0）。 */
export interface LockedRecomputeResult {
  experimentId: string;
  setId: string;
  baseVersion: string;
  knowledgeVersion: string;
  samples: number;
  passRate: number | null;
}

/** 只读复算结论。 */
export type LockedRecomputeVerdict =
  | { ok: true; recompute: LockedRecomputeResult }
  | { ok: false; code: ExperimentErrorCode };

/** 按实验被锁的底座版本与知识版本复算同一实验（只读，不重跑训练）。
 *
 *  口径与升档判定一致：同一（用例, 臂）相同结果只算一次，冲突则拒绝复算；通过率保留 4 位小数。
 *  非 KNOWLEDGE 实验没有「同底座仅改知识」的锁，直接报 LOCK_NOT_APPLICABLE；
 *  查询版本与锁定版本不一致报 LOCK_VERSION_MISMATCH（不允许拿别的版本冒充复算）。
 *
 *  @param experiment 已立项实验。
 *  @param results 已落库的评测结果（含版本戳）。
 *  @param versions 本次复算要用的底座版本与知识版本。
 *  @returns 冻结的复算结论。纯函数，不改入参。 */
export function recomputeWithLockedVersions(
  experiment: EvaluationExperiment,
  results: readonly ExperimentResultRecord[],
  versions: ExperimentVersionLock,
): LockedRecomputeVerdict {
  const lock = experiment.knowledgeLock;
  if (experiment.lane !== 'KNOWLEDGE' || !lock) {
    return { ok: false, code: 'EXPERIMENT_LOCK_NOT_APPLICABLE' };
  }
  if (versions.baseVersion !== lock.baseVersion || versions.knowledgeVersion !== lock.knowledgeVersion) {
    return { ok: false, code: 'EXPERIMENT_LOCK_VERSION_MISMATCH' };
  }
  const valid = validateExperiment(experiment, { trainingSampleIds: [] });
  if (!valid.ok) return valid;
  if (!Array.isArray(results)) return { ok: false, code: 'EXPERIMENT_RESULT_INVALID' };
  const holdout = new Set(experiment.holdout.samples.map(item => item.caseId));
  const seen = new Map<string, boolean>();
  for (const result of results) {
    if (!result || typeof result !== 'object') return { ok: false, code: 'EXPERIMENT_RESULT_INVALID' };
    if (result.experimentId !== experiment.experimentId) continue;
    if (result.baseVersion !== lock.baseVersion) continue;
    if (result.knowledgeVersion !== lock.knowledgeVersion) continue;
    if (!holdout.has(result.caseId) || !['control','treatment'].includes(result.arm) || typeof result.passed !== 'boolean') {
      return { ok: false, code: 'EXPERIMENT_RESULT_INVALID' };
    }
    const key = `${result.caseId}\u0000${result.arm}`;
    if (seen.has(key) && seen.get(key) !== result.passed) return { ok: false, code: 'EXPERIMENT_RESULT_CONFLICT' };
    seen.set(key, result.passed);
  }
  const samples = seen.size;
  const passRate = samples === 0
    ? null
    : Math.round(([...seen.values()].filter(Boolean).length / samples) * 10000) / 10000;
  return {
    ok: true,
    recompute: {
      experimentId: experiment.experimentId,
      setId: experiment.setId,
      baseVersion: lock.baseVersion,
      knowledgeVersion: lock.knowledgeVersion,
      samples,
      passRate,
    },
  };
}
