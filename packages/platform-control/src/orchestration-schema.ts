/** 控制面 schema 第 5 级（orchestration）：队形表补齐编排运行所需列，并新增编排计划与步骤尝试
 *  两张表。补列按 PRAGMA table_info 判断后逐条 ALTER，老库升级与新库建表走同一入口。
 *  DDL 风格与 store.ts 现有建表一致（CHECK 封闭状态域；STRICT 已去掉：SQLite 专有，PG 不支持）。 */
import type { PgConnection } from './pg/pg-connection.js';
import { applyAutonomySchema } from './autonomy-schema.js';

/** 一条存量表补列：column 是目标列名，statement 是列缺失时执行的 ALTER 原文。 */
interface ColumnAddition {
  table: string;
  column: string;
  statement: string;
}

/** formations 的 7 个编排列；默认值与运行时空值语义一致（''/0/1/'{}'/'[]'/0）。 */
const FORMATION_ORCHESTRATION_COLUMNS: ColumnAddition[] = [
  { table: 'formations', column: 'plan_id', statement: "ALTER TABLE formations ADD COLUMN plan_id TEXT NOT NULL DEFAULT ''" },
  { table: 'formations', column: 'plan_version', statement: 'ALTER TABLE formations ADD COLUMN plan_version INTEGER NOT NULL DEFAULT 0' },
  { table: 'formations', column: 'max_concurrency', statement: 'ALTER TABLE formations ADD COLUMN max_concurrency INTEGER NOT NULL DEFAULT 1' },
  { table: 'formations', column: 'degradable', statement: "ALTER TABLE formations ADD COLUMN degradable TEXT NOT NULL DEFAULT '{}'" },
  { table: 'formations', column: 'degradations', statement: "ALTER TABLE formations ADD COLUMN degradations TEXT NOT NULL DEFAULT '[]'" },
  { table: 'formations', column: 'resolutions', statement: "ALTER TABLE formations ADD COLUMN resolutions TEXT NOT NULL DEFAULT '[]'" },
  { table: 'formations', column: 'cancel_requested', statement: 'ALTER TABLE formations ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0' },
];

/** 列不存在才执行 ALTER；information_schema 顺序即列序，存在与否只看列名。副作用：可能执行一条 ALTER TABLE。 */
function addColumnIfMissing(db: PgConnection, entry: ColumnAddition): void {
  const columns = db
    .prepare('SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=?')
    .all(entry.table) as Array<{ column_name: string }>;
  if (!columns.some((column) => column.column_name === entry.column)) db.exec(entry.statement);
}

/** 编排计划与步骤尝试两张表、队形活动运行索引的 DDL 原文，由 applyOrchestrationSchema 执行。 */
export const ORCHESTRATION_SCHEMA_DDL = `
    -- 编排计划按 (plan_id, version) 保存不可变版本；同一 work 只有 ACTIVE 参与调度。
    CREATE TABLE IF NOT EXISTS orchestration_plans(
      work_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      parent_version INTEGER,
      scenario_id TEXT NOT NULL,
      trigger_observation_ref TEXT,
      change_reason TEXT,
      status TEXT NOT NULL CHECK (status IN ('ACTIVE','SUPERSEDED','CONSERVATIVE')),
      digest TEXT NOT NULL,
      document TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(plan_id, version)
    );
    CREATE INDEX IF NOT EXISTS orchestration_plans_work ON orchestration_plans(work_id, status);
    -- 每次领取步骤产生一条尝试记录；outcome 只在结算后写入。
    CREATE TABLE IF NOT EXISTS formation_step_attempts(
      formation_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      run_id TEXT NOT NULL,
      outcome TEXT CHECK (outcome IN ('DONE','FAILED','UNKNOWN','CANCELLED')),
      claimed_at TEXT NOT NULL,
      settled_at TEXT,
      PRIMARY KEY(formation_id, step_id, attempt)
    );
    CREATE INDEX IF NOT EXISTS formation_step_attempts_run ON formation_step_attempts(run_id);
    CREATE INDEX IF NOT EXISTS formation_steps_active_run ON formation_steps(active_run_id);
`;

/** 在事务内补 formations 编排列并建两张编排表与三条索引；已存在的列/表/索引跳过。
 *  副作用：可能执行 ALTER TABLE、CREATE TABLE、CREATE INDEX。 */
export function applyOrchestrationSchema(db: PgConnection): void {
  for (const entry of FORMATION_ORCHESTRATION_COLUMNS) addColumnIfMissing(db, entry);
  db.exec(ORCHESTRATION_SCHEMA_DDL);
}

/** 第 5 级的整体入口：先编排表（补列/建表/建索引），再自治六表；顺序固定，前一步失败由阶梯回滚。
 *  副作用：可能执行 ALTER TABLE、CREATE TABLE、CREATE INDEX。 */
export function applyLevel5Schema(db: PgConnection): void {
  applyOrchestrationSchema(db);
  applyAutonomySchema(db);
}
