// 防漂移：NFR-01 PG 基准的正文谓词必须与产品实现逐字一致。
// 产品侧在 tsx 下加载 ftsPage / searchChunksFts，用假连接捕获生成的 SQL；基准侧直接调用
// scripts/knowledge-retrieval-benchmark.mjs 导出的 pgBodyPredicate。两侧空白归一后逐字比对。
// 运行：node scripts/run-tests.mjs tests/knowledge-benchmark-predicate-parity.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { ftsPage } from '../src/pg/store/search.ts';
import { searchChunksFts } from '../src/pg/store/corpus.ts';
import { pgBodyPredicate } from '../../../scripts/knowledge-retrieval-benchmark.mjs';

// 单字 / 双字 / 三字+ / 含 LIKE 元字符，覆盖方案 D 的全部分支与转义。
const TERMS = ['甲', '甲乙', '甲乙丙', 'a%b_c\\d'];

type Captured = { sql: string; args: unknown[] };

function captureConn(): { conn: unknown; calls: Captured[] } {
  const calls: Captured[] = [];
  const conn = {
    query(sql: string, args?: unknown[]) {
      calls.push({ sql: String(sql), args: args ?? [] });
      return [];
    },
    execute() {
      throw new Error('parity 夹具不应执行写语句');
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
  };
  return { conn, calls };
}

function normalize(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function benchPredicate(term: string): { sql: string; args: string[] } {
  const args: string[] = [];
  const add = (value: string) => {
    args.push(value);
    return '?';
  };
  return { sql: normalize(pgBodyPredicate(term, add)), args };
}

function productRevisionPredicate(term: string): { sql: string; args: unknown[] } {
  const { conn, calls } = captureConn();
  ftsPage(conn as never, `"${term}"`, ['ACTIVE'], 'kb-bench', 'kb-project-0', {}, 0, 10);
  const call = calls[0];
  assert.ok(call, `ftsPage 未发出查询：${term}`);
  const flat = normalize(call.sql);
  const match = /WHERE \((.+?)\) AND r\.state/.exec(flat);
  assert.ok(match, `未从 ftsPage SQL 中提取到正文谓词：${flat.slice(0, 120)}`);
  return { sql: normalize(match[1]), args: call.args };
}

function productChunkPredicate(term: string): { sql: string; args: unknown[] } {
  const { conn, calls } = captureConn();
  searchChunksFts(conn as never, `"${term}"`, 0, 10);
  const call = calls[0];
  assert.ok(call, `searchChunksFts 未发出查询：${term}`);
  const flat = normalize(call.sql);
  const match = /WHERE \((.+?)\)(?: AND| ORDER BY)/.exec(flat);
  assert.ok(match, `未从 searchChunksFts SQL 中提取到正文谓词：${flat.slice(0, 120)}`);
  return { sql: normalize(match[1]), args: call.args };
}

test('NFR-01 基准 PG 正文谓词与产品 search.ts 逐字一致', () => {
  for (const term of TERMS) {
    const bench = benchPredicate(term);
    const product = productRevisionPredicate(term);
    assert.equal(bench.sql, product.sql, `term=${term}`);
    assert.deepEqual(bench.args, [product.args[0]], `term=${term} 参数`);
  }
});

test('NFR-01 基准 PG 正文谓词与产品 corpus.ts 逐字一致（列别名归一）', () => {
  for (const term of TERMS) {
    const bench = benchPredicate(term);
    const product = productChunkPredicate(term);
    assert.equal(bench.sql, normalize(product.sql.replace(/\bc\.body/g, 'r.body')), `term=${term}`);
    assert.deepEqual(bench.args, [product.args[0]], `term=${term} 参数`);
  }
});
