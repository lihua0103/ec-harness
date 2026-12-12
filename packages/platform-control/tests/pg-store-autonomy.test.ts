/** pg/store/autonomy-attempts 合同测试：连真实 PostgreSQL（测试库 ecpgaut_test），
 *  每个用例前重建库并应用 control-schema.sql。覆盖自治/编排 15 个与 attempt/租约 11 个方法。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  activeRunCountForProject, activeRunForWork, attemptClearLease, attemptExitProven, attemptGet,
  attemptHeartbeat, attemptInsert, attemptSetExitProven, attemptSetLease, attemptSetProcess,
  attemptUpdate, attemptUpdateOpenByRun, attempts as attemptsByRun, expiredAttempts, globalStopGet,
  openAttempts, openReviews, orchestrationPlanActive, orchestrationPlanGet, orchestrationPlanInsert,
  orchestrationPlanList, orchestrationPlanStatusSet, pendingInteractions, projectLedgerAdvance,
  projectLedgersByProject, recoveryFenceRead,
} from '../src/pg/store/autonomy-attempts.js';
import type { LaunchAttempt, ProjectLedgerRecord, RunRecord } from '../src/store.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpgaut_test';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);
const NOW = '2026-01-01T00:00:00.000Z';

let conn: PgConnection;

const resetDatabase = (): void => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  const fresh = new PgConnection(DB_URL);
  try {
    fresh.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    fresh.close();
  }
};

const attempt = (launchId: string, overrides: Partial<LaunchAttempt> = {}): LaunchAttempt => ({
  launchId,
  runId: 'run-1',
  fencingToken: 1,
  state: 'STARTING',
  startedAt: NOW,
  ...overrides,
});

const plan = (version: number, status: OrchestrationPlanRecord['status'] = 'ACTIVE'): OrchestrationPlanRecord => ({
  workId: 'work-1',
  planId: 'plan-1',
  version,
  parentVersion: version > 1 ? version - 1 : null,
  scenarioId: 'scenario-1',
  triggerObservationRef: null,
  changeReason: null,
  status,
  digest: `digest-${version}`,
  document: '{}',
  createdAt: NOW,
});

const runRecord = (runId: string, state: string, workId: string | null): RunRecord => ({
  runId,
  workId,
  appId: 'app-1',
  appVersion: '1.0.0',
  releaseDigest: 'digest',
  planDigest: 'plan',
  inputDigest: 'input',
  input: { goal: runId },
  model: null,
  dispatchedThrough: null,
  result: null,
  snapshot: {
    runId, state, revision: 1, cancelRequested: false, fencingToken: 0,
    barrier: { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false },
  },
  createdAt: NOW,
  updatedAt: NOW,
} as RunRecord);

before(() => {
  resetDatabase();
  conn = new PgConnection(DB_URL);
});

after(() => {
  conn?.close();
});

// ── attempt / 租约 ──────────────────────────────────────────────────────────

test('attemptInsert + attemptGet 回读', () => {
  attemptInsert(conn, attempt('launch-a', { leaseOwner: 'owner-a', pid: 42 }));
  const found = attemptGet(conn, 'launch-a');
  assert.ok(found);
  assert.equal(found!.state, 'STARTING');
  assert.equal(found!.leaseOwner, 'owner-a');
  assert.equal(found!.pid, 42);
  assert.equal(attemptGet(conn, 'missing'), undefined);
});

test('attemptSetProcess 写入进程身份', () => {
  attemptSetProcess(conn, 'launch-a', { pid: 77, identity: 'ident-77', mode: 'child-process', domainControlPath: '/tmp/ctl' });
  const found = attemptGet(conn, 'launch-a')!;
  assert.equal(found.pid, 77);
  assert.equal(found.processIdentity, 'ident-77');
  assert.equal(found.processMode, 'child-process');
  assert.equal(found.domainControlPath, '/tmp/ctl');
});

test('attemptUpdate 终止态写 ended_at', () => {
  attemptUpdate(conn, 'launch-a', 'SUCCEEDED', 'ok');
  const found = attemptGet(conn, 'launch-a')!;
  assert.equal(found.state, 'SUCCEEDED');
  assert.equal(found.detail, 'ok');
  assert.ok(found.endedAt);
});

test('attemptSetLease 取得租约', () => {
  attemptInsert(conn, attempt('launch-b', { state: 'RUNNING' }));
  assert.equal(attemptSetLease(conn, 'launch-b', 'owner-b', '2026-06-01T00:00:00.000Z'), true);
  assert.equal(attemptSetLease(conn, 'no-such-launch', 'owner-b', NOW), false);
  assert.equal(attemptGet(conn, 'launch-b')!.leaseOwner, 'owner-b');
});

test('attemptHeartbeat 错 owner 失败，正确 owner 成功', () => {
  const wrong = attemptHeartbeat(conn, 'launch-b', 'other-owner', '2026-07-01T00:00:00.000Z');
  assert.equal(wrong, false, '错 owner 的续租应失败（rowCount=0）');
  const right = attemptHeartbeat(conn, 'launch-b', 'owner-b', '2026-08-01T00:00:00.000Z');
  assert.equal(right, true);
  assert.equal(attemptGet(conn, 'launch-b')!.leaseExpiresAt, '2026-08-01T00:00:00.000Z');
});

test('attemptClearLease 清空租约', () => {
  attemptClearLease(conn, 'launch-b');
  const found = attemptGet(conn, 'launch-b')!;
  assert.equal(found.leaseOwner, undefined);
  assert.equal(found.leaseExpiresAt, undefined);
});

test('attemptSetExitProven + attemptExitProven 三态', () => {
  assert.equal(attemptExitProven(conn, 'launch-b'), null);
  attemptSetExitProven(conn, 'launch-b', true);
  assert.equal(attemptExitProven(conn, 'launch-b'), true);
  attemptSetExitProven(conn, 'launch-b', false);
  assert.equal(attemptExitProven(conn, 'launch-b'), false);
  assert.equal(attemptExitProven(conn, 'missing'), null);
});

test('attemptUpdateOpenByRun 只推进在途尝试', () => {
  attemptInsert(conn, attempt('launch-c1', { runId: 'run-c', state: 'RUNNING', startedAt: '2026-01-02T00:00:00.000Z' }));
  attemptInsert(conn, attempt('launch-c2', { runId: 'run-c', state: 'SUCCEEDED', startedAt: '2026-01-03T00:00:00.000Z' }));
  attemptUpdateOpenByRun(conn, 'run-c', 'UNKNOWN', 'reconciled');
  assert.equal(attemptGet(conn, 'launch-c1')!.state, 'UNKNOWN');
  assert.equal(attemptGet(conn, 'launch-c2')!.state, 'SUCCEEDED');
});

test('attempts 按 started_at 升序', () => {
  const list = attemptsByRun(conn, 'run-c');
  assert.deepEqual(list.map((row) => row.launchId), ['launch-c1', 'launch-c2']);
});

test('expiredAttempts 只返回真正过期的在途尝试', () => {
  attemptInsert(conn, attempt('launch-exp-1', { runId: 'run-exp', state: 'RUNNING', startedAt: '2026-01-01T00:00:00.000Z', leaseExpiresAt: '2025-12-31T00:00:00.000Z' }));
  attemptInsert(conn, attempt('launch-exp-2', { runId: 'run-exp', state: 'RUNNING', startedAt: '2026-01-02T00:00:00.000Z' }));
  attemptInsert(conn, attempt('launch-exp-3', { runId: 'run-exp', state: 'RUNNING', startedAt: '2026-01-03T00:00:00.000Z', leaseExpiresAt: '2027-01-01T00:00:00.000Z' }));
  attemptInsert(conn, attempt('launch-exp-4', { runId: 'run-exp', state: 'SUCCEEDED', startedAt: '2026-01-04T00:00:00.000Z' }));
  const expired = expiredAttempts(conn, '2026-06-01T00:00:00.000Z', 100);
  const ids = expired.filter((row) => row.runId === 'run-exp').map((row) => row.launchId);
  assert.deepEqual(ids, ['launch-exp-1', 'launch-exp-2'], '只应有已过期与无租约的在途行');
  assert.ok(!ids.includes('launch-exp-3'), '未过期不应返回');
  assert.ok(!ids.includes('launch-exp-4'), '终止态不应返回');
});

test('openAttempts 只返回在途尝试且受 limit 约束', () => {
  const open = openAttempts(conn, 100);
  assert.ok(open.length >= 3);
  assert.ok(open.every((row) => row.state === 'STARTING' || row.state === 'RUNNING'));
  assert.equal(openAttempts(conn, 1).length, 1);
});

// ── 自治/编排 ──────────────────────────────────────────────────────────────

test('activeRunCountForProject 返回 number 且只计非终止', () => {
  conn.prepare('INSERT INTO works(work_id,project_id,app_id,app_version,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run('work-a1', 'proj-1', 'app-1', '1.0.0', 'ACTIVE', '{}', NOW, NOW);
  conn.prepare('INSERT INTO works(work_id,project_id,app_id,app_version,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run('work-a2', 'proj-1', 'app-1', '1.0.0', 'ACTIVE', '{}', NOW, NOW);
  conn.prepare('INSERT INTO works(work_id,project_id,app_id,app_version,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run('work-done', 'proj-1', 'app-1', '1.0.0', 'ACTIVE', '{}', NOW, NOW);
  const insertRun = (runId: string, state: string, workId: string): void => {
    const record = runRecord(runId, state, workId);
    conn.prepare(
      'INSERT INTO runs(run_id,work_id,app_id,app_version,release_digest,plan_digest,state,revision,input_digest,input_body,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(runId, workId, 'app-1', '1.0.0', 'digest', 'plan', state, 1, 'input', '{}', JSON.stringify(record), NOW, NOW);
  };
  insertRun('run-active-1', 'QUEUED', 'work-a1');
  insertRun('run-active-2', 'RUNNING', 'work-a2');
  insertRun('run-done', 'SUCCEEDED', 'work-done');
  const count = activeRunCountForProject(conn, 'proj-1');
  assert.equal(typeof count, 'number', '聚合应返回 number 而非 string');
  assert.equal(count, 2);
  assert.equal(activeRunCountForProject(conn, 'proj-none'), 0);
});

test('activeRunForWork 返回未对账的在途 Run', () => {
  const found = activeRunForWork(conn, 'work-a1');
  assert.ok(found);
  assert.equal(found!.snapshot.state, 'QUEUED');
  assert.equal(activeRunForWork(conn, 'work-none'), undefined);
});

test('pendingInteractions 只返回 PENDING，最旧优先', () => {
  const insert = (id: string, state: string, at: string): void => {
    conn.prepare(
      'INSERT INTO run_interactions(interaction_id,run_id,session_id,request_id,kind,body,state,created_at) VALUES(?,?,?,?,?,?,?,?)',
    ).run(id, 'run-1', 'sess-1', id, 'user-question', '{}', state, at);
  };
  insert('int-new', 'PENDING', '2026-01-02T00:00:00.000Z');
  insert('int-old', 'PENDING', '2026-01-01T00:00:00.000Z');
  insert('int-answered', 'ANSWERED', '2026-01-03T00:00:00.000Z');
  const list = pendingInteractions(conn, 10);
  assert.deepEqual(list.map((row) => row.interactionId), ['int-old', 'int-new']);
});

test('openReviews 只返回 REQUESTED', () => {
  const insert = (id: string, state: string, at: string): void => {
    const body = JSON.stringify({ reviewId: id, runId: 'run-1', state, requestedBy: 'u', revision: 1, createdAt: at, updatedAt: at });
    conn.prepare('INSERT INTO delivery_reviews(review_id,run_id,state,manifest_digest,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run(id, 'run-1', state, null, body, at, at);
  };
  insert('review-open', 'REQUESTED', '2026-01-01T00:00:00.000Z');
  insert('review-approved', 'APPROVED', '2026-01-02T00:00:00.000Z');
  const list = openReviews(conn, 10);
  assert.equal(list.length, 1);
  assert.equal(list[0].reviewId, 'review-open');
  assert.equal(list[0].state, 'REQUESTED');
});

test('globalStopGet 无行返回全零值，有行按列解码', () => {
  const empty = globalStopGet(conn);
  assert.equal(empty.active, false);
  assert.equal(empty.epoch, 0);
  assert.equal(empty.triggeredBy, null);
  conn.prepare('INSERT INTO global_stop(id,active,epoch,triggered_by,triggered_at,released_by,released_at) VALUES(1,1,3,?,?,?,?)')
    .run('op', NOW, 'op2', NOW);
  const stopped = globalStopGet(conn);
  assert.equal(stopped.active, true);
  assert.equal(stopped.epoch, 3);
  assert.equal(stopped.triggeredBy, 'op');
  assert.equal(stopped.releasedBy, 'op2');
});

test('recoveryFenceRead 无行 undefined，有行按列解码', () => {
  assert.equal(recoveryFenceRead(conn), undefined);
  conn.prepare('INSERT INTO recovery_fence(fence_id,installed_epoch,phase,installed_at,actor,reason) VALUES(1,2,?,?,?,?)')
    .run('SERVING', NOW, 'actor-1', 'restored');
  const fence = recoveryFenceRead(conn)!;
  assert.equal(fence.installedEpoch, 2);
  assert.equal(fence.phase, 'SERVING');
  assert.equal(fence.reason, 'restored');
});

test('orchestrationPlanInsert + Get 回读可空列', () => {
  orchestrationPlanInsert(conn, plan(1));
  const found = orchestrationPlanGet(conn, 'plan-1', 1)!;
  assert.equal(found.status, 'ACTIVE');
  assert.equal(found.parentVersion, null);
  assert.equal(found.triggerObservationRef, null);
  assert.equal(orchestrationPlanGet(conn, 'plan-1', 99), undefined);
});

test('orchestrationPlanActive 取 ACTIVE 最高版本', () => {
  orchestrationPlanInsert(conn, plan(2, 'SUPERSEDED'));
  orchestrationPlanInsert(conn, plan(3, 'ACTIVE'));
  const active = orchestrationPlanActive(conn, 'work-1')!;
  assert.equal(active.version, 3);
  assert.equal(orchestrationPlanActive(conn, 'work-none'), undefined);
});

test('orchestrationPlanList 按 version 升序返回全部版本', () => {
  const list = orchestrationPlanList(conn, 'work-1');
  assert.deepEqual(list.map((row) => row.version), [1, 2, 3]);
  assert.deepEqual(orchestrationPlanList(conn, 'work-none'), []);
});

test('orchestrationPlanStatusSet CAS 语义', () => {
  assert.equal(orchestrationPlanStatusSet(conn, 'plan-1', 1, 'SUPERSEDED', 'ACTIVE'), true);
  assert.equal(orchestrationPlanStatusSet(conn, 'plan-1', 1, 'SUPERSEDED', 'ACTIVE'), false, 'expected 不符应零写入');
  assert.equal(orchestrationPlanGet(conn, 'plan-1', 1)!.status, 'SUPERSEDED');
});

test('projectLedgersByProject 按 created_at 升序', () => {
  const insert = (ledgerId: string, at: string): void => {
    const record: ProjectLedgerRecord = {
      ledgerId, projectId: 'proj-1', runId: `run-${ledgerId}`, inputRevision: 'rev-1', status: 'OPEN',
      version: 1, entries: [], createdBy: 'u', createdAt: at, updatedAt: at,
    };
    conn.prepare(
      'INSERT INTO project_experience_ledgers(ledger_id,project_id,run_id,input_revision,status,version,body,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(ledgerId, 'proj-1', record.runId, 'rev-1', 'OPEN', 1,
      JSON.stringify({ ledgerId, entries: [], createdBy: 'u' }), 'u', at, at);
  };
  insert('ledger-late', '2026-01-02T00:00:00.000Z');
  insert('ledger-early', '2026-01-01T00:00:00.000Z');
  const list = projectLedgersByProject(conn, 'proj-1');
  assert.deepEqual(list.map((row) => row.ledgerId), ['ledger-early', 'ledger-late']);
  assert.deepEqual(projectLedgersByProject(conn, 'proj-none'), []);
});

test('projectLedgerAdvance 版本不符返回 null（CAS 生效）', () => {
  const wrong = projectLedgerAdvance(conn, 'ledger-early', 99, { status: 'SEALED', at: NOW });
  assert.equal(wrong, null, 'expectedVersion 不符应返回 null');
  assert.equal(projectLedgersByProject(conn, 'proj-1').find((row) => row.ledgerId === 'ledger-early')!.version, 1);
});

test('projectLedgerAdvance 正确版本推进并自增 version', () => {
  const advanced = projectLedgerAdvance(conn, 'ledger-early', 1, {
    status: 'SEALED', entries: [], reviewedBy: 'reviewer-1', at: '2026-02-01T00:00:00.000Z',
  });
  assert.ok(advanced);
  assert.equal(advanced!.status, 'SEALED');
  assert.equal(advanced!.version, 2);
  assert.equal(advanced!.reviewedBy, 'reviewer-1');
  const reread = projectLedgersByProject(conn, 'proj-1').find((row) => row.ledgerId === 'ledger-early')!;
  assert.equal(reread.version, 2);
  assert.equal(reread.status, 'SEALED');
  assert.equal(projectLedgerAdvance(conn, 'missing', 1, { status: 'SEALED', at: NOW }), null);
});
