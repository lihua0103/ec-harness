/** EL-03/EL-04 FinalReceipt v1 签发与消费复验服务（最小签发器）：产品验收口径——
 *  真实终态、QC 通过、合格评审且物件同版才签发；一次签发；晚到/撤回/错版拒绝；
 *  不信调用者自报（终态、摘要、资格、授权一律由服务端证据解析器复核）；
 *  跨 run 受权消费 + 消费时动态复核当前状态（撤回后消费拒绝）。
 *
 *  依赖注入：存储只依赖 DeliveryFinalReceiptStorePort（PG/内存同签名）；
 *  证据（终态/QC/评审/来源链/资格/摘要/授权）由服务端解析器提供，本服务不读环境不落盘。
 *  证据缺失即拒绝（fail-closed），不做静默降级。
 */
import { randomUUID } from 'node:crypto';
import { PlatformError } from '../registry.js';
import { AuthorizationError } from '../policy.js';
import {
  assertReceiptReleasable,
  canonicalJson,
  deriveReceiptIdempotencyKey,
  RECEIPT_PURPOSES,
  validateFinalReceipt,
  verifyReceiptDigest,
  type FinalReceiptV1,
  type ReceiptArtifact,
  type ReceiptConsumer,
  type ReceiptDigests,
  type ReceiptPurpose,
  type ReceiptScope,
  type ReceiptType,
  type TerminalState,
} from './final-receipt.js';
import {
  type DeliveryFinalReceiptStorePort,
  type DeliveryOutboxRow,
  type DeliveryRevisionAllocationRow,
  type StoredDeliveryFinalReceipt,
} from './final-receipt-store.js';
import { recheckEligibility, type CurrentEligibility } from './revision-allocator.js';
import { verifyProvenance, type ConsumerAuthorization, type ResolvedProvenance } from './provenance-check.js';

/** 消费授权查询：按确切消费者/用途/身份范围向服务端授权上下文取证（不信请求自报）。 */
export interface ConsumerAuthorizationQuery {
  consumerRunId: string | null;
  purpose: ReceiptPurpose;
  tenantId: string;
  projectId: string;
}

/** 服务端证据解析器：全部取服务端权威记录，缺失/不符即拒绝签发或消费。 */
export interface FinalReceiptEvidenceResolvers {
  /** 运行记录的权威终态（不信调用者申报的 terminalState）。 */
  resolveTerminalState(runId: string): TerminalState | null;
  /** 独立 QC 判定：最新结论必须 APPROVED 且绑定同租户/项目/制品与确切内容 sha256、同一 reviewAttempt、
   *  审定 revision R 及其权威材料回执号 targetReceiptId（QC 流水号 R+1 不冒充审定版本）。 */
  resolveQcVerdict(query: {
    tenantId: string;
    projectId: string;
    artifactId: string;
    sha256: string;
    reviewAttemptId: string;
    revision: number;
  }): {
    verdict: string;
    sha256: string | null;
    reviewAttemptId: string | null;
    revision?: number | null;
    targetReceiptId?: string | null;
  } | null;
  /** 审定制品版本：取当前有效 attempt 的协作已物化修订（integrated/revision）确切 revision+sha+权威回执号，
   *  与审计制品版本解耦于存储回执序号，禁止脱离权威材料用 max+1 冒充。 */
  resolveAuditedArtifactVersion(query: {
    tenantId: string;
    projectId: string;
    artifactId: string;
    reviewAttemptId: string;
    sha256: string;
  }): { revision: number; sha256: string; receiptId: string } | null;
  /** 合格评审结论：必须合格且评审对象与待签发物件同版（同身份/sha256/attempt/权威回执号）。 */
  resolveReviewOutcome(query: {
    tenantId: string;
    projectId: string;
    artifactId: string;
    reviewAttemptId: string;
    sha256: string;
  }): {
    qualified: boolean;
    sha256: string | null;
    reviewAttemptId: string | null;
    receiptId?: string | null;
  } | null;
  /** 生产者来源链权威记录（run/formation/attempt/快照）；r4-AP：按 run+attempt 联合解析。 */
  resolveProvenance(query: { runId: string; reviewAttemptId: string }): ResolvedProvenance | null;
  /** 服务端自算的磁盘实际摘要（按生产者 run 限定，不信调用者申报的 sha256）。 */
  resolveActualArtifactSha256(query: { producerRunId: string; relativePath: string }): string | null;
  /** 资格现状（提交/放行复验用，动态读取；同身份+当前有效 attempt+确切 revision）。 */
  resolveCurrentEligibility(query: {
    tenantId: string;
    projectId: string;
    artifactId: string;
    reviewAttemptId: string;
    revision?: number;
    snapshotDigest: string;
  }): CurrentEligibility | null;
  /** 消费授权上下文（服务端；consumer.authorized=true 时必须能对上）。 */
  resolveConsumerAuthorization(query: ConsumerAuthorizationQuery): ConsumerAuthorization | null;
  /** 写租约围栏（PG 租约或内存等价物）。 */
  acquireFence(identity: { tenantId: string; projectId: string; artifactId: string }): { fenceToken: string };
}

/** 有 ID 签发时来自受信鉴权主体的上下文（非请求自报；无 ID 路径不使用）。 */
export interface FinalReceiptIssueTrusted {
  actorId: string;
  orgId: string;
  regionId: string;
}

/** 证据链接绑定上下文：域由受信主体+运行+回执给出，入口不采信请求附加域。 */
export interface FinalReceiptEvidenceLinkBinding {
  scope: { tenantId: string; projectId: string; orgId: string; regionId: string };
  evidenceId: string;
  receiptId: string;
  runId: string;
  artifactId: string;
  version: string;
  revision: number;
  sha256: string;
  boundAt: string;
}

/** 证据链接端口：生产同事务实现；缺能力即拒（无 ID 路径不读写决策）。 */
export interface FinalReceiptEvidenceLinkPort {
  /** 签发写入成功后、提交前同事务原子绑定（同证据同回执；失败抛错回滚全部写入）。 */
  bindAfterIssue(input: FinalReceiptEvidenceLinkBinding & { actorId: string }): void;
  /** 重放只读核验原挂同证据同回执且未撤回（严禁补挂/改挂/插入）。 */
  verifyReplay(input: FinalReceiptEvidenceLinkBinding): void;
}

export interface FinalReceiptServiceDeps {
  store: DeliveryFinalReceiptStorePort;
  resolvers: FinalReceiptEvidenceResolvers;
  now(): string;
  /** 证据链接能力；请求携带 evidenceId 时缺失即拒（fail-closed）。 */
  evidenceLinks?: FinalReceiptEvidenceLinkPort;
}

/** 签发请求：身份/来源链/申报终态/物件与摘要/资格冻结事实/消费授予。 */
export interface FinalReceiptIssueRequest {
  scope: ReceiptScope;
  tenantId: string;
  artifactId: string;
  producerRunId: string;
  formationId: string;
  reviewAttemptId: string;
  /** 调用者申报终态；与服务端权威终态不符即拒（晚到/谎报不签发）。 */
  declaredTerminalState: TerminalState;
  /** 只允许 'final'；非 final 走 collaboration 链，不经本签发器。 */
  receiptType: ReceiptType;
  /** 提交标识：签发键 = submissionId:contentSha256，同键不同内容拒绝。 */
  submissionId: string;
  artifact: ReceiptArtifact;
  digests: ReceiptDigests;
  /** 资格冻结事实（冻结时刻 + 快照摘要），现状由解析器动态复核。 */
  eligibility: { frozenAt: string; snapshotDigest: string };
  /** 消费授予（服务端受信值；authorized=true 必须能对上授权上下文）。 */
  consumer: ReceiptConsumer;
  /** 受信岗位与模型标识（服务端运行记录来源；roleId 与来源链记录不一致即拒）。 */
  producer: { roleId: string; modelId: string };
  /** 显式要求落在该版本；与单调分配竞争失败抛 REVISION_OVERWRITE_FORBIDDEN（晚到拒绝）。 */
  expectedRevision?: number;
  /** 严格可选：普通决策证据 ID；提供时签发同事务绑定既有 ACTIVE ADOPTED 决策原件，
   *  重放只核原挂同证据同回执未撤回；不进入回执正文/摘要/幂等键。 */
  evidenceId?: string;
}

export interface FinalReceiptIssueResult {
  receipt: FinalReceiptV1;
  receiptId: string;
  revision: number;
  replayed: boolean;
  receiptDigest: string;
}

/** 消费复验请求：动态读当前状态，撤回/替代/非 COMPLETE/资格失效一律拒绝。 */
export interface FinalReceiptConsumeRequest {
  identity: { tenantId: string; projectId: string; artifactId: string };
  /** 显式要求的版本；不等于当前最新版即拒绝（旧版消费只留痕不放行）。 */
  expectedRevision?: number;
  purpose: ReceiptPurpose;
  consumerRunId: string | null;
  /** 当前知识快照摘要（服务端现状，动态复核资格冻结一致性）。 */
  currentSnapshotDigest: string;
  /** 调用方独立持有的期望摘要（与回执各自比对，不互为对方依据）。 */
  expectedSha256?: string | null;
}

export interface FinalReceiptConsumeResult {
  receipt: FinalReceiptV1;
  receiptDigest: string;
  sha256: string;
  /** 外部审定版本 R（回执 identity.revision 为独立存储流水，不是审定版本）。 */
  revision: number;
  verified: ReturnType<typeof verifyProvenance>;
}

/** 撤回资源作用域：全部取自已验证回执的不可变字段，不信请求自报。 */
export interface FinalReceiptRevokeResource {
  receiptId: string;
  tenantId: string;
  orgId: string;
  projectId: string;
  regionId: string;
  artifactId: string;
}

/** 撤回请求：必须带受信资源授权回调（仅 actor+reason 不足，缺授权上下文即拒）。 */
export interface FinalReceiptRevokeInput {
  actor: string;
  reason: string;
  /** 服务端资源授权：对回执不可变作用域校验/授权，返回 true 才允许撤回。 */
  authorization(resource: FinalReceiptRevokeResource): boolean;
}

/** 收口抛错（显式函数声明，保证 never 收窄生效）：全部拒绝路径 fail-closed，不静默。 */
function invalid(detail: string): never {
  throw new PlatformError('FINAL_RECEIPT_INVALID', detail);
}

const nonEmpty = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') invalid(`${field}:required`);
  return value as string;
};

/** 签发门（产品 AC）：真实终态 → 物件同版（服务端自算摘要）→ 审定版本 → QC → 合格评审 → 来源链 →
 *  资格复验 → 授权授予；返回审定制品版本（revision+sha+权威材料回执号）供外部 revision/QC/重放共用。 */
function assertIssueGates(deps: FinalReceiptServiceDeps, request: FinalReceiptIssueRequest): { revision: number; sha256: string; receiptId: string } {
  if (request.evidenceId !== undefined) {
    if (typeof request.evidenceId !== 'string' || request.evidenceId.trim() === ''
      || request.evidenceId !== request.evidenceId.trim()) invalid('evidenceId');
    if (deps.evidenceLinks === undefined) invalid('evidence-link:unavailable');
  }
  if (request.receiptType !== 'final') invalid(`receiptType:${request.receiptType}`);
  nonEmpty(request.producerRunId, 'producerRunId');
  if (request.producerRunId === 'scoring') invalid('producerRunId:placeholder');
  nonEmpty(request.formationId, 'formationId');
  nonEmpty(request.reviewAttemptId, 'reviewAttemptId');
  nonEmpty(request.submissionId, 'submissionId');

  // 1. 真实终态：以服务端运行记录为准；申报不符即晚到/谎报，拒绝。
  const resolved = deps.resolvers.resolveTerminalState(request.producerRunId);
  if (resolved === null) invalid('terminalState:unresolved');
  if (resolved !== 'COMPLETE') throw new PlatformError('FORMAL_STATE_NOT_COMPLETE', `terminalState=${resolved}`);
  if (request.declaredTerminalState !== resolved) invalid('terminalState:self-report-mismatch');

  // 2. 物件同版：服务端自算磁盘摘要（按生产者 run 限定），与申报 sha256 逐字节比对（错版拒绝）。
  const actualSha = deps.resolvers.resolveActualArtifactSha256({
    producerRunId: request.producerRunId,
    relativePath: request.artifact.path,
  });
  if (actualSha === null) throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', 'artifact:unreadable');
  if (actualSha !== request.artifact.sha256.toLowerCase()) {
    throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', 'artifact:declared-vs-actual');
  }

  // 3. 审定制品版本：只取当前有效 attempt 的已物化权威材料（revision+sha+权威回执号），
  //    显式绑定，不用未审定 max+1；存储回执序号另由存储事务串行单调分配。
  const audited = deps.resolvers.resolveAuditedArtifactVersion({
    tenantId: request.tenantId,
    projectId: request.scope.projectId,
    artifactId: request.artifactId,
    reviewAttemptId: request.reviewAttemptId,
    sha256: request.artifact.sha256,
  });
  if (audited === null) invalid('audited-version:missing');
  if (audited.sha256 !== request.artifact.sha256.toLowerCase()) invalid('audited-version:digest-mismatch');
  if (!Number.isSafeInteger(audited.revision) || audited.revision < 1) invalid('audited-version:revision-invalid');
  if (typeof audited.receiptId !== 'string' || audited.receiptId.trim() === '') invalid('audited-version:receipt-binding-missing');

  // 4. QC 独立判定：最新结论 APPROVED 且绑定同身份/同内容/同审定 revision/同 attempt/同权威回执号。
  const qc = deps.resolvers.resolveQcVerdict({
    tenantId: request.tenantId,
    projectId: request.scope.projectId,
    artifactId: request.artifactId,
    sha256: request.artifact.sha256.toLowerCase(),
    reviewAttemptId: request.reviewAttemptId,
    revision: audited.revision,
  });
  if (qc === null) invalid('qc:missing');
  if (qc.verdict !== 'APPROVED') invalid(`qc:${qc.verdict}`);
  if (qc.sha256 === null || qc.sha256.toLowerCase() !== request.artifact.sha256.toLowerCase()) invalid('qc:digest-mismatch');
  if (qc.reviewAttemptId !== request.reviewAttemptId) invalid('qc:attempt-mismatch');
  if (!Number.isSafeInteger(qc.revision) || qc.revision !== audited.revision) invalid('qc:revision-mismatch');
  if (typeof qc.targetReceiptId !== 'string' || qc.targetReceiptId !== audited.receiptId) {
    invalid('qc:target-receipt-mismatch');
  }

  // 4. 合格评审：合格且评审物件与待签发物件同版（同权威回执号）。
  const review = deps.resolvers.resolveReviewOutcome({
    tenantId: request.tenantId,
    projectId: request.scope.projectId,
    artifactId: request.artifactId,
    reviewAttemptId: request.reviewAttemptId,
    sha256: request.artifact.sha256,
  });
  if (review === null) invalid('review:missing');
  if (review.qualified !== true) invalid('review:not-qualified');
  if (review.sha256 === null || review.sha256.toLowerCase() !== request.artifact.sha256.toLowerCase()) invalid('review:digest-mismatch');
  if (review.reviewAttemptId !== request.reviewAttemptId) invalid('review:attempt-mismatch');
  if (review.receiptId !== audited.receiptId) invalid('review:receipt-binding-mismatch');

  // 5. 来源链：权威记录必须存在且三标识/租户/范围/制品/快照逐项一致（请求自报不得越界）。
  const provenance = deps.resolvers.resolveProvenance({ runId: request.producerRunId, reviewAttemptId: request.reviewAttemptId });
  if (provenance === null) invalid('provenance:missing');
  if (provenance.formationId !== request.formationId) invalid('provenance.formationId:mismatch');
  if (provenance.reviewAttemptId !== request.reviewAttemptId) invalid('provenance.reviewAttemptId:mismatch');
  if (provenance.snapshotDigest !== request.eligibility.snapshotDigest) invalid('provenance.snapshotDigest:mismatch');
  if (provenance.tenantId !== undefined && provenance.tenantId !== request.tenantId) invalid('provenance:cross-tenant');
  if (provenance.artifactId !== undefined && provenance.artifactId !== request.artifactId) invalid('provenance.artifactId:mismatch');
  if (provenance.scope.projectId !== request.scope.projectId) invalid('provenance.projectId:mismatch');
  if (provenance.scope.orgId !== request.scope.orgId) invalid('provenance.orgId:mismatch');
  if (provenance.scope.regionId !== request.scope.regionId) invalid('provenance.regionId:mismatch');
  if (provenance.scope.sceneId !== request.scope.sceneId) invalid('provenance.sceneId:mismatch');
  if (provenance.scope.formationVersion !== request.scope.formationVersion) invalid('provenance.formationVersion:mismatch');
  if (provenance.artifactSha256 !== undefined && provenance.artifactSha256 !== request.artifact.sha256) {
    invalid('provenance.artifactSha256:mismatch');
  }
  if (provenance.roleId !== undefined && provenance.roleId !== request.producer.roleId) invalid('provenance.roleId:mismatch');
  nonEmpty(request.producer.roleId, 'producer.roleId');
  nonEmpty(request.producer.modelId, 'producer.modelId');

  // 6. 资格复验：冻结事实与现状一致才可签发（旧判定只留痕，另开 attempt）。
  const current = deps.resolvers.resolveCurrentEligibility({
    tenantId: request.tenantId,
    projectId: request.scope.projectId,
    artifactId: request.artifactId,
    reviewAttemptId: request.reviewAttemptId,
    revision: audited.revision,
    snapshotDigest: request.eligibility.snapshotDigest,
  });
  if (current === null) throw new PlatformError('ELIGIBILITY_FROZEN', 'eligibility:current-missing');
  recheckEligibility(
    { reviewAttemptId: request.reviewAttemptId, snapshotDigest: request.eligibility.snapshotDigest, frozenAt: request.eligibility.frozenAt },
    current,
    deps.now(),
  );

  // 7. 消费授予：authorized=true 必须已有服务端现行授权记录（禁止无 grant 记录宣称授权）；
  //    若授权存在则逐项核对 consumer/purpose/范围，不得从请求自报推导授权。
  if (request.consumer.authorized === true) {
    if (request.consumer.consumerRunId === null) invalid('consumer.consumerRunId:required');
    if (!(RECEIPT_PURPOSES as readonly string[]).includes(request.consumer.purpose)) invalid('consumer.purpose:invalid');
    const grant = deps.resolvers.resolveConsumerAuthorization({
      consumerRunId: request.consumer.consumerRunId,
      purpose: request.consumer.purpose,
      tenantId: request.tenantId,
      projectId: request.scope.projectId,
    });
    if (grant === null) invalid('consumer-grant:missing');
    if (grant.authorized === false) invalid('consumer-grant:denied');
    if (grant.consumerRunId !== request.consumer.consumerRunId) invalid('consumer-grant.consumerRunId:mismatch');
    if (!grant.allowedConsumerRunIds.includes(request.consumer.consumerRunId)) invalid('consumer-grant:not-allowed');
    if (!grant.allowedPurposes.includes(request.consumer.purpose)) invalid('consumer-grant.purpose:not-allowed');
    if (grant.allowedTenants !== undefined && !grant.allowedTenants.includes(request.tenantId)) invalid('consumer-grant:cross-tenant');
    if (grant.allowedProjects !== undefined && !grant.allowedProjects.includes(request.scope.projectId)) invalid('consumer-grant:cross-project');
  }
  return { revision: audited.revision, sha256: audited.sha256, receiptId: audited.receiptId };
}

/** 存储回执序号分配：事务串行单调（PG 经 store.withArtifactSerialization 加制品级咨询锁），
 *  与审定制品版本解耦；仅在锁内读 max 并签发，冲突由唯一约束兜底，绝不覆盖已占号。 */
function withSerializedArtifact<T>(
  store: DeliveryFinalReceiptStorePort,
  identity: { tenantId: string; projectId: string; artifactId: string },
  action: () => T,
): T {
  return typeof store.withArtifactSerialization === 'function'
    ? store.withArtifactSerialization(identity, action)
    : action();
}

/** 最终回执与审定材料的显式绑定：parentReceiptId 必须等于权威已物化回执号。 */
function receiptBoundToAudited(receipt: FinalReceiptV1, auditedReceiptId: string): boolean {
  return typeof receipt.parentReceiptId === 'string' && receipt.parentReceiptId === auditedReceiptId;
}

/** 撤回资源作用域：只取已验证回执的不可变字段（tenant/org/project/region/artifact），不信请求自报。 */
function revokeResourceOf(receipt: FinalReceiptV1): FinalReceiptRevokeResource {
  return {
    receiptId: nonEmpty(receipt.receiptId, 'receiptId'),
    tenantId: nonEmpty(receipt.identity.tenantId, 'identity.tenantId'),
    orgId: nonEmpty(receipt.scope.orgId, 'scope.orgId'),
    projectId: nonEmpty(receipt.scope.projectId, 'scope.projectId'),
    regionId: nonEmpty(receipt.scope.regionId, 'scope.regionId'),
    artifactId: nonEmpty(receipt.artifactId, 'artifactId'),
  };
}

const sameRevokeScope = (a: FinalReceiptRevokeResource, b: FinalReceiptRevokeResource): boolean =>
  a.receiptId === b.receiptId && a.tenantId === b.tenantId && a.orgId === b.orgId
  && a.projectId === b.projectId && a.regionId === b.regionId && a.artifactId === b.artifactId;

const isThenable = (value: unknown): value is PromiseLike<unknown> => {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof (value as { then?: unknown }).then === 'function';
  } catch {
    return false;
  }
};

/** 授权回调结果仲裁：只认严格 true；异步/thenable 返回挂接拒绝处理（防未处理 rejection），一律按拒绝处理。 */
function authorizeResultAllows(value: unknown): boolean {
  if (isThenable(value)) {
    try { value.then(undefined, () => {}); } catch { /* 忽略 thenable 自身异常，按拒绝处理 */ }
    return false;
  }
  return value === true;
}

/** 签发服务：一次签发 + 幂等重放 + 消费动态复验 + 撤回。 */
export function createFinalReceiptService(deps: FinalReceiptServiceDeps) {
  const issuanceKeyOf = (request: FinalReceiptIssueRequest): string =>
    `${nonEmpty(request.submissionId, 'submissionId')}:${request.artifact.sha256.toLowerCase()}`;

  return {
    /** 签发：同 submissionId+同内容 幂等重放原回执；晚到/撤回/错版/谎报拒绝。
     *  审定制品版本 R 显式绑定权威材料（audited.receiptId→parentReceiptId）；存储回执序号在制品锁内
     *  事务串行单调分配，与 R 解耦（已占号 R/R+1 不冲突、不覆盖）。 */
    issueFinalReceipt(request: FinalReceiptIssueRequest, trusted?: FinalReceiptIssueTrusted): FinalReceiptIssueResult {
      let trustedContext: FinalReceiptIssueTrusted | undefined;
      if (request.evidenceId !== undefined) {
        if (deps.evidenceLinks === undefined) invalid('evidence-link:unavailable');
        if (typeof request.evidenceId !== 'string' || request.evidenceId.trim() === ''
          || request.evidenceId !== request.evidenceId.trim()) invalid('evidenceId');
        if (trusted === null || typeof trusted !== 'object') invalid('evidence-link:trusted-required');
        const actorId = nonEmpty(trusted.actorId, 'trusted.actorId');
        const orgId = nonEmpty(trusted.orgId, 'trusted.orgId');
        const regionId = nonEmpty(trusted.regionId, 'trusted.regionId');
        // 域只认受信主体并与请求/回执域一致（不信请求附加域/时钟）。
        if (orgId !== request.tenantId || orgId !== request.scope.orgId || regionId !== request.scope.regionId) {
          invalid('evidence-link:trusted-domain');
        }
        trustedContext = { actorId, orgId, regionId };
      }
      const audited = assertIssueGates(deps, request);
      const identity = { tenantId: request.tenantId, projectId: request.scope.projectId, artifactId: request.artifactId };
      const issuanceKey = issuanceKeyOf(request);
      const auditedRevision = audited.revision;
      if (request.expectedRevision !== undefined && request.expectedRevision !== auditedRevision) {
        throw new PlatformError('REVISION_OVERWRITE_FORBIDDEN', `expected ${request.expectedRevision} but audited is ${auditedRevision}`);
      }
      return withSerializedArtifact(deps.store, identity, () => {
        // R6G：等待串行锁期间证据可能已变。锁内重读全部权威原件复验（父审定/QC/资格/来源/授权），
        // 重放与写入前均不得绕过；与锁前父件或快照冲突即拒（fail-closed），其后一律使用锁内新结果。
        const fresh = assertIssueGates(deps, request);
        if (fresh.receiptId !== audited.receiptId || fresh.revision !== audited.revision || fresh.sha256 !== audited.sha256) {
          throw new PlatformError('FINAL_RECEIPT_CONFLICT', `audited material changed while awaiting lock: ${audited.receiptId}#${audited.revision} -> ${fresh.receiptId}#${fresh.revision}`);
        }
        // 幂等重放：同签发键的最新 final 回执直接返回原回执；必须绑定同一权威审定材料。
        const latest = deps.store.deliveryFinalReceiptLatestByArtifact(identity);
        if (latest !== undefined && latest.receipt.issuance.key === issuanceKey) {
          if (!receiptBoundToAudited(latest.receipt, fresh.receiptId)) {
            throw new PlatformError('FINAL_RECEIPT_CONFLICT', `replay material binding mismatch: ${String(latest.receipt.parentReceiptId)} != ${fresh.receiptId}`);
          }
          const same = canonicalJson({
            scope: latest.receipt.scope,
            formationId: latest.receipt.formationId,
            reviewAttemptId: latest.receipt.reviewAttemptId,
            digests: latest.receipt.digests,
            producer: latest.receipt.producer,
            consumer: latest.receipt.consumer,
            eligibility: { frozenAt: latest.receipt.eligibility.frozenAt, snapshotDigest: latest.receipt.eligibility.snapshotDigest },
            artifact: latest.receipt.artifact,
          }) === canonicalJson({
            scope: request.scope,
            formationId: request.formationId,
            reviewAttemptId: request.reviewAttemptId,
            digests: request.digests,
            producer: { roleId: request.producer.roleId, producerRunId: request.producerRunId, trustedSource: 'server', modelId: request.producer.modelId },
            consumer: request.consumer,
            eligibility: request.eligibility,
            artifact: request.artifact,
          });
          if (!same || latest.receipt.receiptType !== 'final') {
            throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `issuanceKey=${issuanceKey} bound to different submission content`);
          }
          // CR02：同签发键重放遇到已撤回/替代回执必须拒绝——不得把 REVOKED/SUPERSEDED 回执当
          // 幂等成功返回；重审只能另开新审定版（新 submissionId 新内容走正常单调分配）。
          if (latest.receipt.state !== 'ACTIVE') {
            throw new PlatformError('FINAL_RECEIPT_CONFLICT', `receipt ${latest.receipt.receiptId} state=${latest.receipt.state}; resubmission of a withdrawn submission is rejected`);
          }
          // DEC1B：有 ID 重放只核原挂同证据同回执未撤回（只读、不补挂/改挂、不调可插入 bind）。
          if (request.evidenceId !== undefined) {
            if (deps.evidenceLinks === undefined) invalid('evidence-link:unavailable');
            deps.evidenceLinks.verifyReplay({
              scope: {
                tenantId: latest.receipt.identity.tenantId,
                projectId: latest.receipt.scope.projectId,
                orgId: latest.receipt.scope.orgId,
                regionId: latest.receipt.scope.regionId,
              },
              evidenceId: request.evidenceId,
              receiptId: latest.receipt.receiptId,
              runId: latest.receipt.producerRunId,
              artifactId: latest.receipt.artifactId,
              version: latest.receipt.scope.formationVersion,
              revision: fresh.revision,
              sha256: latest.receipt.artifact.sha256.toLowerCase(),
              boundAt: latest.receipt.createdAt,
            });
          }
          return { receipt: latest.receipt, receiptId: latest.receipt.receiptId, revision: fresh.revision, replayed: true, receiptDigest: latest.receiptDigest };
        }
        // 同一审定材料已有其他提交回执：不得重分配/覆盖（须新审定版另走）。
        if (latest !== undefined) {
          const sameAuditedMaterial = latest.receipt.parentReceiptId !== null
            ? latest.receipt.parentReceiptId === fresh.receiptId
            : (latest.receipt.reviewAttemptId === request.reviewAttemptId
              && latest.receipt.artifact.sha256.toLowerCase() === request.artifact.sha256.toLowerCase());
          if (sameAuditedMaterial) {
            throw new PlatformError('FINAL_RECEIPT_CONFLICT', `audited revision ${fresh.revision} already has receipt ${latest.receipt.receiptId}`);
          }
        }
        // 存储回执序号：事务串行单调分配（已分配的协作/QC 流水号占位均计入），不是审定版。
        const serialRevision = deps.store.deliveryRevisionAllocateMax(identity) + 1;
        if (!Number.isSafeInteger(serialRevision) || serialRevision < 1) invalid('receipt-sequence:invalid');
        const idempotencyKey = deriveReceiptIdempotencyKey({
          scope: request.scope,
          receiptType: request.receiptType,
          revision: serialRevision,
          artifactSha256: request.artifact.sha256,
          producerRunId: request.producerRunId,
        });
        const now = deps.now();
        const outboxEventId = `obx-${randomUUID()}`;
        const receipt = validateFinalReceipt({
          schemaVersion: 'final-receipt/v1',
          receiptId: `rcpt-${randomUUID()}`,
          idempotencyKey,
          scope: request.scope,
          identity: { ...identity, revision: serialRevision },
          producerRunId: request.producerRunId,
          formationId: request.formationId,
          reviewAttemptId: request.reviewAttemptId,
          consumer: request.consumer,
          receiptType: request.receiptType,
          revision: serialRevision,
          artifactId: request.artifactId,
          allocation: { ...identity, revision: serialRevision, monotonic: true },
          issuance: { key: issuanceKey, issuedOnce: true },
          eligibility: { state: 'ELIGIBLE', frozenAt: request.eligibility.frozenAt, recheckedAt: now, snapshotDigest: request.eligibility.snapshotDigest },
          fenceToken: deps.resolvers.acquireFence(identity).fenceToken,
          parentReceiptId: fresh.receiptId,
          producer: { roleId: request.producer.roleId, producerRunId: request.producerRunId, trustedSource: 'server', modelId: request.producer.modelId },
          artifact: request.artifact,
          digests: request.digests,
          terminalState: 'COMPLETE',
          state: 'ACTIVE',
          previousState: null,
          createdAt: now,
          stateChangedAt: null,
          revokedBy: null,
          revokedReason: null,
          supersedes: null,
          outboxEventId,
        });
        const allocation: DeliveryRevisionAllocationRow = {
          tenantId: identity.tenantId,
          projectId: identity.projectId,
          artifactId: identity.artifactId,
          revision: serialRevision,
          idempotencyKey,
          issuanceKey,
          receiptId: receipt.receiptId,
          contentSha256: request.artifact.sha256,
          allocatedAt: now,
          fenceToken: receipt.fenceToken,
        };
        const outbox: DeliveryOutboxRow = {
          outboxEventId,
          aggregateId: `${identity.tenantId}/${identity.projectId}/${identity.artifactId}`,
          eventType: 'delivery.final-receipt.issued.v1',
          idempotencyKey,
          payload: canonicalJson(receipt),
          state: 'PENDING',
          createdAt: now,
          deliveredAt: null,
        };
        const issued = deps.store.deliveryFinalReceiptIssue({ allocation, receipt, outbox });
        const stored = deps.store.deliveryFinalReceiptGetByIdempotencyKey(idempotencyKey);
        if (stored === undefined) invalid('issue:store-lost-receipt');
        // DEC1B：成功写入后、提交前同事务原子绑定预存决策原件；失败抛错由事务整单回滚。
        if (request.evidenceId !== undefined) {
          if (deps.evidenceLinks === undefined) invalid('evidence-link:unavailable');
          if (trustedContext === undefined) invalid('evidence-link:trusted-required');
          deps.evidenceLinks.bindAfterIssue({
            scope: {
              tenantId: stored.receipt.identity.tenantId,
              projectId: stored.receipt.scope.projectId,
              orgId: stored.receipt.scope.orgId,
              regionId: stored.receipt.scope.regionId,
            },
            evidenceId: request.evidenceId,
            receiptId: stored.receipt.receiptId,
            runId: stored.receipt.producerRunId,
            artifactId: stored.receipt.artifactId,
            version: stored.receipt.scope.formationVersion,
            revision: fresh.revision,
            sha256: stored.receipt.artifact.sha256.toLowerCase(),
            boundAt: stored.receipt.createdAt,
            actorId: trustedContext.actorId,
          });
        }
        return { receipt: stored.receipt, receiptId: issued.receiptId, revision: fresh.revision, replayed: issued.replayed, receiptDigest: stored.receiptDigest };
      });
    },

    /** 消费复验：每次调用动态读存储当前状态（撤回后消费拒绝）+ 审定版本/批准判据复验 +
     *  摘要复算 + 来源链/授权复验；expectedRevision 比对审定制品版本 R（非存储回执序号）。 */
    consumeFinalReceipt(request: FinalReceiptConsumeRequest): FinalReceiptConsumeResult {
      const stored = deps.store.deliveryFinalReceiptLatestByArtifact(request.identity);
      if (stored === undefined) invalid('receipt:not-found');
      // 撤权后消费：读到的当前状态非 ACTIVE / 快照漂移即拒（动态复核，不用缓存）。
      assertReceiptReleasable(stored.receipt, request.currentSnapshotDigest);
      const sha = stored.receipt.artifact.sha256.toLowerCase();
      const attemptId = stored.receipt.reviewAttemptId;
      const audited = deps.resolvers.resolveAuditedArtifactVersion({
        tenantId: request.identity.tenantId,
        projectId: request.identity.projectId,
        artifactId: request.identity.artifactId,
        reviewAttemptId: attemptId,
        sha256: sha,
      });
      if (audited === null) invalid('audited-version:missing');
      if (audited.sha256.toLowerCase() !== sha) invalid('audited-version:digest-mismatch');
      if (!receiptBoundToAudited(stored.receipt, audited.receiptId)) invalid('audited-version:receipt-binding-mismatch');
      if (request.expectedRevision !== undefined && audited.revision !== request.expectedRevision) {
        throw new PlatformError('FINAL_RECEIPT_CONFLICT', `revision:${request.expectedRevision} is not audited ${audited.revision}`);
      }
      // 放行复验共享同一批准判据：最新结论必须仍明确批准同一目标（退回/升级/覆盖/缺字段即拒）。
      const qc = deps.resolvers.resolveQcVerdict({
        tenantId: request.identity.tenantId,
        projectId: request.identity.projectId,
        artifactId: request.identity.artifactId,
        sha256: sha,
        reviewAttemptId: attemptId,
        revision: audited.revision,
      });
      if (qc === null) invalid('qc:missing');
      if (qc.verdict !== 'APPROVED') invalid(`qc:${qc.verdict}`);
      if (qc.sha256 === null || qc.sha256.toLowerCase() !== sha) invalid('qc:digest-mismatch');
      if (qc.reviewAttemptId !== attemptId) invalid('qc:attempt-mismatch');
      if (!Number.isSafeInteger(qc.revision) || qc.revision !== audited.revision) invalid('qc:revision-mismatch');
      if (qc.targetReceiptId !== audited.receiptId) invalid('qc:target-receipt-mismatch');
      const review = deps.resolvers.resolveReviewOutcome({
        tenantId: request.identity.tenantId,
        projectId: request.identity.projectId,
        artifactId: request.identity.artifactId,
        reviewAttemptId: attemptId,
        sha256: sha,
      });
      if (review === null) invalid('review:missing');
      if (review.qualified !== true) invalid('review:not-qualified');
      if (review.sha256 === null || review.sha256.toLowerCase() !== sha) invalid('review:digest-mismatch');
      if (review.reviewAttemptId !== attemptId) invalid('review:attempt-mismatch');
      if (review.receiptId !== audited.receiptId) invalid('review:receipt-binding-mismatch');
      const current = deps.resolvers.resolveCurrentEligibility({
        tenantId: request.identity.tenantId,
        projectId: request.identity.projectId,
        artifactId: request.identity.artifactId,
        reviewAttemptId: attemptId,
        revision: audited.revision,
        snapshotDigest: stored.receipt.eligibility.snapshotDigest,
      });
      if (current === null) throw new PlatformError('ELIGIBILITY_FROZEN', 'eligibility:current-missing');
      recheckEligibility(
        { reviewAttemptId: attemptId, snapshotDigest: stored.receipt.eligibility.snapshotDigest, frozenAt: stored.receipt.eligibility.frozenAt },
        current,
        deps.now(),
      );
      const actualSha = deps.resolvers.resolveActualArtifactSha256({
        producerRunId: stored.receipt.producerRunId,
        relativePath: stored.receipt.artifact.path,
      });
      if (actualSha === null) throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', 'artifact:unreadable');
      if (actualSha !== stored.receipt.artifact.sha256) throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', 'artifact:disk-vs-receipt');
      if (request.expectedSha256 != null && request.expectedSha256.toLowerCase() !== stored.receipt.artifact.sha256) {
        throw new PlatformError('ARTIFACT_DIGEST_MISMATCH', 'artifact:expected-vs-receipt');
      }
      const authorization = deps.resolvers.resolveConsumerAuthorization({
        consumerRunId: request.consumerRunId,
        purpose: request.purpose,
        tenantId: request.identity.tenantId,
        projectId: request.identity.projectId,
      });
      const producerRun = deps.resolvers.resolveProvenance({
        runId: stored.receipt.producerRunId,
        reviewAttemptId: stored.receipt.reviewAttemptId,
      });
      if (producerRun !== null && producerRun.scope.sceneId !== stored.receipt.scope.sceneId) {
        invalid('provenance.sceneId:mismatch');
      }
      const verified = verifyProvenance({
        receipt: stored.receipt,
        expectedIdentity: { ...request.identity, revision: stored.receipt.identity.revision },
        purpose: request.purpose,
        consumerRunId: request.consumerRunId,
        ...(authorization !== null ? { consumerAuthorization: authorization } : {}),
        producerRun,
        actualArtifact: { sha256: actualSha },
      });
      return { receipt: stored.receipt, receiptDigest: stored.receiptDigest, sha256: actualSha, revision: audited.revision, verified };
    },

    /** 按回执号复验（审计/对账用）：复算派生摘要，篡改即拒。 */
    getVerifiedReceipt(receiptId: string): StoredDeliveryFinalReceipt {
      const stored = deps.store.deliveryFinalReceiptGet(receiptId);
      if (stored === undefined) invalid(`receipt:not-found:${receiptId}`);
      verifyReceiptDigest(stored.receipt, stored.receiptDigest);
      return stored;
    },

    /** 撤回：先校验回执摘要并取不可变身份定位制品串行器；在已有串行器内重读、复验摘要与作用域、
     *  对真实资源作用域做受信授权（缺授权上下文/不匹配/拒绝与不存在返回同一错误，不泄露详情），
     *  再执行单向状态迁移（ACTIVE→REVOKED），actor/reason/time 留痕；任何失败不写入（回滚）。 */
    revokeFinalReceipt(receiptId: string, input: FinalReceiptRevokeInput): FinalReceiptV1 {
      const id = nonEmpty(receiptId, 'receiptId');
      if (input === null || typeof input !== 'object') invalid('authorization:required');
      const actor = nonEmpty(input.actor, 'actor');
      const reason = nonEmpty(input.reason, 'reason');
      if (typeof input.authorization !== 'function') invalid('authorization:required');
      const authorization = input.authorization;
      const first = deps.store.deliveryFinalReceiptGet(id);
      if (first === undefined) invalid('receipt:not-found');
      verifyReceiptDigest(first.receipt, first.receiptDigest);
      const firstResource = revokeResourceOf(first.receipt);
      const identity = {
        tenantId: firstResource.tenantId,
        projectId: firstResource.projectId,
        artifactId: firstResource.artifactId,
      };
      return withSerializedArtifact(deps.store, identity, () => {
        // 串行器内重读并复验：防并发状态/作用域漂移与摘要篡改。
        const current = deps.store.deliveryFinalReceiptGet(id);
        if (current === undefined) invalid('receipt:not-found');
        verifyReceiptDigest(current.receipt, current.receiptDigest);
        const resource = revokeResourceOf(current.receipt);
        if (!sameRevokeScope(firstResource, resource)) invalid('receipt:scope-changed');
        let allowed = false;
        try {
          // 保留回调 this（input 对象）；严格 true 才放行，异步/thenable 按拒绝并防未处理 rejection。
          allowed = authorizeResultAllows(authorization.call(input, resource));
        } catch (error) {
          if (!(error instanceof AuthorizationError)) throw error;
          allowed = false;
        }
        // 拒绝与不存在返回同一错误，不泄露回执是否存在/归属。
        if (!allowed) invalid('receipt:not-found');
        const change = { to: 'REVOKED' as const, actor, reason, at: deps.now() };
        return deps.store.deliveryFinalReceiptTransition(id, change).receipt;
      });
    },
  };
}

/** 签发服务类型（供接线与测试共用）。 */
export type FinalReceiptService = ReturnType<typeof createFinalReceiptService>;
