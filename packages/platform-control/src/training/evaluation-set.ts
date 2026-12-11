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
  const caseIds = new Set(set.cases.map((evaluationCase) => evaluationCase.caseId));
  if (set.cases.length === 0) return { ok: false, code: 'EVALUATION_SET_EMPTY' };
  if (set.cases.some((c) => c.roleId !== set.roleId || c.scenarioId !== set.scenarioId)) {
    return { ok: false, code: 'EVALUATION_SET_ROLE_SCENARIO_MISMATCH' };
  }
  // 入参可能来自 JSON：字段缺失时是 undefined，先判类型再判空白，不能直接调 trim。
  if (set.cases.some((c) => typeof c.scoringKeyRef !== 'string' || c.scoringKeyRef.trim() === '')) {
    return { ok: false, code: 'EVALUATION_SET_KEY_MISSING' };
  }
  if (set.holdoutCaseIds.some((caseId) => !caseIds.has(caseId))) {
    return { ok: false, code: 'EVALUATION_SET_HOLDOUT_UNKNOWN' };
  }
  const holdoutCases = set.cases.filter((c) => set.holdoutCaseIds.includes(c.caseId));
  const pairIncomplete = holdoutCases.some(
    (c) =>
      typeof c.blindPairWith !== 'string' || c.blindPairWith.trim() === '' || !caseIds.has(c.blindPairWith),
  );
  if (pairIncomplete) return { ok: false, code: 'EVALUATION_SET_BLIND_PAIR_INCOMPLETE' };
  const seen = new Set(input.seenCaseIds);
  if (set.holdoutCaseIds.some((caseId) => seen.has(caseId))) {
    return { ok: false, code: 'EVALUATION_SET_HOLDOUT_LEAK' };
  }
  return { ok: true };
}

/** 取属于该集合的运行，按（用例、臂）去重：重复运行只算第一次。 */
function dedupeRuns(set: EvaluationSet, runs: readonly EvaluationRun[]): EvaluationRun[] {
  const caseIds = new Set(set.cases.map((c) => c.caseId));
  const seen = new Set<string>();
  const unique: EvaluationRun[] = [];
  for (const run of runs) {
    if (run.setId !== set.setId || !caseIds.has(run.caseId)) continue;
    const key = `${run.caseId}\u0000${run.arm}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(run);
  }
  return unique;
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
}): PromotionVerdict {
  const { set } = input;
  if (set.status !== 'LOCKED') {
    return freezeVerdict({ ok: false, code: 'EVALUATION_SET_NOT_LOCKED' });
  }
  const runs = dedupeRuns(set, input.runs);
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
  const passRate = Math.round((passed / runs.length) * 10000) / 10000;
  if (passRate < input.minPassRate) {
    return freezeVerdict({ ok: false, code: 'EVALUATION_BELOW_THRESHOLD' });
  }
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
