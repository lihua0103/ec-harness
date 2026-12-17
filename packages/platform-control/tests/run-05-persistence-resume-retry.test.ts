/** One persistent Work carries successive Runs, a resumed native Session resolves back to that
 *  same Work, and a failed Run is never redispatched by itself — only an explicit operator retry
 *  creates the next attempt. The facts are observed through the public service surface only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { InputCommit } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import { PgConnection } from '../src/pg/pg-connection.js';
import { derivePgDatabaseName, facadePgUrlForStore } from '../src/store.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { deferDatabaseDrop } from './pg-fixture.js';
// 工作台会话续接合同：走 platform-workbench 声明的 ./src/* 导出面（源直连，不依赖已构建 lib）。
import { isBoundDeepLink, parseWorkContext, resolveOpenTarget } from '../../platform-workbench/src/work-context.js';

const operator: Principal = { actorId: 'session:work-run-test', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:work-run-test', kind: 'service' };
const digest = 'a'.repeat(64);
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

class CaptureExecutor implements RunExecutor {
  readonly kind = 'capture';
  inputs: InputCommit[] | undefined;
  async dispatch(input: { inputs?: InputCommit[]; launchId?: string; fencingToken?: number }) {
    this.inputs = input.inputs;
    return { launchId: input.launchId ?? 'launch-work-run-1', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-work-run-'));
  const executor = new CaptureExecutor();
  const path = join(root, 'control.sqlite');
  const service = new PlatformControlService(path, executor);
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  return { root, path, executor, service };
};

const createWork = (service: PlatformControlService, title: string) =>
  service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title }, operator);

test('one Work carries successive Runs, a resumed Session resolves to it, and only an explicit retry follows a failure', async () => {
  const { root, service } = await setup();
  try {
    const work = createWork(service, '多次尝试');
    const first = service.createWorkRun(work.workId, { goal: 'first' }, operator);
    assert.equal(first.workId, work.workId);
    assert.equal(first.snapshot.state, 'QUEUED');
    // A second Run cannot start while the first is still non-terminal.
    assert.throws(() => service.createWorkRun(work.workId, {}, operator), isPlatformError('WORK_ACTIVE_RUN_EXISTS'));

    // A native Session bound to the Work resolves back to it from both directions.
    const domain = service.registerDomain(
      { owner: `owner:${operator.actorId}`, kind: 'local', capabilities: [] },
      operator,
    );
    service.bindWorkSession(
      { workId: work.workId, domainId: domain.domainId, sessionId: 'session-first', releaseDigest: digest },
      operator,
    );
    assert.equal(service.workBinding(work.workId, operator)?.sessionId, 'session-first');
    assert.equal(service.bindingForSession(domain.domainId, 'session-first', operator)?.workId, work.workId);

    // Retry is refused while the Run is not a terminal failure.
    assert.throws(() => service.retryRun(first.runId, operator), isPlatformError('RUN_RETRY_NOT_TERMINAL_FAILURE'));

    const failed = service.fail(first.runId, first.snapshot.revision, 'synthetic failure', supervisor);
    assert.equal(failed.snapshot.state, 'FAILED');

    // Only the explicit retry creates the next attempt, still under the same Work.
    const retried = service.retryRun(first.runId, operator);
    assert.notEqual(retried.runId, first.runId);
    assert.equal(retried.workId, work.workId);
    assert.equal(retried.snapshot.state, 'QUEUED');
    assert.equal((retried.input as { retryOf?: string }).retryOf, first.runId);
    const runs = service.runsForWork(work.workId, 0, 20, operator);
    assert.equal(runs.total, 2);
    assert.equal(runs.items.every((run) => run.workId === work.workId), true);

    // Re-binding the same Work moves primary to the new Session and demotes the old one.
    service.bindWorkSession(
      { workId: work.workId, domainId: domain.domainId, sessionId: 'session-second', releaseDigest: digest },
      operator,
    );
    assert.equal(service.workBinding(work.workId, operator)?.sessionId, 'session-second');
    assert.equal(service.bindingForSession(domain.domainId, 'session-second', operator)?.workId, work.workId);
    const history = service.workBindingHistory(work.workId, operator);
    assert.equal(history.length, 2);
    assert.equal(history.find((binding) => binding.sessionId === 'session-first')?.relation, 'reopened');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a failed Run stays FAILED and no automatic scan redispatches it', async () => {
  const { root, service } = await setup();
  try {
    const work = createWork(service, '失败不自动重试');
    const run = service.createWorkRun(work.workId, { goal: 'only attempt' }, operator);
    const failed = service.fail(run.runId, run.snapshot.revision, 'synthetic failure', supervisor);
    assert.equal(failed.snapshot.state, 'FAILED');

    const before = service.runsForWork(work.workId, 0, 20, operator);
    assert.equal(before.total, 1);
    assert.equal(before.items[0].runId, run.runId);
    assert.equal(before.items[0].snapshot.state, 'FAILED');
    const attemptsBefore = service.attempts(run.runId, operator).length;

    // The scheduler scans only QUEUED Runs: a FAILED Run is not picked up and keeps its state.
    const dispatched = await service.dispatchQueued(10, supervisor);
    assert.equal(dispatched.length, 0);
    const after = service.runsForWork(work.workId, 0, 20, operator);
    assert.equal(after.total, 1);
    assert.equal(after.items[0].snapshot.state, 'FAILED');
    assert.equal(after.items[0].snapshot.revision, before.items[0].snapshot.revision);
    assert.equal(service.attempts(run.runId, operator).length, attemptsBefore);
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'FAILED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

// ── RUN-05 三要素专项：持久化 / 会话续接 / 失败重试 ─────────────────────────────
// 控制面 Work/Run 是 PG 持久表（pg/control-schema.sql 的 works/runs）；PlatformStore 门面把
// storePath 派生为 PG 库名（同 path 同 pid → 同库），重开实例即「进程内状态清空后重启」语义，
// 同一事实可再用只读连接直连派生库复核（doctor/migration 同款定位）。会话续接用工作台真实合同
// 解析控制面 resolveWorkContext 的 payload；失败重试走 service.retryRun 真实签名。全程合成夹具，
// 不引 clinically 真实数据。隔离守卫在任何探测/连接前硬校验本轮环境（缺失/不一致直接抛错，
// 绝不被 skip 吞掉、绝不回落 PGHOST/默认凭据连共享实例）；实例不可用才按 pg-fixture 约定 skip。
let probeResult: string | null | undefined;
const pgUnavailable = (): string | null => {
  if (probeResult !== undefined) return probeResult;
  const pg = requireIsolatedPg();
  try {
    new PgConnection(pg.url).close();
    probeResult = null;
  } catch (error) {
    probeResult = `隔离实例应用库连接失败：${(error as Error).message}`;
  }
  return probeResult;
};

test('持久化：Work/Run 创建后新开 service/store 实例仍可从 PG 读回，生命周期字段不丢', async (t) => {
  const unavailable = pgUnavailable();
  if (unavailable) { t.skip(unavailable); return; }
  const root = await mkdtemp(join(tmpdir(), 'run05-persist-'));
  const storePath = join(root, 'control.sqlite');
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  const first = new PlatformControlService(storePath, null);
  deferDatabaseDrop(derivePgDatabaseName(storePath));
  const origin = { workId: '', title: '', projectId: '', createdAt: '', updatedAt: '', workRevision: 1, runId: '', runRevision: 0 };
  try {
    first.registerApp(draft(), operator);
    first.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = first.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '持久工作' }, operator);
    const run = first.createWorkRun(work.workId, { goal: 'persist' }, operator);
    origin.workId = work.workId;
    origin.title = work.title;
    origin.projectId = work.projectId;
    origin.createdAt = work.createdAt;
    origin.updatedAt = work.updatedAt;
    origin.workRevision = work.revision ?? 1;
    origin.runId = run.runId;
    origin.runRevision = run.snapshot.revision;
  } finally {
    first.close();
  }

  // 新开 service/store 实例：同 path 同 pid → 同一派生 PG 库，一切事实从 PG 读回。
  const reopened = new PlatformControlService(storePath, null);
  try {
    const work = reopened.getWork(origin.workId, operator);
    assert.equal(work.workId, origin.workId);
    assert.equal(work.title, origin.title);
    assert.equal(work.projectId, origin.projectId);
    assert.equal(work.appId, 'listing');
    assert.equal(work.appVersion, '1.0.0');
    assert.equal(work.state, 'ACTIVE');
    assert.equal(work.createdBy, operator.actorId);
    assert.equal(work.createdAt, origin.createdAt);
    assert.equal(work.updatedAt, origin.updatedAt);
    assert.equal(work.revision ?? 1, origin.workRevision);

    const run = reopened.getRun(origin.runId, operator);
    assert.equal(run.runId, origin.runId);
    assert.equal(run.workId, origin.workId);
    assert.equal(run.appId, 'listing');
    assert.equal(run.appVersion, '1.0.0');
    assert.equal(run.snapshot.state, 'QUEUED');
    assert.equal(run.snapshot.revision, origin.runRevision);
    assert.deepEqual(run.input, { goal: 'persist' });
    const runs = reopened.runsForWork(origin.workId, 0, 20, operator);
    assert.equal(runs.total, 1);
    assert.equal(runs.items[0]?.runId, origin.runId);
  } finally {
    reopened.close();
  }
});

test('持久化：直连派生 PG 库读 works/runs 持久表，行与实例读回一致', async (t) => {
  const unavailable = pgUnavailable();
  if (unavailable) { t.skip(unavailable); return; }
  const root = await mkdtemp(join(tmpdir(), 'run05-pg-'));
  const storePath = join(root, 'control.sqlite');
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  let workId = '';
  let runId = '';
  let runRevision = 0;
  const first = new PlatformControlService(storePath, null);
  deferDatabaseDrop(derivePgDatabaseName(storePath));
  try {
    first.registerApp(draft(), operator);
    first.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = first.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '持久工作' }, operator);
    const run = first.createWorkRun(work.workId, { goal: 'direct-pg' }, operator);
    workId = work.workId;
    runId = run.runId;
    runRevision = run.snapshot.revision;
  } finally {
    first.close();
  }

  // 实例已销毁：只读连接打开同一派生库（facadePgUrlForStore 是 doctor/migration 的同款定位），
  // works/runs 持久表行在场且状态一致——持久化不依赖任何进程内状态。
  const conn = new PgConnection(facadePgUrlForStore(storePath));
  try {
    const workRow = conn.prepare('SELECT work_id, app_id, state FROM works WHERE work_id = ?').get(workId);
    assert.ok(workRow, 'works 持久表有行');
    assert.equal(String(workRow.work_id), workId);
    assert.equal(String(workRow.state), 'ACTIVE');
    assert.equal(String(workRow.app_id), 'listing');
    const runRow = conn.prepare('SELECT run_id, work_id, state, revision FROM runs WHERE run_id = ?').get(runId);
    assert.ok(runRow, 'runs 持久表有行');
    assert.equal(String(runRow.run_id), runId);
    assert.equal(String(runRow.work_id), workId);
    assert.equal(String(runRow.state), 'QUEUED');
    assert.equal(Number(runRow.revision), runRevision);
  } finally {
    conn.close();
  }
});

test('会话续接：重启后工作台 work-context 续接同一原生会话，上下文一致', async (t) => {
  const unavailable = pgUnavailable();
  if (unavailable) { t.skip(unavailable); return; }
  const root = await mkdtemp(join(tmpdir(), 'run05-resume-'));
  const storePath = join(root, 'control.sqlite');
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const sessionId = 'session-run05-resume';
  let workId = '';
  let projectId = '';
  let domainId = '';
  let title = '';

  const first = new PlatformControlService(storePath, null);
  deferDatabaseDrop(derivePgDatabaseName(storePath));
  try {
    first.registerApp(draft(), operator);
    first.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const project = first.createProject({ name: 'RUN-05 合成项目' }, operator);
    const work = first.createWork({ projectId: project.projectId, appId: 'listing', appVersion: '1.0.0', title: '续接工作' }, operator);
    const domain = first.registerDomain({ owner: `owner:${operator.actorId}`, kind: 'local', capabilities: [] }, operator);
    first.bindWorkSession({ workId: work.workId, domainId: domain.domainId, sessionId, releaseDigest: digest }, operator);
    // 绑定当刻即可续接：控制面 payload → 工作台解析 → open-session 指回同一会话。
    const opened = resolveOpenTarget(parseWorkContext(first.resolveWorkContext(work.workId, operator)));
    assert.deepEqual(opened, { kind: 'open-session', sessionId, domainId: domain.domainId });
    workId = work.workId;
    projectId = project.projectId;
    domainId = domain.domainId;
    title = work.title;
  } finally {
    first.close();
  }

  // 重启：新实例从 PG 读回绑定，工作台续接同一会话且上下文逐项一致。
  const reopened = new PlatformControlService(storePath, null);
  try {
    const context = parseWorkContext(reopened.resolveWorkContext(workId, operator));
    assert.equal(context.work.workId, workId);
    assert.equal(context.work.title, title);
    assert.equal(context.work.state, 'ACTIVE');
    assert.equal(context.project.projectId, projectId);
    assert.equal(context.app.appId, 'listing');
    assert.equal(context.app.appVersion, '1.0.0');
    assert.equal(context.sessionId, sessionId);
    assert.equal(context.binding?.sessionId, sessionId);
    assert.equal(context.binding?.domainId, domainId);
    assert.equal(context.binding?.relation, 'primary');
    assert.equal(context.binding?.releaseDigest, digest);
    assert.equal(context.domain?.domainId, domainId);
    assert.deepEqual(resolveOpenTarget(context), { kind: 'open-session', sessionId, domainId });
    // 深链只认本 Work 绑定的会话：绑定会话放行，外来会话在控制面与工作台两层都拒。
    assert.equal(isBoundDeepLink(context, { sessionId, domainId }), true);
    assert.equal(isBoundDeepLink(context, { sessionId: 'session-foreign' }), false);
    assert.throws(
      () => reopened.resolveWorkContext(workId, operator, { sessionId: 'session-foreign', domainId }),
      isPlatformError('WORK_CONTEXT_NOT_BOUND'),
    );
  } finally {
    reopened.close();
  }
});

test('会话续接：未绑定会话的 Work 如实 needs-binding，不静默新建会话', async (t) => {
  const unavailable = pgUnavailable();
  if (unavailable) { t.skip(unavailable); return; }
  const root = await mkdtemp(join(tmpdir(), 'run05-unbound-'));
  const storePath = join(root, 'control.sqlite');
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const service = new PlatformControlService(storePath, null);
  deferDatabaseDrop(derivePgDatabaseName(storePath));
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const project = service.createProject({ name: 'RUN-05 合成项目' }, operator);
    const work = service.createWork({ projectId: project.projectId, appId: 'listing', appVersion: '1.0.0', title: '未绑定工作' }, operator);
    const context = parseWorkContext(service.resolveWorkContext(work.workId, operator));
    assert.equal(context.binding, null);
    assert.equal(context.sessionId, null);
    const target = resolveOpenTarget(context);
    assert.equal(target.kind, 'needs-binding');
    assert.ok(target.kind === 'needs-binding' && target.workId === work.workId);
  } finally {
    service.close();
  }
});

test('失败重试：retryRun 对 FAILED Run 产生新执行且原记录保留', async (t) => {
  const unavailable = pgUnavailable();
  if (unavailable) { t.skip(unavailable); return; }
  const root = await mkdtemp(join(tmpdir(), 'run05-retry-'));
  const storePath = join(root, 'control.sqlite');
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const service = new PlatformControlService(storePath, null);
  deferDatabaseDrop(derivePgDatabaseName(storePath));
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '重试工作' }, operator);
    const original = service.createWorkRun(work.workId, { goal: 'attempt-1' }, operator);
    // 非终态不可重试（真实签名与拒绝码）。
    assert.throws(() => service.retryRun(original.runId, operator), isPlatformError('RUN_RETRY_NOT_TERMINAL_FAILURE'));
    const failed = service.fail(original.runId, original.snapshot.revision, 'synthetic failure', supervisor);
    assert.equal(failed.snapshot.state, 'FAILED');
    assert.equal(failed.snapshot.reason, 'synthetic failure');

    // 显式重试产生新执行：新 Run 同属本 Work，retryOf 指回原 Run。
    const retry = service.retryRun(original.runId, operator);
    assert.notEqual(retry.runId, original.runId);
    assert.equal(retry.workId, work.workId);
    assert.equal(retry.snapshot.state, 'QUEUED');
    assert.equal((retry.input as { retryOf?: string }).retryOf, original.runId);

    // 原记录保留：仍 FAILED、原因与修订不变，Work 下两次执行都在账。
    const originalBack = service.getRun(original.runId, operator);
    assert.equal(originalBack.snapshot.state, 'FAILED');
    assert.equal(originalBack.snapshot.reason, 'synthetic failure');
    assert.equal(originalBack.snapshot.revision, failed.snapshot.revision);
    const runs = service.runsForWork(work.workId, 0, 20, operator);
    assert.equal(runs.total, 2);
    assert.deepEqual([...runs.items.map((item) => item.runId)].sort(), [original.runId, retry.runId].sort());
    assert.equal(runs.items.every((item) => item.workId === work.workId), true);
  } finally {
    service.close();
  }
});
