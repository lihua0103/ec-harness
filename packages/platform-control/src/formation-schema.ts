/** 控制面 schema 第 4 级（formations）：队形执行的四张表。队形是一份编排计划在某个 Run 域内
 *  的持久实例；每步同一时刻至多一个活动 attempt 的互斥由 formation_step_claims 的主键表达，
 *  RUNNING 与 UNKNOWN 都算占用。DDL 风格与 store.ts 现有建表一致；STRICT 已去掉（SQLite 专有，
 *  PG 不支持）。 */
import type { PgConnection } from './pg/pg-connection.js';
import { addFormationStepColumns } from './schema-legacy-columns.js';

/** 队形四张表（formations / formation_steps / formation_step_claims / formation_handoffs）与索引的 DDL 原文，由 applyFormationSchema 执行。 */
export const FORMATION_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS formations(
      formation_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      scenario_id TEXT NOT NULL,
      formation_kind TEXT NOT NULL,
      plan_revision INTEGER NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS formation_steps(
      formation_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      depends_on TEXT NOT NULL,
      position INTEGER NOT NULL,
      state TEXT NOT NULL,
      active_run_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      output_revision TEXT,
      input_revision TEXT,
      degraded_to TEXT,
      escalation_level TEXT,
      credential_ref TEXT,
      budget_json TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(formation_id, step_id)
    );
    -- 槽位互斥表：每步至多一行，RUNNING 与 UNKNOWN 都算占用；按证据处置后才释放。
    CREATE TABLE IF NOT EXISTS formation_step_claims(
      formation_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      claimed_at TEXT NOT NULL,
      PRIMARY KEY(formation_id, step_id)
    );
    CREATE TABLE IF NOT EXISTS formation_handoffs(
      handoff_id TEXT PRIMARY KEY,
      formation_id TEXT NOT NULL,
      from_step TEXT NOT NULL,
      to_step TEXT NOT NULL,
      run_id TEXT NOT NULL,
      artifact_digest TEXT,
      revision TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(formation_id, from_step, to_step, revision)
    );
    CREATE INDEX IF NOT EXISTS formation_steps_state ON formation_steps(formation_id, state);
`;

/** 在事务内执行四张队形表的 CREATE TABLE IF NOT EXISTS、唯一索引与查询索引；建表后给存量库补
 *  后来新增的步骤列（级别列）。副作用：可能建表建索引、可能执行一条 ALTER TABLE。 */
export function applyFormationSchema(db: PgConnection): void {
  db.exec(FORMATION_SCHEMA_DDL);
  addFormationStepColumns(db);
}

/** 存量库补 column_ref / budget_json 两列（SCN-07）：第 10 级的幂等块调用，CONTROL_SCHEMA_VERSION
 *  保持 10。新库在建表时已有这两列，逐列命中即跳过；表不存在时静默跳过（全新库尚未跑到
 *  第 4 级）。PG 无 PRAGMA/sqlite_master，表在性与列名探测走 information_schema。
 *  副作用：表在且缺列时执行 ALTER TABLE。 */
export function addFormationStepBudgetCredentialColumns(db: PgConnection): void {
  const table = db.prepare(
    "SELECT 1 AS one FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='formation_steps'",
  ).get();
  if (table === undefined) return;
  const columns = db
    .prepare("SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='formation_steps'")
    .all() as Array<{ column_name: string }>;
  const present = new Set(columns.map((column) => column.column_name));
  if (!present.has('credential_ref')) {
    db.exec('ALTER TABLE formation_steps ADD COLUMN credential_ref TEXT');
  }
  if (!present.has('budget_json')) {
    db.exec('ALTER TABLE formation_steps ADD COLUMN budget_json TEXT');
  }
}
