/** 对齐 SQLite store 同步用法（exec/prepare/transaction/close）的 PostgreSQL 连接层。 */
import { logger } from '../observability.js';
import { PlatformError } from '../registry.js';
import { bindControlSession } from './control-session.js';
import { assertIsolatedTestTarget } from './isolated-test-target.js';
import {
  DEFAULT_TIMEOUTS_MS,
  SyncBridge,
  type BridgeCallMeta,
  type BridgeTimeoutClass,
} from './pg-sync-bridge.js';

const WORKER_URL = new URL('./pg-connection-worker.mjs', import.meta.url);

/** 桥断连自动重建的冷却窗：窗内不重复发起重建（PG 不可达时避免每次调用都起一个新 worker）。 */
const REBUILD_COOLDOWN_MS = 2000;

/** 只读幂等重试默认预算：最多 3 次尝试（首试 + 2 次重试），指数退避 + 抖动；上限 5 次防失控。 */
const DEFAULT_READ_RETRY_MAX_ATTEMPTS = 3;
const MAX_READ_RETRY_ATTEMPTS = 5;
const DEFAULT_READ_RETRY_BASE_DELAY_MS = 200;
const DEFAULT_READ_RETRY_MAX_DELAY_MS = 2000;

export type PgRow = Record<string, unknown>;

export interface PgRunResult {
  changes: number;
}

export interface PgStatement {
  run(...params: unknown[]): PgRunResult;
  get(...params: unknown[]): PgRow | undefined;
  all(...params: unknown[]): PgRow[];
}

export interface PgReadRetryOptions {
  /** 含首次尝试的总尝试次数（1–5；默认 3：首试 + 2 次重试）。仅作用于事务外幂等只读查询。 */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

/** 桥调用指标：只含 op、档位、尝试次数、耗时与错误码等元信息，绝不带 SQL 文本、参数、连接串或密钥。 */
export interface PgCallMetric {
  event: 'retry' | 'fail_closed';
  op: string;
  timeoutClass: BridgeTimeoutClass;
  attempt: number;
  maxAttempts: number;
  elapsedMs: number;
  retried: boolean;
  rebuilt: boolean;
  delayMs?: number;
  errorCode?: string;
}

export interface PgConnectionOptions {
  /** 兼容旧口径：提供时统一覆盖三档超时；缺省走分档默认值（connect 15s / oltp 10s / long 60s）。 */
  callTimeoutMs?: number;
  timeouts?: Partial<Record<BridgeTimeoutClass, number>>;
  readRetry?: PgReadRetryOptions;
  /** 断桥重建冷却窗（毫秒，默认 2000）；0 表示不设冷却（仅测试用）。 */
  rebuildCooldownMs?: number;
  createBridge?: () => SyncBridge;
  deploymentOrgId?: string;
  onCallMetric?: (info: PgCallMetric) => void;
}

interface QueryReply {
  rows: PgRow[];
  rowCount: number;
}

interface CallBridgeOptions {
  timeoutClass: BridgeTimeoutClass;
  readOnly?: boolean;
}

const positiveNumber = (name: string, value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
  return value;
};

const nonNegativeNumber = (name: string, value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number`);
  }
  return value;
};

const positiveEnvInt = (name: string): number | undefined => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : undefined;
};

const errorCodeOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
};

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
/** 同步退避：阻塞当前线程但不占 CPU（桥调用本身也是同步阻塞等待）。 */
function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(sleepBuffer, 0, 0, ms);
}

/** 指数退避 + 等量抖动：上限 min(maxDelayMs, baseDelayMs * 2^(attempt-1))，实际取 [上限/2, 上限]。 */
export function backoffWithJitter(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number = Math.random,
): number {
  const ceiling = Math.max(0, Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1)));
  const half = ceiling / 2;
  const sample = Math.min(1, Math.max(0, random()));
  return Math.min(ceiling, Math.floor(half + sample * (ceiling - half)));
}

/** 明确改变数据、锁定行或改变会话的记号：出现即不视为幂等只读（保守误判只损失重试，不影响正确性）。 */
const NON_READ_ONLY_TOKEN = /\b(?:insert|update|delete|merge|truncate|create|drop|alter|grant|revoke|copy|call|do|vacuum|analyze|reindex|cluster|lock|set|set_config|reset|nextval|setval|pg_advisory\w*|pg_notify|pg_terminate_backend|pg_cancel_backend|lo_import|lo_export|lo_create|lo_unlink|into|notify|listen|unlisten|refresh|discard|prepare|execute|deallocate|comment|begin|commit|rollback|savepoint|release)\b/i;
const LOCKING_CLAUSE = /\bfor\s+(?:update|no\s+key\s+update|share|key\s+share)\b/i;

/** 保守的幂等只读判定：单条 SELECT / WITH…SELECT，且不含写动词、锁定子句与已知副作用函数。
 *  误判为“非只读”只会少一次重试（fail-closed），不会把写语句纳入重试。 */
export function isIdempotentReadOnlySql(sql: string): boolean {
  let text = sql.trim();
  for (;;) {
    if (text.startsWith('--')) {
      const newline = text.indexOf('\n');
      if (newline < 0) return false;
      text = text.slice(newline + 1).trim();
      continue;
    }
    if (text.startsWith('/*')) {
      const end = text.indexOf('*/');
      if (end < 0) return false;
      text = text.slice(end + 2).trim();
      continue;
    }
    break;
  }
  if (!/^(?:select|with)\b/i.test(text)) return false;
  const body = text.replace(/;\s*$/, '').trim();
  if (body.includes(';')) return false; // 多语句不重试
  if (LOCKING_CLAUSE.test(body)) return false; // 锁定读不重试
  if (NON_READ_ONLY_TOKEN.test(body)) return false;
  return true;
}

/**
 * 把 SQLite 风格的 `?` 占位符转成 PostgreSQL 的 `$1..$n`。
 * 字符串字面量、双引号标识符、行注释、块注释、美元引用串里的 `?` 不参与替换。
 */
export function toPgPlaceholders(sql: string): string {
  let out = '';
  let parameter = 0;
  let state: 'code' | 'single' | 'double' | 'line-comment' | 'block-comment' | 'dollar' = 'code';
  let dollarTag = '';
  // E''/e'' 与 U&'' 字面量里反斜杠是转义符（C-24）：\' 不结束字符串、\x 一并原样带过，
  // 否则字面量边界错判会让 ?→$n 替换错位。
  let backslashEscape = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (state === 'code') {
      if (ch === "'") {
        const before = sql.slice(Math.max(0, i - 3), i + 1);
        backslashEscape = /(?:^|[^A-Za-z0-9_$])[Ee]'$/.test(before) || /(?:^|[^A-Za-z0-9_$])[Uu]&'$/.test(before);
        state = 'single';
        out += ch;
        continue;
      }
      if (ch === '"') { state = 'double'; out += ch; continue }
      if (ch === '-' && next === '-') { state = 'line-comment'; out += ch; continue }
      if (ch === '/' && next === '*') { state = 'block-comment'; out += ch; continue }
      if (ch === '$') {
        const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
        if (match) { dollarTag = match[0]; state = 'dollar'; out += dollarTag; i += dollarTag.length - 1; continue }
      }
      if (ch === '?') { parameter++; out += `$${parameter}`; continue }
      out += ch;
      continue;
    }
    if (state === 'single') {
      out += ch;
      if (backslashEscape && ch === '\\' && next !== undefined) { out += next; i++; continue }
      if (ch === "'" && next === "'") { out += next; i++; continue }
      if (ch === "'") { state = 'code'; backslashEscape = false; continue }
      continue;
    }
    if (state === 'double') {
      out += ch;
      if (ch === '"' && next === '"') { out += next; i++; continue }
      if (ch === '"') state = 'code';
      continue;
    }
    if (state === 'line-comment') {
      out += ch;
      if (ch === '\n') state = 'code';
      continue;
    }
    if (state === 'block-comment') {
      out += ch;
      if (ch === '*' && next === '/') { out += next; i++; state = 'code'; }
      continue;
    }
    // dollar-quoted
    if (ch === '$' && sql.startsWith(dollarTag, i)) {
      out += dollarTag;
      i += dollarTag.length - 1;
      state = 'code';
      continue;
    }
    out += ch;
  }
  return out;
}

export class PgConnection {
  /** 方言标记：platform-knowledge 判断连接方言用。 */
  readonly dialect = 'pg' as const;
  private bridge: SyncBridge;
  private readonly connectionString: string;
  private readonly deploymentOrgId?: string;
  /** 已经由控制库迁移管理的表，运行期不做 DDL。裸连接仍可用于独立建表的夹具。 */
  get migratedControlSchema(): boolean { return this.deploymentOrgId !== undefined; }
  /** 连接串：仅供同进程只读 worker 自开连接；含口令，严禁写入日志、审计或回报。 */
  get connectionUrl(): string { return this.connectionString; }
  /** 部署机构：生产受限连接才有，缺省 undefined。 */
  get boundDeploymentOrgId(): string | undefined { return this.deploymentOrgId; }
  /** 兼容旧口径的统一超时覆盖；undefined 表示按档位取值。 */
  private readonly timeoutOverride: number | undefined;
  private readonly timeouts: Record<BridgeTimeoutClass, number>;
  private readonly readRetryMaxAttempts: number;
  private readonly readRetryBaseDelayMs: number;
  private readonly readRetryMaxDelayMs: number;
  private readonly rebuildCooldownMs: number;
  private readonly onCallMetric: (info: PgCallMetric) => void;
  private readonly createBridge: () => SyncBridge;
  private transactionDepth = 0;
  /** 在途重建 promise：并发失败共享同一次重建（单飞），重建完成/失败即清空。 */
  private rebuildInFlight: Promise<void> | undefined;
  /** 上次重建发起时刻：rebuildCooldownMs 冷却窗内不重复重建。 */
  private lastRebuildAt = 0;
  /** safeRollback 兜底失败后的待重建标记：连接可疑，下一次非事务调用先按单飞逻辑重建。 */
  private pendingRebuild = false;
  /** 事务内首个真实错误：后续语句被 25P02 拒绝时回抛它，避免顶掉根因。 */
  private firstTransactionError?: Error;
  /** 事务已被首错中止（PG 25P02 状态）：为 true 时后续 25P02 一律回抛首错而不是外抛。 */
  private transactionAborted = false;

  constructor(connectionString: string, options: PgConnectionOptions = {}) {
    this.connectionString = connectionString;
    this.timeoutOverride = options.callTimeoutMs === undefined
      ? undefined
      : positiveNumber('callTimeoutMs', options.callTimeoutMs);
    this.timeouts = {
      connect: positiveNumber('timeouts.connect', options.timeouts?.connect ?? DEFAULT_TIMEOUTS_MS.connect),
      oltp: positiveNumber('timeouts.oltp', options.timeouts?.oltp ?? DEFAULT_TIMEOUTS_MS.oltp),
      long: positiveNumber('timeouts.long', options.timeouts?.long ?? DEFAULT_TIMEOUTS_MS.long),
    };
    const retryAttempts = options.readRetry?.maxAttempts
      ?? positiveEnvInt('PG_BRIDGE_READ_RETRY_ATTEMPTS')
      ?? DEFAULT_READ_RETRY_MAX_ATTEMPTS;
    if (!Number.isInteger(retryAttempts) || retryAttempts < 1 || retryAttempts > MAX_READ_RETRY_ATTEMPTS) {
      throw new RangeError(`readRetry.maxAttempts must be an integer in [1, ${MAX_READ_RETRY_ATTEMPTS}]`);
    }
    this.readRetryMaxAttempts = retryAttempts;
    this.readRetryBaseDelayMs = positiveNumber('readRetry.baseDelayMs',
      options.readRetry?.baseDelayMs ?? DEFAULT_READ_RETRY_BASE_DELAY_MS);
    this.readRetryMaxDelayMs = positiveNumber('readRetry.maxDelayMs',
      options.readRetry?.maxDelayMs ?? Math.max(this.readRetryBaseDelayMs, DEFAULT_READ_RETRY_MAX_DELAY_MS));
    this.rebuildCooldownMs = nonNegativeNumber('rebuildCooldownMs',
      options.rebuildCooldownMs ?? REBUILD_COOLDOWN_MS);
    this.onCallMetric = options.onCallMetric ?? ((info) => {
      const { event, ...fields } = info;
      logger.warn(`pg.bridge.${event}`, fields);
    });
    this.createBridge = options.createBridge ?? (() => new SyncBridge(WORKER_URL, { execArgv: [] }));
    // W2 直跑围栏：构造即连库，测试进程用真实 bridge 时必须先校验连接目标确为本轮隔离实例；
    // 自定义 mock bridge（options.createBridge）与非测试进程（生产）行为不变。
    if (!options.createBridge) assertIsolatedTestTarget(connectionString);
    this.deploymentOrgId = options.deploymentOrgId;
    this.bridge = this.openBridge();
  }

  /** 分档超时：callTimeoutMs 提供时统一覆盖三档（兼容旧调用），否则按档位取值。 */
  private timeoutFor(timeoutClass: BridgeTimeoutClass): number {
    return this.timeoutOverride ?? this.timeouts[timeoutClass];
  }

  /** 完成会话核验才暴露新桥。失败即关闭，断连恢复不可能留下已连接但未绑定的 Client。 */
  private openBridge(): SyncBridge {
    const bridge = this.createBridge();
    try {
      const connectTimeoutMs = this.timeoutFor('connect');
      bridge.call('connect', { connectionString: this.connectionString }, connectTimeoutMs, { timeoutClass: 'connect' });
      if (this.deploymentOrgId !== undefined) {
        // 会话核验（角色/RLS/机构绑定）与 connect 同档超时；不重试，失败即关闭新桥并抛错（fail-closed）。
        bindControlSession((sql, ...params) =>
          (bridge.call('query', { sql, params }, connectTimeoutMs, { timeoutClass: 'connect' }) as QueryReply).rows[0],
        this.deploymentOrgId);
      }
      return bridge;
    } catch (error) {
      bridge.close();
      throw error;
    }
  }

  /**
   * worker 崩溃 / 超时（call 抛 PG_BRIDGE_DEAD 或 PG_BRIDGE_TIMEOUT）后重建桥：
   * 丢弃旧 worker，起一个新的并重新连库。旧连接上的未提交事务已由 PostgreSQL 回滚。
   * fail-closed：活动事务（transactionDepth>0；transaction() 与手动 BEGIN 同账）里的显式
   * reconnect 直接拒绝——重连会丢弃服务端事务并把深度清零，调用方误以为仍在事务里，
   * 后续写入将事务外裸提交；事务中的断桥由 callBridge 显式报 PG_TXN_LOST_AFTER_DISCONNECT。
   */
  reconnect(): void {
    if (this.transactionDepth > 0) {
      throw new PlatformError('PG_RECONNECT_IN_TRANSACTION',
        `reconnect() refused inside an active transaction (depth ${this.transactionDepth}): `
        + 'rebuilding the bridge would abandon the server-side transaction and reset the depth; '
        + 'reconnect only outside a transaction.');
    }
    this.bridge.close();
    this.transactionDepth = 0;
    this.resetTransactionFailure();
    this.bridge = this.openBridge();
  }

  /** 桥级断连：worker 已死（PG_BRIDGE_DEAD）或调用超时已终止 worker（PG_BRIDGE_TIMEOUT）。 */
  private static isBridgeDisconnected(error: unknown): boolean {
    const code = (error as { code?: string }).code;
    return code === 'PG_BRIDGE_DEAD' || code === 'PG_BRIDGE_TIMEOUT';
  }

  /**
   * 统一的桥调用入口：把桥级断连（PG_BRIDGE_DEAD / PG_BRIDGE_TIMEOUT）从普通 SQL 错误里分出来分级。
   * 事务中的断连显式报事务丢失，禁止重放。
   * 事务外的幂等只读查询（SQL 白名单判定只读）允许有限次指数退避+抖动重试；写操作、事务内语句
   * 与无法确认只读的语句一律 fail-closed 不重试：首次断连仅按单飞逻辑重建并原样抛错（注明已重建）。
   */
  private callBridge(op: string, payload: unknown, options: CallBridgeOptions): unknown {
    if (this.pendingRebuild && this.transactionDepth === 0) {
      this.pendingRebuild = false;
      try {
        this.rebuildOnce();
      } catch {
        // 重建失败由本次调用的真实错误路径统一分类抛出，不在前置重建处掩盖。
      }
    }
    const timeoutMs = this.timeoutFor(options.timeoutClass);
    const retryableRead = options.readOnly === true && this.transactionDepth === 0;
    const maxAttempts = retryableRead ? this.readRetryMaxAttempts : 1;
    const startedAt = Date.now();
    let rebuilt = false;
    for (let attempt = 1; ; attempt++) {
      try {
        return this.invokeBridge(op, payload, timeoutMs, options.timeoutClass, {
          attempt,
          retried: attempt > 1,
          rebuilt,
        });
      } catch (caught) {
        if (!PgConnection.isBridgeDisconnected(caught)) {
          // query 失败交给首错分类抛出（事务内 25P02 回抛首个真错误），其余 op 原样抛；SQL 错误不重试。
          if (op === 'query') this.noteQueryFailure(caught);
          throw caught;
        }
        const elapsedMs = Date.now() - startedAt;
        if (this.transactionDepth > 0) {
          // 事务已随连接断开在服务端回滚，无从恢复，显式报丢失而不是重建后盲重放。
          const reason = caught instanceof Error ? caught.message : String(caught);
          this.emitMetric({ event: 'fail_closed', op, timeoutClass: options.timeoutClass, attempt, maxAttempts,
            elapsedMs, retried: attempt > 1, rebuilt, errorCode: 'PG_TXN_LOST_AFTER_DISCONNECT' });
          throw new PlatformError('PG_TXN_LOST_AFTER_DISCONNECT',
            `transaction lost after bridge disconnect on op ${op}: ${reason}. `
            + 'The transaction was rolled back server-side; retry the whole transaction.');
        }
        const retryBudgetLeft = retryableRead && attempt < maxAttempts;
        // 写/非重试调用断桥后总是单飞重建以复活连接；读重试只在仍有预算时重建，预算耗尽即 fail-closed。
        let rebuiltNow = false;
        if (!retryableRead || retryBudgetLeft) {
          try {
            rebuiltNow = this.rebuildOnce();
          } catch (rebuildError) {
            this.emitMetric({ event: 'fail_closed', op, timeoutClass: options.timeoutClass, attempt, maxAttempts,
              elapsedMs, retried: attempt > 1, rebuilt, errorCode: errorCodeOf(rebuildError) });
            throw rebuildError;
          }
          if (rebuiltNow) rebuilt = true;
        }
        if (retryBudgetLeft && rebuiltNow) {
          const delayMs = backoffWithJitter(attempt, this.readRetryBaseDelayMs, this.readRetryMaxDelayMs);
          this.emitMetric({ event: 'retry', op, timeoutClass: options.timeoutClass, attempt, maxAttempts, delayMs,
            elapsedMs, retried: true, rebuilt, errorCode: errorCodeOf(caught) });
          sleepSync(delayMs);
          continue;
        }
        if (rebuilt) {
          // 原错误仍抛给当次调用者，但注明连接已复活（写操作/重试耗尽后由调用方自行决定是否重试）。
          const note = maxAttempts > 1
            ? ` (pg connection rebuilt; read retries exhausted after ${attempt} attempt(s))`
            : ' (pg connection rebuilt; retry the idempotent operation)';
          (caught as Error).message = `${(caught as Error).message}${note}`;
        }
        this.emitMetric({ event: 'fail_closed', op, timeoutClass: options.timeoutClass, attempt, maxAttempts,
          elapsedMs, retried: attempt > 1, rebuilt, errorCode: errorCodeOf(caught) });
        throw caught;
      }
    }
  }

  /** 单次桥调用（含 app.org_id 会话核验）；重试由 callBridge 的循环驱动，每次尝试都重新核验机构。 */
  private invokeBridge(
    op: string,
    payload: unknown,
    timeoutMs: number,
    timeoutClass: BridgeTimeoutClass,
    meta: BridgeCallMeta,
  ): unknown {
    // 业务读写前确认独占连接未漂移。发现冲突只拒绝，不用部署值覆盖异机构上下文。
    if (op === 'query' && this.deploymentOrgId !== undefined) {
      const state = this.bridge.call('query', {
        sql: "SELECT pg_catalog.current_setting('app.org_id',true) AS org_id",
      }, timeoutMs, { ...meta, timeoutClass }) as QueryReply;
      if (state.rows[0]?.org_id !== this.deploymentOrgId) throw new PlatformError('CONTROL_STORE_ORG_MISMATCH');
    }
    const result = this.bridge.call(op, payload, timeoutMs, { ...meta, timeoutClass });
    // 新事务（begin）与保存点回滚成功后事务恢复健康：清空首错记账，避免残留到下一段事务。
    if (op === 'begin' || op === 'rollbackToSavepoint') this.resetTransactionFailure();
    return result;
  }

  private emitMetric(info: PgCallMetric): void {
    try {
      this.onCallMetric(info);
    } catch {
      // 可观测性失败不得覆盖业务调用结果。
    }
  }

  /**
   * 单飞重建：并发/连续失败共享同一次重建（rebuildInFlight 在途即不重复发起），
   * 冷却窗内不重试。重建本体是同步的（SyncBridge 无异步 API），promise 仅作在途标记：
   * 重建期间重入的失败调用看到在途标记直接放弃，不会并发起第二个 worker；落定后立即清除，
   * 后续重建频率由冷却窗限速。返回是否真正执行了一次重建。
   */
  private rebuildOnce(): boolean {
    if (this.rebuildInFlight) return false;
    if (Date.now() - this.lastRebuildAt < this.rebuildCooldownMs) return false;
    this.lastRebuildAt = Date.now();
    let release!: () => void;
    this.rebuildInFlight = new Promise<void>((resolve) => { release = resolve });
    try {
      this.reconnect();
    } catch (rebuildError) {
      release();
      this.rebuildInFlight = undefined;
      throw rebuildError;
    }
    release();
    this.rebuildInFlight = undefined;
    return true;
  }

  /**
   * 事务内首错优先：query 失败的统一分类抛出点。
   * PG 事务里任一语句失败后整个事务进入 aborted 状态，后续语句只会报 25P02 而顶掉首个真错误；
   * 因此事务内首个非 25P02 错误在此记账，后续 25P02 一律回抛记账的首错（带一次说明），其余原样抛。
   */
  private noteQueryFailure(caught: unknown): never {
    if (this.transactionDepth === 0) throw caught;
    const code = (caught as { code?: string }).code;
    if (code === '25P02') {
      if (this.transactionAborted && this.firstTransactionError) {
        const first = this.firstTransactionError as Error & { firstErrorNoteAppended?: boolean };
        if (!first.firstErrorNoteAppended) {
          first.firstErrorNoteAppended = true;
          first.message += ' [后续语句在已中止的 PG 事务中被 25P02 拒绝；此处回抛事务内首个错误]';
        }
        throw first;
      }
      throw caught;
    }
    // 事务内的首个真错误：记账后原样抛出，调用方仍看到真实 SQLSTATE。
    this.firstTransactionError = caught instanceof Error ? caught : new Error(String(caught));
    this.transactionAborted = true;
    throw caught;
  }

  /** 事务恢复健康（新 begin / 回滚到保存点成功）时清空首错记账。 */
  private resetTransactionFailure(): void {
    this.firstTransactionError = undefined;
    this.transactionAborted = false;
  }

  /**
   * 顶层 COMMIT：失败/超时时提交结果未知 —— 事务可能已提交也可能未提交，显式报
   * PG_COMMIT_OUTCOME_UNKNOWN，调用方必须以业务幂等键核实结果，不得盲目重试。
   * 连接状态同样未知，终止 worker 断开（未提交则由 PostgreSQL 回滚），由后续调用按单飞逻辑复活。
   */
  private commitOrFail(): void {
    try {
      this.bridge.call('commit', {}, this.timeoutFor('oltp'), { timeoutClass: 'oltp' });
    } catch (caught) {
      this.bridge.terminate();
      const reason = caught instanceof Error ? caught.message : String(caught);
      throw new PlatformError('PG_COMMIT_OUTCOME_UNKNOWN',
        `commit outcome unknown: the transaction may or may not have committed `
        + `(verify via the business idempotency key instead of blind retry): ${reason}`);
    }
  }

  /** 诊断与测试用：暴露底层同步桥（可在测试里真杀 worker）。 */
  get syncBridge(): SyncBridge {
    return this.bridge;
  }

  /** 对齐 SQLite 版 isTransaction 语义：事务控制语句与 `transaction()` 共用 transactionDepth。 */
  get isTransaction(): boolean {
    return this.transactionDepth > 0;
  }

  /**
   * 识别 SQLite 风格的事务控制语句并维护 transactionDepth。
   * 保存点命名与 `transaction()` 一致（`sp_<进入嵌套时的 depth>`），否则外层事务边界会错乱。
   * 返回 false 表示不是（或不是完整合法的）事务控制语句，由调用方原样直发。
   */
  private execTransactionControl(sql: string): boolean {
    const text = sql.trim().replace(/;+\s*$/, '').trim();
    if (/^begin(\s+(?:immediate|deferred|exclusive))?(\s+transaction)?$/i.test(text)) {
      // PostgreSQL 的 BEGIN 不接受 SQLite 的 IMMEDIATE/DEFERRED/EXCLUSIVE 模式，这里只取事务语义。
      if (this.transactionDepth === 0) this.callBridge('begin', {}, { timeoutClass: 'oltp' });
      else this.callBridge('savepoint', { name: `sp_${this.transactionDepth}` }, { timeoutClass: 'oltp' });
      this.transactionDepth++;
      return true;
    }
    if (/^commit(\s+transaction)?(\s+and\s+(?:no\s+)?chain)?$/i.test(text)) {
      if (this.transactionDepth > 1) {
        this.callBridge('releaseSavepoint', { name: `sp_${this.transactionDepth - 1}` }, { timeoutClass: 'oltp' });
        this.transactionDepth--;
        return true;
      }
      if (this.transactionDepth === 1) {
        try {
          this.commitOrFail();
        } finally {
          this.transactionDepth = 0;
        }
        return true;
      }
      return false; // 不在事务里：保持原样直发，让 PG 自己报。
    }
    const rollbackTo = /^rollback(\s+transaction)?\s+to(?:\s+savepoint)?\s+(\S+)$/i.exec(text);
    if (rollbackTo) {
      const name = rollbackTo[2].replace(/^"|"$/g, '');
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) return false;
      this.callBridge('rollbackToSavepoint', { name }, { timeoutClass: 'oltp' });
      return true; // 只回滚到保存点，depth 不变（与 transaction() 的 catch 分支一致）。
    }
    if (/^rollback(\s+transaction)?(\s+and\s+(?:no\s+)?chain)?$/i.test(text)) {
      if (this.transactionDepth === 0) return false;
      if (this.transactionDepth > 1) {
        // 与 transaction() 的嵌套语义一致：内层失败只回滚到自己的保存点，外层继续。
        const name = `sp_${this.transactionDepth - 1}`;
        this.callBridge('rollbackToSavepoint', { name }, { timeoutClass: 'oltp' });
        this.callBridge('releaseSavepoint', { name }, { timeoutClass: 'oltp' });
        this.transactionDepth--;
        return true;
      }
      this.callBridge('rollback', {}, { timeoutClass: 'oltp' });
      this.transactionDepth = 0;
      return true;
    }
    const savepoint = /^savepoint\s+(\S+)$/i.exec(text);
    if (savepoint) {
      const name = savepoint[1].replace(/^"|"$/g, '');
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) return false;
      this.callBridge('savepoint', { name }, { timeoutClass: 'oltp' });
      return true;
    }
    const release = /^release(?:\s+savepoint)?\s+(\S+)$/i.exec(text);
    if (release) {
      const name = release[1].replace(/^"|"$/g, '');
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) return false;
      this.callBridge('releaseSavepoint', { name }, { timeoutClass: 'oltp' });
      return true;
    }
    return false;
  }

  exec(sql: string, options: { timeoutClass?: BridgeTimeoutClass } = {}): void {
    if (this.execTransactionControl(sql)) return;
    // exec 承载 DDL/迁移/建库等长操作，缺省走 long 档；多语句与未知语句不重试（fail-closed）。
    this.callBridge('query', { sql, params: [] }, { timeoutClass: options.timeoutClass ?? 'long' });
  }

  prepare(sql: string): PgStatement {
    const converted = toPgPlaceholders(sql);
    // 只有事务外的幂等只读 SQL 才允许有限重试；run（写）与无法确认只读的语句一律 fail-closed。
    const readOnly = isIdempotentReadOnlySql(converted);
    return {
      run: (...params: unknown[]): PgRunResult => {
        const result = this.callBridge('query', { sql: converted, params },
          { timeoutClass: 'oltp', readOnly: false }) as QueryReply;
        return { changes: result.rowCount };
      },
      get: (...params: unknown[]): PgRow | undefined => {
        const result = this.callBridge('query', { sql: converted, params },
          { timeoutClass: 'oltp', readOnly }) as QueryReply;
        return result.rows[0];
      },
      all: (...params: unknown[]): PgRow[] => {
        const result = this.callBridge('query', { sql: converted, params },
          { timeoutClass: 'oltp', readOnly }) as QueryReply;
        return result.rows;
      },
    };
  }

  /**
   * 回滚兜底：正常发 ROLLBACK；失败时不再永久 terminate —— 标记待重建，
   * 之后的非事务调用会先按单飞逻辑重建再执行。未提交事务已由 PostgreSQL 随连接断开回滚。
   * 原始错误始终向外抛。
   */
  private safeRollback(): void {
    try {
      this.bridge.call('rollback', {}, 5000, { timeoutClass: 'oltp' });
    } catch {
      this.pendingRebuild = true;
    }
  }

  transaction<T>(action: () => T): T {
    // 与 SQLite store 一致：内层用 SAVEPOINT，失败只回滚内层；顶层 BEGIN/COMMIT/ROLLBACK。
    if (this.transactionDepth > 0) {
      const savepoint = `sp_${this.transactionDepth}`;
      // 进入嵌套前记下外层的首错记账：内层失败回滚到保存点后事务恢复到外层状态，记账也一并还原。
      const outerAborted = this.transactionAborted;
      const outerFirstError = this.firstTransactionError;
      this.callBridge('savepoint', { name: savepoint }, { timeoutClass: 'oltp' });
      this.transactionDepth++;
      try {
        const result = action();
        this.callBridge('releaseSavepoint', { name: savepoint }, { timeoutClass: 'oltp' });
        return result;
      } catch (error) {
        try {
          this.bridge.call('rollbackToSavepoint', { name: savepoint }, 5000, { timeoutClass: 'oltp' });
          this.bridge.call('releaseSavepoint', { name: savepoint }, 5000, { timeoutClass: 'oltp' });
          this.transactionAborted = outerAborted;
          this.firstTransactionError = outerFirstError;
        } catch {
          this.bridge.terminate();
        }
        throw error;
      } finally {
        this.transactionDepth--;
      }
    }
    this.callBridge('begin', {}, { timeoutClass: 'oltp' });
    this.transactionDepth = 1;
    try {
      const result = action();
      this.commitOrFail();
      return result;
    } catch (error) {
      this.safeRollback();
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }

  /**
   * 强制终止底层 worker（放弃连接）。之后所有调用立即抛 PG_BRIDGE_DEAD，
   * 调用方应再 `reconnect()` 重建。未提交事务由 PostgreSQL 在连接断开后回滚。
   */
  terminate(): void {
    this.bridge.terminate();
    this.transactionDepth = 0;
    this.resetTransactionFailure();
  }

  close(): void {
    if (this.transactionDepth === 0) {
      try { this.bridge.call('close', {}, 5000, { timeoutClass: 'oltp' }) } catch { /* 关闭失败不阻塞释放 */ }
    }
    this.bridge.close();
  }
}
