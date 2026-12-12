/** KNW-08：无套件时的套件起草、具名独立批准与签版本入批准目录。
 *
 *  边界（需求原文）：候选规范化完整正文求 contentDigest；coverage 逐项绑定候选修订、全文摘要、
 *  断言、验证器制品与版本、固定用例及期望摘要。无套件可起草正反边界及扰动用例，
 *  具名独立批准并签版本后才入批准目录。
 *
 *  本模块只做纯函数：不写库、不发网络请求、不执行用例。
 *  - draftSuite：按候选 claims 起草 positive/negative/boundary 用例与扰动例（改正文后期望仍/不仍匹配）。
 *  - approveSuite：具名独立批准——批准人必须与作者不同（独立），记录 approverId/approvedAt/version。
 *  - admitToCatalogue：只有已批准、且版本签名与套件摘要逐字节一致才入目录。
 *  拒绝路径都是显式错误码：作者自批、无扰动例、版本签名不符、漏覆盖。 */
import { canonical, digest } from '../schema.js';

export interface SuiteCandidate {
  knowledgeId: string;
  revision: number;
  /** 规范化完整正文（contentDigest 由它算出；改正文即变摘要）。 */
  body: string;
  /** 每条类型化 claim 带 claimId 与 claimDigest。 */
  claims: ReadonlyArray<{ claimId: string; claim: string; claimDigest: string }>;
}

export interface DraftedCase {
  caseId: string;
  group: 'positive' | 'negative' | 'boundary';
  /** 是否扰动例：对正文做扰动后期望仍匹配（expectMatch=true）或不匹配（expectMatch=false）。 */
  perturbed: boolean;
  input: string;
  expectMatch: boolean;
  expectedDigest: string;
}

export interface DraftedSuite {
  suiteId: string;
  version: string;
  knowledgeId: string;
  candidateRevision: number;
  contentDigest: string;
  claimSetDigest: string;
  claims: ReadonlyArray<{ claimId: string; claimDigest: string }>;
  cases: DraftedCase[];
  suiteDigest: string;
  authorId: string;
  approval?: SuiteApproval;
}

export interface SuiteApproval {
  approverId: string;
  approvedAt: string;
  version: string;
  /** 批准时绑定的套件摘要（版本签名）；入目录前逐字节比对。 */
  suiteDigest: string;
  signature: string;
}

/** 正文扰动算子：只做标点/空白/大小写层面的确定性扰动，期望语义不变（用于扰动例）。 */
export function perturbBody(body: string): string {
  if (typeof body !== 'string' || !body.trim()) throw new Error('SUITE_DRAFT_INVALID');
  return body.replace(/\s+/g, ' ').trim().toUpperCase();
}

const claimSetDigest = (claims: SuiteCandidate['claims']): string =>
  digest([...claims].map((c) => ({ claimId: c.claimId, claimDigest: c.claimDigest })).sort((a, b) => (a.claimId < b.claimId ? -1 : 1)));

const caseDigest = (group: string, input: string, expectMatch: boolean): string => digest({ group, input, expectMatch });

/** 起草套件：每条 claim 至少一条正例，整体至少一条反例与一条边界例，且至少一条扰动例。
 *  候选无 claims 时拒绝起草（KNW-08：coverage 必须逐项绑定 claim）。 */
export function draftSuite(candidate: SuiteCandidate, authorId: string): DraftedSuite {
  if (!candidate || typeof candidate !== 'object') throw new Error('SUITE_DRAFT_INVALID');
  if (typeof candidate.knowledgeId !== 'string' || !candidate.knowledgeId) throw new Error('SUITE_DRAFT_INVALID');
  if (!Number.isSafeInteger(candidate.revision) || candidate.revision < 1) throw new Error('SUITE_DRAFT_INVALID');
  if (typeof candidate.body !== 'string' || !candidate.body.trim()) throw new Error('SUITE_DRAFT_INVALID');
  if (typeof authorId !== 'string' || !authorId) throw new Error('SUITE_DRAFT_INVALID');
  if (!Array.isArray(candidate.claims) || candidate.claims.length === 0) throw new Error('SUITE_CLAIM_COVERAGE_MISSING');
  const cases: DraftedCase[] = [];
  const push = (group: DraftedCase['group'], input: string, expectMatch: boolean, perturbed = false) => {
    const caseId = `${candidate.knowledgeId}.${group}.${cases.length + 1}`;
    cases.push({ caseId, group, perturbed, input, expectMatch, expectedDigest: caseDigest(group, input, expectMatch) });
  };
  for (const claim of candidate.claims) {
    if (!claim || typeof claim.claimId !== 'string' || !claim.claimId || typeof claim.claimDigest !== 'string')
      throw new Error('SUITE_DRAFT_INVALID');
    push('positive', `${claim.claimId}: ${claim.claim}`, true);
  }
  push('negative', `not(${candidate.claims[0].claimId}): contradicting input`, false);
  push('boundary', `boundary(${candidate.claims[0].claimId}): empty and maximal input`, true);
  // 扰动例：正文做确定性扰动后期望仍匹配（改正文而不改 claims 时由 digest 绑定失效拦住，见 approve/admit）。
  push('positive', perturbBody(candidate.body), true, true);
  push('negative', perturbBody(candidate.body) + ' [contradiction]', false, true);
  const contentDigest = digest(candidate.body);
  const suiteWithoutDigest = {
    suiteId: `${candidate.knowledgeId}.suite.v1`,
    version: '1.0.0',
    knowledgeId: candidate.knowledgeId,
    candidateRevision: candidate.revision,
    contentDigest,
    claimSetDigest: claimSetDigest(candidate.claims),
    claims: candidate.claims.map((c) => ({ claimId: c.claimId, claimDigest: c.claimDigest })),
    cases,
    authorId,
  };
  return { ...suiteWithoutDigest, suiteDigest: digest(suiteWithoutDigest) };
}

/** 套件摘要复算：批准与入目录都用它，正文/claims/用例任一改动即失配。 */
export function computeSuiteDigest(suite: Omit<DraftedSuite, 'suiteDigest' | 'approval'> | DraftedSuite): string {
  const { suiteDigest: _ignored, approval: _approval, ...rest } = suite as DraftedSuite;
  return digest(rest);
}

/** 具名独立批准：批准人必须与作者不同；缺扰动例拒绝；签版本 = 套件摘要 + 批准人与时间。 */
export function approveSuite(suite: DraftedSuite, approver: { approverId: string; approvedAt?: string }): DraftedSuite {
  if (!suite || typeof suite !== 'object') throw new Error('SUITE_APPROVAL_INVALID');
  const approverId = approver?.approverId;
  if (typeof approverId !== 'string' || !approverId) throw new Error('SUITE_APPROVAL_INVALID');
  if (approverId === suite.authorId) throw new Error('SUITE_APPROVAL_NOT_INDEPENDENT');
  if (!Array.isArray(suite.cases) || !suite.cases.some((c) => c.perturbed))
    throw new Error('SUITE_PERTURBATION_CASE_MISSING');
  if (!Array.isArray(suite.claims) || suite.claims.length === 0) throw new Error('SUITE_CLAIM_COVERAGE_MISSING');
  if (computeSuiteDigest(suite) !== suite.suiteDigest) throw new Error('SUITE_DIGEST_MISMATCH');
  const approvedAt = approver.approvedAt ?? new Date().toISOString();
  const suiteDigest = suite.suiteDigest;
  const signature = digest({ suiteDigest, approverId, approvedAt, version: suite.version });
  return { ...suite, approval: { approverId, approvedAt, version: suite.version, suiteDigest, signature } };
}

export interface CatalogueAdmission {
  suiteId: string;
  version: string;
  knowledgeId: string;
  contentDigest: string;
  claimSetDigest: string;
  suiteDigest: string;
  approverId: string;
  approvedAt: string;
  signature: string;
  admittedAt: string;
}

/** 入批准目录：必须已批准、批准人与作者不同、版本签名与当前套件摘要一致。 */
export function admitToCatalogue(suite: DraftedSuite, admittedAt = new Date().toISOString()): CatalogueAdmission {
  if (!suite || typeof suite !== 'object') throw new Error('SUITE_ADMISSION_INVALID');
  const approval = suite.approval;
  if (!approval) throw new Error('SUITE_NOT_APPROVED');
  if (approval.approverId === suite.authorId) throw new Error('SUITE_APPROVAL_NOT_INDEPENDENT');
  if (approval.version !== suite.version) throw new Error('SUITE_VERSION_SIGNATURE_MISMATCH');
  if (approval.suiteDigest !== suite.suiteDigest) throw new Error('SUITE_VERSION_SIGNATURE_MISMATCH');
  const expectedSignature = digest({
    suiteDigest: suite.suiteDigest,
    approverId: approval.approverId,
    approvedAt: approval.approvedAt,
    version: suite.version,
  });
  if (approval.signature !== expectedSignature) throw new Error('SUITE_VERSION_SIGNATURE_MISMATCH');
  if (computeSuiteDigest(suite) !== suite.suiteDigest) throw new Error('SUITE_DIGEST_MISMATCH');
  if (!suite.cases.some((c) => c.perturbed)) throw new Error('SUITE_PERTURBATION_CASE_MISSING');
  return {
    suiteId: suite.suiteId,
    version: suite.version,
    knowledgeId: suite.knowledgeId,
    contentDigest: suite.contentDigest,
    claimSetDigest: suite.claimSetDigest,
    suiteDigest: suite.suiteDigest,
    approverId: approval.approverId,
    approvedAt: approval.approvedAt,
    signature: approval.signature,
    admittedAt,
  };
}

/** 覆盖率自检：candidate 的每条 claim 都必须在套件里有正例（漏覆盖即拒绝激活）。 */
export function assertFullCoverage(suite: DraftedSuite, candidate: SuiteCandidate): void {
  const covered = new Set(suite.claims.map((c) => c.claimId));
  for (const claim of candidate.claims) if (!covered.has(claim.claimId)) throw new Error('SUITE_CLAIM_COVERAGE_MISSING');
  if (suite.claimSetDigest !== claimSetDigest(candidate.claims)) throw new Error('SUITE_CLAIM_SET_MISMATCH');
  if (suite.contentDigest !== digest(candidate.body)) throw new Error('SUITE_CONTENT_DIGEST_MISMATCH');
}

/** 便于测试与调用方复算摘要：与 canonical 同源，避免各调用点各写一套 JSON 序列化。 */
export { canonical };
