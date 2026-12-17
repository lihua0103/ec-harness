/** Owner-scoped synthetic task state with optimistic transactions. Not a data sandbox.
 *  ADR-0007 D2 / STG-09：权威状态是 outbox 工件 task-outbox.jsonl，PostgreSQL 命名空间库只是可重建缓存。
 *  SQLite 全面退役：构造入参 path 不再对应磁盘文件，降级为 PG 命名空间种子（见 deriveStoreDatabase）。 */
import { createHash } from 'node:crypto';
import { mkdirSync, lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { ListingError } from './workbook.js';
import { TaskStateOutbox, TASK_STATE_KIND, type TaskStateCacheConnection } from './task-outbox.js';
import { PgWorkerBridge, resolvePgModulePath } from '@ec-clinical/platform-knowledge/pg';

export interface Snapshot { id: string; revision: number; payload: string; }

/** 缓存命名空间连接目标：EC_CLINICAL_PG_URL 优先；缺省为本仓库的本地测试实例（口令与
 *  platform-knowledge/pg/bootstrap.ts、platform-control/tests/pg-connection.test.ts 的仓库测试缺省
 *  同源，非生产凭据；生产部署经 EC_CLINICAL_PG_URL 注入真实连接）。 */
const DEFAULT_PG_URL = 'postgresql://postgres:123456@127.0.0.1:5432/postgres';
/** 命名空间库名前缀：与 knowledge（ecpknw_）/control 的派生库可区分。 */
const DATABASE_PREFIX = 'ecdmls_';

/** 构造入参 path → PG 库名（TaskStore 的命名契约）：绝对化后 sha256 前 8 位确定性派生，
 *  同一路径在进程内（乃至跨进程）复用同一库——即「同一路径 = 同一库」的 SQLite 语义等价物。
 *  库名 ≤63 字节小写 ASCII，无需引号即可安全用于 DDL。只派生名字，不建库不连接。 */
function deriveStoreDatabase(path: string): string {
  return `${DATABASE_PREFIX}${createHash('sha256').update(resolve(path)).digest('hex').slice(0, 8)}`;
}

/** 把连接串的库组件替换为指定库（URL 形态走 URL 解析；libpq 关键字形态改写/追加 dbname）。 */
function withDatabase(connectionString: string, database: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(connectionString)) {
    const url = new URL(connectionString);
    url.pathname = `/${database}`;
    return url.toString();
  }
  if (/\bdbname\s*=/i.test(connectionString)) {
    return connectionString.replace(/(\bdbname\s*=)\s*(?:'[^']*'|\S+)/i, (_match, lead: string) => `${lead}${database}`);
  }
  return `${connectionString.trim()} dbname=${database}`;
}

/** 建库/清库这类集群级管理操作的单次调用上限：共享测试实例高并发（他包模板克隆/多套件并行）时
 *  CREATE/DROP 可能排队数分钟，默认 60s 桥超时不足。 */
const ADMIN_TIMEOUT_MS = 180_000;

/** 首次构造若派生库不存在则 CREATE DATABASE（经直连 postgres 库的管理连接）；并发创建按
 *  duplicate_database（42P04）视为已存在。库内只由本 store 建两张表，任何路径都不 drop。 */
function ensureStoreDatabase(pgPath: string, base: string, database: string): void {
  const admin = new PgWorkerBridge(pgPath, withDatabase(base, 'postgres'));
  try {
    const present = admin.call('query', { sql: 'SELECT 1 AS present FROM pg_database WHERE datname=$1', params: [database] }) as { rows: unknown[] };
    if (present.rows.length === 0) {
      try { admin.call('sql', { sql: `CREATE DATABASE "${database}"` }, ADMIN_TIMEOUT_MS); }
      catch (error) { if ((error as { code?: string }).code !== '42P04') throw error; }
    }
  } finally { admin.close(); }
}

/** 命名空间建表互斥的 advisory lock 键（库名派生的 uint32，int8 形态传入；仅同库内需要唯一）。 */
function advisoryKey(database: string): number {
  return createHash('sha256').update(database).digest().readUInt32BE(0);
}

/** 测试专用：清空指定路径派生的缓存命名空间两张表（等价旧版删除 tasks.sqlite/-wal/-shm 文件后缓存重建）。
 *  不 drop 库——DROP DATABASE 需要集群级 checkpoint，共享测试实例高并发下耗时不可控；
 *  TRUNCATE 只锁本库两张表，语义同样满足「缓存丢失 → 下次构造从权威工件重建」。
 *  库不存在时按连接错误抛出（测试流程里此时库必然已由构造建出）。生产代码不得调用。 */
export function resetTaskStoreCache(root: string): void {
  const base = process.env.EC_CLINICAL_PG_URL ?? DEFAULT_PG_URL;
  const db = new PgWorkerBridge(resolvePgModulePath(), withDatabase(base, deriveStoreDatabase(root)));
  try { db.call('sql', { sql: 'TRUNCATE tasks, task_events' }, ADMIN_TIMEOUT_MS); }
  finally { db.close(); }
}

export class TaskStore {
  private readonly db: PgWorkerBridge;
  private readonly outbox: TaskStateOutbox;
  private closed = false;
  private closing = false;
  private operations = 0;
  /** Keep the connection lease until asynchronous filesystem operations have also settled. */
  async withOperation<T>(action: () => Promise<T>): Promise<T> {
    if (this.closing) throw new ListingError('STORE_CLOSING');
    this.operations++;
    try { return await action(); }
    finally { this.operations--; if (this.closing && this.operations === 0) this.finishClose(); }
  }
  constructor(root: string, private readonly owner: string) {
    if (!owner || owner.length > 512) throw new ListingError('INVALID_TASK_OWNER');
    mkdirSync(root, { recursive: true });
    if (lstatSync(root).isSymbolicLink()) throw new ListingError('STORE_PATH_CHANGED');
    let db: PgWorkerBridge | undefined;
    try {
      this.outbox = new TaskStateOutbox(root);
      const pgPath = resolvePgModulePath();
      const base = process.env.EC_CLINICAL_PG_URL ?? DEFAULT_PG_URL;
      const database = deriveStoreDatabase(root);
      ensureStoreDatabase(pgPath, base, database);
      db = new PgWorkerBridge(pgPath, withDatabase(base, database));
      // 等价 SQLite 时代的 busy_timeout=5000：写锁等待上限 5 秒，超时抛原始错误（调用方语义不变）。
      db.call('sql', { sql: "SET lock_timeout = '5s'" });
      this.assertSupportedSchema(db);
      // 命名空间库只含本 store 两张表；advisory 锁串行化建表，规避跨进程并发首建的 DDL 竞态。
      db.call('begin', {});
      db.call('query', { sql: 'SELECT pg_advisory_xact_lock($1)', params: [advisoryKey(database)] });
      db.call('sql', { sql: `CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, owner TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0), payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS task_events (sequence integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, task_id TEXT NOT NULL, owner TEXT NOT NULL, revision INTEGER NOT NULL, operation TEXT NOT NULL, created_at TEXT NOT NULL);` });
      db.call('commit', {});
      // 缓存丢失或落后时从 outbox 工件重建；缓存里有而工件缺失的行保持原样。
      this.outbox.hydrate(this.cacheWriter(db));
      this.db = db;
    } catch (error) {
      try { db?.close(); } finally { }
      throw error;
    }
  }
  /** 等价 SQLite 时代 user_version>1 的拒绝语义：tasks 表已存在但列集与既有契约不符 → 版本不支持。
   *  命名空间库只由本 store 写入，正常路径要么空库要么列集一致。 */
  private assertSupportedSchema(db: PgWorkerBridge): void {
    const result = db.call('query', { sql: "SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='tasks' ORDER BY ordinal_position" }) as { rows: Array<Record<string, unknown>> };
    if (result.rows.length === 0) return;
    const columns = result.rows.map((row) => String(row['column_name'])).sort().join(',');
    if (columns !== 'id,owner,payload,revision') throw new ListingError('STORE_VERSION_UNSUPPORTED');
  }
  /** 把同步桥适配成 hydrate 需要的最小写连接契约（task-outbox 只见本地 interface，不见桥类型）。 */
  private cacheWriter(db: PgWorkerBridge): TaskStateCacheConnection {
    const control: Record<string, string> = { BEGIN: 'begin', COMMIT: 'commit', ROLLBACK: 'rollback' };
    return {
      run: (sql, params) => db.call('query', { sql, params: params ?? [] }),
      exec: (sql) => db.call(control[sql] ?? 'sql', { sql }),
    };
  }
  get(id: string): Snapshot | undefined {
    const result = this.db.call('query', { sql: 'SELECT id, revision, payload FROM tasks WHERE id=$1 AND owner=$2', params: [id, this.owner] }) as { rows: Array<Record<string, unknown>> };
    const row = result.rows[0];
    return row ? { id: String(row['id']), revision: Number(row['revision']), payload: String(row['payload']) } : undefined;
  }
  list(): Array<{id: string; revision: number}> {
    const result = this.db.call('query', { sql: 'SELECT id, revision FROM tasks WHERE owner=$1 ORDER BY id', params: [this.owner] }) as { rows: Array<Record<string, unknown>> };
    return result.rows.map((row) => ({ id: String(row['id']), revision: Number(row['revision']) }));
  }
  save(id: string, expectedRevision: number, payload: string, operation: string): number {
    if (Buffer.byteLength(payload) > 32 * 1024 * 1024) throw new ListingError('TASK_STATE_TOO_LARGE');
    this.db.call('begin', {});
    try {
      const revision = expectedRevision + 1;
      if (expectedRevision === 0) {
        try {
          this.db.call('query', { sql: 'INSERT INTO tasks(id,owner,revision,payload) VALUES($1,$2,$3,$4)', params: [id, this.owner, revision, payload] });
        } catch (error) {
          // 旧 SQLite 后端的重复首写抛「UNIQUE constraint failed: tasks.id」；映射 PG 唯一冲突保持错误形状不变。
          if ((error as { code?: string }).code === '23505') throw new Error('UNIQUE constraint failed: tasks.id');
          throw error;
        }
      } else {
        const result = this.db.call('query', { sql: 'UPDATE tasks SET revision=$1,payload=$2 WHERE id=$3 AND owner=$4 AND revision=$5', params: [revision, payload, id, this.owner, expectedRevision] }) as { rowCount: number };
        if (Number(result.rowCount) !== 1) throw new ListingError('TASK_VERSION_STALE');
      }
      this.db.call('query', { sql: 'INSERT INTO task_events(task_id,owner,revision,operation,created_at) VALUES($1,$2,$3,$4,$5)', params: [id, this.owner, revision, operation, new Date().toISOString()] });
      // 先落权威 outbox 工件再提交缓存：工件写失败则缓存回滚；缓存提交失败可由下次 hydrate 补回。
      this.outbox.append({ messageId: `${TASK_STATE_KIND}:${this.owner}:${id}:${revision}`, kind: TASK_STATE_KIND,
        taskId: id, owner: this.owner, revision, operation, payload, createdAt: new Date().toISOString() });
      this.db.call('commit', {});
      return revision;
    } catch (error) { this.db.call('rollback', {}); throw error; }
  }
  private finishClose(): void {
    if (!this.closed) { this.db.close(); this.closed = true; }
  }
  close(): void {
    this.closing = true;
    if (this.operations === 0) this.finishClose();
  }
}
