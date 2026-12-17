// 自治档位决策门：纯函数层（内存假端口）逐条覆盖判定矩阵；服务层验证四个入口
// （创建 Run、派发 Run、批准发布、设默认发布）在事务内写决策审计、被拒时整体回滚，
// 以及策略写入的版本回退拒绝。既有夹具照 tests/helpers.ts。
import test from 'node:test';
import { PgConnection } from '../src/pg/pg-connection.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_AUTONOMY_CATALOG,
  auditBasisCodes,
  runDecisionGate,
  type DecisionGatePorts,
  type DecisionGateRequest,
} from '../src/decision-gate.js';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { facadePgUrlForStore } from '../src/store.js';
import type { PlatformStore } from '../src/store.js';
import type { DecisionAuditRecord } from '../src/decision-store.js';
import type { DecisionPolicy } from '@ec-clinical/platform-runtime';
import { AuthorizationError, type PlatformPolicy, type Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'user:gate-op', kind: 'operator' };
const approver: Principal = { actorId: 'user:gate-approver', kind: 'operator' };
const servicePrincipal: Principal = { actorId: 'service:gate-svc', kind: 'service' };

/** 测试夹具策略：本文件只关注决策门，不测授权矩阵——服务主体放行 run.create 与 run.dispatch
 *  （真实部署可注入含 run.create 的等价策略），操作者全量放行，其余拒绝。 */
const gatePolicy: PlatformPolicy = {
  authorize(principal, action) {
    if (principal.kind === 'operator') return;
    if (principal.kind === 'service' && (action === 'run.create' || action === 'run.dispatch')) return;
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', action);
  },
};

/** 内存假执行器：派发即回绑定，让 dispatchRun 能走完派发门到 STARTING。 */
const gateExecutor = (): RunExecutor => ({
  kind: 'gate-create-test',
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    return { launchId: input.launchId ?? 'launch-gate-create', fencingToken: input.fencingToken ?? 1 };
  },
  async cancel(): Promise<boolean> {
    return true;
  },
});

const codeOf = (error: unknown): string | undefined =>
  error instanceof PlatformError ? error.code : undefined;
const rejection = (expected: string) => (error: unknown) => codeOf(error) === expected;

/** 内存假端口：审计行收进数组，策略可选，可让 policyFor 抛解析错误。 */
const memoryPorts = (options: { policy?: DecisionPolicy; failParse?: boolean } = {}) => {
  const audits: DecisionAuditRecord[] = [];
  const ports: DecisionGatePorts = {
    policyFor: () => {
      if (options.failParse) throw new PlatformError('DECISION_POLICY_INVALID', '坏的策略正文');
      return options.policy;
    },
    appendAudit: (record: DecisionAuditRecord) => {
      audits.push(record);
      return audits.length;
    },
  };
  return { audits, ports };
};

const baseRequest = (overrides: Partial<DecisionGateRequest> = {}): DecisionGateRequest => ({
  action: 'run.create',
  appId: 'listing',
  scenarioId: 'default',
  principal: operator,
  humanApproved: true,
  independentEvidence: true,
  now: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const policyOf = (entries: DecisionPolicy['entries']): DecisionPolicy =>
  ({ schema: 'dsh.decision-policy/1', version: 1, entries });

const rule = (action: string, level: DecisionPolicy['entries'][number]['level']) =>
  ({ scenarioId: '*', roleId: '*', action, level, rationale: '测试规则' });

test('gate passes an operator run.create on the conservative default and audits the approval fact', () => {
  const { audits, ports } = memoryPorts();
  const outcome = runDecisionGate(baseRequest(), ports);
  assert.equal(outcome.level, 'A1', '无策略时保守默认 A1');
  assert.equal(outcome.conservativeDefault, true);
  assert.equal(outcome.auditSequence, 1);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].rejected, false);
  const codes = auditBasisCodes(audits[0].basis);
  assert.ok(codes.includes('HUMAN_APPROVED'), 'basis 含 HUMAN_APPROVED');
  assert.ok(codes.includes('INDEPENDENT_EVIDENCE_PRESENT'));
});

test('gate refuses a service run.create without human approval and audits the rejection', () => {
  const { audits, ports } = memoryPorts();
  assert.throws(
    () => runDecisionGate(baseRequest({
      principal: servicePrincipal, humanApproved: false, independentEvidence: false,
    }), ports),
    rejection('AUTONOMY_HUMAN_APPROVAL_REQUIRED'),
  );
  assert.equal(audits.length, 1);
  assert.equal(audits[0].rejected, true);
  assert.equal(audits[0].reason, 'HUMAN_APPROVAL_REQUIRED');
  assert.ok(auditBasisCodes(audits[0].basis).includes('HUMAN_APPROVAL_ABSENT'));
});

test('gate refuses an action on the forbidden list even with human approval', () => {
  const { audits, ports } = memoryPorts();
  assert.throws(
    () => runDecisionGate(baseRequest({
      catalog: { ...DEFAULT_AUTONOMY_CATALOG, forbidden: ['run.create'] },
    }), ports),
    rejection('AUTONOMY_DECISION_REJECTED'),
  );
  assert.equal(audits[0].reason, 'ACTION_FORBIDDEN');
});

test('gate refuses an action outside the approved list', () => {
  const { audits, ports } = memoryPorts();
  assert.throws(
    () => runDecisionGate(baseRequest({
      catalog: { ...DEFAULT_AUTONOMY_CATALOG, approved: ['run.dispatch'] },
    }), ports),
    rejection('AUTONOMY_DECISION_REJECTED'),
  );
  assert.equal(audits[0].reason, 'ACTION_NOT_APPROVED');
});

test('gate refuses when a policy rule switches the action off (A0) and records LEVEL_A0', () => {
  const { audits, ports } = memoryPorts({ policy: policyOf([rule('run.create', 'A0')]) });
  assert.throws(() => runDecisionGate(baseRequest(), ports), rejection('AUTONOMY_DECISION_REJECTED'));
  assert.equal(audits[0].reason, 'LEVEL_A0');
  assert.equal(audits[0].autonomyLevel, 'A0');
});

test('gate releases an A2 policy rule with independent evidence even without human approval', () => {
  const { audits, ports } = memoryPorts({ policy: policyOf([rule('run.create', 'A2')]) });
  const outcome = runDecisionGate(baseRequest({ humanApproved: false }), ports);
  assert.equal(outcome.level, 'A2');
  assert.equal(outcome.conservativeDefault, false);
  assert.equal(outcome.policyVersion, 1);
  assert.equal(audits[0].rejected, false);
});

test('gate caps an A2 policy rule to A1 without independent evidence and refuses unattended A1', () => {
  const { audits, ports } = memoryPorts({ policy: policyOf([rule('run.create', 'A2')]) });
  assert.throws(
    () => runDecisionGate(baseRequest({ humanApproved: false, independentEvidence: false }), ports),
    rejection('AUTONOMY_HUMAN_APPROVAL_REQUIRED'),
  );
  assert.equal(audits[0].autonomyLevel, 'A1');
});

test('gate audits a rejected decision before rethrowing an unparsable policy document', () => {
  const { audits, ports } = memoryPorts({ failParse: true });
  assert.throws(() => runDecisionGate(baseRequest(), ports), rejection('DECISION_POLICY_INVALID'));
  assert.equal(audits.length, 1);
  assert.equal(audits[0].rejected, true);
  assert.equal(audits[0].reason, 'DECISION_POLICY_INVALID');
});

test('auditBasisCodes returns an empty array for non-JSON or non-string-array text', () => {
  assert.deepEqual(auditBasisCodes('not json'), []);
  assert.deepEqual(auditBasisCodes('["A","B"]'), ['A', 'B']);
  assert.deepEqual(auditBasisCodes('"just a string"'), []);
  assert.deepEqual(auditBasisCodes('["A",3]'), []);
});

test('service: an operator-created run writes an accepted run.create decision audit row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-gate-'));
  const path = join(dir, 'control.sqlite');
  const service = new PlatformControlService(path, null, undefined, { requireArtifacts: false });
  const ro = new PgConnection(facadePgUrlForStore(path));
  try {
    const project = service.createProject({ name: '决策门项目' }, operator);
    service.registerApp(draft('gate-app'), operator);
    service.setDefaultRelease('gate-app', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork({
      projectId: project.projectId, appId: 'gate-app', appVersion: '1.0.0', title: '决策门工作',
    }, operator);
    const run = service.createWorkRun(work.workId, { goal: '决策门运行' }, operator);
    const row = ro.prepare('SELECT * FROM decision_audit WHERE run_id=? AND action=?').get(run.runId, 'run.create');
    assert.ok(row, 'run.create 决策审计行存在');
    assert.equal(Number(row.rejected), 0);
  } finally {
    ro.close();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service: a service principal may dispatch an operator-created run and writes the dispatch audit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-decision-gate-dispatch-'));
  const executor: RunExecutor = {
    kind: 'gate-test',
    async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
      return { launchId: input.launchId ?? 'launch-gate', fencingToken: input.fencingToken ?? 1 };
    },
    async cancel(): Promise<boolean> {
      return true;
    },
  };
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, { requireArtifacts: false });
  try {
    const project = service.createProject({ name: '派发项目' }, operator);
    service.registerApp(draft('gate-dispatch'), operator);
    service.setDefaultRelease('gate-dispatch', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork({
      projectId: project.projectId, appId: 'gate-dispatch', appVersion: '1.0.0', title: '派发工作',
    }, operator);
    const run = service.createWorkRun(work.workId, { goal: '派发运行' }, operator);
    const store = (service as unknown as { store: PlatformStore }).store;
    const dispatched = await service.dispatchRun(run.runId, run.snapshot.revision, servicePrincipal);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    const audit = store.decisionAuditLatestForRun(run.runId, 'run.dispatch');
    assert.ok(audit, 'run.dispatch 决策审计行存在');
    assert.equal(audit.rejected, false);
    assert.ok(auditBasisCodes(audit.basis).includes('HUMAN_APPROVED'), '创建时的人工批准在派发门被采信');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('service: an operator release approval writes an accepted release.approve decision audit row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-gate-approve-'));
  const path = join(dir, 'control.sqlite');
  const service = new PlatformControlService(path, null, undefined, { requireArtifacts: false });
  const ro = new PgConnection(facadePgUrlForStore(path));
  try {
    service.registerApp(draft('gate-release'), operator);
    const app = service.getApp('gate-release', '1.0.0', operator);
    service.approveRelease({
      appId: app.appId, appVersion: app.appVersion, releaseDigest: app.releaseDigest,
    }, approver);
    const row = ro.prepare("SELECT * FROM decision_audit WHERE action='release.approve'").get();
    assert.ok(row, 'release.approve 决策审计行存在');
    assert.equal(Number(row.rejected), 0);
    assert.equal(row.autonomy_level, 'A1');
  } finally {
    ro.close();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service: a scenario policy that switches run.create off refuses run creation in that scenario', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-gate-policy-'));
  const path = join(dir, 'control.sqlite');
  const service = new PlatformControlService(path, null, undefined, { requireArtifacts: false });
  try {
    service.putDecisionPolicy({
      scope: 'scenario',
      scenarioId: 'default',
      version: 1,
      document: JSON.stringify({
        schema: 'dsh.decision-policy/1',
        version: 1,
        entries: [{ scenarioId: 'default', roleId: '*', action: 'run.create', level: 'A0', rationale: '场景关闭自动创建' }],
      }),
    }, operator);
    const project = service.createProject({ name: '策略项目' }, operator);
    service.registerApp(draft('gate-policy'), operator);
    service.setDefaultRelease('gate-policy', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork({
      projectId: project.projectId, appId: 'gate-policy', appVersion: '1.0.0', title: '策略工作',
    }, operator);
    assert.throws(
      () => service.createWorkRun(work.workId, { goal: '被策略拒绝' }, operator),
      rejection('AUTONOMY_DECISION_REJECTED'),
    );
    assert.equal(service.listRuns(undefined, 0, 50, operator).items.length, 0, '拒绝的创建不留下 Run 行');
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service: writing a policy with a stale version is refused with DECISION_POLICY_VERSION_STALE', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-gate-version-'));
  const service = new PlatformControlService(join(dir, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  try {
    const document = JSON.stringify({ schema: 'dsh.decision-policy/1', version: 3, entries: [] });
    service.putDecisionPolicy({ scope: 'global', version: 3, document }, operator);
    assert.throws(
      () => service.putDecisionPolicy({ scope: 'global', version: 2, document }, operator),
      rejection('DECISION_POLICY_VERSION_STALE'),
    );
    assert.throws(
      () => service.putDecisionPolicy({ scope: 'global', version: 3, document }, operator),
      rejection('DECISION_POLICY_VERSION_STALE'),
    );
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service: an app-level operator createRun audits run.create and a service principal can dispatch it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-decision-gate-create-'));
  const path = join(root, 'control.sqlite');
  const service = new PlatformControlService(path, gateExecutor(), gatePolicy, { requireArtifacts: false });
  const ro = new PgConnection(facadePgUrlForStore(path));
  try {
    service.registerApp(draft('gate-create'), operator);
    service.setDefaultRelease('gate-create', '1.0.0', { expectedRevision: null }, operator);
    const run = service.createRun('gate-create', '1.0.0', { goal: '直接创建' }, operator);
    const created = ro.prepare('SELECT * FROM decision_audit WHERE run_id=? AND action=?').get(run.runId, 'run.create');
    assert.ok(created, '应用级创建也有 run.create 决策审计行');
    assert.equal(Number(created.rejected), 0);
    assert.ok(auditBasisCodes(String(created.basis)).includes('HUMAN_APPROVED'), 'basis 含 HUMAN_APPROVED');
    const dispatched = await service.dispatchRun(run.runId, run.snapshot.revision, servicePrincipal);
    assert.equal(dispatched.snapshot.state, 'STARTING', '服务主体派发不被人工批准门拒绝');
  } finally {
    ro.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('service: a service-principal app-level createRun is refused with a persisted rejected audit and no run row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-gate-svc-'));
  const path = join(dir, 'control.sqlite');
  const service = new PlatformControlService(path, null, gatePolicy, { requireArtifacts: false });
  const ro = new PgConnection(facadePgUrlForStore(path));
  try {
    service.registerApp(draft('gate-svc'), operator);
    service.setDefaultRelease('gate-svc', '1.0.0', { expectedRevision: null }, operator);
    assert.throws(
      () => service.createRun('gate-svc', '1.0.0', { goal: '服务直建' }, servicePrincipal),
      rejection('AUTONOMY_HUMAN_APPROVAL_REQUIRED'),
    );
    const row = ro.prepare("SELECT * FROM decision_audit WHERE action='run.create'").get();
    assert.ok(row, 'run.create 被拒审计在事务回滚后仍落库');
    assert.equal(Number(row.rejected), 1);
    assert.equal(row.reason, 'HUMAN_APPROVAL_REQUIRED');
    const runs = ro.prepare('SELECT COUNT(*) AS n FROM runs').get();
    assert.ok(runs, 'runs 表可读');
    assert.equal(Number(runs.n), 0, '被拒创建不留下 Run 行');
  } finally {
    ro.close();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service: an operator retry of a terminal run writes its own accepted run.create decision audit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-gate-retry-'));
  const path = join(dir, 'control.sqlite');
  const service = new PlatformControlService(path, null, gatePolicy, { requireArtifacts: false });
  const ro = new PgConnection(facadePgUrlForStore(path));
  try {
    service.registerApp(draft('gate-retry'), operator);
    service.setDefaultRelease('gate-retry', '1.0.0', { expectedRevision: null }, operator);
    const first = service.createRun('gate-retry', '1.0.0', { goal: '首次运行' }, operator);
    await service.cancelRun(first.runId, first.snapshot.revision, operator);
    const retried = service.retryRun(first.runId, operator);
    assert.notEqual(retried.runId, first.runId);
    const row = ro.prepare('SELECT * FROM decision_audit WHERE run_id=? AND action=?').get(retried.runId, 'run.create');
    assert.ok(row, '重试的新 Run 有自己的 run.create 决策审计');
    assert.equal(Number(row.rejected), 0);
    assert.ok(auditBasisCodes(String(row.basis)).includes('HUMAN_APPROVED'), 'basis 含 HUMAN_APPROVED');
  } finally {
    ro.close();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service: a service-principal retry is refused with a persisted rejected audit and no new run row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-gate-retry-svc-'));
  const path = join(dir, 'control.sqlite');
  const service = new PlatformControlService(path, null, gatePolicy, { requireArtifacts: false });
  const ro = new PgConnection(facadePgUrlForStore(path));
  try {
    service.registerApp(draft('gate-retry-svc'), operator);
    service.setDefaultRelease('gate-retry-svc', '1.0.0', { expectedRevision: null }, operator);
    const first = service.createRun('gate-retry-svc', '1.0.0', { goal: '首次运行' }, operator);
    await service.cancelRun(first.runId, first.snapshot.revision, operator);
    const before = ro.prepare('SELECT COUNT(*) AS n FROM runs').get();
    assert.ok(before, 'runs 表可读');
    assert.throws(
      () => service.retryRun(first.runId, servicePrincipal),
      rejection('AUTONOMY_HUMAN_APPROVAL_REQUIRED'),
    );
    const row = ro.prepare("SELECT * FROM decision_audit WHERE action='run.create' AND rejected=1").get();
    assert.ok(row, '被拒的重试审计在事务回滚后仍落库');
    assert.equal(row.reason, 'HUMAN_APPROVAL_REQUIRED');
    const after = ro.prepare('SELECT COUNT(*) AS n FROM runs').get();
    assert.ok(after, 'runs 表可读');
    assert.equal(Number(after.n), Number(before.n), '被拒重试不留下新 Run 行');
  } finally {
    ro.close();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
