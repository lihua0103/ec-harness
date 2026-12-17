/** 交付四轴事实的持久化 schema（DLV-03）：两张表（STRICT 已去掉：SQLite 专有，PG 不支持）。
 *  delivery_facts 存每个交付包每根轴（知识状态、受众发布、QC/UAT、临床批准）的当前值，
 *  主键 (package_id, axis)；delivery_fact_records 逐条追加同一键的历史，主键
 *  (package_id, axis, sequence)。轴名封闭在四个取值里，state 是各轴自己的状态文本，
 *  detail 存该轴的证据段（受众发布的 released / revision，以及可空的 evidenceRef / note）。
 *  DDL 风格与 delivery/handoff-schema 一致，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** 本模块 schema 的标识，供迁移与自检对账。 */
export const DELIVERY_FACT_SCHEMA_ID = 'dsh.delivery-facts/1';

/** 两张表的 DDL 原文，由 applyDeliveryFactsSchema 执行；axis 索引供按轴按状态分页。 */
export const DELIVERY_FACT_SCHEMA_DDL = `
    -- 每包每轴的当前值：一个包的一根轴至多一行，写新值即覆盖本行。
    CREATE TABLE IF NOT EXISTS delivery_facts(
      package_id TEXT NOT NULL,
      axis TEXT NOT NULL CHECK (axis IN ('knowledgeState','audienceRelease','qcUat','clinicalApproval')),
      state TEXT NOT NULL,
      detail TEXT NOT NULL,
      recorded_by TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (package_id, axis)
    );

    -- 逐轴历史：每次写入追加一条，sequence 在同一包同一轴内从 1 递增。
    CREATE TABLE IF NOT EXISTS delivery_fact_records(
      package_id TEXT NOT NULL,
      axis TEXT NOT NULL CHECK (axis IN ('knowledgeState','audienceRelease','qcUat','clinicalApproval')),
      sequence INTEGER NOT NULL,
      state TEXT NOT NULL,
      detail TEXT NOT NULL,
      recorded_by TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (package_id, axis, sequence)
    );

    CREATE INDEX IF NOT EXISTS delivery_facts_axis_state ON delivery_facts(axis, state, package_id);
`;

/** 执行两张表的 CREATE TABLE IF NOT EXISTS 与按轴索引。副作用：可能建表、建索引；
 *  重复执行无副作用。 */
export function applyDeliveryFactsSchema(db: PgConnection): void {
  db.exec(DELIVERY_FACT_SCHEMA_DDL);
}
