/** PG 版「交付 / 出站」存储函数的合同测试：连真实 PostgreSQL（测试库 ecpgdlv_test），
 *  覆盖 delivery-outbox.ts 的 20 个函数。每个用例前重建库并应用 pg/control-schema.sql；
 *  spawnPermit 并发用两个子进程（各自一条连接）制造真并发。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  outboxCounts, outboxDeadLetter, outboxForRun, outboxPark, outboxRearmByLastError, outboxRelease,
  outboxRetry, packagesByState, runCommandDead, runCommandEnqueue, spawnPermit, spawnPermitAbort,
  spawnPermitConsume, spawnPermitExpire, spawnPermitForRun, spawnPermitGrant, spawnPermitRevoke,
  usageReportInsert, usageReportsForProject, usageReportsForWork,
} from '../src/pg/store/delivery-outbox.js';
import type { RunCommandRecord } from '../src/command-outbox-store.js';
import type { UsageReportRecord } from '../src/integration/usage-report-store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpgdlv_test';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-01T00:05:00.000Z';
const NODE = process.execPath;
const MODULE_URL = pathToFileURL(join(process.cwd(), 'src/pg/store/delivery-outbox.js')).href;

let conn: PgConnection;
let tmp: string;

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

const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const runChild = (scriptPath: string): Promise<{ stdout: string; code: number | null }> =>
  new Promise((resolve) => {
    execFile(NODE, ['--import', 'tsx', scriptPath], { cwd: process.cwd() }, (error, stdout) => {
      resolve({ stdout: String(stdout).trim(), code: error ? (error.code as number ?? 1) : 0 });
    });
  });

/** 直接插一行 outbox_messages（outboxEnqueue 不在本批移植范围）。 */
const insertOutbox = (
  messageId: string, runId: string, state = 'PENDING', attempts = 0, lastError: string | null = null,
  createdAt = NOW,
): void => {
  conn
    .prepare(
      'INSERT INTO outbox_messages(message_id,run_id,kind,state,attempts,next_attempt_at,last_error,created_at,updated_at,recovery_epoch) VALUES(?,?,?,?,?,?,?,?,?,0)',
    )
    .run(messageId, runId, 'run.dispatch', state, attempts, createdAt, lastError, createdAt, createdAt);
};

const usageRecord = (reportId: string, digest: string, reportedAt: string, receivedAt: string): UsageReportRecord => ({
  reportId,
  tenantId: 'tenant-1',
  projectId: 'project-1',
  workId: 'work-1',
  runId: null,
  source: 'external-channel',
  roleId: null,
  modelId: 'model-1',
  modelVersion: 'v1',
  completeness: 'COMPLETE',
  payload: JSON.stringify({ reportId }),
  payloadDigest: digest,
  reportedAt,
  receivedAt,
});

const commandRecord = (messageId: string, idempotencyKey: string, kind = 'run.cancel'): RunCommandRecord => ({
  messageId,
  kind,
  runId: 'run-cmd-1',
  idempotencyKey,
  payloadVersion: 1,
  payloadDigest: 'payload-digest',
  payload: '{"kind":"run.cancel"}',
  expectedRevision: 3,
  createdAt: NOW,
});

before(() => {
  resetDatabase();
  conn = new PgConnection(DB_URL);
  tmp = mkdtempSync(join(tmpdir(), 'pg-dlv-'));
});

after(() => {
  conn?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('① outboxForRun / outboxCounts：按 run 取最新一条，计数转数字', () => {
  insertOutbox('m-old', 'run-a', 'PENDING', 0, null, NOW);
  insertOutbox('m-new', 'run-a', 'DONE', 2, null, LATER);
  const latest = outboxForRun(conn, 'run-a');
  assert.equal(latest?.messageId, 'm-new');
  assert.equal(latest?.attempts, 2);
  assert.equal(latest?.state, 'DONE');
  assert.equal(outboxForRun(conn, 'run-none'), undefined);
  const counts = outboxCounts(conn);
  assert.equal(counts.PENDING, 1);
  assert.equal(counts.DONE, 1);
  assert.equal(typeof counts.PENDING, 'number');
});

test('② outboxPark：只改 PENDING 行、不动 attempts；非 PENDING 与不存在返回 false', () => {
  insertOutbox('m-park', 'run-p', 'PENDING', 1);
  assert.equal(outboxPark(conn, 'm-park', 'NO_EXECUTOR_CONFIGURED', LATER), true);
  const parked = outboxForRun(conn, 'run-p');
  assert.equal(parked?.attempts, 1, 'park 不消耗重试预算');
  assert.equal(parked?.nextAttemptAt, LATER);
  assert.equal(parked?.lastError, 'NO_EXECUTOR_CONFIGURED');
  assert.equal(outboxPark(conn, 'm-park-absent', 'x', LATER), false);
  conn.prepare("UPDATE outbox_messages SET state='CLAIMED' WHERE message_id='m-park'").run();
  assert.equal(outboxPark(conn, 'm-park', 'x', LATER), false, 'CLAIMED 行不可挂起');
});

test('③ outboxRelease 退回认领预算，outboxRetry 记错误并重新到期', () => {
  insertOutbox('m-rel', 'run-r', 'CLAIMED', 3);
  outboxRelease(conn, 'm-rel', 'REGISTERED_ARTIFACT_EXECUTOR_MISSING');
  const released = outboxForRun(conn, 'run-r');
  assert.equal(released?.state, 'PENDING');
  assert.equal(released?.attempts, 2, 'release 退回 claim 收的那一笔');
  assert.equal(released?.lastError, 'REGISTERED_ARTIFACT_EXECUTOR_MISSING');
  outboxRetry(conn, 'm-rel', 'BOOM', LATER);
  const retried = outboxForRun(conn, 'run-r');
  assert.equal(retried?.state, 'PENDING');
  assert.equal(retried?.nextAttemptAt, LATER);
  assert.equal(retried?.lastError, 'BOOM');
});

test('④ outboxDeadLetter 转 DEAD；outboxRearmByLastError 只复位同因死信并返回行数', () => {
  insertOutbox('m-dead-1', 'run-d1', 'CLAIMED', 5);
  insertOutbox('m-dead-2', 'run-d2', 'CLAIMED', 4);
  outboxDeadLetter(conn, 'm-dead-1', 'BOOM');
  outboxDeadLetter(conn, 'm-dead-2', 'OTHER');
  assert.equal(outboxCounts(conn).DEAD, 2);
  assert.equal(outboxRearmByLastError(conn, 'BOOM'), 1);
  const rearmed = outboxForRun(conn, 'run-d1');
  assert.equal(rearmed?.state, 'PENDING');
  assert.equal(rearmed?.attempts, 5, 'rearm 不动 attempts');
  assert.equal(outboxForRun(conn, 'run-d2')?.state, 'DEAD', '其他失败原因不碰');
  assert.equal(outboxRearmByLastError(conn, 'BOOM'), 0);
});

test('⑤ spawnPermit 生命周期：grant/读回/consume CAS/重复消费/revoke/abort/expire', () => {
  spawnPermitGrant(conn, { permitId: 'p1', runId: 'run-s', launchId: 'l1', fencingToken: 7, grantedAt: NOW });
  const granted = spawnPermit(conn, 'l1');
  assert.equal(granted?.state, 'GRANTED');
  assert.equal(granted?.fencingToken, 7, 'BIGINT 回读转数字');
  assert.equal(spawnPermitForRun(conn, 'run-s')?.permitId, 'p1');
  assert.equal(spawnPermitConsume(conn, 'l1', LATER), true);
  assert.equal(spawnPermit(conn, 'l1')?.state, 'CONSUMED');
  assert.equal(spawnPermit(conn, 'l1')?.consumedAt, LATER);
  assert.equal(spawnPermitConsume(conn, 'l1', LATER), false, '已消费不可再消费');
  assert.equal(spawnPermitRevoke(conn, 'l1', LATER, 'TOO_LATE'), false, '已消费不可撤销');
  assert.equal(spawnPermitAbort(conn, 'l1', LATER, 'PROVEN_NOT_STARTED'), true);
  assert.equal(spawnPermit(conn, 'l1')?.state, 'ABORTED');

  spawnPermitGrant(conn, { permitId: 'p2', runId: 'run-s', launchId: 'l2', fencingToken: 8, grantedAt: LATER });
  assert.equal(spawnPermitExpire(conn, 'l2', LATER, 'LEASE_EXPIRED'), true);
  assert.equal(spawnPermit(conn, 'l2')?.state, 'EXPIRED');
  assert.equal(spawnPermitExpire(conn, 'l2', LATER, 'LEASE_EXPIRED'), false);

  spawnPermitGrant(conn, { permitId: 'p3', runId: 'run-s', launchId: 'l3', fencingToken: 9, grantedAt: LATER });
  assert.equal(spawnPermitRevoke(conn, 'l3', LATER, 'CANCELLED'), true);
  assert.equal(spawnPermit(conn, 'l3')?.state, 'REVOKED');
  assert.equal(spawnPermitConsume(conn, 'l3', LATER), false, '撤销后的许可不许消费');
});

test('⑥ spawnPermitConsume 用错 epoch 应失败：代次落后于已装栅栏的 GRANTED 许可不可消费', () => {
  spawnPermitGrant(conn, { permitId: 'p-epoch', runId: 'run-e', launchId: 'l-epoch', fencingToken: 1, grantedAt: NOW });
  conn
    .prepare("INSERT INTO recovery_fence(fence_id,installed_epoch,phase,installed_at,actor) VALUES(1,3,'SERVING',?, 'test')")
    .run(NOW);
  assert.equal(spawnPermitConsume(conn, 'l-epoch', LATER), false, '旧代次许可必须被围栏挡住');
  assert.equal(spawnPermit(conn, 'l-epoch')?.state, 'GRANTED');
  conn.prepare('DELETE FROM recovery_fence WHERE fence_id=1').run();
});

test('⑦ spawnPermit 并发：两条连接同时申请同一 launch，恰一个成功', async () => {
  const script = join(tmp, 'grant-race.mjs');
  const go = join(tmp, 'go');
  writeFileSync(script, `
import { existsSync } from 'node:fs';
import { PgConnection } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/pg/pg-connection.js')).href)};
import { spawnPermitGrant } from ${JSON.stringify(MODULE_URL)};
const conn = new PgConnection(${JSON.stringify(DB_URL)});
while (!existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
try {
  spawnPermitGrant(conn, { permitId: 'p-race-' + process.pid, runId: 'run-race', launchId: 'launch-race', fencingToken: 1, grantedAt: ${JSON.stringify(NOW)} });
  process.stdout.write('OK');
} catch (error) {
  process.stdout.write('ERR:' + String(error?.code ?? 'unknown'));
} finally {
  conn.close();
}
`);
  const runs = [runChild(script), runChild(script)];
  sleepSync(400);
  writeFileSync(go, 'go');
  const results = await Promise.all(runs);
  const oks = results.filter((r) => r.stdout === 'OK').length;
  const uniqueViolations = results.filter((r) => r.stdout.includes('ERR:23505')).length;
  assert.equal(oks, 1, `应恰有一个 grant 成功，实测 ${JSON.stringify(results.map((r) => r.stdout))}`);
  assert.equal(uniqueViolations, 1, '另一个应由 launch_id 唯一索引拒绝');
  const rows = conn.prepare("SELECT COUNT(*) AS n FROM spawn_permits WHERE launch_id='launch-race'").get() as { n: string };
  assert.equal(Number(rows.n), 1);
});

test('⑧ runCommandEnqueue 幂等入队；runCommandDead 按 kind 取死信', () => {
  assert.equal(runCommandEnqueue(conn, commandRecord('cmd-1', 'idem-1')), 'ENQUEUED');
  assert.equal(runCommandEnqueue(conn, commandRecord('cmd-2', 'idem-1')), 'DUPLICATE');
  assert.equal(runCommandEnqueue(conn, commandRecord('cmd-3', 'idem-2', 'run.pause')), 'ENQUEUED');
  conn.prepare("UPDATE run_command_outbox SET state='DEAD', last_error='BOOM', updated_at=? WHERE message_id='cmd-3'").run(LATER);
  const dead = runCommandDead(conn, 'run.pause', 10);
  assert.equal(dead.length, 1);
  assert.equal(dead[0].messageId, 'cmd-3');
  assert.equal(dead[0].state, 'DEAD');
  assert.equal(dead[0].expectedRevision, 3, 'BIGINT 可空列回读为数字');
  assert.equal(runCommandDead(conn, 'run.cancel', 10).length, 0);
});

test('⑨ usageReportInsert 判 INSERTED/SAME/CONFLICT；两个读口按序返回', () => {
  assert.equal(usageReportInsert(conn, usageRecord('r1', 'digest-a', '2026-01-01T00:00:01Z', '2026-01-01T00:00:09Z')), 'INSERTED');
  assert.equal(usageReportInsert(conn, usageRecord('r1', 'digest-a', '2026-01-01T00:00:01Z', '2026-01-01T00:00:09Z')), 'SAME');
  assert.equal(usageReportInsert(conn, usageRecord('r1', 'digest-b', '2026-01-01T00:00:01Z', '2026-01-01T00:00:09Z')), 'CONFLICT');
  usageReportInsert(conn, usageRecord('r0', 'digest-c', '2026-01-01T00:00:00Z', '2026-01-01T00:00:10Z'));
  const forWork = usageReportsForWork(conn, 'work-1');
  assert.deepEqual(forWork.map((row) => row.reportId), ['r0', 'r1'], '按 reported_at 升序');
  const page = usageReportsForProject(conn, 'project-1', 1, 0);
  assert.deepEqual(page.map((row) => row.reportId), ['r0'], '按 received_at 降序取第一页');
  const second = usageReportsForProject(conn, 'project-1', 1, 1);
  assert.deepEqual(second.map((row) => row.reportId), ['r1'], 'offset 翻页');
  assert.equal(second[0].payloadDigest, 'digest-a');
});

test('⑩ packagesByState：按 created_at 升序取指定状态，body 解码且不臆造 version', () => {
  const insertPackage = (packageId: string, state: string, createdAt: string): void => {
    const body = JSON.stringify({ packageId, workId: 'work-pkg', runId: 'run-pkg', appId: 'app-1', state, sealedBy: 'op', revision: 1, createdAt, updatedAt: createdAt });
    conn
      .prepare('INSERT INTO delivery_packages(package_id,work_id,run_id,app_id,state,package_digest,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(packageId, 'work-pkg', 'run-pkg', 'app-1', state, 'digest', body, createdAt, createdAt);
  };
  insertPackage('pkg-b', 'SEALED', '2026-01-01T00:00:02Z');
  insertPackage('pkg-a', 'SEALED', '2026-01-01T00:00:01Z');
  insertPackage('pkg-c', 'DELIVERED', '2026-01-01T00:00:00Z');
  const sealed = packagesByState(conn, 'SEALED', 10);
  assert.deepEqual(sealed.map((row) => row.packageId), ['pkg-a', 'pkg-b'], '同状态按 created_at 升序');
  assert.equal(sealed[0].state, 'SEALED');
  assert.equal('version' in sealed[0], false, '库里没有 version 列时不出现该字段');
  assert.equal(packagesByState(conn, 'SEALED', 1).length, 1);
  assert.equal(packagesByState(conn, 'RECEIVED', 10).length, 0);
});
