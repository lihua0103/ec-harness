/** 工作共享范围的持久化（WB-09 协作的共享部分）：work_shares 一张表的读写。
 *  共享范围是工作上的协作元数据，与工作修订号无关；表按 (work_id, principal_id, scope) 唯一，
 *  重复授予由 ON CONFLICT DO UPDATE 覆盖授予人与时刻，不新增行。
 *  端口形状沿用 work-sharing.ts 的 WorkShareStore（只按 workId 读写）；读口取该工作最近一次授予，
 *  因此同一工作始终只有一个当前范围，与内存缺省实现的「最后写入生效」语义一致。
 *  DDL 同时由 SQLite 阶梯（work-comment-schema.ts）与 pg/control-schema.sql 建表，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { requireShareScope, type WorkShareScope, type WorkShareStore } from './work-sharing.js';

/** 本模块 schema 的标识，供迁移与自检对账。 */
export const WORK_SHARE_SCHEMA_ID = 'dsh.work-shares/1';

/** work_shares 的 DDL 原文，由 applyWorkShareSchema 执行，也拼进 work-comment-schema 的阶梯 DDL。 */
export const WORK_SHARE_SCHEMA_DDL = `
    -- 一条工作共享授予：(work_id, principal_id, scope) 唯一，重复授予只刷新授予人与时刻。
    CREATE TABLE IF NOT EXISTS work_shares(
      work_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      scope TEXT NOT NULL CHECK(scope IN ('private','project','team')),
      granted_by TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      PRIMARY KEY(work_id, principal_id, scope)
    );
`;

/** 执行 work_shares 的 CREATE TABLE IF NOT EXISTS。副作用：可能建表；重复执行无副作用。 */
export function applyWorkShareSchema(db: PgConnection): void {
  db.exec(WORK_SHARE_SCHEMA_DDL);
}

/** 落库端口的构造参数：授予人即当前操作者，granted_at 走注入时钟（缺省取系统时刻）。 */
export interface WorkShareStoreOptions {
  principalId: string;
  now?: () => string;
}

/** 读取最近一次授予的范围；没有授予过返回 undefined，由调用方按默认 private 报告。
 *  C-25：set 侧以 GREATEST 保证 granted_at 单调不回退（时钟回拨不覆盖更晚授予），
 *  get 侧据此按 granted_at 降序稳定取「最近授予」。 */
const latestScopeOf = (db: PgConnection, workId: string): WorkShareScope | undefined => {
  const row = db
    .prepare('SELECT scope FROM work_shares WHERE work_id=? ORDER BY granted_at DESC, principal_id DESC LIMIT 1')
    .get(workId) as { scope?: unknown } | undefined;
  return row === undefined ? undefined : requireShareScope(row.scope);
};

/** 构造落库端口：同一张表、按 workId 读写，授予人由构造方给（服务层按当前操作者装配）。
 *  get 取该工作最近一次授予（跨操作者最后写入生效）；set 按主键幂等覆盖授予人，
 *  granted_at 取与既有值的较大者（单调序列，不依赖墙钟单调）。 */
export function createWorkShareStore(
  db: PgConnection,
  options: WorkShareStoreOptions,
): WorkShareStore {
  const now = options.now ?? (() => new Date().toISOString());
  return {
    get: (workId) => latestScopeOf(db, workId),
    set: (workId, scope) => {
      const normalized = requireShareScope(scope);
      db.prepare(
        'INSERT INTO work_shares(work_id, principal_id, scope, granted_by, granted_at) VALUES(?,?,?,?,?) '
        + 'ON CONFLICT(work_id, principal_id, scope) DO UPDATE SET '
        + 'granted_by=excluded.granted_by, granted_at=GREATEST(work_shares.granted_at, excluded.granted_at)',
      ).run(workId, options.principalId, normalized, options.principalId, now());
    },
  };
}
