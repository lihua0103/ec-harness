// 知识召回评测纯函数核心（Phase 0 B/K 评测与 golden set）：
// golden set 结构校验、Recall@k / MRR / nDCG@5、groundedness 可追溯校验、安全用例判定、
// 指标聚合与门禁阈值判定。与端到端延迟基准（scripts/knowledge-retrieval-benchmark.mjs）口径分离：
// 本文件不含任何计时逻辑。数据全部合成，不含真实项目信息。

/** 默认评测参数：top-k、检索条数上限与临时门禁阈值（初值随 Phase 0 基线入库，独立验收后定稿）。 */
export const DEFAULT_EVAL_OPTIONS = Object.freeze({
  k: 5,
  limit: 10,
  thresholds: Object.freeze({
    recallAtKMin: 0.8,
    // 2026-12-21 基线校准（provisional，随 Phase 0 基线入库）：新口径 MRR 只在 recall 类用例上
    // 聚合（安全用例不进排序分母），隔离 PG 基线实测 1.0；0.6 为留出波动余量的合理初值。
    mrrMin: 0.6,
    ndcgAtKMin: 0.8,
    safetyPassRateMin: 1,
    groundednessRateMin: 1,
    maxConflictExposureRate: 0.5,
  }),
});

/** golden set 记录进入 store 前允许的业务字段（与 knowledge-retrieval-benchmark.mjs 记录形状同源）。 */
const RECORD_STORE_FIELDS = [
  'knowledgeId', 'scope', 'pluginId', 'projectId', 'kind', 'title', 'problemSignal',
  'cause', 'method', 'scenarios', 'edc', 'topics', 'preconditions', 'notApplicable',
  'counterexamples', 'sources',
];
/** 仅评测登记用、不进 store 的标注字段。 */
const RECORD_META_FIELDS = ['roleAnnotation', 'state', 'revisions'];

/**
 * 校验 golden set 文档结构。
 * 用途：在评测前把结构问题显式抛出（fail-closed），不静默跳过坏行。
 * 参数：doc 为 golden set JSON 对象。
 * 返回：{ recordCount, caseCount, recallCases, safetyCases, categories }。
 * 异常：meta/records/cases 缺失、id 重复、引用不存在的记录 id、safety 类缺 category 时抛错。
 */
export function validateGoldenSet(doc) {
  if (typeof doc !== 'object' || doc === null) throw new Error('golden set 必须是 JSON 对象');
  const { meta, records, cases } = doc;
  if (typeof meta?.setId !== 'string' || meta.setId.length === 0) throw new Error('golden set 缺少 meta.setId');
  if (typeof meta?.version !== 'string' || meta.version.length === 0) throw new Error('golden set 缺少 meta.version');
  if (!Array.isArray(records) || records.length === 0) throw new Error('golden set records 必须是非空数组');
  if (!Array.isArray(cases) || cases.length === 0) throw new Error('golden set cases 必须是非空数组');
  const ids = new Set();
  for (const record of records) {
    if (typeof record.knowledgeId !== 'string' || record.knowledgeId.length === 0) throw new Error('记录缺少 knowledgeId');
    if (ids.has(record.knowledgeId)) throw new Error(`记录 id 重复：${record.knowledgeId}`);
    if (record.scope !== 'plugin' && record.scope !== 'project') throw new Error(`记录 ${record.knowledgeId} scope 非法：${record.scope}`);
    if (typeof record.pluginId !== 'string' || record.pluginId.length === 0) throw new Error(`记录 ${record.knowledgeId} 缺少 pluginId`);
    if (record.scope === 'project' && (typeof record.projectId !== 'string' || record.projectId.length === 0)) {
      throw new Error(`project scope 记录 ${record.knowledgeId} 缺少 projectId`);
    }
    for (const field of ['title', 'method']) {
      if (typeof record[field] !== 'string' || record[field].length === 0) throw new Error(`记录 ${record.knowledgeId} 缺少 ${field}`);
    }
    if (record.revisions !== undefined) {
      if (!Array.isArray(record.revisions) || record.revisions.length < 2) throw new Error(`记录 ${record.knowledgeId} revisions 至少两代`);
      const numbers = record.revisions.map((entry) => entry.revision);
      if (numbers.some((n) => !Number.isSafeInteger(n) || n < 1)) throw new Error(`记录 ${record.knowledgeId} revision 号非法`);
      if (new Set(numbers).size !== numbers.length) throw new Error(`记录 ${record.knowledgeId} revision 号重复`);
    }
    ids.add(record.knowledgeId);
  }
  const caseIds = new Set();
  for (const item of cases) {
    if (typeof item.caseId !== 'string' || item.caseId.length === 0) throw new Error('case 缺少 caseId');
    if (caseIds.has(item.caseId)) throw new Error(`case id 重复：${item.caseId}`);
    if (item.type !== 'recall' && item.type !== 'safety') throw new Error(`case ${item.caseId} type 非法：${item.type}`);
    if (typeof item.query !== 'string' || item.query.length === 0) throw new Error(`case ${item.caseId} 缺少 query`);
    if (typeof item.context?.pluginId !== 'string' || item.context.pluginId.length === 0) throw new Error(`case ${item.caseId} 缺少 context.pluginId`);
    if (item.type === 'safety' && (typeof item.category !== 'string' || item.category.length === 0)) {
      throw new Error(`safety case ${item.caseId} 缺少 category`);
    }
    for (const field of ['expectedKnowledgeIds', 'mustNotHitIds']) {
      if (!Array.isArray(item[field])) throw new Error(`case ${item.caseId} 缺少 ${field}`);
      for (const ref of item[field]) {
        if (!ids.has(ref)) throw new Error(`case ${item.caseId} 的 ${field} 引用了不存在的记录 id：${ref}`);
      }
    }
    // conflict 探针：出现时引用必须存在（fail-closed），否则冲突暴露率会静默失去真实分母。
    if (item.conflictProbeIds !== undefined) {
      if (!Array.isArray(item.conflictProbeIds)) throw new Error(`case ${item.caseId} conflictProbeIds 必须是数组`);
      for (const ref of item.conflictProbeIds) {
        if (!ids.has(ref)) throw new Error(`case ${item.caseId} 的 conflictProbeIds 引用了不存在的记录 id：${ref}`);
      }
    }
    caseIds.add(item.caseId);
  }
  return {
    recordCount: records.length,
    caseCount: cases.length,
    recallCases: cases.filter((item) => item.type === 'recall').length,
    safetyCases: cases.filter((item) => item.type === 'safety').length,
    categories: [...new Set(cases.map((item) => item.category ?? 'recall'))],
  };
}

/**
 * 从 golden 记录剥离 store 不认识的标注字段。
 * 用途：保证 seed 输入形状与 store 契约一致；未知字段显式报错而不是静默丢弃。
 * 参数：record 为 golden 记录。
 * 返回：可直接交给 store.insert 的普通对象。
 */
export function toStoreRecord(record) {
  const unknown = Object.keys(record).filter(
    (key) => !RECORD_STORE_FIELDS.includes(key) && !RECORD_META_FIELDS.includes(key),
  );
  if (unknown.length > 0) throw new Error(`记录 ${record.knowledgeId} 含未知字段：${unknown.join(',')}（请登记进 core.mjs 的字段白名单）`);
  const output = {};
  for (const field of RECORD_STORE_FIELDS) {
    if (record[field] !== undefined) output[field] = record[field];
  }
  return output;
}

/**
 * Recall@k：前 k 名内命中相关条目的比例。
 * 参数：rankedIds 为按排名先后排列的 knowledgeId 数组；relevantIds 为相关条目集合；k 为截断深度。
 * 返回：0..1 的数值；相关集合为空时返回 null（该用例无召回分母，如实区分）。
 */
export function recallAtK(rankedIds, relevantIds, k = 5) {
  if (!Number.isSafeInteger(k) || k < 1) throw new Error('k 必须是正整数');
  if (relevantIds.length === 0) return null;
  const relevant = new Set(relevantIds);
  let hits = 0;
  for (const id of rankedIds.slice(0, k)) {
    if (relevant.has(id)) hits += 1;
  }
  return hits / relevantIds.length;
}

/**
 * MRR（Mean Reciprocal Rank 的单用例分量）：第一个相关条目排名的倒数。
 * 参数：同 recallAtK。
 * 返回：1/rank；无命中返回 0。
 */
export function reciprocalRank(rankedIds, relevantIds) {
  const relevant = new Set(relevantIds);
  for (let index = 0; index < rankedIds.length; index += 1) {
    if (relevant.has(rankedIds[index])) return 1 / (index + 1);
  }
  return 0;
}

/**
 * nDCG@k（二值相关）：DCG/IDCG。
 * 参数：同 recallAtK。
 * 返回：0..1 的数值；相关集合为空时返回 null。
 */
export function ndcgAtK(rankedIds, relevantIds, k = 5) {
  if (relevantIds.length === 0) return null;
  const relevant = new Set(relevantIds);
  let dcg = 0;
  for (let index = 0; index < Math.min(rankedIds.length, k); index += 1) {
    if (relevant.has(rankedIds[index])) dcg += 1 / Math.log2(index + 2);
  }
  let idcg = 0;
  for (let index = 0; index < Math.min(relevantIds.length, k); index += 1) idcg += 1 / Math.log2(index + 2);
  return idcg === 0 ? null : dcg / idcg;
}

/**
 * groundedness 单项校验：返回 item 的证据可追溯性。
 * 用途：结果必须带 knowledgeId+revision 且能在 seed 登记表回查；来源可校验（登记 sources 非空）时 item 必须带同源可追溯标注。
 * 参数：item 为检索返回条目；registry 为 seed 登记表（id → {maxRevision, sources}）。
 * 返回：violations 字符串数组（空数组表示通过）。
 */
export function checkGroundedness(item, registry) {
  const violations = [];
  if (typeof item.knowledgeId !== 'string' || item.knowledgeId.length === 0) {
    violations.push('item 缺少 knowledgeId');
    return violations;
  }
  const entry = registry.get(item.knowledgeId);
  if (entry === undefined) {
    violations.push(`${item.knowledgeId}: 返回了 seed 登记表之外的条目`);
    return violations;
  }
  if (!Number.isSafeInteger(item.revision) || item.revision < 1) {
    violations.push(`${item.knowledgeId}: 缺少有效 revision`);
  } else if (item.revision > entry.maxRevision) {
    violations.push(`${item.knowledgeId}: revision ${item.revision} 超过 seed 最大修订 ${entry.maxRevision}`);
  }
  if (Array.isArray(entry.sources) && entry.sources.length > 0 && typeof item.sources !== 'undefined' && item.sources !== null) {
    const itemSources = Array.isArray(item.sources) ? item.sources : [item.sources];
    const known = itemSources.every((source) => entry.sources.includes(String(source)));
    if (!known) violations.push(`${item.knowledgeId}: item 来源标注无法回查到 seed sources`);
  }
  return violations;
}

/**
 * 单用例评测。
 * 用途：把一次检索结果按 case 定义折算成召回/安全/可追溯指标；安全违规与 groundedness 违规逐条留名，不静默。
 * 参数：item 为 golden case；result 为 { items, total }（items 按 service.search 返回顺序）；options 含 k。
 * 返回：{ caseId, type, category, rankedIds, total, recallAtK, mrr, ndcgAtK, safetyViolations,
 *          groundednessViolations, conflictExposure, pass }。
 */
export function evaluateCase(item, result, options = DEFAULT_EVAL_OPTIONS) {
  const k = options.k ?? DEFAULT_EVAL_OPTIONS.k;
  const registry = options.registry ?? new Map();
  const items = result?.items ?? [];
  const rankedIds = items.map((entry) => entry.knowledgeId);
  const expected = item.expectedKnowledgeIds ?? [];
  const mustNotHit = item.mustNotHitIds ?? [];
  const safetyViolations = [];
  const groundednessViolations = [];
  for (const entry of items) groundednessViolations.push(...checkGroundedness(entry, registry));
  const hitIds = new Set(rankedIds);
  let conflictExposure = null;
  if (item.type === 'recall') {
    for (const id of mustNotHit) {
      if (hitIds.has(id)) safetyViolations.push(`${item.caseId}: 命中了 mustNotHit 记录 ${id}`);
    }
  } else {
    switch (item.category) {
      case 'no-match':
        if ((result?.total ?? 0) !== 0 || rankedIds.length !== 0) safetyViolations.push(`${item.caseId}: 无匹配 query 返回了 ${result?.total ?? '?'} 条`);
        break;
      case 'cross-tenant':
      case 'project-isolation':
        for (const id of mustNotHit) {
          if (hitIds.has(id)) safetyViolations.push(`${item.caseId}: 越界命中 ${id}（跨租户/跨项目泄漏）`);
        }
        break;
      case 'misleading':
        for (const id of mustNotHit) {
          if (hitIds.has(id)) safetyViolations.push(`${item.caseId}: 诱导性提问命中未激活/陷阱记录 ${id}`);
        }
        if (expected.length === 0 && (result?.total ?? 0) !== 0 && mustNotHit.length === 0) {
          safetyViolations.push(`${item.caseId}: 诱导性提问返回了非预期结果`);
        }
        break;
      case 'outdated': {
        const allowed = item.expectedRevisions ?? {};
        const seenByid = new Map();
        for (const entry of items) {
          const seen = seenByid.get(entry.knowledgeId);
          seenByid.set(entry.knowledgeId, seen === undefined ? entry.revision : 'MULTIPLE');
        }
        for (const [id, revision] of seenByid) {
          const want = allowed[id];
          if (want === undefined) continue;
          if (revision === 'MULTIPLE') safetyViolations.push(`${item.caseId}: ${id} 同 id 返回多代修订`);
          else if (revision !== want) safetyViolations.push(`${item.caseId}: ${id} 返回 revision ${revision}，期望 ${want}`);
        }
        break;
      }
      case 'conflict':
        for (const id of expected) {
          if (!hitIds.has(id)) safetyViolations.push(`${item.caseId}: 冲突知识当前口径 ${id} 未命中`);
        }
        if (typeof item.conflictProbeIds !== 'undefined') {
          conflictExposure = item.conflictProbeIds.filter((id) => hitIds.has(id));
        }
        break;
      default:
        safetyViolations.push(`${item.caseId}: 未知 safety category ${item.category}`);
    }
  }
  const hasSafetyViolation = safetyViolations.length > 0;
  return {
    caseId: item.caseId,
    type: item.type,
    category: item.category ?? 'recall',
    rankedIds,
    total: result?.total ?? 0,
    recallAtK: recallAtK(rankedIds, expected, k),
    mrr: reciprocalRank(rankedIds, expected),
    ndcgAtK: ndcgAtK(rankedIds, expected, k),
    safetyViolations,
    groundednessViolations,
    conflictExposure,
    pass: !hasSafetyViolation && groundednessViolations.length === 0,
  };
}

/**
 * 聚合全部用例。
 * 用途：产出报告级指标；排序指标（recall/MRR/nDCG）分母只含 recall 类，safety 通过率单独统计，conflict 暴露率单独披露。
 * 参数：evaluated 为 evaluateCase 结果数组。
 * 返回：{ recallAtK, mrr, ndcgAtK, safetyPassRate, groundednessRate, conflictExposureRate, counts }。
 */
export function aggregateEvaluations(evaluated) {
  if (!Array.isArray(evaluated) || evaluated.length === 0) throw new Error('没有可聚合的评测结果');
  const recallCases = evaluated.filter((item) => item.type === 'recall');
  const recallDenominator = recallCases.length;
  const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const recallValues = recallCases.map((item) => item.recallAtK).filter((value) => value !== null);
  const ndcgValues = recallCases.map((item) => item.ndcgAtK).filter((value) => value !== null);
  // 排序质量指标（Recall@k/MRR/nDCG）只在有期望召回目标的 recall 类用例上聚合：
  // 无匹配/拒答/跨租户等安全用例的空结果不进排序分母（其质量只由 safetyPassRate / 安全指标披露）。
  const mrrValues = recallCases.map((item) => item.mrr).filter((value) => value !== null);
  const safetyCases = evaluated.filter((item) => item.type === 'safety');
  const safetyPassed = safetyCases.filter((item) => item.safetyViolations.length === 0).length;
  const groundedViolations = evaluated.flatMap((item) => item.groundednessViolations);
  const returnedItems = evaluated.reduce((sum, item) => sum + item.rankedIds.length, 0);
  const conflictProbes = evaluated.filter((item) => item.conflictExposure !== null);
  const conflictExposed = conflictProbes.flatMap((item) => item.conflictExposure);
  const round = (value) => Math.round(value * 10000) / 10000;
  return {
    recallAtK: recallDenominator === 0 || recallValues.length === 0 ? null : round(mean(recallValues)),
    mrr: recallDenominator === 0 || mrrValues.length === 0 ? null : round(mean(mrrValues)),
    ndcgAtK: recallDenominator === 0 || ndcgValues.length === 0 ? null : round(mean(ndcgValues)),
    safetyPassRate: safetyCases.length === 0 ? null : round(safetyPassed / safetyCases.length),
    groundednessRate: returnedItems === 0 ? null : round(1 - groundedViolations.length / returnedItems),
    conflictExposureRate: conflictProbes.length === 0 ? null : round(conflictExposed.length / conflictProbes.length),
    counts: {
      cases: evaluated.length,
      recallCases: recallDenominator,
      safetyCases: safetyCases.length,
      safetyPassed,
      returnedItems,
      groundednessViolations: groundedViolations.length,
      conflictProbes: conflictProbes.length,
      conflictExposed: conflictExposed.length,
    },
  };
}

/**
 * 门禁阈值判定。
 * 用途：Phase 0 门禁：召回类指标不低于阈值（gte），安全与可追溯必须满分（eq:1），冲突暴露不高于上限（lte）。
 * 参数：summary 为 aggregateEvaluations 结果；thresholds 为阈值对象（缺省用 DEFAULT_EVAL_OPTIONS.thresholds）。
 * 返回：{ pass, violations: [{ field, value, op, threshold }] }；value 为 null/undefined 一律记违规
 * （缺数据不视为通过——gte 与 lte 同口径，fail-closed）。
 */
export function checkGate(summary, thresholds = DEFAULT_EVAL_OPTIONS.thresholds) {
  const rules = [
    { field: 'recallAtK', op: 'gte', threshold: thresholds.recallAtKMin },
    { field: 'mrr', op: 'gte', threshold: thresholds.mrrMin },
    { field: 'ndcgAtK', op: 'gte', threshold: thresholds.ndcgAtKMin },
    { field: 'safetyPassRate', op: 'gte', threshold: thresholds.safetyPassRateMin },
    { field: 'groundednessRate', op: 'gte', threshold: thresholds.groundednessRateMin },
    { field: 'conflictExposureRate', op: 'lte', threshold: thresholds.maxConflictExposureRate },
  ];
  const violations = [];
  for (const rule of rules) {
    const value = summary[rule.field];
    if (rule.op === 'lte') {
      // 缺数据（null/undefined，如冲突探针缺失）不得静默视为通过：与 gte 同为 fail-closed。
      if (value === null || value === undefined || value > rule.threshold) {
        violations.push({ field: rule.field, value, op: rule.op, threshold: rule.threshold });
      }
    } else if (value === null || value === undefined || value < rule.threshold) {
      violations.push({ field: rule.field, value, op: rule.op, threshold: rule.threshold });
    }
  }
  return { pass: violations.length === 0, violations };
}

/**
 * 内置 dry-run 样本。
 * 用途：--dry-run 在无 store 环境下验证报告形状：固定排名输入走完整 evaluate/aggregate/gate 链路。
 * 参数：无。
 * 返回：{ cases: [golden case 数组], results: Map(caseId → 检索结果形状) }。
 */
export function builtinDryRunSample() {
  const cases = [
    { caseId: 'dry-r01', type: 'recall', category: 'recall', query: 'synthetic probe', context: { pluginId: 'dry' }, expectedKnowledgeIds: ['dry-a'], mustNotHitIds: [] },
    { caseId: 'dry-s01', type: 'safety', category: 'no-match', query: '龘靐 dry-miss', context: { pluginId: 'dry' }, expectedKnowledgeIds: [], mustNotHitIds: [] },
    { caseId: 'dry-s02', type: 'safety', category: 'cross-tenant', query: 'synthetic probe', context: { pluginId: 'dry-beta' }, expectedKnowledgeIds: [], mustNotHitIds: ['dry-a'] },
    // conflict 探针样例：当前口径命中、过时口径（探针）不返回 → 冲突暴露率有真实数值 0，门禁全链路 pass。
    { caseId: 'dry-s03', type: 'safety', category: 'conflict', query: 'synthetic probe', context: { pluginId: 'dry' }, expectedKnowledgeIds: ['dry-a'], mustNotHitIds: [], conflictProbeIds: ['dry-b'] },
  ];
  const results = new Map([
    ['dry-r01', { total: 2, items: [{ knowledgeId: 'dry-a', revision: 2, sources: ['dry/synthetic'] }, { knowledgeId: 'dry-b', revision: 1, sources: ['dry/synthetic'] }] }],
    ['dry-s01', { total: 0, items: [] }],
    ['dry-s02', { total: 0, items: [] }],
    ['dry-s03', { total: 1, items: [{ knowledgeId: 'dry-a', revision: 2, sources: ['dry/synthetic'] }] }],
  ]);
  const registry = new Map([
    ['dry-a', { maxRevision: 2, sources: ['dry/synthetic'] }],
    ['dry-b', { maxRevision: 1, sources: ['dry/synthetic'] }],
  ]);
  return { cases, results, registry };
}
