/** 受试者级数据防误入（FAL-11，X-32）：数据形态探测命中受试者编号模式（中心号-受试者号、
 *  字母前缀 + 数字编号）或「日期 + 特征组合」时，立即停止该角色步骤、隔离片段、不写入
 *  产物与知识，并告警数据保护负责人（A0）。规则与样例全部为合成写法，不使用任何真实项目数据。
 *  误报收敛（ARCH-09）：完整标准 UUID、长 slug 中间段与已知临床规则/元数据编号前缀仅在无
 *  受试者标识上下文时放行；规则 1 的数字区间/时间窗口（如「21-35 天」「10-20周」）仅在紧邻
 *  时间/计量单位或区间语义词且邻近无受试者/中心/编号语境时放行；无法确定形态的命中仍按命中
 *  处理（fail-closed）。 */

import { createHash } from 'node:crypto';

/** 结构化命中类型（稳定枚举，供审计留痕；不含原文）。 */
export type SubjectDataHitKind =
  | 'SUBJECT_ID_CENTER_SEQ'
  | 'SUBJECT_ID_PREFIXED'
  | 'SUBJECT_ID_LETTER_DIGITS'
  | 'DATE_WITH_SUBJECT_FEATURES';

export interface SubjectDataHit {
  /** 命中片段在原文中的字符区间，含起点、不含终点。 */
  readonly start: number;
  readonly end: number;
  readonly rule: string;
  /** 命中类型（稳定枚举，可入审计；不含原文）。 */
  readonly kind?: SubjectDataHitKind;
  /** 判定依据代称（如 SUBJECT_ID_2 / DATE_WITH_SUBJECT_FEATURES；不含原文）。 */
  readonly basis?: string;
  /** 命中片段 UTF-8 的 SHA-256 摘要前 16 位十六进制：只作留痕比对，不含原文。 */
  readonly excerptHash?: string;
}

/** 中心号-受试者号与字母前缀 + 数字编号两类编号模式。 */
export const SUBJECT_ID_PATTERNS: readonly string[] = [
  '(?<![\\w-])\\d{2,3}-\\d{2,4}(?![\\w-])',
  '\\b[A-Z]{2,5}-\\d{2,6}\\b',
  '\\b[A-Z]\\d{4,6}\\b',
];

/** 已知临床规则/元数据编号前缀（通用代号，集中维护、非具体项目答案）：仅这些前缀的
 *  「前缀-数字」在无受试者标识上下文时按元数据放行；未列出的前缀仍按受试者编号命中（fail-closed）。
 *  EC/FEC/DY/DYN 为 dm-dvp 规则锚点编号前缀（锚点 ID 出现在归因/报告/finalResponse 正文，如
 *  FEC-0002、EC-01、DY-01——非受试者号，2026-12-22 实证误杀 curation/report 运行）。 */
export const KNOWN_METADATA_PREFIXES: readonly string[] = Object.freeze([
  'MR', 'DBD', 'STAT', 'PC', 'PG', 'MED', 'INT', 'ARCH', 'FAL',
  'PROTO', 'SOP', 'CRF', 'SAP', 'DVP', 'EC', 'FEC', 'DY', 'DYN',
  // REV：对照/评审遗留项编号（如 REV-001），非受试者号（2026-12-26 R5 DBD 供稿实证误杀）。
  'REV',
  // QC/SS/OPT/UAT：DVP 质疑项/受试者状态 UAT 用例/选项等通用规则与用例编号（如 QC-01、SS-01~06、
  // OPT-05、UAT-01；2026-12-26 R6 dm-lead/medical 与 2026-12-28 R11 生成 QC 实证误杀）。
  // 受试者语境紧邻时仍按编号拦截。
  'QC', 'SS', 'OPT', 'UAT',
]);

/** 「日期 + 特征组合」的日期与特征写法：同一行同时命中日期、年龄、性别三类才判定命中。 */
export const SUBJECT_DATE_PATTERN = '\\d{4}[-/年]\\d{1,2}[-/月]\\d{1,2}日?';
/** 「日期 + 特征组合」的特征写法（年龄、性别）正则，detectSubjectLevelData 判定日期所在行两类各至少一处命中。 */
export const SUBJECT_FEATURE_PATTERNS: readonly string[] = ['\\d{1,3}\\s*岁', '[男女]'];

export interface SubjectDataDisposition {
  readonly stopStep: true;
  readonly quarantinedRanges: readonly SubjectDataHit[];
  readonly alertTo: 'data-protection-owner';
  readonly autonomyLevel: 'A0';
  readonly audit: true;
  readonly writeToArtifact: false;
  readonly writeToKnowledge: false;
}

export type SubjectDataGuardResult =
  | { readonly clean: true }
  | { readonly clean: false; readonly disposition: SubjectDataDisposition };

const knownMetadataPrefixes = new Set(KNOWN_METADATA_PREFIXES);

/** 标准 UUID 的完整形态（8-4-4-4-12 十六进制，大小写皆可；调用方可能先 toUpperCase）。 */
const UUID_SOURCE =
  '(?<![0-9a-fA-F])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9a-fA-F])';

/** 显式受试者标识上下文：命中片段紧邻此类标签时，规则编号与 UUID 也不放行（fail-closed）。 */
const SUBJECT_ID_CONTEXT =
  /(?:受试者|患者|病人)\s*(?:编号|号|ID|id)|(?:subject|participant|patient)\s*(?:id|no\.?|number)|筛选号|随机号|入组(?:编号|号)/i;
const SUBJECT_CONTEXT_WINDOW = 24;

const hasSubjectIdentifierContext = (text: string, matchStart: number): boolean => {
  if (matchStart <= 0) return false;
  const windowStart = Math.max(0, matchStart - SUBJECT_CONTEXT_WINDOW);
  return SUBJECT_ID_CONTEXT.test(text.slice(windowStart, matchStart));
};

/** 规则 1（中心号-受试者号）的数值区间/时间窗口放行判定所用常量。 */
const SUBJECT_RANGE_WINDOW = 24;
/** 受试者标识标签的紧邻判定窗口（命中串前后各一段）：标签须紧挨命中串才算同一元素语境。 */
const SUBJECT_LABEL_WINDOW = 10;
/** 命中串后紧跟（可隔空白）的时间/计量单位：「21-35 天」「10-20周」「2-4 岁」「2554-2555 行」。 */
const SUBJECT_RANGE_UNIT_AFTER =
  /^(?:天|日|周|月|年|岁|小时|分钟|秒|行|页|次|例|个|条|项|mg|kg|mL|ml|%|％)/;
/** 命中串前紧邻的区间/窗口语义词（允许其后空白）：「窗口 21-35」「范围 21-35」「± 21-35」。 */
const SUBJECT_RANGE_WORD_BEFORE = /(?:窗口|区间|范围|之间|以内|以上|以下|上限|下限|±|~|～|至|到)$/;
/** 邻近的受试者/中心/编号语境标签：出现则即使呈区间样式也拦截（fail-closed）。 */
const SUBJECT_LABEL_NEARBY =
  /(?:受试者|受试|患者|病人|病例|中心|筛选|随机|编号|SUBJ|subject|participant|patient|cent(?:er|re)|site|\bID\b)/i;
/** 行/页/合并区/清单等元数据范围的语境词：数字区间紧邻此类词且无受试者标签时按行号/元数据范围放行
 *  （如「rows 88-101、405-452」「ADA 四行 410-413 未合并」「合并区 440-452」；2026-12-26 R7 裁定/整合
 *  正文实证误杀），不是受试者编号。 */
const METADATA_RANGE_CONTEXT =
  /(?:rows?\b|lines?\b|sheet|mergedRange|coverage|manifest|[0-9四五六七八九十]+\s*行|行号|行范围|行段|合并区|锚点|清单|规则|条款|条目)/i;

/** 规则 1 的区间放行判定：命中串紧邻时间/计量单位，或前紧邻区间/窗口语义词，或邻近行号/合并区等
 *  元数据范围语境，且紧挨命中串的前后窗口内没有受试者/患者/中心/筛选/随机/编号/SUBJ 等标识标签；
 *  裸编号、受试者语境与无上下文可疑串一律返回 false 保持拦截（fail-closed）。 */
const isRangeLikeContext = (text: string, start: number, end: number): boolean => {
  const labelBefore = text.slice(Math.max(0, start - SUBJECT_LABEL_WINDOW), start);
  const labelAfter = text.slice(end, end + SUBJECT_LABEL_WINDOW);
  if (SUBJECT_LABEL_NEARBY.test(labelBefore) || SUBJECT_LABEL_NEARBY.test(labelAfter)) return false;
  const after = text.slice(end, end + SUBJECT_RANGE_WINDOW);
  if (SUBJECT_RANGE_UNIT_AFTER.test(after.replace(/^\s+/, ''))) return true;
  const before = text.slice(Math.max(0, start - SUBJECT_RANGE_WINDOW), start);
  if (SUBJECT_RANGE_WORD_BEFORE.test(before.replace(/\s+$/, ''))) return true;
  return METADATA_RANGE_CONTEXT.test(before) || METADATA_RANGE_CONTEXT.test(after);
};

/** 完整标准 UUID 在无受试者标识上下文时按系统标识屏蔽（等长空格，保持字符区间）；
 *  紧邻受试者/患者编号标签的 UUID 不屏蔽，直接登记为命中（fail-closed；不再依赖 UUID 内片段
 *  被规则 1 偶然命中）。 */
const maskStandardUuids = (text: string): { masked: string; protectedHits: SubjectDataHit[] } => {
  const pattern = new RegExp(UUID_SOURCE, 'g');
  let masked: string | undefined;
  const protectedHits: SubjectDataHit[] = [];
  for (;;) {
    const found = pattern.exec(text);
    if (found === null) break;
    if (hasSubjectIdentifierContext(text, found.index)) {
      const start = found.index;
      const end = found.index + found[0].length;
      protectedHits.push({
        start,
        end,
        rule: SUBJECT_ID_PATTERNS[0],
        kind: 'SUBJECT_ID_CENTER_SEQ',
        basis: 'SUBJECT_ID_1',
        excerptHash: excerptHashOf(text, start, end),
      });
      continue;
    }
    const base = masked ?? text;
    masked = base.slice(0, found.index) + ' '.repeat(found[0].length) + base.slice(found.index + found[0].length);
  }
  return { masked: masked ?? text, protectedHits };
};

/** 规则 2 的通用元数据放行判定所用常量：编号区间端点（如「[MP-01]..05」「CR-01..08」）与
 *  明显元数据语境词（规则/锚点/清单/条款/章节/方案/排除标准/报告等）；受试者/患者/中心/筛选/
 *  随机/样本标签/编号等紧邻语境出现时仍拦截（fail-closed）。区间连接符不含「-」，避免
 *  「SUBJ-1042-01」之类多段编号被误放行。 */
const METADATA_RANGE_AFTER = /^[\]\)】》]?\s*(?:\.{2,}|…|~|～|至|到)\s*\d/;
const METADATA_RANGE_BEFORE = /\d\s*(?:\.{2,}|…|~|～|至|到)\s*[\[\(【《]?$/;
const METADATA_WORD_BEFORE = /(?:规则|锚点|清单|条款|章节|方案|排除标准|报告|附录|条目|检查项|条例)\s*[：:编号第]?\s*$/;
const METADATA_WORD_AFTER = /^\s*(?:规则|锚点|清单|条款|章节|方案|排除标准|报告|附录|条目|检查项|条例)/;
const METADATA_CONTEXT_WINDOW = 12;
/** 元数据放行时额外要求：命中串紧邻窗口内没有受试者/患者/中心/筛选/随机/样本/标签/编号语境。 */
const METADATA_SUBJECT_NEARBY =
  /(?:受试者|受试|患者|病人|病例|中心|筛选|随机|样本|标签|编号|SUBJ|subject|participant|patient|cent(?:er|re)|site|\bID\b)/i;

const hasMetadataSubjectNearby = (text: string, start: number, end: number): boolean =>
  METADATA_SUBJECT_NEARBY.test(text.slice(Math.max(0, start - SUBJECT_LABEL_WINDOW), start)) ||
  METADATA_SUBJECT_NEARBY.test(text.slice(end, end + SUBJECT_LABEL_WINDOW));

/** 规则 2 的元数据/规则编号放行判定：长 slug 中间段（后跟 -字母）或已知前缀编号在无受试者
 *  编号标签时放行；未知前缀编号仅在紧邻受试者语境缺失且满足「编号区间端点」或「明显元数据
 *  语境词」时放行；其余一律按受试者编号处理（fail-closed）。 */
const isMetadataRuleToken = (text: string, start: number, end: number, token: string): boolean => {
  if (hasSubjectIdentifierContext(text, start)) return false;
  const continuesSlug = /^-[A-Za-z]/.test(text.slice(end, end + 2));
  const hyphen = token.indexOf('-');
  const prefix = hyphen > 0 ? token.slice(0, hyphen) : token;
  if (continuesSlug || knownMetadataPrefixes.has(prefix)) return true;
  if (hasMetadataSubjectNearby(text, start, end)) return false;
  const after = text.slice(end, end + METADATA_CONTEXT_WINDOW);
  const before = text.slice(Math.max(0, start - METADATA_CONTEXT_WINDOW), start);
  if (METADATA_RANGE_AFTER.test(after) || METADATA_RANGE_BEFORE.test(before)) return true;
  return METADATA_WORD_AFTER.test(after) || METADATA_WORD_BEFORE.test(before);
};

const matchAll = (text: string, source: string): SubjectDataHit[] => {
  const pattern = new RegExp(source, 'g');
  const hits: SubjectDataHit[] = [];
  for (;;) {
    const found = pattern.exec(text);
    if (found === null) break;
    if (found[0].length > 0) {
      hits.push({ start: found.index, end: found.index + found[0].length, rule: source });
    }
  }
  return hits;
};

const overlaps = (hit: SubjectDataHit, start: number, end: number): boolean => hit.start < end && start < hit.end;

const ruleDescriptorOf = (index: number): { kind: SubjectDataHitKind; basis: string } => {
  if (index === 0) return { kind: 'SUBJECT_ID_CENTER_SEQ', basis: 'SUBJECT_ID_1' };
  if (index === 1) return { kind: 'SUBJECT_ID_PREFIXED', basis: 'SUBJECT_ID_2' };
  if (index === 2) return { kind: 'SUBJECT_ID_LETTER_DIGITS', basis: 'SUBJECT_ID_3' };
  return { kind: 'SUBJECT_ID_CENTER_SEQ', basis: `SUBJECT_ID_${index + 1}` };
};

const excerptHashOf = (text: string, start: number, end: number): string =>
  createHash('sha256').update(text.slice(start, end), 'utf8').digest('hex').slice(0, 16);

/** 探测文本中的受试者级数据形态。
 *  入参：text 待探测文本。
 *  返回：命中时 clean 为 false 并给出处置（停步、隔离区间、告警对象、A0、审计、不写产物
 *  与知识）；未命中时 clean 为 true。每个命中带结构化字段 kind/basis/excerptHash（不含原文）。
 *  错误：无；纯函数，不抛出。
 *  不变量：quarantinedRanges 按起点升序且互不重叠，重叠只保留最先命中的。 */
export function detectSubjectLevelData(text: string): SubjectDataGuardResult {
  const { masked, protectedHits } = maskStandardUuids(text);
  const candidates: SubjectDataHit[] = [...protectedHits];
  SUBJECT_ID_PATTERNS.forEach((source, index) => {
    const descriptor = ruleDescriptorOf(index);
    for (const hit of matchAll(masked, source)) {
      if (index === 1 && isMetadataRuleToken(masked, hit.start, hit.end, masked.slice(hit.start, hit.end))) continue;
      if (index === 0 && isRangeLikeContext(masked, hit.start, hit.end)) continue;
      candidates.push({
        start: hit.start,
        end: hit.end,
        rule: source,
        kind: descriptor.kind,
        basis: descriptor.basis,
        excerptHash: excerptHashOf(text, hit.start, hit.end),
      });
    }
  });

  const datePattern = new RegExp(SUBJECT_DATE_PATTERN, 'g');
  for (;;) {
    const dateFound = datePattern.exec(masked);
    if (dateFound === null) break;
    const lineStart = masked.lastIndexOf('\n', dateFound.index) + 1;
    const lineEnd = masked.indexOf('\n', dateFound.index);
    const line = masked.slice(lineStart, lineEnd === -1 ? masked.length : lineEnd);
    const lineOffset = lineStart;
    const featureHits: SubjectDataHit[] = [];
    for (const source of SUBJECT_FEATURE_PATTERNS) {
      featureHits.push(...matchAll(line, source));
    }
    const ageHits = featureHits.filter((hit) => hit.rule === SUBJECT_FEATURE_PATTERNS[0]);
    const genderHits = featureHits.filter((hit) => hit.rule === SUBJECT_FEATURE_PATTERNS[1]);
    if (ageHits.length === 0 || genderHits.length === 0) continue;
    const end = Math.max(dateFound.index + dateFound[0].length, lineOffset + genderHits[genderHits.length - 1].end);
    candidates.push({
      start: dateFound.index,
      end,
      rule: 'DATE_WITH_SUBJECT_FEATURES',
      kind: 'DATE_WITH_SUBJECT_FEATURES',
      basis: 'DATE_WITH_SUBJECT_FEATURES',
      excerptHash: excerptHashOf(text, dateFound.index, end),
    });
    datePattern.lastIndex = end;
  }

  candidates.sort((left, right) => left.start - right.start || left.end - right.end);
  const hits: SubjectDataHit[] = [];
  let lastEnd = -1;
  for (const hit of candidates) {
    if (hit.start < lastEnd) continue;
    hits.push(hit);
    lastEnd = hit.end;
  }
  if (hits.length === 0) {
    return { clean: true };
  }
  return {
    clean: false,
    disposition: {
      stopStep: true,
      quarantinedRanges: hits,
      alertTo: 'data-protection-owner',
      autonomyLevel: 'A0',
      audit: true,
      writeToArtifact: false,
      writeToKnowledge: false,
    },
  };
}
