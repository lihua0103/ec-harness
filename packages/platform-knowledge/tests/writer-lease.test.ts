// KNW-WR-02：写者租约与交接合同测试（真实 PostgreSQL，统一建库入口 createFixtureDatabase 建 ecpknw_ 族临时库）。
// 覆盖：首实例在空表上取 1 代租约并写 acquired 交接；关闭时释放并写 released 交接；
// 后实例在已释放行上接管（epoch+1）并写 acquired 交接。表由 schema-ladder.sql 建出，按部署顺序应用。
// 运行（包目录内）：node scripts/run-tests.mjs tests/writer-lease.test.ts
import test from 'node:test';
import { isolatedPgTarget, testPgUrl } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgKnowledgeStore } from '../src/pg/index.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 隔离实例标记：集中校验包装器注入的真实 PG 配置（绝不回落硬编码 PSQL 路径/缺省口令）。
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const IDENTITY = join(PACKAGE_ROOT, 'pg', 'identity.sql');
const LADDER = join(PACKAGE_ROOT, 'pg', 'schema-ladder.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
// 统一建库入口建库（before 里判隔离 env 后调用）：库名 ecpknw_ 族随机，记账延迟删库在入口内完成。
let DATABASE: string;
const env = { ...process.env };

function psql(args: string[]): string {
  if (!PG) throw new Error(SKIP_REASON);
  const result = spawnSync(PG.psqlBin, ['-v', 'ON_ERROR_STOP=1', ...args], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

/** 只读核对：-tA -F 制表符输出按行、行内按制表符切分（Windows 下剥 CRLF 的 \r）。 */
function rows(sql: string): string[][] {
  const out = psql(['-d', DATABASE, '-tA', '-F', '\t', '-c', sql]);
  return out.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.length > 0).map((line) => line.split('\t'));
}

test.before(() => {
  if (!PG_READY) return;
  // 统一建库入口建库 + 记账延迟删库（运行期零 DROP）；identity/ladder 首行是 \encoding 元命令，
  // 三个 SQL 仍按原口径走 psql -f 灌库。
  ({ database: DATABASE } = createFixtureDatabase({ prefix: 'ecpknw_' }));
  psql(['-d', testPgUrl(DATABASE), '-f', SCHEMA]);
  psql(['-d', testPgUrl(DATABASE), '-f', IDENTITY]);
  psql(['-d', testPgUrl(DATABASE), '-f', LADDER]);
});

test('store 取租约、关闭释放、后实例接管 epoch+1 并留下交接记录', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const connection = testPgUrl(DATABASE);
  const first = new PgKnowledgeStore({ connectionString: connection, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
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

  const second = new PgKnowledgeStore({ connectionString: connection, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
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
