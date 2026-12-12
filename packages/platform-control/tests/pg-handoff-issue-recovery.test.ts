/** pg/store 交接台账 / 问题台账 / 恢复代次栅栏 7 个方法的 PostgreSQL 合同测试：
 *  连真实 PostgreSQL 临时库（hir_<随机>），用例前建库并应用 pg/control-schema.sql，结束后删库。
 *  覆盖 src/pg/store/handoff-issue-recovery.ts 的 handoffUpsert / handoffGet / handoffsForWork /
 *  issueLedgerGet / issueLedgerSave / recoveryEpochCurrent / recoveryFenceInstall。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  handoffGet, handoffsForWork, handoffUpsert, issueLedgerGet, issueLedgerSave,
  recoveryEpochCurrent, recoveryFenceInstall,
} from '../src/pg/store/handoff-issue-recovery.js';
import type { HandoffRow } from '../src/delivery/handoff-store.js';
import type { IssueLedger } from '@ec-clinical/platform-runtime';
import type { FenceInstallReport } from '../src/recovery/epoch-fence.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = `hir_${randomBytes(4).toString('hex')}`;

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);
const NOW = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T00:00:10.000Z';
const T2 = '2026-01-01T00:00:20.000Z';

let conn: PgConnection;

const handoffRow = (handoffId: string, overrides: Partial<HandoffRow> = {}): HandoffRow => ({
  handoffId,
  workId: 'work-1',
  counterpart: 'hospital-a',
  artifactDigest: 'sha256:artifact',
  stage: 'GENERATED',
  record: JSON.stringify({ handoffId, workId: 'work-1', counterpart: 'hospital-a', artifactDigest: 'sha256:artifact', mode: 'manual-import-export', stages: {} }),
  revision: 0,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const emptyLedger = (): IssueLedger => ({ issues: [], observations: [] });

/** 按错误码断言（PlatformError.code 不在 message 里）。 */
const expectCode = (action: () => unknown, code: string): void => {
  assert.throws(action, (error: unknown) => (error as { code?: string }).code === code);
};

const rowCount = (table: string): number => {
  const row = conn.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: unknown };
  return Number(row.count);
};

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

test('① handoffUpsert：新建返回 0，handoffGet 逐字段回读，handoffsForWork 按 created_at、handoff_id 升序', () => {
  assert.equal(handoffUpsert(conn, handoffRow('h-late', { createdAt: '2026-01-02T00:00:00.000Z' })), 0);
  assert.equal(handoffUpsert(conn, handoffRow('h-early', { createdAt: '2026-01-01T00:00:00.000Z' })), 0);
  const found = handoffGet(conn, 'h-early')!;
  assert.equal(found.workId, 'work-1');
  assert.equal(found.counterpart, 'hospital-a');
  assert.equal(found.artifactDigest, 'sha256:artifact');
  assert.equal(found.stage, 'GENERATED');
  assert.equal(found.revision, 0);
  assert.equal(found.createdAt, NOW);
  assert.deepEqual(handoffsForWork(conn, 'work-1').map((row) => row.handoffId), ['h-early', 'h-late']);
});

test('② handoffUpsert：expectedRevision=null 重复写抛 HANDOFF_REVISION_STALE，零写入', () => {
  const before = handoffGet(conn, 'h-early')!;
  expectCode(() => handoffUpsert(conn, handoffRow('h-early', { record: '{"tampered":true}' }), null), 'HANDOFF_REVISION_STALE');
  assert.deepEqual(handoffGet(conn, 'h-early'), before);
});

test('③ handoffUpsert：省略版本号重复写抛 HANDOFF_REVISION_REQUIRED；带期望版本更新推进 revision', () => {
  expectCode(
    () => handoffUpsert(conn, handoffRow('h-early', { record: '{"tampered":true}' })),
    'HANDOFF_REVISION_REQUIRED',
  );
  assert.equal(
    handoffUpsert(conn, handoffRow('h-early', {
      stage: 'SENT', record: '{"stages":{"SENT":{}}}', revision: 1, updatedAt: T1,
    }), 0),
    1,
  );
  const updated = handoffGet(conn, 'h-early')!;
  assert.equal(updated.revision, 1);
  assert.equal(updated.stage, 'SENT');
  assert.equal(updated.record, '{"stages":{"SENT":{}}}');
  assert.equal(updated.updatedAt, T1);
});

test('④ handoffGet 未命中返回 undefined；handoffsForWork 无行返回空数组', () => {
  assert.equal(handoffGet(conn, 'h-missing'), undefined);
  assert.deepEqual(handoffsForWork(conn, 'work-missing'), []);
});

test('⑤ issueLedgerSave：新建返回 1，issueLedgerGet 回读整份台账与时间', () => {
  const ledger = emptyLedger();
  assert.equal(issueLedgerSave(conn, 'app-a', ledger, null, NOW), 1);
  const found = issueLedgerGet(conn, 'app-a')!;
  assert.deepEqual(found.ledger, ledger);
  assert.equal(found.revision, 1);
  assert.equal(found.updatedAt, NOW);
});

test('⑥ issueLedgerSave：期望修订号命中后加一；不符抛 ISSUE_LEDGER_REVISION_STALE 且零写入', () => {
  const next: IssueLedger = { issues: [], observations: [] };
  assert.equal(issueLedgerSave(conn, 'app-a', next, 1, T1), 2);
  assert.equal(issueLedgerGet(conn, 'app-a')!.revision, 2);
  const before = issueLedgerGet(conn, 'app-a')!;
  expectCode(() => issueLedgerSave(conn, 'app-a', emptyLedger(), 1, T2), 'ISSUE_LEDGER_REVISION_STALE');
  expectCode(() => issueLedgerSave(conn, 'app-a', emptyLedger(), null, T2), 'ISSUE_LEDGER_REVISION_STALE');
  assert.deepEqual(issueLedgerGet(conn, 'app-a'), before);
});

test('⑦ issueLedgerGet 未命中返回 undefined', () => {
  assert.equal(issueLedgerGet(conn, 'app-missing'), undefined);
});

test('⑧ recoveryEpochCurrent：没有栅栏行视为第 0 代', () => {
  assert.equal(recoveryEpochCurrent(conn), 0);
});

test('⑨ recoveryFenceInstall 首装：FIRST_ADOPTION 盖章在途行、写栅栏单行与事件账', () => {
  conn.prepare(
    "INSERT INTO outbox_messages(message_id,run_id,kind,state,attempts,next_attempt_at,created_at,updated_at) VALUES('m-1','run-a','run.dispatch','PENDING',0,?,?,?)",
  ).run(NOW, NOW, NOW);
  conn.prepare(
    "INSERT INTO spawn_permits(permit_id,run_id,launch_id,fencing_token,state,granted_at) VALUES('p-1','run-a','l-1',100,'GRANTED',?)",
  ).run(NOW);
  conn.prepare(
    "INSERT INTO launch_attempts(launch_id,run_id,fencing_token,state,started_at) VALUES('l-1','run-a',100,'RUNNING',?)",
  ).run(NOW);
  const report = recoveryFenceInstall(conn, { authorityEpoch: 2, actor: 'user:op', now: T1, reason: 'first-adoption' });
  const expected: FenceInstallReport = {
    kind: 'FIRST_ADOPTION',
    fromEpoch: null,
    toEpoch: 2,
    outbox: { stamped: 1, superseded: 0 },
    permits: { stamped: 1, superseded: 0 },
    openLaunches: { stamped: 1, supersededLaunchIds: [] },
    supersededRunIds: [],
  };
  assert.deepEqual(report, expected);
  assert.equal(recoveryEpochCurrent(conn), 2);
  const fence = conn.prepare('SELECT * FROM recovery_fence').get()!;
  assert.equal(String(fence.phase), 'SERVING');
  assert.equal(String(fence.actor), 'user:op');
  assert.equal(String(fence.reason), 'first-adoption');
  assert.equal(rowCount('recovery_fence_events'), 1);
});

test('⑩ recoveryFenceInstall 二次安装同代次：NORMAL 幂等零计数，不写栅栏行与事件账', () => {
  const fenceBefore = conn.prepare('SELECT * FROM recovery_fence').get();
  const eventsBefore = rowCount('recovery_fence_events');
  const report = recoveryFenceInstall(conn, { authorityEpoch: 2, actor: 'user:op', now: T2 });
  assert.equal(report.kind, 'RECOVERY');
  assert.equal(report.fromEpoch, 2);
  assert.equal(report.toEpoch, 2);
  assert.deepEqual(report.outbox, { stamped: 0, superseded: 0 });
  assert.deepEqual(report.permits, { stamped: 0, superseded: 0 });
  assert.deepEqual(report.openLaunches, { stamped: 0, supersededLaunchIds: [] });
  assert.deepEqual(report.supersededRunIds, []);
  assert.deepEqual(conn.prepare('SELECT * FROM recovery_fence').get(), fenceBefore);
  assert.equal(rowCount('recovery_fence_events'), eventsBefore);
});

test('⑪ recoveryFenceInstall 代次倒退：抛 RECOVERY_EPOCH_REGRESSED，库里什么都没改', () => {
  const fenceBefore = conn.prepare('SELECT * FROM recovery_fence').get();
  const eventsBefore = rowCount('recovery_fence_events');
  expectCode(
    () => recoveryFenceInstall(conn, { authorityEpoch: 1, actor: 'user:op', now: T2 }),
    'RECOVERY_EPOCH_REGRESSED',
  );
  assert.deepEqual(conn.prepare('SELECT * FROM recovery_fence').get(), fenceBefore);
  assert.equal(rowCount('recovery_fence_events'), eventsBefore);
});

test('⑫ recoveryFenceInstall 代次推进：RECOVERY 作废旧代次在途外发物，launch 只收集', () => {
  const report = recoveryFenceInstall(conn, { authorityEpoch: 3, actor: 'user:op', now: T2, reason: 'restored' });
  assert.equal(report.kind, 'RECOVERY');
  assert.equal(report.fromEpoch, 2);
  assert.equal(report.toEpoch, 3);
  assert.deepEqual(report.outbox, { stamped: 0, superseded: 1 });
  assert.deepEqual(report.permits, { stamped: 0, superseded: 1 });
  assert.deepEqual(report.openLaunches, { stamped: 0, supersededLaunchIds: ['l-1'] });
  assert.deepEqual(report.supersededRunIds, ['run-a']);
  const outbox = conn.prepare('SELECT state, last_error FROM outbox_messages WHERE message_id=?').get('m-1')!;
  assert.equal(String(outbox.state), 'DEAD');
  assert.equal(String(outbox.last_error), 'RECOVERY_EPOCH_SUPERSEDED');
  const permit = conn.prepare('SELECT state, reason FROM spawn_permits WHERE permit_id=?').get('p-1')!;
  assert.equal(String(permit.state), 'REVOKED');
  assert.equal(String(permit.reason), 'RECOVERY_EPOCH_SUPERSEDED');
  assert.equal(String(conn.prepare('SELECT state FROM launch_attempts WHERE launch_id=?').get('l-1')!.state), 'RUNNING');
  assert.equal(recoveryEpochCurrent(conn), 3);
  assert.equal(rowCount('recovery_fence_events'), 2);
});
