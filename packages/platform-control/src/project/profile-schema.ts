/** 控制面项目档案 schema（PRJ-01）：ProjectProfile 的版本化存表。
 *
 *  档案来自执行域对方案与 ALS 的抽取，不由用户填写；每次抽取或重抽产生一个新版本，
 *  旧版本保留（PRJ-04）。低置信字段随档案标待确认、整体只进草稿（PRJ-03）；档案本体
 *  只用于绑定收窄、覆盖统计与使用账维度（PRJ-06）。DDL 风格与 store.ts 一致（STRICT 已去掉：
 *  SQLite 专有，PG 不支持），
 *  状态域用 CHECK 封闭，主键为 (project_id, version) 复合键。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** project_profile 的 DDL 原文，由 applyProjectProfileSchema 执行。profile 存十字段 JSON，
 *  confidence 存逐字段置信度 JSON，二者都按档案版本整体落盘，不做逐字段拆表。
 *  PRJ-08：另加 center→version 绑定表，同一项目不同中心可钉不同方案版本。
 *  version 列是 BIGINT（与 pg/control-schema.sql、pg/schema-ladder.sql 一致）：latestConfirmed 的 keyset
 *  游标以 Number.MAX_SAFE_INTEGER 起步回落，INTEGER 列在 PostgreSQL 上直接报
 *  「out of range for type integer」（SQLite 时代不报，属迁移后才暴露的真实缺陷）。 */
export const PROJECT_PROFILE_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS project_profile(
      project_id TEXT NOT NULL,
      version BIGINT NOT NULL CHECK (version >= 1),
      profile TEXT NOT NULL,
      confidence TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('draft','confirmed')),
      created_at TEXT NOT NULL,
      PRIMARY KEY(project_id, version)
    );
    CREATE INDEX IF NOT EXISTS project_profile_latest ON project_profile(project_id, version DESC);
    CREATE TABLE IF NOT EXISTS project_profile_center_bindings(
      project_id TEXT NOT NULL,
      center_id TEXT NOT NULL,
      version BIGINT NOT NULL CHECK (version >= 1),
      bound_by TEXT NOT NULL,
      bound_at TEXT NOT NULL,
      PRIMARY KEY(project_id, center_id)
    );
`;

const VERSIONED_PROFILE_TABLES = ['project_profile', 'project_profile_center_bindings'] as const;

/** 旧库由本文件旧 DDL（version INTEGER）建成时就地改型为 BIGINT：CREATE TABLE IF NOT EXISTS 不会改既有表，
 *  所以必须探测列类型再 ALTER。幂等；只看当前 schema 的表（同库可能有别的租户 schema）。 */
function widenVersionColumns(db: PgConnection): void {
  for (const table of VERSIONED_PROFILE_TABLES) {
    const rows = db.prepare(
      `SELECT data_type AS data_type FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = ? AND column_name = 'version'`,
    ).all(table) as Array<{ data_type?: unknown }>;
    const dataType = rows[0]?.data_type;
    if (typeof dataType === 'string' && dataType !== 'bigint') {
      db.exec(`ALTER TABLE ${table} ALTER COLUMN version TYPE BIGINT`);
    }
  }
}

/** 在事务内执行项目档案建表与索引。已建过的库重复执行无副作用。
 *  PRJ-08：旧库补 applicability 列（探测列是否存在；SQLite/PG 都支持 ADD COLUMN），
 *  不重建表、不动既有行。 */
export function applyProjectProfileSchema(db: PgConnection): void {
  db.exec(PROJECT_PROFILE_SCHEMA_DDL);
  widenVersionColumns(db);
  // 用无条件的 IF NOT EXISTS：条件 ALTER 在并发下第二个进程报 42703（列已存在），
  // 旧写法 SELECT 抛 42703 会把事务置为 aborted（25P02），catch 里的 ALTER 跟着被拒。
  db.exec('ALTER TABLE project_profile ADD COLUMN IF NOT EXISTS applicability TEXT');
  // DMDBD-01：来源独立列（与十字段 JSON 内的字段值严格区分；历史行保持 NULL＝来源不可用）。
  db.exec('ALTER TABLE project_profile ADD COLUMN IF NOT EXISTS source_protocol_version TEXT');
  db.exec('ALTER TABLE project_profile ADD COLUMN IF NOT EXISTS source_als_version TEXT');
}
