/** 同步桥：把 worker_threads 里的异步 pg 客户端变成主线程可同步调用的形式。 */
import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from 'node:worker_threads';
import { logger } from '../observability.js';

/** worker 侧回传的错误形状；pg 的 code/constraint/detail 原样保留。 */
export interface BridgeErrorPayload {
  message: string;
  code?: string;
  constraint?: string;
  detail?: string;
}

export interface BridgeReply {
  ok: boolean;
  result?: unknown;
  error?: BridgeErrorPayload;
}

/** 崩溃轮询切片：Atomics.wait 分块醒来，间隔足够小以便及时感知 worker 退出。 */
const PROBE_SLICE_MS = 50;

/** 默认单次调用超时：可经 PG_BRIDGE_TIMEOUT_MS 覆盖，默认 60s。超时视为桥已坏，worker 被终止，
 *  连接断开由 PostgreSQL 回滚未提交事务。全量并发下建库（DROP/CREATE DATABASE）实测 12–23s，
 *  原先 30s 上限只剩不到 1 倍余量，故默认提到 60s。 */
export const DEFAULT_CALL_TIMEOUT_MS = Number(process.env.PG_BRIDGE_TIMEOUT_MS) || 60000;

/** 分档超时类别：connect（建桥连库与会话核验）、oltp（短查询与事务控制）、long（迁移、DDL、建库等长操作）。 */
export type BridgeTimeoutClass = 'connect' | 'oltp' | 'long';

const positiveEnvMs = (name: string): number | undefined => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
};

/** 分档默认值（connect 15s / oltp 10s / long 60s）：保留 60s 为 long 档默认上限，显式传入更长值不被截断。
 *  可经 PG_BRIDGE_CONNECT_TIMEOUT_MS / PG_BRIDGE_OLTP_TIMEOUT_MS / PG_BRIDGE_LONG_TIMEOUT_MS 覆盖；
 *  long 档缺省沿用 PG_BRIDGE_TIMEOUT_MS（DEFAULT_CALL_TIMEOUT_MS，60s）。 */
export const DEFAULT_TIMEOUTS_MS: Readonly<Record<BridgeTimeoutClass, number>> = {
  connect: positiveEnvMs('PG_BRIDGE_CONNECT_TIMEOUT_MS') ?? 15000,
  oltp: positiveEnvMs('PG_BRIDGE_OLTP_TIMEOUT_MS') ?? 10000,
  long: positiveEnvMs('PG_BRIDGE_LONG_TIMEOUT_MS') ?? DEFAULT_CALL_TIMEOUT_MS,
};

/** 慢调用日志阈值：缺省 1s，可经 PG_BRIDGE_SLOW_LOG_MS 覆盖（0 表示每次调用都记）。 */
const defaultSlowThresholdMs = (): number => {
  const raw = process.env.PG_BRIDGE_SLOW_LOG_MS;
  if (raw === undefined || raw === '') return 1000;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 1000;
};

/** 桥调用元信息（PgConnection 传入）：仅枚举/计数，绝不含 SQL 文本、参数、连接串或密钥。 */
export interface BridgeCallMeta {
  timeoutClass?: BridgeTimeoutClass;
  attempt?: number;
  retried?: boolean;
  rebuilt?: boolean;
}

/** 慢调用日志/指标字段：只含 op 与耗时、档位、重试/重建计数等元信息，绝不带 SQL 文本、参数、连接串或密钥。 */
export interface SlowBridgeCall {
  op: string;
  elapsedMs: number;
  timeoutMs: number;
  ok: boolean;
  timeoutClass: BridgeTimeoutClass;
  attempt: number;
  retried: boolean;
  rebuilt: boolean;
}

export interface SyncBridgeOptions {
  execArgv?: string[];
  slowThresholdMs?: number;
  onSlowCall?: (info: SlowBridgeCall) => void;
}

/** worker 死亡标记；正常回复只做 +1 递增，永远不会落到负数。 */
const DEAD_FLAG = -1;

/**
 * 对齐 SQLite 时代的错误契约：唯一约束冲突（SQLSTATE 23505）的文案必须含大写 UNIQUE
 * （SQLite 文案为 `UNIQUE constraint failed: table.column`，调用方按 /UNIQUE/ 匹配），
 * 而 PG 原生文案是小写的 `duplicate key value violates unique constraint ...`，在此改写。
 * code 保持 PG 原生 SQLSTATE（'23505'）不动：pg-platform-store 等调用方按 code 分类重试。
 */
function toBridgeError(code: string, message: string, constraint?: string, detail?: string)
  : Error & { code?: string; constraint?: string; detail?: string } {
  const finalMessage = code === '23505'
    ? `UNIQUE constraint failed${constraint ? ` (${constraint})` : ''}: ${message}`
    : message;
  const error = new Error(finalMessage) as Error & { code?: string; constraint?: string; detail?: string };
  error.code = code;
  error.constraint = constraint;
  error.detail = detail;
  return error;
}

export class SyncBridge {
  private readonly worker: Worker;
  private readonly port: MessagePort;
  private readonly flag: Int32Array;
  private dead = false;
  private closed = false;
  private readonly slowThresholdMs: number;
  private readonly onSlowCall: (info: SlowBridgeCall) => void;

  constructor(workerUrl: URL | string, workerOptions: SyncBridgeOptions = {}) {
    const channel = new MessageChannel();
    this.port = channel.port1;
    const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    this.flag = new Int32Array(shared);
    this.worker = new Worker(workerUrl, {
      workerData: { port: channel.port2, shared },
      transferList: [channel.port2],
      execArgv: workerOptions.execArgv ?? [],
    });
    this.worker.unref();
    this.worker.on('error', () => this.markDead());
    this.worker.on('exit', () => this.markDead());
    this.slowThresholdMs = workerOptions.slowThresholdMs ?? defaultSlowThresholdMs();
    this.onSlowCall = workerOptions.onSlowCall ?? ((info) => {
      logger.warn('pg.bridge.slow_call', { ...info });
    });
  }

  /** worker 已退出（崩溃或已关闭）时返回 true；调用方据此重建桥。 */
  get isDead(): boolean {
    return this.dead;
  }

  /** 底层 worker 句柄，供诊断与测试（例如在测试里真杀 worker）使用。 */
  get workerThread(): Worker {
    return this.worker;
  }

  private markDead(): void {
    if (this.dead) return;
    this.dead = true;
    // -1 与 worker 的递增计数区分开：等待中的 call 会以 not-equal 醒来并看到 dead。
    Atomics.store(this.flag, 0, DEAD_FLAG);
    Atomics.notify(this.flag, 0);
  }

  /**
   * 同步执行一次 worker 操作。
   * 关键点（实测踩坑）：必须在 postMessage 之前快照标记值，之后只等待“相对该快照发生变化”。
   * 否则上一次调用遗留的 stale notify 会让 Atomics.wait(flag,0,0) 以 not-equal 立刻返回，
   * 或者反过来永远等不到新的 notify。worker 每次回复都 Atomics.add(flag,0,1)，保证值必然变化。
   *
   * 崩溃检测：Atomics.wait 阻塞期间主线程事件循环停摆，'exit' 回调不会执行，worker.threadId
   * 也不会更新，因此不能依赖它们。worker 自身在 process.on('exit')（未捕获异常、未处理 rejection、
   * process.exit 都会触发）里把标记写成 DEAD_FLAG(-1) 并 notify，主线程据此在阻塞中立即感知崩溃。
   * 被外部硬杀（SIGKILL/worker.terminate）时 worker 侧拿不到任何钩子，只能靠超时兜底。
   *
   * 重试与重建由调用方（PgConnection）负责：本层只记录单次调用的档位/尝试/重试/重建元信息，
   * 不自行重放任何操作（写操作必须 fail-closed）。
   */
  call(op: string, payload: unknown, timeoutMs = DEFAULT_CALL_TIMEOUT_MS, meta: BridgeCallMeta = {}): unknown {
    if (this.closed) throw toBridgeError('PG_BRIDGE_DEAD', 'pg bridge is closed');
    if (this.dead) throw toBridgeError('PG_BRIDGE_DEAD', 'pg worker is no longer running');
    const startedAt = Date.now();
    let ok = false;
    try {
      const result = this.waitForReply(op, payload, timeoutMs);
      ok = true;
      return result;
    } finally {
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= this.slowThresholdMs) {
        try {
          const info: SlowBridgeCall = {
            op,
            elapsedMs,
            timeoutMs,
            ok,
            timeoutClass: meta.timeoutClass ?? 'oltp',
            attempt: meta.attempt ?? 1,
            retried: meta.retried ?? false,
            rebuilt: meta.rebuilt ?? false,
          };
          this.onSlowCall(info);
        } catch {
          // 可观测性失败不得覆盖业务调用结果。
        }
      }
    }
  }

  /** 发送请求并阻塞等待回复（主体沿用原 call 的 Atomics.wait 轮询逻辑）。 */
  private waitForReply(op: string, payload: unknown, timeoutMs: number): unknown {
    const deadline = Date.now() + timeoutMs;
    this.port.postMessage({ op, payload });
    for (;;) {
      const received = receiveMessageOnPort(this.port);
      if (received) {
        const reply = received.message as BridgeReply;
        if (reply.ok) return reply.result;
        const payloadError = reply.error ?? { message: 'PG_BRIDGE_ERROR' };
        const error = toBridgeError(payloadError.code ?? 'PG_ERROR', payloadError.message,
          payloadError.constraint, payloadError.detail);
        throw error;
      }
      if (this.dead) {
        throw toBridgeError('PG_BRIDGE_DEAD', 'pg worker is no longer running');
      }
      const current = Atomics.load(this.flag, 0);
      if (current === DEAD_FLAG) {
        // worker 已写死亡标记（进程级崩溃），把它同步到主线程状态。
        this.markDead();
        throw toBridgeError('PG_BRIDGE_DEAD', 'pg worker crashed while waiting for a reply');
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        // 超时直接终止 worker：socket 关闭后 PostgreSQL 会回滚该连接上未提交的事务，
        // 不会留下半开事务。之后的 call 会以 PG_BRIDGE_DEAD 立即失败，调用方需重建连接。
        this.terminate();
        throw toBridgeError('PG_BRIDGE_TIMEOUT', `pg bridge timed out after ${timeoutMs}ms on op ${op}`);
      }
      Atomics.wait(this.flag, 0, current, Math.min(remaining, PROBE_SLICE_MS));
    }
  }

  /** 终止 worker（超时或调用方主动放弃时用）；之后 call 抛 PG_BRIDGE_DEAD。 */
  terminate(): void {
    this.markDead();
    void this.worker.terminate();
  }

  /** 结束 worker；已关闭时幂等。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.terminate();
    this.port.close();
  }
}
