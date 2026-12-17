/** PostgreSQL backup/restore contract tests: isolated per-run PostgreSQL, unique random databases only.
 *
 *  Every database is named `ecctlx_bk_<random>` (source), `ecctlx_bk_<random>_r` (restore target) and created
 *  through the unified entry createFixtureDatabase (deferred-drop bookkeeping included, no runtime DROP),
 *  so the tests never touch a shared database. Covers the drill's contract:
 *  backup → verify → tamper one byte → verify refuses → restore to a fresh database → the content
 *  digest recorded at backup time equals the digest recomputed from the restored database.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { createFixtureDatabase } from './pg-fixture.js';
import { backupControlStore, restoreBackup, verifyBackup } from '../src/backup.js';
import { pgContentDigest } from '../src/backup-pg.js';
import { PlatformError } from '../src/registry.js';

// 任何连接前先过隔离守卫：缺本轮标志或不一致在模块加载时直接抛错，绝不回落连共享/普通 PG。
const pg = requireIsolatedPg();
const connectionString = (database: string): string => {
  const url = new URL(pg.url);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
};

const suffix = randomBytes(4).toString('hex');
const SOURCE_DB = `ecctlx_bk_${suffix}`;
const TARGET_DB = `ecctlx_bk_${suffix}_r`;
const SOURCE_URL = connectionString(SOURCE_DB);
const TARGET_URL = connectionString(TARGET_DB);

let root: string;

before(() => {
  createFixtureDatabase({ prefix: 'bk', name: SOURCE_DB });
  createFixtureDatabase({ prefix: 'bk', name: TARGET_DB });
  const seed = new PgConnection(SOURCE_URL);
  try {
    seed.exec('CREATE TABLE items (id integer PRIMARY KEY, name text NOT NULL)');
    seed.exec("INSERT INTO items (id, name) VALUES (1,'alpha'),(2,'beta'),(3,'gamma')");
    seed.exec('CREATE TABLE notes (id integer PRIMARY KEY, body text)');
    seed.exec("INSERT INTO notes (id, body) VALUES (1,'第一条'),(2,'second')");
  } finally {
    seed.close();
  }
  root = mkdtempSync(join(tmpdir(), 'pg-backup-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('PG：备份 → 校验 → 篡改一字节被拒绝 → 恢复到新库 → 内容摘要一致', async () => {
  const backupDir = join(root, 'backup');
  const artifactsRoot = join(root, 'artifacts');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(artifactsRoot, { recursive: true });
  writeFileSync(join(artifactsRoot, 'sealed.txt'), 'sealed bytes');

  const sourceDigest = pgContentDigest(SOURCE_URL);
  const backup = await backupControlStore({ storePath: SOURCE_URL, artifactsRoot, outDir: backupDir });

  // 清单形状：v1 + engine/pg 段；store.digest 是归档**字节**摘要（用于篡改检测）。
  assert.equal(backup.manifest.format, 'platform-control-backup/v1');
  assert.equal(backup.manifest.engine, 'postgresql');
  assert.equal(backup.manifest.pg?.format, 'pg_dump-custom');
  assert.equal(backup.manifest.pg?.contentDigest, sourceDigest);
  assert.match(backup.manifest.store.digest, /^[a-f0-9]{64}$/);
  assert.equal(backup.manifest.store.file, 'control.pgdump');
  assert.equal(backup.manifest.artifacts?.files, 1);

  const verified = await verifyBackup(backupDir);
  assert.deepEqual(verified.problems, []);
  assert.equal(verified.ok, true);

  // 篡改归档一个字节 → 字节摘要不匹配，校验拒绝。
  const archivePath = join(backupDir, backup.manifest.store.file);
  const bytes = readFileSync(archivePath);
  const at = Math.floor(bytes.length / 2);
  bytes[at] = bytes[at]! ^ 0xff;
  writeFileSync(archivePath, bytes);
  const tampered = await verifyBackup(backupDir);
  assert.equal(tampered.ok, false);
  assert.ok(tampered.problems.includes('STORE_DIGEST_MISMATCH'), `problems=${tampered.problems.join(',')}`);

  // 被篡改的备份恢复被阻止，目标库内容不变（这里目标库为空，重放根本没发生）。
  await assert.rejects(
    restoreBackup({ backupDir, targetStorePath: TARGET_URL }),
    (error: unknown) => error instanceof PlatformError && error.code === 'BACKUP_VERIFY_FAILED',
  );

  // 还原干净备份后恢复：内容摘要与备份时点一致（字节摘要不同也照样成立）。
  const cleanDir = join(root, 'backup-clean');
  const clean = await backupControlStore({ storePath: SOURCE_URL, artifactsRoot, outDir: cleanDir });
  const restored = await restoreBackup({
    backupDir: cleanDir,
    targetStorePath: TARGET_URL,
    targetArtifactsRoot: join(root, 'restored-artifacts'),
  });
  assert.equal(restored.ok, true);
  assert.equal(pgContentDigest(TARGET_URL), clean.manifest.pg?.contentDigest);

  const target = new PgConnection(TARGET_URL);
  try {
    const rows = target.prepare('SELECT id, name FROM items ORDER BY id').all() as Array<{ id: number; name: string }>;
    assert.deepEqual(rows.map((row) => [row.id, row.name]), [[1, 'alpha'], [2, 'beta'], [3, 'gamma']]);
    const notes = target.prepare('SELECT id, body FROM notes ORDER BY id').all() as Array<{ id: number; body: string }>;
    assert.deepEqual(notes.map((row) => [row.id, row.body]), [[1, '第一条'], [2, 'second']]);
  } finally {
    target.close();
  }
  assert.equal(readFileSync(join(root, 'restored-artifacts', 'sealed.txt'), 'utf8'), 'sealed bytes');
});

test('PG：空库不是备份——没有表就拒绝（BACKUP_SOURCE_NOT_A_DATABASE）', async () => {
  const emptyDb = `ecctlx_bk_${suffix}_e`;
  createFixtureDatabase({ prefix: 'bk', name: emptyDb });
  await assert.rejects(
    backupControlStore({ storePath: connectionString(emptyDb), outDir: join(root, 'backup-empty') }),
    (error: unknown) => error instanceof PlatformError && error.code === 'BACKUP_SOURCE_NOT_A_DATABASE',
  );
});

test('PG：知识库与主库同库型才允许同批备份（混用引擎拒绝）', async () => {
  const sqlitePath = join(root, 'knowledge.sqlite');
  writeFileSync(sqlitePath, 'not a database');
  await assert.rejects(
    backupControlStore({ storePath: SOURCE_URL, knowledgeStorePath: sqlitePath, outDir: join(root, 'backup-mixed') }),
    (error: unknown) => error instanceof PlatformError && error.code === 'BACKUP_ENGINE_MISMATCH',
  );
});

test('PG：知识库同批备份 → 校验 → 恢复到新库，内容摘要一致', async () => {
  const knowledgeDb = `ecctlx_bk_${suffix}_k`;
  const knowledgeTargetDb = `ecctlx_bk_${suffix}_kr`;
  createFixtureDatabase({ prefix: 'bk', name: knowledgeDb });
  createFixtureDatabase({ prefix: 'bk', name: knowledgeTargetDb });
  const knowledgeUrl = connectionString(knowledgeDb);
  const seed = new PgConnection(knowledgeUrl);
  try {
    seed.exec('CREATE TABLE templates (id integer PRIMARY KEY, sha text NOT NULL)');
    seed.exec("INSERT INTO templates (id, sha) VALUES (1,'aa'),(2,'bb')");
  } finally {
    seed.close();
  }
  const backupDir = join(root, 'backup-knowledge');
  const backup = await backupControlStore({ storePath: SOURCE_URL, knowledgeStorePath: knowledgeUrl, outDir: backupDir });
  assert.equal(backup.manifest.knowledge?.file, 'knowledge.pgdump');
  assert.match(String(backup.manifest.pg?.knowledgeContentDigest), /^[a-f0-9]{64}$/);
  assert.deepEqual((await verifyBackup(backupDir)).problems, []);

  const targetUrl = connectionString(knowledgeTargetDb);
  const restored = await restoreBackup({ backupDir, targetStorePath: TARGET_URL, targetKnowledgePath: targetUrl });
  assert.equal(restored.ok, true);
  assert.equal(pgContentDigest(targetUrl), backup.manifest.pg?.knowledgeContentDigest);
});
