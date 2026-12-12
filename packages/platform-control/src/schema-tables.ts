/** 控制面库的基础建表与建索引（schema-tables）。语句原文来自原 store.ts 构造函数（799–1284 行），
 *  按表域拆成四个建表函数；每个函数一次 db.exec，语句原文未改、先后顺序未变。
 *  STRICT 表修饰符已去掉（SQLite 专有，PG 不支持；SQLite 退役后统一去掉）；
 *  sequence 列去掉 AUTOINCREMENT（SQLite 专有），PG 侧自增由 pg/control-schema.sql 的 IDENTITY 提供。 */
import { DatabaseSync } from 'node:sqlite';
import { addLegacyColumns, addRunFindingColumns, ensureIdempotencyIndex, ensureIdempotencyRecordsTable } from './schema-legacy-columns.js';
import { addFormationStepBudgetCredentialColumns } from './formation-schema.js';

/** app_releases 到 launch_attempts。语句原文来自原 store.ts 构造函数，未改；连续建表语句故函数较长。 */
export function createReleaseAndRunTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_releases(
      app_id TEXT NOT NULL,
      app_version TEXT NOT NULL,
      release_digest TEXT NOT NULL,
      state TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      revoke_reason TEXT,
      PRIMARY KEY(app_id, app_version),
      CHECK(state IN ('ACTIVE','REVOKED'))
    );
    CREATE TABLE IF NOT EXISTS runs(
      run_id TEXT PRIMARY KEY,
      work_id TEXT,
      idempotency_key TEXT,
      dispatched_through INTEGER,
      result_body TEXT,
      app_id TEXT NOT NULL,
      app_version TEXT NOT NULL,
      release_digest TEXT NOT NULL,
      plan_digest TEXT NOT NULL,
      state TEXT NOT NULL,
      revision INTEGER NOT NULL,
      input_digest TEXT NOT NULL,
      input_body TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS run_events(
      sequence INTEGER PRIMARY KEY,
      run_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      event TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS run_artifacts(
      run_id TEXT NOT NULL,
      name TEXT NOT NULL,
      digest TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      media_type TEXT,
      sealed_path TEXT,
      sealed_at TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY(run_id, name)
    );
    CREATE TABLE IF NOT EXISTS run_interactions(
      interaction_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      state TEXT NOT NULL,
      answer TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      UNIQUE(run_id, request_id)
    );
    CREATE TABLE IF NOT EXISTS run_inputs(
      commit_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      content_digest TEXT NOT NULL,
      body TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(run_id, sequence),
      CHECK(state IN ('PENDING','CONSUMED','UNKNOWN','NOT_SENT','DEFERRED'))
    );
    CREATE TABLE IF NOT EXISTS launch_attempts(
      launch_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      fencing_token INTEGER NOT NULL,
      state TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      detail TEXT,
      exit_proven INTEGER,
      lease_owner TEXT,
      lease_expires_at TEXT,
      heartbeat_at TEXT,
      pid INTEGER,
      process_identity TEXT,
      process_mode TEXT,
      CHECK(state IN ('STARTING','RUNNING','SUCCEEDED','FAILED','CANCELLED','UNKNOWN'))
    );
  `);
}

/** projects 到 input_baselines。语句原文来自原 store.ts 构造函数，未改；连续建表语句故函数较长。 */
export function createWorkAndModelTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects(
      project_id TEXT PRIMARY KEY,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_workspaces(
      workspace_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      directory TEXT NOT NULL,
      body TEXT NOT NULL,
      UNIQUE(project_id, directory)
    );
    CREATE TABLE IF NOT EXISTS work_drafts(
      work_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      text TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(work_id, actor_id)
    );
    CREATE TABLE IF NOT EXISTS works(
      work_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      app_version TEXT NOT NULL,
      state TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(state IN ('ACTIVE','ARCHIVED'))
    );
    CREATE TABLE IF NOT EXISTS audit_events(
      sequence INTEGER PRIMARY KEY,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at TEXT NOT NULL,
      correlation_id TEXT
    );
    CREATE TABLE IF NOT EXISTS model_catalog(
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      catalog_id TEXT NOT NULL,
      catalog_digest TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_preferences(
      actor_id TEXT PRIMARY KEY,
      selection_id TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_domains(
      domain_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      state TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(state IN ('HEALTHY','DEGRADED','UNKNOWN'))
    );
    CREATE TABLE IF NOT EXISTS work_session_bindings(
      binding_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      release_digest TEXT NOT NULL,
      relation TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(work_id, domain_id, session_id),
      CHECK(relation IN ('primary','fork','reopened'))
    );
    CREATE TABLE IF NOT EXISTS submissions(
      submission_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      input_digest TEXT NOT NULL,
      submitted_by TEXT NOT NULL,
      state TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(domain_id, session_id, request_id),
      CHECK(state IN ('RECORDED','ACCEPTED','CONSUMED','UNKNOWN','REJECTED'))
    );
    CREATE TABLE IF NOT EXISTS input_baselines(
      baseline_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(work_id, revision)
    );
  `);
}

/** outbox_messages 到 knowledge_usage_outbox（含 spawn/knowledge 三个随表索引）。语句原文来自原 store.ts 构造函数，未改。 */
export function createQueueTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS outbox_messages(
      message_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      next_attempt_at TEXT NOT NULL,
      claimed_by TEXT,
      claim_expires_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(state IN ('PENDING','CLAIMED','DONE','DEAD')),
      CHECK(kind IN ('run.dispatch'))
    );
    CREATE TABLE IF NOT EXISTS dispatch_claims(
      run_id TEXT PRIMARY KEY,
      launch_id TEXT NOT NULL,
      fencing_token INTEGER NOT NULL,
      claimed_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    -- B02：spawn permit 与 launch attempt 同事务登记；消费/撤销/失败都有持久证据。
    CREATE TABLE IF NOT EXISTS spawn_permits(
      permit_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      launch_id TEXT NOT NULL,
      fencing_token INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('GRANTED','CONSUMED','REVOKED','EXPIRED','ABORTED')),
      granted_at TEXT NOT NULL,
      consumed_at TEXT,
      ended_at TEXT,
      reason TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS spawn_permit_launch ON spawn_permits(launch_id);
    CREATE INDEX IF NOT EXISTS spawn_permit_run ON spawn_permits(run_id,state);
    CREATE TABLE IF NOT EXISTS knowledge_capture_outbox(
      message_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      event_id TEXT NOT NULL,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      next_attempt_at TEXT NOT NULL,
      claimed_by TEXT,
      claim_expires_at TEXT,
      claim_token TEXT,
      claim_epoch INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(state IN ('PENDING','CLAIMED','DONE','DEAD'))
    );
    CREATE INDEX IF NOT EXISTS kco_due ON knowledge_capture_outbox(state, next_attempt_at);
    -- A2：知识 usage 推送重试队列。Run 终态时入队，后台周期重放；失败不丢、不阻塞终态。
    CREATE TABLE IF NOT EXISTS knowledge_usage_outbox(
      message_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      next_attempt_at TEXT NOT NULL,
      claimed_by TEXT,
      claim_expires_at TEXT,
      payload TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(state IN ('PENDING','CLAIMED','DONE','DEAD'))
    );
    CREATE INDEX IF NOT EXISTS kuo_due ON knowledge_usage_outbox(state, next_attempt_at);
  `);
}

/** release_approvals 到 learning_episodes（含紧随其后的 5 个 ledgers_*、episodes_* 索引）。语句原文来自原 store.ts 构造函数，未改；连续建表语句故函数较长。 */
export function createGovernanceTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS release_approvals(
      app_id TEXT NOT NULL,
      app_version TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      release_digest TEXT NOT NULL,
      state TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(app_id, app_version),
      CHECK(state IN ('ACTIVE','REVOKED'))
    );
    CREATE TABLE IF NOT EXISTS app_default_releases(
      app_id TEXT PRIMARY KEY,
      app_version TEXT NOT NULL,
      release_digest TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_health(
      selection_id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      reason TEXT,
      checked_at TEXT NOT NULL,
      catalog_digest TEXT,
      revision INTEGER NOT NULL,
      CHECK(state IN ('healthy','degraded','unavailable','unknown'))
    );
    CREATE TABLE IF NOT EXISTS delivery_reviews(
      review_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      state TEXT NOT NULL,
      manifest_digest TEXT,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(state IN ('REQUESTED','APPROVED','REJECTED','SUPERSEDED'))
    );
    CREATE TABLE IF NOT EXISTS delivery_packages(
      package_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      state TEXT NOT NULL,
      package_digest TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      version INTEGER,
      CHECK(state IN ('SEALED','DELIVERED','RECEIVED','WITHDRAWN','SUPERSEDED'))
    );
    CREATE TABLE IF NOT EXISTS evaluation_sets(
      evaluation_set_id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      state TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(state IN ('ACTIVE','ARCHIVED'))
    );
    CREATE TABLE IF NOT EXISTS evaluation_runs(
      evaluation_run_id TEXT PRIMARY KEY,
      evaluation_set_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    -- H03-03 项目经验账本：Control 在项目域单写，幂等键 (run_id, input_revision)。
    CREATE TABLE IF NOT EXISTS project_experience_ledgers(
      ledger_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      input_revision TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('OPEN','SEALED','REVIEWED')),
      version INTEGER NOT NULL DEFAULT 1,
      body TEXT NOT NULL,
      created_by TEXT NOT NULL,
      reviewed_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(run_id, input_revision)
    );
    -- H03-03 学习个案：K inbox 去重、分配 token/租约，预算 CAS；
    -- 幂等键 (source_event_id, contributor, projection_version)。
    CREATE TABLE IF NOT EXISTS learning_episodes(
      episode_id TEXT PRIMARY KEY,
      source_event_id TEXT NOT NULL,
      contributor TEXT NOT NULL,
      projection_version TEXT NOT NULL,
      run_id TEXT NOT NULL,
      plugin_id TEXT NOT NULL,
      project_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('PENDING_ANALYSIS','LEASED','PROPOSED','NO_REUSABLE_CONCLUSION','DEAD_LETTER')),
      budget TEXT NOT NULL,
      lease_holder TEXT,
      claim_epoch INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT,
      decision_digest TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(source_event_id, contributor, projection_version)
    );
    CREATE INDEX IF NOT EXISTS ledgers_by_project ON project_experience_ledgers(project_id, status);
    CREATE INDEX IF NOT EXISTS ledgers_by_run ON project_experience_ledgers(run_id);
    CREATE INDEX IF NOT EXISTS episodes_by_project ON learning_episodes(project_id, state);
    CREATE INDEX IF NOT EXISTS episodes_by_state ON learning_episodes(state, expires_at);
    CREATE INDEX IF NOT EXISTS episodes_by_event ON learning_episodes(source_event_id);
  `);
}

/** 原 1232–1239 行的 8 条查询索引；数组里每条是原 store.ts 里的 SQL 字面量，未改。 */
const LOOKUP_INDEX_STATEMENTS = [
  'CREATE INDEX IF NOT EXISTS runs_by_work ON runs(work_id, state)',
  'CREATE INDEX IF NOT EXISTS outbox_due ON outbox_messages(state, next_attempt_at)',
  'CREATE INDEX IF NOT EXISTS outbox_run ON outbox_messages(run_id)',
  'CREATE INDEX IF NOT EXISTS attempts_open ON launch_attempts(state, lease_expires_at)',
  'CREATE INDEX IF NOT EXISTS audit_by_target ON audit_events(target, sequence)',
  'CREATE INDEX IF NOT EXISTS reviews_by_run ON delivery_reviews(run_id, created_at)',
  'CREATE INDEX IF NOT EXISTS packages_by_work ON delivery_packages(work_id, created_at)',
  'CREATE INDEX IF NOT EXISTS eval_runs_by_set ON evaluation_runs(evaluation_set_id, created_at)',
];

/** 原 store.ts 的 8 条查询索引一次建齐（IF NOT EXISTS，幂等）。副作用：可能建索引。 */
export function createLookupIndexes(db: DatabaseSync): void {
  for (const statement of LOOKUP_INDEX_STATEMENTS) db.exec(statement);
}

/** run_read_receipts、run_findings、run_clinical_judgments、model_approvals 与 runs_one_active_per_work
 *  唯一索引。每张表一次 db.exec，语句原文来自原 store.ts 构造函数，未改。 */
export function createReportingTables(db: DatabaseSync): void {
  // KT-0h / 架构 §15：读取事实登记（只留证）。同一 (Run, 工具, 逻辑名, 摘要) 唯一，
  // 重复回执幂等忽略，避免重试放大审计。
  db.exec(`CREATE TABLE IF NOT EXISTS run_read_receipts(
    run_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    logical_name TEXT NOT NULL,
    content_digest TEXT NOT NULL,
    at TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY(run_id, tool, logical_name, content_digest)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS run_findings(
    run_id TEXT NOT NULL,
    finding_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    severity TEXT,
    summary TEXT,
    fields TEXT,
    location TEXT,
    evidence_refs TEXT,
    recommendation TEXT,
    bound_candidate_revision TEXT,
    escalation_level TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY(run_id, finding_key)
  )`);
  // 目标 §6：结构化临床角色输出契约（clinical-role-judgments/1）。同一 Run 只收一份
  // 判断文档（结果收口一次性写入），shape 由 parseClinicalRoleJudgments 封闭校验。
  db.exec(`CREATE TABLE IF NOT EXISTS run_clinical_judgments(
    run_id TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(run_id)
  )`);
  // E2-4 model governance: one approval record per catalog selection, mirroring the
  // release-approval pattern (ACTIVE/REVOKED with revision, body kept as canonical JSON).
  db.exec(`CREATE TABLE IF NOT EXISTS model_approvals(
    selection_id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    state TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(selection_id),
    CHECK(state IN ('ACTIVE','REVOKED'))
  )`);
  // Hard admission rule in addition to the service check: one non-terminal Run per Work.
  // Schema level 6 replaces this index with two partial unique indexes (run-admission-schema.ts);
  // the statement stays so existing databases always reach a deletable v1 layout on the ladder.
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS runs_one_active_per_work ON runs(work_id) WHERE work_id IS NOT NULL AND state IN ('QUEUED','STARTING','RUNNING')",
  );
}

/** 空库到基础 schema 的按序接线：四个建表函数 → 存量补列 → 幂等唯一索引 → 查询索引 → 报表表
 *  → 发现项结构化列（该表在报表表里才建，故排在最后）→ 创建命令幂等表。 */
export function applyBaseSchema(db: DatabaseSync): void {
  createReleaseAndRunTables(db);
  createWorkAndModelTables(db);
  createQueueTables(db);
  createGovernanceTables(db);
  addLegacyColumns(db);
  ensureIdempotencyIndex(db);
  createLookupIndexes(db);
  createReportingTables(db);
  addRunFindingColumns(db);
  ensureIdempotencyRecordsTable(db);
}

/** PLT-13：不可证幂等的命令审计行（message_id 主键）。原建在 command-outbox-store.ts 的懒建处；
 *  这里收进第 10 级建表源，懒建处复用同一常量，语句原文未改。 */
export const COMMAND_OUTBOX_IDEMPOTENCY_UNKNOWNS_DDL = `
    CREATE TABLE IF NOT EXISTS command_outbox_idempotency_unknowns(
      message_id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL,
      reason TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
`;

/** PRJ-07：用户当前项目偏好（actor_id 主键）。原建在 project/activation.ts 的懒建处；
 *  这里收进第 10 级建表源，懒建处复用同一常量，语句原文未改。 */
export const USER_PROJECT_PREFERENCES_DDL = `
    CREATE TABLE IF NOT EXISTS user_project_preferences(
      actor_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      activated_at TEXT NOT NULL
    );
`;

/** 第 10 级：懒建表（PLT-13 幂等 UNKNOWN 审计行、PRJ-07 用户当前项目偏好）的建表源。
 *  两条均为 CREATE TABLE IF NOT EXISTS，重复执行无副作用；懒建处仍按需执行同一常量。 */
export function applyLazyCreatedTables(db: DatabaseSync): void {
  db.exec(COMMAND_OUTBOX_IDEMPOTENCY_UNKNOWNS_DDL);
  db.exec(USER_PROJECT_PREFERENCES_DDL);
}

/** 第 10 级：发布撤回水位（FAL-10）。每条撤回一行；重复撤回由写入口覆盖时刻与原因，
 *  CREATE TABLE IF NOT EXISTS 可重放。第 10 级的幂等块同时给存量 formation_steps 补
 *  credential_ref / budget_json 两列（SCN-07）：applyLevel10 每次打开都会重跑，补齐后逐列跳过。 */
export function applyReleaseWithdrawalSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS release_withdrawals(
      release_id TEXT PRIMARY KEY,
      withdrawn_at TEXT NOT NULL,
      reason TEXT
    )
  `);
  addFormationStepBudgetCredentialColumns(db);
}
