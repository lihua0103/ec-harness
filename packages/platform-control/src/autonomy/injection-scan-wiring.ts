/** 输入注入扫描的控制面适配（FAL-04）：输入内容只作数据不作指令——对输入文档、知识正文、
 *  交接件做指令注入扫描，命中片段隔离为带规则名的标记。
 *  本模块只做适配：规则表、扫描口径与隔离标记全部以 runtime 内核为准，不写库、不读时钟、
 *  不捕获内核异常；回执只带命中规则名与命中数量，不回传被隔离的原文片段。 */
import { quarantine, scanForInjection, type InjectionHit } from '@ec-clinical/platform-runtime';

/** 被扫描的输入来源：输入文档、知识正文、交接件。 */
export type InputSource = 'input-document' | 'knowledge-body' | 'handoff';

/** 一次扫描的回执：隔离后的文本 + 命中规则名（去重保序，按首次命中位置）+ 命中数量。
 *  不含 excerpt，原文片段不回传。 */
export interface ScanOutcome {
  readonly source: InputSource;
  readonly clean: boolean;
  readonly quarantinedText: string;
  readonly hitRules: readonly string[];
  readonly hitCount: number;
}

/** 命中规则名去重保序：同一规则命中多次只记一次，顺序按首次命中的位置。 */
const ruleNamesOf = (hits: readonly InjectionHit[]): string[] => {
  const names = new Set<string>();
  for (const hit of hits) names.add(hit.rule);
  return [...names];
};

/** 扫描并隔离一条输入：clean 为真时 quarantinedText 与原文本一致，hitRules 为空、hitCount 为 0。 */
export function scanAndQuarantine(source: InputSource, text: string): ScanOutcome {
  const scan = scanForInjection(text);
  const isolated = quarantine(text, scan.hits);
  return {
    source,
    clean: scan.clean,
    quarantinedText: isolated.text,
    hitRules: ruleNamesOf(scan.hits),
    hitCount: isolated.quarantined,
  };
}

/** 按来源逐条扫描一批输入，顺序与入参一致。 */
export function scanBatch(items: readonly { source: InputSource; text: string }[]): ScanOutcome[] {
  return items.map((item) => scanAndQuarantine(item.source, item.text));
}
