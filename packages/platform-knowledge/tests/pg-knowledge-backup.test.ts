// PgKnowledgeStore.backup 合同测试：连真实 PostgreSQL（临时库 knwbk_<随机>，测完删除）。
// 覆盖：文件目标 → custom 归档、目录目标 → directory 归档；两者都用 pg_restore --list 校验含 TABLE DATA。
// 夹具为合成数据。运行：node scripts/run-tests.mjs tests/pg-knowledge-backup.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgKnowledgeStore } from '../src/pg/index.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const PG_RESTORE = 'C:/Program Files/PostgreSQL/18/bin/pg_restore.exe';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
const DATABASE = `knwbk_${process.pid}_${Date.now().toString(36)}`;
const CONNECTION = `postgresql://postgres:123456@127.0.0.1:5432/${DATABASE}`;
const env = { ...process.env, PGPASSWORD: '123456' };

function psql(args: string[]): string {
  const result = spawnSync(PSQL, ['-h', '127.0.0.1', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

function dropDatabase(): void {
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`]);
}

function draft(knowledgeId: string) {
  return {
    knowledgeId,
    scope: 'shared',
    kind: 'technical_method',
    title: `${knowledgeId} 标题`,
    problemSignal: '问题信号',
    cause: '原因',
    method: '方法',
    scenarios: ['场景A'],
    edc: ['EDC-A'],
    topics: ['主题A'],
    preconditions: [],
    notApplicable: [],
    counterexamples: [],
    sources: [],
  };
}

test('KA16: backup 生成可读的 pg_dump 归档（文件 custom / 目录 directory）', () => {
  const root = mkdtempSync(join(tmpdir(), 'knwbk-'));
  let store: PgKnowledgeStore | undefined;
  try {
    psql(['-d', 'postgres', '-c', `CREATE DATABASE ${DATABASE}`]);
    psql(['-d', DATABASE, '-f', SCHEMA]);
    store = new PgKnowledgeStore({ connectionString: CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
    store.insert(draft('knwbk-basic'), 0);

    const archive = join(root, 'knowledge.pgdump');
    store.backup(archive);
    assert.ok(statSync(archive).size > 0, 'custom archive is empty');
    const customList = spawnSync(PG_RESTORE, ['--list', archive], { env, encoding: 'utf8' });
    assert.equal(customList.status, 0, customList.stderr);
    assert.match(customList.stdout, /TABLE DATA/);

    const directory = join(root, 'knowledge.dir');
    mkdirSync(directory);
    store.backup(directory);
    assert.ok(statSync(join(directory, 'toc.dat')).size > 0, 'directory archive has no toc.dat');
    const directoryList = spawnSync(PG_RESTORE, ['--list', directory], { env, encoding: 'utf8' });
    assert.equal(directoryList.status, 0, directoryList.stderr);
    assert.match(directoryList.stdout, /TABLE DATA/);
  } finally {
    store?.close();
    dropDatabase();
    rmSync(root, { recursive: true, force: true });
  }
});
