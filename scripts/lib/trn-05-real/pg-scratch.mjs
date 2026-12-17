// TRN-05 控制面 PG 临时库：部署模式装配按产品口径要求 PG 控制存储（CONTROL_STORE_PG_REQUIRED），
// 这里照 ENT-02/06 演练同一套做法建一次性库 trn05_<8位hex> 并套 identity + schema-ladder，
// 连接串只经调用方写入进程环境变量（EC_CLINICAL_PG_URL）传给控制面子进程，不打印、不落盘。
// 复用口径：照 scripts/ent-02-06-drill-scratch-db.mjs 的模式只 import 产品 PgConnection（tsx 注册），
// 本模块不改任何现有文件。凭据走 PG_TEST_* 环境变量（带默认值，与合同测试同一套）。
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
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

// 契约：PG 阶梯（schema-ladder.sql，v1..v11）与 src 里 12 张后加表的差额补齐。逐字取自
// packages/platform-control/src 各 ensure 模块的 CREATE TABLE IF NOT EXISTS（TEXT/INTEGER/CHECK IN
// 与 PRIMARY KEY 语法 PG 全兼容）；CONTROL_SCHEMA_VERSION 与 control-schema.sql 均未覆盖它们
// （2026-12-13 核对：asset_impact_actions / autonomy_relaxations / consult_conclusions /
// deadlock_arbitrations / defect_patterns / project_profile_center_bindings / relay_handoffs /
// restore_drills / revision_verifications / run_context_summaries / work_budget_extensions /
// work_cancellations）。只补探针要用到的本方临时库，不改任何现有文件。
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

// 契约：建一次性控制存储库 trn05_<8位hex>：force 重建、套 identity.sql + schema-ladder.sql。
// 失败抛错（含 PG 不可达），由调用方终止本轮；连接串只在返回值里，调用方负责只进环境变量。
export async function createControlScratchDb() {
  const db = `trn05_${randomBytes(4).toString('hex')}`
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

// 契约：删一次性库（FORCE 断开残留连接）；失败不抛——收尾清理不掩盖主结论，验收另有查询兜底。
// 调试例外：TRN05_KEEP_DB=1 时跳过删除（诊断 PG 报错现场用；残留由残留核查暴露，验收前必须清掉）。
export function dropControlScratchDb(db) {
  if (!db) return
  if (process.env.TRN05_KEEP_DB === '1') return
  try { adminExec(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`) } catch { /* 残留由残留核查暴露 */ }
}

// 契约：建一次性知识快照库 trn05k_<8位hex> 并套 packages/platform-knowledge/pg/knowledge-schema.sql。
// 控制面把 EC_CLINICAL_PG_URL 同时当知识库回退（bootstrap.ts resolveKnowledgePgUrl），必须给它一个
// 带知识 schema 的独立库，否则 PgKnowledgeStore 首查即 42P01（表不存在）。连接串只进环境变量。
export async function createKnowledgeScratchDb() {
  const db = `trn05k_${randomBytes(4).toString('hex')}`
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

// 契约：只读核查——返回 pg_database 里 datname LIKE 'trn05%' 的行（残留应为 0 行）。
export function countTrn05Databases() {
  const conn = new PgConnection(adminUrl('postgres'))
  try {
    return conn.prepare(`SELECT datname FROM pg_database WHERE datname LIKE 'trn05%'`).all().length
  } finally {
    conn.close()
  }
}
