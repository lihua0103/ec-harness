// ISO-02 试点演练的临时库生命周期：建控制面库（iso02_<8位hex>）与知识库（iso02k_<8位hex>）、
// 查 isolation_evidence、删库。管理员连接凭据走 PG_TEST_* 环境变量（带默认值，与 ENT-02/06
// 演练同一套）；建删库只连 postgres 管理库。pg 依赖从 platform-control 的 node_modules 引入
// （scripts 目录没有自己的 package.json），先例见 scripts/ent-02-06-drill-scratch-db.mjs。
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const requirePg = createRequire(join(REPO, 'packages', 'platform-control', 'package.json'));
const { Client } = requirePg('pg');
// 知识库 schema：控制面把 KNOWLEDGE_PG_URL 指向的库当知识库，必须预套 schema，否则
// PgKnowledgeStore 首查即 42P01（knowledge_audit_meta 不存在）。先例见
// scripts/lib/trn-05-real/pg-scratch.mjs createKnowledgeScratchDb（只套 knowledge-schema.sql）。
const KNOWLEDGE_SCHEMA_PATH = join(REPO, 'packages', 'platform-knowledge', 'pg', 'knowledge-schema.sql');
// 控制面库 schema：PG 模式下控制面存储不自建全部业务表（r4 实测 bare 库启动后 fault_catalog
// 种子与 isolation_evidence 均报 42P01），按 trn-05 先例预套 identity.sql + schema-ladder.sql
//（fault_catalog、isolation_evidence 都在 ladder 里）。
const CONTROL_PG_DIR = join(REPO, 'packages', 'platform-control', 'pg');

// 契约：adminConfig() → pg 连接配置对象，读 PG_TEST_HOST/PORT/USER/PASSWORD，缺省
// localhost:5432/postgres/123456，库固定 postgres（管理库）。
export function adminConfig() {
  return {
    host: process.env.PG_TEST_HOST ?? 'localhost',
    port: Number(process.env.PG_TEST_PORT ?? '5432'),
    user: process.env.PG_TEST_USER ?? 'postgres',
    password: process.env.PG_TEST_PASSWORD ?? '123456',
    database: 'postgres',
  };
}

// 契约：scratchDbNames(rand?) → { control, knowledge }，8 位 hex 随机后缀避免撞名。
export function scratchDbNames(rand = randomBytes) {
  const suffix = rand(4).toString('hex');
  return { control: `iso02_${suffix}`, knowledge: `iso02k_${suffix}` };
}

/** 建库/删库语句里的库名只允许本脚本自己生成的标识符，防注入。 */
const assertGeneratedName = (name) => {
  if (!/^iso02k?_[0-9a-f]{8}$/.test(name)) throw new Error(`临时库名不合法：${name}`);
};

// 契约：withAdmin(sql) → 用管理员连接执行一条 SQL（CREATE/DROP DATABASE 不能在事务里跑，
// 用自动提交的普通查询），执行完立即断开。库名由 assertGeneratedName 把关。
export async function withAdmin(sql) {
  const client = new Client(adminConfig());
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

/** 契约：createScratchDb(name) → 重建一个空的临时库（先 FORCE 删再建，幂等）。 */
export async function createScratchDb(name) {
  assertGeneratedName(name);
  await withAdmin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await withAdmin(`CREATE DATABASE ${name}`);
}

// 契约：applyControlSchema(dbName) → 套 identity.sql + schema-ladder.sql（trn-05 同款顺序）。
export async function applyControlSchema(dbName) {
  assertGeneratedName(dbName);
  const client = new Client({ ...adminConfig(), database: dbName });
  await client.connect();
  try {
    await client.query(stripMeta(join(CONTROL_PG_DIR, 'identity.sql')));
    await client.query(stripMeta(join(CONTROL_PG_DIR, 'schema-ladder.sql')));
  } finally {
    await client.end();
  }
}

/** psql 元命令（\encoding 等）不是 SQL，驱动执行前逐行剔除（先例同 ent-02-06 / trn-05）。 */
const stripMeta = (path) =>
  readFileSync(path, 'utf8').split('\n').filter((line) => line.trimStart().charCodeAt(0) !== 92).join('\n');

// 契约：applyKnowledgeSchema(dbName) → 给临时库套 packages/platform-knowledge/pg/knowledge-schema.sql
// （先剔除 psql 元命令）。控制面指向该库时 PgKnowledgeStore 才能首查不炸。
export async function applyKnowledgeSchema(dbName) {
  assertGeneratedName(dbName);
  const client = new Client({ ...adminConfig(), database: dbName });
  await client.connect();
  try {
    await client.query(stripMeta(KNOWLEDGE_SCHEMA_PATH));
  } finally {
    await client.end();
  }
}

/** 契约：dropScratchDb(name) → FORCE 删临时库；不存在视同已删，不抛错（收尾幂等）。 */
export async function dropScratchDb(name) {
  assertGeneratedName(name);
  await withAdmin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

// 契约：queryEvidenceRows(dbName) → SELECT evidence_name, ok, evidence, measured_at FROM
// isolation_evidence ORDER BY evidence_name 的全部行（数组，空表给空数组）。
export async function queryEvidenceRows(dbName) {
  assertGeneratedName(dbName);
  const client = new Client({ ...adminConfig(), database: dbName });
  await client.connect();
  try {
    const result = await client.query(
      'SELECT evidence_name, ok, evidence, measured_at FROM isolation_evidence ORDER BY evidence_name',
    );
    return result.rows;
  } finally {
    await client.end();
  }
}

/** 契约：controlDbUrl(name) → 控制面（与知识库回退共用）的连接串，只进环境变量不打印。 */
export function controlDbUrl(name) {
  const { host, port, user, password } = adminConfig();
  return `postgresql://${user}:${password}@${host}:${port}/${name}`;
}
