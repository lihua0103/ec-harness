/** 审计链完整性只读 worker 的主线程控制器（OPS-02）：懒启动 worker、按请求 id 关联回复、
 *  worker 崩溃/被杀后丢弃旧线程并在下次请求时重建（检查点持久化在库内，重建后从 lastSequence 续算）。
 *  worker 未 ref，不阻止进程退出；suspend/close 主动终止并拒绝在途请求。 */

import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./audit-integrity-worker.mjs', import.meta.url);

/** 可解释序号空洞（C-12）：IDENTITY 序号不随回滚回收留下的跳号；不断链，只披露供运维对照。 */
export interface AuditIntegrityChainGap {
  expectedSequence: number;
  foundSequence: number;
}

/** 增量推进结果（与 worker 回复同形）。 */
export interface AuditIntegrityAdvanceOutcome {
  skipped: boolean;
  reason?: string;
  advancedRows?: number;
  lastSequence?: number;
  headDigest?: string;
  count?: number;
  complete?: boolean;
  chainConsistent?: boolean;
  /** C-12：本次推进吸收的可解释序号空洞（IDENTITY 空洞不断链，不再停在缺口前）。 */
  gaps?: ReadonlyArray<AuditIntegrityChainGap>;
  stoppedAtBreak?: boolean;
  expectedSequence?: number;
  foundSequence?: number;
}

/** 全量重算结果。 */
export interface AuditIntegrityFullOutcome {
  skipped: boolean;
  reason?: string;
  lastSequence?: number;
  headDigest?: string;
  count?: number;
  chainConsistent?: boolean;
  breaks?: ReadonlyArray<{ sequence: number; reason: 'NON_MONOTONIC' | 'DUPLICATE_SEQUENCE' }>;
  /** C-12：扫描遇到的可解释序号空洞；只披露，不参与 chainConsistent。 */
  gaps?: ReadonlyArray<AuditIntegrityChainGap>;
}

export interface AuditIntegrityPump {
  advance(): Promise<AuditIntegrityAdvanceOutcome>;
  full(): Promise<AuditIntegrityFullOutcome>;
  /** 终止当前 worker 但保持可再次使用（重启恢复：下次调用重建 worker 并从检查点续算）。 */
  suspend(): void;
  /** 永久关闭：后续 advance/full 立即拒绝。 */
  close(): void;
  /** 仅供测试：强杀当前 worker 以验证重建恢复。 */
  killWorkerForTest(): void;
}

export interface AuditIntegrityPumpOptions {
  connectionString: string;
  deploymentOrgId?: string;
  batchSize?: number;
}

interface WorkerReply {
  id?: number;
  ok?: boolean;
  result?: unknown;
  error?: { message?: string; code?: string };
}

const pumpError = (code: string, message: string): Error & { code?: string } => {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
};

/** 创建只读 worker 控制器；连接串含口令，只传给 worker，绝不写日志。 */
export function createAuditIntegrityPump(options: AuditIntegrityPumpOptions): AuditIntegrityPump {
  let worker: Worker | undefined;
  let nextId = 1;
  let closed = false;
  let advanceInFlight: Promise<AuditIntegrityAdvanceOutcome> | undefined;
  let fullInFlight: Promise<AuditIntegrityFullOutcome> | undefined;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>();

  const rejectPending = (code: string, message: string): void => {
    for (const entry of pending.values()) entry.reject(pumpError(code, message));
    pending.clear();
  };

  const ensureWorker = (): Worker => {
    if (worker !== undefined) return worker;
    if (closed) throw pumpError('AUDIT_INTEGRITY_PUMP_CLOSED', 'audit integrity pump is closed');
    const spawned = new Worker(WORKER_URL, {
      workerData: {
        connectionString: options.connectionString,
        ...(options.deploymentOrgId === undefined ? {} : { deploymentOrgId: options.deploymentOrgId }),
        ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
      },
      execArgv: [],
    });
    spawned.unref();
    spawned.on('message', (message: WorkerReply) => {
      if (worker !== spawned || typeof message.id !== 'number') return;
      const entry = pending.get(message.id);
      if (entry === undefined) return;
      pending.delete(message.id);
      if (message.ok === true) {
        entry.resolve(message.result);
      } else {
        entry.reject(pumpError(
          message.error?.code ?? 'AUDIT_INTEGRITY_WORKER_ERROR',
          message.error?.message ?? 'audit integrity worker failed',
        ));
      }
    });
    const failWorker = (): void => {
      if (worker !== spawned) return;
      worker = undefined;
      rejectPending('AUDIT_INTEGRITY_WORKER_DEAD', 'audit integrity worker exited unexpectedly');
    };
    spawned.on('error', failWorker);
    spawned.on('exit', failWorker);
    worker = spawned;
    return spawned;
  };

  const request = <T>(op: 'advance' | 'full'): Promise<T> => {
    let target: Worker;
    try {
      target = ensureWorker();
    } catch (error) {
      return Promise.reject(error);
    }
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        target.postMessage({ id, op });
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  };

  const advance = (): Promise<AuditIntegrityAdvanceOutcome> => {
    // 同一次推进未完时复用同一 promise，调度拍重复触发不堆叠请求。
    if (advanceInFlight !== undefined) return advanceInFlight;
    let tracked: Promise<AuditIntegrityAdvanceOutcome>;
    tracked = request<AuditIntegrityAdvanceOutcome>('advance')
      .finally(() => { if (advanceInFlight === tracked) advanceInFlight = undefined; });
    advanceInFlight = tracked;
    return tracked;
  };

  const full = (): Promise<AuditIntegrityFullOutcome> => {
    if (fullInFlight !== undefined) return fullInFlight;
    let tracked: Promise<AuditIntegrityFullOutcome>;
    tracked = request<AuditIntegrityFullOutcome>('full')
      .finally(() => { if (fullInFlight === tracked) fullInFlight = undefined; });
    fullInFlight = tracked;
    return tracked;
  };

  const stopWorker = (): void => {
    const active = worker;
    worker = undefined;
    rejectPending('AUDIT_INTEGRITY_WORKER_STOPPED', 'audit integrity worker stopped');
    if (active !== undefined) void active.terminate();
  };

  return {
    advance,
    full,
    suspend: stopWorker,
    close: () => {
      closed = true;
      stopWorker();
    },
    killWorkerForTest: stopWorker,
  };
}
