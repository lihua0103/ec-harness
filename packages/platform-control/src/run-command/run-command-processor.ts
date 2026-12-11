/** 运行命令处理器的纯编排：每个 tick 先回收过期租约，再按租约逐条认领到期命令，交给按 kind
 *  登记的处理器，并按结果确认、重试或转死。只依赖 RunCommandProcessorPorts 与调用方传入的 now，
 *  不直接接触存储，也不读系统时钟。 */
import type { RunCommandMessage } from '../command-outbox-store.js';

/** 处理器对一条命令的处置：完成、带下次时刻和错误的重试，或直接判死。 */
export type RunCommandOutcome = 'DONE' | { retry: { nextAttemptAt: string; lastError: string } } | 'DEAD';

/** 某个 kind 的命令处理器；收到的是认领后的消息（attempts 已加一、claimEpoch 为新值）。 */
export type RunCommandHandler = (message: RunCommandMessage) => Promise<RunCommandOutcome>;

/** 处理器需要的存储能力；签名与 command-outbox-store 对应函数去掉 db 参数后一致。 */
export interface RunCommandProcessorPorts {
  /** 到期待派消息，按调度顺序返回至多 limit 条。 */
  due(now: string, limit: number): RunCommandMessage[];
  /** 仅从 PENDING 认领；成功返回认领后的消息，失败返回 undefined。 */
  claim(messageId: string, claimedBy: string, now: string, leaseMs: number): RunCommandMessage | undefined;
  /** 按 claimEpoch 围栏确认完成；返回是否改动一行。 */
  ack(messageId: string, claimEpoch: number): boolean;
  /** 按 claimEpoch 围栏重试；返回最终状态，围栏不符返回 false。 */
  retry(
    messageId: string,
    claimEpoch: number,
    nextAttemptAt: string,
    lastError: string,
    maxAttempts: number,
  ): 'PENDING' | 'DEAD' | false;
  /** 回收过期认领，返回回收条数。 */
  reclaimExpired(now: string): number;
}

/** 处理器实例参数；时间相关的租约与退避都来自这里，不在模块内取时钟。 */
export interface RunCommandProcessorOptions {
  workerId: string;
  leaseMs: number;
  maxAttempts: number;
  batchSize: number;
  backoffMs: (attempts: number) => number;
}

/** 单次 tick 的计数；claimed 为认领成功条数，done/retried/dead 为最终落点条数。 */
export interface RunCommandTick {
  reclaimed: number;
  claimed: number;
  done: number;
  retried: number;
  dead: number;
}

/** 运行命令处理器：登记 kind 到处理器的映射，并按 tick 驱动发件箱。 */
export interface RunCommandProcessor {
  /** 登记 kind 的处理器；同一 kind 重复登记抛 RUN_COMMAND_HANDLER_DUPLICATE。 */
  register(kind: string, handler: RunCommandHandler): void;
  /** 处理一轮到期命令；同一时刻只处理一条，返回本轮计数。 */
  tick(now: string): Promise<RunCommandTick>;
}

/** 一次认领的处置结果；IGNORED 表示 ack/retry 因租约易主未生效，不计任何落点。 */
type RunCommandSettlement = 'DONE' | 'RETRIED' | 'DEAD' | 'IGNORED';

/** ISO 时刻加毫秒；now 由调用方给出，纯计算不读时钟。 */
function addMilliseconds(now: string, milliseconds: number): string {
  return new Date(Date.parse(now) + milliseconds).toISOString();
}

/** 异常转 lastError：取 Error.message（非 Error 转字符串）并截断到前 500 字。 */
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

/** 按端口重试语义落库并映射计数：DEAD 计 dead、PENDING 计 retried、false 不计。 */
function settleRetry(
  ports: RunCommandProcessorPorts,
  message: RunCommandMessage,
  nextAttemptAt: string,
  lastError: string,
  maxAttempts: number,
): RunCommandSettlement {
  const result = ports.retry(message.messageId, message.claimEpoch, nextAttemptAt, lastError, maxAttempts);
  if (result === 'DEAD') return 'DEAD';
  if (result === 'PENDING') return 'RETRIED';
  return 'IGNORED';
}

/** 执行已认领命令的处理器并落定结果；缺处理器与处理器抛异常都折算为一次失败重试。 */
async function settleClaimed(
  ports: RunCommandProcessorPorts,
  options: RunCommandProcessorOptions,
  handlers: ReadonlyMap<string, RunCommandHandler>,
  message: RunCommandMessage,
  now: string,
): Promise<RunCommandSettlement> {
  const handler = handlers.get(message.kind);
  if (handler === undefined) {
    return settleRetry(
      ports,
      message,
      addMilliseconds(now, options.backoffMs(message.attempts)),
      'RUN_COMMAND_HANDLER_MISSING',
      options.maxAttempts,
    );
  }
  let outcome: RunCommandOutcome;
  try {
    outcome = await handler(message);
  } catch (error) {
    return settleRetry(
      ports,
      message,
      addMilliseconds(now, options.backoffMs(message.attempts)),
      errorText(error),
      options.maxAttempts,
    );
  }
  if (outcome === 'DONE') return ports.ack(message.messageId, message.claimEpoch) ? 'DONE' : 'IGNORED';
  if (outcome === 'DEAD') return settleRetry(ports, message, now, 'RUN_COMMAND_DEAD', 0);
  return settleRetry(ports, message, outcome.retry.nextAttemptAt, outcome.retry.lastError, options.maxAttempts);
}

/** 创建运行命令处理器；返回的实例持有 kind→handler 映射，tick 之间不保留其他状态。 */
export function createRunCommandProcessor(
  ports: RunCommandProcessorPorts,
  options: RunCommandProcessorOptions,
): RunCommandProcessor {
  const handlers = new Map<string, RunCommandHandler>();
  return {
    register(kind, handler) {
      if (handlers.has(kind)) throw new Error('RUN_COMMAND_HANDLER_DUPLICATE');
      handlers.set(kind, handler);
    },
    async tick(now) {
      const tick: RunCommandTick = {
        reclaimed: ports.reclaimExpired(now),
        claimed: 0,
        done: 0,
        retried: 0,
        dead: 0,
      };
      for (const message of ports.due(now, options.batchSize)) {
        const claimed = ports.claim(message.messageId, options.workerId, now, options.leaseMs);
        if (claimed === undefined) continue;
        tick.claimed += 1;
        const settlement = await settleClaimed(ports, options, handlers, claimed, now);
        if (settlement === 'DONE') tick.done += 1;
        else if (settlement === 'RETRIED') tick.retried += 1;
        else if (settlement === 'DEAD') tick.dead += 1;
      }
      return tick;
    },
  };
}
