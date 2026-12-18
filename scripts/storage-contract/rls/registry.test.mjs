// storage-contract 行级安全登记自测：checkRlsRegistry 每条规则一个夹具用例（合成数据，无建库），
// 再做登记表 × 源码 CREATE TABLE 的静态双向对账——源码新加了表没登记、登记了源码没有的表，这里都会红。
// 不是业务验收。规则原文见 registry-check.mjs 头注释；负测文件存在性用 docs 下不存在的路径做反例夹具。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRlsRegistry } from './registry-check.mjs';
import { RLS_REGISTRY } from './registry.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/** 只匹配真 DDL：表名后必须紧跟建表括号，避免数到注释里提及的 CREATE TABLE。 */
const CREATE_TABLE = /CREATE TABLE (?:IF NOT EXISTS )?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;

/** 从一个包的建表源文件里提取全部用户表名（去重、排序）。 */
function extractTables(packageSrc, fileNames) {
  const tables = new Set();
  for (const name of fileNames) {
    const text = readFileSync(join(REPO_ROOT, packageSrc, name), 'utf8');
    for (const match of text.matchAll(CREATE_TABLE)) tables.add(match[1]);
  }
  return [...tables].sort();
}

/**
 * 控制面：src 顶层文件名含 schema 的文件（schema-tables.ts 等）承载大部分建表语句；
 * 另有 13 个子目录 schema 文件由 store.ts 的 v8 阶梯（applyLevel8）apply，这里显式列出。
 * 故意不做递归扫描：递归会带进不在控制面空库里的建表文件，导致静态对账多算。
 * 整库 DDL（pg/control-schema.sql）一并纳入对账：governed_session_subjects / run_context_summaries /
 * run_corrections 等表只在整库 SQL 建出，src 下没有对应建表文件，漏掉会与登记对不上。
 */
const controlTables = [
  ...new Set([
    ...extractTables(
      'packages/platform-control/src',
      [
    ...readdirSync(join(REPO_ROOT, 'packages/platform-control/src')).filter((name) => name.endsWith('.ts') && name.includes('schema')),
    'api-data/idempotency-schema.ts',
    'api-data/issue-answer-schema.ts',
    'autonomy/decision-policy-schema.ts',
    'autonomy/budget-extension.ts',
    'autonomy/relax-confirmation.ts',
    'autonomy/spot-check-schema.ts',
    'autonomy/work-cancel.ts',
    'scenarios/consult-conclusion.ts',
    'scenarios/relay-wiring.ts',
    'review/defect-pattern-store.ts',
    'review/review-records.ts',
    'collaboration/work-comment-schema.ts',
    'collaboration/work-share-store.ts',
    'cutover/rollback-window.ts',
    'cutover/restore-drill.ts',
    'delivery/candidate-provenance-schema.ts',
    'delivery/delivery-facts-schema.ts',
    'delivery/handoff-schema.ts',
    'delivery/readiness-schema.ts',
    'enterprise/asset-catalog.ts',
    'enterprise/asset-impact.ts',
    'enterprise/quota-governor.ts',
    'enterprise/region-topology.ts',
    'enterprise/release-compat-window.ts',
    'enterprise/slo-targets.ts',
    'enterprise/tenant-directory.ts',
    'fault/fault-catalog-schema.ts',
    'identity/tenant-channel-schema.ts',
    'integration/connector-store.ts',
    'integration/pg-write-ledger.ts',
    'integration/usage-report-schema.ts',
    'isolation/isolation-schema.ts',
    'model/role-model-routing-schema.ts',
    'ops/retention-policy.ts',
    'orchestration/context-budget-schema.ts',
    'project/profile-schema.ts',
    'recovery/recovery-fence-schema.ts',
    'release/default-pointer-schema.ts',
    'review/issue-ledger-schema.ts',
    'review/peer-review-schema.ts',
    'store.ts',
    'task-state/task-state-schema.ts',
    'training/role-evaluation-schema.ts',
    'pg/store/knowledge-authoritative-binding.ts',
    'pg/store/knowledge-work-baseline.ts',
    ],
    ),
    // 整库 DDL：控制面新库一次性建出的全量建表语句（与上面 src 建表去重合并）。
    ...extractTables('packages/platform-control/pg', ['control-schema.sql']),
  ]),
].sort();
/** 知识库：整库 DDL 在 pg/knowledge-schema.sql（新库一次性建出）；src 侧余下的是惰性建表的
 *  子目录 store 文件与握手/绑定 schema，显式列出。顶层 store.ts/schema*.ts 已不带建表语句，
 *  仍纳入扫描兜底：顶层新加建表源文件时这里会自动带上。 */
const knowledgeTables = [
  ...new Set([
    ...extractTables(
      'packages/platform-knowledge/src',
      [
        ...readdirSync(join(REPO_ROOT, 'packages/platform-knowledge/src')).filter((name) => name.endsWith('.ts') && (name === 'store.ts' || name.startsWith('schema'))),
        'authority-store.ts',
        'binding/authoritative-binding-schema.ts',
        'learning/learning-budget-schema.ts',
        'pg/store/usage-facts.ts',
        'pg/store/retrieval-calls.ts',
        'pg/store/revocation-watermark.ts',
      ],
    ),
    // 整库 DDL：知识库新库一次性建出的全量建表语句（与上面 src 建表去重合并）。
    ...extractTables('packages/platform-knowledge/pg', ['knowledge-schema.sql']),
  ]),
].sort();

test('TABLE_UNREGISTERED：库里有表没登记 → 违例', () => {
  const { ok, violations } = checkRlsRegistry([entryKnown()], ['known', 'fresh_table']);
  assert.equal(ok, false);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 'TABLE_UNREGISTERED');
  assert.equal(violations[0].table, 'fresh_table');
});

test('ENTRY_STALE：登记了库里不存在的表 → 违例', () => {
  const { ok, violations } = checkRlsRegistry([entryKnown(), entry('gone', { rls: false, reason: 'r' })], ['known']);
  assert.equal(ok, false);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 'ENTRY_STALE');
  assert.equal(violations[0].table, 'gone');
});

test('ENABLED_WITHOUT_NEGATIVE_TEST：启用行级安全但负测清单为空 → 违例', () => {
  const { ok, violations } = checkRlsRegistry([entry('t', { rls: true, negativeTests: [] })], ['t']);
  assert.equal(ok, false);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 'ENABLED_WITHOUT_NEGATIVE_TEST');
});

test('DISABLED_WITHOUT_REASON：未启用行级安全且没写原因 → 违例', () => {
  const { ok, violations } = checkRlsRegistry([entry('t', { rls: false })], ['t']);
  assert.equal(ok, false);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 'DISABLED_WITHOUT_REASON');
});

test('NEGATIVE_TEST_FILE_MISSING：负测清单里的文件不存在 → 违例', () => {
  const entryItem = entry('t', { rls: true, negativeTests: ['docs/不存在的负测-rls-negative.test.ts'] });
  const { ok, violations } = checkRlsRegistry([entryItem], ['t']);
  assert.equal(ok, false);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 'NEGATIVE_TEST_FILE_MISSING');
});

test('NEGATIVE_TEST_PATH_INVALID：绝对路径或跳出仓库根的负测路径 → 违例（防止填假路径）', () => {
  for (const bad of ['C:/Windows/System32/drivers/etc/hosts', '../../outside.test.ts', '/etc/passwd', '  ', 42]) {
    const { ok, violations } = checkRlsRegistry([entry('t', { rls: true, negativeTests: [bad] })], ['t']);
    assert.equal(ok, false, `${JSON.stringify(bad)} 应判违例`);
    assert.deepEqual(violations.map((v) => v.rule), ['NEGATIVE_TEST_PATH_INVALID'], JSON.stringify(violations));
  }
  // 仓库内相对路径（文件存在）仍然通过，规则不是把正常路径也拦掉。
  const okEntry = entry('t', { rls: true, negativeTests: ['scripts/storage-contract/rls/registry-check.mjs'] });
  assert.deepEqual(checkRlsRegistry([okEntry], ['t']), { ok: true, violations: [] });
});

test('DUPLICATE_ENTRY：同一表名登记多条 → 一条违例', () => {
  const { ok, violations } = checkRlsRegistry([entryKnown(), entry('known', { rls: false, reason: '重复条目' })], ['known']);
  assert.equal(ok, false);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 'DUPLICATE_ENTRY');
  assert.equal(violations[0].table, 'known');
});

test('ENTRY_INVALID：条目缺字段（table 缺失 / rls 非布尔）→ 违例', () => {
  const noTable = checkRlsRegistry([{ rls: false, reason: 'r' }], ['t']);
  assert.equal(noTable.ok, false);
  assert.equal(noTable.violations[0].rule, 'ENTRY_INVALID');
  const badRls = checkRlsRegistry([{ table: 't', rls: 'yes' }], ['t']);
  assert.equal(badRls.ok, false);
  assert.equal(badRls.violations[0].rule, 'ENTRY_INVALID');
});

test('登记齐全且条目合法 → ok=true 无违例（含 rls=true 且负测文件存在的形态）', () => {
  const entryItem = entry('t', { rls: true, negativeTests: ['scripts/storage-contract/rls/registry-check.mjs'] });
  const { ok, violations } = checkRlsRegistry([entryKnown(), entryItem], ['known', 't']);
  assert.deepEqual({ ok, violations }, { ok: true, violations: [] });
});

test('静态对账：控制面登记表与源码 CREATE TABLE 一一对应（双向）', () => {
  assert.deepEqual(RLS_REGISTRY.control.map((entryItem) => entryItem.table).sort(), controlTables);
});

test('静态对账：知识库登记表与源码 CREATE TABLE 一一对应（双向）', () => {
  assert.deepEqual(RLS_REGISTRY.knowledge.map((entryItem) => entryItem.table).sort(), knowledgeTables);
});

/** 从 PG 建库脚本里取 tenant_tables 数组的表名（PG 上真正 ENABLE ROW LEVEL SECURITY 的那批）。 */
function pgTenantTables(relativeFile) {
  const text = readFileSync(join(REPO_ROOT, relativeFile), 'utf8');
  const start = text.indexOf('tenant_tables text[] := array[');
  assert.ok(start >= 0, `${relativeFile} 里找不到 tenant_tables 数组`);
  const block = text.slice(start, text.indexOf('];', start));
  return [...block.matchAll(/'([a-z_][a-z0-9_]*)'/g)].map((match) => match[1]).sort();
}

for (const [storeKind, ddl] of [
  ['control', 'packages/platform-control/pg/rls-policies.sql'],
  ['knowledge', 'packages/platform-knowledge/pg/rls-policies.sql'],
]) {
  test(`静态对账：PG DDL 里启用 RLS 的表（${storeKind}）必须登记为 rls=true（双向）`, () => {
    const ddlTables = pgTenantTables(ddl);
    const registered = RLS_REGISTRY[storeKind].filter((entryItem) => entryItem.rls).map((entryItem) => entryItem.table).sort();
    assert.ok(ddlTables.length > 0, `${ddl} 的 tenant_tables 不应为空`);
    assert.deepEqual(registered.filter((table) => !ddlTables.includes(table)), [],
      `${storeKind}：登记为 rls=true 但 PG DDL 没启用的表`);
    assert.deepEqual(ddlTables.filter((table) => !registered.includes(table)), [],
      `${storeKind}：PG DDL 已启用 RLS 但登记表未标 rls=true 的表（新增表漏登记即失败）`);
  });

  test(`负测路径齐备：${storeKind} 每个 rls=true 条目都有仓库内负测文件`, () => {
    const enabled = RLS_REGISTRY[storeKind].filter((entryItem) => entryItem.rls);
    assert.ok(enabled.length > 0, `${storeKind} 应有启用 RLS 的登记条目`);
    for (const entryItem of enabled) {
      assert.ok(Array.isArray(entryItem.negativeTests) && entryItem.negativeTests.length > 0,
        `${entryItem.table} 缺少 negativeTests`);
    }
    assert.deepEqual(checkRlsRegistry(enabled, enabled.map((entryItem) => entryItem.table)), { ok: true, violations: [] },
      '启用行的负测路径必须全部存在且是仓库内相对路径');
  });
}

/** 合法的未启用条目夹具。 */
function entryKnown() {
  return entry('known', { rls: false, reason: '夹具原因：单租户单库文件部署' });
}

/** 构造登记条目：table 必填，其余字段按用例需要给。 */
function entry(table, fields) {
  return { table, ...fields };
}

test('跨平台拒绝盘符相对、UNC、设备、反斜线越界、目录及空字符路径', () => {
  for (const bad of [String.raw`c:\absolute\forbidden.ts`, 'D:relative.ts', String.raw`\\server\share\test.ts`,
    String.raw`\\?\C:\data\test.ts`, String.raw`..\out\file.ts`, String.raw`\rooted.ts`,
    'scripts/../other.ts', 'scripts/storage-contract/rls', 'file:///absolute.ts', 'broken\0.ts']) {
    const out = checkRlsRegistry([entry('t', { rls: true, negativeTests: [bad] })], ['t']);
    assert.deepEqual(out.violations.map(v => v.rule), ['NEGATIVE_TEST_PATH_INVALID']);
  }
});
