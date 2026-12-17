/** pg-fixture 统一入口冒烟：schema 作用域连接串（默认灌 control-schema.sql，传 [] 建空 schema）
 *  与统一物理库入口（本轮库族随机名，返回的连接串可被 PgConnection 直连）。只依赖隔离器本轮
 *  实例（node scripts/lib/isolated-pg.cjs 包装），PG 不可用则 skip。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixtureDatabase, openFixtureSchema, openFixtureSchemaUrl } from './pg-fixture.js';
import { PgConnection } from '../src/pg/pg-connection.js';

/** 连接串的 query 段（含首个 ?）：统一入口的连接串恰好只有一个 query。 */
const queryOf = (url: string): string => url.slice(url.indexOf('?'));

/** 当前 search_path 指到的 schema 名。 */
const currentSchema = (db: PgConnection): string =>
  String((db.prepare('SELECT current_schema()::text AS s').get() as { s: string }).s);

/** pg_tables 口径：某 schema 的表数。 */
const tableCountIn = (db: PgConnection, schema: string): number =>
  Number((db.prepare('SELECT count(*)::int AS n FROM pg_tables WHERE schemaname=?').get(schema) as { n: number }).n);

test('schema 作用域连接串以 ?options= 查询收尾，连上即目标 schema 且默认 DDL 已灌入', (t) => {
  const url = openFixtureSchemaUrl(t, 'unified');
  const query = queryOf(url);
  assert.ok(query.startsWith('?options='), '连接串以 ?options= 开头的 query 收尾');
  const options = new URLSearchParams(query.slice(1)).get('options') ?? '';
  const schema = options.replace(/^-c search_path=/, '');
  assert.ok(schema.length > 0, 'options 查询携带目标 schema');
  const conn = new PgConnection(url);
  try {
    assert.equal(currentSchema(conn), schema, 'options 查询透传生效：current_schema 即连接串里的 schema');
    assert.ok(tableCountIn(conn, schema) > 0, '默认灌 control-schema.sql：pg_tables 里该 schema 表数大于 0');
  } finally {
    conn.close();
  }
});

test('schemaFiles 传空数组建空 schema：连上即目标 schema 且表数为 0', (t) => {
  const { url, schema } = openFixtureSchema(t, 'unified-empty', { schemaFiles: [] });
  const conn = new PgConnection(url);
  try {
    assert.equal(currentSchema(conn), schema, '返回的连接串与 schema 名一致');
    assert.equal(tableCountIn(conn, schema), 0, '空 schema：pg_tables 里该 schema 表数为 0');
  } finally {
    conn.close();
  }
});

test('统一物理库入口：本轮库族随机名可直接连上，返回连接串与库名一致', (t) => {
  // 先用统一 schema 入口探活（PG 不可用在此 skip），后面的入口不走抛错路径。
  openFixtureSchemaUrl(t, 'unified-gate', { schemaFiles: [] });
  const result = createFixtureDatabase({ prefix: 'unified' });
  assert.ok(result.database.startsWith('ecctlx_t_'), '默认库名在本轮库族（ecctlx_t_ 前缀 + slug + 随机段）');
  const conn = new PgConnection(result.url);
  try {
    assert.equal(String((conn.prepare('SELECT current_database()::text AS d').get() as { d: string }).d), result.database, '返回的连接串直连的就是新库');
  } finally {
    conn.close();
  }
});
