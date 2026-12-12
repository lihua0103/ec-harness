/** 控制面 → 工作台的知识引用入参纯映射（只做字段映射，不读库、不写库、无副作用）。
 *
 *  合同来源：packages/platform-workbench/src/view-models/knowledge-citation.ts 的
 *  `KnowledgeCitationInput`（`knowledgeCitationView` 的入参同构）。控制面不 import
 *  工作台包，这里只做结构相同的镜像；事实形状同知识包的运行引用事实（同构镜像，
 *  不 import 知识包）。缺的要素如实不设，由工作台侧标「未知」，不补齐、不编造。
 */

/** 一条运行对知识的引用事实（同知识包 RunCitationFact 的镜像形状）。 */
export interface RunCitationFact {
  /** 所属 Run id。 */
  readonly runId: string;
  /** 被引用的知识条目 id。 */
  readonly knowledgeId: string;
  /** 引用时的知识修订号。 */
  readonly revision: number;
  /** 引用时的知识内容摘要。 */
  readonly contentDigest: string;
  /** 引用方（规则 id / 执行者等）。 */
  readonly citedBy: string;
  /** 引用发生时间（ISO 字符串）。 */
  readonly citedAt: string;
  /** 方法出处定位（页码/单元格）。 */
  readonly locator: string;
  /** 引用发生时的场景族（缺省表示未记录）。 */
  readonly scenarioFamily?: string;
  /** 引用发生时的页集合（缺省表示未记录）。 */
  readonly pageSet?: string;
  /** 引用发生时的 EDC 族清单。 */
  readonly edcFamilies: readonly string[];
  /** 与该知识相冲的其他知识 id（反例）。 */
  readonly conflictsWith: readonly string[];
  /** 验证范围（缺省表示未记录）。 */
  readonly validationScope?: string;
}

/** 一条知识引用的原始要素（工作台 KnowledgeCitationInput 的镜像形状）。 */
export interface KnowledgeCitationInput {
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
function applicabilityOf(pageSet: string | undefined, edcFamilies: readonly string[]): string | undefined {
  const parts: string[] = [];
  if (pageSet !== undefined && pageSet.trim() !== '') parts.push(`页集合 ${pageSet}`);
  if (edcFamilies.length > 0) parts.push(`EDC 族 ${edcFamilies.join('、')}`);
  return parts.length > 0 ? parts.join('；') : undefined;
}

/** 由一条运行引用事实推导工作台引用四要素：来源取定位，适用性由页集合与 EDC 族拼成，
 *  反例取冲突清单（空清单不给），验证范围有记录才给。纯函数，任何输入都不抛错。 */
export function knowledgeCitationInputOf(fact: RunCitationFact): KnowledgeCitationInput {
  const citation: { -readonly [K in keyof KnowledgeCitationInput]: KnowledgeCitationInput[K] } = {
    source: fact.locator,
  };
  const applicability = applicabilityOf(fact.pageSet, fact.edcFamilies);
  if (applicability !== undefined) citation.applicability = applicability;
  if (fact.conflictsWith.length > 0) citation.counterExamples = fact.conflictsWith;
  if (fact.validationScope !== undefined && fact.validationScope.trim() !== '') {
    citation.validationScope = fact.validationScope;
  }
  return citation;
}

/** 运行知识引用端点的响应体：每条事实一个引用要素对象，顺序与输入一致。 */
export function knowledgeCitationsResponse(facts: readonly RunCitationFact[]): { items: KnowledgeCitationInput[] } {
  return { items: facts.map((fact) => knowledgeCitationInputOf(fact)) };
}

/** 工作台展示用的一条引用：四要素字段恒在，缺失如实为 null；unknown 标记是否有要素缺失。 */
export interface KnowledgeCitationDisplayItem {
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
    unknown: source === null || applicability === null || counterExamples === null || validationScope === null,
  };
}

/** 知识引用展示端点的响应体：每条引用一个展示项，顺序与输入一致。 */
export function knowledgeCitationsDisplayOf(
  citations: readonly KnowledgeCitationInput[],
): { items: KnowledgeCitationDisplayItem[] } {
  return { items: citations.map((citation) => knowledgeCitationDisplayItemOf(citation)) };
}
