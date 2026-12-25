/** 规则抽取与分页对比：移植 rc 的字段字典、规则抽取与 comparePage（matched/differing 语义不变），
 *  叠加访视别名（visitAlias）与字段键别名（fieldKeyAlias）归一。 */
import {
  fieldKeyAlias, norm, pageOfSheet, visitAlias,
} from './normalize.js';
import { sha256 } from './workbook.js';
import type {
  CoverageCounts, DifferenceItem, DimensionCounts, ExtractedRule, PageComparison, SheetGrid,
} from './types.js';

export interface FieldDictionary {
  byLabel: Map<string, string | null>;
  byForm: Map<string, string | null>;
  byFormLabel: Map<string, string | null>;
  fieldOids: Set<string>;
}

const keyOf = (values: unknown[]): string => sha256(JSON.stringify(values));

/** 字段字典：从字段级页读「中文标签 → FieldOID」与「FormName → FormOID」。 */
export function buildFieldDictionary(grids: Map<string, SheetGrid>): FieldDictionary {
  const byLabel = new Map<string, string | null>();
  const byForm = new Map<string, string | null>();
  const fieldOids = new Set<string>();
  const byFormLabel = new Map<string, string | null>();
  const dict: FieldDictionary = { byLabel, byForm, byFormLabel, fieldOids };
  const putUnique = (map: Map<string, string | null>, key: string, value: string): void => {
    map.set(key, map.has(key) && map.get(key) !== value ? null : value);
  };
  const fecSheet = [...grids.keys()].find((n) => pageOfSheet(n) === 'FieldEditChecks');
  if (!fecSheet) return dict;
  const grid = grids.get(fecSheet);
  if (!grid || grid.length < 2) return dict;
  const header = (grid[0] ?? []).map(norm);
  const col = (preds: RegExp[]): number => header.findIndex((h) => preds.some((p) => p.test(h)));
  const formOidCol = col([/^form.*oid$/i]);
  const formNameCol = col([/^form\s*name$/i, /^表单名?$/]);
  const fieldOidCol = col([/^field.*oid$/i]);
  const preTextCol = col([/^(pre\s*text|field\s*name|字段名?|字段)$/i]);
  if (fieldOidCol < 0) return dict;
  for (let r = 1; r < grid.length; r++) {
    const cells = grid[r] ?? [];
    const at = (i: number): string => (i >= 0 ? norm(cells[i]) : '');
    const fieldOid = at(fieldOidCol);
    if (!fieldOid) continue;
    fieldOids.add(fieldOid.toLowerCase());
    const formOid = at(formOidCol);
    const formName = at(formNameCol);
    const preText = at(preTextCol);
    if (formOid) fieldOids.add(`${formOid}.${fieldOid}`.toLowerCase());
    const formKey = (formOid || formName).toLowerCase();
    if (formOid && formName) putUnique(byForm, formName.toLowerCase(), formKey);
    if (preText) {
      const label = preText.toLowerCase();
      putUnique(byLabel, label, fieldOid.toLowerCase());
      if (formKey) putUnique(byFormLabel, keyOf([formKey, label]), fieldOid.toLowerCase());
    }
  }
  return dict;
}

/** 仅剥离字段字典确认的 OID。单位或标签中的 ASCII 说明属于业务内容。 */
function stripOidAnnotation(value: unknown, dict: FieldDictionary | undefined): string {
  return String(value ?? '').replace(/(?:\(\s*([A-Za-z][A-Za-z0-9_.]*)\s*\)|（\s*([A-Za-z][A-Za-z0-9_.]*)\s*）)/g,
    (original, ascii: string | undefined, fullWidth: string | undefined) => {
      const oid = (ascii ?? fullWidth ?? '').toLowerCase();
      return dict?.fieldOids?.has(oid) ? '' : original;
    });
}

/** 目标字段归一：交付侧中文标签/表单名 → OID；生成侧已是 OID 时统一小写。 */
function normalizeTarget(value: unknown, dict: FieldDictionary | undefined, separateForm = ''): string | null {
  const raw = norm(stripOidAnnotation(value, dict)).toLowerCase();
  if (!raw || !dict) return raw.replace(/\s+/g, '');
  const dot = raw.indexOf('.');
  const inline = dot > 0 ? raw.slice(0, dot).trim() : '';
  const field = dot > 0 ? raw.slice(dot + 1).trim() : raw;
  const inlineForm = dict.byForm.get(inline) ?? inline;
  if (inline && dict.byForm.get(inline) === null) return null;
  if (inlineForm && separateForm && inlineForm !== separateForm) return null;
  const form = inlineForm || separateForm;
  const scoped = form ? dict.byFormLabel?.get(keyOf([form, field])) : dict.byLabel.get(field);
  if (scoped === null) return null;
  const target = scoped ?? field;
  return (inlineForm && !separateForm ? `${inlineForm}.${target}` : target).replace(/\s+/g, '');
}

/** 字段键别名归一：FormOID.FieldOID 忽略分隔符与大小写；无表单前缀时只归一分隔符。 */
function canonicalTarget(target: string | null, formPart: string): string | null {
  if (target === null) return null;
  const lower = target.toLowerCase();
  const dot = lower.indexOf('.');
  if (dot > 0) return fieldKeyAlias(lower.slice(0, dot), lower.slice(dot + 1));
  if (formPart) return fieldKeyAlias(formPart, lower);
  return fieldKeyAlias('', lower);
}

const normalizeLogic = (value: unknown): string => String(value ?? '')
  .split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g)
  .map((part, i) => i % 2 ? part : part
    .replace(/\s+/g, ' ')
    .replace(/\b(?:and|or|not|is|missing)\b/gi, (keyword) => keyword.toUpperCase())
    .replace(/[≤≥≠]|<>/g, (op) => ({ '≤': '<=', '≥': '>=', '≠': '!=', '<>': '!=' })[op] ?? op)
    .replace(/\s*(<=|>=|!=|==|[=<>])\s*/g, '$1'))
  .join('').trim();

/** 抽取覆盖键与可独立核对的判定条件。编号和文案不构成覆盖身份。 */
export function extractRules(grid: SheetGrid, page: string, dict?: FieldDictionary): { headerRow: number; rules: ExtractedRule[] } {
  if (!grid || grid.length < 1) return { headerRow: -1, rules: [] };
  const header = (grid[0] ?? []).map(norm);
  const findCol = (preds: RegExp[]): number => header.findIndex((h) => preds.some((p) => p.test(h)));
  const headerIdx: Record<string, number> = {};
  headerIdx.id = findCol([/^unique\s*id/i, /^规则编号$/, /^id$/i, /^编号$/, /check.*id/i, /^序号$/]);
  headerIdx.target = findCol([/^query\s*targeted\s*field$/i, /^(检查变量|目标字段)$/, /^target.*field$/i, /^field\s*name$/i, /^field$/i, /^变量$/, /^字段$/, /^field.*oid$/i]);
  headerIdx.logic = findCol([/^(判定逻辑|逻辑|核查逻辑)$/, /^logic$/i, /fire\s*when/i, /^condition\b/i, /^report\s*description$/i, /^条件$/]);
  const descCol = findCol([/^discrepancy\s*text/i, /^(报告描述|差异描述|描述)$/, /descrip/i, /discrepan/i]);
  const formNameCol = findCol([/^form\s*name$/i, /^(表单|域)$/, /^form(?!.*oid)/i, /^domain$/i]);
  const formOidCol = findCol([/^form.*oid$/i]);
  const fieldOidCol = findCol([/^field.*oid$/i]);
  const domainCol = findCol([/^crf\s*page/i, /^domain/i]);
  const queryTypeCol = findCol([/^query\s*type/i]);
  const typeCol = findCol([/^type$/i]);
  const visitCol = findCol([/^visits?(?:\(s\))?(?:\s+applied\s+to|\s+oid)?$/i, /^访视(?:名称|编号)?$/]);
  const requiredCol = findCol([/^(?:is\s*)?(?:required|mandatory)$/i, /^(是否)?必填(?:项)?$/]);
  const rows: ExtractedRule[] = [];
  for (let r = 1; r < grid.length; r++) {
    const cells = grid[r] ?? [];
    const at = (i: number): string => (i >= 0 ? norm(cells[i]) : '');
    const id = at(headerIdx.id ?? -1);
    const targetLabel = at(page === 'FieldEditChecks' && fieldOidCol >= 0 ? fieldOidCol : (headerIdx.target ?? -1));
    const logic = (headerIdx.logic ?? -1) >= 0 ? String(cells[headerIdx.logic ?? -1] ?? '') : '';
    const desc = at(descCol);
    const formLabel = at(formNameCol) || at(formOidCol);
    const form = (dict?.byForm?.get(formLabel.toLowerCase()) ?? formLabel).toLowerCase();
    const domainLabel = at(domainCol);
    const domain = (dict?.byForm?.get(domainLabel.toLowerCase()) ?? domainLabel).toLowerCase();
    const scope = page === 'Dynamic' ? domain : form;
    let target = normalizeTarget(targetLabel, dict, scope);
    const ambiguous = target === null || dict?.byForm?.get((page === 'Dynamic' ? domainLabel : formLabel).toLowerCase()) === null;
    const visit = visitAlias(at(visitCol));
    const required = at(requiredCol).toLowerCase();
    const queryType = at(queryTypeCol).toLowerCase();
    const type = at(typeCol).toLowerCase();
    if (page === 'FieldEditChecks' && form && target && !target.includes('.')) target = `${form}.${target}`.toLowerCase();
    if (page === 'Dynamic' && domain && target && !target.includes('.')) target = `${domain}.${target}`.toLowerCase();
    if (!id && !logic && !desc && !targetLabel) continue;
    target = canonicalTarget(target, scope);
    const semantic: Array<string | null> = page === 'FieldEditChecks'
      ? [form, target]
      : page === 'EditChecks'
        ? [form, target, queryTypeCol < 0 ? null : queryType]
        : page === 'ManualReview'
          ? [form, target]
          : [domain, target, type];
    const hasLogic = logic.trim() !== '';
    const ruleType = page === 'EditChecks' ? queryType : page === 'Dynamic' ? type : page;
    rows.push({
      row: r + 1,
      id,
      key: keyOf(semantic),
      ambiguous,
      visit,
      required,
      textPresent: hasLogic || Boolean(desc),
      entityKey: keyOf(semantic.slice(0, 2)),
      logicKey: hasLogic && (page === 'EditChecks' || page === 'Dynamic') ? sha256(normalizeLogic(logic)) : null,
      page,
      ruleType,
    });
  }
  return { headerRow: 1, rules: rows };
}

/** 分页对比：同覆盖键内先对齐可机械核对的条件，多重集保留每条规则的计数。语义与 rc comparePage 一致。 */
export function comparePage(page: string, baselineRules: ExtractedRule[], generatedRules: ExtractedRule[]): PageComparison {
  const exactKey = (rule: ExtractedRule): string => JSON.stringify([rule.key, rule.textPresent, rule.logicKey, rule.visit, rule.required]);
  const generatedByCondition = new Map<string, number[]>();
  for (const [index, rule] of generatedRules.entries()) {
    if (rule.ambiguous) continue;
    const key = exactKey(rule);
    const group = generatedByCondition.get(key) ?? [];
    group.push(index);
    generatedByCondition.set(key, group);
  }
  const used = new Set<number>();
  const unmatchedBaseline: ExtractedRule[] = [];
  for (const rule of baselineRules) {
    const counterpart = rule.ambiguous ? undefined : generatedByCondition.get(exactKey(rule))?.pop();
    if (counterpart !== undefined) used.add(counterpart);
    else unmatchedBaseline.push(rule);
  }
  const matched = used.size;
  // 与 generatedKeys（coverage 计数）同口径：ambiguous 规则两侧统一排除，不计入 COVERAGE_EXTRA。
  const unmatchedGenerated = generatedRules.filter((rule, index) => !rule.ambiguous && !used.has(index));
  const baselineKeys = new Set(baselineRules.map((rule) => rule.key));
  const generatedKeys = new Set(generatedRules.filter((rule) => !rule.ambiguous).map((rule) => rule.key));
  const covered = [...baselineKeys].filter((key) => generatedKeys.has(key)).length;
  const coverage: CoverageCounts = {
    baseline: baselineKeys.size,
    generated: generatedKeys.size,
    covered,
    missing: baselineKeys.size - covered,
    extra: generatedKeys.size - covered,
  };
  const otherKeys = (rules: ExtractedRule[]) => ({
    structural: new Set(rules.map((rule) => rule.key)),
    visit: new Set(rules.map((rule) => JSON.stringify([rule.key, rule.visit]))),
    required: new Set(rules.map((rule) => JSON.stringify([rule.key, rule.required]))),
    text: new Set(rules.map((rule) => JSON.stringify([rule.key, rule.textPresent]))),
    entities: new Set(rules.map((rule) => rule.entityKey)),
  });
  const explain = (rules: ExtractedRule[], other: ReturnType<typeof otherKeys>, direction: string): DifferenceItem[] => rules.map((rule) => ({
    row: rule.row,
    keyHash: rule.key.slice(0, 12),
    dimension: rule.ambiguous ? 'AMBIGUOUS_TARGET'
      : other.structural.has(rule.key) && !other.visit.has(JSON.stringify([rule.key, rule.visit])) ? 'VISIT_MISMATCH'
        : other.structural.has(rule.key) && !other.required.has(JSON.stringify([rule.key, rule.required])) ? 'REQUIRED_MISMATCH'
          : other.structural.has(rule.key)
            ? other.text.has(JSON.stringify([rule.key, rule.textPresent])) ? 'CONDITION_OR_MULTIPLICITY' : 'REQUIRED_TEXT'
            : other.entities.has(rule.entityKey) ? 'TYPE_MISMATCH' : direction,
  }));
  const baselineMissing = explain(unmatchedBaseline, otherKeys(generatedRules), 'COVERAGE_MISSING');
  const extra = explain(unmatchedGenerated, otherKeys(baselineRules), 'COVERAGE_EXTRA');
  const dimensions: DimensionCounts = {
    AMBIGUOUS_TARGET: 0, VISIT_MISMATCH: 0, REQUIRED_MISMATCH: 0, COVERAGE_MISSING: 0,
    COVERAGE_EXTRA: 0, TYPE_MISMATCH: 0, REQUIRED_TEXT: 0, CONDITION_OR_MULTIPLICITY: 0,
  };
  for (const { dimension } of [...baselineMissing, ...extra]) dimensions[dimension] = (dimensions[dimension] ?? 0) + 1;
  const union = baselineRules.length + generatedRules.length - matched;
  const matchRate = union > 0 ? matched / union : null;
  const structuralCoverageRate = coverage.baseline > 0 ? coverage.covered / coverage.baseline : null;
  return {
    page,
    baselineRows: baselineRules.length,
    generatedRows: generatedRules.length,
    matched,
    differing: union - matched,
    union,
    matchRate,
    diffRate: matchRate === null ? null : 1 - matchRate,
    structuralCoverageRate,
    baselineOnly: baselineMissing.length,
    generatedOnly: extra.length,
    coverage,
    detail: { matched, coverage, baselineMissing, extra, dimensions },
  };
}
