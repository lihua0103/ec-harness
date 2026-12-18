/** 临床复核的受限正文只从专用审核口返回。普通验证镜头和回流的 finding 保持原投影。 */
import type { KnowledgePrincipal } from '../identity-scope.js';
import { requireClinicalReviewer, reviewSource, type ClinicalReviewAuthority } from '../learning/clinical-review.js';
import { reviewEvidence } from '../review-evidence.js';
import { identifier } from '../schema.js';
import type { KnowledgeStore } from '../store.js';
import { readCandidate, type LensReadInput, type LensReadResult, type LensViewerResolver } from './lens-read-service.js';

export type ReviewProjectScope = (scope: Readonly<{ pluginId: string; projectId: string }>) => boolean;
export interface ReviewLensResult extends LensReadResult {
  reviewDetail?: { method: string; contentDigest: string };
}

function denied(): never { throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED'); }

export function readReviewDetail(
  store: KnowledgeStore, principal: KnowledgePrincipal, input: LensReadInput & { projectId: string },
  viewerResolver?: LensViewerResolver, authority?: ClinicalReviewAuthority, scope?: ReviewProjectScope,
): ReviewLensResult {
  const { actorId, kind, orgId, region } = principal;
  const { knowledgeId, revision, projectId } = input;
  if (kind !== 'operator' || !orgId || !region || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return denied();
  for (const id of [actorId, orgId, region, projectId, knowledgeId]) identifier(id);
  const tenant = { orgId, region };
  return store.transaction(() => {
    store.getConnection?.().query(
      "SELECT revision FROM knowledge_revisions WHERE id=? AND org_id=? AND region=? ORDER BY revision DESC LIMIT 1 FOR SHARE",
      [knowledgeId, orgId, region],
    );
    const record = store.get(knowledgeId, undefined, tenant);
    if (!record || record.state !== 'CANDIDATE' || record.revision !== revision ||
        record.orgId !== orgId || record.region !== region) return denied();
    const origin = reviewSource(store, record);
    if ((origin.clinical ? origin.source?.projectId : record.projectId) !== projectId) return denied();
    // 只信名册中的显式单案授权。临床正文还须核对当前独立业务复核岗和来源工件。
    let viewer;
    try { viewer = viewerResolver?.(principal); } catch { return denied(); }
    if (!viewer || !Array.isArray(viewer.caseAuthorizations) || !viewer.caseAuthorizations.includes(knowledgeId))
      return denied();
    if (origin.clinical) {
      if (viewer.role !== 'qc') return denied();
      const { executorId } = reviewEvidence(store, record);
      if (executorId === actorId || executorId === 'operator:' + actorId) return denied();
      requireClinicalReviewer(record, origin, principal, authority, scope);
    } else if (scope && (!record.pluginId || scope({ pluginId: record.pluginId, projectId }) !== true)) {
      return denied();
    }
    // 用同一条已核验的修订生成结构化发现和审计。审计不记录正文。
    const result = readCandidate({
      get: () => record, viewerResolver: () => viewer, now: () => new Date().toISOString(),
      event: (id, version, operation, details) => store.event(id, version, operation, {
        ...(details as Record<string, unknown>), projectId,
        ...(origin.clinical ? { reviewDetail: true, contentDigest: record.contentDigest } : {}),
      }, tenant),
    }, principal, input);
    return origin.clinical
      ? { ...result, reviewDetail: { method: record.method, contentDigest: record.contentDigest } }
      : result;
  });
}
