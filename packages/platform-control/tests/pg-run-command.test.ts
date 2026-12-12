/** pg/store 运行命令发件箱 5 个调度方法的 PostgreSQL 合同测试：
 *  连真实 PostgreSQL 临时库（rc_<随机>），用例前建库并应用 pg/control-schema.sql，结束后删库。
 *  覆盖 src/pg/store/run-command.ts 的 due/claim/ack/retry/reclaimExpired：
 *  到期过滤、单次领取（重复领取返回 undefined）、epoch 围栏、重试与死信、租约过期回收。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { runCommandEnqueue } from '../src/pg/store/delivery-outbox.js';
import {
  runCommandAck, runCommandClaim, runCommandDue, runCommandReclaimExpired, runCommandRetry,
} from '../src/pg/store/run-command.js';
import type { RunCommandRecord } from '../src/command-outbox-store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = `rc_${randomBytes(4).toString('hex')}`;

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);
const NOW = '2026-01-01T00:01:00.000Z';

let conn: PgConnection;

const commandRecord = (messageId: string, createdAt: string): RunCommandRecord => ({
  messageId,
  kind: 'run.cancel',
  runId: 'run-command',
  idempotencyKey: `idem-${messageId}`,
  payloadVersion: 1,
  payloadDigest: 'payload-digest',
  payload: '{"kind":"run.cancel"}',
  expectedRevision: 3,
  createdAt,
});

const rowState = (messageId: string): { state: string; claimedBy: unknown; claimExpiresAt: unknown } =>
  conn
    .prepare('SELECT state, claimed_by AS "claimedBy", claim_expires_at AS "claimExpiresAt" FROM run_command_outbox WHERE message_id=?')
    .get(messageId) as { state: string; claimedBy: unknown; claimExpiresAt: unknown };

before(() => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  conn = new PgConnection(DB_URL);
  conn.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
});

after(() => {
  try {
    conn?.close();
  } finally {
    const admin = new PgConnection(connectionString('postgres'));
    try {
      admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    } finally {
      admin.close();
    }
  }
});

test('① runCommandDue：只取 PENDING 且已到期，按 created_at、message_id 升序并受 limit 限制', () => {
  runCommandEnqueue(conn, commandRecord('cmd-due-early', '2026-01-01T00:01:00.000Z'));
  runCommandEnqueue(conn, commandRecord('cmd-due-mid', '2026-01-01T00:03:00.000Z'));
  runCommandEnqueue(conn, commandRecord('cmd-due-future', '2026-01-01T00:10:00.000Z'));

  const due = runCommandDue(conn, '2026-01-01T00:05:00.000Z', 10);
  assert.deepEqual(due.map((message) => message.messageId), ['cmd-due-early', 'cmd-due-mid']);
  assert.equal(due[0].state, 'PENDING');
  assert.equal(due[0].attempts, 0);
  assert.equal(due[0].claimEpoch, 0);
  assert.equal(due[0].claimedBy, null);
  assert.equal(due[0].expectedRevision, 3, 'BIGINT 可空列回读为数字');

  assert.deepEqual(
    runCommandDue(conn, '2026-01-01T00:05:00.000Z', 1).map((message) => message.messageId),
    ['cmd-due-early'],
  );
  assert.deepEqual(runCommandDue(conn, '2026-01-01T00:00:00.000Z', 10), []);
});

test('② runCommandClaim：从 PENDING 单次领取，重复领取返回 undefined 且零写入', () => {
  runCommandEnqueue(conn, commandRecord('cmd-claim', '2026-01-01T00:01:00.000Z'));

  const claimed = runCommandClaim(conn, 'cmd-claim', 'worker-a', NOW, 60_000)!;
  assert.equal(claimed.state, 'CLAIMED');
  assert.equal(claimed.claimedBy, 'worker-a');
  assert.equal(claimed.claimExpiresAt, '2026-01-01T00:02:00.000Z');
  assert.equal(claimed.attempts, 1);
  assert.equal(claimed.claimEpoch, 1);

  assert.equal(runCommandClaim(conn, 'cmd-claim', 'worker-b', NOW, 60_000), undefined, '已 CLAIMED 不能再领');
  const reread = conn
    .prepare('SELECT claimed_by, claim_epoch, attempts FROM run_command_outbox WHERE message_id=?')
    .get('cmd-claim') as { claimed_by: string; claim_epoch: unknown; attempts: unknown };
  assert.equal(reread.claimed_by, 'worker-a');
  assert.equal(Number(reread.claim_epoch), 1);
  assert.equal(Number(reread.attempts), 1);

  assert.equal(runCommandClaim(conn, 'cmd-missing', 'worker-a', NOW, 60_000), undefined);
});

test('③ runCommandAck：仅 CLAIMED 且 epoch 一致才置 DONE，错 epoch 返回 false', () => {
  assert.equal(runCommandAck(conn, 'cmd-claim', 9), false, 'epoch 不符零写入');
  assert.equal(rowState('cmd-claim').state, 'CLAIMED');

  assert.equal(runCommandAck(conn, 'cmd-claim', 1), true);
  const done = rowState('cmd-claim');
  assert.equal(done.state, 'DONE');
  assert.equal(done.claimedBy, null);
  assert.equal(done.claimExpiresAt, null);
  assert.equal(runCommandAck(conn, 'cmd-claim', 1), false, '已 DONE 不能重复确认');
  assert.equal(runCommandAck(conn, 'cmd-missing', 1), false);
});

test('④ runCommandRetry：epoch 一致才回 PENDING；attempts 达上限置 DEAD；错 epoch 返回 false', () => {
  runCommandEnqueue(conn, commandRecord('cmd-retry', '2026-01-01T00:01:00.000Z'));
  runCommandClaim(conn, 'cmd-retry', 'worker-a', NOW, 60_000);

  assert.equal(runCommandRetry(conn, 'cmd-retry', 9, '2026-01-01T00:20:00.000Z', 'boom', 3), false);
  assert.equal(rowState('cmd-retry').state, 'CLAIMED');

  assert.equal(runCommandRetry(conn, 'cmd-retry', 1, '2026-01-01T00:20:00.000Z', 'boom', 3), 'PENDING');
  const retried = conn
    .prepare('SELECT state, claimed_by, claim_expires_at, next_attempt_at, last_error FROM run_command_outbox WHERE message_id=?')
    .get('cmd-retry') as Record<string, unknown>;
  assert.equal(retried.state, 'PENDING');
  assert.equal(retried.claimed_by, null);
  assert.equal(retried.claim_expires_at, null);
  assert.equal(retried.next_attempt_at, '2026-01-01T00:20:00.000Z');
  assert.equal(retried.last_error, 'boom');

  const again = runCommandClaim(conn, 'cmd-retry', 'worker-b', NOW, 60_000)!;
  assert.equal(again.attempts, 2);
  assert.equal(again.claimEpoch, 2);
  assert.equal(runCommandRetry(conn, 'cmd-retry', 2, '2026-01-01T00:30:00.000Z', 'fatal', 2), 'DEAD');
  const dead = conn
    .prepare('SELECT state, last_error FROM run_command_outbox WHERE message_id=?')
    .get('cmd-retry') as Record<string, unknown>;
  assert.equal(dead.state, 'DEAD');
  assert.equal(dead.last_error, 'fatal');
  assert.equal(runCommandRetry(conn, 'cmd-retry', 2, '2026-01-01T00:30:00.000Z', 'fatal', 2), false);
});

test('⑤ runCommandReclaimExpired：只回收租约已过期的 CLAIMED，未过期保持不动', () => {
  runCommandEnqueue(conn, commandRecord('cmd-short', '2026-01-01T00:01:00.000Z'));
  runCommandEnqueue(conn, commandRecord('cmd-long', '2026-01-01T00:01:00.000Z'));
  runCommandClaim(conn, 'cmd-short', 'worker-a', NOW, 1_000);
  runCommandClaim(conn, 'cmd-long', 'worker-a', NOW, 3_600_000);

  assert.equal(runCommandReclaimExpired(conn, '2026-01-01T00:01:02.000Z'), 1);
  const short = rowState('cmd-short');
  assert.equal(short.state, 'PENDING');
  assert.equal(short.claimedBy, null);
  assert.equal(short.claimExpiresAt, null);
  assert.equal(rowState('cmd-long').state, 'CLAIMED');
  assert.equal(rowState('cmd-long').claimedBy, 'worker-a');

  assert.equal(runCommandReclaimExpired(conn, '2026-01-01T00:01:02.000Z'), 0, '重复回收零条');
});
