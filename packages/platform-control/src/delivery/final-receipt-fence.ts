/** EL03B1 生产写路径事务围栏：与 advisory lock 同一连接事务内的同步一次性登记表。
 *  锁内作用域按具体 PgConnection 对象身份关联，登记完整 fenceToken 与
 *  tenant/project/artifact/分配序号（max+1）；写入前核对登记、当前 max、身份与
 *  allocation/receipt 的 token 全等。缺失/过期/错连接/重复一律 FENCE_STALE_WRITE_REJECTED，
 *  不凭 token 前缀或调用方声明放行；嵌套作用域不得借用，finally 清理，异常/回滚不得重用。 */
import { PlatformError } from '../registry.js';
import type { PgConnection } from '../pg/pg-connection.js';
import type { DeliveryFinalReceiptIssueInput } from './final-receipt-store.js';

export interface FinalReceiptFenceIdentity {
  tenantId: string;
  projectId: string;
  artifactId: string;
}

interface FenceRegistration {
  readonly token: string;
  readonly identity: FinalReceiptFenceIdentity;
  readonly revision: number;
}

interface FenceScope {
  readonly connection: PgConnection;
  readonly identity: FinalReceiptFenceIdentity;
  readonly expectedRevision: number;
  registration: FenceRegistration | null;
  consumed: boolean;
  active: boolean;
}

const scopesByConnection = new WeakMap<PgConnection, FenceScope[]>();

function reject(detail: string): never {
  throw new PlatformError('FENCE_STALE_WRITE_REJECTED', detail);
}

const sameIdentity = (a: FinalReceiptFenceIdentity, b: FinalReceiptFenceIdentity): boolean =>
  a.tenantId === b.tenantId && a.projectId === b.projectId && a.artifactId === b.artifactId;

const isRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

const topScope = (connection: PgConnection): FenceScope => {
  const stack = scopesByConnection.get(connection);
  if (stack === undefined || stack.length === 0) reject('fence:scope-missing');
  if (stack.length > 1) reject('fence:nested-scope-forbidden');
  const scope = stack[stack.length - 1];
  if (!scope.active) reject('fence:scope-missing');
  return scope;
};

/** 在已持咨询锁的同一连接事务内开启同步围栏作用域；嵌套开启直接拒绝（不借用外层登记）。 */
export function openFinalReceiptFenceScope<T>(
  connection: PgConnection,
  identity: FinalReceiptFenceIdentity,
  expectedRevision: number,
  action: () => T,
): T {
  if (typeof connection !== 'object' || connection === null) reject('fence:connection-missing');
  if (!isRevision(expectedRevision)) reject('fence:expected-revision-invalid');
  const existing = scopesByConnection.get(connection);
  if (existing !== undefined && existing.length > 0) reject('fence:nested-scope-forbidden');
  const scope: FenceScope = {
    connection,
    identity: { tenantId: identity.tenantId, projectId: identity.projectId, artifactId: identity.artifactId },
    expectedRevision,
    registration: null,
    consumed: false,
    active: true,
  };
  scopesByConnection.set(connection, [scope]);
  try {
    return action();
  } finally {
    scope.active = false;
    scope.registration = null;
    const stack = scopesByConnection.get(connection);
    if (stack !== undefined) {
      const index = stack.lastIndexOf(scope);
      if (index >= 0) stack.splice(index, 1);
      if (stack.length === 0) scopesByConnection.delete(connection);
    }
  }
}

/** 锁内登记一次性完整 token；身份/序号必须与作用域一致，重复登记拒绝。 */
export function registerFinalReceiptFenceToken(
  connection: PgConnection,
  identity: FinalReceiptFenceIdentity,
  token: string,
  revision: number,
): void {
  const scope = topScope(connection);
  if (!sameIdentity(scope.identity, identity)) reject('fence:identity-mismatch');
  if (!isRevision(revision) || revision !== scope.expectedRevision) reject('fence:revision-mismatch');
  if (typeof token !== 'string' || token.length === 0) reject('fence:token-invalid');
  if (scope.consumed) reject('fence:token-consumed');
  if (scope.registration !== null) reject('fence:duplicate-registration');
  scope.registration = {
    token,
    identity: { tenantId: identity.tenantId, projectId: identity.projectId, artifactId: identity.artifactId },
    revision,
  };
}

/** 三写之前同连接事务围栏核验：登记存在、当前 max+1 与分配序号一致、token 全等、身份全等；
 *  核验通过即消费（一次性），此后同一 token/同作用域重复写入拒绝。 */
export function assertFinalReceiptWriteFence(
  connection: PgConnection,
  input: DeliveryFinalReceiptIssueInput,
): void {
  const scope = topScope(connection);
  if (scope.consumed) reject('fence:token-consumed');
  const registration = scope.registration;
  if (registration === null) reject('fence:token-unregistered');
  const { allocation, receipt } = input;
  const identity: FinalReceiptFenceIdentity = {
    tenantId: allocation.tenantId,
    projectId: allocation.projectId,
    artifactId: allocation.artifactId,
  };
  if (!sameIdentity(identity, scope.identity) || !sameIdentity(identity, registration.identity)
    || !sameIdentity(identity, {
      tenantId: receipt.identity.tenantId,
      projectId: receipt.identity.projectId,
      artifactId: receipt.identity.artifactId,
    })) {
    reject('fence:identity-mismatch');
  }
  if (!isRevision(allocation.revision) || !isRevision(receipt.identity.revision)
    || allocation.revision !== receipt.identity.revision
    || allocation.revision !== registration.revision
    || allocation.revision !== scope.expectedRevision) {
    reject('fence:revision-mismatch');
  }
  if (typeof allocation.fenceToken !== 'string' || typeof receipt.fenceToken !== 'string'
    || allocation.fenceToken !== registration.token || receipt.fenceToken !== registration.token) {
    reject('fence:token-mismatch');
  }
  const row = connection.prepare(
    'SELECT COALESCE(MAX(revision),0) AS max_revision FROM delivery_revision_allocations WHERE tenant_id=? AND project_id=? AND artifact_id=?',
  ).get(identity.tenantId, identity.projectId, identity.artifactId) as { max_revision?: string | number | null } | undefined;
  const raw = row?.max_revision;
  const currentMax = raw === null || raw === undefined ? 0 : Number(raw);
  if (!Number.isSafeInteger(currentMax) || currentMax < 0) reject('fence:max-invalid');
  if (currentMax + 1 !== allocation.revision) reject('fence:sequence-stale');
  scope.consumed = true;
  scope.registration = null;
}
