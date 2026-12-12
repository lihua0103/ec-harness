/** 运行命令处理器的存储端口装配（run-command-ports）：把 PlatformStore 的运行命令发件箱
 *  方法接成 run-command-processor 需要的端口。只做委托转发与缺省补齐，不含判定。 */
import type { PlatformStorePort } from '../store.js';
import type { RunCommandProcessorPorts } from './run-command-processor.js';

/** 端口的认领缺省：workerId 与租约毫秒数。处理器逐条传参时以传参为准；这里只在调用方
 *  给出空主体或非正租约时兜底。 */
export interface RunCommandPortOptions {
  workerId: string;
  leaseMs: number;
}

/** 把存储方法接成处理器端口；五个端口与 store 的 runCommand* 一一对应。 */
export function createRunCommandProcessorPorts(
  store: PlatformStorePort,
  options: RunCommandPortOptions,
): RunCommandProcessorPorts {
  return {
    due: (now, limit) => store.runCommandDue(now, limit),
    claim: (messageId, claimedBy, now, leaseMs) =>
      store.runCommandClaim(
        messageId,
        claimedBy.trim().length > 0 ? claimedBy : options.workerId,
        now,
        leaseMs > 0 ? leaseMs : options.leaseMs,
      ),
    ack: (messageId, claimEpoch) => store.runCommandAck(messageId, claimEpoch),
    retry: (messageId, claimEpoch, nextAttemptAt, lastError, maxAttempts) =>
      store.runCommandRetry(messageId, claimEpoch, nextAttemptAt, lastError, maxAttempts),
    reclaimExpired: (now) => store.runCommandReclaimExpired(now),
  };
}
