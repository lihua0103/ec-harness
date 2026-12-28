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
  /** 纯字段 OID（不含 FormOID.FieldOID 组合键）：判定逻辑里 FormOID.FieldOID 归一到字段 OID 用。 */
  plainFieldOids: Set<string>;
}

const keyOf = (values: unknown[]): string => sha256(JSON.stringify(values));

/** 字段字典：从字段级页读「中文标签 → FieldOID」与「FormName → FormOID」。 */
export function buildFieldDictionary(grids: Map<string, SheetGrid>): FieldDictionary {
  const byLabel = new Map<string, string | null>();
  const byForm = new Map<string, string | null>();
  const fieldOids = new Set<string>();
  const plainFieldOids = new Set<string>();
  const byFormLabel = new Map<string, string | null>();
  const dict: FieldDictionary = { byLabel, byForm, byFormLabel, fieldOids, plainFieldOids };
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
    plainFieldOids.add(fieldOid.toLowerCase());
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

const isAsciiWord = (ch: string | undefined): boolean => ch !== undefined && /[a-z0-9_]/.test(ch);

const labelListCache = new WeakMap<FieldDictionary, string[]>();
function dictLabels(dict: FieldDictionary): string[] {
  let cached = labelListCache.get(dict);
  if (!cached) {
    cached = [...dict.byLabel.keys()].filter((label) => label.length >= 2).sort((a, b) => b.length - a.length);
    labelListCache.set(dict, cached);
  }
  return cached;
}

function boundaryOk(text: string, index: number, label: string): boolean {
  const first = label[0] ?? '';
  const last = label[label.length - 1] ?? '';
  if (isAsciiWord(first) && isAsciiWord(text[index - 1])) return false;
  if (isAsciiWord(last) && isAsciiWord(text[index + label.length])) return false;
  return true;
}

function matchingParen(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '（') depth += 1;
    else if (ch === ')' || ch === '）') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 逻辑/条件文本里的字段引用归一：交付侧中文标签（可带（表单名）限定或（访视/日期）注释）→ 字段 OID；
 *  生成侧 FormOID.FieldOID → 字段 OID。与 fieldReferenceCell 同原则：只改唯一/限定可解析的引用，
 *  歧义或未识别标签保持原文，不放宽真实差异。 */
function replaceFieldReferences(text: string, dict: FieldDictionary, scopeKey: string): string {
  const labels = dictLabels(dict);
  const lower = text.toLowerCase();
  let out = '';
  let i = 0;
  while (i < lower.length) {
    let labelHit: string | null = null;
    for (const label of labels) {
      if (label.length > lower.length - i) continue;
      if (!lower.startsWith(label, i)) continue;
      if (!boundaryOk(lower, i, label)) continue;
      labelHit = label;
      break;
    }
    if (labelHit) {
      let end = i + labelHit.length;
      let oid: string | null | undefined = dict.byLabel.get(labelHit);
      const qualifier = /^\s*[（(]([^（）()]{1,60})[）)]/.exec(lower.slice(end));
      let consumedQualifier = false;
      if (qualifier) {
        const formKey = dict.byForm.get(qualifier[1]!.trim());
        if (typeof formKey === 'string') {
          const scoped = dict.byFormLabel.get(keyOf([formKey, labelHit]));
          if (typeof scoped === 'string') {
            oid = scoped;
            end += qualifier[0].length;
            consumedQualifier = true;
          }
        }
      }
      if (typeof oid !== 'string' && scopeKey) {
        const scoped = dict.byFormLabel.get(keyOf([scopeKey, labelHit]));
        if (typeof scoped === 'string') oid = scoped;
      }
      if (typeof oid === 'string') {
        out += ` ${oid} `;
        i = end;
        if (!consumedQualifier) {
          const annotation = /^\s*[（(]/.exec(lower.slice(i));
          if (annotation) {
            const openIndex = i + annotation[0].length - 1;
            const close = matchingParen(lower, openIndex);
            if (close > openIndex) i = close + 1;
          }
        }
        continue;
      }
      out += text.slice(i, i + 1);
      i += 1;
      continue;
    }
    const ascii = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*/.exec(lower.slice(i));
    if (ascii) {
      const token = ascii[0];
      const parts = token.split('.');
      const last = parts[parts.length - 1]!;
      if (dict.plainFieldOids.has(last) && (parts.length === 1 || dict.plainFieldOids.has(parts[0]!) || token.length > last.length)) {
        out += ` ${last} `;
      } else {
        out += text.slice(i, i + token.length);
      }
      i += token.length;
      continue;
    }
    out += text.slice(i, i + 1);
    i += 1;
  }
  return out;
}

const stripSimpleParens = (text: string): string => {
  let current = text;
  for (let guard = 0; guard < 8; guard++) {
    const next = current.replace(/\(([^()]+)\)/g, (whole, inner: string) => (
      /\b(?:AND|OR|NOT)\b/.test(inner) ? whole : inner
    ));
    if (next === current) break;
    current = next;
  }
  return current;
};

const SIMPLE_OPERAND = '(?:[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)?|\\d+(?:\\.\\d+)?)';

/** 比较方向/操作数顺序归一：a>b → b<a、a>=b → b<=a；= 与 != 操作数排序，等价逻辑写法同一哈希。 */
function canonicalizeComparisons(text: string): string {
  const pattern = new RegExp(`(?<![a-z0-9_.,])(${SIMPLE_OPERAND})(<=|>=|!=|=|<|>)(${SIMPLE_OPERAND})(?![a-z0-9_(.])`, 'g');
  return text.replace(pattern, (_whole, left: string, op: string, right: string) => {
    if (op === '>') return `${right}<${left}`;
    if (op === '>=') return `${right}<=${left}`;
    if (op === '=' || op === '!=') return left <= right ? `${left}${op}${right}` : `${right}${op}${left}`;
    return `${left}${op}${right}`;
  });
}

/** 顶层纯合取/析取的交换律归一：只在顶层运算符全为 AND 或全为 OR 时排序操作数。 */
function canonicalizeLogicalOrder(text: string): string {
  const ops: Array<{ kind: 'AND' | 'OR'; index: number }> = [];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') { depth += 1; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;
    for (const keyword of ['AND', 'OR'] as const) {
      if (!text.startsWith(keyword, i)) continue;
      if (i > 0 && /[A-Za-z0-9_]/.test(text[i - 1]!)) continue;
      if (/[A-Za-z0-9_]/.test(text[i + keyword.length] ?? '')) continue;
      ops.push({ kind: keyword, index: i });
      i += keyword.length - 1;
      break;
    }
  }
  if (ops.length === 0) return text;
  const kinds = new Set(ops.map((op) => op.kind));
  if (kinds.size !== 1) return text;
  const keyword = ops[0]!.kind;
  const parts: string[] = [];
  let start = 0;
  for (const op of ops) {
    parts.push(text.slice(start, op.index).trim());
    start = op.index + keyword.length;
  }
  parts.push(text.slice(start).trim());
  return parts.filter((part) => part !== '').sort().join(` ${keyword} `);
}

/** 判定逻辑归一：字段引用统一到字段 OID（字典唯一/表单限定才改写）、fire-when 方言前缀剥离、
 *  is missing/null 同义、比较方向与合取顺序交换律归一、冗余括号剥离；引号内字面量保持原样。 */
export function normalizeLogic(value: unknown, dict?: FieldDictionary, scopeKey = ''): string {
  return String(value ?? '')
    .split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g)
    .map((part, i) => {
      if (i % 2) return part;
      let text = part.toLowerCase();
      if (dict) text = replaceFieldReferences(text, dict, scopeKey);
      text = text
        .replace(/\bfire\s*when\b/g, ' ')
        .replace(/[≤≥≠]|<>/g, (op) => ({ '≤': '<=', '≥': '>=', '≠': '!=', '<>': '!=' })[op] ?? op)
        .replace(/\b(?:and|or|not|is|missing)\b/g, (keyword) => keyword.toUpperCase())
        .replace(/\bIS\s+NOT\s+MISSING\b/g, '!=NULL')
        .replace(/\bIS\s+MISSING\b/g, '=NULL')
        .replace(/[（]/g, '(').replace(/[）]/g, ')')
        .replace(/\s*(<=|>=|!=|==|=|<|>)\s*/g, '$1')
        .replace(/==/g, '=')
        .replace(/\s+/g, ' ')
        .trim();
      text = stripSimpleParens(text);
      text = canonicalizeComparisons(text);
      text = canonicalizeLogicalOrder(text);
      return text.replace(/\s*\(\s*/g, '(').replace(/\s*\)\s*/g, ')');
    })
    .join('').trim();
}

/** 编码比较用字段引用归一：交付侧中文标签（可带表单/访视注释）→ 字段字典 OID；OID 原样小写。
 *  字段字典唯一映射才改写；歧义/未识别标签保持原文（不同字段仍判不一致，不放宽真实差异）。 */
export function fieldReferenceCell(value: unknown, dict: FieldDictionary | undefined, formHint = ''): string {
  const clean = norm(value);
  const raw = clean.replace(/[（(]\s*([^）)]+)\s*[）)]\s*$/g, (whole, inner: string) => {
    const t = inner.trim().toLowerCase();
    const last = t.includes('.') ? t.slice(t.lastIndexOf('.') + 1) : t;
    return (dict?.fieldOids?.has(t) || dict?.fieldOids?.has(last) || dict?.byForm?.has(t)) ? '' : whole;
  });
  const s = raw.toLowerCase().trim();
  if (!s) return '';
  if (!dict) return s;
  const dot = s.lastIndexOf('.');
  let label = s;
  let formKey = '';
  if (dot > 0) {
    const f = s.slice(0, dot).trim();
    const fk = dict.byForm.get(f);
    if (typeof fk === 'string') { formKey = fk; label = s.slice(dot + 1).trim(); }
  }
  if (!formKey && formHint) {
    const hint = dict.byForm.get(formHint.toLowerCase());
    if (typeof hint === 'string') formKey = hint;
  }
  let target: string | undefined;
  if (formKey) {
    const scoped = dict.byFormLabel.get(keyOf([formKey, label]));
    if (typeof scoped === 'string') target = scoped;
    else if (scoped === null) return '';
  }
  if (target === undefined) {
    const global = dict.byLabel.get(label);
    if (typeof global === 'string') target = global;
  }
  if (target === undefined) {
    const rawClean = s.replace(/[\s_-]+/g, '');
    if (raw.includes('.')) {
      const parts = raw.split('.');
      const f = dict.byForm.get(parts[0]!.trim()) ?? parts[0]!.trim().toLowerCase();
      target = `${f}.${parts.slice(1).join('.').trim().toLowerCase()}`;
    } else if (dict.fieldOids.has(s) || dict.fieldOids.has(rawClean)) {
      target = rawClean;
    } else {
      target = s;
    }
  }
  return formKey && !String(target).includes('.')
    ? `${formKey}.${String(target)}`
    : String(target).replace(/\s+/g, '');
}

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
    const ambiguous = (page !== 'ManualReview' && target === null) || dict?.byForm?.get((page === 'Dynamic' ? domainLabel : formLabel).toLowerCase()) === null;
    const visit = visitAlias(at(visitCol));
    const required = at(requiredCol).toLowerCase();
    const queryType = at(queryTypeCol).toLowerCase();
    const type = at(typeCol).toLowerCase();
    if (page === 'FieldEditChecks' && form && target && !target.includes('.')) target = `${form}.${target}`.toLowerCase();
    if (page === 'Dynamic' && domain && target && !target.includes('.')) target = `${domain}.${target}`.toLowerCase();
    // ManualReview 的目标字段列是表单级复核说明（如「表单名 All field 字段清单」），不是字段键：
    // 基线写「FormName All field ...」、生成写「FormName + All field」，按原文当键会把同表单同主题全长文本差异
    // 误判为未覆盖。ManualReview 的覆盖身份统一为「表单 + allfield」（allow 空目标行也归表单级）。
    if (page === 'ManualReview' && targetLabel) target = 'allfield';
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
    // ManualReview 一行用「、/;/，」合并多张表单时，该行语义上覆盖每张表单的 allfield 键。
    const extraKeys: string[] = [];
    if (page === 'ManualReview' && targetLabel) {
      const parts = formLabel.split(/[、;；,，]/).map((part) => part.trim()).filter(Boolean);
      if (parts.length > 1) {
        for (const part of parts) {
          const f = (dict?.byForm?.get(part.toLowerCase()) ?? part).toLowerCase();
          extraKeys.push(keyOf([f, fieldKeyAlias(f, 'allfield')]));
        }
      }
    }
    rows.push({
      row: r + 1,
      id,
      key: keyOf(semantic),
      ...(extraKeys.length > 0 ? { extraKeys } : {}),
      ambiguous,
      visit,
      required,
      textPresent: hasLogic || Boolean(desc),
      entityKey: keyOf(semantic.slice(0, 2)),
      logicKey: hasLogic && (page === 'EditChecks' || page === 'Dynamic') ? sha256(normalizeLogic(logic, dict, scope)) : null,
      page,
      ruleType,
    });
  }
  return { headerRow: 1, rules: rows };
}

/** 分页对比：同覆盖键内先对齐可机械核对的条件，多重集保留每条规则的计数。语义与 rc comparePage 一致。
 *  口径一致性（2026-12-28）：目标不可唯一归一的歧义规则与覆盖口径同口径排除出一致率基数；
 *  ManualReview 合并多表单的行按覆盖键展开为多条规则参与匹配（与 coverage 的 extraKeys 同口径）。 */
export function comparePage(page: string, baselineRules: ExtractedRule[], generatedRules: ExtractedRule[]): PageComparison {
  const exactKey = (rule: ExtractedRule): string => JSON.stringify([rule.key, rule.textPresent, rule.logicKey, rule.visit, rule.required]);
  const expand = (rules: ExtractedRule[]): ExtractedRule[] => rules
    .filter((rule) => !rule.ambiguous)
    .flatMap((rule) => [rule, ...(rule.extraKeys ?? []).map((key) => ({ ...rule, key, extraKeys: [] as string[] }))]);
  const baseEligible = expand(baselineRules);
  const genEligible = expand(generatedRules);
  const generatedByCondition = new Map<string, number[]>();
  for (const [index, rule] of genEligible.entries()) {
    const key = exactKey(rule);
    const group = generatedByCondition.get(key) ?? [];
    group.push(index);
    generatedByCondition.set(key, group);
  }
  const used = new Set<number>();
  const unmatchedBaseline: ExtractedRule[] = [];
  for (const rule of baseEligible) {
    const counterpart = generatedByCondition.get(exactKey(rule))?.pop();
    if (counterpart !== undefined) used.add(counterpart);
    else unmatchedBaseline.push(rule);
  }
  const matched = used.size;
  const unmatchedGenerated = genEligible.filter((_rule, index) => !used.has(index));
  const baselineKeys = new Set<string>();
  for (const rule of baselineRules) {
    if (rule.ambiguous) continue;
    baselineKeys.add(rule.key);
    for (const extra of rule.extraKeys ?? []) baselineKeys.add(extra);
  }
  const generatedKeys = new Set<string>();
  for (const rule of generatedRules) {
    if (rule.ambiguous) continue;
    generatedKeys.add(rule.key);
    for (const extra of rule.extraKeys ?? []) generatedKeys.add(extra);
  }
  const covered = [...baselineKeys].filter((key) => generatedKeys.has(key)).length;
  const coverage: CoverageCounts = {
    baseline: baselineKeys.size,
    generated: generatedKeys.size,
    covered,
    missing: baselineKeys.size - covered,
    extra: generatedKeys.size - covered,
  };
  const otherKeys = (rules: ExtractedRule[]) => {
    const entries = rules.flatMap((rule) => [rule.key, ...(rule.extraKeys ?? [])].map((key) => ({
      key, visit: rule.visit, required: rule.required, textPresent: rule.textPresent,
    })));
    return {
      structural: new Set(entries.map((entry) => entry.key)),
      visit: new Set(entries.map((entry) => JSON.stringify([entry.key, entry.visit]))),
      required: new Set(entries.map((entry) => JSON.stringify([entry.key, entry.required]))),
      text: new Set(entries.map((entry) => JSON.stringify([entry.key, entry.textPresent]))),
      entities: new Set(rules.map((rule) => rule.entityKey)),
    };
  };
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
  const baselineMissing = explain(unmatchedBaseline, otherKeys(genEligible), 'COVERAGE_MISSING');
  const extra = explain(unmatchedGenerated, otherKeys(baseEligible), 'COVERAGE_EXTRA');
  const dimensions: DimensionCounts = {
    AMBIGUOUS_TARGET: 0, VISIT_MISMATCH: 0, REQUIRED_MISMATCH: 0, COVERAGE_MISSING: 0,
    COVERAGE_EXTRA: 0, TYPE_MISMATCH: 0, REQUIRED_TEXT: 0, CONDITION_OR_MULTIPLICITY: 0,
  };
  for (const { dimension } of [...baselineMissing, ...extra]) dimensions[dimension] = (dimensions[dimension] ?? 0) + 1;
  const union = baseEligible.length + genEligible.length - matched;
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
