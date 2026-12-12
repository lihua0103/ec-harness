/** 企业级 P0 缺口合同测试（ENT-01/04/06/08）：连真实 PostgreSQL，只用临时库 ent_<随机>。
 *
 *  用例前建库并应用 pg/identity.sql + pg/schema-ladder.sql（顺带验证阶梯可重放），测完删除。
 *  覆盖：四张登记表 + 分批发布表建表成功、租户目录版本 CAS、资产准入、SLO 目标读出与面板口径、
 *  兼容窗区间判定与分批扩量判定。 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PlatformError } from '../src/registry.js';
import {
  applyTenantDirectorySchema, tenantDirectoryGet, tenantDirectoryList, tenantDirectoryRegister,
  tenantDirectoryUpdate, TENANT_DIRECTORY_RLS_EXEMPTION,
} from '../src/enterprise/tenant-directory.js';
import {
  applyAssetCatalogSchema, assetCatalogAdmit, assetCatalogApprove, assetCatalogGet, assetCatalogList,
  assetCatalogRegister, assetCatalogRetire, ASSET_CATALOG_RLS_EXEMPTION,
} from '../src/enterprise/asset-catalog.js';
import {
  applySloTargetsSchema, parseSloTargets, readSloTargets, sloPanelFacts, upsertSloTarget,
  SLO_TARGETS_RLS_EXEMPTION,
} from '../src/enterprise/slo-targets.js';
import {
  applyReleaseCompatSchema, compatWindowAllows, compatWindowRegister, readCompatWindow,
  readRolloutStage, rolloutDecisionOf, rolloutStageRegister, rolloutStageSetState,
  RELEASE_GOVERNANCE_RLS_EXEMPTION,
} from '../src/enterprise/release-compat-window.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const url = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const NOW = '2026-01-01T00:00:00.000Z';
const SUFFIX = randomBytes(4).toString('hex');
const TEST_DB = `ent_${SUFFIX}`;

const PG_DIR = join(process.cwd(), 'pg');
/** psql 元命令（\encoding）不是 SQL，驱动执行前逐行剔除。 */
const stripMeta = (path: string): string =>
  readFileSync(path, 'utf8').split('\n').filter((line) => line.trimStart().charCodeAt(0) !== 92).join('\n');

let conn: PgConnection;

const admin = (sql: string): void => {
  const client = new PgConnection(url('postgres'));
  try { client.exec(sql); } finally { client.close(); }
};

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

test('阶梯可重放：第二遍应用不报错，账本仍是 10 级', () => {
  conn.exec(stripMeta(join(PG_DIR, 'schema-ladder.sql')));
  const row = conn.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: string };
  assert.equal(Number(row.n), 10);
});

test('四张登记表由阶梯建出，且模块 DDL 重复执行无副作用', () => {
  const names = ['tenant_directory', 'asset_catalog', 'slo_targets', 'release_compat_window', 'release_rollout_plan'];
  const rows = conn
    .prepare("SELECT table_name AS n FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY(?)")
    .all(names) as Array<{ n: string }>;
  assert.deepEqual(rows.map((row) => row.n).sort(), [...names].sort());
  applyTenantDirectorySchema(conn);
  applyAssetCatalogSchema(conn);
  applySloTargetsSchema(conn);
  applyReleaseCompatSchema(conn);
  assert.ok(TENANT_DIRECTORY_RLS_EXEMPTION.includes('无上级租户维度'));
  assert.ok(ASSET_CATALOG_RLS_EXEMPTION.includes('无上级租户维度'));
  assert.ok(SLO_TARGETS_RLS_EXEMPTION.includes('无上级租户维度'));
  assert.ok(RELEASE_GOVERNANCE_RLS_EXEMPTION.includes('无上级租户维度'));
});

test('ENT-01 租户目录：登记、版本 CAS 变更、停用过滤、重复登记拒绝', () => {
  const input = {
    tenantId: 'tenant-a', name: '租户 A', costCenter: 'CC-100', region: 'cn-north',
    dataClass: 'CONFIDENTIAL' as const, budget: '1_000_000', authSource: 'corp-sso', owner: 'alice',
  };
  const created = tenantDirectoryRegister(conn, input, NOW);
  assert.equal(created.status, 'ACTIVE');
  assert.equal(created.version, 1);
  assert.equal(created.updatedBy, 'alice');
  assert.throws(() => tenantDirectoryRegister(conn, input, NOW), (error: unknown) =>
    error instanceof PlatformError && error.code === 'TENANT_DIRECTORY_EXISTS');
  const moved = tenantDirectoryUpdate(conn, 'tenant-a', { costCenter: 'CC-200' }, 1, 'bob', NOW);
  assert.equal(moved.costCenter, 'CC-200');
  assert.equal(moved.version, 2);
  assert.equal(moved.updatedBy, 'bob');
  assert.throws(() => tenantDirectoryUpdate(conn, 'tenant-a', { owner: 'carol' }, 1, 'carol', NOW), (error: unknown) =>
    error instanceof PlatformError && error.code === 'TENANT_DIRECTORY_VERSION_CONFLICT');
  tenantDirectoryUpdate(conn, 'tenant-a', { status: 'SUSPENDED' }, 2, 'ops', NOW);
  assert.equal(tenantDirectoryList(conn, 'SUSPENDED').length, 1);
  assert.equal(tenantDirectoryList(conn, 'ACTIVE').length, 0);
  assert.equal(tenantDirectoryGet(conn, 'tenant-missing'), null);
});

test('ENT-04 资产目录：登记/批准/准入拒绝/退役后不可再批准', () => {
  const input = {
    assetId: 'model.alpha', assetType: 'MODEL' as const, version: '1.0.0', digest: 'a'.repeat(64),
    owner: 'alice', purpose: '问答', source: 'vendor-x', region: 'cn-north', provider: 'vendor-x',
    dependencies: '[]', evaluation: '{"score":0.9}', impact: '["app:qa"]',
  };
  const created = assetCatalogRegister(conn, input, NOW);
  assert.equal(created.status, 'DRAFT');
  assert.equal(assetCatalogAdmit(conn, { assetId: 'model.alpha', region: 'cn-north', allowedProviders: ['vendor-x'] }).refusal, 'ASSET_NOT_APPROVED');
  assetCatalogApprove(conn, 'model.alpha', 'approver', NOW);
  assert.deepEqual(
    assetCatalogAdmit(conn, { assetId: 'model.alpha', region: 'cn-north', allowedProviders: ['vendor-x'] }),
    { admitted: true, assetId: 'model.alpha' },
  );
  assert.equal(assetCatalogAdmit(conn, { assetId: 'model.alpha', region: 'eu-west', allowedProviders: ['vendor-x'] }).refusal, 'ASSET_REGION_MISMATCH');
  assert.equal(assetCatalogAdmit(conn, { assetId: 'model.alpha', region: 'cn-north', allowedProviders: ['vendor-y'] }).refusal, 'ASSET_PROVIDER_NOT_ALLOWED');
  assetCatalogRetire(conn, 'model.alpha', NOW);
  assert.equal(assetCatalogGet(conn, 'model.alpha')?.status, 'RETIRED');
  assert.equal(assetCatalogAdmit(conn, { assetId: 'model.alpha', region: 'cn-north', allowedProviders: ['vendor-x'] }).refusal, 'ASSET_RETIRED');
  assert.throws(() => assetCatalogApprove(conn, 'model.alpha', 'approver', NOW), (error: unknown) =>
    error instanceof PlatformError && error.code === 'ASSET_CATALOG_RETIRED');
  assert.equal(assetCatalogList(conn, 'MODEL', 'RETIRED').length, 1);
});

test('ENT-06 SLO：配置解析、登记表读出、面板在无目标/有目标两种口径下都不冒充达标', () => {
  const fromConfig = parseSloTargets(JSON.stringify([{
    serviceId: 'control-plane', dataClass: 'CONFIDENTIAL', availabilityTarget: 0.999,
    latencyP95Ms: 300, errorRateTarget: 0.001, samplingWindow: '30d', errorBudget: '0.1%',
    rpo: '5m', rto: '30m', owner: 'sre',
  }]));
  assert.equal(fromConfig[0].availabilityTarget, 0.999);
  assert.throws(() => parseSloTargets([{ ...fromConfig[0], availabilityTarget: 1.5 }]), (error: unknown) =>
    error instanceof PlatformError && error.code === 'SLO_TARGETS_INVALID');
  assert.deepEqual(sloPanelFacts(null), {
    targets: null,
    note: '尚未定义 SLO 目标；本面板展示实测分布（p50/p95/p99），不冒充达标。',
  });
  const written = upsertSloTarget(conn, { ...fromConfig[0], version: 1 }, NOW);
  assert.equal(written.latencyP95Ms, 300);
  const readBack = readSloTargets(conn);
  assert.equal(readBack.length, 1);
  assert.equal(readBack[0].serviceId, 'control-plane');
  assert.equal(readBack[0].approvedBy, null);
  const panel = sloPanelFacts(readBack);
  assert.equal(panel.targets?.length, 1);
  assert.match(panel.note, /0 条已批准/);
  assert.match(panel.note, /不冒充达标/);
});

test('ENT-08 兼容窗：窗内允许旧版本、窗外与撤销均拒绝', () => {
  const window = compatWindowRegister(conn, {
    releaseId: 'app-2.0.0', currentVersion: '2.0.0', previousVersion: '1.0.0',
    opensAt: '2026-01-01T00:00:00.000Z', closesAt: '2026-02-01T00:00:00.000Z', frozenRefs: '[]',
  }, NOW);
  assert.equal(window.status, 'OPEN');
  assert.equal(compatWindowAllows(window, '2026-01-15T00:00:00.000Z'), true);
  assert.equal(compatWindowAllows(window, '2026-02-01T00:00:00.000Z'), false);
  assert.equal(compatWindowAllows(window, '2025-12-31T23:59:59.000Z'), false);
  assert.equal(compatWindowAllows(null, '2026-01-15T00:00:00.000Z'), false);
  assert.equal(readCompatWindow(conn, 'app-2.0.0')?.previousVersion, '1.0.0');
});

test('ENT-08 分批发布：观察期未满 HOLD、越线 PAUSE、预算耗尽 ROLLBACK、全过 ADVANCE', () => {
  const stage = rolloutStageRegister(conn, {
    releaseId: 'app-2.0.0', stage: 1, targetPercent: 5, observationMs: 3_600_000,
    errorBudgetFloor: 0.2, latencyP95Ms: 300, errorRateCeiling: 0.01,
  }, NOW);
  assert.equal(stage.state, 'PENDING');
  const ok = { latencyP95Ms: 200, errorRate: 0.001, errorBudgetRemaining: 0.5, observedMs: 7_200_000 };
  assert.deepEqual(rolloutDecisionOf(stage, ok), { advance: true, action: 'ADVANCE' });
  assert.deepEqual(rolloutDecisionOf(stage, { ...ok, observedMs: 1_000 }), { advance: false, action: 'HOLD', refusal: 'RELEASE_ROLLOUT_OBSERVATION_PENDING' });
  assert.deepEqual(rolloutDecisionOf(stage, { ...ok, latencyP95Ms: 900 }), { advance: false, action: 'PAUSE', refusal: 'RELEASE_ROLLOUT_LATENCY_OVER_TARGET' });
  assert.deepEqual(rolloutDecisionOf(stage, { ...ok, errorRate: 0.5 }), { advance: false, action: 'PAUSE', refusal: 'RELEASE_ROLLOUT_ERROR_RATE_OVER_CEILING' });
  assert.deepEqual(rolloutDecisionOf(stage, { ...ok, errorBudgetRemaining: 0.1 }), { advance: false, action: 'ROLLBACK', refusal: 'RELEASE_ROLLOUT_ERROR_BUDGET_EXHAUSTED' });
  assert.equal(rolloutStageSetState(conn, 'app-2.0.0', 1, 'ACTIVE', NOW).state, 'ACTIVE');
  assert.equal(readRolloutStage(conn, 'app-2.0.0', 1)?.targetPercent, 5);
});
