/** 去项目化卫生闸（设计 5.2 / 表 10）。
 *  裁决归代码：强制关卡，不通过即拒绝写入并只回报命中类别与计数，绝不回显命中原文。
 *  检查项：项目标识、文件与结构标识、个体与站点标识、原文片段、方案特异性参数与逻辑、
 *  改写后复检、元数据字段；五要素不齐也拒绝。标识词典是受治理的外部配置（不在知识库内），
 *  由调用方每次注入；本模块不持久化词典，也不持久化待检文本。 */
import { scanRealDataHits } from '../hygiene.js';
import { asStringArray, nonEmpty, type FiveElements } from './types.js';

export type UnifiedHygieneCategory =
  | 'PROJECT_IDENTIFIER'
  | 'FILE_STRUCTURE_IDENTIFIER'
  | 'INDIVIDUAL_SITE_IDENTIFIER'
  | 'VERBATIM_SPAN'
  | 'PROTOCOL_SPECIFIC'
  | 'REWRITE_RECHECK'
  | 'METADATA_FIELD'
  | 'TEMPLATE_BINARY'
  | 'ELEMENTS_INCOMPLETE';

export interface HygieneDictionary {
  /** 受治理词典：项目编号、项目代号、申办方内部名称、中心/医院名称等。 */
  projectIdentifiers?: readonly string[];
  /** 原件文件名、工作表名、字段显示名等结构与字段标识。 */
  structuralIdentifiers?: readonly string[];
}

export interface UnifiedHygieneInput {
  fiveElements?: Partial<FiveElements>;
  metadata?: Record<string, unknown>;
  /** 原件文本（只在本次检查内存中使用，不落库、不进日志）；用于连续片段阈值比对。 */
  sourceText?: string;
  /** 同义改写/拆分/翻译后的变体文本；与原文一起重复执行全部检查。 */
  rewrittenVariants?: readonly string[];
  dictionary?: HygieneDictionary;
  /** 连续原文阈值：默认 12 个汉字或 6 个英文单词。 */
  verbatimCjkLength?: number;
  verbatimEnglishWords?: number;
}

export interface UnifiedHygieneResult {
  decision: 'ALLOW' | 'REJECT';
  rejectedCategories: UnifiedHygieneCategory[];
  counts: Partial<Record<UnifiedHygieneCategory, number>>;
  fiveElementsComplete: boolean;
}

const DEFAULT_CJK_VERBATIM = 12;
const DEFAULT_EN_WORDS = 6;

const SENSITIVE_PATTERNS: ReadonlyArray<{ category: UnifiedHygieneCategory; pattern: RegExp }> = [
  { category: 'FILE_STRUCTURE_IDENTIFIER', pattern: /(?<![A-Za-z])[A-Za-z]:[\\/][^\s"'<>|，。；]{3,}/g },
  { category: 'FILE_STRUCTURE_IDENTIFIER', pattern: /\\\\[A-Za-z0-9._-]+\\[^\s"'<>|，。；]{2,}/g },
  { category: 'FILE_STRUCTURE_IDENTIFIER', pattern: /(?<![\w/.-])\/(?:home|Users|mnt|media|srv|opt)\/[^\s"'<>|，。；]{3,}/g },
  { category: 'FILE_STRUCTURE_IDENTIFIER', pattern: /(?:^|[\s"'(（【])(?:[^\s"'<>|，。；/\\]{1,80}\.(?:xlsx|xlsm|xls|csv|pdf|docx|doc|sas7bdat|sas|rds|zip|xml))(?=$|[\s"'）)】,，。；])/gi },
  { category: 'FILE_STRUCTURE_IDENTIFIER', pattern: /(?:文件名|文件名称|工作表名|工作表名称|sheet\s*名?|页签名?|路径|文件路径)\s*[:：=]\s*\S+/gi },
  { category: 'INDIVIDUAL_SITE_IDENTIFIER', pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g },
  { category: 'INDIVIDUAL_SITE_IDENTIFIER', pattern: /(?<![0-9A-Za-z-])1[3-9]\d{9}(?![0-9A-Za-z-])/g },
  { category: 'INDIVIDUAL_SITE_IDENTIFIER', pattern: /(?<![0-9A-Za-z-])\d{17}[0-9Xx](?![0-9A-Za-z-])/g },
  { category: 'PROJECT_IDENTIFIER', pattern: /(?<![A-Za-z0-9_-])[A-Z]{2,8}-\d{3,}(?:-[A-Z0-9]{1,8})*(?![A-Za-z0-9_-])/g },
  { category: 'PROJECT_IDENTIFIER', pattern: /(?:项目名称|项目名|项目代号|项目编号|项目编码|方案名称|方案编号|方案号|方案代号|研究名称|研究编号|研究方案号)\s*[:：=#-]\s*\S+/g },
  { category: 'PROJECT_IDENTIFIER', pattern: /(?:^|[^A-Za-z0-9])(?:NCT[-_ ]?\d{6,}|ChiCTR[-_ ]?[A-Za-z0-9]{6,}|EudraCT[-_ ]?\d{4}-\d{6}-\d{2}|ISRCTN[-_ ]?\d{6,})(?=$|[^A-Za-z0-9])/gi },
];

/** 方案特异性参数与逻辑：只有具体数值/具体限定才命中；参数化表述（如“按方案参数配置”）放行。 */
const PROTOCOL_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:访视窗口|窗口期).{0,24}(?:±|\+|-|至|到|为)?\s*\d+\s*(?:天|日|小时|周)/g,
  /第\s*\d+\s*(?:[-~～至到])\s*\d+\s*(?:天|日|小时|周)/g,
  /(?:实验室阈值|阈值|参考范围|正常范围|cut-?off|threshold).{0,24}(?:\d+(?:\.\d+)?\s*(?:mg|g|mmol|μmol|umol|U\/L|%|次|天|周|个月|岁))/gi,
  /(?:大于|小于|高于|低于|≥|≤|>|<)\s*\d+(?:\.\d+)?\s*(?:mg|g|mmol|μmol|umol|U\/L|%|次|天|周|个月|岁)/gi,
  /(?:合并用药|禁用|禁止使用|不允许使用|合并使用).{0,24}(?:\d+\s*(?:天|周|月|日)|[A-Za-z]{3,}\b)/gi,
  /(?:研究人群|入组标准|入选标准|排除标准)\s*[:：=]\s*(?!.*(?:参数|方案|配置|定义|规定|占位))/i,
  /(?:主要终点|次要终点|主要疗效终点|终点定义)\s*[:：=]\s*(?!.*(?:参数|方案|配置|定义|规定|占位))/i,
];
const PARAMETERIZED_MARKER = /(?:参数化?|方案(?:定义|配置|提供|规定)|按方案|配置项|占位符|placeholder|as configured|configured by protocol)/i;

const METADATA_FORBIDDEN_KEY = /^(?:project(?:Id|Name|Code|Ref|Identifier)?|sponsor(?:Name|Id)?|site(?:Id|Name|Code)?|subject(?:Id|Code)?|patient(?:Id|Code|Name)?|file(?:Name|Path|Ref)?|originalFile(?:Name|Path)?|workbook(?:Name|Path)?|worksheet(?:Name)?|protocol(?:Id|Code|No|Number)?|study(?:Id|Code|No|Number)?|fieldDisplayNames?|center(?:Id|Name)?)$/i;

const ALLOWED_METADATA_KEYS = new Set([
  'runId', 'pluginId', 'scenario', 'decisionPointId', 'taskId', 'trigger', 'revision',
  'registeredAt', 'createdAt', 'updatedAt', 'at', 'type', 'keyVersion', 'fileRef', 'source', 'taskRef',
]);

function normalize(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/​|‌|‍|﻿/g, '');
}

function compact(value: string): string {
  return normalize(value).replace(/[\s"'`.,;:!?()[\]{}<>，。；：！？（）【】《》、\-_/\\]+/g, '');
}

function countMatches(text: string, pattern: RegExp): number {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  return (text.match(global) ?? []).length;
}

function stringsOfFiveElements(elements: Partial<FiveElements>): string[] {
  const out: string[] = [];
  for (const value of [elements.conclusion, elements.reason, elements.method]) {
    if (typeof value === 'string' && value.trim()) out.push(value);
  }
  for (const list of [elements.applicability, elements.counterexample]) {
    if (Array.isArray(list)) for (const item of list) if (typeof item === 'string' && item.trim()) out.push(item);
  }
  return out;
}

function collectMetadataStrings(value: unknown, out: string[], path: string[] = [], depth = 0): void {
  if (depth > 8) return;
  if (typeof value === 'string') {
    // 扫描元数据里的全部字符串（含来源指针/文件引用/任务引用），仅放行内部标识与时间戳键。
    const leaf = path[path.length - 1] ?? '';
    if (!ALLOWED_METADATA_KEYS.has(leaf)) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectMetadataStrings(item, out, path, depth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      collectMetadataStrings(child, out, [...path, key], depth + 1);
    }
  }
}

/** 元数据字段扫描：项目引用/文件/站点/个体等标识字段只要非空就拒绝；其余字段扫描敏感形态。 */
export function metadataRejectionCount(metadata: Record<string, unknown> | undefined): number {
  if (!metadata || typeof metadata !== 'object') return 0;
  let hits = 0;
  const visit = (value: unknown, path: string[], depth: number): void => {
    if (depth > 8) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, path, depth + 1);
      return;
    }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (ALLOWED_METADATA_KEYS.has(key)) continue;
        if (METADATA_FORBIDDEN_KEY.test(key) && child !== undefined && child !== null && child !== ''
            && !(Array.isArray(child) && child.length === 0)
            && (typeof child !== 'object' || Array.isArray(child))) {
          hits += 1;
        }
        visit(child, [...path, key], depth + 1);
      }
    }
  };
  visit(metadata, [], 0);
  return hits;
}

function textHits(text: string, dictionary: HygieneDictionary, sourceText: string | undefined, options: {
  cjkLength: number; enWords: number;
}): Partial<Record<UnifiedHygieneCategory, number>> {
  const counts: Partial<Record<UnifiedHygieneCategory, number>> = {};
  const add = (category: UnifiedHygieneCategory, count = 1): void => {
    if (count > 0) counts[category] = (counts[category] ?? 0) + count;
  };
  const normalized = normalize(text);
  const casePreserved = text.normalize('NFKC').replace(/​|‌|‍|﻿/g, '');
  for (const { category, pattern } of SENSITIVE_PATTERNS) {
    // 项目代号等形态区分大小写（ABC-1234），在保留大小写的归一化文本上匹配。
    const count = countMatches(casePreserved, pattern);
    if (count > 0) add(category, count);
  }
  const real = scanRealDataHits(normalized);
  const labeledProject = countMatches(normalized,
    /(?:项目名称|项目名|项目代号|项目编号|项目编码|方案名称|方案编号|方案号|方案代号|研究名称|研究编号|研究方案号)\s*[:：=#-]\s*\S+/g);
  for (const [category, count] of Object.entries(real)) {
    if (!count) continue;
    if (category === 'LABELED_ID_ZH') {
      const individual = Math.max(0, count - labeledProject);
      if (individual > 0) add('INDIVIDUAL_SITE_IDENTIFIER', individual);
      continue;
    }
    if (category === 'SUBJECT_ID' || category === 'SUBJECT_ID_ZH' || category === 'PATIENT_INFO_ZH'
        || category === 'SITE_ID' || category === 'SITE_ZH') {
      add('INDIVIDUAL_SITE_IDENTIFIER', count);
    } else if (category === 'STUDY_CODE' || category === 'STUDY_CODE_ZH' || category === 'PROJECT_CODE') {
      add('PROJECT_IDENTIFIER', count);
    } else {
      add('PROTOCOL_SPECIFIC', count);
    }
  }
  for (const sentence of text.split(/[。；;\n]+/)) {
    if (PARAMETERIZED_MARKER.test(sentence)) continue;
    for (const pattern of PROTOCOL_PATTERNS) {
      const count = countMatches(normalize(sentence), pattern);
      if (count > 0) add('PROTOCOL_SPECIFIC', count);
    }
  }
  // 受治理词典：原文与归一化/压缩（同义改写/拆分）形式都检查。
  const compactText = compact(text);
  for (const token of dictionary.projectIdentifiers ?? []) {
    if (!nonEmpty(token)) continue;
    if (normalized.includes(normalize(token)) || compactText.includes(compact(token))) add('PROJECT_IDENTIFIER');
  }
  for (const token of dictionary.structuralIdentifiers ?? []) {
    if (!nonEmpty(token)) continue;
    if (normalized.includes(normalize(token)) || compactText.includes(compact(token))) add('FILE_STRUCTURE_IDENTIFIER');
  }
  if (sourceText && sourceText.trim()) {
    const spanHits = verbatimSpanCount(text, sourceText, options.cjkLength, options.enWords);
    if (spanHits > 0) add('VERBATIM_SPAN', spanHits);
  }
  return counts;
}

/** 纯文本卫生扫描（供查询意图与模板二进制文本复用）。 */
export function scanUnifiedTextHygiene(
  text: string,
  dictionary: HygieneDictionary = {},
  sourceText?: string,
): Partial<Record<UnifiedHygieneCategory, number>> {
  if (typeof text !== 'string' || !text.trim()) return {};
  return textHits(text, dictionary, sourceText, {
    cjkLength: DEFAULT_CJK_VERBATIM,
    enWords: DEFAULT_EN_WORDS,
  });
}

/** 连续原文相同检测：连续 N 个汉字或 M 个英文单词。只返回命中数，不返回片段。 */
export function verbatimSpanCount(candidate: string, source: string, cjkLength = DEFAULT_CJK_VERBATIM, enWords = DEFAULT_EN_WORDS): number {
  let hits = 0;
  const candNorm = normalize(candidate);
  const srcNorm = normalize(source);
  // 汉字连续片段：去掉空白与标点后滑窗。
  const candCjk = candNorm.replace(/[^一-鿿]/g, '');
  const srcCjk = srcNorm.replace(/[^一-鿿]/g, '');
  if (candCjk.length >= cjkLength && srcCjk.length >= cjkLength) {
    const windows = new Set<string>();
    for (let i = 0; i + cjkLength <= candCjk.length; i += 1) windows.add(candCjk.slice(i, i + cjkLength));
    for (const window of windows) if (srcCjk.includes(window)) hits += 1;
  }
  // 英文单词连续片段：n-gram 子序列。
  const candWords = candNorm.match(/[a-z0-9]+/g) ?? [];
  const srcWords = srcNorm.match(/[a-z0-9]+/g) ?? [];
  if (candWords.length >= enWords && srcWords.length >= enWords) {
    const grams = new Set<string>();
    for (let i = 0; i + enWords <= candWords.length; i += 1) grams.add(candWords.slice(i, i + enWords).join(' '));
    const srcGrams = new Set<string>();
    for (let i = 0; i + enWords <= srcWords.length; i += 1) srcGrams.add(srcWords.slice(i, i + enWords).join(' '));
    for (const gram of grams) if (srcGrams.has(gram)) hits += 1;
  }
  return hits;
}

export function fiveElementsComplete(elements: Partial<FiveElements> | undefined): boolean {
  if (!elements || typeof elements !== 'object') return false;
  if (!nonEmpty(elements.conclusion) || !nonEmpty(elements.reason) || !nonEmpty(elements.method)) return false;
  const applicability = asStringArray(elements.applicability);
  const counterexample = asStringArray(elements.counterexample);
  return applicability.length > 0 && counterexample.length > 0;
}

/** 卫生闸执行：所有检查通过才 ALLOW；任一命中即 REJECT（不静默改写、不人工放行）。 */
export function runUnifiedHygieneGate(input: UnifiedHygieneInput): UnifiedHygieneResult {
  const counts: Partial<Record<UnifiedHygieneCategory, number>> = {};
  const add = (category: UnifiedHygieneCategory, count = 1): void => {
    if (count > 0) counts[category] = (counts[category] ?? 0) + count;
  };
  const complete = fiveElementsComplete(input.fiveElements);
  if (!complete) add('ELEMENTS_INCOMPLETE');
  const dictionary = input.dictionary ?? {};
  const options = {
    cjkLength: input.verbatimCjkLength ?? DEFAULT_CJK_VERBATIM,
    enWords: input.verbatimEnglishWords ?? DEFAULT_EN_WORDS,
  };
  const texts = stringsOfFiveElements(input.fiveElements ?? {});
  const metadataStrings: string[] = [];
  collectMetadataStrings(input.metadata, metadataStrings);
  const metaHits = metadataRejectionCount(input.metadata);
  if (metaHits > 0) add('METADATA_FIELD', metaHits);
  const scanBodies = [...texts, ...metadataStrings];
  const firstPass: Partial<Record<UnifiedHygieneCategory, number>> = {};
  const merge = (target: Partial<Record<UnifiedHygieneCategory, number>>, patch: Partial<Record<UnifiedHygieneCategory, number>>): void => {
    for (const [category, count] of Object.entries(patch)) {
      if (!count) continue;
      target[category as UnifiedHygieneCategory] = (target[category as UnifiedHygieneCategory] ?? 0) + count;
    }
  };
  for (const text of scanBodies) merge(firstPass, textHits(text, dictionary, input.sourceText, options));
  merge(counts, firstPass);
  // 改写后复检：对同义改写/拆分/翻译变体重复执行全部检查；命中即拒绝并记 REWRITE_RECHECK。
  for (const variant of input.rewrittenVariants ?? []) {
    if (typeof variant !== 'string' || !variant.trim()) continue;
    const patch = textHits(variant, dictionary, input.sourceText, options);
    if (Object.values(patch).some((count) => (count ?? 0) > 0)) add('REWRITE_RECHECK');
    merge(counts, patch);
  }
  // 归一化/拆分形态的复检：压缩后仍命中项目标识或结构标识也拒绝。
  for (const text of scanBodies) {
    const compactText = compact(text);
    for (const token of dictionary.projectIdentifiers ?? []) {
      if (nonEmpty(token) && compactText.includes(compact(token))) add('REWRITE_RECHECK');
    }
  }
  const rejectedCategories = Object.keys(counts).filter((category) => (counts[category as UnifiedHygieneCategory] ?? 0) > 0)
    .sort() as UnifiedHygieneCategory[];
  return {
    decision: rejectedCategories.length > 0 ? 'REJECT' : 'ALLOW',
    rejectedCategories,
    counts,
    fiveElementsComplete: complete,
  };
}
