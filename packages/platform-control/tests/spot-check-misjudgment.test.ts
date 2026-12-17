// 抽检误判处置：用内存库 + 假端口覆盖裁决、四步处置、幂等、受影响范围与解除挂起。
// 先建 decision_audit、spot_checks、spot_check_holds、autonomy_overrides 与 autonomy_audit_events 五张表。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { validateAutonomyAuditEvent, type MisjudgmentPlan } from '@ec-clinical/platform-runtime';
import { applyDecisionSchema } from '../src/decision-schema.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { applySpotCheckSchema } from '../src/autonomy/spot-check-schema.js';
import { decisionAuditAppend } from '../src/decision-store.js';
import { autonomyAuditAppend, type AutonomyAuditRecord } from '../src/autonomy-audit-store.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { decisionBasisState } from '../src/autonomy/signature-invalidation.js';
import type { AutonomyAuditPorts } from '../src/autonomy/audit-recorder.js';
import { createAutonomyAuditPorts } from '../src/autonomy/control-ports.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  autonomyOverrideOf,
  spotCheckGet,
  spotCheckHoldListActive,
  spotCheckInsert,
  type SpotCheckRecord,
} from '../src/autonomy/spot-check-store.js';
import {
  createSpotCheckMisjudgmentService,
  type AffectedPackageFact,
  type AffectedRunFact,
  type OpenA1PackageRequest,
  type RecordLearningCaseInput,
  type SpotCheckMisjudgmentDeps,
} from '../src/autonomy/spot-check-misjudgment.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const principal: Principal = { actorId: 'qc.lead', kind: 'operator' };

/** 建内存库：决策审计、自治审计与三张抽检表；调用方负责 close。 */
const memoryDb = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  applyDecisionSchema(db);
  applyAutonomySchema(db);
  applySpotCheckSchema(db);
  return db;
};

/** 一条待裁决样本；默认决策审计来源、A2 档位、带 run/action 与角色场景。 */
const sampleRecord = (patch: Partial<SpotCheckRecord> = {}): SpotCheckRecord => ({
  sampleId: 'spot:DECISION_AUDIT:1',
  sourceKind: 'DECISION_AUDIT',
  sourceRef: '1',
  runId: 'run-1',
  workId: 'work-1',
  action: 'run.create',
  level: 'A2',
  roleId: 'clinical.dm',
  scenarioId: 'scenario.a',
  subject: 'run.create',
  reason: 'RANDOM',
  sampledAt: at(0),
  status: 'PENDING',
  verdictBy: null,
  verdictAt: null,
  verdictNote: null,
  planJson: null,
  appliedAt: null,
  ...patch,
});

/** 追加一条放行依据，供回滚定位。 */
const appendValidBasis = (db: PgConnection, runId = 'run-1', action = 'run.create'): void => {
  decisionAuditAppend(db, {
    runId,
    workId: 'work-1',
    action,
    scenarioId: 'scenario.a',
    roleId: 'clinical.dm',
    autonomyLevel: 'A2',
    rejected: false,
    basis: JSON.stringify(['HUMAN_APPROVED']),
    createdAt: at(0),
  });
};

/** 假端口：开包入参、操作审计、自治审计端口、学习个案与受影响范围读口。 */
interface FakeService {
  deps: SpotCheckMisjudgmentDeps;
  opened: OpenA1PackageRequest[];
  audits: Array<{ actor: string; action: string; target: string; details: unknown }>;
  learning: RecordLearningCaseInput[];
  auditPorts: AutonomyAuditPorts;
}

const fakeService = (
  db: PgConnection,
  options: {
    runs?: AffectedRunFact[];
    packages?: AffectedPackageFact[];
    withLearning?: boolean;
    deny?: string;
  } = {},
): FakeService => {
  const opened: OpenA1PackageRequest[] = [];
  const audits: FakeService['audits'] = [];
  const learning: RecordLearningCaseInput[] = [];
  const auditPorts = createAutonomyAuditPorts({
    autonomyAuditAppend: (record: AutonomyAuditRecord) => autonomyAuditAppend(db, record),
  });
  const deps: SpotCheckMisjudgmentDeps = {
    db,
    authorize(_principal, action) {
      if (options.deny === action) throw new Error(`denied:${action}`);
    },
    async openA1Package(request) {
      opened.push(request);
      return { packageId: `pkg-${opened.length}` };
    },
    autonomyAudit: auditPorts,
    audit(actor, action, target, details) { audits.push({ actor, action, target, details }); },
    ...(options.withLearning === true
      ? { recordLearningCase: async (input: RecordLearningCaseInput) => { learning.push(input); return { ok: true }; } }
      : {}),
    runsOf: (runIds) => (options.runs ?? []).filter((run) => runIds.includes(run.runId)),
    packagesOf: (workIds) => (options.packages ?? []).filter((pkg) => pkg.workId !== null && workIds.includes(pkg.workId)),
    now: () => at(600),
  };
  return { deps, opened, audits, learning, auditPorts };
};

/** 库内全部自治审计事件正文。 */
const autonomyDocuments = (db: PgConnection): Array<Record<string, unknown>> =>
  (db.prepare('SELECT document FROM autonomy_audit_events ORDER BY sequence').all() as Array<{ document: string }>)
    .map((row) => JSON.parse(row.document) as Record<string, unknown>);

const codeOf = (error: unknown): string =>
  error instanceof PlatformError ? error.code : '';

test('a misjudged verdict opens an A1 package, suspends downstream, rolls back, downgrades and audits', async (t) => {
  const db = memoryDb(t);
  try {
    appendValidBasis(db);
    spotCheckInsert(db, sampleRecord());
    const fake = fakeService(db, { withLearning: true });
    const service = createSpotCheckMisjudgmentService(fake.deps);
    const result = await service.recordVerdict('spot:DECISION_AUDIT:1', {
      verdict: 'MISJUDGED',
      note: '误放行',
      rootCause: '证据不足仍放行',
      downstreamObjectIds: ['run-2'],
      evidenceRefs: ['artifact:abc'],
    }, principal);

    assert.equal(result.sample.status, 'MISJUDGED');
    assert.equal(result.sample.appliedAt, at(600));
    assert.equal(result.applied?.reused, false);
    assert.deepEqual(result.applied?.steps.map((step) => `${step.step}:${step.status}`), [
      'A1_PACKAGE:DONE',
      'SUSPEND_DOWNSTREAM:DONE',
      'ROLLBACK:DONE',
      'DOWNGRADE:DONE',
      'LEARNING_CASE:DONE',
    ]);

    // ① A1 包：入参取计划主题、证据与样本归属。
    assert.equal(fake.opened.length, 1);
    assert.deepEqual(fake.opened[0], {
      subject: 'run.create',
      evidenceRefs: ['artifact:abc'],
      runId: 'run-1',
      workId: 'work-1',
      scenarioId: 'scenario.a',
    });
    assert.equal(result.applied?.packageId, 'pkg-1');

    // ② 挂起：计划里的下游 Run、样本自身的 Run 与 Work。
    const active = spotCheckHoldListActive(db);
    assert.deepEqual(active.map((hold) => `${hold.objectKind}:${hold.objectId}`).sort(), [
      'RUN:run-1', 'RUN:run-2', 'WORK:work-1',
    ]);
    assert.ok(active.every((hold) => hold.sampleId === 'spot:DECISION_AUDIT:1'));

    // ③ 回滚：该 Run 该动作最新一条变成失效行。
    const basis = decisionBasisState(db, 'run-1', 'run.create');
    assert.equal(basis.state, 'INVALIDATED');
    assert.equal(basis.invalidatedBy, 'SIGNATURE_INVALIDATED_FORCED');

    // ④ 降档：上限覆盖记录与 AUTO_DOWNGRADE 自治审计（过了 runtime 校验器）。
    assert.deepEqual(autonomyOverrideOf(db, 'clinical.dm', 'scenario.a'), {
      roleId: 'clinical.dm',
      scenarioId: 'scenario.a',
      maxLevel: 'A1',
      sampleId: 'spot:DECISION_AUDIT:1',
      reason: '证据不足仍放行',
      createdAt: at(600),
    });
    const events = autonomyDocuments(db);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.['type'], 'AUTO_DOWNGRADE');
    assert.equal(validateAutonomyAuditEvent(events[0]).ok, true);
    assert.equal((events[0]?.['object'] as Record<string, unknown>)['id'], 'clinical.dm:scenario.a');

    // ⑤ 学习个案与操作审计。
    assert.deepEqual(fake.learning, [{ subject: 'run.create', rootCause: '证据不足仍放行', evidenceRefs: ['artifact:abc'] }]);
    assert.equal(fake.audits.length, 1);
    assert.equal(fake.audits[0]?.action, 'SPOT_CHECK_MISJUDGMENT_APPLIED');
    assert.equal(fake.audits[0]?.target, 'spot:DECISION_AUDIT:1');
  } finally {
    closeFixtureDb(db);
  }
});

test('a repeated apply neither reopens the package nor writes a second audit', async (t) => {
  const db = memoryDb(t);
  try {
    appendValidBasis(db);
    spotCheckInsert(db, sampleRecord());
    const fake = fakeService(db);
    const service = createSpotCheckMisjudgmentService(fake.deps);
    const first = await service.recordVerdict('spot:DECISION_AUDIT:1', {
      verdict: 'MISJUDGED',
      rootCause: 'root',
      evidenceRefs: ['artifact:abc'],
    }, principal);
    const second = await service.apply('spot:DECISION_AUDIT:1', principal);
    assert.equal(second.reused, true);
    assert.equal(second.packageId, first.applied?.packageId);
    assert.deepEqual(second.steps, first.applied?.steps);
    assert.equal(fake.opened.length, 1);
    assert.equal(fake.audits.length, 1);
    assert.equal(autonomyDocuments(db).length, 1);
    assert.equal(spotCheckHoldListActive(db).length, 2);
  } finally {
    closeFixtureDb(db);
  }
});

test('a correct verdict keeps the sample CORRECT and applies nothing', async (t) => {
  const db = memoryDb(t);
  try {
    spotCheckInsert(db, sampleRecord());
    const fake = fakeService(db);
    const service = createSpotCheckMisjudgmentService(fake.deps);
    const result = await service.recordVerdict('spot:DECISION_AUDIT:1', { verdict: 'CORRECT', note: '处置正确' }, principal);
    assert.equal(result.sample.status, 'CORRECT');
    assert.equal(result.sample.verdictNote, '处置正确');
    assert.equal(result.applied, null);
    assert.deepEqual(fake.opened, []);
    assert.deepEqual(fake.audits, []);
    assert.equal(spotCheckHoldListActive(db).length, 0);
    assert.equal(autonomyDocuments(db).length, 0);
  } finally {
    closeFixtureDb(db);
  }
});

test('a second verdict on an already judged sample is refused with the store code', async (t) => {
  const db = memoryDb(t);
  try {
    spotCheckInsert(db, sampleRecord());
    const service = createSpotCheckMisjudgmentService(fakeService(db).deps);
    await service.recordVerdict('spot:DECISION_AUDIT:1', { verdict: 'CORRECT' }, principal);
    await assert.rejects(
      () => service.recordVerdict('spot:DECISION_AUDIT:1', { verdict: 'CORRECT' }, principal),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_ALREADY_VERDICTED',
    );
  } finally {
    closeFixtureDb(db);
  }
});

test('a repeated misjudged verdict is refused and disposes nothing a second time', async (t) => {
  const db = memoryDb(t);
  try {
    appendValidBasis(db);
    spotCheckInsert(db, sampleRecord());
    const fake = fakeService(db);
    const service = createSpotCheckMisjudgmentService(fake.deps);
    const first = await service.recordVerdict('spot:DECISION_AUDIT:1', {
      verdict: 'MISJUDGED',
      rootCause: 'root',
      downstreamObjectIds: ['run-2'],
    }, principal);
    assert.equal(first.applied?.reused, false);

    await assert.rejects(
      () => service.recordVerdict('spot:DECISION_AUDIT:1', { verdict: 'MISJUDGED', rootCause: 'again' }, principal),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_ALREADY_VERDICTED',
    );
    // 只开过一次包、只挂过一轮、只记过一条处置审计与一条自治审计。
    assert.equal(fake.opened.length, 1);
    assert.equal(fake.audits.length, 1);
    assert.equal(spotCheckHoldListActive(db).length, 3);
    assert.equal(autonomyDocuments(db).length, 1);
    assert.equal(spotCheckGet(db, 'spot:DECISION_AUDIT:1')?.status, 'MISJUDGED');
  } finally {
    closeFixtureDb(db);
  }
});

test('concurrent applies on one sample open exactly one package', async (t) => {
  const db = memoryDb(t);
  try {
    appendValidBasis(db);
    spotCheckInsert(db, sampleRecord());
    const fake = fakeService(db);
    const service = createSpotCheckMisjudgmentService(fake.deps);
    await service.recordVerdict('spot:DECISION_AUDIT:1', {
      verdict: 'MISJUDGED',
      rootCause: 'root',
    }, principal);
    const [left, right] = await Promise.all([
      service.apply('spot:DECISION_AUDIT:1', principal),
      service.apply('spot:DECISION_AUDIT:1', principal),
    ]);
    assert.equal(left.reused, true);
    assert.equal(right.reused, true);
    assert.equal(fake.opened.length, 1);
    assert.equal(fake.audits.length, 1);
  } finally {
    closeFixtureDb(db);
  }
});

test('a misjudgment without a role or scenario refuses before writing anything', async (t) => {
  const db = memoryDb(t);
  try {
    spotCheckInsert(db, sampleRecord({ roleId: null }));
    const service = createSpotCheckMisjudgmentService(fakeService(db).deps);
    await assert.rejects(
      () => service.recordVerdict('spot:DECISION_AUDIT:1', { verdict: 'MISJUDGED' }, principal),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_MISJUDGMENT_INPUT_INVALID',
    );
    assert.equal(spotCheckGet(db, 'spot:DECISION_AUDIT:1')?.status, 'PENDING');
  } finally {
    closeFixtureDb(db);
  }
});

test('affected lists the held runs and the packages of their works', async (t) => {
  const db = memoryDb(t);
  try {
    appendValidBasis(db);
    spotCheckInsert(db, sampleRecord());
    const fake = fakeService(db, {
      runs: [
        { runId: 'run-1', workId: 'work-1', state: 'RUNNING' },
        { runId: 'run-2', workId: 'work-2', state: 'PENDING' },
      ],
      packages: [
        { packageId: 'pkg-a', workId: 'work-1', state: 'PENDING' },
        { packageId: 'pkg-b', workId: 'work-2', state: 'DECIDED' },
        { packageId: 'pkg-c', workId: 'work-9', state: 'PENDING' },
      ],
    });
    const service = createSpotCheckMisjudgmentService(fake.deps);
    await service.recordVerdict('spot:DECISION_AUDIT:1', {
      verdict: 'MISJUDGED',
      rootCause: 'root',
      downstreamObjectIds: ['run-2'],
    }, principal);
    const scope = service.affected('spot:DECISION_AUDIT:1', principal);
    assert.deepEqual(scope.runs.map((run) => run.runId), ['run-1', 'run-2']);
    assert.deepEqual(scope.packages.map((pkg) => pkg.packageId), ['pkg-a', 'pkg-b']);
  } finally {
    closeFixtureDb(db);
  }
});

test('releaseHolds clears every active hold of the sample and audits once', async (t) => {
  const db = memoryDb(t);
  try {
    spotCheckInsert(db, sampleRecord());
    const fake = fakeService(db);
    const service = createSpotCheckMisjudgmentService(fake.deps);
    await service.recordVerdict('spot:DECISION_AUDIT:1', {
      verdict: 'MISJUDGED',
      rootCause: 'root',
      downstreamObjectIds: ['run-2'],
    }, principal);
    assert.equal(spotCheckHoldListActive(db).length, 3);
    const released = service.releaseHolds('spot:DECISION_AUDIT:1', 'qc.lead');
    assert.equal(released.released, 3);
    assert.equal(released.releasedAt, at(600));
    assert.equal(spotCheckHoldListActive(db).length, 0);
    assert.equal(service.releaseHolds('spot:DECISION_AUDIT:1', 'qc.lead').released, 0);
  } finally {
    closeFixtureDb(db);
  }
});

test('affected shrinks once the holds are released', async (t) => {
  const db = memoryDb(t);
  try {
    appendValidBasis(db);
    spotCheckInsert(db, sampleRecord());
    const fake = fakeService(db, {
      runs: [
        { runId: 'run-1', workId: 'work-1', state: 'RUNNING' },
        { runId: 'run-2', workId: 'work-2', state: 'PENDING' },
      ],
      packages: [
        { packageId: 'pkg-a', workId: 'work-1', state: 'PENDING' },
        { packageId: 'pkg-b', workId: 'work-2', state: 'PENDING' },
      ],
    });
    const service = createSpotCheckMisjudgmentService(fake.deps);
    await service.recordVerdict('spot:DECISION_AUDIT:1', {
      verdict: 'MISJUDGED',
      rootCause: 'root',
      downstreamObjectIds: ['run-2'],
    }, principal);
    assert.deepEqual(service.affected('spot:DECISION_AUDIT:1', principal).runs.map((run) => run.runId), ['run-1', 'run-2']);

    service.releaseHolds('spot:DECISION_AUDIT:1', 'qc.lead');
    // 挂起全部解除后不再有受影响对象，样本自身的归属不顶替挂起。
    const scope = service.affected('spot:DECISION_AUDIT:1', principal);
    assert.deepEqual(scope.runs, []);
    assert.deepEqual(scope.packages, []);
  } finally {
    closeFixtureDb(db);
  }
});

test('an unlocatable basis is recorded as SKIPPED instead of failing the whole disposal', async (t) => {
  const db = memoryDb(t);
  try {
    spotCheckInsert(db, sampleRecord({ sourceRef: '9', runId: 'run-404', action: 'run.create' }));
    const fake = fakeService(db);
    const service = createSpotCheckMisjudgmentService(fake.deps);
    const result = await service.recordVerdict('spot:DECISION_AUDIT:1', {
      verdict: 'MISJUDGED',
      rootCause: 'root',
    }, principal);
    const rollback = result.applied?.steps.find((step) => step.step === 'ROLLBACK');
    assert.equal(rollback?.status, 'SKIPPED');
    assert.match(rollback?.detail ?? '', /basis-not-found/);
    assert.equal(decisionBasisState(db, 'run-404', 'run.create').state, 'NONE');
    // 学习个案端口缺失时同样记 SKIPPED。
    const learning = result.applied?.steps.find((step) => step.step === 'LEARNING_CASE');
    assert.equal(learning?.status, 'SKIPPED');
  } finally {
    closeFixtureDb(db);
  }
});

test('a disposition sample without a locatable action records the rollback as SKIPPED', async (t) => {
  const db = memoryDb(t);
  try {
    spotCheckInsert(db, sampleRecord({
      sampleId: 'spot:AUTO_DISPOSITION:evt-1',
      sourceKind: 'AUTO_DISPOSITION',
      sourceRef: 'evt-1',
      runId: null,
      workId: null,
      action: 'RUN_ORPHAN_RECONCILED',
    }));
    const service = createSpotCheckMisjudgmentService(fakeService(db).deps);
    const result = await service.recordVerdict('spot:AUTO_DISPOSITION:evt-1', {
      verdict: 'MISJUDGED',
      rootCause: 'root',
    }, principal);
    const rollback = result.applied?.steps.find((step) => step.step === 'ROLLBACK');
    assert.equal(rollback?.status, 'SKIPPED');
    assert.match(rollback?.detail ?? '', /source=AUTO_DISPOSITION/);
  } finally {
    closeFixtureDb(db);
  }
});

test('apply refuses a sample that was never judged as misjudged', async (t) => {
  const db = memoryDb(t);
  try {
    spotCheckInsert(db, sampleRecord());
    const service = createSpotCheckMisjudgmentService(fakeService(db).deps);
    await assert.rejects(
      () => service.apply('spot:DECISION_AUDIT:1', principal),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_NOT_MISJUDGED',
    );
  } finally {
    closeFixtureDb(db);
  }
});

test('the plan is written in the kernel shape with the downgraded level', async (t) => {
  const db = memoryDb(t);
  try {
    appendValidBasis(db);
    spotCheckInsert(db, sampleRecord({ level: 'A3' }));
    const service = createSpotCheckMisjudgmentService(fakeService(db).deps);
    const result = await service.recordVerdict('spot:DECISION_AUDIT:1', {
      verdict: 'MISJUDGED',
      rootCause: 'root',
      downstreamObjectIds: ['run-2'],
      evidenceRefs: ['artifact:abc'],
    }, principal);
    const plan = JSON.parse(result.sample.planJson ?? '{}') as MisjudgmentPlan;
    assert.deepEqual(plan.downgrade, { roleId: 'clinical.dm', scenarioId: 'scenario.a', from: 'A3', to: 'A2' });
    assert.deepEqual(plan.suspendDownstream, ['run-2']);
    assert.deepEqual(plan.learningCase, { subject: 'run.create', rootCause: 'root', evidenceRefs: ['artifact:abc'] });
    assert.equal(autonomyOverrideOf(db, 'clinical.dm', 'scenario.a')?.maxLevel, 'A2');
  } finally {
    closeFixtureDb(db);
  }
});
