/** KNW-03：Work 基线表结构——权威基线（work_baselines）与各角色上下文登记（work_baseline_bindings）。
 *  基线按 (work_id, baseline_version) 并存，旧版本保留；绑定按 (work_id, baseline_version, role_id) 唯一。
 *  作业目录只携带由这些行派生并经摘要校验的不可变投影，不回写本表。DDL 风格与其它 schema 文件一致。 */
import type { DatabaseSync } from 'node:sqlite';

/** 两张表的 DDL 原文（含一条按 Work 查版本的索引），由 applyWorkBaselineSchema 执行。 */
export const WORK_BASELINE_SCHEMA_DDL = `
    -- Work 权威基线：来源 Run、高置信 EDC 声明（未知/未声明为 NULL）、投影摘要。
    -- PLT-01：baseline_extra 以 JSON 列承载应用发布、运行包摘要、知识快照摘要、档案修订与路由版本，
    -- 不升 schema 版本；旧行该列为 NULL。
    CREATE TABLE IF NOT EXISTS work_baselines(
      work_id TEXT NOT NULL,
      baseline_version INTEGER NOT NULL,
      source_run_id TEXT NOT NULL,
      edc_declaration TEXT,
      projection_digest TEXT NOT NULL,
      created_at TEXT NOT NULL,
      baseline_extra TEXT,
      PRIMARY KEY(work_id, baseline_version)
    ) STRICT;
    -- 各角色上下文登记：只存绑定引用与上下文摘要，不存知识正文。
    CREATE TABLE IF NOT EXISTS work_baseline_bindings(
      work_id TEXT NOT NULL,
      baseline_version INTEGER NOT NULL,
      role_id TEXT NOT NULL,
      binding_ref TEXT NOT NULL,
      context_digest TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(work_id, baseline_version, role_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS work_baselines_lookup
      ON work_baselines(work_id, baseline_version);
`;

/** 在事务内执行两张表的 CREATE TABLE IF NOT EXISTS 与索引；旧库补 baseline_extra 列。
 *  副作用：可能建表建索引、加列。 */
export function applyWorkBaselineSchema(db: DatabaseSync): void {
  db.exec(WORK_BASELINE_SCHEMA_DDL);
  const columns = db.prepare('PRAGMA table_info(work_baselines)').all()
    .map((row) => String((row as Record<string, unknown>).name));
  if (!columns.includes('baseline_extra')) {
    db.exec('ALTER TABLE work_baselines ADD COLUMN baseline_extra TEXT');
  }
}
