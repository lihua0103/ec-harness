/** pg-fixture 隔离回归：夹具不再每例建库，只在本轮隔离实例的应用库里做 schema 分流。
 *  覆盖：两个并行夹具的同名表互不可见；事务型失败回滚零残留、提交型失败收尾只记回收候选
 *  不删除（测试进程零危险 SQL，隔离实例停止时随自建数据目录统一回收）；目标 schema 外的
 *  固定哨兵不动；提交型重开同一库仍能读到且 current_schema 仍是目标；语句异常后仍能 close
 *  并入候选；事务型连接拒绝重开。只依赖隔离器本轮实例（node scripts/lib/isolated-pg.cjs
 *  包装），PG 不可用则 skip。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  closeFixtureDb,
  isRunOwnedSchema,
  openFixtureDb,
  openFixtureDbCommitted,
  recycleCandidates,
  reopenFixtureDb,
} from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

/** 目标 schema 外的固定哨兵（固定名，不带本轮前缀）：任何夹具收尾都不得波及。 */
const SENTINEL_SCHEMA = 'ecctlx_sentinel';

/** 应用库里以本例 schema 存在的表名（information_schema 口径，只读）。 */
const tablesIn = (db: PgConnection): string[] =>
  (db.prepare('SELECT table_name AS name FROM information_schema.tables WHERE table_schema=current_schema()')
    .all() as Array<{ name: string }>).map((row) => String(row.name));

/** 物理库名快照（含模板与管理库）：夹具全程不得删库；并发夹具/进程可能新建库（延迟删库
 *  未到期未回收），全局绝对数不可依赖，改按前后快照做相对断言（只增不减 + 本例资源不落为物理库）。 */
const databaseNames = (db: PgConnection): string[] =>
  (db.prepare('SELECT datname AS name FROM pg_database ORDER BY name').all() as Array<{ name: string }>)
    .map((row) => String(row.name));

/** 当前 search_path 指到的 schema 名。 */
const currentSchema = (db: PgConnection): string =>
  String((db.prepare('SELECT current_schema()::text AS s').get() as { s: string }).s);

/** 未提交期间本例 schema 是否已泄漏到事务外（用独立提交型连接查 information_schema）。 */
const schemaVisibleOutside = (t: TestContext, name: string): boolean => {
  const observer = openFixtureDbCommitted(t, 'observe');
  try {
    const hit = observer.prepare('SELECT 1 AS one FROM information_schema.schemata WHERE schema_name=?').get(name);
    return hit !== undefined;
  } finally {
    closeFixtureDb(observer);
  }
};

/** 固定哨兵：独立于本轮前缀的 schema + 一行标记，收尾操作前后必须原样。 */
const plantSentinel = (db: PgConnection): void => {
  db.exec(`CREATE SCHEMA IF NOT EXISTS ${SENTINEL_SCHEMA}`);
  db.exec(`CREATE TABLE IF NOT EXISTS ${SENTINEL_SCHEMA}.guard_marker (k text primary key, v text not null)`);
  db.prepare(
    `INSERT INTO ${SENTINEL_SCHEMA}.guard_marker(k, v) VALUES('guard', 'untouched') ON CONFLICT (k) DO NOTHING`,
  ).run();
};

const sentinelValue = (db: PgConnection): string | undefined =>
  (db.prepare(`SELECT v FROM ${SENTINEL_SCHEMA}.guard_marker WHERE k='guard'`).get() as { v: string } | undefined)?.v;

test('两个并行夹具的同名表互不可见，各自只读到自己的行', (t) => {
  const a = openFixtureDb(t, 'iso');
  const b = openFixtureDb(t, 'iso');
  try {
    for (const [db, tag] of [[a, 'a'], [b, 'b']] as Array<[PgConnection, string]>) {
      assert.ok(isRunOwnedSchema(currentSchema(db)), '夹具 schema 必须带本轮唯一前缀');
      db.exec('CREATE TABLE shared_thing (id integer primary key, tag text not null)');
      db.prepare('INSERT INTO shared_thing(id, tag) VALUES(1, ?)').run(tag);
    }
    const read = (db: PgConnection): string | undefined =>
      (db.prepare('SELECT tag FROM shared_thing WHERE id=1').get() as { tag: string } | undefined)?.tag;
    assert.equal(read(a), 'a');
    assert.equal(read(b), 'b');
    // information_schema 口径：同名表在两个 schema 里各存一份，互相不串。
    assert.deepEqual(tablesIn(a).filter((name) => name === 'shared_thing'), ['shared_thing']);
    assert.deepEqual(tablesIn(b).filter((name) => name === 'shared_thing'), ['shared_thing']);
  } finally {
    closeFixtureDb(a);
    closeFixtureDb(b);
  }
});

test('事务型失败回滚零残留；提交型失败收尾只记回收候选不删除，哨兵原样、物理库相对基线不删', (t) => {
  const first = openFixtureDbCommitted(t, 'residue');
  const baseline = databaseNames(first);
  plantSentinel(first);
  try {
    // 事务型「失败」现场：建表后不提交，直接按失败路径 close（回滚）。
    const tx = openFixtureDb(t, 'residue');
    const txSchema = currentSchema(tx);
    tx.exec('CREATE TABLE doomed (id integer primary key)');
    closeFixtureDb(tx);
    assert.equal(schemaVisibleOutside(t, txSchema), false, '事务型失败后 schema 不得残留');

    // 提交型「失败」现场：收尾不删除 schema，已提交数据仍在，候选进入本轮回收记账
    //（真正回收是隔离实例停止时随自建数据目录整目录进行，测试进程零危险 SQL）。
    const committed = openFixtureDbCommitted(t, 'residue');
    const committedSchema = currentSchema(committed);
    committed.exec('CREATE TABLE sticky (id integer primary key)');
    committed.prepare('INSERT INTO sticky(id) VALUES(?)').run(1);
    closeFixtureDb(committed);
    assert.ok(isRunOwnedSchema(committedSchema), '提交型 schema 必须带本轮唯一前缀');
    assert.equal(schemaVisibleOutside(t, committedSchema), true, '提交型收尾后 schema 仍在（停实例统一回收）');
    assert.ok(recycleCandidates().includes(committedSchema), '提交型收尾必须把本例 schema 记入回收候选');

    // 目标 schema 外的固定哨兵原样；观察连接仍在且健康；物理库相对基线只增不减：
    // 并发夹具/进程可能建库（延迟删库未到期），绝对数不可依赖；本例资源（事务回滚与提交型
    // schema）是应用库内的 schema，若以物理库形态出现即夹具回退成每例建库。
    assert.notEqual(committedSchema, SENTINEL_SCHEMA);
    assert.equal(sentinelValue(first), 'untouched', '夹具收尾不得波及目标 schema 外的固定哨兵');
    const after = databaseNames(first);
    assert.ok(
      after.every((name) => baseline.includes(name)),
      '夹具全程不得删库（事务失败回滚零残留的物理库面）',
    );
    const appeared = after.filter((name) => !baseline.includes(name));
    assert.ok(
      !appeared.includes(txSchema) && !appeared.includes(committedSchema),
      '本例资源不得以物理库形态出现（夹具不建库）',
    );
    // 随机 token 口径补强：完整 schema 名的 includes 只能抓「库名=完整 schema 名」这一种退化；
    // 库名不带完整 schema 名（截断/派生命名）时靠 schema 名里这段随机 token 检出——本例夹具
    // 若退化成按例建物理库，新库名必然携带本例 schema 名里的随机 token。
    const txToken = txSchema.split('_').at(-1) ?? '';
    const committedToken = committedSchema.split('_').at(-1) ?? '';
    assert.ok(
      appeared.every((name) => !name.includes(txToken) && !name.includes(committedToken)),
      '新出现的物理库名不得携带本例 schema 的随机 token（检出夹具退化成建物理库但库名不带 schema 名）',
    );
  } finally {
    closeFixtureDb(first);
    // finally + t.after 双调用：close 幂等，第二次纯断连不上抛。
    t.after(() => {
      closeFixtureDb(first);
    });
  }
});

test('提交型夹具重开同一库仍能读到，重建连接 current_schema 仍是目标，事务型重开被拒', (t) => {
  const first = openFixtureDbCommitted(t, 'reopen');
  const schema = currentSchema(first);
  assert.ok(isRunOwnedSchema(schema), '提交型 schema 必须带本轮唯一前缀');
  try {
    first.exec('CREATE TABLE persisted (id integer primary key, note text not null)');
    first.prepare('INSERT INTO persisted(id, note) VALUES(?, ?)').run(1, '跨连接仍在');
    const reopened = reopenFixtureDb(first);
    try {
      assert.equal(currentSchema(reopened), schema, '重建连接后 current_schema 必须仍是目标 schema');
      const row = reopened.prepare('SELECT note FROM persisted WHERE id=1').get() as { note: string };
      assert.equal(row.note, '跨连接仍在');
    } finally {
      closeFixtureDb(reopened);
    }
    // 事务型连接不允许偷偷重开成提交语义。
    const tx = openFixtureDb(t, 'reopen');
    try {
      assert.throws(() => reopenFixtureDb(tx), /openFixtureDbCommitted/);
    } finally {
      closeFixtureDb(tx);
    }
  } finally {
    closeFixtureDb(first);
  }
});

test('语句异常后仍能 close 并入回收候选；归属漂移在 close 上抛且候选已记账', (t) => {
  // 异常现场：中途语句失败不影响收尾，close 幂等且候选已入账。
  const boomed = openFixtureDbCommitted(t, 'boom');
  const boomSchema = currentSchema(boomed);
  boomed.exec('CREATE TABLE keepme (id integer primary key)');
  assert.throws(() => boomed.exec('INSERT INTO missing_table (id) VALUES (1)'), /missing_table/);
  closeFixtureDb(boomed);
  closeFixtureDb(boomed);
  assert.ok(recycleCandidates().includes(boomSchema), '语句异常后 close 仍把本例 schema 记入回收候选');
  assert.equal(schemaVisibleOutside(t, boomSchema), true, '语句异常路径同样不删除 schema');

  // 归属漂移现场：search_path 被挪走后 close 必须上抛（异常不吞），候选仍已按创建记录入账。
  const stray = openFixtureDbCommitted(t, 'stray');
  const straySchema = currentSchema(stray);
  stray.exec('SET search_path TO public');
  assert.throws(() => closeFixtureDb(stray), /不一致/, '归属漂移必须上抛，不得静默记账');
  assert.ok(recycleCandidates().includes(straySchema), '漂移连接的 schema 仍按创建记录入候选');
  // 漂移上抛后连接已脱离：重复 close 幂等成纯断连，不再上抛。
  closeFixtureDb(stray);
});

test('延迟删库清单写失败必须上抛：记账丢失=资源泄漏，不得静默吞错', async () => {
  const { deferDatabaseDrop } = await import('./pg-fixture.js');
  const boom = () => { throw new Error('EACCES: 模拟清单不可写'); };
  assert.throws(() => deferDatabaseDrop('deferred_boom_db', boom), /写入失败.*未记账.*保留现场/s);
});
