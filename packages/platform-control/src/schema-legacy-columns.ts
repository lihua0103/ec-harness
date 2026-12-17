/** 存量库补列（schema-legacy-columns）：原 store.ts 构造函数 1168–1231 行的条件补列收成数据表
 *  驱动。ALTER 语句字面量原样未改，只在目标列缺失时执行。 */
import type { PgConnection } from './pg/pg-connection.js';
import { IDEMPOTENCY_SCHEMA_DDL } from './api-data/idempotency-schema.js';

export interface LegacyColumnAddition {
  table: string;
  column: string;
  /** 原样的 ALTER 语句字面量（来自原 store.ts 构造函数，未改）。 */
  statement: string;
}

/** 与原 1168–1231 行同序；原 1201–1205 行的 6 列循环保留为映射展开：数组字面量与模板串原样未改。 */
const LEGACY_COLUMN_ADDITIONS: LegacyColumnAddition[] = [
  // Additive migration for stores created before exit evidence was persisted.
  { table: 'launch_attempts', column: 'exit_proven', statement: 'ALTER TABLE launch_attempts ADD COLUMN exit_proven INTEGER' },
  // Additive migration for stores created before Work existed.
  { table: 'runs', column: 'work_id', statement: 'ALTER TABLE runs ADD COLUMN work_id TEXT' },
  { table: 'runs', column: 'dispatched_through', statement: 'ALTER TABLE runs ADD COLUMN dispatched_through INTEGER' },
  { table: 'runs', column: 'result_body', statement: 'ALTER TABLE runs ADD COLUMN result_body TEXT' },
  // D20：幂等键列与同 app 唯一约束（存量库补列；建索引可重入）。
  { table: 'runs', column: 'idempotency_key', statement: 'ALTER TABLE runs ADD COLUMN idempotency_key TEXT' },
  // Additive migration for artifacts recorded before sealed copies existed.
  { table: 'run_artifacts', column: 'sealed_path', statement: 'ALTER TABLE run_artifacts ADD COLUMN sealed_path TEXT' },
  { table: 'run_artifacts', column: 'sealed_at', statement: 'ALTER TABLE run_artifacts ADD COLUMN sealed_at TEXT' },
  ...(['lease_owner', 'lease_expires_at', 'heartbeat_at', 'process_identity', 'process_mode', 'executor_key'] as const).map((column) => ({
    table: 'launch_attempts',
    column,
    statement: `ALTER TABLE launch_attempts ADD COLUMN ${column} TEXT`,
  })),
  // A2: the supervisor control file path is the cross-restart read model for child domains.
  { table: 'launch_attempts', column: 'pid', statement: 'ALTER TABLE launch_attempts ADD COLUMN pid INTEGER' },
  { table: 'launch_attempts', column: 'domain_control_path', statement: 'ALTER TABLE launch_attempts ADD COLUMN domain_control_path TEXT' },
  { table: 'audit_events', column: 'correlation_id', statement: 'ALTER TABLE audit_events ADD COLUMN correlation_id TEXT' },
  // R5 additive migration: reviews requested before deliverable binding carry no manifest
  // digest — they stay run-only facts and never match a deliverable manifest.
  { table: 'delivery_reviews', column: 'manifest_digest', statement: 'ALTER TABLE delivery_reviews ADD COLUMN manifest_digest TEXT' },
  // H02-03：知识捕获 outbox 增加 claim_token/claim_epoch（fencing）——A 租约过期 B 领取并提交后，
  // A 晚到 ACK/NACK/重试/死信不覆盖 B（CAS：WHERE claim_token=? AND claim_epoch=?）。
  { table: 'knowledge_capture_outbox', column: 'claim_token', statement: 'ALTER TABLE knowledge_capture_outbox ADD COLUMN claim_token TEXT' },
  { table: 'knowledge_capture_outbox', column: 'claim_epoch', statement: 'ALTER TABLE knowledge_capture_outbox ADD COLUMN claim_epoch INTEGER NOT NULL DEFAULT 0' },
];

/** 发现项的结构化列：位置、证据引用（JSON 数组字符串）、建议、绑定候选修订。全部可空。 */
const RUN_FINDING_COLUMN_ADDITIONS: Array<[string, string]> = [
  ['location', 'TEXT'],
  ['evidence_refs', 'TEXT'],
  ['recommendation', 'TEXT'],
  ['bound_candidate_revision', 'TEXT'],
  ['escalation_level', 'TEXT'],
];

/** 先 information_schema 看列在不在，不在才执行 statement（PG 无 PRAGMA）。 */
function addColumnIfMissing(db: PgConnection, table: string, column: string, statement: string): void {
  const columns = db
    .prepare('SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=?')
    .all(table) as Array<{ column_name: string }>;
  if (!columns.some((entry) => entry.column_name === column)) db.exec(statement);
}

/** 发现项的结构化字段（位置/证据引用/建议/绑定候选修订），全部可空。run_findings 在
 *  createReportingTables 里才建表，所以补列放在建表之后单独跑，不并入 LEGACY_COLUMN_ADDITIONS。
 *  副作用：可能执行若干 ALTER TABLE。 */
export function addRunFindingColumns(db: PgConnection): void {
  for (const [column, type] of RUN_FINDING_COLUMN_ADDITIONS) {
    addColumnIfMissing(db, 'run_findings', column, `ALTER TABLE run_findings ADD COLUMN ${column} ${type}`);
  }
}

/** formation_steps 的发现级别列：记录该步骤的升级级别（五级之一），可空表示未定级。
 *  formation_steps 在第 4 级 formations 建表里才建，早于它的 base 级补列看不到这张表，
 *  所以补列由 applyFormationSchema 在建表之后调用，不并入 LEGACY_COLUMN_ADDITIONS。
 *  表不存在时（全新库尚未跑到第 4 级）静默跳过，供每次打开都执行的收尾段直接调用。
 *  副作用：表在且缺列时执行一条 ALTER TABLE。 */
export function addFormationStepColumns(db: PgConnection): void {
  const table = db.prepare(
    "SELECT 1 AS one FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='formation_steps'",
  ).get();
  if (table === undefined) return;
  addColumnIfMissing(db, 'formation_steps', 'escalation_level', 'ALTER TABLE formation_steps ADD COLUMN escalation_level TEXT');
}

/** 为存量库补齐后来新增的列；新库各列已存在，逐条跳过。副作用：可能执行若干 ALTER TABLE。 */
export function addLegacyColumns(db: PgConnection): void {
  for (const entry of LEGACY_COLUMN_ADDITIONS) addColumnIfMissing(db, entry.table, entry.column, entry.statement);
}

/** 存量库的幂等键唯一索引（原 store.ts 构造函数 1188–1190 行，在补完 runs.idempotency_key 之后
 *  紧接着执行）；建索引可重入。副作用：可能创建索引。 */
export function ensureIdempotencyIndex(db: PgConnection): void {
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS runs_idempotency ON runs(app_id, idempotency_key) WHERE idempotency_key IS NOT NULL',
  );
}

/** 存量库补创建命令幂等表（idempotency_records）：已宣称第 7 级的库不再重跑 base 步，首次用到该表时
 *  idempotency-store 也会补一次，两处都是 CREATE TABLE IF NOT EXISTS，可重入。副作用：可能建表。 */
export function ensureIdempotencyRecordsTable(db: PgConnection): void {
  db.exec(IDEMPOTENCY_SCHEMA_DDL);
}
