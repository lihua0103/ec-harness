/** 对照口径归一：移植 dvp-full-diff 的列/编码/布尔归一，并补充访视/页名/字段键三个别名归一。 */

export const STANDARD_PAGE_SET = new Set(['FieldEditChecks', 'EditChecks', 'ManualReview', 'Dynamic']);

export const norm = (v: unknown): string => String(v ?? '').replace(/\s+/g, ' ').trim();

export const toHalfwidth = (s: unknown): string => String(s ?? '')
  .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
  .replace(/\u3000/g, ' ');

/** 列名归一：去空白/大小写/括号等符号后对齐两侧表头。 */
export const normCol = (h: unknown): string => norm(h).toLowerCase().replace(/[\s()（）:：.,，、\-_/\\·]/g, '');

/** 编码列表头归一：多行表头保留非中文 ASCII 行（见 workbook.headerCellText 同口径），全角转半角、
 *  去括号内容、去空白/下划线/连字符/斜杠、小写；已知同义前缀与词形归一（isrequired→required、
 *  islog→log、queryfuturedate→futuredate、mandatory→required）。 */
export function normCodeHeader(h: unknown): string {
  const lines = String(h ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const text = lines.length <= 1
    ? String(h ?? '')
    : [lines[0]!, ...lines.slice(1).filter((line) => /[A-Za-z]/.test(line) && !/[一-鿿]/.test(line))].join(' ');
  let s = toHalfwidth(text)
    .replace(/[（(][^）)]*[）)]/g, '').replace(/[\s_\-/\\]/g, '').toLowerCase();
  s = s.replace(/^is(?=required|mandatory|log)/, '').replace(/^query(?=futuredate)/, '');
  return s === 'mandatory' ? 'required' : s;
}

const FREE_TEXT_HEADER_WORDS = ['text', 'message', 'description', 'comment', 'logic', 'condition', '依据', '说明', '备注', '报告', 'report'];
const LABEL_CODE_HEADERS = new Set(['pretext', 'formname', 'itemname']);

/** 编码列判定：排除自由文本/逻辑列与纯标签列（PreText/FormName 等）。 */
export function isCodeHeader(raw: unknown): boolean {
  const n = normCodeHeader(raw);
  if (!n || LABEL_CODE_HEADERS.has(n)) return false;
  return !FREE_TEXT_HEADER_WORDS.some((w) => n.includes(w));
}

/** 逻辑列判定：logic/condition/fire-when 类表头（中文判定逻辑/条件也算）。 */
export function isLogicHeader(raw: unknown): boolean {
  if (/判定逻辑|核查逻辑|^逻辑$|^条件$/.test(String(raw ?? '').trim())) return true;
  return /logic|condition|firewhen/.test(normCodeHeader(raw));
}

const CELL_BOOL: Record<string, string> = {
  true: 'true', yes: 'true', y: 'true', 1: 'true', 是: 'true',
  false: 'false', no: 'false', n: 'false', 0: 'false', 否: 'false',
};

/** 单元格归一值：布尔词统一 true/false；其余全角转半角+合并空白+trim+小写。 */
export function normCodeCell(v: unknown): string {
  const s = toHalfwidth(String(v ?? '')).replace(/\s+/g, ' ').trim().toLowerCase();
  return CELL_BOOL[s] ?? s;
}

export const codeColsOf = (header: unknown[]): number[] =>
  header.map((h, i) => (isCodeHeader(h) ? i : -1)).filter((i) => i >= 0);

export const logicColsOf = (header: unknown[]): number[] =>
  header.map((h, i) => (isLogicHeader(h) ? i : -1)).filter((i) => i >= 0);

const FIELD_OID_RE = /^(field|item).*oid$/;
const FORM_OID_RE = /^form.*oid$/;
export const fieldOidColOf = (header: unknown[]): number => header.findIndex((h) => FIELD_OID_RE.test(normCodeHeader(h)));
export const formOidColOf = (header: unknown[]): number => header.findIndex((h) => FORM_OID_RE.test(normCodeHeader(h)));

/** 字段布尔属性列：必填/Log/未来日期/不合规异常（表头归一后 required 精确、log 精确、future/conform 包含）。 */
export function isFieldAttrHeader(raw: unknown): boolean {
  const n = normCodeHeader(raw);
  return n === 'required' || n === 'log' || /future/.test(n) || /conform/.test(n);
}

const FIELD_ATTR_BOOL: Record<string, string> = { ...CELL_BOOL };

export function normFieldAttr(v: unknown): string {
  const s = normCodeCell(v);
  return FIELD_ATTR_BOOL[s] ?? s;
}

/** 访视别名：全角转半角、大写、去空白与 -_ 后归一常见访视写法；多值按分隔符归一为去重排序集合。
 *  排期记号统一为 V{周期}:D{天}（C/V/VISIT/CYCLE 前缀等价，(3N) 与 3N 等价，N 表示第 N 周期）；
 *  基线把多个排期访视连写（如 C1D8C2D8、C3D1C(3N)D1CND1(N≥3)）时拆成多个记号并丢弃括号注释。 */
export function visitAlias(value: unknown): string {
  const raw = String(value ?? '');
  if (!raw.trim()) return '';
  const parts = /[,，;；、/|]/.test(raw) ? raw.split(/[,，;；、/|]+/) : [raw];
  const tokens: string[] = [];
  for (const part of parts) tokens.push(...visitAliasTokens(part));
  return [...new Set(tokens.filter((token) => token !== ''))].sort().join(',');
}

const compactVisit = (value: unknown): string => toHalfwidth(value).toUpperCase().replace(/[\s\-_]+/g, '');

/** 排期记号扫描：CYCLE/VISIT/C/V + 周期（数字/3N/N，可带括号）+ DAY/D + 天。返回 null 表示整段不是纯排期记号串。 */
function scheduleTokens(compact: string): string[] | null {
  const re = /(?:CYCLE|VISIT|C|V)\(?(\d+N?|N)\)?(?:DAY|D)(\d+)/g;
  const tokens: string[] = [];
  let last = 0;
  for (const match of compact.matchAll(re)) {
    const index = match.index ?? 0;
    if (index > last) {
      const gap = compact.slice(last, index);
      if (!/^\((?:[^()]|\([^()]*\))*\)$/.test(gap)) return null;
    }
    tokens.push(`V${match[1]}:D${match[2]}`);
    last = index + match[0].length;
  }
  if (tokens.length === 0) return null;
  const tail = compact.slice(last);
  if (tail && !/^\((?:[^()]|\([^()]*\))*\)$/.test(tail)) return null;
  return tokens;
}

function visitAliasTokens(value: unknown): string[] {
  const compact = compactVisit(value);
  if (!compact) return [];
  if (/^(SCR|SCREEN|SCREENING)$/.test(compact) || /^筛选/.test(compact)) return ['SCR'];
  if (compact === 'BASELINE' || /^基线/.test(compact)) return ['BASELINE'];
  if (/^RANDOM/.test(compact) || /^随机/.test(compact)) return ['RANDOM'];
  if (/^UNSCHED/.test(compact) || /^不计划/.test(compact)) return ['UNSCHED'];
  if (/^V(?:\d+N?|N):D\d+$/.test(compact)) return [compact];
  const schedules = scheduleTokens(compact);
  if (schedules) return schedules;
  const visitOnly = /^(?:CYCLE|VISIT|C|V)\(?(\d+N?|N)\)?$/.exec(compact);
  if (visitOnly) return [`V${visitOnly[1]}`];
  return [compact];
}

// 基线 sheet 名实测量：SHC「Field Edit Checks」、2021「Edit Checks Rave」、BMD「items 」(尾空格)、
// GL「Edit Checks ALS」、DXP「ALS」、HMM「Auto Edit-Checks（Field Level）」；跨字段页别名：
// 基线「Edit Checks」(BMD 带尾空格)、HMM「Auto Edit-Checks（Cross Field）」；手工页
// HMM「Data listing(Manual review）」。识别不出且非治理页的归入 `Other:<原sheet名>`。
const GOVERNANCE_SHEET_RE = /\bcover\b|\bapproval\b|^version|\bversion\s+(history|control)\b|^instructions?\b|^readme\b|^toc\b|change\s*log|^log\b|glossary|^history\b|^sheet[12]$/i;

/** sheet 名 → 标准页名 / `Other:<原sheet名>` / null(治理页或空名)。
 *  在 resolveSheetPage 已有别名基础上覆盖中英文名、空格/大小写变体与 Visit Applicability 等页。 */
export function pageAlias(rawName: unknown): string | null {
  const original = String(rawName ?? '');
  const n = original.replace(/（/g, ' (').replace(/）/g, ') ').replace(/[-—–]/g, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
  if (!n) return null;
  if (/^dynamics?$/.test(n) || /^动态(?:检查|核查|逻辑)?$/.test(n)) return 'Dynamic';
  if (/manual\s*review/.test(n) || /人工(?:审核|审阅|评审|审查|复核)/.test(n)) return 'ManualReview';
  // 字段级页别名先判（比通用 Edit Checks 更具体），防止 GL「Edit Checks ALS」误入跨字段页。
  if (/field\s*edit\s*checks?/.test(n) || n === 'items' || n === 'item' || n === 'als'
    || /edit\s*checks?.*(field\s*level|rave)/.test(n) || /edit\s*checks?.*\bals\b/.test(n)
    || /^field\s*level/.test(n) || /字段.*(?:编辑)?(?:检查|核查)/.test(n) || /^字段级/.test(n)) return 'FieldEditChecks';
  if (/^edit\s*checks?/.test(n) || /edit\s*checks?.*cross\s*field/.test(n)
    || /^(?:跨字段|编辑|数据)(?:检查|核查)$/.test(n) || /^跨字段/.test(n)) return 'EditChecks';
  if (/visit\s*applicability/.test(n) || /访视适用/.test(n)) return 'Visit Applicability';
  if (/date\s*window/.test(n) || /日期窗|日期范围/.test(n)) return 'Date Window';
  if (/^form\s*design$/.test(n) || /表单设计/.test(n)) return 'Form Design';
  if (/^field\s*design$/.test(n) || /字段设计/.test(n)) return 'Field Design';
  if (GOVERNANCE_SHEET_RE.test(n)) return null;
  return `Other:${original}`;
}

export const resolveSheetPage = pageAlias;

/** 只返回四个标准页枚举；其他/治理页为 null（兼容 rc pageOfSheet）。 */
export function pageOfSheet(name: unknown): string | null {
  const page = pageAlias(name);
  return page && STANDARD_PAGE_SET.has(page) ? page : null;
}

/** 字段键别名：FormOID.FieldOID，忽略大小写与空白/_/-/./斜杠等分隔符差异。
 *  也接受单参数 "FormOID.FieldOID" 形式。 */
export function fieldKeyAlias(formOid: unknown, fieldOid?: unknown): string {
  const clean = (value: unknown): string => toHalfwidth(value).toLowerCase().replace(/[\s._\-/\\]+/g, '');
  if (fieldOid === undefined) {
    const whole = String(formOid ?? '');
    const dot = whole.indexOf('.');
    if (dot > 0) return fieldKeyAlias(whole.slice(0, dot), whole.slice(dot + 1));
    return clean(whole);
  }
  const form = clean(formOid);
  const field = clean(fieldOid);
  if (form && field) return `${form}.${field}`;
  return form || field;
}
