// KNW-WR-02：写者租约与交接合同测试（真实 PostgreSQL，临时库 knwlease_<随机>，测试后 drop）。
// 覆盖：首实例在空表上取 1 代租约并写 acquired 交接；关闭时释放并写 released 交接；
// 后实例在已释放行上接管（epoch+1）并写 acquired 交接。表由 schema-ladder.sql 建出，按部署顺序应用。
// 运行（包目录内）：node scripts/run-tests.mjs tests/writer-lease.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgKnowledgeStore } from '../src/pg/index.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const IDENTITY = join(PACKAGE_ROOT, 'pg', 'identity.sql');
const LADDER = join(PACKAGE_ROOT, 'pg', 'schema-ladder.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
const DATABASE = `knwlease_${randomBytes(4).toString('hex')}`;
const CONNECTION = `postgresql://postgres:123456@127.0.0.1:5432/${DATABASE}`;
const env = { ...process.env, PGPASSWORD: '123456' };

function psql(args: string[]): string {
  const result = spawnSync(PSQL, ['-h', '127.0.0.1', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

/** 只读核对：-tA -F 制表符输出按行、行内按制表符切分（Windows 下剥 CRLF 的 \r）。 */
function rows(sql: string): string[][] {
  const out = psql(['-d', DATABASE, '-tA', '-F', '\t', '-c', sql]);
  return out.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.length > 0).map((line) => line.split('\t'));
}

test.before(() => {
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`]);
  psql(['-d', 'postgres', '-c', `CREATE DATABASE ${DATABASE}`]);
  psql(['-d', DATABASE, '-f', SCHEMA]);
  psql(['-d', DATABASE, '-f', IDENTITY]);
  psql(['-d', DATABASE, '-f', LADDER]);
});

test.after(() => {
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`]);
});

test('store 取租约、关闭释放、后实例接管 epoch+1 并留下交接记录', () => {
  const first = new PgKnowledgeStore({ connectionString: CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  try {
    first.event('kn-lease', 1, 'insert', {});
  } finally {
    first.close();
  }
  const afterFirst = rows('SELECT owner, epoch, released_at FROM writer_lease');
  assert.equal(afterFirst.length, 1, 'writer_lease 应只有 1 行');
  assert.equal(afterFirst[0][1], '1', '首实例 epoch 应为 1');
  assert.notEqual(afterFirst[0][2], '', '首实例关闭后应写 released_at');
  const firstOwner = afterFirst[0][0];

  const second = new PgKnowledgeStore({ connectionString: CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  try {
    second.event('kn-lease', 2, 'insert', {});
  } finally {
    second.close();
  }
  const leaseRows = rows('SELECT owner, epoch FROM writer_lease');
  assert.equal(leaseRows.length, 1, 'writer_lease 应仍只有 1 行');
  assert.equal(leaseRows[0][1], '2', '接管后 epoch 应为 2');
  assert.notEqual(leaseRows[0][0], firstOwner, '接管后 owner 应换成后实例');

  const handoffs = rows('SELECT from_owner, to_owner, epoch, reason FROM writer_handoffs ORDER BY sequence');
  assert.ok(handoffs.length >= 3, `writer_handoffs 至少 3 条，实际 ${handoffs.length}`);
  assert.equal(handoffs[0][3], 'acquired', '首条应为首实例的 acquired');
  assert.equal(handoffs[0][2], '1', '首条交接 epoch 应为 1');
  assert.ok(handoffs.some((row) => row[3] === 'released'), '应有 released 交接');
  const takeover = handoffs.find((row) => row[3] === 'acquired' && row[2] === '2');
  assert.ok(takeover !== undefined, '应有后实例 epoch=2 的 acquired 交接');
  assert.equal(takeover[0], firstOwner, '接管交接的 from_owner 应为前一持有者');
});
