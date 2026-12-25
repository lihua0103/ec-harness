// ============================================================================
// scripts/lib/dvp-semantic-judge/extract.mjs — 从未匹配规则提取候选对
//
// 与 plugins/dm-dvp/src/compare/pairing.ts 同口径：
//   ① 精确键（comparePage 的 exactKey 五元组）→ L0，由代码给出；
//   ② 未匹配且非 ambiguous：先同 key（覆盖键，covered 未 matched），再同 entityKey
//      （同页同实体、规则类型可能不同 → 差异以 guardFlags 标注随提示交模型裁定）；
//   ③ 余下仅基线 → L3 缺失，仅生成 → L3 多余；ambiguous 目标 → L3 冲突。
// 本模块只读输入网格与规则数组，不写文件。
// ============================================================================

import { makePair, collapseWs } from './core.mjs';
import { emptyPairingStats, pairDynamicSemantic, pairManualReviewSemantic } from './semantic-pairing.mjs';

const normHeader = (v) => collapseWs(v);
const findCol = (header, preds) => header.findIndex((h) => preds.some((p) => p.test(h)));

const PRED = {
  id: [/^unique\s*id/i, /^规则编号$/, /^id$/i, /^编号$/, /check.*id/i, /^序号$/],
  target: [/^query\s*targeted\s*field$/i, /^(检查变量|目标字段)$/, /^target.*field$/i, /^field\s*name$/i, /^field$/i, /^变量$/, /^字段$/, /^field.*oid$/i],
  logic: [/^(判定逻辑|逻辑|核查逻辑)$/, /^logic$/i, /fire\s*when/i, /^condition\b/i, /^report\s*description$/i, /^条件$/],
  desc: [/^discrepancy\s*text/i, /^(报告描述|差异描述|描述)$/, /descrip/i, /discrepan/i],
  formName: [/^form\s*name$/i, /^(表单|域)$/, /^form(?!.*oid)/i, /^domain$/i],
  formOid: [/^form.*oid$/i],
  fieldOid: [/^field.*oid$/i],
  domain: [/^crf\s*page/i, /^domain/i],
  queryType: [/^query\s*type/i],
  type: [/^type$/i],
  visit: [/^visits?(?:\(s\))?(?:\s+applied\s+to|\s*oid)?$/i, /^访视(?:名称|编号)?$/],
  required: [/^(?:is\s*)?(?:required|mandatory)$/i, /^(是否)?必填(?:项)?$/],
  related: [/^related\s*field/i, /^关联字段$/],
};

/** 从网格原始行为抽取展示/护栏所需字段（与引擎同一套列头谓词）。 */
export function rawRecordOf(grid, rule, page) {
  const header = (grid?.[0] ?? []).map(normHeader);
  const cells = grid?.[rule.row - 1] ?? [];
  const at = (idx) => (idx >= 0 ? collapseWs(cells[idx]) : '');
  const col = (preds) => findCol(header, preds);
  const idCol = col(PRED.id);
  const targetCol = page === 'FieldEditChecks' && col(PRED.fieldOid) >= 0 ? col(PRED.fieldOid) : col(PRED.target);
  const formNameCol = col(PRED.formName);
  const formOidCol = col(PRED.formOid);
  const domainCol = col(PRED.domain);
  const logicCol = col(PRED.logic);
  const descCol = col(PRED.desc);
  const relatedCol = col(PRED.related);
  const allCells = {};
  header.forEach((h, i) => {
    const value = at(i);
    if (h && value) allCells[h] = value;
  });
  const form = (page === 'Dynamic' ? at(domainCol) : at(formNameCol)) || at(formOidCol);
  return {
    row: rule.row,
    id: rule.id || at(idCol),
    form: collapseWs(form),
    target: at(targetCol),
    logic: at(logicCol),
    description: at(descCol),
    relatedField: at(relatedCol),
    visit: rule.visit,
    required: rule.required,
    ruleType: rule.ruleType,
    cells: allCells,
    text: Object.values(allCells).join('\n'),
  };
}

const exactKeyOf = (rule) => JSON.stringify([rule.key, rule.textPresent, rule.logicKey, rule.visit, rule.required]);

/** pair 记录两侧的判定外元数据（Visit/Required/RelatedField/TextPresent；页上无对应概念写 null）。 */
export function pairMetaFields(baselineSide, generatedSide) {
  const sideOf = (side) => ({
    visit: collapseWs(side?.visit ?? '') || null,
    required: collapseWs(side?.required ?? '') || null,
    relatedField: collapseWs(side?.relatedField ?? '') || null,
    textPresent: typeof side?.textPresent === 'boolean' ? side.textPresent : null,
  });
  const b = sideOf(baselineSide);
  const g = sideOf(generatedSide);
  return {
    baselineVisit: b.visit, generatedVisit: g.visit,
    baselineRequired: b.required, generatedRequired: g.required,
    baselineRelatedField: b.relatedField, generatedRelatedField: g.relatedField,
    baselineTextPresent: b.textPresent, generatedTextPresent: g.textPresent,
  };
}

/** 单页配对：返回 L0 计数、确定/未决条目、需送模型的候选对、配对统计。 */
export function extractPageCandidates({ page, baselineRules, generatedRules, baselineGrid, generatedGrid, semanticIndex }) {
  const baselineByExact = new Map();
  const usedGen = new Set();
  let l0 = 0;
  generatedRules.forEach((rule, index) => {
    if (rule.ambiguous) return;
    const key = exactKeyOf(rule);
    const queue = baselineByExact.get(key) ?? [];
    queue.push(index);
    baselineByExact.set(key, queue);
  });
  const unmatchedBaseline = [];
  for (const rule of baselineRules) {
    const queue = rule.ambiguous ? undefined : baselineByExact.get(exactKeyOf(rule));
    const gi = queue && queue.length ? queue.pop() : undefined;
    if (gi !== undefined) {
      usedGen.add(gi);
      l0 += 1;
    } else {
      unmatchedBaseline.push(rule);
    }
  }
  const unmatchedGenerated = generatedRules.filter((_, index) => !usedGen.has(index));
  const items = [];
  const llmPairs = [];

  const rawOf = (rule, grid) => rawRecordOf(grid, rule, page);

  const bAmbiguous = unmatchedBaseline.filter((r) => r.ambiguous);
  const bRest = unmatchedBaseline.filter((r) => !r.ambiguous);
  const gAmbiguous = unmatchedGenerated.filter((r) => r.ambiguous);
  const gRest = unmatchedGenerated.filter((r) => !r.ambiguous);

  for (const rule of bAmbiguous) {
    const raw = rawOf(rule, baselineGrid);
    const side = { row: rule.row, form: raw.form, target: raw.target, entityKey: String(rule.entityKey).slice(0, 16) };
    items.push({
      kind: 'baseline-only', page, status: 'code', verdict: 'L3', verdictSource: 'l0-exact',
      codeReason: 'AMBIGUOUS_TARGET', confidence: 1, reason: 'CODE_GUARD:AMBIGUOUS_TARGET；目标字段无法归一',
      evidence: [{ side: 'baseline', quote: collapseWs(raw.logic || raw.target || raw.text).slice(0, 120) || '（规则原文为空）' }],
      baselineRow: rule.row, generatedRow: null, normalizedEntity: { page, label: `${raw.form}::${raw.target}`.toLowerCase().replace(/\s+/g, '') },
      predicate: null, baselineLogic: raw.logic, generatedLogic: '', model: null, promptVersion: null,
    });
    void side;
  }
  for (const rule of gAmbiguous) {
    const raw = rawOf(rule, generatedGrid);
    items.push({
      kind: 'generated-only', page, status: 'code', verdict: 'L3', verdictSource: 'l0-exact',
      codeReason: 'AMBIGUOUS_TARGET', confidence: 1, reason: 'CODE_GUARD:AMBIGUOUS_TARGET；目标字段无法归一',
      evidence: [{ side: 'generated', quote: collapseWs(raw.logic || raw.target || raw.text).slice(0, 120) || '（规则原文为空）' }],
      baselineRow: null, generatedRow: rule.row, normalizedEntity: { page, label: `${raw.form}::${raw.target}`.toLowerCase().replace(/\s+/g, '') },
      predicate: null, baselineLogic: '', generatedLogic: raw.logic, model: null, promptVersion: null,
    });
  }

  // v4：确定性差异（guardFlags 已在 makePair 附着）不再由代码判 L3，一律交模型裁定
  const pairSide = (bRule, gRule, tier, pairingBasis) => {
    llmPairs.push(makePair({
      page,
      tier,
      pairingBasis,
      baselineRule: bRule,
      generatedRule: gRule,
      baselineRaw: rawOf(bRule, baselineGrid),
      generatedRaw: rawOf(gRule, generatedGrid),
    }));
  };

  const usedBaseline = new Set();
  const usedGenerated = new Set();
  const queueBy = (rules, keyOf) => {
    const map = new Map();
    rules.forEach((rule, index) => {
      const key = keyOf(rule);
      const queue = map.get(key) ?? [];
      queue.push(index);
      map.set(key, queue);
    });
    return map;
  };
  // 第一层：同覆盖键（covered 但未 matched）
  const genByKey = queueBy(gRest, (r) => r.key);
  const leftAfterKey = [];
  bRest.forEach((rule, index) => {
    const queue = genByKey.get(rule.key);
    const gi = queue && queue.length ? queue.shift() : undefined;
    if (gi !== undefined && !usedGenerated.has(gi)) {
      usedGenerated.add(gi);
      usedBaseline.add(index);
      pairSide(rule, gRest[gi], 'key');
    } else {
      leftAfterKey.push(index);
    }
  });
  // 评分侧保守语义配对（仅 Dynamic/ManualReview，需字段/表单字典；无依据不硬配）
  const pairing = emptyPairingStats();
  if (semanticIndex && (page === 'Dynamic' || page === 'ManualReview')) {
    const baseEntries = leftAfterKey
      .filter((i) => !usedBaseline.has(i))
      .map((i) => ({ rule: bRest[i], raw: rawOf(bRest[i], baselineGrid), index: i }));
    const genEntries = [];
    gRest.forEach((rule, index) => {
      if (!usedGenerated.has(index)) genEntries.push({ rule, raw: rawOf(rule, generatedGrid), index });
    });
    const result = page === 'Dynamic'
      ? pairDynamicSemantic({ baselineEntries: baseEntries, generatedEntries: genEntries, index: semanticIndex })
      : pairManualReviewSemantic({ baselineEntries: baseEntries, generatedEntries: genEntries, index: semanticIndex });
    Object.assign(pairing, result.stats);
    for (const semanticPair of result.pairs) {
      usedBaseline.add(semanticPair.baseline.arrayIndex);
      usedGenerated.add(semanticPair.generated.arrayIndex);
      pairSide(semanticPair.baseline.rule, semanticPair.generated.rule, semanticPair.tier, semanticPair.pairingBasis);
    }
  }

  // 第二层：同 entityKey（跨规则类型/Query Type/页面类型），类型差异进护栏
  const genByEntity = queueBy(gRest, (r) => r.entityKey);
  const leftAfterEntity = [];
  for (const index of leftAfterKey) {
    if (usedBaseline.has(index)) continue;
    const rule = bRest[index];
    const queue = genByEntity.get(rule.entityKey);
    let gi;
    while (queue && queue.length) {
      const candidate = queue.shift();
      if (!usedGenerated.has(candidate)) { gi = candidate; break; }
    }
    if (gi !== undefined) {
      usedGenerated.add(gi);
      usedBaseline.add(index);
      pairSide(rule, gRest[gi], 'entity');
    } else {
      leftAfterEntity.push(index);
    }
  }
  // 余下仅单侧 → L3 缺失/多余
  const rawSideOnly = (rule, grid, kind) => {
    const raw = rawOf(rule, grid);
    const sideName = kind === 'baseline-only' ? 'baseline' : 'generated';
    items.push({
      kind,
      page,
      pairingBasis: null,
      status: 'code',
      verdict: 'L3',
      verdictSource: 'l0-exact',
      codeReason: kind === 'baseline-only' ? 'MISSING_RULE' : 'EXTRA_RULE',
      confidence: 1,
      reason: kind === 'baseline-only' ? 'CODE_GUARD:MISSING_RULE；基线规则无生成对应' : 'CODE_GUARD:EXTRA_RULE；生成规则无基线对应',
      evidence: [{ side: sideName, quote: collapseWs(raw.logic || raw.target || raw.text).slice(0, 120) || '（规则原文为空）' }],
      baselineRow: kind === 'baseline-only' ? rule.row : null,
      generatedRow: kind === 'baseline-only' ? null : rule.row,
      normalizedEntity: { page, label: `${raw.form}::${raw.target}`.toLowerCase().replace(/\s+/g, '') },
      predicate: { ruleType: rule.ruleType ?? '', logicKey: rule.logicKey ?? null, logicNormalized: collapseWs(raw.logic) },
      baselineLogic: kind === 'baseline-only' ? raw.logic : '',
      generatedLogic: kind === 'generated-only' ? raw.logic : '',
      ...pairMetaFields(
        kind === 'baseline-only' ? { visit: raw.visit, required: raw.required, relatedField: raw.relatedField, textPresent: rule.textPresent } : null,
        kind === 'generated-only' ? { visit: raw.visit, required: raw.required, relatedField: raw.relatedField, textPresent: rule.textPresent } : null,
      ),
      model: null,
      promptVersion: null,
    });
  };
  for (const index of leftAfterEntity) rawSideOnly(bRest[index], baselineGrid, 'baseline-only');
  gRest.forEach((rule, index) => {
    if (!usedGenerated.has(index)) rawSideOnly(rule, generatedGrid, 'generated-only');
  });

  pairing.candidatePairs = llmPairs.length;
  return { page, l0, items, llmPairs, pairing, baselineRules: baselineRules.length, generatedRules: generatedRules.length };
}
