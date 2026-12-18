/** 对齐 SQLite store 同步用法（exec/prepare/transaction/close）的 PostgreSQL 连接层。 */
import { PlatformError } from '../registry.js';
import { bindControlSession } from './control-session.js';
import { assertIsolatedTestTarget } from './isolated-test-target.js';
import { DEFAULT_CALL_TIMEOUT_MS, SyncBridge } from './pg-sync-bridge.js';

const WORKER_URL = new URL('./pg-connection-worker.mjs', import.meta.url);

/** 桥断连自动重建的冷却窗：窗内不重复发起重建（PG 不可达时避免每次调用都起一个新 worker）。 */
const REBUILD_COOLDOWN_MS = 2000;

export type PgRow = Record<string, unknown>;

export interface PgRunResult {
  changes: number;
}

export interface PgStatement {
  run(...params: unknown[]): PgRunResult;
  get(...params: unknown[]): PgRow | undefined;
  all(...params: unknown[]): PgRow[];
}

interface QueryReply {
  rows: PgRow[];
  rowCount: number;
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
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (state === 'code') {
      if (ch === "'") { state = 'single'; out += ch; continue }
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
      if (ch === "'" && next === "'") { out += next; i++; continue }
      if (ch === "'") state = 'code';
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
  private readonly callTimeoutMs: number;
  private readonly createBridge: () => SyncBridge;
  private transactionDepth = 0;
  /** 在途重建 promise：并发失败共享同一次重建（单飞），落定后清空。 */
  private rebuildInFlight: Promise<void> | undefined;
  /** 上次重建发起时刻：REBUILD_COOLDOWN_MS 冷却窗内不重复重建。 */
  private lastRebuildAt = 0;
  /** safeRollback 兜底失败后的待重建标记：连接可疑，下一次非事务调用先按单飞逻辑重建。 */
  private pendingRebuild = false;
  /** 事务内首个真实错误：后续语句被 25P02 拒绝时回抛它，避免顶掉根因。 */
  private firstTransactionError?: Error;
  /** 事务已被首错中止（PG 25P02 状态）：为 true 时后续 25P02 一律回抛首错而不是外抛。 */
  private transactionAborted = false;

  constructor(
    connectionString: string,
    options: { callTimeoutMs?: number; createBridge?: () => SyncBridge; deploymentOrgId?: string } = {},
  ) {
    this.connectionString = connectionString;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.createBridge = options.createBridge ?? (() => new SyncBridge(WORKER_URL));
    // W2 直跑围栏：构造即连库，测试进程用真实 bridge 时必须先校验连接目标确为本轮隔离实例；
    // 自定义 mock bridge（options.createBridge）与非测试进程（生产）行为不变。
    if (!options.createBridge) assertIsolatedTestTarget(connectionString);
    this.deploymentOrgId = options.deploymentOrgId;
    this.bridge = this.openBridge();
  }

  /** 完成会话核验才暴露新桥。失败即关闭，断连恢复不可能留下已连接但未绑定的 Client。 */
  private openBridge(): SyncBridge {
    const bridge = this.createBridge();
    try {
      bridge.call('connect', { connectionString: this.connectionString }, this.callTimeoutMs);
      if (this.deploymentOrgId !== undefined) {
        bindControlSession((sql, ...params) =>
          (bridge.call('query', { sql, params }, this.callTimeoutMs) as QueryReply).rows[0], this.deploymentOrgId);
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
   * 非事务断连可重建并重新核验部署会话。事务中的断连显式报事务丢失，禁止盲重放。
   */
  private callBridge(op: string, payload: unknown, timeoutMs: number): unknown {
    if (this.pendingRebuild && this.transactionDepth === 0) {
      this.pendingRebuild = false;
      try {
        this.rebuildOnce();
      } catch {
        // 重建失败由本次调用的真实错误路径统一分类抛出，不在前置重建处掩盖。
      }
    }
    try {
      // 业务读写前确认独占连接未漂移。发现冲突只拒绝，不用部署值覆盖异机构上下文。
      if (op === 'query' && this.deploymentOrgId !== undefined) {
        const state = this.bridge.call('query', {
          sql: "SELECT pg_catalog.current_setting('app.org_id',true) AS org_id",
        }, timeoutMs) as QueryReply;
        if (state.rows[0]?.org_id !== this.deploymentOrgId) throw new PlatformError('CONTROL_STORE_ORG_MISMATCH');
      }
      const result = this.bridge.call(op, payload, timeoutMs);
      // 新事务（begin）与保存点回滚成功后事务恢复健康：清空首错记账，避免残留到下一段事务。
      if (op === 'begin' || op === 'rollbackToSavepoint') this.resetTransactionFailure();
      return result;
    } catch (caught) {
      if (!PgConnection.isBridgeDisconnected(caught)) {
        // query 失败交给首错分类抛出（事务内 25P02 回抛首个真错误），其余 op 原样抛。
        if (op === 'query') this.noteQueryFailure(caught);
        throw caught;
      }
      if (this.transactionDepth > 0) {
        // 事务已随连接断开在服务端回滚，无从恢复，显式报丢失而不是重建后盲重放。
        const reason = caught instanceof Error ? caught.message : String(caught);
        throw new PlatformError('PG_TXN_LOST_AFTER_DISCONNECT',
          `transaction lost after bridge disconnect on op ${op}: ${reason}. `
          + 'The transaction was rolled back server-side; retry the whole transaction.');
      }
      if (this.rebuildOnce()) {
        // 单飞重建已完成：原错误仍抛给当次调用者，但注明连接已复活，幂等操作可直接重试。
        (caught as Error).message = `${(caught as Error).message} (pg connection rebuilt; retry the idempotent operation)`;
      }
      throw caught;
    }
  }

  /**
   * 单飞重建：并发/连续失败共享同一次重建（rebuildInFlight 在途即不重复发起），
   * REBUILD_COOLDOWN_MS 冷却窗内不重试。重建本体是同步的（SyncBridge 无异步 API），
   * promise 仅作单飞记账与测试观察。返回是否真正执行了一次重建。
   */
  private rebuildOnce(): boolean {
    if (this.rebuildInFlight) return false;
    if (Date.now() - this.lastRebuildAt < REBUILD_COOLDOWN_MS) return false;
    this.lastRebuildAt = Date.now();
    try {
      this.reconnect();
    } catch (rebuildError) {
      const failed = Promise.reject(rebuildError);
      this.rebuildInFlight = failed;
      void failed.catch(() => { if (this.rebuildInFlight === failed) this.rebuildInFlight = undefined });
      throw rebuildError;
    }
    const settled = Promise.resolve();
    this.rebuildInFlight = settled;
    void settled.then(() => { if (this.rebuildInFlight === settled) this.rebuildInFlight = undefined });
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
      this.bridge.call('commit', {}, this.callTimeoutMs);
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
      if (this.transactionDepth === 0) this.callBridge('begin', {}, this.callTimeoutMs);
      else this.callBridge('savepoint', { name: `sp_${this.transactionDepth}` }, this.callTimeoutMs);
      this.transactionDepth++;
      return true;
    }
    if (/^commit(\s+transaction)?(\s+and\s+(?:no\s+)?chain)?$/i.test(text)) {
      if (this.transactionDepth > 1) {
        this.callBridge('releaseSavepoint', { name: `sp_${this.transactionDepth - 1}` }, this.callTimeoutMs);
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
      this.callBridge('rollbackToSavepoint', { name }, this.callTimeoutMs);
      return true; // 只回滚到保存点，depth 不变（与 transaction() 的 catch 分支一致）。
    }
    if (/^rollback(\s+transaction)?(\s+and\s+(?:no\s+)?chain)?$/i.test(text)) {
      if (this.transactionDepth === 0) return false;
      if (this.transactionDepth > 1) {
        // 与 transaction() 的嵌套语义一致：内层失败只回滚到自己的保存点，外层继续。
        const name = `sp_${this.transactionDepth - 1}`;
        this.callBridge('rollbackToSavepoint', { name }, this.callTimeoutMs);
        this.callBridge('releaseSavepoint', { name }, this.callTimeoutMs);
        this.transactionDepth--;
        return true;
      }
      this.callBridge('rollback', {}, this.callTimeoutMs);
      this.transactionDepth = 0;
      return true;
    }
    const savepoint = /^savepoint\s+(\S+)$/i.exec(text);
    if (savepoint) {
      const name = savepoint[1].replace(/^"|"$/g, '');
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) return false;
      this.callBridge('savepoint', { name }, this.callTimeoutMs);
      return true;
    }
    const release = /^release(?:\s+savepoint)?\s+(\S+)$/i.exec(text);
    if (release) {
      const name = release[1].replace(/^"|"$/g, '');
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) return false;
      this.callBridge('releaseSavepoint', { name }, this.callTimeoutMs);
      return true;
    }
    return false;
  }

  exec(sql: string): void {
    if (this.execTransactionControl(sql)) return;
    this.callBridge('query', { sql, params: [] }, this.callTimeoutMs);
  }

  prepare(sql: string): PgStatement {
    const converted = toPgPlaceholders(sql);
    return {
      run: (...params: unknown[]): PgRunResult => {
        const result = this.callBridge('query', { sql: converted, params }, this.callTimeoutMs) as QueryReply;
        return { changes: result.rowCount };
      },
      get: (...params: unknown[]): PgRow | undefined => {
        const result = this.callBridge('query', { sql: converted, params }, this.callTimeoutMs) as QueryReply;
        return result.rows[0];
      },
      all: (...params: unknown[]): PgRow[] => {
        const result = this.callBridge('query', { sql: converted, params }, this.callTimeoutMs) as QueryReply;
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
      this.bridge.call('rollback', {}, 5000);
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
      this.callBridge('savepoint', { name: savepoint }, this.callTimeoutMs);
      this.transactionDepth++;
      try {
        const result = action();
        this.callBridge('releaseSavepoint', { name: savepoint }, this.callTimeoutMs);
        return result;
      } catch (error) {
        try {
          this.bridge.call('rollbackToSavepoint', { name: savepoint }, 5000);
          this.bridge.call('releaseSavepoint', { name: savepoint }, 5000);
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
    this.callBridge('begin', {}, this.callTimeoutMs);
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
      try { this.bridge.call('close', {}, 5000) } catch { /* 关闭失败不阻塞释放 */ }
    }
    this.bridge.close();
  }
}
