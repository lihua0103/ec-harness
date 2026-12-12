/** 证据标签（KNW-15）：只记去项目化的属性组合（EDC 族、分期、研究类型），项目名与编号不得入标签。 */

export interface EvidenceTagInput {
  edcFamily?: string;
  phase?: string;
  studyType?: string;
}

export interface EvidenceTagError extends Error {
  code: string;
}

/** 标签值归一：NFKC + 去首尾空白 + 小写，内部空白折叠为连字符。 */
function tagValue(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '-');
}

function evidenceTagError(tag: string, identifier: string): EvidenceTagError {
  return Object.assign(new Error(`证据标签含项目身份信息: ${tag}（命中 ${identifier}）`), {
    code: 'EVIDENCE_TAG_PROJECT_IDENTITY',
  });
}

/** 从去项目化属性构建标签数组：只生成 edc-family / phase / study-type 三类，空缺属性跳过。 */
export function buildEvidenceTags(input: EvidenceTagInput): string[] {
  const tags: string[] = [];
  if (typeof input.edcFamily === 'string' && input.edcFamily.trim() !== '') {
    tags.push(`edc-family:${tagValue(input.edcFamily)}`);
  }
  if (typeof input.phase === 'string' && input.phase.trim() !== '') {
    tags.push(`phase:${tagValue(input.phase)}`);
  }
  if (typeof input.studyType === 'string' && input.studyType.trim() !== '') {
    tags.push(`study-type:${tagValue(input.studyType)}`);
  }
  return tags;
}

/** 校验标签不含任何已知项目名或编号（NFKC 小写子串匹配）；命中即抛 EVIDENCE_TAG_PROJECT_IDENTITY。 */
export function assertNoProjectIdentity(tags: readonly string[], knownProjectIdentifiers: readonly string[]): void {
  for (const identifier of knownProjectIdentifiers) {
    const identityKey = tagValue(identifier);
    if (identityKey === '') continue;
    for (const tag of tags) {
      if (tagValue(tag).includes(identityKey)) throw evidenceTagError(tag, identifier);
    }
  }
}

/** 修订侧去项目化属性（KNW-15）：EDC 族、分期、研究类型；未知键一律拒绝。 */
export interface EvidenceAttributes {
  edcFamily?: string;
  phase?: string;
  studyType?: string;
}

/** 解析结果：attributes 保留去首尾空白后的原值，tags 为归一化后的派生标签。 */
export interface ParsedEvidenceAttributes {
  attributes: EvidenceAttributes;
  tags: string[];
}

const ATTRIBUTE_KEYS = ['edcFamily', 'phase', 'studyType'] as const;

/** 属性值里出现「字母代号-编号」形态即视为项目身份信息（与卫生检查 PROJECT_CODE 同口径的保守子集）。 */
const PROJECT_CODE_IN_TAG = /(?:^|[^a-z0-9])[a-z]{2,8}-\d{3,}(?:-[a-z0-9]{1,8})*|(?:^|[^a-z0-9])[a-z]{2,8}-\d{2}(?:-[a-z0-9]{1,8})+/;

function attributesError(key: string | undefined): EvidenceTagError {
  return Object.assign(new Error(`证据属性非法: ${key ?? ''}`), {
    code: key === undefined ? 'EVIDENCE_ATTRIBUTES_INVALID' : `EVIDENCE_ATTRIBUTES_INVALID:${key}`,
  });
}

/** 解析并校验修订侧去项目化属性：封闭键 + 非空有界字符串 + 无项目代号；返回原值与派生标签。
 *  @throws Error code=EVIDENCE_ATTRIBUTES_INVALID[:key]（形状/取值非法）、EVIDENCE_TAG_PROJECT_IDENTITY（属性值像项目代号）。 */
export function parseEvidenceAttributes(value: unknown): ParsedEvidenceAttributes {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw attributesError(undefined);
  }
  const record = value as Record<string, unknown>;
  const unknownKey = Object.keys(record).find((key) => !(ATTRIBUTE_KEYS as readonly string[]).includes(key));
  if (unknownKey !== undefined) throw attributesError(unknownKey);
  const attributes: EvidenceAttributes = {};
  for (const key of ATTRIBUTE_KEYS) {
    const raw = record[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || raw.trim() === '' || raw.length > 128) throw attributesError(key);
    const trimmed = raw.trim();
    if (PROJECT_CODE_IN_TAG.test(tagValue(trimmed))) throw evidenceTagError(trimmed, key);
    attributes[key] = trimmed;
  }
  return { attributes, tags: buildEvidenceTags(attributes) };
}
