/** 缺陷召回影响（DLV-05）：从程序、规则、环境版本三类缺陷引用追到受影响交付物、Run 与接收对象；
 *  证据不足如实记 UNKNOWN 不猜测；全部纯函数，不改入参。 */

/** 召回影响域错误：携带稳定错误码，message 为人读补充。 */
export class RecallImpactError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** 缺陷引用：程序引用、规则引用列表、环境版本三类，可任缺；三类全空视为无效缺陷。 */
export interface DefectRef {
  programRef?: string;
  ruleRefs?: readonly string[];
  environmentVersion?: string;
}

/** 交付物事实：与缺陷同类的三类引用，哪类没有事实哪类如实缺。 */
export interface DeliveredArtifactFacts {
  programRef?: string;
  ruleRefs?: readonly string[];
  environmentVersion?: string;
}

/** 已交付工件：交付 id、当前状态、接收对象、Run 与交付物事实。 */
export interface DeliveredArtifact {
  deliveryId: string;
  state: string;
  recipients: readonly string[];
  runId?: string;
  facts: DeliveredArtifactFacts;
}

/** 单个受影响交付物：matchedBy 记命中的缺陷引用；runId 缺失如实记 null。 */
export interface ImpactedDelivery {
  deliveryId: string;
  runId: string | null;
  recipients: readonly string[];
  matchedBy: readonly string[];
  alreadyWithdrawn: boolean;
}

/** 召回影响结论：受影响交付物、去重排序后的受影响 Run 与接收对象、证据不足清单。 */
export interface RecallImpact {
  defectKey: string;
  impacted: readonly ImpactedDelivery[];
  impactedRuns: readonly string[];
  recipients: readonly string[];
  unknown: readonly string[];
}

/** 深冻结返回对象：数组与嵌套对象一并冻结，保证结论不可变。 */
const deepFreeze = <T>(value: T): T => {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
  }
  return Object.freeze(value) as T;
};

/** 引用是否给出了文本：undefined 与纯空白都视为没有给出。 */
const hasText = (value: string | undefined): boolean => typeof value === 'string' && value.trim() !== '';

/** 比较用的规范引用：去首尾空白；两侧都按此规范化后再比，避免纯空白差异静默漏匹配。 */
const normalizedRef = (value: string): string => value.trim();

/** 可缺省引用的规范文本：没给出文本（undefined 或纯空白）返回 undefined，否则去首尾空白。 */
const normalizedText = (value: string | undefined): string | undefined =>
  hasText(value) ? (value as string).trim() : undefined;

/** 缺陷键：按固定顺序拼接给出的引用，供台账与报告引用。 */
const defectKeyOf = (defect: DefectRef): string => {
  const parts: string[] = [];
  if (hasText(defect.programRef)) parts.push(`program:${defect.programRef}`);
  for (const rule of defect.ruleRefs ?? []) {
    if (hasText(rule)) parts.push(`rule:${rule}`);
  }
  if (hasText(defect.environmentVersion)) parts.push(`environment:${defect.environmentVersion}`);
  return parts.join('|');
};

/** 构建召回影响：逐交付物比对三类引用，任一命中即受影响并记命中的引用；
 *  缺陷给了某类引用而交付物该类没有事实的，交付 id 进 unknown（证据不足记 UNKNOWN，不猜）；
 *  受影响 Run 与接收对象去重并按字典序排序，保证结果确定。 */
export function buildRecallImpact(input: { defect: DefectRef; deliveries: readonly DeliveredArtifact[] }): RecallImpact {
  const defect = input.defect;
  const defectProgram = normalizedText(defect.programRef);
  const defectEnvironment = normalizedText(defect.environmentVersion);
  const wantsProgram = defectProgram !== undefined;
  const wantsEnvironment = defectEnvironment !== undefined;
  const wantedRules = (defect.ruleRefs ?? []).filter((rule) => hasText(rule));
  if (!wantsProgram && wantedRules.length === 0 && !wantsEnvironment) {
    throw new RecallImpactError('RECALL_DEFECT_REF_EMPTY', '缺陷未给出程序、规则、环境版本任一类引用');
  }
  /** 缺陷规则引用按去空白后去重（保持首次出现顺序），同一 rule 只记一次命中。 */
  const wantedRuleSet = new Set(wantedRules.map((rule) => normalizedRef(rule)));
  const unknown = new Set<string>();
  const impacted: ImpactedDelivery[] = [];
  for (const delivery of input.deliveries) {
    const matchedBy: string[] = [];
    /** 命中记录按首次出现去重：同一引用重复给出不重复记。 */
    const addMatchedBy = (entry: string): void => {
      if (!matchedBy.includes(entry)) matchedBy.push(entry);
    };
    if (wantsProgram) {
      const artifactProgram = normalizedText(delivery.facts.programRef);
      if (artifactProgram === undefined) unknown.add(delivery.deliveryId);
      else if (artifactProgram === defectProgram) addMatchedBy(`program:${artifactProgram}`);
    }
    if (wantedRuleSet.size > 0) {
      const artifactRules = delivery.facts.ruleRefs ?? [];
      if (artifactRules.length === 0) unknown.add(delivery.deliveryId);
      const artifactRuleSet = new Set(artifactRules.map((rule) => normalizedRef(rule)));
      for (const rule of wantedRuleSet) {
        if (artifactRuleSet.has(rule)) addMatchedBy(`rule:${rule}`);
      }
    }
    if (wantsEnvironment) {
      const artifactEnvironment = normalizedText(delivery.facts.environmentVersion);
      if (artifactEnvironment === undefined) unknown.add(delivery.deliveryId);
      else if (artifactEnvironment === defectEnvironment) addMatchedBy(`environment:${artifactEnvironment}`);
    }
    if (matchedBy.length > 0) {
      impacted.push({
        deliveryId: delivery.deliveryId,
        runId: delivery.runId ?? null,
        recipients: [...delivery.recipients],
        matchedBy,
        alreadyWithdrawn: delivery.state === 'WITHDRAWN',
      });
    }
  }
  return deepFreeze({
    defectKey: defectKeyOf(defect),
    impacted,
    impactedRuns: [...new Set(impacted.flatMap((entry) => (entry.runId === null ? [] : [entry.runId])))].sort(),
    recipients: [...new Set(impacted.flatMap((entry) => [...entry.recipients]))].sort(),
    unknown: [...unknown].sort(),
  });
}
