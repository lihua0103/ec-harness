/** 受试者级数据防误入（FAL-11，X-32）：数据形态探测命中受试者编号模式（中心号-受试者号、
 *  字母前缀 + 数字编号）或「日期 + 特征组合」时，立即停止该角色步骤、隔离片段、不写入
 *  产物与知识，并告警数据保护负责人（A0）。规则与样例全部为合成写法，不使用任何真实项目数据。 */

export interface SubjectDataHit {
  /** 命中片段在原文中的字符区间，含起点、不含终点。 */
  readonly start: number;
  readonly end: number;
  readonly rule: string;
}

/** 中心号-受试者号与字母前缀 + 数字编号两类编号模式。 */
export const SUBJECT_ID_PATTERNS: readonly string[] = [
  '(?<![\\d-])\\d{2,3}-\\d{2,4}(?![\\d-])',
  '\\b[A-Z]{2,5}-\\d{2,6}\\b',
  '\\b[A-Z]\\d{4,6}\\b',
];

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

/** 探测文本中的受试者级数据形态。
 *  入参：text 待探测文本。
 *  返回：命中时 clean 为 false 并给出处置（停步、隔离区间、告警对象、A0、审计、不写产物
 *  与知识）；未命中时 clean 为 true。
 *  错误：无；纯函数，不抛出。
 *  不变量：quarantinedRanges 按起点升序且互不重叠，重叠只保留最先命中的。 */
export function detectSubjectLevelData(text: string): SubjectDataGuardResult {
  const candidates: SubjectDataHit[] = [];
  for (const source of SUBJECT_ID_PATTERNS) {
    candidates.push(...matchAll(text, source));
  }

  const datePattern = new RegExp(SUBJECT_DATE_PATTERN, 'g');
  for (;;) {
    const dateFound = datePattern.exec(text);
    if (dateFound === null) break;
    const lineStart = text.lastIndexOf('\n', dateFound.index) + 1;
    const lineEnd = text.indexOf('\n', dateFound.index);
    const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
    const lineOffset = lineStart;
    const featureHits: SubjectDataHit[] = [];
    for (const source of SUBJECT_FEATURE_PATTERNS) {
      featureHits.push(...matchAll(line, source));
    }
    const ageHits = featureHits.filter((hit) => hit.rule === SUBJECT_FEATURE_PATTERNS[0]);
    const genderHits = featureHits.filter((hit) => hit.rule === SUBJECT_FEATURE_PATTERNS[1]);
    if (ageHits.length === 0 || genderHits.length === 0) continue;
    const end = Math.max(dateFound.index + dateFound[0].length, lineOffset + genderHits[genderHits.length - 1].end);
    candidates.push({ start: dateFound.index, end, rule: 'DATE_WITH_SUBJECT_FEATURES' });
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
