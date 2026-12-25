/** EL-03 消费授权业务服务：独立签发/撤回/查询 delivery_consumer_grants。
 *  授权主体与租户只取鉴权 principal（禁模型、禁请求自报）；复用 work.delivery 授权；
 *  签发前用服务端记录核对真实项目、消费 run 范围与有效制品版本（revision+sha256）；
 *  幂等键重放返回原授权，同键不同内容拒绝；每次写入落独立审计（审计不可用即拒绝）。
 *  本服务不实际授予任何默认权限，也不改权限策略。 */
import { randomUUID } from 'node:crypto';
import type { PgConnection } from '../pg/pg-connection.js';
import { appendControlAuditInTransaction } from '../pg/control-audit.js';
import { AuthorizationError, type PlatformAction, type Principal } from '../policy.js';
import { PlatformError } from '../registry.js';
import { canonicalJson, RECEIPT_PURPOSES, type ReceiptPurpose } from './final-receipt.js';
import {
  consumerGrantFindByIdempotencyKey,
  consumerGrantGet,
  consumerGrantInsert,
  consumerGrantProjectExists,
  consumerGrantQcSealExists,
  consumerGrantRevoke,
  consumerRunBoundToProject,
  resolveAuditedArtifactRevision,
  resolveCurrentReviewAttempt,
  type ConsumerGrantRow,
} from './consumer-grant-store.js';

export const CONSUMER_GRANT_AUDIT_ISSUED = 'DELIVERY_CONSUMER_GRANT_ISSUED';
export const CONSUMER_GRANT_AUDIT_REVOKED = 'DELIVERY_CONSUMER_GRANT_REVOKED';

export interface ConsumerGrantInput {
  projectId?: unknown;
  artifactId?: unknown;
  revision?: unknown;
  artifactSha256?: unknown;
  consumerRunId?: unknown;
  purpose?: unknown;
  expiresAt?: unknown;
  idempotencyKey?: unknown;
}

export interface ConsumerGrantServiceDeps {
  db: PgConnection;
  authorize: (principal: Principal, action: PlatformAction, resource?: { projectId?: string; orgId?: string }) => void;
  now?: () => string;
  uuid?: () => string;
}

export interface ConsumerGrantResult {
  grant: ConsumerGrantRow;
  replayed: boolean;
}

const HEX64 = /^[a-f0-9]{64}$/;
const text = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `consumer-grant.${field}:required`);
  }
  return value;
};
const positiveInt = (value: unknown, field: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `consumer-grant.${field}:shape`);
  }
  return value;
};
const purposeOf = (value: unknown): ReceiptPurpose => {
  const raw = text(value, 'purpose');
  if (!(RECEIPT_PURPOSES as readonly string[]).includes(raw)) {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `consumer-grant.purpose:${raw}`);
  }
  return raw as ReceiptPurpose;
};
const shaOf = (value: unknown): string => {
  const raw = text(value, 'artifactSha256').toLowerCase();
  if (!HEX64.test(raw)) throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer-grant.artifactSha256:shape');
  return raw;
};
const timestampOf = (value: unknown, field: string): string => {
  const raw = text(value, field);
  if (Number.isNaN(Date.parse(raw))) throw new PlatformError('FINAL_RECEIPT_INVALID', `consumer-grant.${field}:shape`);
  return raw;
};
const denyModel = (principal: Principal): void => {
  if ((principal as { kind?: string }).kind === 'model') {
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'delivery.consumer-grants');
  }
};
const fingerprintOf = (input: {
  projectId: string; artifactId: string; revision: number; artifactSha256: string;
  consumerRunId: string; purpose: ReceiptPurpose; expiresAt: string; authorizedBy: string;
}): string => [
  input.projectId, input.artifactId, String(input.revision), input.artifactSha256,
  input.consumerRunId, input.purpose, input.expiresAt, input.authorizedBy,
].join('\u0000');

export function createConsumerGrantService(deps: ConsumerGrantServiceDeps) {
  const db = deps.db;
  const now = deps.now ?? (() => new Date().toISOString());
  const uuid = deps.uuid ?? (() => randomUUID());
  const tx = <T>(action: () => T): T => {
    const candidate = db as unknown as { transaction?: (fn: () => unknown) => unknown };
    if (typeof candidate.transaction !== 'function') {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer-grant:transaction-unavailable');
    }
    return candidate.transaction.call(db, action) as T;
  };
  const appendAudit = (actor: string, action: string, target: string, details: unknown, createdAt: string): void => {
    appendControlAuditInTransaction(db, () => ({
      actor, action, target, details: canonicalJson(details),
      createdAt, correlationId: null,
    }));
  };

  return {
    /** 独立签发：服务端核对主体/项目/消费 run/有效版本后写入授权账本（一次签发 + 幂等重放）。 */
    grant(principal: Principal, input: ConsumerGrantInput): ConsumerGrantResult {
      denyModel(principal);
      const tenantId = text(principal.orgId, 'principal.orgId');
      const actorId = text(principal.actorId, 'principal.actorId');
      const projectId = text(input.projectId, 'projectId');
      const artifactId = text(input.artifactId, 'artifactId');
      const revision = positiveInt(input.revision, 'revision');
      const artifactSha256 = shaOf(input.artifactSha256);
      const consumerRunId = text(input.consumerRunId, 'consumerRunId');
      if (consumerRunId === 'scoring') throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer-grant.consumerRunId:placeholder');
      const purpose = purposeOf(input.purpose);
      const expiresAt = timestampOf(input.expiresAt, 'expiresAt');
      const idempotencyKey = text(input.idempotencyKey, 'idempotencyKey');
      const nowIso = timestampOf(now(), 'now');
      if (Date.parse(expiresAt) <= Date.parse(nowIso)) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer-grant.expiresAt:past');
      }
      deps.authorize(principal, 'work.delivery', { projectId, orgId: tenantId });
      if (!consumerGrantProjectExists(db, projectId)) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer-grant:project-not-found');
      }
      if (!consumerRunBoundToProject(db, { tenantId, projectId, consumerRunId })) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer-grant:consumer-run-invalid');
      }
      // 授权只绑定真实审定制品版本（当前有效 attempt 的已物化 revision+sha，QC 流水号另计），
      // 并与签发/消费复用同一明确批准判据（最新 qc 行明确批准同一目标）。
      const currentAttempt = resolveCurrentReviewAttempt(db, { tenantId, projectId, artifactId });
      if (currentAttempt === null) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer-grant:review-attempt-invalid');
      }
      const audited = resolveAuditedArtifactRevision(db, {
        tenantId, projectId, artifactId, reviewAttemptId: currentAttempt.attemptId, sha256: artifactSha256,
      });
      if (audited === null || audited.revision !== revision || audited.sha256 !== artifactSha256) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer-grant:artifact-version-invalid');
      }
      if (!consumerGrantQcSealExists(db, {
        tenantId, projectId, artifactId, reviewAttemptId: currentAttempt.attemptId, revision, artifactSha256,
      })) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer-grant:qc-seal-missing');
      }
      const fingerprint = fingerprintOf({ projectId, artifactId, revision, artifactSha256, consumerRunId, purpose, expiresAt, authorizedBy: actorId });
      const existing = consumerGrantFindByIdempotencyKey(db, tenantId, idempotencyKey);
      if (existing !== undefined) {
        const same = fingerprintOf({
          projectId: existing.projectId, artifactId: existing.artifactId, revision: existing.revision,
          artifactSha256: existing.artifactSha256, consumerRunId: existing.consumerRunId, purpose: existing.purpose,
          expiresAt: existing.expiresAt, authorizedBy: existing.authorizedBy,
        }) === fingerprint;
        if (!same) throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `consumer-grant.idempotencyKey reused: ${idempotencyKey}`);
        // 幂等重放不得复活/重新产生授权：已撤回/非 ACTIVE 原授权拒绝重放。
        if (existing.state !== 'ACTIVE') {
          throw new PlatformError('FINAL_RECEIPT_CONFLICT', `consumer-grant replayed non-active: ${existing.grantId}`);
        }
        return { grant: existing, replayed: true };
      }
      const row: ConsumerGrantRow = {
        grantId: `cgr-${uuid()}`,
        tenantId, projectId, artifactId, revision, artifactSha256, consumerRunId, purpose,
        state: 'ACTIVE', idempotencyKey, authorizedBy: actorId, authorizedAt: nowIso, expiresAt,
        revokedBy: null, revokedAt: null, revokeReason: null, createdAt: nowIso, updatedAt: nowIso,
      };
      try {
        tx(() => {
          consumerGrantInsert(db, row);
          appendAudit(actorId, CONSUMER_GRANT_AUDIT_ISSUED, row.grantId, {
            tenantId, projectId, artifactId, revision, artifactSha256, consumerRunId, purpose,
            authorizedBy: actorId, authorizedAt: nowIso, expiresAt, idempotencyKey,
          }, nowIso);
        });
      } catch (error) {
        const idempotencyRace = error instanceof PlatformError && error.code === 'FINAL_RECEIPT_CONFLICT';
        if (!idempotencyRace) throw error;
        const raced = consumerGrantFindByIdempotencyKey(db, tenantId, idempotencyKey);
        if (raced === undefined) throw error;
        const same = fingerprintOf({
          projectId: raced.projectId, artifactId: raced.artifactId, revision: raced.revision,
          artifactSha256: raced.artifactSha256, consumerRunId: raced.consumerRunId, purpose: raced.purpose,
          expiresAt: raced.expiresAt, authorizedBy: raced.authorizedBy,
        }) === fingerprint;
        if (!same) throw new PlatformError('IDEMPOTENCY_KEY_REUSED', `consumer-grant.idempotencyKey reused: ${idempotencyKey}`);
        if (raced.state !== 'ACTIVE') {
          throw new PlatformError('FINAL_RECEIPT_CONFLICT', `consumer-grant replayed non-active: ${raced.grantId}`);
        }
        return { grant: raced, replayed: true };
      }
      return { grant: row, replayed: false };
    },

    /** 独立撤回：只允许本租户 ACTIVE 授权撤回一次，写审计；同人同因重放幂等。 */
    revoke(principal: Principal, grantId: string, input: { reason?: unknown }): ConsumerGrantResult {
      denyModel(principal);
      const tenantId = text(principal.orgId, 'principal.orgId');
      const actorId = text(principal.actorId, 'principal.actorId');
      const id = text(grantId, 'grantId');
      const reason = text(input?.reason, 'reason');
      const current = consumerGrantGet(db, id);
      if (current === undefined || current.tenantId !== tenantId) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer-grant:not-found');
      }
      deps.authorize(principal, 'work.delivery', { projectId: current.projectId, orgId: tenantId });
      if (current.state === 'REVOKED') {
        if (current.revokedBy === actorId && current.revokeReason === reason) return { grant: current, replayed: true };
        throw new PlatformError('FINAL_RECEIPT_CONFLICT', `consumer-grant:already-revoked ${current.grantId}`);
      }
      const nowIso = timestampOf(now(), 'now');
      const revoked = tx(() => {
        const updated = consumerGrantRevoke(db, id, { revokedBy: actorId, revokedAt: nowIso, revokeReason: reason });
        if (updated === undefined || updated.state !== 'REVOKED') {
          throw new PlatformError('FINAL_RECEIPT_CONFLICT', `consumer-grant:revoke-failed ${id}`);
        }
        appendAudit(actorId, CONSUMER_GRANT_AUDIT_REVOKED, updated.grantId, {
          tenantId, projectId: updated.projectId, artifactId: updated.artifactId, revision: updated.revision,
          artifactSha256: updated.artifactSha256, consumerRunId: updated.consumerRunId, purpose: updated.purpose,
          revokedBy: actorId, revokedAt: nowIso, reason,
        }, nowIso);
        return updated;
      });
      return { grant: revoked, replayed: false };
    },

    /** 查询：同租户授权主体可读账本现值（跨租户不泄露存在性）。 */
    get(principal: Principal, grantId: string): ConsumerGrantRow {
      denyModel(principal);
      const tenantId = text(principal.orgId, 'principal.orgId');
      const current = consumerGrantGet(db, text(grantId, 'grantId'));
      if (current === undefined || current.tenantId !== tenantId) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer-grant:not-found');
      }
      deps.authorize(principal, 'work.delivery', { projectId: current.projectId, orgId: tenantId });
      return current;
    },
  };
}

export type ConsumerGrantService = ReturnType<typeof createConsumerGrantService>;
