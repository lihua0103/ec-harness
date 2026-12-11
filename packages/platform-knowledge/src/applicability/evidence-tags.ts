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
