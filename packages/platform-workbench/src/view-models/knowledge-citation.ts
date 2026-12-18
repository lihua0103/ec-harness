/** KNW-17 知识引用展示的视图模型：来源、适用性、反例、验证范围四要素。
 *
 *  展示页四要素齐全才算完整；缺失要素如实标 known: false / value: null，不补齐、不编造。
 */

/** 一条知识引用的原始要素；各字段都可能缺省。 */
export interface KnowledgeCitationInput {
  readonly validationReceiptId?: string;
  readonly lastValidationAttempt?: { id: string; scope: string; passed: boolean; at?: string };
  /** 来源（方法出处）。 */
  source?: string;
  /** 适用性（适用范围）。 */
  applicability?: string;
  /** 反例（不适用情形）。 */
  counterExamples?: readonly string[];
  /** 验证范围。 */
  validationScope?: string;
}

/** 四要素的文案键（与 view-model-strings 的键一致）。 */
export type KnowledgeCitationElementKey =
  | 'citation.source'
  | 'citation.applicability'
  | 'citation.counterExamples'
  | 'citation.validationScope';

/** 引用要素：known 为 false 表示该项缺失，界面显示「未知」。 */
export interface KnowledgeCitationElement {
  key: KnowledgeCitationElementKey;
  value: string | null;
  known: boolean;
}

const ELEMENT_KEYS: readonly KnowledgeCitationElementKey[] = [
  'citation.source',
  'citation.applicability',
  'citation.counterExamples',
  'citation.validationScope',
];

/** 显示值：非空字符串原样保留；缺省、空串、空列表一律 null。 */
function displayValue(value: string | readonly string[] | undefined): string | null {
  if (typeof value === 'string') return value.trim() !== '' ? value : null;
  if (Array.isArray(value)) {
    const items = value.filter((item) => typeof item === 'string' && item.trim() !== '');
    return items.length > 0 ? items.join('; ') : null;
  }
  return null;
}

/** 引用四要素各一条：value 缺失为 null，known 如实标记。 */
export function knowledgeCitationView(citation: KnowledgeCitationInput): KnowledgeCitationElement[] {
  const values: Record<KnowledgeCitationElementKey, string | readonly string[] | undefined> = {
    'citation.source': citation.source,
    'citation.applicability': citation.applicability,
    'citation.counterExamples': citation.counterExamples,
    'citation.validationScope': citation.validationScope,
  };
  return ELEMENT_KEYS.map((key) => {
    const value = displayValue(values[key]);
    return { key, value, known: value !== null };
  });
}

/** 四要素全部 known 才算引用完整；缺任一要素都返回 false。 */
export function isCitationComplete(view: readonly KnowledgeCitationElement[]): boolean {
  return view.length === ELEMENT_KEYS.length && view.every((element) => element.known);
}

/** 多条引用的列表视图：count 为条数，items 为空时 empty 为 true（条目缺要素不算空）。 */
export function knowledgeCitationListView(items: readonly KnowledgeCitationInput[]): {
  count: number;
  empty: boolean;
  views: readonly ReturnType<typeof knowledgeCitationView>[];
} {
  return {
    count: items.length,
    empty: items.length === 0,
    views: items.map((item) => knowledgeCitationView(item)),
  };
}
