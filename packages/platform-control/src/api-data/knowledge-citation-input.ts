/** 控制面直接复用知识访问端口的事实类型。历史单页文本仅在展示边界兼容。 */
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';

type KnowledgeFact = Awaited<ReturnType<NonNullable<KnowledgeAccess['runCitationFacts']>>>[number];
export type RunCitationFact = Omit<KnowledgeFact, 'pageSet'> & {
  readonly pageSet?: KnowledgeFact['pageSet'] | string;
};

/** 一条知识引用的原始要素（工作台 KnowledgeCitationInput 的镜像形状）。 */
export interface KnowledgeCitationInput {
  readonly validationReceiptId?: string;
  readonly lastValidationAttempt?: { id: string; scope: string; passed: boolean; at?: string };
  /** 来源（方法出处）。 */
  readonly source?: string;
  /** 适用性（适用范围）。 */
  readonly applicability?: string;
  /** 反例（不适用情形）。 */
  readonly counterExamples?: readonly string[];
  /** 验证范围。 */
  readonly validationScope?: string;
}

/** 由页集合与 EDC 族拼适用性文案：两者都缺则不给；只有其一就只写其一。 */
function textList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return [];
  return value.map((item: string) => item.trim()).filter(Boolean);
}

function applicabilityOf(pageSet: RunCitationFact['pageSet'], edcFamilies: readonly string[]): string | undefined {
  const parts: string[] = [];
  const pages = textList(typeof pageSet === 'string' ? [pageSet] : pageSet);
  const families = textList(edcFamilies);
  if (pages.length) parts.push(`页集合 ${pages.join('、')}`);
  if (families.length) parts.push(`EDC 族 ${families.join('、')}`);
  return parts.length > 0 ? parts.join('；') : undefined;
}

/** 由一条运行引用事实推导工作台引用四要素：来源取定位，适用性由页集合与 EDC 族拼成，
 *  反例取冲突清单（空清单不给），验证范围有记录才给。纯函数，任何输入都不抛错。 */
export function knowledgeCitationInputOf(fact: RunCitationFact): KnowledgeCitationInput {
  const citation: { -readonly [K in keyof KnowledgeCitationInput]: KnowledgeCitationInput[K] } = {};
  if (!fact || typeof fact !== 'object') return citation;
  if (typeof fact.locator === 'string') citation.source = fact.locator;
  const applicability = applicabilityOf(fact.pageSet, fact.edcFamilies);
  if (applicability !== undefined) citation.applicability = applicability;
  const conflicts = textList(fact.conflictsWith);
  if (conflicts.length) citation.counterExamples = conflicts;
  if (typeof fact.validationScope === 'string' && fact.validationScope.trim() !== '') {
    citation.validationScope = fact.validationScope;
  }
  if (typeof fact.validationReceiptId === 'string' && fact.validationReceiptId.trim() && citation.validationScope) {
    citation.validationReceiptId = fact.validationReceiptId;
  }
  const attempt = fact.lastValidationAttempt;
  if (attempt && typeof attempt.id === 'string' && typeof attempt.scope === 'string' && typeof attempt.passed === 'boolean') {
    citation.lastValidationAttempt = { id: attempt.id, scope: attempt.scope, passed: attempt.passed,
      ...(typeof attempt.at === 'string' ? { at: attempt.at } : {}) };
  }
  return citation;
}

/** 运行知识引用端点的响应体：每条事实一个引用要素对象，顺序与输入一致。 */
export function knowledgeCitationsResponse(facts: readonly RunCitationFact[]): { items: KnowledgeCitationInput[] } {
  return { items: facts.map((fact) => knowledgeCitationInputOf(fact)) };
}

/** 工作台展示用的一条引用：四要素字段恒在，缺失如实为 null；unknown 标记是否有要素缺失。 */
export interface KnowledgeCitationDisplayItem {
  readonly validationReceiptId?: string;
  readonly lastValidationAttempt?: { id: string; scope: string; passed: boolean; at?: string };
  readonly source: string | null;
  readonly applicability: string | null;
  readonly counterExamples: readonly string[] | null;
  readonly validationScope: string | null;
  readonly unknown: boolean;
}

/** 引用输入 → 展示项：缺的要素不补齐，置 null 并让 unknown 为 true。 */
export function knowledgeCitationDisplayItemOf(citation: KnowledgeCitationInput): KnowledgeCitationDisplayItem {
  const source = citation.source !== undefined && citation.source.trim() !== '' ? citation.source : null;
  const applicability = citation.applicability !== undefined && citation.applicability.trim() !== ''
    ? citation.applicability
    : null;
  const counterExamples = citation.counterExamples !== undefined && citation.counterExamples.length > 0
    ? citation.counterExamples
    : null;
  const validationScope = citation.validationScope !== undefined && citation.validationScope.trim() !== ''
    ? citation.validationScope
    : null;
  return {
    source,
    applicability,
    counterExamples,
    validationScope,
    ...(citation.validationReceiptId ? { validationReceiptId: citation.validationReceiptId } : {}),
    ...(citation.lastValidationAttempt ? { lastValidationAttempt: citation.lastValidationAttempt } : {}),
    unknown: source === null || applicability === null || counterExamples === null || validationScope === null,
  };
}

/** 知识引用展示端点的响应体：每条引用一个展示项，顺序与输入一致。 */
export function knowledgeCitationsDisplayOf(
  citations: readonly KnowledgeCitationInput[],
): { items: KnowledgeCitationDisplayItem[] } {
  return { items: citations.map((citation) => knowledgeCitationDisplayItemOf(citation)) };
}
