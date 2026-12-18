/** 只有受信宿主能按原始纠正记录和现行岗位名册核实独立复核人。
 *  来源项目和处理岗位取自个案，不接受模型、浏览器或调用方提交的对应字段。 */
import type { KnowledgePrincipal } from '../identity-scope.js';
import { parseLearningCaseSourceEvent, type ClinicalCorrection, type LearningCaseRecord } from '../learning.js';
import { digest, identifier, type KnowledgeRecord } from '../schema.js';
import type { KnowledgeStore } from '../store.js';

export interface ClinicalReviewRequest {
  actorId: string;
  orgId: string;
  region: string;
  projectId: string;
  pluginId: string;
  runId: string;
  correctionId: string;
  roleId: string;
  artifactRef: string;
  artifactDigest: string;
  clinical: ClinicalCorrection;
}
export type ClinicalReviewAuthority = (input: Readonly<ClinicalReviewRequest>) => {
  source: string;
  capturedAt: string;
  expiresAt: string;
};
export type ClinicalReviewScope = (input: Readonly<ClinicalReviewRequest>) => boolean;
export const CLINICAL_REVIEW_REQUIRED = 'CLINICAL_REVIEW_REQUIRED';

function markerKey(record: KnowledgeRecord): string {
  return 'clinical-source:' + digest([record.orgId ?? '', record.region ?? '', record.knowledgeId]);
}

function binding(record: KnowledgeRecord, source: LearningCaseRecord, actor = source.proposal?.proposedBy): string {
  return digest([source.orgId, source.region, source.projectId, source.pluginId, source.caseId,
    source.sourceEvent, actor, record.knowledgeId, record.revision, record.contentDigest]);
}

/** 去项目化的知识正文不保存个案身份。独立的不可变摘要防止来源缺失或被改后当作普通候选激活。 */
export function bindClinicalSource(store: KnowledgeStore, record: KnowledgeRecord, source: LearningCaseRecord, actor: string): void {
  if (source.sourceEvent.semantics?.clinical !== undefined)
    store.saveSnapshot(markerKey(record), binding(record, source, actor));
}

export function reviewSource(store: KnowledgeStore, record: KnowledgeRecord) {
  const source = store.learningCaseByKnowledgeId(record.knowledgeId, {
    orgId: record.orgId ?? '', region: record.region ?? '',
  });
  const marker = store.optionalSnapshot(markerKey(record));
  // 升级前个案没有绑定摘要。临床段损坏、缺岗位或只剩临床工件定位时都不能降为普通候选。
  const semantics = source?.sourceEvent?.semantics;
  const clinical = marker !== undefined || semantics?.clinical !== undefined || semantics?.evidence?.artifactRef !== undefined;
  return { source, clinical, marker };
}

export function deferClinicalActivation(store: KnowledgeStore, record: KnowledgeRecord, receiptId: string): boolean {
  if (!reviewSource(store, record).clinical) return false;
  store.event(record.knowledgeId, record.revision, CLINICAL_REVIEW_REQUIRED, {
    receiptId, contentDigest: record.contentDigest,
  }, { orgId: record.orgId ?? '', region: record.region ?? '' });
  return true;
}

/** 复核清单与验收使用同一授权。授权器异常或返回异步结果时，调用者只得到统一拒绝码。 */
export function requireClinicalReviewer(
  record: KnowledgeRecord, origin: ReturnType<typeof reviewSource>, principal: KnowledgePrincipal,
  authority?: ClinicalReviewAuthority, scope?: ClinicalReviewScope,
) {
  try {
    const { source, marker } = origin;
    if (principal.kind !== 'operator' || !authority || !source || source.status !== 'PROPOSED' ||
        !source.proposal || source.proposal.knowledgeId !== record.knowledgeId ||
        source.proposal.revision !== record.revision || source.proposal.sourceCaseId !== source.caseId ||
        record.scope !== 'plugin' || source.pluginId !== record.pluginId || source.orgId !== record.orgId ||
        source.region !== record.region || principal.orgId !== source.orgId || principal.region !== source.region ||
        (principal.pluginIds !== undefined && (!Array.isArray(principal.pluginIds) ||
          !principal.pluginIds.includes(source.pluginId)))) throw new Error();
    const { actorId } = principal;
    const { orgId, region, pluginId, projectId, proposal } = source;
    identifier(proposal.proposedBy);
    if (proposal.proposedBy === actorId) throw new Error();
    const sourceBinding = binding(record, source);
    if (marker !== undefined && marker !== sourceBinding) throw new Error();
    const { runId, semantics } = parseLearningCaseSourceEvent(source.sourceEvent, pluginId);
    const { correctionId, artifactRef, artifactDigest } = semantics?.evidence ?? {};
    const clinical = semantics?.clinical;
    if (!projectId || !clinical?.roleId || !correctionId || !artifactRef || !artifactDigest ||
        !/^[a-f0-9]{64}$/.test(artifactDigest)) throw new Error();
    const roleId = clinical.roleId;
    const ids = { actorId, orgId, region, projectId, pluginId, runId, correctionId, roleId };
    for (const value of Object.values(ids)) identifier(value);
    const input = Object.freeze({ ...ids, artifactRef, artifactDigest, clinical: Object.freeze(clinical) });
    if (scope && scope(input) !== true) throw new Error();
    const proof = authority(input);
    if (proof instanceof Promise) {
      void proof.catch(() => undefined);
      throw new Error();
    }
    const { source: directory, capturedAt, expiresAt } = proof;
    const now = Date.now();
    if (typeof directory !== 'string' || !directory.trim() || directory.length > 256 ||
        typeof capturedAt !== 'string' || typeof expiresAt !== 'string' ||
        !(Date.parse(capturedAt) <= now && now < Date.parse(expiresAt))) throw new Error();
    return { roleId, sourceBinding, sourceDigest: digest(source.sourceEvent),
      contentDigest: record.contentDigest, source: directory, capturedAt, expiresAt };
  } catch {
    throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
  }
}

/** 旧版 ACTIVE 不能替代独立复核。按租户逐页找本修订的签署，外部归纳账也必须指向同一人。 */
export function hasClinicalReview(
  store: KnowledgeStore, record: KnowledgeRecord, source: LearningCaseRecord | undefined, reviewerId?: string,
): boolean {
  if (!source?.proposal || source.status !== 'PROPOSED' || source.proposal.revision !== record.revision ||
      source.proposal.sourceCaseId !== source.caseId || source.proposal.knowledgeId !== record.knowledgeId ||
      !source.sourceEvent?.semantics?.clinical?.roleId || !source.sourceEvent.semantics.evidence?.artifactRef ||
      source.pluginId !== record.pluginId || source.orgId !== record.orgId || source.region !== record.region) return false;
  const { orgId, region } = source;
  const sourceBinding = binding(record, source);
  for (let offset = 0; ; offset += 200) {
    const page = store.recentEvents(record.knowledgeId, offset, 200, { orgId, region });
    for (const event of page) {
      if (event.revision !== record.revision || event.operation !== 'KNOWLEDGE_REVIEW_ACCEPTED') continue;
      const { acceptedBy, acceptedByKind, clinicalReview: proof, receiptDigests } = (event.details ?? {}) as {
        acceptedBy?: string; acceptedByKind?: string; clinicalReview?: ReturnType<typeof requireClinicalReviewer>;
        receiptDigests?: string[];
      };
      if (acceptedByKind === 'operator' && acceptedBy && acceptedBy !== source.proposal.proposedBy &&
          (reviewerId === undefined || reviewerId === acceptedBy) &&
          proof?.sourceBinding === sourceBinding && proof.contentDigest === record.contentDigest &&
          proof.sourceDigest === digest(source.sourceEvent) && proof.roleId === source.sourceEvent.semantics.clinical.roleId &&
          Array.isArray(receiptDigests) && receiptDigests.length === 1 && /^[a-f0-9]{64}$/.test(receiptDigests[0]))
        return true;
    }
    if (page.length < 200) return false;
  }
}
