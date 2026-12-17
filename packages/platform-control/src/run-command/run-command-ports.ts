/** 运行命令处理器的存储端口装配（run-command-ports）：把 PlatformStore 的运行命令发件箱
 *  方法接成 run-command-processor 需要的端口。只做委托转发与缺省补齐；唯一的判定是 W3 RLS
 *  租户围栏——五个端口每次调用都包在 store.transaction 的短事务里，事务体内先核上下文再
 *  参数化 set_config('app.org_id', tenantId, true)（is_local=true 随事务结束失效），并把
 *  返回消息复核到目标租户。事务体全同步，不跨 await 悬挂。 */
import type { RunCommandMessage } from '../command-outbox-store.js';
import { PlatformError } from '../registry.js';
import type { PlatformStorePort } from '../store.js';
import { runInTenantTransaction } from '../tenant-transaction.js';
import type { RunCommandProcessorPorts } from './run-command-processor.js';

/** 端口的认领缺省：workerId 与租约毫秒数。处理器逐条传参时以传参为准；这里只在调用方
 *  给出空主体或非正租约时兜底。tenantId 是 W3 RLS 的事务租户：空白在工厂即拒绝，绝不
 *  以未设上下文的名义放行空租户绕过。 */
export interface RunCommandPortOptions {
  workerId: string;
  leaseMs: number;
  tenantId?: string;
}

/** 缺租户拒绝码：工厂收不到非空白 tenantId 直接抛出，不创建端口。 */
const RUN_COMMAND_TENANT_REQUIRED = 'RUN_COMMAND_TENANT_REQUIRED';

/** 租户不符拒绝码：与 service.bindTenantContext 同码同语义——上下文已被设成别的租户、或
 *  返回消息不属目标租户，都是不同作用域，明确拒绝。 */
const RUN_COMMAND_TENANT_CONTEXT_MISMATCH = 'RUN_KNOWLEDGE_TENANT_CONTEXT_MISMATCH';

/** 返回消息的租户复核：不属目标租户（含旧无归属行）一律拒绝——即便队列 SQL 的租户过滤
 *  失守，这里也不把别的租户的消息交给处理器。 */
function assertMessageOfTenant(message: RunCommandMessage, tenantId: string): void {
  if (message.tenantId !== tenantId) {
    throw new PlatformError(
      RUN_COMMAND_TENANT_CONTEXT_MISMATCH,
      `run command ${message.messageId} belongs to ${message.tenantId ?? '<none>'}, not tenant ${tenantId}`,
    );
  }
}

/** 把存储方法接成处理器端口；五个端口与 store 的 runCommand* 一一对应。 */
export function createRunCommandProcessorPorts(
  store: PlatformStorePort,
  options: RunCommandPortOptions,
): RunCommandProcessorPorts {
  const tenantId = options.tenantId ?? '';
  if (tenantId.trim().length === 0) {
    throw new PlatformError(RUN_COMMAND_TENANT_REQUIRED, 'run-command ports require a non-blank tenantId for the W3 RLS transaction scope');
  }
  return {
    due: (now, limit) =>
      runInTenantTransaction(store, tenantId, () => {
        const messages = store.runCommandDue(now, limit);
        for (const message of messages) assertMessageOfTenant(message, tenantId);
        return messages;
      }),
    claim: (messageId, claimedBy, now, leaseMs) =>
      runInTenantTransaction(store, tenantId, () => {
        const claimed = store.runCommandClaim(
          messageId,
          claimedBy.trim().length > 0 ? claimedBy : options.workerId,
          now,
          leaseMs > 0 ? leaseMs : options.leaseMs,
        );
        if (claimed === undefined) return undefined;
        assertMessageOfTenant(claimed, tenantId);
        return claimed;
      }),
    ack: (messageId, claimEpoch) => runInTenantTransaction(store, tenantId, () => store.runCommandAck(messageId, claimEpoch)),
    retry: (messageId, claimEpoch, nextAttemptAt, lastError, maxAttempts) =>
      runInTenantTransaction(store, tenantId, () =>
        store.runCommandRetry(messageId, claimEpoch, nextAttemptAt, lastError, maxAttempts),
      ),
    reclaimExpired: (now) => runInTenantTransaction(store, tenantId, () => store.runCommandReclaimExpired(now)),
  };
}
