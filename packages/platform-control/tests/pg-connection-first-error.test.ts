/** 事务内首个错误优先：后续 25P02 一律回抛已记账的首个真错误，避免顶掉根因。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PgConnection } from '../src/pg/pg-connection.js';
import { openFixtureSchemaUrl } from './pg-fixture.js';

function createSchema(conn: PgConnection): void {
  conn.exec('DROP TABLE IF EXISTS first_err_items');
  conn.exec(`CREATE TABLE first_err_items (
    id integer PRIMARY KEY,
    label text NOT NULL,
    code text NOT NULL,
    CONSTRAINT first_err_items_code_key UNIQUE (code)
  )`);
}

type PgError = Error & { code?: string };

/** 捕获 callback 抛出的错误供断言（不吞错：callback 抛什么就回什么）。 */
function catchError(callback: () => void): PgError {
  try {
    callback();
  } catch (caught) {
    return caught as PgError;
  }
  throw new Error('expected the callback to throw, but it returned normally');
}

test('事务内首错优先：首错 23505 被吞后，后续 25P02 回抛首个错误并带说明', (t) => {
  const conn = new PgConnection(openFixtureSchemaUrl(t, 'firsterr', { schemaFiles: [] }));
  try {
    createSchema(conn);
    conn.prepare('INSERT INTO first_err_items(id,label,code) VALUES(?,?,?)').run(1, 'seed', 'S1');
    const error = catchError(() => conn.transaction(() => {
      try {
        conn.prepare('INSERT INTO first_err_items(id,label,code) VALUES(?,?,?)').run(2, 'dup', 'S1');
      } catch {
        // 吞掉首错后继续发下一条语句：事务已被 PG 标记 aborted，下一条只会报 25P02。
      }
      conn.prepare('SELECT id FROM first_err_items WHERE id=?').get(2);
    }));
    assert.equal(error.code, '23505');
    assert.match(error.message, /回抛事务内首个错误/);
    // 首错对象是原错误本身：constraint 等附加字段保留。
    assert.equal((error as PgError & { constraint?: string }).constraint, 'first_err_items_code_key');
  } finally {
    conn.close();
  }
});

test('事务内非 25P02 错误原样抛出，不带首错说明', (t) => {
  const conn = new PgConnection(openFixtureSchemaUrl(t, 'firsterr', { schemaFiles: [] }));
  try {
    createSchema(conn);
    const error = catchError(() => conn.transaction(() => {
      conn.prepare('INSERT INTO first_err_items(id,label,code) VALUES(?,?,?)').run(3, 'ok', 'T1');
      conn.prepare('SELECT no_such_column FROM first_err_items').all();
    }));
    assert.equal(error.code, '42703');
    assert.ok(!error.message.includes('回抛事务内首个错误'), '非 25P02 错误不得追加首错说明');
  } finally {
    conn.close();
  }
});

test('嵌套 savepoint：内层首错随保存点回滚清空，外层后续错误用自己的 code', (t) => {
  const conn = new PgConnection(openFixtureSchemaUrl(t, 'firsterr', { schemaFiles: [] }));
  try {
    createSchema(conn);
    const error = catchError(() => conn.transaction(() => {
      assert.throws(() => conn.transaction(() => {
        conn.prepare('INSERT INTO first_err_items(id,label,code) VALUES(?,?,?)').run(4, 'inner-a', 'U1');
        conn.prepare('INSERT INTO first_err_items(id,label,code) VALUES(?,?,?)').run(5, 'inner-b', 'U1');
      }), (inner: unknown) => (inner as PgError).code === '23505');
      // 内层 23505 已随保存点回滚还原，外层这条失败语句必须回抛它自己的 42703。
      conn.prepare('SELECT another_missing_col FROM first_err_items').all();
    }));
    assert.equal(error.code, '42703');
    assert.ok(!error.message.includes('回抛事务内首个错误'));
  } finally {
    conn.close();
  }
});

test('顶层事务结束后新事务的首错不残留：上一事务 42703、新事务首条失败抛 23505', (t) => {
  const conn = new PgConnection(openFixtureSchemaUrl(t, 'firsterr', { schemaFiles: [] }));
  try {
    createSchema(conn);
    conn.prepare('INSERT INTO first_err_items(id,label,code) VALUES(?,?,?)').run(6, 'seed', 'V1');
    const previous = catchError(() => conn.transaction(() => {
      conn.prepare('SELECT missing_col_of_previous_txn FROM first_err_items').all();
    }));
    assert.equal(previous.code, '42703');
    const fresh = catchError(() => conn.transaction(() => {
      conn.prepare('INSERT INTO first_err_items(id,label,code) VALUES(?,?,?)').run(7, 'dup', 'V1');
    }));
    assert.equal(fresh.code, '23505');
    assert.ok(!fresh.message.includes('回抛事务内首个错误'));
  } finally {
    conn.close();
  }
});

test('事务外失败语句原样抛出自己的 code，不带首错说明', (t) => {
  const conn = new PgConnection(openFixtureSchemaUrl(t, 'firsterr', { schemaFiles: [] }));
  try {
    createSchema(conn);
    conn.prepare('INSERT INTO first_err_items(id,label,code) VALUES(?,?,?)').run(8, 'seed', 'W1');
    const error = catchError(() => {
      conn.prepare('INSERT INTO first_err_items(id,label,code) VALUES(?,?,?)').run(9, 'dup', 'W1');
    });
    assert.equal(error.code, '23505');
    assert.ok(!error.message.includes('回抛事务内首个错误'));
  } finally {
    conn.close();
  }
});
