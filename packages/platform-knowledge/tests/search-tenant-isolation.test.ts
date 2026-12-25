// 全文检索租户隔离（CODE-REVIEW-20261221 K-01 + K-14 统一口径）：唯一索引 kr_namespace(org_id,region,id,revision)
// 允许两租户同 id+revision，ftsPage 的终表 JOIN、正文批量查询与正文 Map 键必须带租户身份，
// 他租户同键行不得混入 refs（digest/state）、不得覆盖当前租户正文、不得虚增 total。
// 夹具行全部视为命中谓词/状态/作用域；假连接只模拟与本缺陷相关的机制：
// 终表 JOIN 未按租户钉住行身份（IS NOT DISTINCT FROM x.org_id）时按缺陷形态把同 (id,revision)
// 的所有租户行拼进结果；正文查询未带租户条件时同键所有租户行都返回。SQL 文本另有逐字断言兜底。
// 运行：node packages/platform-knowledge/scripts/run-tests.mjs tests/search-tenant-isolation.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { ftsPage } from '../src/pg/store/search.ts';
import { digest, normalizeDraft } from '../src/schema.ts';

type Row = Record<string, unknown>;
type Tenant = { orgId: string; region: string };

function recordRow(id: string, revision: number, orgId: string | null, region: string | null, title: string): Row {
  const body = normalizeDraft({
    knowledgeId: id,
    scope: 'plugin',
    pluginId: 'kb-bench',
    kind: 'technical_method',
    title,
    problemSignal: 'signal',
    cause: 'cause',
    method: 'method',
    scenarios: [],
    edc: [],
    topics: [],
    preconditions: [],
    notApplicable: [],
    counterexamples: [],
    sources: [],
    ...(orgId !== null ? { orgId } : {}),
    ...(region !== null ? { region } : {}),
  });
  return {
    id,
    revision,
    digest: digest(body),
    state: 'ACTIVE',
    body: JSON.stringify(body),
    scope: 'plugin',
    plugin_id: 'kb-bench',
    project_id: null,
    org_id: orgId,
    region,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

function tenantIsolationConn(rows: Row[], tenant?: Tenant): { conn: unknown; calls: Array<{ sql: string; args: unknown[] }> } {
  const calls: Array<{ sql: string; args: unknown[] }> = [];
  // K-14：有租户上下文精确匹配（NULL 旧行不可见）；'' 上下文经 COALESCE 匹配 ''/NULL 旧行。
  const visible = (row: Row): boolean =>
    !tenant ||
    ((row.org_id ?? '') === tenant.orgId && (row.region ?? '') === tenant.region);
  const conn = {
    query(sql: string, args?: unknown[]) {
      calls.push({ sql: String(sql), args: args ?? [] });
      const text = String(sql);
      if (text.includes('WITH matched AS')) {
        const pinned = text.includes('IS NOT DISTINCT FROM x.org_id');
        const tenantFiltered = text.includes("COALESCE(r.org_id,'')=?");
        const pool = rows.filter((row) => (tenantFiltered ? visible(row) : true));
        const newest = new Map<string, number>();
        for (const row of pool) {
          const id = String(row.id);
          const revision = Number(row.revision);
          if (!newest.has(id) || (newest.get(id) as number) < revision) newest.set(id, revision);
        }
        return pool
          .filter((row) => newest.get(String(row.id)) === Number(row.revision))
          .flatMap((row) =>
            pinned ? [row] : rows.filter((r) => r.id === row.id && r.revision === row.revision),
          );
      }
      const tupleCount = (text.match(/\(\?,\?\)/g) ?? []).length;
      const flat = args ?? [];
      const keys = new Set<string>();
      for (let i = 0; i < tupleCount; i++) keys.add(`${String(flat[2 * i])}:${Number(flat[2 * i + 1])}`);
      const tenantFiltered = text.includes("COALESCE(org_id,'')=?");
      return rows.filter(
        (row) => keys.has(`${String(row.id)}:${Number(row.revision)}`) && (tenantFiltered ? visible(row) : true),
      );
    },
    execute() {
      throw new Error('租户隔离夹具不应执行写语句');
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
  };
  return { conn, calls };
}

const TENANT_A: Tenant = { orgId: 'org-a', region: 'r-a' };
const TENANT_B: Tenant = { orgId: 'org-b', region: 'r-b' };

test('同 id+revision 双租户：refs 只含本租户行，digest/state 不混入他租户，total 不虚增', () => {
  const a2 = recordRow('k1', 2, TENANT_A.orgId, TENANT_A.region, 'A 新版');
  const rows = [
    recordRow('k1', 1, TENANT_A.orgId, TENANT_A.region, 'A 旧版'),
    a2,
    recordRow('k1', 2, TENANT_B.orgId, TENANT_B.region, 'B 新版'),
    recordRow('k1', 1, TENANT_B.orgId, TENANT_B.region, 'B 旧版'),
  ];
  const { conn, calls } = tenantIsolationConn(rows, TENANT_A);
  const page = ftsPage(conn as never, '"共享检索词"', ['ACTIVE'], 'kb-bench', undefined, {}, 0, 10, TENANT_A);
  assert.equal(page.total, 1, '同 id 双租户只计本租户最新修订一条');
  assert.equal(page.refs.length, 1);
  assert.equal(page.refs[0].id, 'k1');
  assert.equal(page.refs[0].revision, 2);
  assert.equal(page.refs[0].digest, a2.digest, 'digest 取本租户行');
  assert.equal(page.refs[0].state, 'ACTIVE');
  assert.deepEqual(page.items.map((item) => item.title), ['A 新版']);
  assert.match(calls[0].sql, /IS NOT DISTINCT FROM x\.org_id AND r\.region IS NOT DISTINCT FROM x\.region/, '终表 JOIN 钉住行租户身份');
});

test('tenant B 同查询只取 B 行', () => {
  const b2 = recordRow('k1', 2, TENANT_B.orgId, TENANT_B.region, 'B 新版');
  const rows = [
    recordRow('k1', 2, TENANT_A.orgId, TENANT_A.region, 'A 新版'),
    b2,
  ];
  const { conn } = tenantIsolationConn(rows, TENANT_B);
  const page = ftsPage(conn as never, '"共享检索词"', ['ACTIVE'], 'kb-bench', undefined, {}, 0, 10, TENANT_B);
  assert.equal(page.total, 1);
  assert.equal(page.refs[0].digest, b2.digest);
  assert.deepEqual(page.items.map((item) => item.title), ['B 新版']);
});

test('正文批量查询带租户条件且参数顺序正确；正文键含行租户', () => {
  const rows = [
    recordRow('k1', 2, TENANT_A.orgId, TENANT_A.region, 'A 新版'),
    recordRow('k1', 2, TENANT_B.orgId, TENANT_B.region, 'B 新版'),
  ];
  const { conn, calls } = tenantIsolationConn(rows, TENANT_A);
  const page = ftsPage(conn as never, '"共享检索词"', ['ACTIVE'], 'kb-bench', undefined, {}, 0, 10, TENANT_A);
  assert.match(calls[1].sql, /\(id, revision\) IN \(\(\?,\?\)\) AND COALESCE\(org_id,''\)=\? AND COALESCE\(region,''\)=\?/);
  assert.deepEqual(calls[1].args, ['k1', 2, TENANT_A.orgId, TENANT_A.region], '元组在前、租户参数在后');
  assert.equal(page.items.length, 1);
  assert.deepEqual(page.items.map((item) => item.title), ['A 新版']);
});

test("K-14：有租户上下文对 NULL 遗留行不可见；'' 上下文经 COALESCE 仍可见 ''/NULL 旧行", () => {
  const legacy = recordRow('k1', 5, null, null, '遗留共享行');
  const rows = [recordRow('k1', 2, TENANT_A.orgId, TENANT_A.region, 'A 行'), legacy];
  const { conn, calls } = tenantIsolationConn(rows, TENANT_A);
  const page = ftsPage(conn as never, '"共享检索词"', ['ACTIVE'], 'kb-bench', undefined, {}, 0, 10, TENANT_A);
  assert.equal(page.total, 1, '有租户上下文精确匹配：NULL 遗留行不可见，只余本租户行');
  assert.equal(page.refs[0].digest, rows[0].digest);
  assert.deepEqual(page.items.map((item) => item.title), ['A 行']);
  assert.match(calls[1].sql, /COALESCE\(org_id,''\)=\?/, '正文查询与筛选同口径');

  const blank = tenantIsolationConn(rows, { orgId: '', region: '' });
  const blankPage = ftsPage(blank.conn as never, '"共享检索词"', ['ACTIVE'], 'kb-bench', undefined, {}, 0, 10, { orgId: '', region: '' });
  assert.equal(blankPage.total, 1, "'' 上下文经 COALESCE 命中 NULL 旧行（'A 行' 归一后不匹配 ''）");
  assert.deepEqual(blankPage.items.map((item) => item.title), ['遗留共享行']);
});
