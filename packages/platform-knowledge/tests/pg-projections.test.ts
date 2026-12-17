// 投影台账域（R5）合同测试：连真实 PostgreSQL（统一建库入口 createFixtureDatabase 建 ecpknw_ 族临时库）。
// 直接调 src/pg/store/projections.ts 的 5 个域函数，连接取自 PgKnowledgeStore 下发的 conn 契约，
// 以覆盖 SQL/解码/认领语义本身。夹具全部为合成数据。
// 运行：node scripts/run-tests.mjs tests/pg-projections.test.ts
import test from 'node:test';
import { isolatedPgTarget } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgKnowledgeStore } from '../src/pg/index.ts';
import type { PgKnowledgeConn } from '../src/pg/store/connection.ts';
import {
  claimProjection,
  projection,
  projectionMetrics,
  projectionsFor,
  recordProjection,
} from '../src/pg/store/projections.ts';
import type { ProjectionRecord } from '../src/store.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 隔离实例标记：集中校验包装器注入的真实 PG 配置（绝不回落硬编码 PSQL 路径/缺省口令）。
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');
// 统一建库入口建库（before 里判隔离 env 后调用）：库名 ecpknw_ 族随机，连接串由入口返回。
let DATABASE: string;
let CONNECTION: string;
const env = { ...process.env };

function psql(args: string[]): string {
  if (!PG) throw new Error(SKIP_REASON);
  const result = spawnSync(PG.psqlBin, ['-v', 'ON_ERROR_STOP=1', ...args], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

function record(overrides: Partial<ProjectionRecord> = {}): ProjectionRecord {
  return {
    projectionKey: 'pk-1',
    pluginId: 'plg-a',
    eventId: 'ev-1',
    contributor: 'contributor-1',
    projectionVersion: 'v1',
    outcome: 'PENDING_ANALYSIS',
    detail: { reason: 'NO_DRAFT_SUPPLIED', runId: 'run-1' },
    createdAt: '2026-12-11T00:00:00.000Z',
    ...overrides,
  };
}

let store: PgKnowledgeStore;
let conn: PgKnowledgeConn;

test.before(() => {
  if (!PG_READY) return;
  ({ database: DATABASE, url: CONNECTION } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA] }));
  store = new PgKnowledgeStore({ connectionString: CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  conn = (store as unknown as { conn: PgKnowledgeConn }).conn;
});

test.after(() => {
  store?.close();
});

test('recordProjection + projection 回读（detail/created_at 保持原字节）', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  const value = record();
  recordProjection(conn, value);
  const read = projection(conn, 'pk-1');
  assert.deepEqual(read, value);
  const columnTypes = psql([
    '-d', DATABASE, '-tAc',
    "SELECT attname || ':' || format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid='knowledge_projections'::regclass AND attname IN ('detail','created_at','claimed_at') ORDER BY attname",
  ]);
  assert.match(columnTypes, /created_at:text/);
  assert.match(columnTypes, /detail:text/);
  assert.match(columnTypes, /claimed_at:text/);
});

test('projection 未命中返回 undefined', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  assert.equal(projection(conn, 'pk-absent'), undefined);
});

test('projectionsFor 按 created_at 倒序、可按结局过滤并限条数', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  recordProjection(conn, record({ projectionKey: 'pk-old', eventId: 'ev-3', createdAt: '2026-12-01T00:00:00.000Z', outcome: 'CANDIDATE', knowledgeId: 'knw-1' }));
  recordProjection(conn, record({ projectionKey: 'pk-new', eventId: 'ev-2', createdAt: '2026-12-09T00:00:00.000Z', outcome: 'NO_REUSABLE_CONCLUSION' }));
  const all = projectionsFor(conn, 'plg-a', 10);
  assert.deepEqual(all.map((item) => item.projectionKey), ['pk-1', 'pk-new', 'pk-old']);
  assert.equal(all[2]?.knowledgeId, 'knw-1');
  assert.deepEqual(projectionsFor(conn, 'plg-a', 10, 'CANDIDATE').map((item) => item.projectionKey), ['pk-old']);
  assert.deepEqual(projectionsFor(conn, 'plg-a', 1).map((item) => item.projectionKey), ['pk-1']);
});

test('claimProjection CAS：只有首个认领生效，重复认领幂等保留原认领', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  recordProjection(conn, record({ projectionKey: 'pk-cas', eventId: 'ev-cas', pluginId: 'plg-cas' }));
  assert.equal(claimProjection(conn, 'pk-cas', 'alice', '2026-12-11T01:00:00.000Z'), true);
  assert.deepEqual(
    { claimant: projection(conn, 'pk-cas')?.claimant, claimedAt: projection(conn, 'pk-cas')?.claimedAt },
    { claimant: 'alice', claimedAt: '2026-12-11T01:00:00.000Z' },
  );
  // 第二次认领：不覆盖原认领（SQLite 版同语义：已认领返回 true，但 claimant 保持首个）。
  assert.equal(claimProjection(conn, 'pk-cas', 'bob', '2026-12-11T02:00:00.000Z'), true);
  assert.equal(projection(conn, 'pk-cas')?.claimant, 'alice');
  assert.equal(projection(conn, 'pk-cas')?.claimedAt, '2026-12-11T01:00:00.000Z');
  assert.equal(claimProjection(conn, 'pk-absent', 'bob', '2026-12-11T02:00:00.000Z'), false);
});

test('projectionMetrics 聚合投递/待分析/已认领/候选产出/明确不产出', (t) => {
  if (!PG_READY) return t.skip(SKIP_REASON);
  recordProjection(conn, record({ projectionKey: 'pm-1', eventId: 'ev-m1', pluginId: 'plg-metrics', outcome: 'PENDING_ANALYSIS', createdAt: '2026-12-11T00:00:01.000Z' }));
  recordProjection(conn, record({ projectionKey: 'pm-2', eventId: 'ev-m2', pluginId: 'plg-metrics', outcome: 'PENDING_ANALYSIS', createdAt: '2026-12-11T00:00:02.000Z' }));
  recordProjection(conn, record({ projectionKey: 'pm-3', eventId: 'ev-m3', pluginId: 'plg-metrics', outcome: 'CANDIDATE', createdAt: '2026-12-11T00:00:03.000Z' }));
  recordProjection(conn, record({ projectionKey: 'pm-4', eventId: 'ev-m4', pluginId: 'plg-metrics', outcome: 'NO_REUSABLE_CONCLUSION', createdAt: '2026-12-11T00:00:04.000Z' }));
  assert.equal(claimProjection(conn, 'pm-2', 'carol', '2026-12-11T03:00:00.000Z'), true);
  assert.deepEqual(projectionMetrics(conn, 'plg-metrics'), { delivered: 4, pendingAnalysis: 1, claimed: 1, candidate: 1, noReusable: 1 });
  assert.deepEqual(projectionMetrics(conn, 'plg-none'), { delivered: 0, pendingAnalysis: 0, claimed: 0, candidate: 0, noReusable: 0 });
});
