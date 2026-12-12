import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { PgConnection } from '../src/pg/pg-connection.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
/** 库名每次运行唯一：固定库名在并发跑文件或上一次残留时会撞 pg_database_datname_index，
 *  或建库后被别的进程删掉。后缀带 pid 便于清理核对。 */
const randomSuffix = (): string => Math.random().toString(36).slice(2, 8);
const TEST_DB = `ecpg_exec_txn_test_${process.pid}_${randomSuffix()}`;

function connectionString(database: string): string {
  return `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
}

/** DROP/CREATE DATABASE 的残留容错：目标库仍有会话（55006）、同名库已存在（42P04）、
 *  并发建同名库（23505）各重试一次；其余错误原样抛出。 */
const TRANSIENT_DDL_CODES = new Set(['55006', '42P04', '23505']);

function recreateDatabase(): void {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
        admin.exec(`CREATE DATABASE ${TEST_DB}`);
        return;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (attempt > 0 || code === undefined || !TRANSIENT_DDL_CODES.has(code)) throw error;
      }
    }
  } finally {
    admin.close();
  }
}

function dropDatabase(): void {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } catch {
    // 清理容错：残留会话让 DROP 失败时留库不影响下次运行（库名每次唯一）。
  } finally {
    admin.close();
  }
}

function resetDatabase(): void {
  recreateDatabase();
}

after(() => {
  dropDatabase();
});

function createSchema(conn: PgConnection): void {
  conn.exec('DROP TABLE IF EXISTS exec_txn_items');
  conn.exec(`CREATE TABLE exec_txn_items (
    id integer PRIMARY KEY,
    label text NOT NULL
  )`);
}

function codes(conn: PgConnection): string[] {
  return conn.prepare('SELECT label FROM exec_txn_items ORDER BY id').all().map((row) => String(row.label));
}

test('exec BEGIN IMMEDIATE / COMMIT：isTransaction 正确切换且数据持久', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    assert.equal(conn.isTransaction, false);
    conn.exec('BEGIN IMMEDIATE');
    assert.equal(conn.isTransaction, true);
    conn.prepare('INSERT INTO exec_txn_items(id,label) VALUES(?,?)').run(1, 'a');
    conn.exec('COMMIT');
    assert.equal(conn.isTransaction, false);
    assert.deepEqual(codes(conn), ['a']);
    // 新连接确认已提交落盘。
    const verify = new PgConnection(connectionString(TEST_DB));
    try {
      assert.deepEqual(codes(verify), ['a']);
    } finally {
      verify.close();
    }
  } finally {
    conn.close();
  }
});

test('exec BEGIN IMMEDIATE / ROLLBACK：写入不落盘', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    conn.exec('BEGIN IMMEDIATE');
    conn.prepare('INSERT INTO exec_txn_items(id,label) VALUES(?,?)').run(2, 'b');
    conn.exec('ROLLBACK');
    assert.equal(conn.isTransaction, false);
    assert.deepEqual(codes(conn), []);
  } finally {
    conn.close();
  }
});

test('嵌套 exec BEGIN 走 savepoint：内层 ROLLBACK 只回滚内层', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    conn.exec('BEGIN');
    conn.prepare('INSERT INTO exec_txn_items(id,label) VALUES(?,?)').run(10, 'outer');
    conn.exec('BEGIN IMMEDIATE');
    assert.equal(conn.isTransaction, true);
    conn.prepare('INSERT INTO exec_txn_items(id,label) VALUES(?,?)').run(11, 'inner');
    conn.exec('ROLLBACK');
    assert.equal(conn.isTransaction, true, '内层回滚后外层事务仍活跃');
    assert.deepEqual(codes(conn), ['outer']);
    conn.exec('COMMIT');
    assert.equal(conn.isTransaction, false);
    assert.deepEqual(codes(conn), ['outer']);
  } finally {
    conn.close();
  }
});

test('嵌套 exec BEGIN 内层 COMMIT 只释放 savepoint，外层 COMMIT 落盘', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    conn.exec('BEGIN');
    conn.prepare('INSERT INTO exec_txn_items(id,label) VALUES(?,?)').run(20, 'outer');
    conn.exec('BEGIN IMMEDIATE');
    conn.prepare('INSERT INTO exec_txn_items(id,label) VALUES(?,?)').run(21, 'inner');
    conn.exec('COMMIT');
    assert.equal(conn.isTransaction, true, '内层 COMMIT 后外层仍活跃');
    conn.exec('COMMIT');
    assert.equal(conn.isTransaction, false);
    assert.deepEqual(codes(conn), ['outer', 'inner']);
  } finally {
    conn.close();
  }
});

test('SAVEPOINT / RELEASE / ROLLBACK TO 透传且不改 depth', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    conn.exec('BEGIN IMMEDIATE');
    conn.prepare('INSERT INTO exec_txn_items(id,label) VALUES(?,?)').run(30, 'kept');
    conn.exec('SAVEPOINT sp_manual');
    assert.equal(conn.isTransaction, true);
    conn.prepare('INSERT INTO exec_txn_items(id,label) VALUES(?,?)').run(31, 'discarded');
    conn.exec('ROLLBACK TO SAVEPOINT sp_manual');
    assert.equal(conn.isTransaction, true);
    assert.deepEqual(codes(conn), ['kept']);
    conn.exec('RELEASE SAVEPOINT sp_manual');
    assert.equal(conn.isTransaction, true);
    conn.exec('COMMIT');
    assert.equal(conn.isTransaction, false);
    assert.deepEqual(codes(conn), ['kept']);
  } finally {
    conn.close();
  }
});

test('BEGIN IMMEDIATE 不再抛语法错误（改前 PG 直接执行会报 syntax error）', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    assert.doesNotThrow(() => conn.exec('BEGIN IMMEDIATE'));
    conn.exec('ROLLBACK');
    assert.equal(conn.isTransaction, false);
  } finally {
    conn.close();
  }
});

test('与 transaction() 混用：外层 transaction 内 exec BEGIN IMMEDIATE 降级为 savepoint', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    conn.transaction(() => {
      conn.prepare('INSERT INTO exec_txn_items(id,label) VALUES(?,?)').run(40, 'outer');
      conn.exec('BEGIN IMMEDIATE');
      assert.equal(conn.isTransaction, true);
      conn.prepare('INSERT INTO exec_txn_items(id,label) VALUES(?,?)').run(41, 'inner');
      conn.exec('ROLLBACK');
      assert.equal(conn.isTransaction, true);
    });
    assert.equal(conn.isTransaction, false);
    assert.deepEqual(codes(conn), ['outer']);
  } finally {
    conn.close();
  }
});

test('exec COMMIT / ROLLBACK 在事务外不拦截，原样交给 PG 且不改 depth', () => {
  resetDatabase();
  const conn = new PgConnection(connectionString(TEST_DB));
  try {
    createSchema(conn);
    // depth 为 0 时识别分支直接放行给 PG（PG 只发 warning，不抛错），depth 保持 0。
    conn.exec('COMMIT');
    assert.equal(conn.isTransaction, false);
    conn.exec('ROLLBACK');
    assert.equal(conn.isTransaction, false);
  } finally {
    conn.close();
  }
});
