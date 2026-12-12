/** 控制面 schema 第 5 级（autonomy）：全局停止、决定包、自主审计、退出证据、放行回执与
 *  版本化命令 outbox 六张表。状态域用 CHECK 封闭，DDL 风格与 store.ts 一致；STRICT 表修饰符已去掉
 *  （SQLite 专有，PG 不支持；SQLite 退役后统一去掉）。
 *  sequence 自增列去掉 AUTOINCREMENT（SQLite 专有）；PG 侧同名表的自增由 pg/control-schema.sql 的 IDENTITY 提供。 */
import { DatabaseSync } from 'node:sqlite';

/** 六张自治表的 DDL 原文（含四条查询索引），由 applyAutonomySchema 执行。 */
export const AUTONOMY_SCHEMA_DDL = `
    -- 全局停止是单行开关：id 只能为 1，epoch 随每次停止/释放递增。
    CREATE TABLE IF NOT EXISTS global_stop(
      id INTEGER PRIMARY KEY CHECK (id = 1),
      active INTEGER NOT NULL CHECK (active IN (0,1)),
      epoch INTEGER NOT NULL,
      triggered_by TEXT,
      triggered_at TEXT,
      released_by TEXT,
      released_at TEXT,
      confirmation_by TEXT
    );
    CREATE TABLE IF NOT EXISTS decision_packages(
      package_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      work_id TEXT,
      scenario_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PENDING','ESCALATED','DECIDED','EXPIRED','WITHDRAWN')),
      level INTEGER NOT NULL,
      valid_until TEXT,
      document TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS decision_packages_due ON decision_packages(status, valid_until);
    CREATE INDEX IF NOT EXISTS decision_packages_run ON decision_packages(run_id);
    -- 只追加的自主审计事实流；sequence 保序，event_id 去重。
    CREATE TABLE IF NOT EXISTS autonomy_audit_events(
      sequence INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      trace_id TEXT,
      event_type TEXT NOT NULL,
      tenant_id TEXT,
      actor TEXT,
      action TEXT,
      autonomy_level TEXT,
      basis TEXT,
      outcome TEXT,
      at TEXT NOT NULL,
      document TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS autonomy_audit_type_time ON autonomy_audit_events(event_type, at);
    CREATE INDEX IF NOT EXISTS autonomy_audit_trace ON autonomy_audit_events(trace_id);
    -- 退出证据：process_tree_exited 三态（1 已退出 / 0 未退出 / NULL 未知）。
    CREATE TABLE IF NOT EXISTS launch_exit_evidence(
      launch_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      exit_scope TEXT NOT NULL,
      process_tree_exited INTEGER CHECK (process_tree_exited IN (0,1)),
      evidence_ref TEXT,
      observed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS release_tier_receipts(
      receipt_id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      app_version TEXT NOT NULL,
      release_digest TEXT NOT NULL,
      tier TEXT NOT NULL CHECK (tier IN ('A1','A2')),
      auto_releasable INTEGER NOT NULL CHECK (auto_releasable IN (0,1)),
      environment TEXT NOT NULL,
      data_class TEXT NOT NULL,
      independence TEXT NOT NULL,
      decided_at TEXT NOT NULL,
      actor TEXT NOT NULL,
      document TEXT NOT NULL
    );
    -- 版本化命令 outbox：idempotency_key 唯一，claim_epoch 做领取围栏，expected_revision 做 CAS。
    CREATE TABLE IF NOT EXISTS run_command_outbox(
      message_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      run_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      payload_version INTEGER NOT NULL,
      payload_digest TEXT NOT NULL,
      payload TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('PENDING','CLAIMED','DONE','DEAD')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      claimed_by TEXT,
      claim_expires_at TEXT,
      claim_epoch INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      expected_revision INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS run_command_outbox_due ON run_command_outbox(state, next_attempt_at);
    CREATE INDEX IF NOT EXISTS run_command_outbox_run ON run_command_outbox(run_id);
`;

/** 在事务内执行六张自治表的 CREATE TABLE IF NOT EXISTS 与四条索引。副作用：可能建表建索引。 */
export function applyAutonomySchema(db: DatabaseSync): void {
  db.exec(AUTONOMY_SCHEMA_DDL);
}
