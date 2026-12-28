/** 统一检索分词（AC-28）：中文/日韩汉字按 2-gram 切分，拉丁字母与数字按词切分并小写。
 *  纯应用层实现，不依赖 PG 扩展；查询与条目正文共用同一规则，避免依赖空格分词导致中文召回为 0。 */

const LATIN_WORD = /[a-z0-9][a-z0-9_.-]*/g;
const HAN_RUN = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;

function normalizeText(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

/** 文本 → 去重词元列表（保持出现顺序；只保留长度 ≥2 的词元）。 */
export function tokenizeKnowledgeText(text: string): string[] {
  const normalized = normalizeText(text);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (token: string): void => {
    const clean = token.replace(/[_.-]+$/g, '');
    if (clean.length < 2 || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const match of normalized.matchAll(LATIN_WORD)) push(match[0]);
  for (const match of normalized.matchAll(HAN_RUN)) {
    const run = match[0];
    if (run.length < 2) continue;
    for (let i = 0; i < run.length - 1; i += 1) push(run.slice(i, i + 2));
  }
  return out;
}

/** 查询文本 → 有界词元（默认最多 12 个，避免长问句生成过多 LIKE 条件）。 */
export function tokenizeKnowledgeQuery(text: string, limit = 12): string[] {
  const bounded = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 12;
  return tokenizeKnowledgeText(text).slice(0, bounded);
}

/** 条目正文与查询的词元命中数（0 表示无词法命中）。 */
export function tokenHitCount(text: string, queryTokens: readonly string[]): number {
  const lower = normalizeText(text);
  let hits = 0;
  for (const token of queryTokens) {
    if (token.length >= 2 && lower.includes(token)) hits += 1;
  }
  return hits;
}
