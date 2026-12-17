// withRollbackFixture 自身的护栏与回滚语义：隔离校验拒绝裸跑、嵌套事务写入例末回滚、
// 断言错误透传、异步回调拒绝；100 轮同一连接写读回滚后 pg_database 数与代表表
// relfilenode 不变、仍在本轮隔离库内（零建库、预建表稳定复用）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { withRollbackFixture, resolveIsolatedPgConfig } from './pg-rollback-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const SCHEMA = 'pcr_rollback_fixture';

/** 预建代表表：预初始化一次（自动提交），例间只回滚写入，稳定复用。 */
const initProbeTable = (db: PgConnection): void => {
  db.exec('CREATE TABLE IF NOT EXISTS rb_probe (id integer PRIMARY KEY, tag text)');
};

const probeCount = (db: PgConnection): number =>
  Number(db.prepare('SELECT count(*) AS n FROM rb_probe').get()?.n);

test('隔离校验：缺运行器标记/非回环/用户与库名不符一律拒绝并提示隔离启动命令', () => {
  assert.throws(() => resolveIsolatedPgConfig({}), /isolated-pg\.cjs/);
  assert.throws(() => resolveIsolatedPgConfig({ EC_TEST_PG_RUN: 'zz' }), /EC_TEST_PG_RUN/);
  assert.throws(
    () => resolveIsolatedPgConfig({ EC_TEST_PG_RUN: '0123456789ab', PG_TEST_HOST: '10.0.0.8' }),
    /回环/,
  );
  assert.throws(
    () => resolveIsolatedPgConfig({
      EC_TEST_PG_RUN: '0123456789ab', PG_TEST_HOST: '127.0.0.1', PG_TEST_USER: 'postgres',
    }),
    /用户/,
  );
  assert.throws(
    () => resolveIsolatedPgConfig({
      EC_TEST_PG_RUN: '0123456789ab', PG_TEST_HOST: '127.0.0.1', PG_TEST_USER: 'ec_dsh_test',
      PG_TEST_DATABASE: 'postgres',
    }),
    /不是隔离运行器库/,
  );
});

test('嵌套 db.transaction 的写入例末随外层回滚，两轮同 schema 例间互不可见', (t) => {
  withRollbackFixture(t, SCHEMA, initProbeTable, (db) => {
    db.transaction(() => {
      db.prepare('INSERT INTO rb_probe (id, tag) VALUES (?, ?)').run(1, 'nested-round');
    });
    assert.equal(probeCount(db), 1);
    assert.equal(
      String(db.prepare('SELECT current_database() AS d').get()?.d),
      process.env.PG_TEST_DATABASE,
    );
  });
  withRollbackFixture(t, SCHEMA, initProbeTable, (db) => {
    assert.equal(probeCount(db), 0); // 上一例的写入已回滚，预建表还在
  });
});

test('回调内抛出的断言错误原样透传且事务已回滚', (t) => {
  const boom = new Error('用户断言失败标识');
  assert.throws(
    () => withRollbackFixture(t, SCHEMA, initProbeTable, (db) => {
      db.prepare('INSERT INTO rb_probe (id, tag) VALUES (?, ?)').run(2, 'before-boom');
      throw boom;
    }),
    (error: unknown) => error === boom,
  );
  withRollbackFixture(t, SCHEMA, initProbeTable, (db) => {
    assert.equal(probeCount(db), 0);
  });
});

test('异步回调被拒绝', (t) => {
  assert.throws(
    () => withRollbackFixture(t, SCHEMA, initProbeTable, () => Promise.resolve()),
    /同步/,
  );
});

test('100 轮同一连接事务内写1行读回再回滚，首尾 pg_database 数与代表表 relfilenode 不变', (t) => {
  withRollbackFixture(t, SCHEMA, initProbeTable, (db) => {
    const databaseCount = (): number =>
      Number(db.prepare('SELECT count(*) AS n FROM pg_database').get()?.n);
    const probeRelfilenode = (): string => String(db.prepare(
      'SELECT relfilenode FROM pg_class WHERE relnamespace = \'pcr_rollback_fixture\'::regnamespace AND relname = \'rb_probe\'',
    ).get()?.relfilenode);
    const databasesBefore = databaseCount();
    const relfilenodeBefore = probeRelfilenode();
    const roundMarker = Symbol('轮内回滚标识');
    for (let round = 0; round < 100; round++) {
      try {
        db.transaction(() => {
          db.prepare('INSERT INTO rb_probe (id, tag) VALUES (?, ?)').run(round, `round-${round}`);
          assert.equal(
            db.prepare('SELECT tag FROM rb_probe WHERE id = ?').get(round)?.tag,
            `round-${round}`,
          );
          throw roundMarker; // 本轮即回滚
        });
        throw new Error(`第 ${round} 轮事务竟然提交了`);
      } catch (error) {
        if (error !== roundMarker) throw error;
      }
    }
    assert.equal(probeCount(db), 0); // 100 轮写入全部回滚
    assert.equal(databaseCount(), databasesBefore); // 零建库
    assert.equal(probeRelfilenode(), relfilenodeBefore); // 预建表稳定复用
    assert.equal(
      String(db.prepare('SELECT current_database() AS d').get()?.d),
      process.env.PG_TEST_DATABASE,
    );
  });
});
