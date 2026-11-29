// D20 验收（泳道 P）：可审计场景准入 + 同幂等键不重复执行。
// 准入 —— 控制面按「插件版本×场景×项目×角色×风险等级」判定；合成策略表作为替身注入。
//        未命中/不匹配/策略抛错一律拒绝，且拒绝不产生 Run、baseline 或派发；准入与拒绝均写审计。
// 幂等 —— 同一 app 内同幂等键的第二次创建按既有 Run 拒绝（唯一索引为并发兜底），
//        不产生第二次执行；拒绝写审计。键按 app 隔离，跨 app 不复用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type RunLaunch,
  type ScenarioAdmissionPolicy,
  type ScenarioAdmissionRequest,
} from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { AuditEntry } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { draft, dvpDraft } from './helpers.js';

const operator: Principal = { actorId: 'session:d20-policy', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:d20-policy', kind: 'service' };

class RecordingExecutor implements RunExecutor {
  readonly kind = 'recording';
  readonly launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-${this.launches.length + 1}`;
    this.launches.push(launchId);
    return { launchId, fencingToken: input.fencingToken ?? this.launches.length };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const code = (expected: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === expected;

const setup = async (policy?: ScenarioAdmissionPolicy) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d20-policy-'));
  const executor = new RecordingExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, {
    requireArtifacts: false,
  });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  if (policy) service.setScenarioAdmissionPolicy(policy);
  return { root, executor, service };
};

/** 合成策略表：五维全等的行=准入；没有行=策略缺失（拒绝）。 */
interface AdmissionRow {
  appVersion: string;
  scenario: string;
  projectId?: string;
  role: string;
  riskLevel: string;
}
const tablePolicy = (rows: AdmissionRow[]): ScenarioAdmissionPolicy => (request) =>
  rows.some(
    (row) =>
      row.appVersion === request.appVersion &&
      row.scenario === request.scenario &&
      row.projectId === request.projectId &&
      row.role === request.role &&
      row.riskLevel === request.riskLevel,
  )
    ? { allowed: true }
    : { allowed: false, reason: 'SCENARIO_POLICY_MISSING' };

const audits = (service: PlatformControlService): AuditEntry[] => service.audit(0, 100, operator).items;
const findAudit = (items: AuditEntry[], action: string): AuditEntry | undefined =>
  items.find((entry) => entry.action === action);

const newWork = (service: PlatformControlService, title: string, projectId = 'SYN-001', appId = 'listing') =>
  service.createWork({ projectId, appId, appVersion: '1.0.0', title }, operator);

test('D20: a matching policy row admits the run and audits the judgment against the new Run', async () => {
  const policy = tablePolicy([
    { appVersion: '1.0.0', scenario: 'listing.manual', projectId: 'SYN-001', role: 'operator', riskLevel: 'R2' },
  ]);
  const { root, service } = await setup(policy);
  try {
    const work = newWork(service, '准入工作');
    const run = service.createWorkRun(work.workId, { goal: '准入运行' }, operator, {
      scenario: 'listing.manual',
      riskLevel: 'R2',
    });
    assert.equal(run.snapshot.state, 'QUEUED');
    const granted = findAudit(audits(service), 'RUN_SCENARIO_ADMISSION_GRANTED');
    assert.ok(granted, '准入判定必须写入审计');
    assert.equal(granted.actor, operator.actorId, '主体=创建者');
    assert.equal(granted.target, run.runId, '对象=新建 Run');
    const details = granted.details as ScenarioAdmissionRequest;
    assert.equal(details.scenario, 'listing.manual');
    assert.equal(details.riskLevel, 'R2');
    assert.equal(details.projectId, 'SYN-001', '项目取自 Work 的服务端归属');
    assert.equal(details.role, 'operator');
    assert.equal(details.appId, 'listing');
    assert.equal(details.appVersion, '1.0.0');
    assert.deepEqual(details.plugins, [{ pluginId: 'plugin-listing', pluginVersion: '1.0.0' }]);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: a project mismatch is refused with no Run, no baseline and no dispatch, and audited', async () => {
  const policy = tablePolicy([
    { appVersion: '1.0.0', scenario: 'listing.manual', projectId: 'SYN-001', role: 'operator', riskLevel: 'R2' },
  ]);
  const { root, executor, service } = await setup(policy);
  try {
    const work = newWork(service, '跨项目准入工作', 'SYN-002');
    const before = service.listRuns(undefined, 0, 100, operator).total;
    assert.throws(
      () =>
        service.createWorkRun(work.workId, { goal: '跨项目运行' }, operator, {
          scenario: 'listing.manual',
          riskLevel: 'R2',
        }),
      code('RUN_SCENARIO_ADMISSION_DENIED'),
    );
    assert.equal(service.listRuns(undefined, 0, 100, operator).total, before, '拒绝不产生 Run');
    assert.equal(service.inputBaselinesForWork(work.workId, 0, 10, operator).total, 0, '拒绝不产生 baseline');
    const tick = await service.dispatchOutbox(supervisor, { limit: 5 });
    assert.equal(tick.claimed, 0, '拒绝不产生派发消息');
    assert.equal(executor.launches.length, 0);

    const denied = findAudit(audits(service), 'RUN_SCENARIO_ADMISSION_DENIED');
    assert.ok(denied, '拒绝必须写入审计');
    assert.equal(denied.actor, operator.actorId);
    assert.equal(denied.target, work.workId, '对象=被拒绝的 Work');
    const details = denied.details as ScenarioAdmissionRequest & { reason: string };
    assert.equal(details.projectId, 'SYN-002');
    assert.equal(details.scenario, 'listing.manual');
    assert.equal(details.riskLevel, 'R2');
    assert.equal(details.reason, 'SCENARIO_POLICY_MISSING');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: risk level and plugin version are part of the judgment, not decoration', async () => {
  const policy = tablePolicy([
    { appVersion: '1.0.0', scenario: 'listing.manual', projectId: 'SYN-001', role: 'operator', riskLevel: 'R2' },
  ]);
  const { root, service } = await setup(policy);
  try {
    const work = newWork(service, '风险等级工作');
    // 风险等级不匹配：同一场景/项目/角色，但声明 R3，策略表只有 R2。
    assert.throws(
      () =>
        service.createWorkRun(work.workId, { goal: '高风险运行' }, operator, {
          scenario: 'listing.manual',
          riskLevel: 'R3',
        }),
      code('RUN_SCENARIO_ADMISSION_DENIED'),
    );
    const riskDenied = findAudit(audits(service), 'RUN_SCENARIO_ADMISSION_DENIED');
    assert.equal((riskDenied?.details as ScenarioAdmissionRequest).riskLevel, 'R3');

    // 插件版本不匹配：策略表要求 2.0.0，已登记发布是 1.0.0。
    service.setScenarioAdmissionPolicy(
      tablePolicy([
        { appVersion: '2.0.0', scenario: 'listing.manual', projectId: 'SYN-001', role: 'operator', riskLevel: 'R2' },
      ]),
    );
    assert.throws(
      () =>
        service.createWorkRun(work.workId, { goal: '版本不匹配' }, operator, {
          scenario: 'listing.manual',
          riskLevel: 'R2',
        }),
      code('RUN_SCENARIO_ADMISSION_DENIED'),
    );
    const versionDenied = audits(service).find(
      (entry) => entry.action === 'RUN_SCENARIO_ADMISSION_DENIED' && entry.target === work.workId,
    );
    assert.equal((versionDenied?.details as ScenarioAdmissionRequest).appVersion, '1.0.0');
    assert.equal(service.runsForWork(work.workId, 0, 10, operator).total, 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: a throwing policy is a refusal with an audited reason, never an admitted run', async () => {
  const { root, service } = await setup(() => {
    throw new Error('POLICY_TABLE_UNAVAILABLE');
  });
  try {
    const work = newWork(service, '策略故障工作');
    assert.throws(
      () => service.createWorkRun(work.workId, { goal: '故障运行' }, operator),
      code('RUN_SCENARIO_ADMISSION_DENIED'),
    );
    const denied = findAudit(audits(service), 'RUN_SCENARIO_ADMISSION_DENIED');
    assert.match(String((denied?.details as { reason: string }).reason), /POLICY_TABLE_UNAVAILABLE/);
    assert.equal(service.runsForWork(work.workId, 0, 10, operator).total, 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: invalid scenario/risk labels are refused and audited, never silently defaulted', async () => {
  const { root, service } = await setup(tablePolicy([]));
  try {
    const work = newWork(service, '非法标签工作');
    assert.throws(
      () => service.createWorkRun(work.workId, { goal: '非法场景' }, operator, { scenario: 'a b' }),
      code('RUN_SCENARIO_ADMISSION_INVALID'),
    );
    const invalid = findAudit(audits(service), 'RUN_SCENARIO_ADMISSION_INVALID');
    assert.equal(invalid?.actor, operator.actorId);
    assert.equal(invalid?.target, work.workId);
    assert.equal((invalid?.details as { field: string }).field, 'scenario');
    assert.equal(service.runsForWork(work.workId, 0, 10, operator).total, 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: a deployment with no admission policy keeps its prior behavior and fabricates no judgment', async () => {
  const { root, service } = await setup();
  try {
    const work = newWork(service, '无策略工作');
    const run = service.createWorkRun(work.workId, { goal: '未判定运行' }, operator);
    assert.equal(run.snapshot.state, 'QUEUED');
    const items = audits(service);
    assert.equal(findAudit(items, 'RUN_SCENARIO_ADMISSION_GRANTED'), undefined, '未装配策略不得伪造准入结论');
    assert.equal(findAudit(items, 'RUN_SCENARIO_ADMISSION_DENIED'), undefined);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: a direct create is judged without a project and the audit records that fact', async () => {
  const policy = tablePolicy([
    { appVersion: '1.0.0', scenario: 'listing.direct', role: 'operator', riskLevel: 'R1' },
  ]);
  const { root, service } = await setup(policy);
  try {
    const run = service.createRun('listing', '1.0.0', { goal: '直接创建' }, operator, {
      scenario: 'listing.direct',
      riskLevel: 'R1',
    });
    const granted = findAudit(audits(service), 'RUN_SCENARIO_ADMISSION_GRANTED');
    assert.equal(granted?.target, run.runId);
    assert.equal((granted?.details as ScenarioAdmissionRequest).projectId, undefined);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: the same idempotency key never creates a second Run or a second execution', async () => {
  const { root, executor, service } = await setup();
  try {
    const workA = newWork(service, '幂等工作A', 'SYN-001');
    const workB = newWork(service, '幂等工作B', 'SYN-002');
    const first = service.createWorkRun(workA.workId, { goal: '同一请求' }, operator, {
      idempotencyKey: 'batch-2026-11-26',
    });
    assert.equal(first.idempotencyKey, 'batch-2026-11-26', 'Run 记录保留声明的幂等键');
    assert.equal(service.getRun(first.runId, operator).idempotencyKey, 'batch-2026-11-26', '幂等键持久');
    assert.throws(
      () => service.createWorkRun(workB.workId, { goal: '同一请求' }, operator, { idempotencyKey: 'batch-2026-11-26' }),
      code('RUN_IDEMPOTENCY_CONFLICT'),
    );
    assert.equal(service.runsForWork(workB.workId, 0, 10, operator).total, 0, '重复键不产生第二个 Run');
    const tick = await service.dispatchOutbox(supervisor, { limit: 5 });
    assert.equal(tick.dispatched, 1, '只执行一次');
    assert.equal(executor.launches.length, 1);

    const duplicate = findAudit(audits(service), 'RUN_IDEMPOTENCY_DUPLICATE_REJECTED');
    assert.ok(duplicate, '重复键拒绝写审计');
    assert.equal(duplicate.actor, operator.actorId);
    assert.equal(duplicate.target, first.runId, '对象=既有 Run');
    assert.equal((duplicate.details as { existingRunId: string }).existingRunId, first.runId);
    assert.equal((duplicate.details as { idempotencyKey: string }).idempotencyKey, 'batch-2026-11-26');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D20: idempotency keys are scoped per app and a malformed key is refused with an audit', async () => {
  const { root, service } = await setup();
  try {
    service.registerApp(dvpDraft(), operator);
    service.setDefaultRelease('dm-dvp', '1.0.0', { expectedRevision: null }, operator);
    const listingWork = newWork(service, 'Listing 幂等工作', 'SYN-001', 'listing');
    const dvpWork = newWork(service, 'DVP 幂等工作', 'SYN-001', 'dm-dvp');
    service.createWorkRun(listingWork.workId, { goal: 'Listing 请求' }, operator, { idempotencyKey: 'shared-key' });
    const dvpRun = service.createWorkRun(dvpWork.workId, { goal: 'DVP 请求' }, operator, { idempotencyKey: 'shared-key' });
    assert.equal(dvpRun.appId, 'dm-dvp', '同键跨 app 不复用：按 app 隔离');

    const badWork = newWork(service, '非法键工作', 'SYN-003', 'listing');
    assert.throws(
      () => service.createWorkRun(badWork.workId, { goal: '非法键' }, operator, { idempotencyKey: 'bad key!' }),
      code('RUN_IDEMPOTENCY_KEY_INVALID'),
    );
    const invalid = findAudit(audits(service), 'RUN_IDEMPOTENCY_KEY_INVALID');
    assert.equal(invalid?.target, badWork.workId);
    assert.equal(service.runsForWork(badWork.workId, 0, 10, operator).total, 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});