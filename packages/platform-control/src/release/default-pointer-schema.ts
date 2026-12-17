/** 默认发布指针（REL-02）的 schema：release_default_pointer 一张表（STRICT 已去掉：SQLite 专有，
 *  PG 不支持），scope_id 主键，
 *  一行存一个发布范围（组织/受众）当前指向的 release。gate_digest 存放行门禁结论的摘要，
 *  便于事后核对「置指针时的门禁证据」没有被篡改。DDL 风格与 training/role-evaluation-schema
 *  一致，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** 本模块 schema 的标识，供迁移与自检对账。 */
export const DEFAULT_POINTER_SCHEMA_ID = 'dsh.release-default-pointer/1';

/** release_default_pointer 的 DDL 原文，由 applyDefaultPointerSchema 执行。 */
export const DEFAULT_POINTER_SCHEMA_DDL = `
    -- 一个发布范围一行：release_id 是当前默认指针，promoted_at 是置指针时刻，gate_digest 是门禁摘要。
    CREATE TABLE IF NOT EXISTS release_default_pointer(
      scope_id TEXT PRIMARY KEY,
      release_id TEXT NOT NULL,
      promoted_at TEXT NOT NULL,
      gate_digest TEXT NOT NULL
    );
`;

/** 执行 release_default_pointer 的 CREATE TABLE IF NOT EXISTS。副作用：可能建表；重复执行无副作用。 */
export function applyDefaultPointerSchema(db: PgConnection): void {
  db.exec(DEFAULT_POINTER_SCHEMA_DDL);
}
