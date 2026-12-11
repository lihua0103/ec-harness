/** 复核发现的结构化定义与解析（QCP-03）：级别、位置、证据引用、建议与审阅类别，级别沿用
 *  架构裁决五级。解析是封闭的（未知键即错、逐字段校验、枚举受限），不合法抛
 *  REVIEW_FINDING_INVALID；解析结果连同嵌套对象一并冻结。 */

export type ReviewFindingSeverity =
  | 'blocking' | 'major' | 'contributor-conflict' | 'deadlock' | 'business-ruling';
export type ReviewEvidenceKind = 'input' | 'candidate' | 'knowledge';
export type ReviewFindingStatus = 'defect' | 'unresolved' | 'counter-evidence' | 'not-covered';
export type ReviewKind = 'deterministic' | 'model';

export interface ReviewFindingLocation {
  readonly artifactId: string;
  readonly artifactRevision: number;
  readonly section: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly field: string;
}

export interface ReviewEvidence {
  readonly kind: ReviewEvidenceKind;
  readonly refId: string;
  readonly quote: string;
  readonly digest: string;
}

export interface ReviewFinding {
  readonly id: string;
  readonly severity: ReviewFindingSeverity;
  readonly location: ReviewFindingLocation;
  readonly evidence: readonly ReviewEvidence[];
  readonly suggestion: string;
  readonly reviewKind: ReviewKind;
  readonly status: ReviewFindingStatus;
  readonly premiseRefs: readonly string[];
}

export class ReviewFindingError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** 复核发现严重级别的封闭词汇（架构裁决五级），parseFinding 校验 severity 字段时取值必须在此内。 */
export const REVIEW_FINDING_SEVERITIES: readonly ReviewFindingSeverity[] = [
  'blocking', 'major', 'contributor-conflict', 'deadlock', 'business-ruling',
];
/** 证据引用类别的封闭词汇（输入 / 候选 / 知识），parseFinding 校验 evidence[].kind 时取值必须在此内。 */
export const REVIEW_EVIDENCE_KINDS: readonly ReviewEvidenceKind[] = ['input', 'candidate', 'knowledge'];
/** 发现处置状态的封闭词汇（缺陷 / 未解决 / 有反证 / 未覆盖），parseFinding 校验 status 字段时取值必须在此内。 */
export const REVIEW_FINDING_STATUSES: readonly ReviewFindingStatus[] = [
  'defect', 'unresolved', 'counter-evidence', 'not-covered',
];
/** 复审类别的封闭词汇（确定性复核 / 模型复核），parseFinding 校验 reviewKind 字段时取值必须在此内。 */
export const REVIEW_KINDS: readonly ReviewKind[] = ['deterministic', 'model'];

const FINDING_KEYS: ReadonlySet<string> = new Set([
  'id', 'severity', 'location', 'evidence', 'suggestion', 'reviewKind', 'status', 'premiseRefs',
]);
const LOCATION_KEYS: ReadonlySet<string> = new Set([
  'artifactId', 'artifactRevision', 'section', 'lineStart', 'lineEnd', 'field',
]);
const EVIDENCE_KEYS: ReadonlySet<string> = new Set(['kind', 'refId', 'quote', 'digest']);

const invalid = (detail: string): ReviewFindingError =>
  new ReviewFindingError('REVIEW_FINDING_INVALID', detail);

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasOwn = (record: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);

const assertClosedKeys = (value: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid(`${label} 含未知键 ${key}`);
  }
};

const parseText = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${label} 必须是非空字符串`);
  return value;
};

const parsePositiveInt = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalid(`${label} 必须是不小于 1 的整数`);
  }
  return value;
};

const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

const parseDigest = (value: unknown, label: string): string => {
  const digest = parseText(value, label);
  if (!DIGEST_PATTERN.test(digest)) throw invalid(`${label} 必须是 64 位十六进制内容摘要`);
  return digest;
};

const parseEnum = <T extends string>(value: unknown, allowed: readonly T[], label: string): T => {
  if (typeof value !== 'string') throw invalid(`${label} 必须是 ${allowed.join('/')}`);
  const match = allowed.find((item) => item === value);
  if (match === undefined) throw invalid(`${label} 必须是 ${allowed.join('/')}`);
  return match;
};

const parseLocation = (value: unknown): ReviewFindingLocation => {
  if (!isJsonObject(value)) throw invalid('location 必须是对象');
  assertClosedKeys(value, LOCATION_KEYS, 'location');
  const lineStart = parsePositiveInt(value['lineStart'], 'location.lineStart');
  const lineEnd = parsePositiveInt(value['lineEnd'], 'location.lineEnd');
  if (lineEnd < lineStart) throw invalid('location.lineEnd 不得小于 location.lineStart');
  return {
    artifactId: parseText(value['artifactId'], 'location.artifactId'),
    artifactRevision: parsePositiveInt(value['artifactRevision'], 'location.artifactRevision'),
    section: parseText(value['section'], 'location.section'),
    lineStart,
    lineEnd,
    field: parseText(value['field'], 'location.field'),
  };
};

const parseEvidenceList = (value: unknown): ReviewEvidence[] => {
  if (!Array.isArray(value)) throw invalid('evidence 必须是数组');
  if (value.length === 0) throw invalid('evidence 不得为空：每条发现至少一条证据引用');
  return value.map((item, index) => {
    const label = `evidence[${index}]`;
    if (!isJsonObject(item)) throw invalid(`${label} 必须是对象`);
    assertClosedKeys(item, EVIDENCE_KEYS, label);
    return {
      kind: parseEnum(item['kind'], REVIEW_EVIDENCE_KINDS, `${label}.kind`),
      refId: parseText(item['refId'], `${label}.refId`),
      quote: parseText(item['quote'], `${label}.quote`),
      digest: parseDigest(item['digest'], `${label}.digest`),
    };
  });
};

const parsePremiseRefs = (value: unknown): string[] => {
  if (!Array.isArray(value)) throw invalid('premiseRefs 必须是数组');
  return value.map((item, index) => parseText(item, `premiseRefs[${index}]`));
};

function deepFreeze(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    Object.freeze(value);
    return;
  }
  if (isJsonObject(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
}

/** 解析一份复核发现：封闭键、逐字段校验、枚举受限、摘要格式受限；不合法抛
 *  REVIEW_FINDING_INVALID；返回冻结对象，入参不变动。 */
export function parseFinding(value: unknown): ReviewFinding {
  if (!isJsonObject(value)) throw invalid('复核发现必须是对象');
  assertClosedKeys(value, FINDING_KEYS, '复核发现');
  const finding: ReviewFinding = {
    id: parseText(value['id'], 'id'),
    severity: parseEnum(value['severity'], REVIEW_FINDING_SEVERITIES, 'severity'),
    location: parseLocation(value['location']),
    evidence: parseEvidenceList(value['evidence']),
    suggestion: parseText(value['suggestion'], 'suggestion'),
    reviewKind: parseEnum(value['reviewKind'], REVIEW_KINDS, 'reviewKind'),
    status: parseEnum(value['status'], REVIEW_FINDING_STATUSES, 'status'),
    premiseRefs: parsePremiseRefs(value['premiseRefs']),
  };
  deepFreeze(finding);
  return finding;
}
