/** PLT/STG/OPS/REL/PRJ/WB 核心簇验收：每条 ≥1 例。
 *  覆盖 PLT-01、PLT-02、PLT-10、PLT-12、PLT-13、STG-07、STG-10、STG-11、STG-12、
 *  OPS-01、REL-01、REL-05、PRJ-07、WB-08。PG/psql 不可用时相关用例明确 skip，不伪造成通过。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { PgConnection } from '../src/pg/pg-connection.js';
import { recordWorkBaseline, getWorkBaseline, listWorkBaselineBindings, verifyProjectionIntegrity } from '../src/pg/store/knowledge-work-baseline.js';
import { PlatformStore, type DeliveryPackageRecord, type RunRecord } from '../src/store.js';
import { DeliveryPackageRepository } from '../src/delivery.js';
import { pgWriterLeaseEnabled } from '../src/pg/pg-platform-store.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { runCommandEnqueueChecked, runCommandUnknowns } from '../src/command-outbox-store.js';
import { createSevenGateAdmissionPort, createUnconfiguredAdmissionPort } from '../src/enterprise/admission-port.js';
import { claimKnowledgeStoreOwnership, releaseKnowledgeStoreOwnership } from '../src/knowledge-ownership.js';
import { resumableRuns } from '../src/recovery/run-resume.js';
import { evaluateAlerts, alertThresholds } from '../src/ops/alerts.js';
import { EmergencyBanRegistry } from '../src/release/emergency-ban.js';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { requeueResumableRuns } from '../src/bootstrap.js';
import { RunRepository } from '../src/runs.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import { closeFixtureDb, createFixtureDatabase, openFixtureDb } from './pg-fixture.js';
import { requireIsolatedPg, type IsolatedPgConfig } from './isolated-pg-config.js';

const HEX = (char: string) => char.repeat(64);
const operator: Principal = { actorId: 'user:cluster', kind: 'operator' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const tempRoot = (prefix: string) => mkdtemp(join(tmpdir(), prefix));

test('PLT-02：PG 存储写者租约默认开启，显式 false 才关闭', (t) => {
  assert.equal(pgWriterLeaseEnabled({}), true);
  assert.equal(pgWriterLeaseEnabled({ writerLease: undefined }), true);
  assert.equal(pgWriterLeaseEnabled({ writerLease: true }), true);
  assert.equal(pgWriterLeaseEnabled({ writerLease: { ttlMs: 1000 } }), true);
  assert.equal(pgWriterLeaseEnabled({ writerLease: false }), false);
});

test('PLT-10：交付包撤回落库受影响 Run + 同 Run 交付包 + 接收者清单', async (t) => {
  const root = await tempRoot('plt10-');
  const store = new PlatformStore(join(root, 'control.sqlite'));
  try {
    const repository = new DeliveryPackageRepository(store);
    const record = (packageId: string, state: DeliveryPackageRecord['state'], recipients: string[]): DeliveryPackageRecord => ({
      packageId,
      workId: 'work-1',
      runId: 'run-1',
      appId: 'listing',
      state,
      manifest: { runId: 'run-1', appId: 'listing', appVersion: '1.0.0', artifacts: [], review: null },
      packageDigest: HEX('e'),
      recipients,
      sealedBy: 'user:cluster',
      revision: 1,
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
    });
    store.packageInsert(record('pkg-1', 'SEALED', ['site-a', 'site-b']));
    store.packageInsert(record('pkg-2', 'DELIVERED', ['site-b', 'site-c']));
    const withdrawn = repository.withdraw('pkg-1', '撤回原因', 1, 'user:cluster');
    assert.equal(withdrawn.state, 'WITHDRAWN');
    assert.equal(withdrawn.withdrawalImpact?.runId, 'run-1');
    assert.deepEqual(withdrawn.withdrawalImpact?.packageIds, ['pkg-1', 'pkg-2']);
    assert.deepEqual(withdrawn.withdrawalImpact?.recipients, ['site-a', 'site-b', 'site-c']);
    // 落库：重新读回仍带清单。
    assert.deepEqual(store.packageGet('pkg-1')?.withdrawalImpact, withdrawn.withdrawalImpact);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('PLT-10：决定包撤回返回并落库影响面（受影响 Run + 同 Run 存活交付包 + 接收者）', async (t) => {
  const root = await tempRoot('plt10-decision-');
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  try {
    service.setDecisionRouting(() => ({
      directory: [
        { postId: 'post-x', holders: [operator.actorId], transitional: false },
        { postId: 'post', holders: [operator.actorId], transitional: false },
        { postId: 'project-owner', holders: ['po-1'], transitional: false },
        { postId: 'platform-owner', holders: ['plat-1'], transitional: false },
      ],
      projectMembers: [operator.actorId],
      now: '2026-12-12T00:00:00.000Z',
    }));
    service.openDecisionPackage({
      packageId: 'pkg-dec-1',
      subject: '撤回影响面',
      scenarioId: 'triage',
      evidence: [{ ref: 'run:run-dec/evidence' }],
      options: [{ id: 'approve', summary: '批准' }, { id: 'reject', summary: '拒绝' }],
      recommendation: 'approve',
      counterEvidence: [{ ref: 'run:run-dec/counter' }],
      validUntil: '2099-01-01T00:00:00.000Z',
      waitPolicy: { levelTimeoutSeconds: [60], onExpiry: 'hold' },
      routing: { postId: 'post-x' },
      runId: 'run-dec',
      workId: 'work-dec',
    }, operator);
    const store = service.getStorePort();
    const delivery = (packageId: string, state: DeliveryPackageRecord['state'], recipients: string[]): DeliveryPackageRecord => ({
      packageId, workId: 'work-dec', runId: 'run-dec', appId: 'listing', state,
      manifest: { runId: 'run-dec', appId: 'listing', appVersion: '1.0.0', artifacts: [], review: null },
      packageDigest: HEX('f'), recipients, sealedBy: operator.actorId, revision: 1,
      createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z',
    });
    store.packageInsert(delivery('deliv-1', 'SEALED', ['site-a', 'site-b']));
    store.packageInsert(delivery('deliv-2', 'WITHDRAWN', ['site-z']));
    const withdrawn = service.withdrawDecisionPackage('pkg-dec-1', { reason: '口径撤回' }, operator);
    assert.equal(withdrawn.document.status, 'WITHDRAWN');
    // 影响面只算仍存活的交付包（WITHDRAWN 的 deliv-2 不算），接收者去重排序。
    assert.deepEqual(withdrawn.withdrawalImpact, {
      runId: 'run-dec', packageIds: ['deliv-1'], recipients: ['site-a', 'site-b'],
    });
    // 落库：影响面随操作审计持久化。
    const audit = store.auditRowsForTarget('pkg-dec-1')
      .find((row) => row.action === 'DECISION_PACKAGE_WITHDRAWN_IMPACT');
    assert.deepEqual(audit?.details, withdrawn.withdrawalImpact);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('PLT-12：未配置准入一律拒绝；七门端口按无许可给出 ADMISSION_NO_GRANT', (t) => {
  const unconfigured = createUnconfiguredAdmissionPort();
  const denied = unconfigured({});
  assert.equal(denied.admitted, false);
  assert.match(String(denied.refusal), /ADMISSION_NO_GRANT/);

  const sevenGate = createSevenGateAdmissionPort({
    grants: [],
    evidence: [],
    subject: { tenantId: 't1', projectId: 'p1', userId: 'u1' },
    now: () => Date.parse('2026-12-12T00:00:00.000Z'),
  });
  const verdict = sevenGate({});
  assert.equal(verdict.admitted, false);
  assert.match(String(verdict.refusal), /ADMISSION_DENIED:ADMISSION_NO_GRANT/);
});

test('PLT-13：幂等键缺失或摘要不符落 UNKNOWN 并审计，不重放', (t) => {
  const db = openFixtureDb(t);
  try {
    applyAutonomySchema(db);
    const record = (overrides: Partial<Parameters<typeof runCommandEnqueueChecked>[1]> = {}) => ({
      messageId: 'msg-1', kind: 'bind-knowledge', runId: 'run-1', idempotencyKey: 'ik-1',
      payloadVersion: 1, payloadDigest: HEX('a'), payload: '{}', expectedRevision: null,
      createdAt: '2026-12-12T00:00:00.000Z', ...overrides,
    });
    assert.deepEqual(runCommandEnqueueChecked(db, record()), { status: 'ENQUEUED' });
    assert.deepEqual(runCommandEnqueueChecked(db, record({ messageId: 'msg-2' })), { status: 'DUPLICATE' });
    assert.deepEqual(runCommandEnqueueChecked(db, record({ messageId: 'msg-3', idempotencyKey: '' })),
      { status: 'UNKNOWN', reason: 'IDEMPOTENCY_KEY_MISSING' });
    assert.deepEqual(runCommandEnqueueChecked(db, record({ messageId: 'msg-4', payloadDigest: HEX('f') })),
      { status: 'UNKNOWN', reason: 'IDEMPOTENCY_DIGEST_MISMATCH' });
    assert.equal(runCommandUnknowns(db, 'ik-1')[0]?.reason, 'IDEMPOTENCY_DIGEST_MISMATCH');
    assert.equal(runCommandUnknowns(db, '')[0]?.reason, 'IDEMPOTENCY_KEY_MISSING');
    // UNKNOWN 不进 PENDING：没有可重放的消息。
    const pending = Number((db.prepare("SELECT count(*) AS n FROM run_command_outbox WHERE state='PENDING'").get() as { n: number }).n);
    assert.equal(pending, 1);
  } finally {
    closeFixtureDb(db);
  }
});

test('STG-10：同一知识库被存活进程持有时拒绝接管，进程已死才允许', async (t) => {
  const root = await tempRoot('stg10-');
  try {
    const storePath = join(root, 'knowledge.sqlite');
    await writeFile(storePath, '');
    claimKnowledgeStoreOwnership({ storePath, owner: 'local|111|control', now: '2026-12-12T00:00:00.000Z' });
    assert.throws(
      () => claimKnowledgeStoreOwnership({
        storePath, owner: 'local|222|control', now: '2026-12-12T00:00:10.000Z', isOwnerAlive: () => true,
      }),
      /KNOWLEDGE_STORE_OWNERSHIP_CONFLICT/,
    );
    const taken = claimKnowledgeStoreOwnership({
      storePath, owner: 'local|222|control', now: '2026-12-12T00:00:20.000Z', isOwnerAlive: () => false,
    });
    assert.equal(taken.owner, 'local|222|control');
    releaseKnowledgeStoreOwnership(storePath, 'local|222|control');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('STG-11：重启后只续跑 RUNNING 且租约失效的 Run，位点取自 Run 正文', async (t) => {
  const root = await tempRoot('stg11-');
  const store = new PlatformStore(join(root, 'control.sqlite'));
  try {
    const run: RunRecord = {
      runId: 'run-resume', workId: null, appId: 'listing', appVersion: '1.0.0',
      releaseDigest: HEX('a'), planDigest: HEX('b'), inputDigest: HEX('c'), input: { goal: 'x' },
      model: null, dispatchedThrough: 3, result: null,
      snapshot: {
        runId: 'run-resume', state: 'RUNNING', revision: 4, cancelRequested: false, fencingToken: 1,
        barrier: { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false },
      },
      createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z',
    };
    store.runInsert(run);
    const positions = resumableRuns(store.db, '2026-12-12T00:10:00.000Z');
    assert.equal(positions.length, 1);
    assert.equal(positions[0].runId, 'run-resume');
    assert.equal(positions[0].dispatchedThrough, 3);
    // 有效租约存在时不续跑。
    store.db.prepare(
      `INSERT INTO launch_attempts(launch_id, run_id, fencing_token, state, started_at, lease_expires_at)
       VALUES('launch-1','run-resume',1,'RUNNING','2026-12-12T00:00:00.000Z','2026-12-12T00:30:00.000Z')`,
    ).run();
    assert.equal(resumableRuns(store.db, '2026-12-12T00:10:00.000Z').length, 0);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('STG-11：启动续跑幂等——复位后不再是候选，不重复复位也不重复写审计', async (t) => {
  const root = await tempRoot('stg11-requeue-');
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  try {
    const store = service.getStorePort();
    store.runInsert({
      runId: 'run-requeue', workId: null, appId: 'listing', appVersion: '1.0.0',
      releaseDigest: HEX('a'), planDigest: HEX('b'), inputDigest: HEX('c'), input: { goal: 'x' },
      model: null, dispatchedThrough: 2, result: null,
      snapshot: {
        runId: 'run-requeue', state: 'RUNNING', revision: 3, cancelRequested: false, fencingToken: 1,
        barrier: { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false },
      },
      createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z',
    });
    const first = requeueResumableRuns(service, '2026-12-12T00:10:00.000Z');
    assert.deepEqual(first, { requeued: ['run-requeue'], skipped: [], failed: [] });
    assert.equal(store.runGet('run-requeue')?.snapshot.state, 'QUEUED');
    assert.equal(store.outboxForRun('run-requeue')?.state, 'PENDING');
    // 第二次启动扫描：已复位为 QUEUED，不再是续跑候选，不重复复位也不重复写审计。
    const second = requeueResumableRuns(service, '2026-12-12T00:10:00.000Z');
    assert.deepEqual(second, { requeued: [], skipped: [], failed: [] });
    const audits = store.auditRowsForTarget('run-requeue').filter((row) => row.action === 'RUN_RESUMED_AS_NEW_ATTEMPT');
    assert.equal(audits.length, 1);
    assert.deepEqual(audits[0]?.details, { from: 'RUNNING', to: 'QUEUED', dispatchedThrough: 2, revision: 4 });
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('STG-11：RUNNING+租约失效复位为 QUEUED 新 attempt，dispatchRun 可接受', async (t) => {
  const root = await tempRoot('stg11-reset-');
  const executor: RunExecutor = {
    kind: 'synthetic',
    async dispatch(input) { return { launchId: input.launchId!, fencingToken: input.fencingToken! }; },
    async cancel() { return true; },
  };
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, { requireArtifacts: false });
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    const store = service.getStorePort();
    const runs = new RunRepository(store);
    // 崩溃现场：派发已落库、attempt 租约已过期、Run 仍 RUNNING（无进程在跑）。
    const launchId = `worker-${run.runId}-crashed`;
    store.transaction(() => {
      runs.apply(run.runId, { type: 'dispatch', launchId, fencingToken: 1 }, run.snapshot.revision, 'test:crash');
      store.attemptInsert({
        launchId, runId: run.runId, fencingToken: 1, state: 'STARTING',
        startedAt: '2026-12-12T00:00:00.000Z', leaseOwner: 'test:crash',
        leaseExpiresAt: '2026-12-12T00:05:00.000Z',
      });
      runs.apply(run.runId, { type: 'started' }, run.snapshot.revision + 1, 'test:crash');
    });
    const crashed = runs.get(run.runId);
    assert.equal(crashed.snapshot.state, 'RUNNING');
    const report = requeueResumableRuns(service, '2026-12-12T00:10:00.000Z');
    assert.deepEqual(report, { requeued: [run.runId], skipped: [], failed: [] });
    const reset = runs.get(run.runId);
    assert.equal(reset.snapshot.state, 'QUEUED');
    assert.equal(reset.snapshot.revision, crashed.snapshot.revision + 1);
    assert.equal(reset.snapshot.fencingToken, crashed.snapshot.fencingToken + 1);
    assert.equal(reset.snapshot.launchId, undefined);
    assert.equal(reset.dispatchedThrough, crashed.dispatchedThrough);
    const audits = store.auditRowsForTarget(run.runId).filter((row) => row.action === 'RUN_RESUMED_AS_NEW_ATTEMPT');
    assert.equal(audits.length, 1);
    // 旧实现只入队不复位，dispatchRun 会以 RUN_DISPATCH_STATE_INVALID 拒绝续跑。
    const dispatched = await service.dispatchRun(
      run.runId, reset.snapshot.revision, { actorId: 'service:stg11', kind: 'service' },
    );
    assert.equal(dispatched.snapshot.state, 'STARTING');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('STG-11：同一 Work 已有其他活动 Run 时跳过复位并审计（RUN-01）', async (t) => {
  const root = await tempRoot('stg11-active-');
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 'STG-11' }, operator,
    );
    const run = service.createWorkRun(work.workId, { goal: '续跑' }, operator);
    const store = service.getStorePort();
    const runs = new RunRepository(store);
    // 同 Work 的另一条活动 Run：绕过创建闸直接落库，模拟复位前已被占用。
    store.runInsert({
      runId: 'run-active-sibling', workId: work.workId, appId: 'listing', appVersion: '1.0.0',
      releaseDigest: HEX('a'), planDigest: HEX('b'), inputDigest: HEX('c'), input: { goal: 'sibling' },
      model: null, dispatchedThrough: null, result: null,
      snapshot: {
        runId: 'run-active-sibling', state: 'UNKNOWN', revision: 2, cancelRequested: false, fencingToken: 0,
        barrier: { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false },
        reason: 'RECOVERY_UNKNOWN',
      },
      createdAt: '2026-12-12T00:00:00.000Z', updatedAt: '2026-12-12T00:00:00.000Z',
    });
    const launchId = `worker-${run.runId}-crashed`;
    store.transaction(() => {
      runs.apply(run.runId, { type: 'dispatch', launchId, fencingToken: 1 }, run.snapshot.revision, 'test:crash');
      store.attemptInsert({
        launchId, runId: run.runId, fencingToken: 1, state: 'STARTING',
        startedAt: '2026-12-12T00:00:00.000Z', leaseOwner: 'test:crash',
        leaseExpiresAt: '2026-12-12T00:05:00.000Z',
      });
      runs.apply(run.runId, { type: 'started' }, run.snapshot.revision + 1, 'test:crash');
    });
    const report = requeueResumableRuns(service, '2026-12-12T00:10:00.000Z');
    assert.deepEqual(report, { requeued: [], skipped: [run.runId], failed: [] });
    assert.equal(runs.get(run.runId).snapshot.state, 'RUNNING');
    const audits = store.auditRowsForTarget(run.runId).filter((row) => row.action === 'RUN_RESUME_SKIPPED_ACTIVE_RUN');
    assert.equal(audits.length, 1);
    assert.equal((audits[0]?.details as { activeRunId?: string }).activeRunId, 'run-active-sibling');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('OPS-01：错误率/延迟/队列积压三类告警与阈值', (t) => {
  const thresholds = alertThresholds({ errorRate: 0.05, latencyP95Ms: 2000, queueBacklog: 100 });
  const metrics = {
    counters: { 'platform_http_requests{route=x}': 100, 'platform_http_failures{route=x}': 10 },
    histograms: { 'platform_http_duration_ms{route=x}': { count: 10, p95: 3000 } },
  };
  const alerts = evaluateAlerts({ metrics, queueBacklog: 150, thresholds });
  assert.deepEqual(alerts.map((item) => item.rule).sort(), ['error-rate', 'latency', 'queue-backlog']);
  assert.equal(alerts.find((item) => item.rule === 'error-rate')?.observed, 0.1);
  assert.deepEqual(evaluateAlerts({
    metrics: { counters: { 'platform_http_requests{route=x}': 100 }, histograms: {} },
    queueBacklog: 0,
    thresholds,
  }), []);
});

test('REL-01：注入岗位字典后应用登记缺 requiredRoles 即拒；有项时逐项校验', async (t) => {
  const root = await tempRoot('rel01-');
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    roleExists: () => true,
    requireAppRequiredRoles: true,
  });
  try {
    assert.throws(() => service.registerApp(draft('missing-roles'), operator), isPlatformError('APP_REQUIRED_ROLES_MISSING'));
    const declared = {
      ...draft('with-roles'),
      descriptor: { ...draft('with-roles').descriptor, requiredRoles: ['clinical.dm'] },
    };
    const registered = service.registerApp(declared, operator);
    assert.equal(registered.state, 'ACTIVE');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-05：紧急封禁立即阻断派发并写审计', async (t) => {
  const root = await tempRoot('rel05-');
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 'REL-05' }, operator,
    );
    const run = service.createWorkRun(work.workId, { goal: '等待派发' }, operator);
    const ban = await service.emergencyBanRelease('listing', '1.0.0', '安全事件', 'safety', operator);
    assert.equal(ban.safetyCancellation, true);
    assert.equal(service.emergencyBanList(operator).length, 1);
    const supervisor: Principal = { actorId: 'service:rel05', kind: 'service' };
    await assert.rejects(
      service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      isPlatformError('APP_RELEASE_BANNED'),
    );
    assert.equal(service.getStorePort().db
      .prepare("SELECT count(*) AS n FROM audit_events WHERE action='RELEASE_EMERGENCY_BANNED'")
      .get()?.n, 1);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('REL-05：封禁登记表按请求种类裁定（读取/派发阻断，未封禁放行）', (t) => {
  const registry = new EmergencyBanRegistry();
  registry.ban({ appId: 'listing', appVersion: '1.0.0', level: 'normal', reason: 'x', actor: 'a', at: '2026-12-12T00:00:00.000Z' });
  assert.equal(registry.verdict('listing', '1.0.0', 'read'), 'BLOCKED_FROZEN_FOR_AUDIT');
  assert.equal(registry.verdict('listing', '1.0.0', 'dispatch'), 'BLOCKED_FROZEN_FOR_AUDIT');
  assert.equal(registry.verdict('listing', '2.0.0', 'read'), 'ALLOWED');
});

test('PRJ-07：切换当前项目只写用户偏好', async (t) => {
  const root = await tempRoot('prj07-');
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  try {
    const project = service.createProject({ name: '当前项目' }, operator);
    assert.equal(service.currentProject(operator), undefined);
    const preference = service.activateProject(project.projectId, operator);
    assert.equal(preference.projectId, project.projectId);
    assert.equal(service.currentProject(operator)?.projectId, project.projectId);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('WB-08：执行环境返回执行目录/节点/隔离方式，未取证如实标 UNVERIFIED', async (t) => {
  const root = await tempRoot('wb08-');
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  try {
    const project = service.createProject({ name: '执行环境' }, operator);
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir, { recursive: true });
    await service.createWorkspace({ projectId: project.projectId, name: 'ws', directory: workspaceDir }, operator);
    const facts = service.executionEnvironment(project.projectId, operator);
    assert.equal(facts.projectId, project.projectId);
    assert.equal(facts.executionDirectory, await realpath(workspaceDir));
    assert.ok(typeof facts.node === 'string' && facts.node.length > 0);
    assert.match(String(facts.isolation), /^UNVERIFIED:/);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

// ── 依赖真实 PostgreSQL 的用例：隔离守卫先硬校验（任何探测/连接前取值，缺失/不一致直接
// 抛错，不被 skip 吞掉、绝不回落连共享/普通 PG），实例不可用才 skip，不伪造通过 ──────────
let pgConfig: IsolatedPgConfig | undefined;
const isolatedPg = (): IsolatedPgConfig => {
  if (pgConfig === undefined) pgConfig = requireIsolatedPg();
  return pgConfig;
};
const pgUrl = (database: string): string => {
  const url = new URL(isolatedPg().url);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
};

/** psql 二进制只认隔离运行器注入的 PG_PSQL_BIN，无共享安装目录回退；缺失即探测失败 → skip。 */
const psqlPath = process.env.PG_PSQL_BIN ?? '';

let pgUnavailableResult: string | null | undefined;
const pgGuardProbe = (): string | null => {
  if (pgUnavailableResult !== undefined) return pgUnavailableResult;
  const pg = isolatedPg();
  const env = { ...process.env, PGPASSWORD: pg.password };
  const psqlProbe = spawnSync(psqlPath, ['-h', pg.host, '-U', pg.user, '-d', pg.adminDatabase, '-tAc', 'select 1'], {
    env, encoding: 'utf8',
  });
  pgUnavailableResult = psqlProbe.error
    ? `psql 不可用：${psqlProbe.error.message}`
    : psqlProbe.status !== 0
      ? `隔离实例连接失败：${(psqlProbe.stderr ?? '').trim()}`
      : null;
  return pgUnavailableResult;
};

const psql = (database: string, sql: string, file?: string): string => {
  const pg = isolatedPg();
  const args = ['-h', pg.host, '-U', pg.user, '-d', database, '-v', 'ON_ERROR_STOP=1'];
  if (file !== undefined) args.push('-f', file);
  else args.push('-tAc', sql);
  const result = spawnSync(psqlPath, args, { env: { ...process.env, PGPASSWORD: pg.password }, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql failed: ${(result.stderr ?? '').trim()}`);
  return result.stdout;
};

test('PLT-01：基线登记/读回五段（release、运行包、知识快照、档案修订、路由）并参与投影校验', (t) => {
  const unavailable = pgGuardProbe();
  if (unavailable) {
    t.skip(unavailable);
    return;
  }
  const database = `ecctlx_plt01_${randomBytes(4).toString('hex')}`;
  // PgConnection 构造即急切连库：必须先建库再构造连接，否则构造直接抛 3D000（库不存在）。
  // 运行期零 DROP：统一建库入口建库（随机唯一库名无预删除），延迟删库记账随入口完成。
  createFixtureDatabase({ prefix: 'plt01', name: database });
  const conn = new PgConnection(pgUrl(database));
  try {
    const recorded = recordWorkBaseline(conn, {
      workId: 'work-1',
      sourceRunId: 'run-1',
      edcDeclaration: 'EDC-A',
      bindings: [{ roleId: 'clinical.dm', bindingRef: 'bind:1', context: { role: 'clinical.dm' } }],
      createdAt: '2026-12-12T00:00:00.000Z',
      release: { releaseId: 'rel-1', version: 2, manifestDigest: HEX('b') },
      runPackageDigest: HEX('c'),
      knowledgeSnapshotDigest: HEX('d'),
      profileRevision: 3,
      routing: { domain: 'clinical', node: 'edge-1' },
    });
    const read = getWorkBaseline(conn, 'work-1');
    assert.ok(read);
    assert.deepEqual(read.release, { releaseId: 'rel-1', version: 2, manifestDigest: HEX('b') });
    assert.equal(read.runPackageDigest, HEX('c'));
    assert.equal(read.knowledgeSnapshotDigest, HEX('d'));
    assert.equal(read.profileRevision, 3);
    assert.deepEqual(read.routing, { domain: 'clinical', node: 'edge-1' });

    const bindings = listWorkBaselineBindings(conn, 'work-1').map((row) => ({
      roleId: row.roleId, bindingRef: row.bindingRef, contextDigest: row.contextDigest,
    }));
    const projection = {
      workId: recorded.workId,
      baselineVersion: recorded.baselineVersion,
      sourceRunId: recorded.sourceRunId,
      edcDeclaration: recorded.edcDeclaration,
      bindings,
      release: recorded.release,
      runPackageDigest: recorded.runPackageDigest,
      knowledgeSnapshotDigest: recorded.knowledgeSnapshotDigest,
      profileRevision: recorded.profileRevision,
      routing: recorded.routing,
    };
    assert.deepEqual(verifyProjectionIntegrity(conn, projection), { ok: true });
    const mismatch = verifyProjectionIntegrity(conn, { ...projection, profileRevision: 4 });
    assert.equal(mismatch.ok ? '' : mismatch.code, 'PROJECTION_MISMATCH');
  } finally {
    conn.close();
  }
});

test('STG-07：PG 备份清单纳入角色/RLS 清单与库外审计锚点摘要', async (t) => {
  const unavailable = pgGuardProbe();
  if (unavailable) {
    t.skip(unavailable);
    return;
  }
  const { pgBackupControlStore } = await import('../src/backup-pg.js');
  const database = `ecctlx_plt07_${randomBytes(4).toString('hex')}`;
  const root = await tempRoot('stg07-');
  const outDir = join(root, 'backup');
  try {
    // 运行期零 DROP：统一建库入口建库（随机唯一库名无预删除），延迟删库记账随入口完成。
    createFixtureDatabase({ prefix: 'plt07', name: database });
    psql(database, 'create table items (id integer primary key, name text not null)');
    psql(database, "insert into items values (1,'alpha')");
    const auditAnchorPath = join(root, 'audit-anchor.jsonl');
    const anchorBytes = '{"hash":"a"}\n';
    await writeFile(auditAnchorPath, anchorBytes);
    let manifest;
    try {
      const backup = await pgBackupControlStore({ storePath: pgUrl(database), outDir, auditAnchorPath });
      manifest = backup.manifest;
    } catch (error) {
      if (error instanceof PlatformError && error.code === 'PG_TOOL_NOT_FOUND') {
        t.skip('pg_dump 不可用');
        return;
      }
      throw error;
    }
    assert.match(String(manifest.pg?.securityDigest), /^[a-f0-9]{64}$/);
    assert.match(String(manifest.pg?.rlsDigest), /^[a-f0-9]{64}$/);
    assert.equal(
      manifest.pg?.auditAnchorDigest,
      createHash('sha256').update(anchorBytes).digest('hex'),
    );
    const { verifyBackup } = await import('../src/backup.js');
    const verified = await verifyBackup(outDir);
    assert.deepEqual(verified.problems, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('STG-12：PG RLS 跨租户读写被拒（临时库，记账延迟删库）', async (t) => {
  const unavailable = pgGuardProbe();
  if (unavailable) {
    t.skip(unavailable);
    return;
  }
  const packageRoot = resolve(import.meta.dirname, '..', '..', 'platform-knowledge');
  const schemaFiles = [
    join(packageRoot, 'pg', 'knowledge-schema.sql'),
    join(packageRoot, 'pg', 'identity.sql'),
    join(packageRoot, 'pg', 'schema-ladder.sql'),
    join(packageRoot, 'pg', 'rls-policies.sql'),
  ];
  const database = `ecctlx_plt12rls_${randomBytes(4).toString('hex')}`;
  const TS = "'2026-01-01T00:00:00Z'";
  const asTenant = (tenant: 'A' | 'B', sql: string): string => psql(database,
    `begin; select app.set_tenant('${tenant}'); set local role ec_knowledge_writer; ${sql}; commit;`);
  try {
    // 运行期零 DROP：统一建库入口建库（随机唯一库名无预删除），延迟删库记账随入口完成。
    createFixtureDatabase({ prefix: 'plt12rls', name: database });
    for (const file of schemaFiles) psql(database, '', file);
    const insert = `insert into public.knowledge_revisions (id, revision, digest, state, scope, plugin_id, body, created_at, org_id) values ('r1', 1, 'd1', 'CANDIDATE', 'project', 'p1', '{}', ${TS}, 'A')`;
    asTenant('A', insert);
    const visibleA = psql(database, `begin; select app.set_tenant('A'); set local role ec_knowledge_writer; select count(*) from public.knowledge_revisions where org_id='A'; commit;`);
    const visibleB = psql(database, `begin; select app.set_tenant('B'); set local role ec_knowledge_writer; select count(*) from public.knowledge_revisions where org_id='A'; commit;`);
    const affectedB = psql(database, `begin; select app.set_tenant('B'); set local role ec_knowledge_writer; with changed as (delete from public.knowledge_revisions where org_id='A' returning 1) select count(*) from changed; commit;`);
    const numbers = (text: string) => text.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => /^\d+$/.test(line));
    assert.deepEqual(numbers(visibleA), ['1']);
    assert.deepEqual(numbers(visibleB), ['0']);
    assert.deepEqual(numbers(affectedB), ['0']);
  } finally {
    // 运行期零 DROP：延迟删库已由统一建库入口记账。
  }
});
