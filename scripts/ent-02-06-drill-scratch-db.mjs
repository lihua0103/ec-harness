// ENT-02/ENT-06 切换演练的临时库生命周期：建库（ent0206_<8位hex>）、套 identity + schema-ladder、删库。
// 只连 postgres 管理库做建删与核查；凭据走 PG_TEST_* 环境变量（带默认值，与合同测试同一套）。
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
createRequire(join(REPO, 'packages', 'platform-control', 'package.json'))('tsx/esm/api').register();
const { PgConnection } = await import(
  pathToFileURL(join(REPO, 'packages', 'platform-control', 'src', 'pg', 'pg-connection.ts')).href,
);

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const PG_DIR = join(REPO, 'packages', 'platform-control', 'pg');

const adminUrl = (database) => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;

/** psql 元命令（\encoding）不是 SQL，驱动执行前逐行剔除。 */
const stripMeta = (path) =>
  readFileSync(path, 'utf8').split('\n').filter((line) => line.trimStart().charCodeAt(0) !== 92).join('\n');

const admin = (sql) => {
  const client = new PgConnection(adminUrl('postgres'));
  try { client.exec(sql); } finally { client.close(); }
};

/** 建一个一次性演练库并套上 identity + 第 11 级阶梯 schema；返回库名与连接串。 */
export function createScratchDb() {
  const db = `ent0206_${randomBytes(4).toString('hex')}`;
  admin(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  admin(`CREATE DATABASE ${db}`);
  const conn = new PgConnection(adminUrl(db));
  try {
    conn.exec(stripMeta(join(PG_DIR, 'identity.sql')));
    conn.exec(stripMeta(join(PG_DIR, 'schema-ladder.sql')));
  } finally {
    conn.close();
  }
  return { db, dbUrl: adminUrl(db) };
}

/** 删一次性演练库（FORCE 断开残留连接）；失败不抛——结束清理不掩盖演练结论，验收另有查询兜底。 */
export function dropScratchDb(db) {
  if (!db) return;
  try { admin(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); } catch { /* 验收查询会核查残留 */ }
}

/** 只读查询：管理库或临时库上的核查语句（残留临时库、writer_lease/handoff、version()）。 */
export function adminQuery(database, sql, ...params) {
  const conn = new PgConnection(adminUrl(database));
  try { return conn.prepare(sql).all(...params); } finally { conn.close(); }
}
