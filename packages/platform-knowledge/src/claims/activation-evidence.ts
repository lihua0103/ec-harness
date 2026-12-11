/** 激活证据内核：每条知识置为 ACTIVE 时，事件详情必须携带的三件摘要。
 *
 *  纯函数，不 import 服务、不碰存储；三个摘要分别复用 claim-digest 的
 *  contentDigest / claimSetDigest / coverageDigest。拒绝发生在任何状态写入之前：
 *  正文或覆盖为空一律 KNOWLEDGE_ACTIVATION_EVIDENCE_INCOMPLETE。
 *  覆盖复核路径的约定：复核激活没有套件结果，「覆盖」= 复核证据摘要集合——
 *  suiteId 固定 'operator-review'、suiteVersion 固定 '1'、caseIds 用验收时的
 *  receiptDigests（跨进程 ACTIVATED 回执 + 进程内 passed 验证记录摘要）。
 */
import { claimSetDigest, contentDigest, coverageDigest, type ClaimDigestInput } from './claim-digest.js';

/** ACTIVE 事件详情携带的三件摘要（64 位小写 sha256 hex）。 */
export interface ActivationEvidence {
  contentDigest: string;
  claimSetDigest: string;
  coverageDigest: string;
}

/** 覆盖绑定输入；expectedDigests 缺省按空集合参与覆盖摘要。 */
export interface ActivationCoverageInput {
  suiteId: string;
  suiteVersion: string;
  caseIds: readonly string[];
  expectedDigests?: readonly string[];
}

/** activationEvidence 的输入：候选标识、完整正文、声明主张与覆盖绑定。 */
export interface ActivationEvidenceInput {
  knowledgeId: string;
  candidateRevision: number;
  /** 知识正文（候选完整记录体）；undefined / null / 空串拒绝。 */
  content: unknown;
  /** 候选声明的主张原文列表（record.claims）。 */
  claims: readonly string[];
  coverage: ActivationCoverageInput;
}

/** 计算 ACTIVE 事件详情携带的三件摘要；在任何状态写入之前调用。
 *  @param input 候选标识、完整正文、声明主张与覆盖绑定。
 *  @returns 三件摘要（64 位小写 sha256 hex）。
 *  @throws Error code=KNOWLEDGE_ACTIVATION_EVIDENCE_INCOMPLETE（正文为空、coverage 缺失或 caseIds 为空）；
 *          主张集合为空或含重复 claim 时沿 claimSetDigest 的拒绝码（CLAIM_SET_EMPTY / CLAIM_ID_DUPLICATE）。 */
export function activationEvidence(input: ActivationEvidenceInput): ActivationEvidence {
  const emptyContent = input.content === undefined || input.content === null
    || (typeof input.content === 'string' && input.content.trim() === '');
  if (emptyContent || !input.coverage || input.coverage.caseIds.length === 0)
    throw new Error('KNOWLEDGE_ACTIVATION_EVIDENCE_INCOMPLETE');
  const content = contentDigest(input.content);
  // 声明主张只有原文（record.claims）：以原文自身作稳定 claimId，checkType 用固定标记，
  // 表达「主张集合摘要绑定声明原文集合」而不是可执行断言映射。
  const claims: ClaimDigestInput[] = input.claims.map((claim) => ({ claimId: claim, claim, checkType: 'declared-text' }));
  const claimSet = claimSetDigest(claims);
  const coverage = coverageDigest({
    knowledgeId: input.knowledgeId,
    candidateRevision: input.candidateRevision,
    contentDigest: content,
    claimSetDigest: claimSet,
    suiteId: input.coverage.suiteId,
    suiteVersion: input.coverage.suiteVersion,
    caseIds: input.coverage.caseIds,
    expectedDigests: input.coverage.expectedDigests ?? [],
  });
  return { contentDigest: content, claimSetDigest: claimSet, coverageDigest: coverage };
}
