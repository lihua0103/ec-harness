/** 工作评论的 schema（WB-09 协作的评论部分）：work_comments 一张表（STRICT 已去掉：SQLite 专有，
 *  PG 不支持）。
 *  work_id 指向 works.work_id，但本模块不建外键，装配方先查工作存在性；seq 是工作内从 1 起的
 *  评论序号，UNIQUE(work_id, seq) 保证同一工作内不重号；edited_at 只在改过时非空，
 *  withdrawn_at 只在撤回后非空，撤回的行保留正文供审计。
 *  DDL 风格与 training/role-evaluation-schema 一致，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { WORK_SHARE_SCHEMA_DDL } from './work-share-store.js';

/** 本模块 schema 的标识，供迁移与自检对账。 */
export const WORK_COMMENT_SCHEMA_ID = 'dsh.work-comments/1';

/** work_comments 的 DDL 原文，由 applyWorkCommentSchema 执行；同属 WB-09 协作的 work_shares
 *  也在本阶梯步建表（DDL 由 work-share-store.ts 维护，重复执行无副作用）。 */
export const WORK_COMMENT_SCHEMA_DDL = `
    -- 一条工作评论：seq 在工作内严格递增，撤回不删行、只补 withdrawn_at。
    CREATE TABLE IF NOT EXISTS work_comments(
      comment_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      edited_at TEXT,
      withdrawn_at TEXT,
      UNIQUE(work_id, seq)
    );
` + WORK_SHARE_SCHEMA_DDL;

/** 执行 work_comments 的 CREATE TABLE IF NOT EXISTS。副作用：可能建表；重复执行无副作用。 */
export function applyWorkCommentSchema(db: PgConnection): void {
  db.exec(WORK_COMMENT_SCHEMA_DDL);
}
