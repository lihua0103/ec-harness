/** 基线隔离取证（ISO-01）的 schema：isolation_evidence 一张表（STRICT 已去掉：SQLite 专有，PG 不支持），
 *  一行存一项隔离证据的
 *  判定结论与判定依据原文。三项证据（低权账户 / NTFS ACL / Job Object）按 evidence_name 各占一行，
 *  ok 用 0/1 落库，evidence 存判定依据的摘要文本，measured_at 是取证时刻。
 *  DDL 风格与 training/role-evaluation-schema 一致，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** 本模块 schema 的标识，供迁移与自检对账。 */
export const ISOLATION_SCHEMA_ID = 'dsh.isolation-evidence/1';

/** isolation_evidence 的 DDL 原文，由 applyIsolationSchema 执行。 */
export const ISOLATION_SCHEMA_DDL = `
    -- 三项隔离证据各一行：ok=1 表示该项判定通过，evidence 存判据原文（不是原始命令全量输出）。
    CREATE TABLE IF NOT EXISTS isolation_evidence(
      evidence_name TEXT PRIMARY KEY,
      ok INTEGER NOT NULL CHECK (ok IN (0,1)),
      evidence TEXT NOT NULL,
      measured_at TEXT NOT NULL
    );
`;

/** 执行 isolation_evidence 的 CREATE TABLE IF NOT EXISTS。副作用：可能建表；重复执行无副作用。 */
export function applyIsolationSchema(db: PgConnection): void {
  db.exec(ISOLATION_SCHEMA_DDL);
}
