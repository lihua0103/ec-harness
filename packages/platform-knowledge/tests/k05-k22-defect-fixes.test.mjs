// 定向回归（CODE-REVIEW-20261221 K-05/K-08/K-10/K-11/K-12/K-13/K-20/K-21/K-22 修复面）。
// PG-free：假连接只模拟 SQL 文本与参数；需真实 PG 的并发/事务行为由 PG 合同测试覆盖（未跑，见回报）。
// 运行：node packages/platform-knowledge/scripts/run-tests.mjs tests/k05-k22-defect-fixes.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTenantKey, normalizeNamespace, LEGACY_TENANT_KEY } from '../src/pg/store/tenant.ts';
import { recentEvents, feedbackCounts } from '../src/pg/store/events.ts';
import { feedbackList } from '../src/pg/store/core-crud.ts';
import { citationsForRun } from '../src/pg/store/citations.ts';
import { LEARNING_BUDGET_MAX_CAP_PCT, LEARNING_BUDGET_DEFAULT_CAP_PCT } from '../src/learning/learning-budget-schema.ts';
import { decideModelRouteResidency } from '../src/residency/region-residency.ts';

const callLog = () => {
  const calls = [];
  const conn = {
    query(sql, args = []) { calls.push({ sql: String(sql), args }); return []; },
    execute(sql, args = []) { calls.push({ sql: String(sql), args }); return 1; },
    transaction(fn) { return fn(); },
  };
  return { conn, calls };
};

test('K-13 租户键归一：\'\' / NULL / undefined 一律归一为 default，真实租户原样', () => {
  assert.equal(normalizeTenantKey(''), 'default');
  assert.equal(normalizeTenantKey(null), 'default');
  assert.equal(normalizeTenantKey(undefined), 'default');
  assert.equal(normalizeTenantKey('org-a'), 'org-a');
  assert.equal(LEGACY_TENANT_KEY, 'default');
  assert.deepEqual(normalizeNamespace({ orgId: '', region: 'eu' }), { orgId: 'default', region: 'eu' });
});

test('K-13 recentEvents 读取侧把 \'\' 命名空间归一为 default（旧口径永不命中的缺陷面）', () => {
  const { conn, calls } = callLog();
  recentEvents(conn, 'k1', 0, 10, { orgId: '', region: '' });
  assert.equal(calls[0].sql.includes('org_id=?'), true);
  assert.deepEqual(calls[0].args, ['k1', 'default', 'default', 10, 0]);
});

test('K-21 feedbackCounts 带 namespace 时 SQL 带租户条件且参数按序', () => {
  const { conn, calls } = callLog();
  feedbackCounts(conn, 'k1', 2, { orgId: 'org-a', region: 'eu' });
  assert.equal(calls[0].sql.includes('org_id=? AND region=?'), true);
  assert.deepEqual(calls[0].args, ['k1', 2, 'org-a', 'eu']);
  const bare = callLog();
  feedbackCounts(bare.conn, 'k1', 2);
  assert.equal(bare.calls[0].sql.includes('org_id=?'), false);
});

test('K-05 feedbackList 带 namespace 时 COUNT 与明细都带 org_id/region 过滤', () => {
  const { conn, calls } = callLog();
  feedbackList(conn, 'k1', { namespace: { orgId: 'org-a', region: 'eu' }, limit: 10, offset: 0 });
  assert.equal(calls[0].sql.includes('COUNT(*)'), true);
  assert.equal(calls[0].sql.includes('org_id=? AND region=?'), true);
  assert.deepEqual(calls[0].args, ['k1', 'org-a', 'eu']);
  assert.equal(calls[1].sql.includes('org_id=? AND region=?'), true);
  assert.deepEqual(calls[1].args, ['k1', 'org-a', 'eu', 10, 0]);
});

test('K-08 citationsForRun 把 \'\' 旧口径归一为 default 后过滤（读写同键空间）', () => {
  const { conn, calls } = callLog();
  citationsForRun(conn, 'run-1', { orgId: '', region: '' });
  assert.deepEqual(calls[0].args, ['run-1', 'default', 'default']);
});

test('K-10 学习预算上限常量为 20（与 ADR-0006 D2 设计上限一致）', () => {
  assert.equal(LEARNING_BUDGET_MAX_CAP_PCT, 20);
  assert.equal(LEARNING_BUDGET_DEFAULT_CAP_PCT, 20);
});

test('K-11 releaseSucceeded 原子递减且检查返回值（不再读后写、不静默丢归还）', async () => {
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const nodeArgs = ['--import', 'tsx', '--input-type=module', '-e'];
  const script = [
    "import { learningBudgetGate } from './src/pg/store/usage-facts.ts';",
    'const executed = [];',
    "const conn = { query: () => [{ scope_id: 's', total_cases: 10, succeeded_cases: 2, cap_pct: 20, updated_at: '' }],",
    '  execute: (sql, args) => { executed.push({ sql: String(sql), args }); return executed.length === 1 ? 1 : 0; },',
    '  transaction: (fn) => fn() };',
    "const gate = learningBudgetGate(conn, { scopeId: 's', totalCases: 10, capPct: 20, now: () => '2026-01-01T00:00:00.000Z' });",
    'try { gate.releaseSucceeded(); console.log("NO_THROW"); process.exit(1); }',
    "catch (e) { console.log(e.message); }",
  ].join('\n');
  const out = execFileSync(process.execPath, [...nodeArgs, script], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' });
  assert.equal(out.trim(), 'LEARNING_BUDGET_RELEASE_FAILED');
});

test('K-12 异地模型路由缺区域 fail-closed 拒绝', () => {
  const missingEntry = decideModelRouteResidency({ entryRegion: undefined, requestRegion: 'eu', approvedCopyRegions: ['eu'] });
  assert.equal(missingEntry.status, 'deny');
  const missingRequest = decideModelRouteResidency({ entryRegion: 'us', requestRegion: undefined, approvedCopyRegions: [] });
  assert.equal(missingRequest.status, 'deny');
  const same = decideModelRouteResidency({ entryRegion: 'eu', requestRegion: 'eu', approvedCopyRegions: [] });
  assert.equal(same.status, 'allow');
  const approved = decideModelRouteResidency({ entryRegion: 'us', requestRegion: 'eu', approvedCopyRegions: ['eu'] });
  assert.equal(approved.status, 'allow');
  const cross = decideModelRouteResidency({ entryRegion: 'us', requestRegion: 'eu', approvedCopyRegions: [] });
  assert.equal(cross.status, 'deny');
});

test('K-15 profile-confirm：UPDATE 带 status CAS 守卫，检查移入事务', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const src = readFileSync(fileURLToPath(new URL('../src/pg/store/profile-confirm.ts', import.meta.url)), 'utf8');
  assert.match(src, /WHERE project_id=\? AND revision=\? AND status='draft'/, '确认 UPDATE 必须带 draft CAS 守卫');
  assert.match(src, /PROFILE_CONFIRM_CONFLICT/, 'CAS 失败必须显式抛错，不得静默');
  assert.match(src, /conn\.transaction\(\(\) => \{\s*const existing = readRevision/, '修订/最新/自审检查必须在事务内');
});

test('K-20 固定消费模式 scopes 为空 = 不可用（fail-closed）', async () => {
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const script = [
    "import { openClinicalConsumer } from './src/consume-plugin.ts';",
    "import { writeFileSync, mkdtempSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "import { tmpdir } from 'node:os';",
    "const dir = mkdtempSync(join(tmpdir(), 'k20-'));",
    "const path = join(dir, 'binding.json');",
    "writeFileSync(path, JSON.stringify({ runId: 'r1' }));",
    "try {",
    "  openClinicalConsumer({ knowledgePluginId: 'dm-dvp', baseUrl: 'http://127.0.0.1:1', token: 'x',",
    "    principal: { orgId: 'org-a', region: 'eu' } }, path, []);",
    '  console.log("OPENED");',
    "} catch (e) { console.log(e.message); }",
  ].join('\n');
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' });
  assert.equal(out.trim(), 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
});

// ---- schema-ladder v23 与 service.ts 租户调用点回归（2026-12-21 DEV 补口）----
// PG-free：只做静态一致性与调用点装配断言；需真实 PG 的阶梯重放/幂等由 PG 合同测试覆盖（未跑，见回报）。
test('schema-ladder v23：与 store.ts SCHEMA_VERSION=23 对齐，K-02/K-07/K-10/K-18 DDL 两份 schema 均在', async () => {
  const fs = await import('node:fs');
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const ladderRaw = read('../pg/schema-ladder.sql');
  const finalRaw = read('../pg/knowledge-schema.sql');
  const storeRaw = read('../src/store.ts');
  assert.equal(storeRaw.includes('const SCHEMA_VERSION = 24;'), true, 'store.ts SCHEMA_VERSION 应抬到 24（v24 后由 schema-v24-alignment.test.mjs 承接版本断言）');
  for (const marker of ["values (23, 'code-review-20261221-tenant-schema'", 'set schema_version = 24', 'expected=24', '（v1..v24）']) {
    assert.equal(ladderRaw.includes(marker), true, `ladder 缺版本标记：${marker}`);
  }
  const squeeze = (s) => s.replace(/\s+/g, '');
  const ladder = squeeze(ladderRaw);
  const final = squeeze(finalRaw);
  // [ladder 侧针, 最终态 schema 侧针]：K-18 tags 主键 / K-10 cap CHECK / K-02 krw_tenant / K-07 krc_tenant / K-04 配套 setval
  for (const [l, f] of [
    ['addprimarykey(org_id,region,id,revision,facet,value)', 'PRIMARYKEY(org_id,region,id,revision,facet,value)'],
    ['CHECK(cap_pct>0ANDcap_pct<=20)', 'CHECK(cap_pct>0ANDcap_pct<=20)'],
    ['CREATEINDEXIFNOTEXISTSkrw_tenantONknowledge_release_withdrawals(org_id,region,knowledge_id,revision)', 'CREATEINDEXIFNOTEXISTSkrw_tenantONknowledge_release_withdrawals(org_id,region,knowledge_id,revision)'],
    ['CREATEINDEXIFNOTEXISTSkrc_tenantONknowledge_retrieval_calls(org_id,region,run_id)', 'CREATEINDEXIFNOTEXISTSkrc_tenantONknowledge_retrieval_calls(org_id,region,run_id)'],
    ["setval(pg_get_serial_sequence('knowledge_validation_outcomes','sequence')", "setval(pg_get_serial_sequence('knowledge_validation_outcomes','sequence')"],
  ]) {
    assert.equal(ladder.includes(l), true, `ladder 缺 DDL：${l}`);
    assert.equal(final.includes(f), true, `knowledge-schema.sql 缺 DDL：${f}`);
  }
});

test('service.ts 租户调用点：validationsFor/receiptsFor/recentEvents/feedbackCounts 均传 namespace', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/service.ts', import.meta.url), 'utf8');
  for (const wiring of [
    'validationsFor(knowledgeId, revision, namespace)',
    'receiptsFor(record.knowledgeId, record.revision, namespace)',
    // K-13：事件读取键取记录自身租户命名空间（与 audit-chain 写入键同空间；上下文键会把无租户记录的事件读空）。
    'recentEvents(knowledgeId, offset, limit, { orgId: record.orgId ?? \'default\', region: record.region ?? \'default\' })',
    'feedbackCounts(record.knowledgeId, record.revision, namespace)',
  ]) {
    assert.equal(src.includes(wiring), true, `service.ts 调用点未传租户命名空间：${wiring}`);
  }
});
