/** KA13：跨进程验证的请求/回执协议接缝（数据合同）。
 *  本模块只定义可审计的请求与回执结构、摘要绑定和验证规则；不提供身份认证或RPC实现。
 *  真实部署的 ValidationExecutor 身份/凭据/网络通道仍由 IT/部署合同提供。 */
import { canonical, digest, type KnowledgeRecord, type ValidationSuite } from './schema.js';

export interface ValidationRequest {
  requestId: string;
  idempotencyKey: string;
  actor: string;
  pluginId: string;
  knowledgeId: string;
  revision: number;
  candidateDigest: string;
  validatorId: string;
  validatorVersion: string;
  validatorDigest: string;
  caseSetDigest: string;
  executionEpoch: number;
  issuedAt: string;
}
export interface ValidationResult {
  id: string;
  group: 'positive' | 'negative' | 'boundary';
  passed: boolean;
  actualDigest: string;
  expectedDigest: string;
}
export interface ValidationReceipt {
  requestId: string;
  requestDigest: string;
  executorId: string;
  results: ValidationResult[];
  recordedAt: string;
}

/** 一次性回执权限（D05 V-01）：服务端签发，绑定请求、执行实例与 epoch；执行器不得自造。 */
export interface ReceiptPermission {
  permissionId: string;
  /** 请求分配的执行实例；回执提交主体必须与之一致。 */
  issuedTo: string;
  requestId: string;
  executionEpoch: number;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
}

/** V-01 中心签发请求：在既有字段上补执行计划/制品闭包摘要与一次性权限（D05 §2.4）。 */
export interface ValidationRequestV2 extends ValidationRequest {
  executionPlanDigest: string;
  runtimeBundleDigest: string;
  receiptPermission: ReceiptPermission;
}

/** 执行事实：运行起止与退出摘要（只记事实，不含正文/日志内容）。 */
export interface ReceiptRunFacts {
  startedAt?: string;
  finishedAt?: string;
  exit?: { outcome: 'COMPLETED' | 'CRASHED' | 'TIMEOUT' | 'UNKNOWN'; code?: number | null; signal?: string };
}

/** V-02 回执：在既有字段上补 epoch/权限/nonce 与执行事实；身份真实性由部署通道承担。 */
export interface ValidationReceiptV2 extends ValidationReceipt, ReceiptRunFacts {
  executionEpoch: number;
  permissionId: string;
  nonce: string;
}

const sha = (value: unknown) => digest(value);

export function createValidationRequest(
  args: Omit<ValidationRequest, 'idempotencyKey'>,
): ValidationRequest {
  const request = { ...args } as ValidationRequest;
  const idempotencyKey = sha({
    pluginId: request.pluginId,
    knowledgeId: request.knowledgeId,
    revision: request.revision,
    candidateDigest: request.candidateDigest,
    validatorId: request.validatorId,
    validatorVersion: request.validatorVersion,
    validatorDigest: request.validatorDigest,
    caseSetDigest: request.caseSetDigest,
    executionEpoch: request.executionEpoch,
  });
  request.idempotencyKey = idempotencyKey;
  return request;
}

export function requestDigest(request: ValidationRequest): string {
  // idempotencyKey 是派生键；duplicate 是签发接口的响应标记（HTTP 回传时也在同一对象里），
  // 两者都不是请求内容，必须排除，否则执行器按响应构造回执会与中心签发记录对不上。
  const body: Record<string, unknown> = { ...request };
  delete body.idempotencyKey;
  delete body.duplicate;
  return sha(body);
}

export function caseSetDigest(suite: ValidationSuite): string {
  return sha({ cases: suite.cases, id: suite.id, version: suite.version });
}

export function validatorDigest(suite: ValidationSuite): string {
  return sha({ id: suite.id, version: suite.version, knowledgeIds: suite.knowledgeIds, cases: suite.cases });
}

export function createValidationReceipt(
  request: ValidationRequest,
  executorId: string,
  results: ValidationResult[],
  recordedAt = new Date().toISOString(),
): ValidationReceipt {
  return { requestId: request.requestId, requestDigest: requestDigest(request), executorId, results, recordedAt };
}

/** 中心核验：摘要一致、执行器已批准、epoch 一致、用例非空且逐项有结果。
 *  这里只验证数据合同；身份真实性由部署通道的签名/凭据承担，不能由本函数推断。 */
export function verifyValidationReceipt(
  request: ValidationRequest,
  receipt: ValidationReceipt,
  allowedExecutors: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  if (!allowedExecutors.includes(receipt.executorId)) return { ok: false, reason: 'EXECUTOR_NOT_APPROVED' };
  if (receipt.requestId !== request.requestId || receipt.requestDigest !== requestDigest(request))
    return { ok: false, reason: 'REQUEST_BINDING_MISMATCH' };
  if (!Array.isArray(receipt.results) || receipt.results.length === 0) return { ok: false, reason: 'RESULTS_EMPTY' };
  if (receipt.results.some((r) => !r || typeof r.id !== 'string' || typeof r.passed !== 'boolean' ||
    typeof r.actualDigest !== 'string' || typeof r.expectedDigest !== 'string' ||
    !['positive', 'negative', 'boundary'].includes(r.group)))
    return { ok: false, reason: 'RESULTS_INVALID' };
  return { ok: true };
}

/** 结果摘要稳定化：中心用 digest(canonical(results)) 记录回执，防止重复回执二次转换。 */
export function receiptDigest(receipt: ValidationReceipt): string {
  return sha(canonical(receipt));
}

/** 构造请求时绑定候选与套件摘要；调用方须从 store.get 读取真实记录，不能接受模型提供的 digest。 */
export function bindRequestCandidate(request: ValidationRequest, record: KnowledgeRecord): boolean {
  return request.knowledgeId === record.knowledgeId && request.revision === record.revision &&
    request.candidateDigest === record.contentDigest;
}

/** 执行计划/制品闭包摘要：把"哪个执行实例在什么套件闭包上跑"绑定进请求。
 *  中心没有独立派发计划时，按请求字段确定性计算——同一请求必然同一摘要，不做业务推断。 */
export interface PlanBinding {
  pluginId: string;
  knowledgeId: string;
  revision: number;
  candidateDigest: string;
  validatorId: string;
  validatorVersion: string;
  validatorDigest: string;
  caseSetDigest: string;
  executionEpoch: number;
  executorId: string;
}

export function executionPlanDigest(binding: PlanBinding): string {
  return sha({ plan: binding });
}

export function runtimeBundleDigest(binding: Omit<PlanBinding, 'executorId'>): string {
  return sha({
    bundle: {
      validatorId: binding.validatorId,
      validatorVersion: binding.validatorVersion,
      validatorDigest: binding.validatorDigest,
      caseSetDigest: binding.caseSetDigest,
    },
  });
}

export function isPermissionExpired(permission: ReceiptPermission, nowMs: number = Date.now()): boolean {
  const expires = Date.parse(permission.expiresAt);
  return Number.isFinite(expires) && nowMs >= expires;
}

/** V-02 结构核验（进程内纯函数）：回执必须绑定中心签发的那份请求与权限。
 *  只做数据合同核验；"提交者是不是被分配的执行实例"由服务端按 Principal 判定。 */
export function verifyValidationReceiptV2(
  request: ValidationRequestV2,
  receipt: ValidationReceiptV2,
  nowMs: number = Date.now(),
): { ok: true } | { ok: false; reason: string } {
  const permission = request.receiptPermission;
  if (!permission || permission.requestId !== request.requestId) return { ok: false, reason: 'PERMISSION_BINDING_MISMATCH' };
  if (isPermissionExpired(permission, nowMs)) return { ok: false, reason: 'PERMISSION_EXPIRED' };
  if (receipt.executionEpoch !== request.executionEpoch || permission.executionEpoch !== request.executionEpoch)
    return { ok: false, reason: 'EPOCH_MISMATCH' };
  if (receipt.executorId !== permission.issuedTo || receipt.permissionId !== permission.permissionId ||
    receipt.nonce !== permission.nonce)
    return { ok: false, reason: 'EXECUTOR_MISMATCH' };
  if (receipt.requestId !== request.requestId || receipt.requestDigest !== requestDigest(request))
    return { ok: false, reason: 'REQUEST_BINDING_MISMATCH' };
  if (!Array.isArray(receipt.results) || receipt.results.length === 0) return { ok: false, reason: 'RESULTS_EMPTY' };
  if (receipt.results.some((r) => !r || typeof r.id !== 'string' || typeof r.passed !== 'boolean' ||
    typeof r.actualDigest !== 'string' || typeof r.expectedDigest !== 'string' ||
    !['positive', 'negative', 'boundary'].includes(r.group)))
    return { ok: false, reason: 'RESULTS_INVALID' };
  return { ok: true };
}

/** V-02 回执构造：执行器按中心签发的请求/权限生成；缺权限/epoch 时不能构造。 */
export function createValidationReceiptV2(
  request: ValidationRequestV2,
  executorId: string,
  results: ValidationResult[],
  facts: ReceiptRunFacts & { recordedAt?: string } = {},
): ValidationReceiptV2 {
  const { recordedAt = new Date().toISOString(), ...rest } = facts;
  const receipt: ValidationReceiptV2 = {
    requestId: request.requestId,
    requestDigest: requestDigest(request),
    executorId,
    results,
    recordedAt,
    executionEpoch: request.executionEpoch,
    permissionId: request.receiptPermission?.permissionId ?? '',
    nonce: request.receiptPermission?.nonce ?? '',
    ...rest,
  };
  return receipt;
}
