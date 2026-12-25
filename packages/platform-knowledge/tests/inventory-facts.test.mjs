// KG5 r1 AC2 知识层 PG 脱敏清点回归：纯映射层（三类互斥：非卡 ≠ 元数据不完整 ≠ 正文不可解析；
// latest=最高修订≠生效、历史≠失效；held 只计 CANDIDATE）+ 真实 PG 用例（只在自建隔离实例运行，
// 缺 EC_TEST_PG_RUN 显式 skip，绝不连共享/既有实例）：精确租户可见性（他租户/NULL 旧 namespace
// 行不可见）、单条一致 SELECT 含同租户 holds 左连接、600+ 修订不丢、缺租户抛错（「不可用不静默 0」
// 的表级缺失态在正式 schema 建表后无法在不违反禁 DROP 的前提下构造，由 SQL 错误原样上抛保证）。
// 运行（仓库根）：
// node scripts/lib/isolated-pg.cjs node packages/platform-knowledge/scripts/run-tests.mjs tests/inventory-facts.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isolatedPgTarget, testPgUrl } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import { inventoryFactsOf } from '../src/read-facts/inventory-facts.ts';
import { inventoryFacts } from '../src/pg/store/inventory.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PKG_URL = pathToFileURL(PACKAGE_ROOT).href;
const TSX_LOADER = createRequire(join(PACKAGE_ROOT, 'scripts', 'run-tests.mjs')).resolve('tsx');
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
const env = { ...process.env };

// —— 纯映射层（无 PG 也必跑） ——

test('inventoryFactsOf：三类互斥、latest/history 与 held 只计 CANDIDATE', () => {
  const facts = inventoryFactsOf([
    { knowledgeId: 'k1', revision: 3, state: 'ACTIVE', cardMeta: { appliesTo: { pageSet: ['p1'], edcFamilies: ['e1'] } }, parseFailed: false, held: false },
    { knowledgeId: 'k1', revision: 2, state: 'SUPERSEDED', cardMeta: null, parseFailed: false, held: false },
    { knowledgeId: 'k2', revision: 1, state: 'CANDIDATE', cardMeta: { appliesTo: {} }, parseFailed: false, held: true },
    { knowledgeId: 'k3', revision: 1, state: 'CANDIDATE', cardMeta: null, parseFailed: false, held: false },
    { knowledgeId: 'k4', revision: 1, state: 'CANDIDATE', cardMeta: null, parseFailed: true, held: true },
    { knowledgeId: 'k5', revision: 1, state: 'CONFLICT', cardMeta: { appliesTo: { pageSet: [], edcFamilies: ['e1'] } }, parseFailed: false, held: false },
  ]);
  assert.equal(facts.totalRevisions, 6);
  assert.equal(facts.distinctItems, 5);
  assert.equal(facts.latestRevisions, 5);
  assert.equal(facts.historyRevisions, 1);
  assert.deepEqual(facts.byState, { ACTIVE: 1, CANDIDATE: 3, REVOKED: 0, SUPERSEDED: 1, CONFLICT: 1 });
  assert.equal(facts.nonCardRevisions, 2); // k1r2（历史非卡）与 k3：非卡是常态
  assert.equal(facts.incompleteCardRevisions, 2); // k2（appliesTo 空）与 k5（pageSet 空）：不完整 ≠ 无效
  assert.equal(facts.unparseableRevisions, 1); // k4：不可解析 ≠ 非卡
  assert.equal(facts.heldCandidates, 2); // k2、k4 均 CANDIDATE+held；held 与卡属性正交
});

test('inventoryFactsOf：latest 判定不依赖输入顺序，空输入全 0 而不缺键', () => {
  const shuffled = inventoryFactsOf([
    { knowledgeId: 'a', revision: 1, state: 'CANDIDATE', cardMeta: null, parseFailed: false, held: false },
    { knowledgeId: 'a', revision: 5, state: 'ACTIVE', cardMeta: null, parseFailed: false, held: false },
    { knowledgeId: 'a', revision: 3, state: 'SUPERSEDED', cardMeta: null, parseFailed: false, held: false },
  ]);
  assert.equal(shuffled.latestRevisions, 1);
  assert.equal(shuffled.historyRevisions, 2);
  assert.deepEqual(shuffled.byState, { ACTIVE: 1, CANDIDATE: 1, REVOKED: 0, SUPERSEDED: 1, CONFLICT: 0 });
  const empty = inventoryFactsOf([]);
  assert.deepEqual(empty, {
    totalRevisions: 0, distinctItems: 0, latestRevisions: 0, historyRevisions: 0,
    byState: { ACTIVE: 0, CANDIDATE: 0, REVOKED: 0, SUPERSEDED: 0, CONFLICT: 0 },
    nonCardRevisions: 0, heldCandidates: 0, incompleteCardRevisions: 0, unparseableRevisions: 0,
  });
});

// r3 回归（CR03）：直连 store 与 service 层同口径——空白串（trim 后为空）与非字符串一律拒绝，
// 不静默按 0 计；非空 ID 原样精确匹配（不 trim、不回退旧空 namespace）。守卫在 conn.query 之前，
// 用「查询即抛错」的桩连接即可离线验证，无 PG 也必跑。
test('inventoryFacts（PG 直连）：空白/非字符串租户拒绝抛错，守卫先于查询', () => {
  const mustNotQuery = { query: () => { throw new Error('QUERY_MUST_NOT_RUN'); } };
  for (const tenant of [
    { orgId: '', region: 'eu' },
    { orgId: 'acme', region: '' },
    { orgId: '   ', region: 'eu' },
    { orgId: 'acme', region: '\n\t ' },
    { orgId: ' \t ', region: '\n' },
    {},
    { orgId: 123, region: 'eu' },
    { orgId: 'acme', region: null },
  ]) {
    let thrown;
    try { inventoryFacts(mustNotQuery, tenant); } catch (error) { thrown = error && error.message; }
    assert.equal(thrown, 'KNOWLEDGE_INVENTORY_TENANT_REQUIRED', `应拒绝：${JSON.stringify(tenant)}`);
  }
});

// —— 真实 PG 用例（隔离实例） ——

// holds 表直接用 knowledge-schema.sql 正式 DDL（:334-348，含 held BOOLEAN NOT NULL/version 及审计默认列），
// 测试不再自建——隔离核心 DDL 落地后零重复、零漂移；插入只填键列+held/version，其余走默认值。
const FIXTURE_SQL = [
  // acme/eu：k1 三修订（r3 ACTIVE 完整卡、r2 SUPERSEDED 非卡、r1 是 NULL 旧 namespace 行，不可见）
  `INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,body,created_at,org_id,region) VALUES
    ('k1',3,'d','ACTIVE','plugin','p','{"cardMeta":{"appliesTo":{"pageSet":["p1"],"edcFamilies":["e1"]},"scenarioFamily":"s"}}','2026-01-01T00:00:00Z','acme','eu'),
    ('k1',2,'d','SUPERSEDED','plugin','p','{"cardMeta":null}','2026-01-01T00:00:00Z','acme','eu'),
    ('k1',1,'d','SUPERSEDED','plugin','p','{"cardMeta":null}','2026-01-01T00:00:00Z',NULL,NULL)`,
  // k2 元数据不完整 + held=true；k3 非卡候选 + held=false；k4 正文不可解析（无 hold 行）；k5 CONFLICT 不完整
  `INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,body,created_at,org_id,region) VALUES
    ('k2',1,'d','CANDIDATE','plugin','p','{"cardMeta":{"appliesTo":{}}}','2026-01-01T00:00:00Z','acme','eu'),
    ('k3',1,'d','CANDIDATE','plugin','p','{"cardMeta":null}','2026-01-01T00:00:00Z','acme','eu'),
    ('k4',1,'d','CANDIDATE','plugin','p','not-json','2026-01-01T00:00:00Z','acme','eu'),
    ('k5',1,'d','CONFLICT','plugin','p','{"cardMeta":{"appliesTo":{"pageSet":[],"edcFamilies":[]}}}','2026-01-01T00:00:00Z','acme','eu')`,
  `INSERT INTO knowledge_revision_holds(org_id,region,knowledge_id,revision,held,version) VALUES
    ('acme','eu','k2',1,TRUE,1),
    ('acme','eu','k4',1,TRUE,1),
    ('acme','eu','k3',1,FALSE,1),
    ('acme','us','k2',1,TRUE,1)`, // 他 region 的 hold 不得串入 acme/eu
  // 600 条批量 ACTIVE 非卡：证明不分页不设上限（500 以上不丢）
  `INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,body,created_at,org_id,region)
   SELECT 'k-bulk', g, 'd', 'ACTIVE', 'plugin', 'p', '{"cardMeta":null}', '2026-01-01T00:00:00Z', 'acme', 'eu'
   FROM generate_series(1,600) g`,
  // 他租户行：acme/us 与 other/eu 各一条，不得计入 acme/eu
  `INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,body,created_at,org_id,region) VALUES
    ('k9',1,'d','ACTIVE','plugin','p','{"cardMeta":null}','2026-01-01T00:00:00Z','acme','us'),
    ('k9',1,'d','ACTIVE','plugin','p','{"cardMeta":null}','2026-01-01T00:00:00Z','other','eu')`,
].join(';\n');

function psqlMulti(database, sql) {
  const result = spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-q', '-c', sql], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql 多语句失败：${result.stderr}`);
}

/** tsx 子进程构造 PgKnowledgeStore 调 inventoryFacts，返回 RESULT:/ERROR: 单行 JSON。 */
function runScenario(name, database, scriptBody) {
  const childDir = mkdtempSync(join(tmpdir(), 'kg5-inventory-'));
  try {
    const file = join(childDir, `${name}.mjs`);
    writeFileSync(file, `
import { PgKnowledgeStore } from '${PKG_URL}/src/pg/pg-knowledge-store.ts';
try {
  const store = new PgKnowledgeStore({ connectionString: process.env.KNOWLEDGE_PG_URL });
  ${scriptBody}
  console.log('RESULT:' + JSON.stringify(out));
} catch (error) {
  console.log('ERROR:' + (error && error.message ? error.message : String(error)));
  process.exit(0);
}
`, 'utf8');
    const result = spawnSync(process.execPath, ['--import', TSX_LOADER, file], { env: { ...env, KNOWLEDGE_PG_URL: testPgUrl(database) }, encoding: 'utf8' });
    assert.equal(result.status, 0, `子进程失败：${result.stderr}`);
    const line = (result.stdout + result.stderr).split('\n').find((text) => text.startsWith('RESULT:') || text.startsWith('ERROR:'));
    assert.ok(line, `子进程无结果输出：${result.stderr}`);
    return line.startsWith('ERROR:') ? { error: line.slice(6) } : JSON.parse(line.slice(7));
  } finally {
    rmSync(childDir, { recursive: true, force: true });
  }
}

test('PG：精确租户清点计数正确、跨租户/NULL 旧行不可见、600+ 不丢、缺租户抛错', { skip: PG_READY ? false : SKIP_REASON }, () => {
  const database = 'ec_kg5_inventory';
  createFixtureDatabase({ prefix: 'ecpknw_', name: database });
  const schema = spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-qf', join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql')], { env, encoding: 'utf8' });
  assert.equal(schema.status, 0, `knowledge-schema.sql 装配失败：${schema.stderr}`);
  psqlMulti(database, FIXTURE_SQL);
  const out = runScenario('inventory', database, `
  const facts = store.inventoryFacts({ orgId: 'acme', region: 'eu' });
  let tenantMissing;
  try { store.inventoryFacts({ orgId: 'acme' }); tenantMissing = 'no-throw'; }
  catch (error) { tenantMissing = String(error && error.message); }
  const blankTenants = [
    { orgId: '   ', region: 'eu' },
    { orgId: 'acme', region: '\\n\\t ' },
    { orgId: ' \\t ', region: '\\n' },
    { orgId: 123, region: 'eu' },
  ].map((tenant) => {
    try { store.inventoryFacts(tenant); return { tenant, error: 'no-throw' }; }
    catch (error) { return { tenant, error: String(error && error.message) }; }
  });
  const spaced = store.inventoryFacts({ orgId: ' acme ', region: ' eu' });
  out = { facts, tenantMissing, blankTenants, spacedTotal: spaced.totalRevisions };`);
  assert.equal(out.error, undefined);
  assert.deepEqual(out.facts.byState, { ACTIVE: 601, CANDIDATE: 3, REVOKED: 0, SUPERSEDED: 1, CONFLICT: 1 });
  assert.equal(out.facts.totalRevisions, 606); // 6 专项 + 600 批量；k1r1（NULL 旧 namespace）与他租户两行不可见
  assert.equal(out.facts.distinctItems, 6);
  assert.equal(out.facts.latestRevisions, 6);
  assert.equal(out.facts.historyRevisions, 600);
  assert.equal(out.facts.nonCardRevisions, 602); // k1r2 + k3 + 600 批量
  assert.equal(out.facts.incompleteCardRevisions, 2); // k2 + k5
  assert.equal(out.facts.unparseableRevisions, 1); // k4
  assert.equal(out.facts.heldCandidates, 2); // k2（acme/eu hold）+ k4；acme/us 的 hold 不串入
  assert.equal(out.tenantMissing, 'KNOWLEDGE_INVENTORY_TENANT_REQUIRED'); // 强制精确租户，无通配
  for (const item of out.blankTenants)
    assert.equal(item.error, 'KNOWLEDGE_INVENTORY_TENANT_REQUIRED', JSON.stringify(item.tenant)); // 空白/非字符串拒绝，不静默 0
  assert.equal(out.spacedTotal, 0); // 带空白但非空 ID 原样精确匹配：不 trim、不回退旧空 namespace
});

// 「不可用不静默 0」的表级路径（holds 表缺失）在正式 schema 已建表后，无法在不违反禁 DROP 的
// 前提下构造：该保障由 SQL 错误原样上抛（inventory.ts 不捕获、不折算成 0）+ 上条用例的查询路径
// 覆盖；复审可在 src/pg/store/inventory.ts 确认无 try/catch 吞查询错误。
