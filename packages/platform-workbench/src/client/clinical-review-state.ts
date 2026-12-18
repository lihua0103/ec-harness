/** 复核详情仅供当前行显示。服务端负责岗位授权、独立性和最终验收。 */
import type { KnowledgeLensReadResult, WorkbenchApi } from '../api.js'
import type { KnowledgeReviewRow } from './knowledge-states.js'

export const isClinicalReview = (row: KnowledgeReviewRow): boolean => row.clinicalRoleId !== undefined
const digest = (value?: string): boolean => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const named = (value?: string): value is string => typeof value === 'string' && value.trim().length > 0

/** 一条修订、方法、回执或归属更新时，React 卸载旧详情。 */
export function reviewIdentity(row: KnowledgeReviewRow): string {
  return JSON.stringify([row.candidateId, row.revision, row.lifecycle, row.clinicalRoleId, row.projectId,
    row.pluginId, row.contentDigest, row.validation?.outcome, row.validation?.receiptDigest, row.validation?.expiresAt])
}

export function clinicalMethod(row: KnowledgeReviewRow, lens?: KnowledgeLensReadResult | null): string | undefined {
  const detail = lens?.reviewDetail
  if (!named(row.clinicalRoleId) || !named(row.projectId) || !named(row.candidateId) ||
      !Number.isSafeInteger(row.revision) || row.revision < 1 || !digest(row.contentDigest) ||
      !detail || detail.contentDigest !== row.contentDigest || !named(detail.method) ||
      lens?.evidence?.allowed !== true || lens.evidence.channel !== 'validation-lens' ||
      !named(lens.evidence.viewerSubject) || lens.evidence.viewerRole !== 'qc' ||
      lens.evidence.knowledgeId !== row.candidateId || lens.evidence.revision !== row.revision ||
      lens.finding?.knowledgeId !== row.candidateId || lens.finding.revision !== row.revision) return undefined
  return detail.method
}

export function canSubmitClinicalReview(
  row: KnowledgeReviewRow, lens?: KnowledgeLensReadResult | null, now = Date.now(),
): boolean {
  const proof = row.validation
  return row.lifecycle === 'VALIDATED' && proof?.outcome === 'PASSED' && digest(proof.receiptDigest)
    && (proof.candidateDigest === undefined || proof.candidateDigest === row.contentDigest)
    && (proof.expiresAt === undefined || Date.parse(proof.expiresAt) > now)
    && clinicalMethod(row, lens) !== undefined
}

export async function readReviewRevision(api: Pick<WorkbenchApi, 'knowledgeLensRead'>, row: KnowledgeReviewRow) {
  const result = await api.knowledgeLensRead(row.candidateId, row.revision)
  if (isClinicalReview(row) && result?.evidence?.allowed === true && !clinicalMethod(row, result)) return undefined
  // 明确拒绝和普通候选均无需保留临床正文。
  if (!isClinicalReview(row) || result?.evidence?.allowed !== true)
    return { evidence: result.evidence, finding: result.finding }
  return result
}
