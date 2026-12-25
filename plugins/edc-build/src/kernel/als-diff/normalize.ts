/** 对照归一规则：全角转半角、去首尾空白、合并连续空格、大写；
 *  label 额外去末尾标点；访视 OID 额外做别名归一（筛选 / V1 / C1D8 形态）。 */

const TRAILING_PUNCTUATION = /[\s.,;:!?，。；：！？、…·"'“”‘’()（）[\]【】]+$/u;
const SCREENING_ALIASES = new Set(['SCR', 'SCREEN', 'SCREENING']);

/** 基础文本归一：NFKC（全角转半角）、合并连续空白、去首尾空白、大写。空值返回空串。 */
export function normalizeText(value: string | null | undefined): string {
  if (value === null || value === undefined) return '';
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim().toUpperCase();
}

/** 标签归一：在基础文本归一之上再去掉末尾标点。 */
export function normalizeLabel(value: string | null | undefined): string {
  const normalized = normalizeText(value);
  return normalized.replace(TRAILING_PUNCTUATION, '').trim();
}

/** OID 归一（访视外的 OID / 名称）。 */
export function normalizeOid(value: string | null | undefined): string {
  return normalizeText(value);
}

/** 访视 OID 归一并做别名归一：
 *  - SCR / SCREEN / SCREENING / 筛选* → SCR
 *  - V1 / C1 / Visit 1 → V1
 *  - C1D8 / V1D8 / V1:D8 → V1:D8 */
export function normalizeVisitOid(value: string | null | undefined): string {
  const base = normalizeText(value);
  if (!base) return '';
  if (SCREENING_ALIASES.has(base) || base.startsWith('筛选')) return 'SCR';
  const cycleDay = /^C0*(\d+)\s*D0*(\d+)$/.exec(base);
  if (cycleDay) return `V${Number(cycleDay[1])}:D${Number(cycleDay[2])}`;
  const colonCycleDay = /^V0*(\d+)\s*:?\s*D0*(\d+)$/.exec(base);
  if (colonCycleDay) return `V${Number(colonCycleDay[1])}:D${Number(colonCycleDay[2])}`;
  const visitNumber = /^(?:V|C|VISIT\s*)0*(\d+)$/.exec(base);
  if (visitNumber) return `V${Number(visitNumber[1])}`;
  return base;
}

/** 字符串属性比对：两侧归一无值都算空（跳过，不算差异）；一侧空一侧非空算差异；否则比较归一结果。 */
export function textAttributeDiffers(
  left: string | null | undefined,
  right: string | null | undefined,
  mode: 'text' | 'label' = 'text',
): boolean {
  const normalize = mode === 'label' ? normalizeLabel : normalizeText;
  const a = normalize(left);
  const b = normalize(right);
  if (!a && !b) return false;
  if (!a || !b) return true;
  return a !== b;
}

/** 布尔属性比对：两侧均为 null 跳过；一侧 null 一侧有值算差异；否则严格比较。 */
export function booleanAttributeDiffers(left: boolean | null, right: boolean | null): boolean {
  if (left === null && right === null) return false;
  if (left === null || right === null) return true;
  return left !== right;
}

/** 访视 OID 集合比对：归一后按集合比较；两侧都空跳过，一侧空一侧非空算差异。 */
export function visitSetDiffers(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left.map(normalizeVisitOid).filter(Boolean));
  const b = new Set(right.map(normalizeVisitOid).filter(Boolean));
  if (a.size === 0 && b.size === 0) return false;
  if (a.size !== b.size) return true;
  for (const value of a) if (!b.has(value)) return true;
  return false;
}
