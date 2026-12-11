/** KNW-08：主张摘要纯函数内核。
 *
 *  只做规范化 JSON 与 sha256 计算，不 import 服务、不碰存储：
 *  - contentDigest 绑定候选完整正文；
 *  - claimDigest 绑定单条类型化主张的内容（claimId/claim/checkType/checkArgs），
 *    用例绑定（caseIds）不属于主张内容；
 *  - claimSetDigest 绑定全部主张的规范排序集合，与输入顺序无关；
 *  - coverageDigest 绑定候选修订、全文摘要、主张集合摘要、验证套件与版本、固定用例及期望摘要。
 */
import { canonical, digest } from '../schema.js';

/** 规范 JSON 的唯一出口：键排序、与键插入顺序无关。
 *  @param value 任意 JSON 值（null/字符串/布尔/有限数字/数组/纯对象）。
 *  @returns 键排序后的规范 JSON 文本。
 *  @throws Error code=KNOWLEDGE_NON_JSON_VALUE（含 undefined、函数、非纯对象等非 JSON 值）。 */
export { canonical as canonicalJson } from '../schema.js';

/** 主张摘要内核的拒绝错误：`code` 为稳定拒绝码，`message` 与 `code` 相同。
 *  沿用包内 KnowledgeScopeError/AcceptanceError 的 `readonly code` 形态。 */
export class ClaimDigestError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'ClaimDigestError';
    this.code = code;
  }
}

/** 完整正文摘要。
 *  @param body 候选规范化完整正文（任意 JSON 值）。
 *  @returns 64 位小写 sha256 hex。
 *  @throws Error code=KNOWLEDGE_NON_JSON_VALUE（正文含非 JSON 值）。 */
export function contentDigest(body: unknown): string {
  return digest(body);
}

/** 一条类型化主张的内容字段；字段类型照 ClaimCheck，但不含用例绑定 caseIds。
 *  checkArgs 缺省时不写入摘要输入，与 ClaimCheck 的可选语义一致。 */
export interface ClaimDigestInput {
  claimId: string;
  claim: string;
  checkType: string;
  checkArgs?: Readonly<Record<string, unknown>>;
}

/** 单条主张内容摘要。
 *  @param claim 主张内容（claimId/claim/checkType/checkArgs）。
 *  @returns 64 位小写 sha256 hex；键顺序不同结果相同。
 *  @throws Error code=KNOWLEDGE_NON_JSON_VALUE（字段含非 JSON 值）。 */
export function claimDigest(claim: ClaimDigestInput): string {
  return digest({
    claimId: claim.claimId,
    claim: claim.claim,
    checkType: claim.checkType,
    ...(claim.checkArgs !== undefined ? { checkArgs: claim.checkArgs } : {}),
  });
}

/** 主张集合摘要。
 *  @param claims 类型化主张列表（顺序无关）。
 *  @returns 对每条 claimDigest 按字典序排序后求得的 64 位小写 sha256 hex。
 *  @throws ClaimDigestError code=CLAIM_SET_EMPTY（空数组）、
 *          code=CLAIM_ID_INVALID（claimId 不是非空字符串）、
 *          code=CLAIM_ID_DUPLICATE（claimId 重复）；字段非 JSON 值抛 Error code=KNOWLEDGE_NON_JSON_VALUE。 */
export function claimSetDigest(claims: readonly ClaimDigestInput[]): string {
  if (claims.length === 0) throw new ClaimDigestError('CLAIM_SET_EMPTY');
  const claimIds = new Set<string>();
  for (const claim of claims) {
    if (typeof claim.claimId !== 'string' || !claim.claimId.trim()) throw new ClaimDigestError('CLAIM_ID_INVALID');
    if (claimIds.has(claim.claimId)) throw new ClaimDigestError('CLAIM_ID_DUPLICATE');
    claimIds.add(claim.claimId);
  }
  const digests = claims.map(claimDigest).sort();
  return digest(digests);
}

/** 主张集合摘要核验：重算后与 expected 比较。
 *  @param claims 类型化主张列表。
 *  @param expected 待核验的摘要。
 *  @returns 一致为 true；不一致或输入无法求摘要（空集、无效 claimId、重复 claimId、非 JSON 值）为 false。
 *  只返回布尔，任何情况都不抛。 */
export function verifyClaimSetDigest(claims: readonly ClaimDigestInput[], expected: string): boolean {
  try {
    return claimSetDigest(claims) === expected;
  } catch {
    return false;
  }
}

/** 覆盖绑定摘要的输入：coverage 逐项绑定候选修订、全文摘要、断言集合、验证器制品与版本、固定用例及期望摘要。 */
export interface CoverageDigestInput {
  knowledgeId: string;
  candidateRevision: number;
  contentDigest: string;
  claimSetDigest: string;
  suiteId: string;
  suiteVersion: string;
  caseIds: readonly string[];
  expectedDigests: readonly string[];
}

/** 覆盖绑定摘要：caseIds 与 expectedDigests 先按字典序排序，故与顺序无关。
 *  @param input 覆盖绑定字段（见 CoverageDigestInput）。
 *  @returns 64 位小写 sha256 hex；任一字段不同则摘要不同。
 *  @throws Error code=KNOWLEDGE_NON_JSON_VALUE（字段含非 JSON 值）。 */
export function coverageDigest(input: CoverageDigestInput): string {
  return digest({
    knowledgeId: input.knowledgeId,
    candidateRevision: input.candidateRevision,
    contentDigest: input.contentDigest,
    claimSetDigest: input.claimSetDigest,
    suiteId: input.suiteId,
    suiteVersion: input.suiteVersion,
    caseIds: [...input.caseIds].sort(),
    expectedDigests: [...input.expectedDigests].sort(),
  });
}
