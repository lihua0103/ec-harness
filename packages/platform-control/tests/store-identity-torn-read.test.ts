/** 身份校验的撕裂读加固：两条 PRAGMA（user_version / application_id）必须读在同一个快照里。
 *  写入侧两字段同一事务提交，所以读侧只可能读到「都旧」或「都新」；若两条语句各取一次快照，
 *  中间被别的连接 COMMIT 穿过就会读到 user_version=0 + application_id=<id> 的撕裂态。
 *  这里验证的是快照性质，不是多进程并发复现（单进程内用两条连接即可稳定构造该时序）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertStoreIdentity, CONTROL_APPLICATION_ID, CONTROL_SCHEMA_VERSION } from '../src/store.js';

const withDir = async (run: (dir: string) => void | Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-store-identity-'));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const pragmaNumber = (db: DatabaseSync, pragma: string): number =>
  Number((db.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown>)[pragma]);

test('a consistent identity passes and leaves no transaction open', async () => {
  await withDir((dir) => {
    const path = join(dir, 'control.sqlite');
    const db = new DatabaseSync(path);
    try {
      db.exec(`PRAGMA application_id=${CONTROL_APPLICATION_ID}; PRAGMA user_version=${CONTROL_SCHEMA_VERSION};`);
      assert.equal(db.isTransaction, false);
      assertStoreIdentity(db);
      // 校验自己开的事务必须收干净：否则后续写入会落在残留的读事务里。
      assert.equal(db.isTransaction, false);
    } finally {
      db.close();
    }
  });
});

test('an empty store (0/0) passes without opening a lingering transaction', async () => {
  await withDir((dir) => {
    const db = new DatabaseSync(join(dir, 'control.sqlite'));
    try {
      assert.equal(pragmaNumber(db, 'user_version'), 0);
      assert.equal(pragmaNumber(db, 'application_id'), 0);
      assertStoreIdentity(db);
      assert.equal(db.isTransaction, false);
    } finally {
      db.close();
    }
  });
});

test('a torn identity (user_version=0 with application_id set) still fails closed', async () => {
  await withDir((dir) => {
    const db = new DatabaseSync(join(dir, 'control.sqlite'));
    try {
      db.exec(`PRAGMA application_id=${CONTROL_APPLICATION_ID};`);
      assert.equal(pragmaNumber(db, 'user_version'), 0);
      assert.throws(() => assertStoreIdentity(db), /PLATFORM_STORE_IDENTITY_MISMATCH/);
      // 抛错路径也不能把事务留着。
      assert.equal(db.isTransaction, false);
    } finally {
      db.close();
    }
  });
});

test('a version outside the ladder range fails closed', async () => {
  await withDir((dir) => {
    const db = new DatabaseSync(join(dir, 'control.sqlite'));
    try {
      db.exec(`PRAGMA application_id=${CONTROL_APPLICATION_ID}; PRAGMA user_version=${CONTROL_SCHEMA_VERSION + 1};`);
      assert.throws(() => assertStoreIdentity(db), /PLATFORM_STORE_IDENTITY_MISMATCH/);
    } finally {
      db.close();
    }
  });
});

test('an already-open transaction is not nested', async () => {
  await withDir((dir) => {
    const db = new DatabaseSync(join(dir, 'control.sqlite'));
    try {
      db.exec(`PRAGMA application_id=${CONTROL_APPLICATION_ID}; PRAGMA user_version=${CONTROL_SCHEMA_VERSION};`);
      db.exec('BEGIN');
      try {
        // 嵌套 BEGIN 会抛 "cannot start a transaction within a transaction"；这里必须直接复用外层事务。
        assertStoreIdentity(db);
        assert.equal(db.isTransaction, true);
      } finally {
        db.exec('COMMIT');
      }
    } finally {
      db.close();
    }
  });
});

test('reads stay in one snapshot while another connection commits between them', async () => {
  await withDir((dir) => {
    const path = join(dir, 'control.sqlite');
    const writer = new DatabaseSync(path);
    const reader = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    try {
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      // 库先是 0/0（全新库）。
      assert.equal(pragmaNumber(reader, 'user_version'), 0);
      assert.equal(pragmaNumber(reader, 'application_id'), 0);

      // 复现撕裂时序：读侧开快照 → 另一连接提交两个字段 → 读侧再读第二条 PRAGMA。
      reader.exec('BEGIN');
      const version = pragmaNumber(reader, 'user_version');
      writer.exec('BEGIN IMMEDIATE');
      writer.exec(`PRAGMA application_id=${CONTROL_APPLICATION_ID}; PRAGMA user_version=${CONTROL_SCHEMA_VERSION};`);
      writer.exec('COMMIT');
      const id = pragmaNumber(reader, 'application_id');
      reader.exec('COMMIT');

      // 同一快照：两条读都还是旧值 0/0，不会出现 0 + <id> 的撕裂态。
      assert.equal(version, 0);
      assert.equal(id, 0);
      // 新快照才看到新值，说明上一步确实挡住了中间那次提交。
      assert.equal(pragmaNumber(reader, 'user_version'), CONTROL_SCHEMA_VERSION);
      assert.equal(pragmaNumber(reader, 'application_id'), CONTROL_APPLICATION_ID);
    } finally {
      reader.close();
      writer.close();
    }
  });
});
