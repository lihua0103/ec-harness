/** CTL-OOO-03：甲租约过期、乙重新认领后，甲晚到的 outboxComplete 必须无副作用。
 *  SQLite 用临时库，PG 用临时库（用例前建库并应用 pg/control-schema.sql，结束后删库）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import { PlatformStore } from '../src/store.js';

const T0 = '2026-01-01T00:00:10.000Z';
const T1 = '2026-01-01T00:00:12.000Z';
const MESSAGE_ID = 'dispatch-run-ooo03';

/** 甲短租约认领 → 乙在租约过期后重认领；返回两次认领结果供断言。 */
const seedLateReceipt = (
  claim: (owner: string, at: string, ttlMs: number) => Array<{ messageId: string; claimedBy?: string }>,
): void => {
  assert.equal(claim('owner-a', T0, 1_000).length, 1, '甲应认领到 1 条');
  const claimedB = claim('owner-b', T1, 60_000);
  assert.equal(claimedB.length, 1, '乙应重新认领到 1 条');
  assert.equal(claimedB[0].claimedBy, 'owner-b');
};

test('① SQLite：甲晚到完成被拒，消息仍归乙；② 乙完成成功；无持有者只完成非 CLAIMED 行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ctl-ooo-03-'));
  const store = new PlatformStore(join(dir, 'control.sqlite'));
  try {
    store.outboxEnqueue('run-ooo03', T0);
    seedLateReceipt((owner, at, ttl) => store.outboxClaim(owner, at, 1, ttl));

    store.outboxComplete(MESSAGE_ID, 'owner-a');
    const held = store.outboxGet(MESSAGE_ID)!;
    assert.equal(held.state, 'CLAIMED', '甲晚到完成不得改变状态');
    assert.equal(held.claimedBy, 'owner-b', '甲晚到完成不得抢走乙的持有者');
    const rejected = store.auditRowsForTarget(MESSAGE_ID);
    assert.equal(rejected.filter((entry) => entry.action === 'OUTBOX_LATE_RECEIPT_REJECTED').length, 1);

    store.outboxComplete(MESSAGE_ID, 'owner-b');
    const done = store.outboxGet(MESSAGE_ID)!;
    assert.equal(done.state, 'DONE');
    assert.equal(done.claimedBy, undefined);

    // 不带持有者：非 CLAIMED 行照常完成，CLAIMED 行被拒（不得越过持有者校验）。
    store.outboxEnqueue('run-ooo03-pending', T0);
    store.outboxComplete('dispatch-run-ooo03-pending');
    assert.equal(store.outboxGet('dispatch-run-ooo03-pending')!.state, 'DONE');
    store.outboxEnqueue('run-ooo03-held', T0);
    store.outboxClaim('owner-c', T0, 1, 60_000);
    store.outboxComplete('dispatch-run-ooo03-held');
    assert.equal(store.outboxGet('dispatch-run-ooo03-held')!.state, 'CLAIMED');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('③ PG 临时库：甲晚到完成被拒、乙完成成功', () => {
  const HOST = process.env.PG_TEST_HOST ?? 'localhost';
  const PORT = process.env.PG_TEST_PORT ?? '5432';
  const USER = process.env.PG_TEST_USER ?? 'postgres';
  const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
  const connectionString = (database: string): string =>
    `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
  const testDb = `ooo03_${randomBytes(4).toString('hex')}`;
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`CREATE DATABASE ${testDb}`);
  } finally {
    admin.close();
  }
  const schema = new PgConnection(connectionString(testDb));
  try {
    schema.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    schema.close();
  }
  const store = new PgPlatformStore(connectionString(testDb));
  try {
    store.outboxEnqueue('run-ooo03', T0);
    seedLateReceipt((owner, at, ttl) => store.outboxClaim(owner, at, 1, ttl));

    store.outboxComplete(MESSAGE_ID, 'owner-a');
    const held = store.outboxGet(MESSAGE_ID)!;
    assert.equal(held.state, 'CLAIMED', '甲晚到完成不得改变状态');
    assert.equal(held.claimedBy, 'owner-b', '甲晚到完成不得抢走乙的持有者');
    assert.equal(
      store.auditRowsForTarget(MESSAGE_ID).filter((entry) => entry.action === 'OUTBOX_LATE_RECEIPT_REJECTED').length,
      1,
    );

    store.outboxComplete(MESSAGE_ID, 'owner-b');
    const done = store.outboxGet(MESSAGE_ID)!;
    assert.equal(done.state, 'DONE');
    assert.equal(done.claimedBy, undefined);
  } finally {
    store.close();
    const drop = new PgConnection(connectionString('postgres'));
    try {
      drop.exec(`DROP DATABASE IF EXISTS ${testDb} WITH (FORCE)`);
    } finally {
      drop.close();
    }
  }
});
