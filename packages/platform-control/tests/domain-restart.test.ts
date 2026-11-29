// A2：运行中重启后的 Job Object 记账查询。
// 监督器控制文件就是跨重启读模型：重启方读 accounting/drained 记录判断生死，
// 并通过 terminate 文件接管停止。全部为真实 helper / 真实磁盘文件的证据，不伪造进程。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { draft } from './helpers.js';
import {
  DOMAIN_CONTROL_FILE,
  WindowsJobSupervisor,
  readDomainEvidenceSync,
  requestDomainTerminate,
} from '../src/execution-domain.js';
import type { PlatformStore } from '../src/store.js';
import type { RunRepository } from '../src/runs.js';

const probe = (s: PlatformControlService) => s as unknown as { store: PlatformStore; runs: RunRepository };
const operator = { actorId: 'session:domain', kind: 'operator' as const };
const supervisor = { actorId: 'service:domain', kind: 'service' as const };
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));
const code = (wanted: string) => (error: any) => error.code === wanted;

async function fixture(t: any, executor: RunExecutor | null = null) {
  const root = await mkdtemp(join(tmpdir(), 'domain-restart-'));
  const path = join(root, 'control.sqlite');
  const service = new PlatformControlService(path, executor, undefined, { requireArtifacts: false });
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true }); });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  return { service, root };
}

/** Crash-window fixture: dispatch transaction committed, attempt bound with a control file path,
 *  permit consumed — then the control process "died". The control file content is the only truth. */
async function crashAfterConsume(
  service: PlatformControlService,
  runId: string,
  controlPath: string,
  records: string,
) {
  const { store, runs } = probe(service);
  const run = runs.get(runId);
  const launchId = `worker-${runId}-manual`;
  const fencingToken = run.snapshot.fencingToken + 1;
  await mkdir(join(controlPath, '..'), { recursive: true });
  await writeFile(controlPath, records, 'utf8');
  store.transaction(() => {
    runs.apply(runId, { type: 'dispatch', launchId, fencingToken }, run.snapshot.revision, 'test:crash');
    store.attemptInsert({
      launchId, runId, fencingToken, state: 'RUNNING', startedAt: new Date().toISOString(),
      leaseOwner: 'test:crash', leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    store.spawnPermitGrant({ permitId: launchId, runId, launchId, fencingToken, grantedAt: new Date().toISOString() });
    store.spawnPermitConsume(launchId, new Date().toISOString());
    store.attemptSetProcess(launchId, { pid: 40123, identity: `${40123}:${launchId}`, mode: 'child-process', domainControlPath: controlPath });
  });
  return launchId;
}

test('supervisor control file exposes live accounting and accepts a restart-style takeover', async t => {
  const root = await mkdtemp(join(tmpdir(), 'domain-live-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const supervisor = new WindowsJobSupervisor({ kind: 'windows-job' });
  const launch = await supervisor.launch(
    process.execPath,
    ['-e', 'setTimeout(()=>{},30000)'],
    { cwd: root, env: process.env, controlDir: root },
  );
  const controlPath = join(root, DOMAIN_CONTROL_FILE);
  try {
    const first = readDomainEvidenceSync(controlPath);
    assert.equal(first.available, true);
    assert.ok((first.started?.pid ?? 0) > 0, 'started 记录带目标 pid');
    assert.ok((first.started?.supervisorPid ?? 0) > 0, 'started 记录带监督器 pid');
    let sawAccounting = false;
    for (let i = 0; i < 60; i++) {
      const evidence = readDomainEvidenceSync(controlPath);
      if ((evidence.latestAccounting?.activeProcesses ?? 0) >= 1) { sawAccounting = true; break; }
      await delay(100);
    }
    assert.equal(sawAccounting, true, '周期记账（≤2s 一条）让重启方能读到 activeProcesses>0');
    assert.equal(readDomainEvidenceSync(controlPath).aliveLikely, true);

    // 重启式接管：只写 terminate 文件，不持任何 OS 句柄；运行中的监督器消费它并落 drained。
    await requestDomainTerminate(controlPath);
    let drained = false;
    for (let i = 0; i < 100; i++) {
      const evidence = readDomainEvidenceSync(controlPath);
      if (evidence.drainedProven) {
        drained = true;
        assert.ok(evidence.terminateRequested, '接管动作被监督器记录');
        assert.equal(evidence.drained?.exitCode, 1, 'TerminateJobObject 的退出码 1');
        break;
      }
      await delay(100);
    }
    assert.equal(drained, true, 'drained 记录 = OS 级停止证明');
    assert.equal(readDomainEvidenceSync(controlPath).aliveLikely, false);
  } finally {
    launch.child.kill('SIGKILL');
    await delay(150);
  }
});

test('reconcileOrphans reads the control file: drained settles by evidence, alive stays RUNNING', async t => {
  const { service, root } = await fixture(t);
  const controlDir = join(root, 'jobs');

  // 1) drained：退出已证明，业务回执随旧进程丢失 → FAILED（不是 UNKNOWN，更不是 SUCCEEDED）。
  const runA = service.createRun('listing', '1.0.0', {}, operator);
  await crashAfterConsume(service, runA.runId, join(controlDir, `${runA.runId}.ndjson`), [
    JSON.stringify({ type: 'started', pid: 101, supervisorPid: 202 }),
    JSON.stringify({ type: 'accounting', activeProcesses: 0 }),
    JSON.stringify({ type: 'drained', pid: 101, activeProcesses: 0, exitCode: 0 }),
  ].join('\n'));
  // 2) alive：记账 >0 且无 drained → 保持 RUNNING（UNKNOWN 在这里是谎报）。
  const runB = service.createRun('listing', '1.0.0', {}, operator);
  await crashAfterConsume(service, runB.runId, join(controlDir, `${runB.runId}.ndjson`), [
    JSON.stringify({ type: 'started', pid: 111, supervisorPid: 222 }),
    JSON.stringify({ type: 'accounting', activeProcesses: 1 }),
  ].join('\n'));
  // 3) 无控制文件 → 保守 UNKNOWN（原语义不变）。
  const runC = service.createRun('listing', '1.0.0', {}, operator);
  await crashAfterConsume(service, runC.runId, join(controlDir, `${runC.runId}.ndjson`), '');

  const result = service.reconcileOrphans(supervisor);
  // drained 与无文件两条落终态/UNKNOWN；alive 保持 RUNNING（不计入“已对账到终态”）。
  assert.equal(result.failed, 2);

  const runs = probe(service).runs;
  assert.equal(runs.get(runA.runId).snapshot.state, 'FAILED');
  assert.equal(runs.get(runA.runId).snapshot.reason, 'WORKER_RESULT_LOST_BY_RESTART');
  assert.equal(probe(service).store.attemptGet(probe(service).runs.get(runA.runId).snapshot.launchId!)?.state, 'FAILED');
  assert.equal(runs.get(runB.runId).snapshot.state, 'STARTING', '活域不能谎报 UNKNOWN');
  assert.equal(runs.get(runC.runId).snapshot.state, 'UNKNOWN');

  const audit = probe(service).store.auditList(0, 200).items;
  assert.ok(audit.some((e) => e.action === 'RUN_DOMAIN_DRAINED_AFTER_RESTART' && e.target === runA.runId));
  const alive = audit.find((e) => e.action === 'RUN_DOMAIN_ALIVE_AFTER_RESTART' && e.target === runB.runId);
  assert.equal((alive?.details as { activeProcesses?: number }).activeProcesses, 1);
  assert.equal((alive?.details as { supervisorPid?: number }).supervisorPid, 222);
});

test('operator takeover: drained settles by evidence; alive honors terminate-file; unbound refuses', async t => {
  const { service, root } = await fixture(t);
  const controlDir = join(root, 'jobs');

  const runDrained = service.createRun('listing', '1.0.0', {}, operator);
  await crashAfterConsume(service, runDrained.runId, join(controlDir, `d-${runDrained.runId}.ndjson`), [
    JSON.stringify({ type: 'started', pid: 301, supervisorPid: 401 }),
    JSON.stringify({ type: 'drained', pid: 301, activeProcesses: 0, exitCode: 0 }),
  ].join('\n'));
  const settled = await service.terminateRunDomain(runDrained.runId, operator);
  assert.equal(settled.record.snapshot.state, 'FAILED');
  assert.equal(settled.record.snapshot.reason, 'WORKER_RESULT_LOST_BY_RESTART');
  assert.equal(settled.drained, true);

  const runAlive = service.createRun('listing', '1.0.0', {}, operator);
  const alivePath = join(controlDir, `a-${runAlive.runId}.ndjson`);
  await crashAfterConsume(service, runAlive.runId, alivePath, [
    JSON.stringify({ type: 'started', pid: 311, supervisorPid: 411 }),
    JSON.stringify({ type: 'accounting', activeProcesses: 1 }),
  ].join('\n'));
  await assert.rejects(
    service.terminateRunDomain(runAlive.runId, operator, { timeoutMs: 400 }),
    code('RUN_DOMAIN_TERMINATE_TIMEOUT'),
    '没有活监督器消费 terminate 文件时超时，运行保持 RUNNING',
  );
  assert.equal(probe(service).runs.get(runAlive.runId).snapshot.state, 'STARTING');

  const runBare = service.createRun('listing', '1.0.0', {}, operator);
  await assert.rejects(service.terminateRunDomain(runBare.runId, operator), code('RUN_DOMAIN_TERMINATE_UNAVAILABLE'));
});

test('cancel-requested takeover settles CANCELLED, and the HTTP evidence route reflects state', async t => {
  const { service, root } = await fixture(t);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  const controlPath = join(root, 'jobs', `${run.runId}.ndjson`);
  const launchId = await crashAfterConsume(service, run.runId, controlPath, [
    JSON.stringify({ type: 'started', pid: 501, supervisorPid: 601 }),
    JSON.stringify({ type: 'accounting', activeProcesses: 0 }),
    JSON.stringify({ type: 'drained', pid: 501, activeProcesses: 0, exitCode: 1 }),
  ].join('\n'));
  // 取消请求落在已绑定 launch 的 STARTING 上：状态保持 STARTING + cancelRequested。
  const latest = probe(service).runs.get(run.runId);
  probe(service).runs.apply(run.runId, { type: 'cancel' }, latest.snapshot.revision, operator.actorId);

  const evidence = service.domainEvidence(run.runId, operator);
  assert.equal(evidence.available, true);
  assert.equal(evidence.drainedProven, true);
  assert.equal(evidence.attemptState, 'RUNNING');

  const result = await service.terminateRunDomain(run.runId, operator);
  assert.equal(result.record.snapshot.state, 'CANCELLED');
  assert.equal(result.record.snapshot.cancelRequested, true);
  assert.equal(probe(service).store.attemptGet(launchId)?.state, 'CANCELLED');
  assert.ok(probe(service).store.auditList(0, 100).items.some((e) => e.action === 'RUN_DOMAIN_TERMINATED' && e.target === run.runId));
});