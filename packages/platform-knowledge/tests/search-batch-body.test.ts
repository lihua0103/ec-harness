// 批量取正文：ftsPage 对当前页 refs 只发一次 IN 查询取回正文，按 refs 原顺序组装；
// 缺失行跳过、空页不发查询（与原逐条 get 行为一致）。
// 运行：node packages/platform-knowledge/scripts/run-tests.mjs tests/search-batch-body.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { ftsPage } from '../src/pg/store/search.ts';
import { digest, normalizeDraft } from '../src/schema.ts';

type Row = Record<string, unknown>;

function recordRow(id: string, revision: number, title: string): Row {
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
    org_id: null,
    region: null,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

function refRow(id: string, revision: number): Row {
  return { id, revision, digest: 'ref-digest', state: 'ACTIVE' };
}

function fakeConn(refRows: Row[], bodyRows: Row[]): { conn: unknown; calls: Array<{ sql: string; args: unknown[] }> } {
  const calls: Array<{ sql: string; args: unknown[] }> = [];
  const conn = {
    query(sql: string, args?: unknown[]) {
      calls.push({ sql: String(sql), args: args ?? [] });
      return calls.length === 1 ? refRows : bodyRows;
    },
    execute() {
      throw new Error('检索夹具不应执行写语句');
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
  };
  return { conn, calls };
}

test('当前页正文一次批量取回，按 refs 顺序组装', () => {
  const refs = [refRow('k1', 1), refRow('k2', 1), refRow('k3', 1)];
  const { conn, calls } = fakeConn(refs, [recordRow('k2', 1, '标题二'), recordRow('k1', 1, '标题一')]);
  const page = ftsPage(conn as never, '"甲"', ['ACTIVE'], 'kb-bench', undefined, {}, 0, 2);
  assert.equal(calls.length, 2, 'refs 查询 + 一次批量正文查询');
  assert.match(calls[1].sql, /\(id, revision\) IN \(\(\?,\?\),\(\?,\?\)\)/, '批量占位符');
  assert.deepEqual(calls[1].args, ['k1', 1, 'k2', 1]);
  assert.deepEqual(page.items.map((item) => item.knowledgeId), ['k1', 'k2'], '顺序按 refs 而非返回行序');
  assert.deepEqual(page.items.map((item) => item.title), ['标题一', '标题二']);
  assert.equal(page.total, 3);
});

test('缺失正文行跳过；空页不发正文查询', () => {
  const refs = [refRow('k1', 1), refRow('k2', 1), refRow('k3', 1)];
  const missing = fakeConn(refs, []);
  const page = ftsPage(missing.conn as never, '"甲"', ['ACTIVE'], 'kb-bench', undefined, {}, 2, 2);
  assert.equal(missing.calls.length, 2);
  assert.deepEqual(page.items, [], '缺失行与原 get 返回 undefined 一致');
  assert.equal(page.refs.length, 3);

  const empty = fakeConn(refs, []);
  const emptyPage = ftsPage(empty.conn as never, '"甲"', ['ACTIVE'], 'kb-bench', undefined, {}, 5, 2);
  assert.equal(empty.calls.length, 1, '空页只有 refs 查询');
  assert.deepEqual(emptyPage.items, []);
});
