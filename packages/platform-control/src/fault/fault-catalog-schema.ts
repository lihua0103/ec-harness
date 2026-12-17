/** 异常处置目录表（FAL-01）：一张 fault_catalog，把每个已编目的异常码映射到处置动作、
 *  重试策略、超时出口与打破机制。未出现在本表的码即「合同缺失」，查询返回 undefined。
 *  DDL 风格与其它 schema 文件一致（CHECK 封闭类别域 + 复合主键；STRICT 已去掉：SQLite 专有，PG 不支持），全部
 *  CREATE TABLE IF NOT EXISTS，重复执行无副作用。本文件只建表。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** fault_catalog 表的 DDL 原文（含一条按码查询的索引），由 applyFaultCatalogSchema 执行。 */
export const FAULT_CATALOG_SCHEMA_DDL = `
    -- 异常处置目录：一个码在同一类别下至多一条；category 封闭在六类结局内。
    CREATE TABLE IF NOT EXISTS fault_catalog(
      fault_code TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('failure','dead-letter','blocked','rejected','expired','suspended')),
      disposition TEXT NOT NULL,
      retry_policy TEXT NOT NULL,
      timeout_ms INTEGER,
      break_mechanism TEXT NOT NULL,
      owner_role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(fault_code, category)
    );
    CREATE INDEX IF NOT EXISTS fault_catalog_code ON fault_catalog(fault_code);
`;

/** 在事务内执行 fault_catalog 的 CREATE TABLE IF NOT EXISTS 与查询索引。副作用：可能建表建索引。 */
export function applyFaultCatalogSchema(db: PgConnection): void {
  db.exec(FAULT_CATALOG_SCHEMA_DDL);
}
