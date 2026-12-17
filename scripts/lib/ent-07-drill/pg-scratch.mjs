// ENT-07 演练 PG 临时库：照 scripts/lib/trn-05-real/pg-scratch.mjs 同一套做法，只改库名前缀
// （ent07d_ / ent07dk_，清理核查按 ent07d% 查残留）与导出函数名。12 张补表 SQL 逐字取自
// trn-05 版本（2026-12-13 核对清单一致），identity.sql + schema-ladder.sql 覆盖 usage_reports
// 与 integration_connectors（pg/schema-ladder.sql:818 / :1383）。连接串只经调用方写进服务子进程
// 环境变量，不打印、不落盘。本模块不改任何现有文件。
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
createRequire(join(REPO, 'packages', 'platform-control', 'package.json'))('tsx/esm/api').register()
const { PgConnection } = await import(
  pathToFileURL(join(REPO, 'packages', 'platform-control', 'src', 'pg', 'pg-connection.ts')).href,
)

const HOST = process.env.PG_TEST_HOST ?? 'localhost'
const PORT = process.env.PG_TEST_PORT ?? '5432'
const USER = process.env.PG_TEST_USER ?? 'postgres'
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456'
const PG_DIR = join(REPO, 'packages', 'platform-control', 'pg')
const KNOWLEDGE_PG_DIR = join(REPO, 'packages', 'platform-knowledge', 'pg')

const adminUrl = (database) => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`

// 与 trn-05-real/pg-scratch.mjs 的 MISSING_TABLES_SQL 逐字一致（契约说明见该文件头）。
const MISSING_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS asset_impact_actions(
  asset_id TEXT NOT NULL,
  impact_ref TEXT NOT NULL,
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  disposition TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(asset_id, impact_ref)
);
CREATE TABLE IF NOT EXISTS autonomy_relaxations(
  package_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  action TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  CHECK(state IN ('PENDING','CONFIRMED','REJECTED'))
);
CREATE TABLE IF NOT EXISTS consult_conclusions(
  run_id TEXT PRIMARY KEY,
  formation_id TEXT,
  step_id TEXT,
  body TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deadlock_arbitrations(
  arbitration_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  ruled_key TEXT NOT NULL,
  verdict TEXT NOT NULL,
  evidence_refs TEXT NOT NULL,
  remaining TEXT NOT NULL,
  ruled_by TEXT NOT NULL,
  ruled_at TEXT NOT NULL,
  CHECK(verdict IN ('producer','reviewer'))
);
CREATE TABLE IF NOT EXISTS defect_patterns(
  pattern_id TEXT PRIMARY KEY,
  finding_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  owner_role_id TEXT NOT NULL,
  source_run_id TEXT NOT NULL,
  occurrences INTEGER NOT NULL,
  state TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  proposed_at TEXT NOT NULL,
  verified_by TEXT,
  verified_at TEXT,
  note TEXT,
  CHECK(state IN ('CANDIDATE','VERIFIED','REJECTED'))
);
CREATE TABLE IF NOT EXISTS project_profile_center_bindings(
  project_id TEXT NOT NULL,
  center_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  bound_by TEXT NOT NULL,
  bound_at TEXT NOT NULL,
  PRIMARY KEY(project_id, center_id)
);
CREATE TABLE IF NOT EXISTS relay_handoffs(
  handoff_id TEXT PRIMARY KEY,
  formation_id TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  from_app_id TEXT NOT NULL,
  to_app_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  registration_key TEXT NOT NULL,
  accepted INTEGER NOT NULL,
  note TEXT,
  at TEXT NOT NULL,
  CHECK(accepted IN (0,1))
);
CREATE TABLE IF NOT EXISTS restore_drills(
  drill_id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  executed_at TEXT NOT NULL,
  steps INTEGER NOT NULL,
  passed INTEGER NOT NULL,
  evidence_ref TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS revision_verifications(
  verification_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  finding_keys TEXT NOT NULL,
  original_ref TEXT NOT NULL,
  original_digest TEXT NOT NULL,
  revised_ref TEXT NOT NULL,
  revised_digest TEXT NOT NULL,
  change_note TEXT NOT NULL,
  changed_lines INTEGER NOT NULL,
  verified_by TEXT NOT NULL,
  verified_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS run_context_summaries(
  run_id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_budget_extensions(
  extension_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  field TEXT NOT NULL,
  previous INTEGER NOT NULL,
  next INTEGER NOT NULL,
  reason TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  CHECK(field IN ('maxSteps','maxTokens','maxDurationMs'))
);
CREATE TABLE IF NOT EXISTS work_cancellations(
  work_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  cancelled_by TEXT NOT NULL,
  cancelled_at TEXT NOT NULL,
  run_ids TEXT NOT NULL,
  unsettled TEXT NOT NULL
);
`

/** psql 元命令（\encoding）不是 SQL，驱动执行前逐行剔除。 */
const stripMeta = (path) =>
  readFileSync(path, 'utf8').split('\n').filter((line) => line.trimStart().charCodeAt(0) !== 92).join('\n')

const adminExec = (sql) => {
  const client = new PgConnection(adminUrl('postgres'))
  try { client.exec(sql) } finally { client.close() }
}

// 契约：建一次性控制存储库 ent07d_<8位hex>：force 重建、套 identity.sql + schema-ladder.sql
// + 12 张补表。失败抛错（含 PG 不可达）；连接串只在返回值里。
export async function createEnt07ControlDb() {
  const db = `ent07d_${randomBytes(4).toString('hex')}`
  adminExec(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`)
  adminExec(`CREATE DATABASE ${db}`)
  const conn = new PgConnection(adminUrl(db))
  try {
    conn.exec(stripMeta(join(PG_DIR, 'identity.sql')))
    conn.exec(stripMeta(join(PG_DIR, 'schema-ladder.sql')))
    conn.exec(MISSING_TABLES_SQL)
  } finally {
    conn.close()
  }
  return { db, dbUrl: adminUrl(db) }
}

// 契约：建一次性知识快照库 ent07dk_<8位hex> 并套 knowledge-schema.sql（控制面把
// KNOWLEDGE_PG_URL 缺省回退到控制库，独立库才不把知识表混进控制库）。连接串只在返回值里。
export async function createEnt07KnowledgeDb() {
  const db = `ent07dk_${randomBytes(4).toString('hex')}`
  adminExec(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`)
  adminExec(`CREATE DATABASE ${db}`)
  const conn = new PgConnection(adminUrl(db))
  try {
    conn.exec(stripMeta(join(KNOWLEDGE_PG_DIR, 'knowledge-schema.sql')))
  } finally {
    conn.close()
  }
  return { db, dbUrl: adminUrl(db) }
}

// 契约：删一次性库（FORCE 断开残留连接）；失败不抛——收尾清理不掩盖主结论，验收另有查询兜底。
export function dropEnt07Db(db) {
  if (!db) return
  try { adminExec(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`) } catch { /* 残留由残留核查暴露 */ }
}

// 契约：只读核查——返回 pg_database 里 datname LIKE 'ent07d%' 的库名清单（收尾后应为 0 行）。
export function listEnt07dDatabases() {
  const conn = new PgConnection(adminUrl('postgres'))
  try {
    return conn.prepare(`SELECT datname FROM pg_database WHERE datname LIKE 'ent07d%'`).all()
      .map((row) => row.datname)
  } finally {
    conn.close()
  }
}
