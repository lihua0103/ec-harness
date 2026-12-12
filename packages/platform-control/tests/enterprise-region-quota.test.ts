/** ENT-02/ENT-03 合同测试：连真实 PostgreSQL，只用临时库 entrq_<随机>。
 *
 *  用例前建库并应用 pg/identity.sql + pg/schema-ladder.sql（顺带验证第 11 级阶梯可重放），测完删除。
 *  ENT-02 覆盖唯一权威写者冲突拒绝、备用节点切换、跨区副本无权利拒绝；
 *  ENT-03 覆盖多维配额扣减/超限背压、关键调用保留、公平调度顺序，并核对两套 PG schema 的列集合一致。 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PlatformError } from '../src/registry.js';
import {
  applyRegionTopologySchema, regionAuthorityAdmit, regionAuthorityFailover, regionAuthorityGet,
  regionAuthorityRegister, regionReplicaAdmit, regionReplicaGrant, regionReplicaGrantGet,
  regionReplicaRevoke, regionTopologyGet, regionTopologyRegister, REGION_TOPOLOGY_RLS_EXEMPTION,
} from '../src/enterprise/region-topology.js';
import {
  applyQuotaGovernorSchema, fairShareOrder, quotaAdmit, quotaPolicyGet, quotaPolicySet, quotaRelease,
  quotaUsageGet, QUOTA_GOVERNOR_RLS_EXEMPTION,
} from '../src/enterprise/quota-governor.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const url = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const NOW = '2026-01-01T00:00:00.000Z';
const TEST_DB = `entrq_${randomBytes(4).toString('hex')}`;
const PG_DIR = join(process.cwd(), 'pg');

/** psql 元命令（\encoding）不是 SQL，驱动执行前逐行剔除。 */
const stripMeta = (path: string): string =>
  readFileSync(path, 'utf8').split('\n').filter((line) => line.trimStart().charCodeAt(0) !== 92).join('\n');

let conn: PgConnection;

const admin = (sql: string): void => {
  const client = new PgConnection(url('postgres'));
  try { client.exec(sql); } finally { client.close(); }
};

const isPlatformError = (code: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === code;

before(() => {
  admin(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  admin(`CREATE DATABASE ${TEST_DB}`);
  conn = new PgConnection(url(TEST_DB));
  conn.exec(stripMeta(join(PG_DIR, 'identity.sql')));
  conn.exec(stripMeta(join(PG_DIR, 'schema-ladder.sql')));
});

after(() => {
  try { conn.close(); } catch { /* 已关闭 */ }
  try { admin(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`); } catch { /* 清理失败不掩盖测试结论 */ }
});

test('第 11 级阶梯可重放：第二遍应用不报错，账本 11 级', () => {
  conn.exec(stripMeta(join(PG_DIR, 'schema-ladder.sql')));
  const row = conn.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: string };
  assert.equal(Number(row.n), 11);
});

test('ENT-02/03 五张表由阶梯建出，模块 DDL 重复执行无副作用', () => {
  const names = ['region_topology', 'region_data_authority', 'region_replica_grant', 'quota_policy', 'quota_usage'];
  const rows = conn
    .prepare("SELECT table_name AS n FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY(?)")
    .all(names) as Array<{ n: string }>;
  assert.deepEqual(rows.map((row) => row.n).sort(), [...names].sort());
  applyRegionTopologySchema(conn);
  applyQuotaGovernorSchema(conn);
  assert.ok(REGION_TOPOLOGY_RLS_EXEMPTION.includes('无上级租户维度'));
  assert.ok(QUOTA_GOVERNOR_RLS_EXEMPTION.includes('无上级租户维度'));
});

test('两套 PG schema 的新表列集合一致（control-schema.sql 与 schema-ladder.sql）', () => {
  const blockOf = (file: string, table: string): string => {
    const text = readFileSync(join(PG_DIR, file), 'utf8');
    const start = text.indexOf(`CREATE TABLE IF NOT EXISTS ${table}(`);
    assert.notEqual(start, -1, `${file} 缺表 ${table}`);
    const end = text.indexOf(');', start);
    return text.slice(start, end + 2).replace(/\s+/g, ' ').trim();
  };
  for (const table of ['region_topology', 'region_data_authority', 'region_replica_grant', 'quota_policy', 'quota_usage']) {
    assert.equal(blockOf('schema-ladder.sql', table), blockOf('control-schema.sql', table), `表 ${table} 两套 DDL 不一致`);
  }
});

test('ENT-02 唯一权威写者冲突拒绝、备用节点切换、跨区副本无权利拒绝', () => {
  const north = regionTopologyRegister(conn, {
    regionId: 'cn-north', controlBoundary: 'ctrl-cn', knowledgeBoundary: 'kn-cn', indexBoundary: 'idx-cn',
    executionBoundary: 'exec-cn', logBackupBoundary: 'log-cn',
  }, NOW);
  assert.equal(north.status, 'ACTIVE');
  assert.throws(() => regionTopologyRegister(conn, {
    regionId: 'cn-north', controlBoundary: 'x', knowledgeBoundary: 'x', indexBoundary: 'x',
    executionBoundary: 'x', logBackupBoundary: 'x',
  }, NOW), isPlatformError('REGION_TOPOLOGY_EXISTS'));
  regionTopologyRegister(conn, {
    regionId: 'eu-west', controlBoundary: 'ctrl-eu', knowledgeBoundary: 'kn-eu', indexBoundary: 'idx-eu',
    executionBoundary: 'exec-eu', logBackupBoundary: 'log-eu',
  }, NOW);

  const authority = regionAuthorityRegister(conn, {
    regionId: 'cn-north', dataKind: 'KNOWLEDGE', authorityNode: 'node-a', standbyNode: 'node-b',
  }, NOW);
  assert.equal(authority.version, 1);
  assert.equal(regionAuthorityAdmit(conn, 'cn-north', 'KNOWLEDGE', 'node-a').admitted, true);
  assert.equal(regionAuthorityAdmit(conn, 'cn-north', 'KNOWLEDGE', 'node-b').refusal, 'REGION_AUTHORITY_CONFLICT');
  assert.throws(() => regionAuthorityRegister(conn, {
    regionId: 'cn-north', dataKind: 'KNOWLEDGE', authorityNode: 'node-c', standbyNode: 'node-d',
  }, NOW), isPlatformError('REGION_AUTHORITY_CONFLICT'));

  const switched = regionAuthorityFailover(conn, 'cn-north', 'KNOWLEDGE', 1, NOW);
  assert.equal(switched.authorityNode, 'node-b');
  assert.equal(switched.standbyNode, 'node-a');
  assert.equal(switched.version, 2);
  assert.equal(switched.switchedAt, NOW);
  assert.equal(regionAuthorityAdmit(conn, 'cn-north', 'KNOWLEDGE', 'node-a').refusal, 'REGION_AUTHORITY_CONFLICT');
  assert.equal(regionAuthorityAdmit(conn, 'cn-north', 'KNOWLEDGE', 'node-b').admitted, true);
  assert.throws(() => regionAuthorityFailover(conn, 'cn-north', 'KNOWLEDGE', 1, NOW),
    isPlatformError('REGION_AUTHORITY_VERSION_CONFLICT'));
  assert.equal(regionAuthorityGet(conn, 'cn-north', 'KNOWLEDGE')?.version, 2);

  assert.equal(regionReplicaAdmit(conn, 'cn-north', 'eu-west', 'KNOWLEDGE').refusal, 'REGION_REPLICA_RIGHT_MISSING');
  const grant = regionReplicaGrant(conn, {
    sourceRegion: 'cn-north', targetRegion: 'eu-west', dataKind: 'KNOWLEDGE', grantedBy: 'dpo',
  }, NOW);
  assert.equal(grant.status, 'ACTIVE');
  assert.equal(regionReplicaAdmit(conn, 'cn-north', 'eu-west', 'KNOWLEDGE').admitted, true);
  assert.throws(() => regionReplicaGrant(conn, {
    sourceRegion: 'cn-north', targetRegion: 'eu-west', dataKind: 'KNOWLEDGE', grantedBy: 'dpo',
  }, NOW), isPlatformError('REGION_REPLICA_GRANT_EXISTS'));
  regionReplicaRevoke(conn, 'cn-north', 'eu-west', 'KNOWLEDGE', NOW);
  assert.equal(regionReplicaGrantGet(conn, 'cn-north', 'eu-west', 'KNOWLEDGE')?.status, 'REVOKED');
  assert.equal(regionReplicaAdmit(conn, 'cn-north', 'eu-west', 'KNOWLEDGE').refusal, 'REGION_REPLICA_RIGHT_MISSING');
  assert.throws(() => regionReplicaRevoke(conn, 'cn-north', 'eu-west', 'KNOWLEDGE', NOW),
    isPlatformError('REGION_REPLICA_GRANT_NOT_FOUND'));
  assert.equal(regionTopologyGet(conn, 'cn-north')?.logBackupBoundary, 'log-cn');
});

test('ENT-03 多维配额扣减/超限背压、关键调用不被阻断、公平调度', () => {
  quotaPolicySet(conn, { scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'RUNS', limitValue: 10, reservedValue: 3 }, NOW);
  quotaPolicySet(conn, { scopeKind: 'MODEL_POOL', scopeId: 'pool-a', dimension: 'MODEL_CONCURRENCY', limitValue: 4, reservedValue: 1 }, NOW);
  quotaPolicySet(conn, { scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'TOKENS', limitValue: 100, reservedValue: 0 }, NOW);
  assert.throws(() => quotaPolicySet(conn, {
    scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'STORAGE', limitValue: 1, reservedValue: 2,
  }, NOW), isPlatformError('QUOTA_POLICY_INVALID'));
  assert.equal(quotaPolicyGet(conn, 'TENANT', 'tenant-a', 'RUNS')?.reservedValue, 3);

  const first = quotaAdmit(conn, [
    { scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'RUNS', amount: 2 },
    { scopeKind: 'MODEL_POOL', scopeId: 'pool-a', dimension: 'MODEL_CONCURRENCY', amount: 1 },
  ], false, NOW);
  assert.equal(first.admitted, true);
  assert.equal(quotaUsageGet(conn, 'TENANT', 'tenant-a', 'RUNS'), 2);
  assert.equal(quotaUsageGet(conn, 'MODEL_POOL', 'pool-a', 'MODEL_CONCURRENCY'), 1);

  const overEffective = quotaAdmit(conn, [{ scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'RUNS', amount: 6 }], false, NOW);
  assert.equal(overEffective.admitted, false);
  assert.match(overEffective.refusals[0]!, /QUOTA_BACKPRESSURE/);
  assert.equal(quotaUsageGet(conn, 'TENANT', 'tenant-a', 'RUNS'), 2, '拒绝时不得部分记账');

  assert.equal(quotaAdmit(conn, [{ scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'RUNS', amount: 5 }], false, NOW).admitted, true);
  assert.equal(quotaUsageGet(conn, 'TENANT', 'tenant-a', 'RUNS'), 7);
  assert.equal(quotaAdmit(conn, [{ scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'RUNS', amount: 1 }], false, NOW).admitted, false);

  // 关键调用可用预留段：非关键停在 7，关键还能用到硬上限 10。
  const critical = quotaAdmit(conn, [{ scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'RUNS', amount: 3 }], true, NOW);
  assert.equal(critical.admitted, true);
  assert.equal(quotaUsageGet(conn, 'TENANT', 'tenant-a', 'RUNS'), 10);
  const overHard = quotaAdmit(conn, [{ scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'RUNS', amount: 1 }], true, NOW);
  assert.equal(overHard.admitted, false);
  assert.match(overHard.refusals[0]!, /QUOTA_HARD_LIMIT/);

  const missing = quotaAdmit(conn, [
    { scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'RUNS', amount: 1 },
    { scopeKind: 'WORKLOAD', scopeId: 'batch-ingest', dimension: 'TOOL_CALLS', amount: 1 },
  ], false, NOW);
  assert.equal(missing.admitted, false);
  assert.match(missing.refusals[0]!, /QUOTA_POLICY_MISSING/);
  assert.equal(quotaUsageGet(conn, 'TENANT', 'tenant-a', 'RUNS'), 10, '缺策略时整体拒绝');

  const tokenOver = quotaAdmit(conn, [
    { scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'RUNS', amount: 1 },
    { scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'TOKENS', amount: 500 },
  ], false, NOW);
  assert.equal(tokenOver.admitted, false, '任一维超限即整体拒绝');

  quotaRelease(conn, [{ scopeKind: 'TENANT', scopeId: 'tenant-a', dimension: 'RUNS', amount: 2 }], NOW);
  assert.equal(quotaUsageGet(conn, 'TENANT', 'tenant-a', 'RUNS'), 8);

  const fair = fairShareOrder([
    { scopeId: 'tenant-c', usedValue: 9, limitValue: 10 },
    { scopeId: 'tenant-a', usedValue: 2, limitValue: 10 },
    { scopeId: 'tenant-b', usedValue: 5, limitValue: 10 },
  ]);
  assert.deepEqual(fair.order, ['tenant-a', 'tenant-b', 'tenant-c']);
  assert.equal(fair.backpressure, false);
  assert.deepEqual(fairShareOrder([{ scopeId: 'tenant-x', usedValue: 1, limitValue: 1 }]), {
    order: ['tenant-x'], backpressure: true,
  });
});
