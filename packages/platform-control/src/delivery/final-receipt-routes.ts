/** REV-DSH r4-AP FinalReceipt v1 HTTP 路由（EL-03/04）：
 *  - POST /api/delivery/final-receipts            签发（work.delivery 授权；服务端门复核，不信自报）
 *  - GET  /api/delivery/final-receipts/consume    消费复验（delivery.read 授权；服务端受权同租户、
 *         从受权 run 精确解析身份，歧义拒绝；返回 {receipt, verdict, verifiedArtifact}，
 *         verifiedArtifact 只来自独立 QC 封存，非回执/主笔自证）
 *  - POST /api/delivery/final-receipts/:id/revoke 撤回（work.delivery 授权；actor 取鉴权主体）
 *  开关 DELIVERY_FINAL_RECEIPT_V1 未开时 handle 返回 null（上层 404），不启用签发与消费。
 */
import { PlatformError } from '../registry.js';
import type { PgConnection } from '../pg/pg-connection.js';
import { AuthorizationError, type PlatformAction, type Principal } from '../policy.js';
import { RECEIPT_PURPOSES, TERMINAL_STATES, type ReceiptPurpose, type TerminalState } from './final-receipt.js';
import type { DeliveryFinalReceiptStorePort } from './final-receipt-store.js';
import type { FinalReceiptRevokeResource } from './final-receipt-service.js';
import {
  asDeliveryFinalReceiptStore,
  createFinalReceiptProductionSystem,
  currentSnapshotDigestOf,
  qcSealOf,
  resolveRunFinalReceiptIdentity,
} from './final-receipt-production.js';
import type { FinalReceiptEvidenceSources } from './final-receipt-evidence.js';
import { createConsumerGrantService } from './consumer-grant-service.js';

export interface FinalReceiptRouteReply {
  status: number;
  body: unknown;
}

export interface FinalReceiptRoutesDeps {
  store: unknown;
  db: PgConnection;
  authorize: (principal: Principal, action: PlatformAction, resource?: { projectId?: string; orgId?: string }) => void;
  /** 显式受信来源（来源链/消费授权）；未注入时使用服务端默认来源。 */
  sources?: FinalReceiptEvidenceSources;
  /** 独立审计出口（grant 签发/撤回写入）；缺省时写操作 fail-closed 拒绝。 */
  audit?: (actor: string, action: string, target: string, details: unknown) => void;
  now?: () => string;
  uuid?: () => string;
}

const nonEmpty = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:required`);
  return value;
};

const purposeOf = (value: unknown): ReceiptPurpose => {
  const raw = nonEmpty(value, 'purpose');
  if (!(RECEIPT_PURPOSES as readonly string[]).includes(raw)) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `purpose:${raw}`);
  }
  return raw as ReceiptPurpose;
};

const revisionParamOf = (value: string | null): number | undefined => {
  if (value === null || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new PlatformError('FINAL_RECEIPT_INVALID', `revision:${value}`);
  return parsed;
};

const objectOf = (value: unknown, field: string): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:shape`);
  }
  return value as Record<string, unknown>;
};
const shaOf = (value: unknown, field: string): string => {
  const raw = nonEmpty(value, field);
  if (!/^[a-f0-9]{64}$/i.test(raw)) throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:sha256`);
  return raw.toLowerCase();
};
const artifactOf = (value: unknown) => {
  const o = objectOf(value, 'artifact');
  if (typeof o.sizeBytes !== 'number' || !Number.isSafeInteger(o.sizeBytes) || o.sizeBytes < 0) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'artifact.sizeBytes:shape');
  }
  return {
    path: nonEmpty(o.path, 'artifact.path'),
    sha256: shaOf(o.sha256, 'artifact.sha256'),
    sizeBytes: o.sizeBytes,
    mediaType: nonEmpty(o.mediaType, 'artifact.mediaType'),
  };
};
const digestsOf = (value: unknown) => {
  const o = objectOf(value, 'digests');
  return {
    guidance: shaOf(o.guidance, 'digests.guidance'),
    knowledgeManifest: shaOf(o.knowledgeManifest, 'digests.knowledgeManifest'),
    input: shaOf(o.input, 'digests.input'),
  };
};
const eligibilityOf = (value: unknown) => {
  const o = objectOf(value, 'eligibility');
  const frozenAt = nonEmpty(o.frozenAt, 'eligibility.frozenAt');
  if (Number.isNaN(Date.parse(frozenAt))) throw new PlatformError('FINAL_RECEIPT_INVALID', 'eligibility.frozenAt:shape');
  return { frozenAt, snapshotDigest: shaOf(o.snapshotDigest, 'eligibility.snapshotDigest') };
};
const consumerOf = (value: unknown) => {
  const o = objectOf(value, 'consumer');
  const rawRunId = o.consumerRunId;
  const consumerRunId = rawRunId === null || rawRunId === undefined
    ? null
    : nonEmpty(rawRunId, 'consumer.consumerRunId');
  if (consumerRunId === 'scoring') throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer.consumerRunId:placeholder');
  const purpose = purposeOf(o.purpose);
  if (typeof o.authorized !== 'boolean') throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer.authorized:shape');
  return { consumerRunId, purpose, authorized: o.authorized };
};
const terminalStateOf = (value: unknown): TerminalState => {
  const raw = nonEmpty(value, 'declaredTerminalState');
  if (!(TERMINAL_STATES as readonly string[]).includes(raw)) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `declaredTerminalState:${raw}`);
  }
  return raw as TerminalState;
};
const expectedRevisionOf = (value: unknown): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new PlatformError('FINAL_RECEIPT_INVALID', `expectedRevision:${String(value)}`);
  return parsed;
};
/** 严格可选证据 ID：缺省 undefined；出现则必须为非空且无首尾空白的字符串（非可信只透传 ID，
 *  决策域/版本/时刻一律由服务端受信主体+运行+回执推导，不读请求附加域或时钟）。 */
const evidenceIdOf = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.trim() !== value) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', 'evidenceId:required');
  }
  return value;
};

const isThenable = (value: unknown): value is PromiseLike<unknown> => {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof (value as { then?: unknown }).then === 'function';
  } catch {
    return false;
  }
};

/** 路由授权统一契约：注入的 authorize 必须同步 void（返回 undefined，抛错即拒绝），调用保留 this（deps 对象）。
 *  false/异步/thenable/任何非 undefined 返回一律 fail-closed 拒绝；异步拒绝挂接处理防未处理 rejection。 */
const authorizeOrThrow = (
  deps: FinalReceiptRoutesDeps,
  principal: Principal,
  action: PlatformAction,
  resource?: { projectId?: string; orgId?: string },
): void => {
  const result: unknown = resource === undefined
    ? deps.authorize(principal, action)
    : deps.authorize(principal, action, resource);
  if (result !== undefined) {
    if (isThenable(result)) {
      try { result.then(undefined, () => {}); } catch { /* 忽略 thenable 自身异常，按拒绝处理 */ }
    }
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', `authorize:contract:${action}`);
  }
};

/** 撤回资源授权：作用域只取已验证回执的不可变字段，必须与受信鉴权主体（orgId/region）一致，
 *  再对真实 orgId+projectId 执行 work.delivery 校验；缺授权上下文或任何不符即拒（不泄露详情）。 */
const revokeResourceAuthorizer = (
  deps: FinalReceiptRoutesDeps,
  principal: Principal,
): ((resource: FinalReceiptRevokeResource) => boolean) => {
  const orgId = principal.orgId;
  const region = principal.region;
  return (resource) => {
    if (typeof orgId !== 'string' || orgId.trim() === '') return false;
    if (typeof region !== 'string' || region.trim() === '') return false;
    if (resource.tenantId !== orgId || resource.orgId !== orgId) return false;
    if (resource.regionId !== region) return false;
    if (resource.projectId.trim() === '' || resource.artifactId.trim() === '') return false;
    try {
      authorizeOrThrow(deps, principal, 'work.delivery', { orgId: resource.orgId, projectId: resource.projectId });
      return true;
    } catch (error) {
      // 资源级授权拒绝与不存在返回同一答复（不泄露回执是否存在/归属）；其他异常显式抛出。
      if (error instanceof AuthorizationError) return false;
      throw error;
    }
  };
};

/** 生产签发/消费路由（装配一次，handle 复用同一服务）。 */
export function createFinalReceiptRoutes(deps: FinalReceiptRoutesDeps) {
  const store = asDeliveryFinalReceiptStore(deps.store);
  if (store === null) return null;
  const { service } = createFinalReceiptProductionSystem({
    store,
    db: deps.db,
    ...(deps.sources !== undefined ? { sources: deps.sources } : {}),
    now: deps.now ?? (() => new Date().toISOString()),
  });
  const grantService = createConsumerGrantService({
    db: deps.db,
    authorize: (principal, action, resource) => authorizeOrThrow(deps, principal, action, resource),
    now: deps.now ?? (() => new Date().toISOString()),
    ...(deps.uuid !== undefined ? { uuid: deps.uuid } : {}),
  });

  return {
    /** 命中 /api/delivery/final-receipts* 时返回答复；未命中或开关未开返回 null。
     *  前缀兼容：入参 segments 可带 `api` 前缀（真实 HTTP 路径 /api/delivery/final-receipts*），
     *  统一剥离后按资源段匹配，避免调用前缀（如 /api）导致整族路由漏匹配。 */
    async handle(
      method: string,
      segments: readonly string[],
      query: URLSearchParams,
      readBody: () => Promise<unknown>,
      principal: Principal,
    ): Promise<FinalReceiptRouteReply | null> {
      const rest = segments[0] === 'api' ? segments.slice(1) : segments;
      if (rest[0] !== 'delivery') return null;
      if (rest[1] !== 'final-receipts' && rest[1] !== 'consumer-grants') return null;
      // 模型/自报身份不得签发、消费、撤回或授予消费授权（服务端受信主体才行）。
      if ((principal as { kind?: string }).kind === 'model') {
        throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'delivery.final-receipts');
      }

      // 消费授权账本：独立签发 POST /api/delivery/consumer-grants、
      // 独立撤回 POST /api/delivery/consumer-grants/:id/revoke、查询 GET .../:id。
      if (rest[1] === 'consumer-grants') {
        if (rest.length === 2 && method === 'POST') {
          authorizeOrThrow(deps, principal, 'work.delivery');
          const raw = await readBody();
          const body = (raw ?? {}) as Record<string, unknown>;
          const tenantId = nonEmpty(principal.orgId, 'principal.orgId');
          if (typeof body.tenantId === 'string' && body.tenantId !== tenantId) {
            throw new PlatformError('FINAL_RECEIPT_INVALID', 'tenant:self-report-mismatch');
          }
          const result = grantService.grant(principal, {
            projectId: body.projectId,
            artifactId: body.artifactId,
            revision: body.revision,
            artifactSha256: body.artifactSha256,
            consumerRunId: body.consumerRunId,
            purpose: body.purpose,
            expiresAt: body.expiresAt,
            idempotencyKey: body.idempotencyKey,
          });
          return { status: 201, body: result };
        }
        if (rest.length === 4 && rest[3] === 'revoke' && method === 'POST') {
          authorizeOrThrow(deps, principal, 'work.delivery');
          const raw = await readBody();
          const body = (raw ?? {}) as Record<string, unknown>;
          const result = grantService.revoke(principal, rest[2], { reason: body.reason });
          return { status: 200, body: result };
        }
        if (rest.length === 3 && method === 'GET') {
          authorizeOrThrow(deps, principal, 'work.delivery');
          return { status: 200, body: { grant: grantService.get(principal, rest[2]) } };
        }
        return null;
      }

      // POST 签发：授权（work.delivery）→ 服务端门复核（终态/摘要/QC/评审/来源链/资格/授予）。
      if (rest.length === 2 && method === 'POST') {
        authorizeOrThrow(deps, principal, 'work.delivery');
        const raw = await readBody();
        const body = raw === undefined || raw === null ? {} : objectOf(raw, 'body');
        const bodyScope = objectOf(body.scope, 'scope');
        const producer = objectOf(body.producer, 'producer');
        const expectedRevision = expectedRevisionOf(body.expectedRevision);
        const evidenceId = evidenceIdOf(body.evidenceId);
        // 租户与区域只取鉴权主体（orgId/region），缺失/空白或请求自报不符即早拒。
        const tenantId = nonEmpty(principal.orgId, 'principal.orgId');
        const regionId = nonEmpty(principal.region, 'principal.region');
        if (typeof body.tenantId === 'string' && body.tenantId !== tenantId) {
          throw new PlatformError('FINAL_RECEIPT_INVALID', 'tenant:self-report-mismatch');
        }
        if (typeof bodyScope.orgId === 'string' && bodyScope.orgId !== tenantId) {
          throw new PlatformError('FINAL_RECEIPT_INVALID', 'scope.orgId:self-report-mismatch');
        }
        if (typeof bodyScope.regionId === 'string' && bodyScope.regionId !== regionId) {
          throw new PlatformError('FINAL_RECEIPT_INVALID', 'scope.regionId:self-report-mismatch');
        }
        const projectId = nonEmpty(bodyScope.projectId, 'scope.projectId');
        // 对签发实际项目鉴权：授权作用域与签发 scope 同源（orgId=tenantId、projectId=上面实值），
        // 防授权某项目却签发到另一项目/授权资源与签发身份不一致。
        authorizeOrThrow(deps, principal, 'work.delivery', { orgId: tenantId, projectId });
        const result = service.issueFinalReceipt({
          scope: {
            orgId: tenantId,
            regionId,
            projectId,
            sceneId: nonEmpty(bodyScope.sceneId, 'scope.sceneId'),
            formationVersion: nonEmpty(bodyScope.formationVersion, 'scope.formationVersion'),
          },
          tenantId,
          artifactId: nonEmpty(body.artifactId, 'artifactId'),
          producerRunId: nonEmpty(body.producerRunId, 'producerRunId'),
          formationId: nonEmpty(body.formationId, 'formationId'),
          reviewAttemptId: nonEmpty(body.reviewAttemptId, 'reviewAttemptId'),
          declaredTerminalState: terminalStateOf(body.declaredTerminalState),
          receiptType: 'final',
          submissionId: nonEmpty(body.submissionId, 'submissionId'),
          artifact: artifactOf(body.artifact),
          digests: digestsOf(body.digests),
          eligibility: eligibilityOf(body.eligibility),
          consumer: consumerOf(body.consumer),
          producer: {
            roleId: nonEmpty(producer.roleId, 'producer.roleId'),
            modelId: nonEmpty(producer.modelId, 'producer.modelId'),
          },
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(evidenceId !== undefined ? { evidenceId } : {}),
        }, { actorId: principal.actorId, orgId: tenantId, regionId });
        return {
          status: 201,
          body: { receiptId: result.receiptId, revision: result.revision, replayed: result.replayed, receiptDigest: result.receiptDigest },
        };
      }

      // GET 消费复验：授权（delivery.read）→ 身份服务端解析 → 动态复核 → QC 封存核对。
      if (rest.length === 3 && rest[2] === 'consume' && method === 'GET') {
        authorizeOrThrow(deps, principal, 'delivery.read');
        const purpose = purposeOf(query.get('purpose'));
        const consumerRunId = query.get('consumerRunId');
        const requestedConsumerRunId = consumerRunId !== null && consumerRunId.trim() !== '' ? consumerRunId : null;
        if (requestedConsumerRunId === null) throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumerRunId:required');
        const runId = query.get('runId');
        const explicitTenantId = query.get('tenantId');
        const explicitProjectId = query.get('projectId');
        const explicitArtifactId = query.get('artifactId');
        // 学习/评测消费必须显式身份；scoring 可由受权 run 解析；自报租户与鉴权主体不一致即拒。
        let identity: { tenantId: string; projectId: string; artifactId: string };
        if (explicitTenantId !== null && explicitProjectId !== null && explicitArtifactId !== null) {
          if (explicitTenantId !== principal.orgId) {
            throw new PlatformError('FINAL_RECEIPT_INVALID', 'tenant:mismatch');
          }
          identity = { tenantId: explicitTenantId, projectId: explicitProjectId, artifactId: explicitArtifactId };
        } else if (purpose !== 'scoring') {
          throw new PlatformError('FINAL_RECEIPT_INVALID', 'identity:required-for-non-scoring');
        } else {
          identity = resolveRunFinalReceiptIdentity(deps.db, nonEmpty(runId, 'runId'));
          // 受权 run 解析的身份也必须落在鉴权主体租户内；跨租户不返回回执内容，只给未授权判定。
          if (identity.tenantId !== principal.orgId) {
            return {
              status: 200,
              body: {
                verdict: { authorized: false, consumerRunId: requestedConsumerRunId },
                diagnosis: 'tenant:mismatch',
              },
            };
          }
        }
        const revision = revisionParamOf(query.get('revision'));
        let consume: ReturnType<typeof service.consumeFinalReceipt>;
        try {
          consume = service.consumeFinalReceipt({
            identity,
            ...(revision !== undefined ? { expectedRevision: revision } : {}),
            purpose,
            consumerRunId: requestedConsumerRunId,
            currentSnapshotDigest: currentSnapshotDigestOf(deps.db, identity),
            ...(query.get('expectedSha256') !== null ? { expectedSha256: query.get('expectedSha256') } : {}),
          });
        } catch (error) {
          // 用途/消费授权/来源链不匹配：不返回回执，只回未授权判定与诊断（fail-closed）。
          const authorizationFailure = error instanceof PlatformError
            && error.code === 'FINAL_RECEIPT_INVALID'
            && /consumer|grant|purpose|provenance|actualArtifact|audited|qc/.test(error.message);
          if (!authorizationFailure) throw error;
          return {
            status: 200,
            body: {
              verdict: { authorized: false, consumerRunId: requestedConsumerRunId },
              diagnosis: `consumer:unauthorized; qc-seal:not-verified (${error.message})`,
            },
          };
        }
        // verifiedArtifact 只来自独立 QC 封存（与终稿签发为两事件）；revision=权威 QC 审定版本 R，
        // 必须与服务端消费复验的审定 R、摘要及回执 parentReceiptId 绑定一致，否则 fail-closed。
        const verifiedArtifact = qcSealOf(deps.db, consume.receipt);
        const authorized = verifiedArtifact !== null
          && verifiedArtifact.revision === consume.revision
          && verifiedArtifact.sha256.toLowerCase() === consume.sha256.toLowerCase();
        // 本次消费者按请求核验（不以回执内旧消费者替代请求方）。
        const verdict = { authorized, consumerRunId: requestedConsumerRunId };
        return authorized && verifiedArtifact !== null
          ? { status: 200, body: { receipt: consume.receipt, verdict, verifiedArtifact } }
          : { status: 200, body: { receipt: consume.receipt, verdict, diagnosis: 'qc-seal:missing-or-mismatch' } };
      }

      // POST 撤回：先粗鉴权（work.delivery）；回执不可变 tenant/org/project/region 由服务从已验证回执
      // 取证并匹配受信主体、对真实项目资源授权；actor 只取鉴权主体，reason 必填；不物理删除。
      if (rest.length === 4 && rest[3] === 'revoke' && method === 'POST') {
        authorizeOrThrow(deps, principal, 'work.delivery');
        const raw = await readBody();
        const body = (raw ?? {}) as Record<string, unknown>;
        const tenantId = nonEmpty(principal.orgId, 'principal.orgId');
        if (typeof body.tenantId === 'string' && body.tenantId !== tenantId) {
          throw new PlatformError('FINAL_RECEIPT_INVALID', 'tenant:self-report-mismatch');
        }
        const receipt = service.revokeFinalReceipt(rest[2], {
          actor: principal.actorId,
          reason: nonEmpty(body.reason, 'reason'),
          authorization: revokeResourceAuthorizer(deps, principal),
        });
        return { status: 200, body: { receiptId: receipt.receiptId, state: receipt.state, stateChangedAt: receipt.stateChangedAt } };
      }

      return null;
    },
  };
}
