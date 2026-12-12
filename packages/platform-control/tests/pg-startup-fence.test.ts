/** PG 控制面启动时的「恢复后作废行扫描」合同测试：连真实 PostgreSQL，只用临时库 `pgsf_<random>`，
 *  `after` 里 DROP 并复核库不存在。
 *
 *  覆盖：无栅栏行 → skipped；两行旧代次 → 对应 Run 记 UNKNOWN + 审计、外发物作废，第二次调用
 *  reconciled=0 且 installed_epoch 不变；本代次行不处置；端口拒绝迁移只计入 runsSkipped。 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunState } from '@ec-clinical/platform-runtime';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import { RunRepository } from '../src/runs.js';
import { reconcileSupersededAfterRestore } from '../src/recovery/superseded-reconcile.js';
import {
  RECOVERY_EPOCH_SUPERSEDED,
  SUPERSEDED_RUN_AUDIT_ACTION,
  RUN_UNKNOWN_REFUSED,
  type StartupFencePorts,
  type StartupFenceRun,
} from '../src/recovery/startup-fence.js';
import type { PlatformStorePort, RunRecord } from '../src/store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const DB = `pgsf_${randomBytes(4).toString('hex')}`;
const NOW = '2026-01-01T00:00:00.000Z';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(DB);

const admin = (sql: string): void => {
  const conn = new PgConnection(connectionString('postgres'));
  try {
    conn.exec(sql);
  } finally {
    conn.close();
  }
};

const dropDatabase = (database: string): void => {
  try {
    admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  } catch {
    /* 清理失败不掩盖测试结论 */
  }
};

let store: PgPlatformStore;
let runs: RunRepository;

/** 造一条 Run 行：state/revision/launchId 决定它是否算在途、CAS 用哪个修订号。 */
const runRecord = (runId: string, launchId: string, state: RunState = 'RUNNING', revision = 1): RunRecord => ({
  runId,
  workId: null,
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
    runId,
    state,
    revision,
    cancelRequested: false,
    launchId,
    fencingToken: 1,
    barrier: { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false },
  },
  createdAt: NOW,
  updatedAt: NOW,
});

/** 与控制面 bootstrap 同口径的端口：在途 Run 从 store 读，UNKNOWN 走 RunRepository 的 CAS。 */
const portsOf = (overrides: Partial<StartupFencePorts> = {}): Pick<StartupFencePorts, 'inFlightRuns' | 'markRunUnknown' | 'audit'> => ({
  inFlightRuns: (): StartupFenceRun[] => {
    const inFlight: StartupFenceRun[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = runs.list(undefined, offset, 100);
      for (const run of page.items) {
        if (run.snapshot.state !== 'STARTING' && run.snapshot.state !== 'RUNNING') continue;
        inFlight.push({ runId: run.runId, state: run.snapshot.state, revision: run.snapshot.revision });
      }
      if (page.items.length < 100) return inFlight;
    }
  },
  markRunUnknown: (input) => {
    try {
      runs.apply(input.runId, { type: 'unknown', reason: input.reason }, input.expectedRevision, input.actor);
      return true;
    } catch {
      return false;
    }
  },
  audit: (actor, action, target, details) => store.audit(actor, action, target, details),
  ...overrides,
});

const countOf = (sql: string, ...params: (string | number)[]): number =>
  Number((store.db.prepare(sql).get(...params) as { count: unknown }).count);

before(() => {
  dropDatabase(DB);
  admin(`CREATE DATABASE ${DB}`);
  const fresh = new PgConnection(DB_URL);
  try {
    fresh.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    fresh.close();
  }
  store = new PgPlatformStore(DB_URL);
  // PgPlatformStore 尚未实现服务的全部公共面，按接缝类型注入（与 bootstrap 的注入口径一致）。
  runs = new RunRepository(store as unknown as PlatformStorePort);
});

after(() => {
  store?.close();
  dropDatabase(DB);
  // 复核临时库确已删除：pg_database 里不得再出现这个库名。
  const check = new PgConnection(connectionString('postgres'));
  try {
    assert.equal(check.prepare('SELECT 1 AS present FROM pg_database WHERE datname = ?').get(DB), undefined);
  } finally {
    check.close();
  }
});

test('① 没有栅栏行 → skipped，不处置任何行', () => {
  const report = reconcileSupersededAfterRestore({ db: store.db, ports: portsOf(), actor: 'service:startup', now: NOW });
  assert.equal(report.skipped, true);
  assert.equal(report.reconciled, 0);
});

test('② 两行旧代次 → Run 记 UNKNOWN + 审计，外发物作废；第二次幂等且 installed_epoch 不变', () => {
  store.db
    .prepare("INSERT INTO recovery_fence(fence_id,installed_epoch,phase,installed_at,actor) VALUES(1,5,'SERVING',?,?)")
    .run(NOW, 'operator:test');
  store.runInsert(runRecord('run-a', 'launch-a'));
  store.runInsert(runRecord('run-b', 'launch-b'));
  store.db
    .prepare("INSERT INTO launch_attempts(launch_id,run_id,fencing_token,state,started_at,recovery_epoch) VALUES('launch-a','run-a',1,'RUNNING',?,3),('launch-b','run-b',1,'RUNNING',?,3)")
    .run(NOW, NOW);
  store.db
    .prepare("INSERT INTO outbox_messages(message_id,run_id,kind,state,attempts,next_attempt_at,created_at,updated_at,recovery_epoch) VALUES('msg-a','run-a','run.dispatch','PENDING',0,?,?,?,3)")
    .run(NOW, NOW, NOW);
  store.db
    .prepare("INSERT INTO spawn_permits(permit_id,run_id,launch_id,fencing_token,state,granted_at,recovery_epoch) VALUES('permit-a','run-a','launch-a',1,'GRANTED',?,3)")
    .run(NOW);

  const report = reconcileSupersededAfterRestore({ db: store.db, ports: portsOf(), actor: 'service:startup', now: NOW });
  assert.equal(report.skipped, false);
  assert.equal(report.reconciled, 2);
  assert.deepEqual(report.runsSkipped, []);
  assert.equal(runs.get('run-a').snapshot.state, 'UNKNOWN');
  assert.equal(runs.get('run-b').snapshot.state, 'UNKNOWN');
  assert.equal(runs.get('run-a').snapshot.reason, RECOVERY_EPOCH_SUPERSEDED);
  assert.equal(
    (store.db.prepare("SELECT state FROM outbox_messages WHERE message_id='msg-a'").get() as { state: string }).state,
    'DEAD',
  );
  assert.equal(
    (store.db.prepare("SELECT state FROM spawn_permits WHERE permit_id='permit-a'").get() as { state: string }).state,
    'REVOKED',
  );
  assert.equal(countOf('SELECT COUNT(*) AS count FROM audit_events WHERE action=?', SUPERSEDED_RUN_AUDIT_ACTION), 2);
  const installed = (store.db.prepare('SELECT installed_epoch FROM recovery_fence WHERE fence_id=1').get() as {
    installed_epoch: unknown;
  }).installed_epoch;
  assert.equal(Number(installed), 5);

  // 第二次：外发物已作废、Run 已终态，reconciled=0；栅栏单行原样。
  const again = reconcileSupersededAfterRestore({ db: store.db, ports: portsOf(), actor: 'service:startup', now: NOW });
  assert.equal(again.reconciled, 0);
  assert.equal(countOf('SELECT COUNT(*) AS count FROM audit_events WHERE action=?', SUPERSEDED_RUN_AUDIT_ACTION), 2);
  assert.equal(
    Number((store.db.prepare('SELECT installed_epoch FROM recovery_fence WHERE fence_id=1').get() as { installed_epoch: unknown }).installed_epoch),
    5,
  );
});

test('③ 本代次行不处置：recovery_epoch 等于已装代次的在途行保持原样', () => {
  store.runInsert(runRecord('run-current', 'launch-current'));
  store.db
    .prepare("INSERT INTO launch_attempts(launch_id,run_id,fencing_token,state,started_at,recovery_epoch) VALUES('launch-current','run-current',1,'RUNNING',?,5)")
    .run(NOW);
  const report = reconcileSupersededAfterRestore({ db: store.db, ports: portsOf(), actor: 'service:startup', now: NOW });
  assert.equal(report.reconciled, 0);
  assert.equal(runs.get('run-current').snapshot.state, 'RUNNING');
  assert.equal(
    (store.db.prepare("SELECT state FROM launch_attempts WHERE launch_id='launch-current'").get() as { state: string }).state,
    'RUNNING',
  );
});

test('④ 端口拒绝迁移 → 计入 runsSkipped，不中断其余处置', () => {
  store.runInsert(runRecord('run-refused', 'launch-refused'));
  store.db
    .prepare("INSERT INTO launch_attempts(launch_id,run_id,fencing_token,state,started_at,recovery_epoch) VALUES('launch-refused','run-refused',1,'RUNNING',?,4)")
    .run(NOW);
  const report = reconcileSupersededAfterRestore({
    db: store.db,
    ports: portsOf({ markRunUnknown: () => false }),
    actor: 'service:startup',
    now: NOW,
  });
  assert.equal(report.reconciled, 0);
  assert.deepEqual(report.runsSkipped, [{ runId: 'run-refused', reason: RUN_UNKNOWN_REFUSED }]);
});
