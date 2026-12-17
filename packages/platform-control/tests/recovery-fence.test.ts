import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { PlatformError } from '../src/registry.js';
import { CONTROL_SCHEMA_VERSION, PlatformStore } from '../src/store.js';
import {
  installRecoveryFence,
  planFenceTransition,
  readRecoveryFence,
  recoveryEpochOf,
  recoveryPermitVerdict,
  type FenceInstallReport,
  type RecoveryFenceState,
} from '../src/recovery/epoch-fence.js';
import { applyLevel7Schema } from '../src/recovery/recovery-fence-schema.js';

const T0 = '2026-01-01T00:00:10.000Z';
const T1 = '2026-01-01T00:00:20.000Z';
const T2 = '2026-01-01T00:00:30.000Z';

/** 临时控制面库：PlatformStore 建到最新级，第 7 级入口再执行一次以验证重复执行无副作用；db 是独立裸连接。 */
function freshDb(t: TestContext): { db: PgConnection; store: PlatformStore } {
  const store = new PlatformStore(':memory:');
  const db = store.db;
  applyLevel7Schema(db);
  return { db, store };
}

/** 直接插一条 launch 行（store 的 attemptInsert 需要完整 LaunchAttempt 形状，这里只要最小列）。 */
const insertLaunch = (db: PgConnection, launchId: string, runId: string, state: string): void => {
  db.prepare('INSERT INTO launch_attempts(launch_id,run_id,fencing_token,state,started_at) VALUES(?,?,?,?,?)').run(launchId, runId, 100, state, T0);
};

/** 造一组在途行：outbox PENDING/CLAIMED/DONE、许可 GRANTED/CONSUMED、launch RUNNING/STARTING/SUCCEEDED。 */
const seedInFlight = (store: PlatformStore, db: PgConnection): void => {
  store.outboxEnqueue('run-a', T0);
  store.outboxEnqueue('run-b', T0);
  store.outboxClaim('worker-1', T1, 10, 60_000); // run-b → CLAIMED
  store.outboxEnqueue('run-c', T0);
  store.outboxComplete('dispatch-run-c'); // run-c → DONE
  store.spawnPermitGrant({ permitId: 'p1', runId: 'run-b', launchId: 'l1', fencingToken: 100, grantedAt: T0 });
  store.spawnPermitGrant({ permitId: 'p2', runId: 'run-e', launchId: 'l2', fencingToken: 101, grantedAt: T0 });
  store.spawnPermitConsume('l2', T1); // p2 → CONSUMED
  insertLaunch(db, 'l1', 'run-a', 'RUNNING');
  insertLaunch(db, 'l2', 'run-c', 'SUCCEEDED');
  insertLaunch(db, 'l3', 'run-d', 'STARTING');
};

type Row = Record<string, unknown>;
const all = (db: PgConnection, sql: string): Row[] => db.prepare(sql).all() as Row[];
const outboxRows = (db: PgConnection): Row[] =>
  all(db, 'SELECT message_id, state, last_error, recovery_epoch FROM outbox_messages ORDER BY message_id');
const permitRows = (db: PgConnection): Row[] =>
  all(db, 'SELECT permit_id, state, reason, recovery_epoch FROM spawn_permits ORDER BY permit_id');
const launchRows = (db: PgConnection): Row[] =>
  all(db, 'SELECT launch_id, state, recovery_epoch FROM launch_attempts ORDER BY launch_id');
const fenceRow = (db: PgConnection): Row => all(db, 'SELECT * FROM recovery_fence')[0];
const eventCount = (db: PgConnection): number =>
  Number((db.prepare('SELECT COUNT(*) AS count FROM recovery_fence_events').get() as { count: number }).count);
const tableNames = (db: PgConnection): string[] =>
  all(db, "SELECT table_name AS name FROM information_schema.tables WHERE table_schema=current_schema() AND table_name IN ('recovery_fence','recovery_fence_events')")
    .map((row) => String(row.name));
const columnNames = (db: PgConnection, table: string): string[] =>
  db
    .prepare('SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=?')
    .all(table)
    .map((row) => String(row.name));

test('applyLevel7Schema 重复执行无副作用：三表有代次列、两张新表存在', (t) => {
  const { db, store } = freshDb(t);
  try {
    assert.doesNotThrow(() => applyLevel7Schema(db));
    assert.doesNotThrow(() => applyLevel7Schema(db));
    for (const table of ['outbox_messages', 'launch_attempts', 'spawn_permits']) {
      assert.ok(columnNames(db, table).includes('recovery_epoch'), `${table} 缺 recovery_epoch`);
    }
    assert.deepEqual(tableNames(db).sort(), ['recovery_fence', 'recovery_fence_events']);
    // PG 门面库没有 user_version（权威版本随 control-schema.sql 内容进模板库名）；等价断言：
    // 重复执行第 7 级除幂等 DDL 外不写任何东西——栅栏单行与事件账仍为空（写入只属于 installRecoveryFence）。
    assert.equal(fenceRow(db), undefined, '重复执行第 7 级不得写栅栏单行');
    assert.equal(eventCount(db), 0, '重复执行第 7 级不得追加事件账');
    assert.ok(CONTROL_SCHEMA_VERSION >= 7, '第 7 级必须在当前控制面版本之内');
  } finally {
    store.close();
    store.close();
  }
});

test('readRecoveryFence 没有行为 undefined；recoveryEpochOf 为 0', (t) => {
  const { db, store } = freshDb(t);
  try {
    assert.equal(readRecoveryFence(db), undefined);
    assert.equal(recoveryEpochOf(db), 0);
  } finally {
    store.close();
    store.close();
  }
});

test('planFenceTransition 四种结果各一例；非法入参抛 RECOVERY_EPOCH_INVALID', (t) => {
  assert.equal(planFenceTransition(undefined, 3), 'FIRST_ADOPTION');
  assert.equal(planFenceTransition(4, 3), 'REGRESSED');
  assert.equal(planFenceTransition(3, 4), 'RECOVERY');
  assert.equal(planFenceTransition(3, 3), 'NORMAL');
  for (const [installed, authority] of [
    [-1, 2],
    [3, 1.5],
    [3, Number.NaN],
  ] as const) {
    assert.throws(
      () => planFenceTransition(installed as number | undefined, authority as number),
      (error: unknown) => error instanceof PlatformError && error.code === 'RECOVERY_EPOCH_INVALID',
      `入参 ${String(installed)}/${String(authority)} 应判定为非法`,
    );
  }
});

test('FIRST_ADOPTION：在途行盖章为目标代次，无作废，stamped 计数正确', (t) => {
  const { db, store } = freshDb(t);
  try {
    seedInFlight(store, db);
    const report = installRecoveryFence(db, { authorityEpoch: 3, actor: 'user:op', now: T2, reason: 'first-adoption' });
    const expected: FenceInstallReport = {
      kind: 'FIRST_ADOPTION',
      fromEpoch: null,
      toEpoch: 3,
      outbox: { stamped: 2, superseded: 0 },
      permits: { stamped: 2, superseded: 0 },
      openLaunches: { stamped: 2, supersededLaunchIds: [] },
      supersededRunIds: [],
    };
    assert.deepEqual(report, expected);
    for (const row of outboxRows(db)) {
      assert.equal(Number(row.recovery_epoch), row.state === 'DONE' ? 0 : 3, `outbox ${String(row.message_id)} 代次不对`);
      assert.notEqual(row.state, 'DEAD', '首装不得作废任何行');
    }
    for (const row of permitRows(db)) assert.equal(Number(row.recovery_epoch), 3, '许可在途行都该盖章');
    for (const row of launchRows(db)) {
      assert.equal(Number(row.recovery_epoch), row.state === 'SUCCEEDED' ? 0 : 3, `launch ${String(row.launch_id)} 代次不对`);
    }
    // BIGINT 列经 pg 驱动回读为字符串（pg-platform-store 头注），数值列统一 Number() 后比对。
    const fence = fenceRow(db);
    assert.deepEqual({ ...fence, fence_id: Number(fence.fence_id), installed_epoch: Number(fence.installed_epoch) }, {
      fence_id: 1,
      installed_epoch: 3,
      phase: 'SERVING',
      installed_at: T2,
      actor: 'user:op',
      reason: 'first-adoption',
    });
    const events = all(db, 'SELECT * FROM recovery_fence_events');
    assert.equal(events.length, 1);
    assert.equal(String(events[0].action), 'FENCE_INSTALLED');
    assert.equal(Number(events[0].from_epoch), 0);
    assert.equal(Number(events[0].to_epoch), 3);
  } finally {
    store.close();
    store.close();
  }
});

test('RECOVERY 3→4：旧代次在途外发物作废，launch 只收集，run_id 去重', (t) => {
  const { db, store } = freshDb(t);
  try {
    seedInFlight(store, db);
    installRecoveryFence(db, { authorityEpoch: 3, actor: 'user:op', now: T1 }); // 先首装到 3
    const report = installRecoveryFence(db, { authorityEpoch: 4, actor: 'user:op', now: T2, reason: 'restored' });
    assert.equal(report.kind, 'RECOVERY');
    assert.equal(report.fromEpoch, 3);
    assert.equal(report.toEpoch, 4);
    assert.deepEqual(report.outbox, { stamped: 0, superseded: 2 });
    assert.deepEqual(report.permits, { stamped: 0, superseded: 1 });
    assert.deepEqual(report.openLaunches, { stamped: 0, supersededLaunchIds: ['l1', 'l3'] });
    assert.deepEqual([...report.supersededRunIds].sort(), ['run-a', 'run-b', 'run-d']);
    const outbox = Object.fromEntries(outboxRows(db).map((row) => [String(row.message_id), row]));
    assert.equal(outbox['dispatch-run-a'].state, 'DEAD');
    assert.equal(outbox['dispatch-run-a'].last_error, 'RECOVERY_EPOCH_SUPERSEDED');
    assert.equal(outbox['dispatch-run-b'].state, 'DEAD');
    assert.equal(outbox['dispatch-run-b'].last_error, 'RECOVERY_EPOCH_SUPERSEDED');
    assert.equal(outbox['dispatch-run-c'].state, 'DONE', '终态 outbox 行不得被动');
    assert.equal(outbox['dispatch-run-c'].last_error, null);
    const permits = Object.fromEntries(permitRows(db).map((row) => [String(row.permit_id), row]));
    assert.equal(permits.p1.state, 'REVOKED');
    assert.equal(permits.p1.reason, 'RECOVERY_EPOCH_SUPERSEDED');
    assert.equal(permits.p2.state, 'CONSUMED', '已消费许可不得被动');
    assert.equal(permits.p2.reason, null);
    const launches = Object.fromEntries(launchRows(db).map((row) => [String(row.launch_id), row]));
    assert.equal(launches.l1.state, 'RUNNING', 'launch 状态只收集不改');
    assert.equal(launches.l3.state, 'STARTING', 'launch 状态只收集不改');
    assert.equal(launches.l2.state, 'SUCCEEDED');
    assert.equal(Number(fenceRow(db).installed_epoch), 4);
    assert.equal(fenceRow(db).phase, 'SERVING');
    const events = all(db, 'SELECT * FROM recovery_fence_events ORDER BY sequence');
    assert.equal(events.length, 2);
    assert.equal(Number(events[1].to_epoch), 4);
    assert.equal(Number(events[1].from_epoch), 3);
  } finally {
    store.close();
    store.close();
  }
});

test('REGRESSED 4→3：抛 RECOVERY_EPOCH_REGRESSED，库里什么都没改', (t) => {
  const { db, store } = freshDb(t);
  try {
    seedInFlight(store, db);
    installRecoveryFence(db, { authorityEpoch: 4, actor: 'user:op', now: T1 }); // 首装到 4
    const fenceBefore = fenceRow(db);
    const eventsBefore = eventCount(db);
    const outboxBefore = outboxRows(db);
    const permitsBefore = permitRows(db);
    assert.throws(
      () => installRecoveryFence(db, { authorityEpoch: 3, actor: 'user:op', now: T2 }),
      (error: unknown) => error instanceof PlatformError && error.code === 'RECOVERY_EPOCH_REGRESSED',
    );
    assert.deepEqual(fenceRow(db), fenceBefore, '拒绝时栅栏行不得变');
    assert.equal(eventCount(db), eventsBefore, '拒绝时事件账不得变');
    assert.deepEqual(outboxRows(db), outboxBefore, '拒绝时 outbox 不得变');
    assert.deepEqual(permitRows(db), permitsBefore, '拒绝时许可不得变');
  } finally {
    store.close();
    store.close();
  }
});

test('NORMAL 4→4：幂等返回零计数报告，不写任何东西', (t) => {
  const { db, store } = freshDb(t);
  try {
    seedInFlight(store, db);
    installRecoveryFence(db, { authorityEpoch: 4, actor: 'user:op', now: T1 }); // 首装到 4
    const fenceBefore = fenceRow(db);
    const eventsBefore = eventCount(db);
    const report = installRecoveryFence(db, { authorityEpoch: 4, actor: 'user:op', now: T2 });
    assert.equal(report.kind, 'RECOVERY');
    assert.equal(report.fromEpoch, 4);
    assert.equal(report.toEpoch, 4);
    assert.deepEqual(report.outbox, { stamped: 0, superseded: 0 });
    assert.deepEqual(report.permits, { stamped: 0, superseded: 0 });
    assert.deepEqual(report.openLaunches, { stamped: 0, supersededLaunchIds: [] });
    assert.deepEqual(report.supersededRunIds, []);
    assert.deepEqual(fenceRow(db), fenceBefore, '幂等安装不得改栅栏行');
    assert.equal(eventCount(db), eventsBefore, '幂等安装不得追加事件');
  } finally {
    store.close();
    store.close();
  }
});

test('recoveryPermitVerdict：无栅栏放行、同代次 SERVING 放行、旧回执只对账、其余拒绝', (t) => {
  const none: RecoveryFenceState | undefined = undefined;
  const serving: RecoveryFenceState = { installedEpoch: 3, phase: 'SERVING', installedAt: T2, actor: 'user:op' };
  const draining: RecoveryFenceState = { installedEpoch: 3, phase: 'DRAINING', installedAt: T2, actor: 'user:op' };
  const fenced: RecoveryFenceState = { installedEpoch: 3, phase: 'FENCED', installedAt: T2, actor: 'user:op' };
  assert.equal(recoveryPermitVerdict(none, 7, 'outbound'), 'ALLOW');
  assert.equal(recoveryPermitVerdict(serving, 3, 'claim'), 'ALLOW');
  assert.equal(recoveryPermitVerdict(serving, 2, 'receipt'), 'RECONCILE_ONLY');
  assert.equal(recoveryPermitVerdict(serving, 2, 'outbound'), 'REJECT');
  assert.equal(recoveryPermitVerdict(serving, 4, 'claim'), 'REJECT');
  assert.equal(recoveryPermitVerdict(draining, 3, 'claim'), 'REJECT');
  assert.equal(recoveryPermitVerdict(fenced, 3, 'claim'), 'REJECT');
});

test('readRecoveryFence 原样读回 FENCED 阶段（库侧 CHECK 允许该相位）', (t) => {
  const { db, store } = freshDb(t);
  try {
    db.prepare(
      'INSERT INTO recovery_fence(fence_id,installed_epoch,phase,installed_at,actor,reason) VALUES(1,5,?,?,?,NULL)',
    ).run('FENCED', T2, 'user:op');
    assert.deepEqual(readRecoveryFence(db), {
      installedEpoch: 5,
      phase: 'FENCED',
      installedAt: T2,
      actor: 'user:op',
    });
  } finally {
    store.close();
    store.close();
  }
});

test('作废报告与实改行一致：报告里的 run_id 只来自真正被作废的行', (t) => {
  const { db, store } = freshDb(t);
  try {
    seedInFlight(store, db);
    installRecoveryFence(db, { authorityEpoch: 3, actor: 'user:op', now: T1 }); // 先首装到 3
    // 让 run-b 那一行在 UPDATE 时被跳过（PG 口径：BEFORE UPDATE 行级触发器对该行 RETURN NULL 即跳过，
    // 等价于 SQLite 的 RAISE(IGNORE)）：
    // 报告里就不该再出现它的 run_id，计数也要跟着少一个。run-b 只经 outbox 进报告，故可直接断言。
    db.exec("CREATE FUNCTION pg_temp.skip_outbox_b() RETURNS trigger LANGUAGE plpgsql AS $tg$ BEGIN RETURN NULL; END $tg$;");
    db.exec(
      "CREATE TRIGGER skip_outbox_b BEFORE UPDATE ON outbox_messages FOR EACH ROW WHEN (OLD.message_id='dispatch-run-b') EXECUTE FUNCTION pg_temp.skip_outbox_b();",
    );
    const report = installRecoveryFence(db, { authorityEpoch: 4, actor: 'user:op', now: T2, reason: 'restored' });
    db.exec('DROP TRIGGER skip_outbox_b ON outbox_messages');

    assert.equal(report.outbox.superseded, 1);
    assert.deepEqual([...report.supersededRunIds].sort(), ['run-a', 'run-d']);
    const outbox = Object.fromEntries(outboxRows(db).map((row) => [String(row.message_id), row]));
    assert.notEqual(outbox['dispatch-run-b'].state, 'DEAD', '被跳过的那行不得被报告成已作废');
    assert.equal(outbox['dispatch-run-a'].state, 'DEAD');
  } finally {
    store.close();
    store.close();
  }
});

test('保存点已不存在时回滚失败不掩盖原始错误', (t) => {
  const { db, store } = freshDb(t);
  try {
    seedInFlight(store, db);
    installRecoveryFence(db, { authorityEpoch: 3, actor: 'user:op', now: T1 }); // 先首装到 3
    // plpgsql RAISE EXCEPTION 打断安装：原始错误必须原样抛出，不得被回滚清理的次生错误掩盖
    //（SQLite 口径下该错误会连保存点一起回滚掉；PG 口径保存点仍在，回滚清理正常完成）。
    db.exec("CREATE FUNCTION pg_temp.block_permit_update() RETURNS trigger LANGUAGE plpgsql AS $tg$ BEGIN RAISE EXCEPTION 'BLOCKED'; END $tg$;");
    db.exec('CREATE TRIGGER block_permit_update BEFORE UPDATE ON spawn_permits FOR EACH ROW EXECUTE FUNCTION pg_temp.block_permit_update();');
    assert.throws(
      () => installRecoveryFence(db, { authorityEpoch: 4, actor: 'user:op', now: T2, reason: 'restored' }),
      (error: unknown) => error instanceof Error && error.message.includes('BLOCKED'),
      '应抛触发器给出的原始错误，而不是 no such savepoint',
    );
    db.exec('DROP TRIGGER block_permit_update ON spawn_permits');
    // 连接仍可用，重试一次能正常安装。
    const report = installRecoveryFence(db, { authorityEpoch: 4, actor: 'user:op', now: T2, reason: 'restored' });
    assert.equal(report.toEpoch, 4);
    assert.equal(Number(fenceRow(db).installed_epoch), 4);
  } finally {
    store.close();
    store.close();
  }
});

test('事务性：作废中途被触发器打断，前面的 UPDATE 全部回滚', (t) => {
  const { db, store } = freshDb(t);
  try {
    seedInFlight(store, db);
    installRecoveryFence(db, { authorityEpoch: 3, actor: 'user:op', now: T1 }); // 首装到 3
    db.exec("CREATE FUNCTION pg_temp.block_permit_update() RETURNS trigger LANGUAGE plpgsql AS $tg$ BEGIN RAISE EXCEPTION 'BLOCKED'; END $tg$;");
    db.exec('CREATE TRIGGER block_permit_update BEFORE UPDATE ON spawn_permits FOR EACH ROW EXECUTE FUNCTION pg_temp.block_permit_update();');
    const fenceBefore = fenceRow(db);
    const eventsBefore = eventCount(db);
    const outboxBefore = outboxRows(db);
    const permitsBefore = permitRows(db);
    assert.throws(
      () => installRecoveryFence(db, { authorityEpoch: 4, actor: 'user:op', now: T2, reason: 'restored' }),
      (error: unknown) => error instanceof Error && error.message.includes('BLOCKED'),
      'permit UPDATE 应被触发器打断',
    );
    assert.deepEqual(outboxRows(db), outboxBefore, 'outbox 的 UPDATE 必须回滚');
    assert.deepEqual(permitRows(db), permitsBefore, 'permit 行不得变');
    assert.deepEqual(fenceRow(db), fenceBefore, '栅栏行不得变');
    assert.equal(eventCount(db), eventsBefore, '事件账不得追加');
    db.exec('DROP TRIGGER block_permit_update ON spawn_permits');
  } finally {
    store.close();
    store.close();
  }
});
