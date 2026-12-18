/** TRN-01：角色 × 场景评测集纯内核。
 *
 *  只做判定，不读库、不写库、不调外部系统：
 *  - 每个角色 × 场景一套评测集，升档先过评测；
 *  - 可配对的盲测留出集，隔离评分母本只以引用（scoringKeyRef）存在，正文不进评测集；
 *  - 训练/开发看过的材料不得进入留出集；样本不足不升档。
 */

/** 一条评测用例；评分母本只留引用。 */
export interface EvaluationCase {
  caseId: string;
  roleId: string;
  scenarioId: string;
  /** 可配对的盲测用例 ID；留出用例必须成对。 */
  blindPairWith?: string;
  /** 隔离评分母本的外部引用，正文不进评测集。 */
  scoringKeyRef: string;
}

/** 一套角色 × 场景评测集；只有 LOCKED 后才能用于升档判定。 */
export interface EvaluationSet {
  setId: string;
  roleId: string;
  scenarioId: string;
  version: number;
  cases: readonly EvaluationCase[];
  /** 盲测留出用例，不得出现在训练/开发看过的材料里。 */
  holdoutCaseIds: readonly string[];
  status: 'DRAFT' | 'LOCKED';
}

/** 集合校验失败码，逐条对应一种集合不合法的情形。 */
export type EvaluationSetErrorCode =
  | 'EVALUATION_SET_INVALID'
  | 'EVALUATION_SET_EMPTY'
  | 'EVALUATION_SET_ROLE_SCENARIO_MISMATCH'
  | 'EVALUATION_SET_KEY_MISSING'
  | 'EVALUATION_SET_HOLDOUT_UNKNOWN'
  | 'EVALUATION_SET_BLIND_PAIR_INCOMPLETE'
  | 'EVALUATION_SET_HOLDOUT_LEAK';

/** 集合校验结论：合法或首个命中的失败码。 */
export type EvaluationSetValidation = { ok: true } | { ok: false; code: EvaluationSetErrorCode };

/** 单臂单用例的一次评测运行记录。 */
export interface EvaluationRun {
  setId: string;
  caseId: string;
  arm: 'treatment' | 'control';
  passed: boolean;
  score: number;
}

/** 升档判定结论；ok 为 true 才允许升档，passRate 保留 4 位小数。 */
export type PromotionVerdict =
  | { ok: true; passRate: number; samples: number }
  | {
      ok: false;
      code:
        | EvaluationSetErrorCode
        | 'ROLE_EVALUATION_INPUT_INVALID'
        | 'EVALUATION_RESULT_CONFLICT'
        | 'EVALUATION_EVIDENCE_REQUIRED'
        | 'EVALUATION_SET_NOT_LOCKED'
        | 'EVALUATION_LOW_SAMPLE'
        | 'EVALUATION_HOLDOUT_UNPAIRED'
        | 'EVALUATION_BELOW_THRESHOLD';
    };

/** 校验一套评测集：没有用例、用例角色/场景与集合不一致、缺评分母本引用、
 *  留出集引用不存在的用例、留出用例没有成对的盲测用例（或配对指向不存在的用例）、
 *  留出用例出现在训练/开发看过的材料里，各返回对应失败码；全过返回 { ok: true }。
 *
 *  @param set 待校验的评测集。
 *  @param input seenCaseIds：训练/开发看过的用例 ID 清单。
 *  @returns 冻结的校验结论。不抛异常。 */
export function validateEvaluationSet(
  set: EvaluationSet,
  input: { seenCaseIds: readonly string[] },
): EvaluationSetValidation {
  if (!Array.isArray(set?.cases) || !set.cases.length || !Array.isArray(set.holdoutCaseIds) ||
      !set.holdoutCaseIds.length) return { ok: false, code: 'EVALUATION_SET_EMPTY' };
  const validId = (id: unknown): id is string =>
    typeof id === 'string' && id.length > 0 && id.trim() === id && !id.includes('\0');
  if (![set.setId, set.roleId, set.scenarioId].every(validId) || !Array.isArray(input?.seenCaseIds) ||
      !input.seenCaseIds.every(validId) || !set.cases.every(c => validId(c?.caseId)) ||
      !set.holdoutCaseIds.every(validId)) return { ok: false, code: 'EVALUATION_SET_INVALID' };
  const byId = new Map<string, EvaluationCase>(set.cases.map(c => [c.caseId, c]));
  if (byId.size !== set.cases.length || new Set(set.holdoutCaseIds).size !== set.holdoutCaseIds.length) {
    return { ok: false, code: 'EVALUATION_SET_INVALID' };
  }
  if (set.cases.some((c) => c.roleId !== set.roleId || c.scenarioId !== set.scenarioId)) {
    return { ok: false, code: 'EVALUATION_SET_ROLE_SCENARIO_MISMATCH' };
  }
  // 入参可能来自 JSON：字段缺失时是 undefined，先判类型再判空白，不能直接调 trim。
  if (set.cases.some((c) => typeof c.scoringKeyRef !== 'string' || c.scoringKeyRef.trim() === '')) {
    return { ok: false, code: 'EVALUATION_SET_KEY_MISSING' };
  }
  if (set.holdoutCaseIds.some((caseId) => !byId.has(caseId))) {
    return { ok: false, code: 'EVALUATION_SET_HOLDOUT_UNKNOWN' };
  }
  // 留出可以与集合中的非留出用例配对。对侧若声明配对，必须回指，且不能复用同一对侧。
  const seen = new Set(input.seenCaseIds);
  const paired = new Set<string>();
  for (const id of set.holdoutCaseIds) {
    const pair = byId.get(id)?.blindPairWith;
    const peer = pair && byId.get(pair);
    if (!pair || !peer || pair === id || paired.has(pair) ||
        (peer.blindPairWith !== undefined && peer.blindPairWith !== id)) {
      return { ok: false, code: 'EVALUATION_SET_BLIND_PAIR_INCOMPLETE' };
    }
    paired.add(pair);
    if (seen.has(id)) return { ok: false, code: 'EVALUATION_SET_HOLDOUT_LEAK' };
  }
  return { ok: true };
}

type CheckedRuns =
  | { ok: true; runs: EvaluationRun[] }
  | { ok: false; code: 'ROLE_EVALUATION_INPUT_INVALID' | 'EVALUATION_RESULT_CONFLICT' };

/** 先隔离其他集合的记录。同臂同用例仅接受完全一致的重放，不让顺序决定结果。 */
function dedupeRuns(set: EvaluationSet, runs: readonly EvaluationRun[]): CheckedRuns {
  const ids = new Set(set.cases.map(c => c.caseId));
  const seen = new Map<string, EvaluationRun>();
  for (const run of runs) {
    if (!run || typeof run !== 'object') return { ok: false, code: 'ROLE_EVALUATION_INPUT_INVALID' };
    if (run.setId !== set.setId || !ids.has(run.caseId)) continue;
    if ((run.arm !== 'control' && run.arm !== 'treatment') ||
        typeof run.passed !== 'boolean' || !Number.isFinite(run.score)) {
      return { ok: false, code: 'ROLE_EVALUATION_INPUT_INVALID' };
    }
    const key = `${run.caseId}\u0000${run.arm}`;
    const previous = seen.get(key);
    if (previous && (run.passed !== previous.passed || run.score !== previous.score)) {
      return { ok: false, code: 'EVALUATION_RESULT_CONFLICT' };
    }
    seen.set(key, run);
  }
  return { ok: true, runs: [...seen.values()] };
}

/** 判定能否升档：集合未 LOCKED → NOT_LOCKED；去重后样本数不足 → LOW_SAMPLE；
 *  任一留出用例缺任一臂 → HOLDOUT_UNPAIRED；通过率低于阈值 → BELOW_THRESHOLD；
 *  否则通过并给出保留 4 位小数的通过率与样本数。
 *
 *  @param input 集合、运行记录、最低通过率与最少样本数。
 *  @returns 冻结的判定结论。不抛异常。 */
export function evaluatePromotion(input: {
  set: EvaluationSet;
  runs: readonly EvaluationRun[];
  minPassRate: number;
  minSamples: number;
  seenCaseIds?: readonly string[];
}): PromotionVerdict {
  const set = input?.set;
  if (set?.status !== 'LOCKED') {
    return freezeVerdict({ ok: false, code: 'EVALUATION_SET_NOT_LOCKED' });
  }
  if (!Number.isFinite(input.minPassRate) || input.minPassRate < 0 || input.minPassRate > 1 ||
      !Number.isSafeInteger(input.minSamples) || input.minSamples < 1 || !Array.isArray(input.runs)) {
    return freezeVerdict({ ok: false, code: 'ROLE_EVALUATION_INPUT_INVALID' });
  }
  const validation = validateEvaluationSet(set, { seenCaseIds: input.seenCaseIds ?? [] });
  if (!validation.ok) return freezeVerdict(validation);
  const checked = dedupeRuns(set, input.runs);
  if (!checked.ok) return freezeVerdict(checked);
  const runs = checked.runs;
  if (runs.length < input.minSamples) {
    return freezeVerdict({ ok: false, code: 'EVALUATION_LOW_SAMPLE' });
  }
  const armsByCase = new Map<string, Set<string>>();
  for (const run of runs) {
    const arms = armsByCase.get(run.caseId) ?? new Set<string>();
    arms.add(run.arm);
    armsByCase.set(run.caseId, arms);
  }
  const unpaired = set.holdoutCaseIds.some((caseId) => {
    const arms = armsByCase.get(caseId);
    return !arms || !arms.has('treatment') || !arms.has('control');
  });
  if (unpaired) return freezeVerdict({ ok: false, code: 'EVALUATION_HOLDOUT_UNPAIRED' });
  const passed = runs.filter((run) => run.passed).length;
  // 保持既有样本数与整体通过率，但对照臂、非留出样本不能抬高留出试验臂的准入成绩。
  const holdout = new Set(set.holdoutCaseIds);
  const treatmentPassed = runs.filter(r => holdout.has(r.caseId) && r.arm === 'treatment' && r.passed).length;
  const rawRate = passed / runs.length;
  if (rawRate < input.minPassRate || treatmentPassed / holdout.size < input.minPassRate) {
    return freezeVerdict({ ok: false, code: 'EVALUATION_BELOW_THRESHOLD' });
  }
  const passRate = Math.round(rawRate * 10000) / 10000;
  return freezeVerdict({ ok: true, passRate, samples: runs.length });
}

/** 递归冻结对象及其所有子对象。 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** 冻结一份升档判定结论后返回。 */
function freezeVerdict(verdict: PromotionVerdict): PromotionVerdict {
  return deepFreeze(verdict);
}
