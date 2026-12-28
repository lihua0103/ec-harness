/** 场景目录与队形声明（SCN-02/03/04）的建表：scenario_catalog 与 formation_declaration 两张表。
 *  本文件只建表；读写口在 scenario-catalog.ts。DDL 风格与其它 schema 文件一致
 *  （CHECK 封闭状态域 + 复合主键；STRICT 已去掉：SQLite 专有，PG 不支持），全部 CREATE TABLE IF NOT EXISTS，
 *  重复执行无副作用。 */
import type { PgConnection } from './pg/pg-connection.js';

/** 两张表的 DDL 原文（含一条查询索引），由 applyScenarioCatalogSchema 执行。 */
export const SCENARIO_CATALOG_SCHEMA_DDL = `
    -- 场景目录：同一场景的声明按版本并存，取最高版本为现役；match_criteria 是应用与输入工件类型（JSON）。
    CREATE TABLE IF NOT EXISTS scenario_catalog(
      scenario_id TEXT NOT NULL,
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      default_formation TEXT NOT NULL CHECK(default_formation IN ('coauthor','single-direct','production-qc','review-board','relay','consult','sparring','autonomous')),
      match_criteria TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active','retired')),
      created_at TEXT NOT NULL,
      PRIMARY KEY(scenario_id, version)
    );
    CREATE INDEX IF NOT EXISTS scenario_catalog_status ON scenario_catalog(status, scenario_id);
    -- 队形声明：declaration 是七种队形之一的 JSON 声明；coauthor_structure 仅在合著型场景上出现。
    CREATE TABLE IF NOT EXISTS formation_declaration(
      formation_id TEXT NOT NULL CHECK(formation_id IN ('coauthor','single-direct','production-qc','review-board','relay','consult','sparring','autonomous')),
      scenario_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      declaration TEXT NOT NULL,
      coauthor_structure TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY(formation_id, scenario_id, version)
    );
`;

/** 在事务内执行两张表的 CREATE TABLE IF NOT EXISTS 与查询索引。副作用：可能建表建索引。 */
export function applyScenarioCatalogSchema(db: PgConnection): void {
  db.exec(SCENARIO_CATALOG_SCHEMA_DDL);
  // 存量库队形域升级：原 CHECK 关闭清单不含 autonomous（策略型场景目录默认队形）。
  for (const table of ['scenario_catalog', 'formation_declaration']) {
    const column = table === 'scenario_catalog' ? 'default_formation' : 'formation_id';
    db.exec(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_${column}_check`);
    db.exec(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_${column}_check CHECK(${column} IN ('coauthor','single-direct','production-qc','review-board','relay','consult','sparring','autonomous'))`);
  }
}
