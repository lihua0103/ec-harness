/** KNW-10：验证镜头读取适配层。
 *
 *  把存储层的 KnowledgeRecord 投影成镜头记录，再交给纯函数内核判定：
 *  - 只有 CANDIDATE 状态的知识可以进入验证镜头，其余状态在本层给出稳定拒绝码；
 *  - 每次读取同时产出对外可见的结构化发现与留痕用的证据对象；
 *  - 纯函数：不读库、不写库、不改状态、不抛异常。
 */

import type { KnowledgeRecord, State } from '../schema.js';
import type { RevisionLifecycle } from '../consumption/license.js';
import {
  decideLensVisibility,
  projectLensFinding,
  type KnowledgeChannel,
  type LensFinding,
  type LensRecord,
  type LensViewer,
} from './validation-lens.js';

/** 验证镜头对应的读取通道。 */
const LENS_CHANNEL: KnowledgeChannel = 'validation-lens';

/** 记录状态 → 修订生命周期：镜头内核只认 CANDIDATE/ACTIVE/WITHDRAWN 三态，
 *  CONFLICT/SUPERSEDED/REVOKED 都不是可用修订，一律映射为 WITHDRAWN。
 *  readThroughLens 在进入内核前就拒绝全部非 CANDIDATE 状态，此映射只为补全镜头记录。 */
const STATE_TO_LIFECYCLE: Record<State, RevisionLifecycle> = {
  CANDIDATE: 'CANDIDATE',
  ACTIVE: 'ACTIVE',
  CONFLICT: 'WITHDRAWN',
  SUPERSEDED: 'WITHDRAWN',
  REVOKED: 'WITHDRAWN',
};

/** 把一条存储层知识记录投影为镜头记录。
 *
 *  输入：存储层的 KnowledgeRecord。返回：镜头内核可用的 LensRecord。
 *  归属 = 记录的租户主体（orgId），与查看者的租户主体比对；locator 固定为
 *  `knowledge:<knowledgeId>@<revision>`；description 取标题，restrictedDetail 取正文方法。
 *  纯函数，无副作用。 */
export function lensRecordOf(record: KnowledgeRecord): LensRecord {
  const lensRecord: LensRecord = {
    knowledgeId: record.knowledgeId,
    revision: record.revision,
    lifecycle: STATE_TO_LIFECYCLE[record.state],
    ownerSubject: record.orgId ?? '',
    locator: `knowledge:${record.knowledgeId}@${record.revision}`,
    description: record.title,
    restrictedDetail: record.method,
  };
  return lensRecord;
}

/** 一次验证镜头读取的留痕证据：谁在何时经哪个通道读哪条修订、结果与拒绝码。 */
export interface LensReadEvidence {
  knowledgeId: string;
  revision: number;
  viewerSubject: string;
  viewerRole: string;
  channel: KnowledgeChannel;
  allowed: boolean;
  code?: string;
  at: string;
}

/** 经验证镜头读取一条知识记录。
 *
 *  输入：存储层记录、查看者（subject/role/本案授权，授权缺省视为空）与读取时间。
 *  返回：允许时带只含四个公开字段的结构化发现；拒绝时带稳定拒绝码；两者都带留痕证据。
 *  非 CANDIDATE 状态在本层直接拒绝（KNOWLEDGE_LENS_NOT_CANDIDATE，不进内核）；
 *  其余判定全部交给 decideLensVisibility。纯函数，不读库、不写库、不改状态、不抛异常。 */
export function readThroughLens(input: {
  record: KnowledgeRecord;
  viewer: { subject: string; role: string; caseAuthorizations?: readonly string[] };
  at: string;
}): { allowed: true; finding: LensFinding; evidence: LensReadEvidence } | { allowed: false; code: string; evidence: LensReadEvidence } {
  const { record, viewer, at } = input;
  const lensRecord = lensRecordOf(record);
  const lensViewer: LensViewer = {
    subject: viewer.subject,
    role: viewer.role,
    caseAuthorizations: viewer.caseAuthorizations ?? [],
  };
  const buildEvidence = (allowed: boolean, code?: string): LensReadEvidence => ({
    knowledgeId: record.knowledgeId,
    revision: record.revision,
    viewerSubject: viewer.subject,
    viewerRole: viewer.role,
    channel: LENS_CHANNEL,
    allowed,
    ...(code === undefined ? {} : { code }),
    at,
  });

  // 候选才可进验证镜头；其余状态在本层拒绝，不进内核。
  if (record.state !== 'CANDIDATE') {
    return { allowed: false, code: 'KNOWLEDGE_LENS_NOT_CANDIDATE', evidence: buildEvidence(false, 'KNOWLEDGE_LENS_NOT_CANDIDATE') };
  }
  const decision = decideLensVisibility({ viewer: lensViewer, record: lensRecord, channel: LENS_CHANNEL });
  if (!decision.visible) {
    return { allowed: false, code: decision.code, evidence: buildEvidence(false, decision.code) };
  }
  // decision.visible 为 true 时投影必非空（projectLensFinding 只在不可见时返回 null）。
  const finding = projectLensFinding(lensRecord, decision)!;
  return { allowed: true, finding, evidence: buildEvidence(true) };
}
