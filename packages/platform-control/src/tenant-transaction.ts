/** 租户事务包装（W3 run-command 端口与 W4 召回消费拍共用）：把「开短事务 → 核既有租户
 *  上下文 → 参数化 set_config('app.org_id', tenantId, true)（is_local=true 随事务结束失效）→
 *  执行内部同步调用」收口成一个入口。事务体全同步，不跨 await 悬挂；事务随返回/抛错由
 *  store.transaction 收尾。 */
import { PlatformError } from './registry.js';
import type { Principal } from './policy.js';
import type { PlatformStorePort } from './store.js';

type TenantStore = Pick<PlatformStorePort, 'db' | 'transaction'>;

/** 租户不符拒绝码：与 service.bindTenantContext 同码同语义——上下文已被设成别的租户，是
 *  不同作用域，明确拒绝。 */
const RUN_COMMAND_TENANT_CONTEXT_MISMATCH = 'RUN_KNOWLEDGE_TENANT_CONTEXT_MISMATCH';

/** 短事务包装：事务体内先核 app.org_id（已设成别的租户拒绝，同租户或未设置放行），随后
 *  参数化 set_config 占住本事务的租户上下文，再执行内部同步调用。全程同步，不跨 await。 */
export function runInTenantTransaction<T>(store: TenantStore, tenantId: string, action: () => T): T {
  return store.transaction(() => {
    const current = store.db.prepare("SELECT current_setting('app.org_id', true) AS org_id").get() as
      | { org_id?: unknown }
      | undefined;
    const existing = current?.org_id === null || current?.org_id === undefined ? undefined : String(current.org_id);
    if (existing !== undefined && existing.length > 0 && existing !== tenantId) {
      throw new PlatformError(
        RUN_COMMAND_TENANT_CONTEXT_MISMATCH,
        `rls tenant context already ${existing}, refusing run-command tenant ${tenantId}`,
      );
    }
    store.db.prepare("SELECT set_config('app.org_id', ?, true)").get(tenantId);
    return action();
  });
}

/** 受控 HTTP 入口只认认证主体携带的机构。拒绝上下文冲突时不向调用方披露其他机构。 */
export function runInAuthenticatedTenantTransaction<T>(
  store: TenantStore | undefined, user: Principal | string,
  deniedCode: 'CORRECTION_SCOPE_ACCESS_DENIED' | 'ROLE_EVALUATION_SCOPE_ACCESS_DENIED', action: () => T,
): T {
  const tenant = typeof user === 'string' ? undefined : user.orgId;
  if (!store || typeof tenant !== 'string' || !tenant || tenant.trim() !== tenant || tenant.includes('\0')) {
    throw new PlatformError(deniedCode);
  }
  try {
    return runInTenantTransaction(store, tenant, action);
  } catch (error) {
    if (error instanceof PlatformError && error.code === RUN_COMMAND_TENANT_CONTEXT_MISMATCH)
      throw new PlatformError(deniedCode);
    throw error;
  }
}
