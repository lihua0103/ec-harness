/** 对齐 SQLite store 同步用法（exec/prepare/transaction/close）的 PostgreSQL 连接层。 */
import { DEFAULT_CALL_TIMEOUT_MS, SyncBridge } from './pg-sync-bridge.js';

const WORKER_URL = new URL('./pg-connection-worker.mjs', import.meta.url);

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
  private bridge: SyncBridge;
  private readonly connectionString: string;
  private readonly callTimeoutMs: number;
  private transactionDepth = 0;

  constructor(connectionString: string, options: { callTimeoutMs?: number } = {}) {
    this.connectionString = connectionString;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.bridge = new SyncBridge(WORKER_URL);
    this.bridge.call('connect', { connectionString }, this.callTimeoutMs);
  }

  /**
   * worker 崩溃 / 超时（call 抛 PG_BRIDGE_DEAD 或 PG_BRIDGE_TIMEOUT）后重建桥：
   * 丢弃旧 worker，起一个新的并重新连库。旧连接上的未提交事务已由 PostgreSQL 回滚。
   */
  reconnect(): void {
    this.bridge.close();
    this.transactionDepth = 0;
    this.bridge = new SyncBridge(WORKER_URL);
    this.bridge.call('connect', { connectionString: this.connectionString }, this.callTimeoutMs);
  }

  /** 诊断与测试用：暴露底层同步桥（可在测试里真杀 worker）。 */
  get syncBridge(): SyncBridge {
    return this.bridge;
  }

  /** 对齐 DatabaseSync.isTransaction：事务控制语句与 `transaction()` 共用 transactionDepth。 */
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
      if (this.transactionDepth === 0) this.bridge.call('begin', {}, this.callTimeoutMs);
      else this.bridge.call('savepoint', { name: `sp_${this.transactionDepth}` }, this.callTimeoutMs);
      this.transactionDepth++;
      return true;
    }
    if (/^commit(\s+transaction)?(\s+and\s+(?:no\s+)?chain)?$/i.test(text)) {
      if (this.transactionDepth > 1) {
        this.bridge.call('releaseSavepoint', { name: `sp_${this.transactionDepth - 1}` }, this.callTimeoutMs);
        this.transactionDepth--;
        return true;
      }
      if (this.transactionDepth === 1) {
        this.bridge.call('commit', {}, this.callTimeoutMs);
        this.transactionDepth = 0;
        return true;
      }
      return false; // 不在事务里：保持原样直发，让 PG 自己报。
    }
    const rollbackTo = /^rollback(\s+transaction)?\s+to(?:\s+savepoint)?\s+(\S+)$/i.exec(text);
    if (rollbackTo) {
      const name = rollbackTo[2].replace(/^"|"$/g, '');
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) return false;
      this.bridge.call('rollbackToSavepoint', { name }, this.callTimeoutMs);
      return true; // 只回滚到保存点，depth 不变（与 transaction() 的 catch 分支一致）。
    }
    if (/^rollback(\s+transaction)?(\s+and\s+(?:no\s+)?chain)?$/i.test(text)) {
      if (this.transactionDepth === 0) return false;
      if (this.transactionDepth > 1) {
        // 与 transaction() 的嵌套语义一致：内层失败只回滚到自己的保存点，外层继续。
        const name = `sp_${this.transactionDepth - 1}`;
        this.bridge.call('rollbackToSavepoint', { name }, this.callTimeoutMs);
        this.bridge.call('releaseSavepoint', { name }, this.callTimeoutMs);
        this.transactionDepth--;
        return true;
      }
      this.bridge.call('rollback', {}, this.callTimeoutMs);
      this.transactionDepth = 0;
      return true;
    }
    const savepoint = /^savepoint\s+(\S+)$/i.exec(text);
    if (savepoint) {
      const name = savepoint[1].replace(/^"|"$/g, '');
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) return false;
      this.bridge.call('savepoint', { name }, this.callTimeoutMs);
      return true;
    }
    const release = /^release(?:\s+savepoint)?\s+(\S+)$/i.exec(text);
    if (release) {
      const name = release[1].replace(/^"|"$/g, '');
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) return false;
      this.bridge.call('releaseSavepoint', { name }, this.callTimeoutMs);
      return true;
    }
    return false;
  }

  exec(sql: string): void {
    if (this.execTransactionControl(sql)) return;
    this.bridge.call('query', { sql, params: [] }, this.callTimeoutMs);
  }

  prepare(sql: string): PgStatement {
    const converted = toPgPlaceholders(sql);
    return {
      run: (...params: unknown[]): PgRunResult => {
        const result = this.bridge.call('query', { sql: converted, params }, this.callTimeoutMs) as QueryReply;
        return { changes: result.rowCount };
      },
      get: (...params: unknown[]): PgRow | undefined => {
        const result = this.bridge.call('query', { sql: converted, params }, this.callTimeoutMs) as QueryReply;
        return result.rows[0];
      },
      all: (...params: unknown[]): PgRow[] => {
        const result = this.bridge.call('query', { sql: converted, params }, this.callTimeoutMs) as QueryReply;
        return result.rows;
      },
    };
  }

  /**
   * 回滚兜底：正常发 ROLLBACK；若桥本身已坏（超时/worker 死），终止 worker 让连接断开，
   * PostgreSQL 会回滚该连接上未提交的事务，避免事务泄漏。原始错误始终向外抛。
   */
  private safeRollback(): void {
    try {
      this.bridge.call('rollback', {}, 5000);
    } catch {
      this.bridge.terminate();
    }
  }

  transaction<T>(action: () => T): T {
    // 与 SQLite store 一致：内层用 SAVEPOINT，失败只回滚内层；顶层 BEGIN/COMMIT/ROLLBACK。
    if (this.transactionDepth > 0) {
      const savepoint = `sp_${this.transactionDepth}`;
      this.bridge.call('savepoint', { name: savepoint }, this.callTimeoutMs);
      this.transactionDepth++;
      try {
        const result = action();
        this.bridge.call('releaseSavepoint', { name: savepoint }, this.callTimeoutMs);
        return result;
      } catch (error) {
        try {
          this.bridge.call('rollbackToSavepoint', { name: savepoint }, 5000);
          this.bridge.call('releaseSavepoint', { name: savepoint }, 5000);
        } catch {
          this.bridge.terminate();
        }
        throw error;
      } finally {
        this.transactionDepth--;
      }
    }
    this.bridge.call('begin', {}, this.callTimeoutMs);
    this.transactionDepth = 1;
    try {
      const result = action();
      try {
        this.bridge.call('commit', {}, this.callTimeoutMs);
      } catch (error) {
        // COMMIT 失败时连接状态未知，断开连接由数据库回滚。
        this.bridge.terminate();
        throw error;
      }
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
  }

  close(): void {
    if (this.transactionDepth === 0) {
      try { this.bridge.call('close', {}, 5000) } catch { /* 关闭失败不阻塞释放 */ }
    }
    this.bridge.close();
  }
}
