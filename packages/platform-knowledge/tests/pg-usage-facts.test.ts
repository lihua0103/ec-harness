// KNW-13/KNW-05 的 PG 域合同测试：连真实 PostgreSQL（临时库 knwuf_<随机>，测试后 drop）。
// 直接调 src/pg/store/usage-facts.ts 的三个域函数，连接取自 PgKnowledgeStore 下发的 conn 契约，
// 覆盖七类落库、自然键幂等、预算闸阻断/放行与空集查询。夹具全部为合成数据。
// 运行：node scripts/run-tests.mjs tests/pg-usage-facts.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgKnowledgeStore } from '../src/pg/index.ts';
import type { PgKnowledgeConn } from '../src/pg/store/connection.ts';
import { learningBudgetGate, usageFactRecord, usageFactsFor } from '../src/pg/store/usage-facts.ts';
import type { UsageFact, UsageFactKind } from '../src/usage/usage-facts.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
const DATABASE = `knwuf_${randomBytes(4).toString('hex')}`;
const CONNECTION = `postgresql://postgres:123456@127.0.0.1:5432/${DATABASE}`;
const env = { ...process.env, PGPASSWORD: '123456' };

function psql(args: string[]): string {
  const result = spawnSync(PSQL, ['-h', '127.0.0.1', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

function fact(overrides: Partial<UsageFact> = {}): UsageFact {
  return {
    factId: 'fact-1',
    kind: 'RECALLED',
    runId: 'run-1',
    roleId: 'role-1',
    knowledge: { knowledgeId: 'knw-1', revision: 3 },
    artifact: { artifactId: 'art-1', revision: 2 },
    observation: { observed: true, at: '2026-12-11T00:00:00.000Z', evidenceRef: 'ref-1' },
    ...overrides,
  };
}

function count(): number {
  return Number(conn.query('SELECT COUNT(*) AS total FROM knowledge_usage_facts')[0]?.total ?? -1);
}

let store: PgKnowledgeStore;
let conn: PgKnowledgeConn;

test.before(() => {
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`]);
  psql(['-d', 'postgres', '-c', `CREATE DATABASE ${DATABASE}`]);
  psql(['-d', DATABASE, '-f', SCHEMA]);
  store = new PgKnowledgeStore({ connectionString: CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  conn = (store as unknown as { conn: PgKnowledgeConn }).conn;
});

test.after(() => {
  store?.close();
  psql(['-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`]);
});

test('七类事实落库，usageFactsFor 按 Run 读回修订与观测状态', () => {
  const kinds: UsageFactKind[] = [
    'RECALLED',
    'CANDIDATE_SELECTED',
    'CONTEXT_LOADED',
    'CITED',
    'ARTIFACT_ADOPTED',
    'HUMAN_CORRECTED',
    'FINAL_OUTCOME',
  ];
  kinds.forEach((kind, index) => {
    const value = fact({ factId: `seven-${index}`, kind, runId: 'run-seven' });
    assert.equal(usageFactRecord(conn, value), true, `kind ${kind} should be inserted`);
  });
  const read = usageFactsFor(conn, 'run-seven');
  assert.deepEqual(read.map((item) => item.kind).sort(), [...kinds].sort());
  const cited = read.find((item) => item.kind === 'CITED');
  assert.deepEqual(cited?.knowledge, { knowledgeId: 'knw-1', revision: 3 });
  assert.deepEqual(cited?.artifact, { artifactId: 'art-1', revision: 2 });
  assert.deepEqual(cited?.observation, { observed: true, at: '2026-12-11T00:00:00.000Z', evidenceRef: 'ref-1' });

  // 缺观测的事实以 observed=0 落库，读回仍是未知，不伪装成已观测。
  assert.equal(usageFactRecord(conn, fact({ factId: 'seven-unknown', runId: 'run-unknown', observation: { observed: false } })), true);
  assert.deepEqual(usageFactsFor(conn, 'run-unknown')[0]?.observation, { observed: false });
});

test('重复写幂等：同 fact_id 与同自然键都不新增行', () => {
  const before = count();
  assert.equal(usageFactRecord(conn, fact({ factId: 'idem-1', runId: 'run-idem' })), true);
  assert.equal(usageFactRecord(conn, fact({ factId: 'idem-1', runId: 'run-idem' })), false);
  assert.equal(count(), before + 1);
  // 不同 fact_id、同自然键：唯一索引兜底，仍不追加。
  assert.equal(usageFactRecord(conn, fact({ factId: 'idem-2', runId: 'run-idem' })), false);
  assert.equal(count(), before + 1);
  assert.deepEqual(usageFactsFor(conn, 'run-idem').map((item) => item.factId), ['idem-1']);
});

test('预算闸：20% 上限阻断、归还后放行，快照口径与 SQLite 一致', () => {
  const gate = learningBudgetGate(conn, { scopeId: 'tenant|region|plugin', totalCases: 10, now: () => '2026-12-11T00:00:00.000Z' });
  assert.deepEqual(gate.snapshot(), {
    scopeId: 'tenant|region|plugin',
    totalCases: 10,
    succeededCases: 0,
    capPct: 20,
    maxSucceededCases: 2,
    updatedAt: '2026-12-11T00:00:00.000Z',
  });
  assert.equal(gate.tryReserveSucceeded(), true);
  assert.equal(gate.tryReserveSucceeded(), true);
  assert.equal(gate.tryReserveSucceeded(), false, '超出 20% 上限应阻断');
  assert.equal(gate.snapshot().succeededCases, 2);
  gate.releaseSucceeded();
  assert.equal(gate.tryReserveSucceeded(), true);
  assert.equal(gate.snapshot().succeededCases, 2);

  // 重复打开不覆盖已有预算行。
  const reopened = learningBudgetGate(conn, { scopeId: 'tenant|region|plugin', totalCases: 999 });
  assert.equal(reopened.snapshot().totalCases, 10);
  assert.equal(reopened.snapshot().capPct, 20);
});

test('空集查询返回空数组；空白 Run ID 拒绝', () => {
  assert.deepEqual(usageFactsFor(conn, 'run-absent'), []);
  assert.throws(() => usageFactsFor(conn, '  '), /USAGE_FACT_INVALID/);
});
