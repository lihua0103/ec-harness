// 自治 / 战绩 / 角色 / 场景 / 训练簇（AUT-04/05/06/07、ROL-05/06/07/09、SCN-01/06/09、TRN-02/03）
// 的聚焦测试：决定包七要素与默认动作、战绩升降与台账、终态学习闭环、场景默认档位、
// 岗位镜头 Run 绑定、经验档位调整、二期角色卡入册、三种队形场景与 90% 盲测门。
// 全部合成数据与临时目录；不读真实项目、不碰 upstream/ 与 .runtime。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_DECISION_ACTION,
  buildDecisionPackage,
  resolveScenarioDefault,
  shiftAutonomyByTier,
  tierAdjustmentOf,
} from '@ec-clinical/platform-runtime';
import { ROLE_CARDS_V2, roleLensRunBindingOf } from '@ec-clinical/platform-knowledge/role-cards';
import { PlatformControlService } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { applyDecisionPolicySchema } from '../src/autonomy/decision-policy-schema.js';
import { decisionPolicyRulePut, resolvePolicy } from '../src/autonomy/decision-policy.js';
import { TrackRecordLedger } from '../src/autonomy/track-record-ledger.js';
import { runTerminalLearningClosure, terminalClosurePlanOf } from '../src/autonomy/terminal-closure.js';
import type {
  ReconcileActionPorts,
  ReconcileEvidencePorts,
  UnknownRunForReconcile,
} from '../src/autonomy/unknown-reconcile.js';
import { parseScenario } from '../src/scenarios/scenario-schema.js';
import { createScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { runDecisionGate, type DecisionGatePorts } from '../src/decision-gate.js';
import { SCENARIOS_V1, SCENARIOS_FORMATION_V1, FORMATION_SCENARIO_MAP } from '../src/scenarios/scenarios.v1.js';
import { formationForScenario } from '../src/scenarios/formations.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  TRAINING_FORMATION_IDS,
  blindTestGateOf,
  isTrainingFormationId,
  type TrainingRound,
} from '../src/training.js';

const T0 = '2026-12-12T00:00:00.000Z';
const operator: Principal = { actorId: 'dev:aut-rol-scn', kind: 'operator' };

// ── AUT-04 决定包七要素与默认动作 ────────────────────────────────
test('AUT-04: decision package carries the seven elements and defaults to view-evidence', (t) => {
  const pkg = buildDecisionPackage({
    packageId: 'pkg-aut04',
    subject: '批准执行被挡的动作',
    scenarioId: 'dvp.produce',
    evidence: [{ ref: 'run:run-1/evidence' }],
    options: [{ id: 'approve', summary: '批准' }, { id: 'reject', summary: '拒绝' }],
    recommendation: 'approve',
    counterEvidence: [{ ref: 'run:run-1/counter' }],
    rejectedOptions: ['reject'],
    validUntil: '2026-12-13T00:00:00.000Z',
    waitPolicy: { levelTimeoutSeconds: [60], onExpiry: 'hold' },
    routing: { postId: 'post-1', assignees: ['actor-1'] },
    createdAt: T0,
  });
  assert.equal(pkg.defaultAction, DEFAULT_DECISION_ACTION);
  assert.equal(pkg.defaultAction, 'view-evidence');
  assert.equal(pkg.evidence.length, 1);
  assert.equal(pkg.counterEvidence.length, 1);
  assert.equal(pkg.options.length, 2);
  assert.equal(pkg.recommendation, 'approve');
  assert.deepEqual(pkg.rejectedOptions, ['reject']);
  assert.equal(pkg.validUntil, '2026-12-13T00:00:00.000Z');
});

// ── AUT-05 战绩放宽 / 收紧与档位区间 ─────────────────────────────
test('AUT-05: track record relaxes one level inside the action range and tightens on corrections', (t) => {
  const db = openFixtureDb(t);
  applyDecisionPolicySchema(db);
  const rule = (policyId: string, action: string, level: 'A0' | 'A1' | 'A2' | 'A3') => ({
    policyId, scenarioId: 'scn', roleId: 'role', action, level, version: 1,
    effectiveFrom: '2026-01-01T00:00:00.000Z', createdAt: T0,
  });
  decisionPolicyRulePut(db, rule('p-release', 'release', 'A2'));
  decisionPolicyRulePut(db, rule('p-other', 'other', 'A2'));
  const thresholds = { relaxCompleted: 10, relaxCorrectedRate: 0.2, tightenCorrectedRate: 0.2 };
  const record = (overrides: Partial<{ completed: number; corrected: number }> = {}) => ({
    roleId: 'role', scenarioId: 'scn', completed: 20, qcHits: 0, corrected: 0,
    adoptions: 0, opportunities: 0, ...overrides,
  });
  assert.equal(resolvePolicy(db, 'scn', 'role', 'other', undefined, {
    record: record(), verifiedCompletions: 20, action: 'other', tenantCap: 'A3', thresholds, environmentChanged: false,
  }), 'A3', 'clean record relaxes A2 to A3 for other actions');
  assert.equal(resolvePolicy(db, 'scn', 'role', 'release', undefined, {
    record: record({ corrected: 5 }), action: 'release', tenantCap: 'A3', thresholds, environmentChanged: false,
  }), 'A1', 'correction rate at threshold tightens release A2 to A1');
  assert.equal(resolvePolicy(db, 'scn', 'role', 'other', undefined, {
    record: record({ completed: 1 }), action: 'other', tenantCap: 'A3', thresholds, environmentChanged: false, tier: 'junior',
  }), 'A1', 'junior tier shifts A2 down to A1 before track-record checks');
  closeFixtureDb(db);
});

// ── ROL-06 战绩账：四项指标、无数据为空 ──────────────────────────
test('ROL-06: ledger reports four metrics and returns null for combinations with no trusted facts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aut-rol-scn-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledger = new TrackRecordLedger(join(root, 'track-records.json'), () => T0);
  ledger.record({ roleId: 'clinical.dm', scenarioId: 'dvp.produce', kind: 'COMPLETED', source: 'CONTROL_PLANE' });
  ledger.record({ roleId: 'clinical.dm', scenarioId: 'dvp.produce', kind: 'COMPLETED', source: 'VALIDATION_RECEIPT' });
  ledger.record({ roleId: 'clinical.dm', scenarioId: 'dvp.produce', kind: 'QC_HIT', source: 'HUMAN_CORRECTION' });
  ledger.record({ roleId: 'clinical.dm', scenarioId: 'dvp.produce', kind: 'COMPLETED', source: 'OTHER' });
  const view = ledger.viewOf('clinical.dm', 'dvp.produce');
  assert.ok(view);
  assert.equal(view.sampleCount, 3, 'model-reported OTHER fact is not counted');
  assert.equal(view.metrics.completed, 2);
  assert.equal(view.metrics.qcHitRate, 0.5);
  assert.equal(view.metrics.adoptionRate, null, 'no opportunities means honest null, not zero');
  assert.equal(ledger.viewOf('clinical.dm', 'listing.produce'), null);
  assert.equal(ledger.list().length, 1);
  assert.throws(() => ledger.record({
    roleId: ' ', scenarioId: 'scn', kind: 'COMPLETED', source: 'CONTROL_PLANE',
  }), /TRACK_RECORD_INVALID/);
});

test('ROL-06: service read surface returns the ledger view and null for unknown pairs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aut-rol-scn-service-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  t.after(async () => {
    service.close();
    await rm(root, { recursive: true, force: true });
  });
  service.recordTrackOutcome({
    roleId: 'clinical.dm', scenarioId: 'dvp.produce', kind: 'COMPLETED', source: 'CONTROL_PLANE',
  });
  const view = service.trackRecord('clinical.dm', 'dvp.produce', operator);
  assert.equal(view?.metrics.completed, 1);
  assert.equal(service.trackRecord('clinical.dm', 'dvp.revise', operator), null);
});

// ── AUT-06 终态学习闭环 ─────────────────────────────────────────
test('AUT-06: terminal closure plans case, suite activation, receipt and reconcile by state', (t) => {
  const base = {
    runId: 'run-1',
    knowledge: { pluginId: 'ec-platform-knowledge', projectId: 'PRJ-1' },
    artifacts: [{ digest: 'a'.repeat(64) }],
    installedSuite: true,
    verificationReceipt: true,
  };
  const succeeded = terminalClosurePlanOf({ ...base, state: 'SUCCEEDED' });
  assert.equal(succeeded.openCase?.kind, 'run.succeeded');
  assert.equal(succeeded.suiteActivation.mode, 'TOOL_REGRESSION_ONLY');
  assert.equal(succeeded.verificationReceipt.present, true);
  assert.equal(succeeded.reconcile.required, false);
  const unknown = terminalClosurePlanOf({ ...base, state: 'UNKNOWN' });
  assert.equal(unknown.openCase?.kind, 'run.unknown');
  assert.equal(unknown.reconcile.required, true);
  const cancelled = terminalClosurePlanOf({ ...base, state: 'CANCELLED' });
  assert.equal(cancelled.openCase, null);
  const noContext = terminalClosurePlanOf({ ...base, state: 'FAILED', knowledge: undefined });
  assert.equal(noContext.openCase, null);
  assert.ok(noContext.basis.includes('LEARNING_CONTEXT_ABSENT'));
});

test('AUT-06: closure dispatches the case signal and reuses the UNKNOWN reconcile kernel', (t) => {
  const evidence: ReconcileEvidencePorts = {
    exitEvidence: () => ({ kind: 'process-tree', reference: 'pid-tree:1', observedAt: T0 }),
    processTreeExited: () => true,
    eventsPersisted: () => true,
    artifactManifest: () => ({ recomputable: true, artifactCount: 1, digest: 'sha256:manifest' }),
    inputsConsumed: () => true,
    subtasksSettled: () => true,
  };
  const settled: string[] = [];
  const actions: ReconcileActionPorts = {
    settle: (run) => { settled.push(run.runId); return 'SETTLED'; },
    noteGaps: () => undefined,
    currentRevision: () => 7,
    audit: () => undefined,
  };
  const unknownRun: UnknownRunForReconcile = {
    runId: 'run-1', launchId: 'launch-1', cancelRequested: false, since: T0, expectedRevision: 7,
  };
  const signals: string[] = [];
  const result = runTerminalLearningClosure(
    { dispatchSignal: (input) => signals.push(input.kind), reconcile: { evidence, actions } },
    {
      runId: 'run-1',
      state: 'UNKNOWN',
      knowledge: { pluginId: 'ec-platform-knowledge', projectId: 'PRJ-1' },
      artifacts: [{ digest: 'a'.repeat(64) }],
      unknownRun,
    },
  );
  assert.deepEqual(signals, ['run.unknown']);
  assert.equal(result.reconcile?.outcome, 'SETTLED');
  assert.deepEqual(settled, ['run-1']);
});

// ── AUT-07 / SCN-01 场景默认自治档位 ────────────────────────────
test('SCN-01/AUT-07: Scenario accepts defaultAutonomy and falls back to the labelled global default', (t) => {
  const declared = parseScenario({ ...SCENARIOS_V1[0], defaultAutonomy: 'A2' });
  assert.equal(declared.defaultAutonomy, 'A2');
  assert.equal(resolveScenarioDefault(declared).level, 'A2');
  assert.equal(resolveScenarioDefault(declared).annotation, undefined);
  const fallback = resolveScenarioDefault({ id: 'no-default' });
  assert.equal(fallback.level, 'A1');
  assert.ok(fallback.annotation);
  assert.throws(() => parseScenario({ ...SCENARIOS_V1[0], defaultAutonomy: 'A4' }),
    (error: unknown) => error instanceof PlatformError && error.code === 'SCENARIO_INVALID');
  for (const scenario of SCENARIOS_V1) assert.ok(scenario.defaultAutonomy, `${scenario.id} declares a default level`);
});

// ── AUT-07 自定义场景默认档位进决策门 ───────────────────────────
test('AUT-07: injected custom scenario default autonomy reaches the decision gate (missing still A1)', (t) => {
  const registry = createScenarioRegistry({ roleExists: () => true });
  registry.register(
    { ...SCENARIOS_V1[0], id: 'custom.scn', defaultAutonomy: 'A2' },
    { purpose: 'evaluation' },
  );
  const request = {
    action: 'run.dispatch' as const,
    appId: 'listing',
    scenarioId: 'custom.scn',
    principal: operator,
    humanApproved: false,
    independentEvidence: true,
    now: T0,
  };
  const audits: unknown[] = [];
  const ports: DecisionGatePorts = {
    policyFor: () => undefined,
    appendAudit: (record) => {
      audits.push(record);
      return audits.length;
    },
    scenarioDefaultAutonomy: (scenarioId) =>
      registry.has(scenarioId) ? registry.get(scenarioId).defaultAutonomy : undefined,
  };
  const outcome = runDecisionGate(request, ports);
  assert.equal(outcome.level, 'A2');
  assert.equal(outcome.conservativeDefault, true);
  // 未注入场景清单（回退内置声明）时查无此场景 → 内核保守默认 A1，无人工批准即拒绝。
  assert.throws(
    () => runDecisionGate(request, { policyFor: () => undefined, appendAudit: () => 1 }),
    (error: unknown) => error instanceof PlatformError && error.code === 'AUTONOMY_HUMAN_APPROVAL_REQUIRED',
  );
});

// ── ROL-05 岗位镜头 Run 绑定 ────────────────────────────────────
test('ROL-05: role lens binding is per role, work and scenario with a stable digest', (t) => {
  const first = roleLensRunBindingOf('clinical.dm', 'work-1', 'dvp.produce');
  const second = roleLensRunBindingOf('clinical.dm', 'work-1', 'dvp.produce');
  const otherWork = roleLensRunBindingOf('clinical.dm', 'work-2', 'dvp.produce');
  assert.ok(first && second && otherWork);
  assert.deepEqual(first.lens.topics, ['review', 'data-management']);
  assert.equal(first.bindingDigest, second.bindingDigest);
  assert.notEqual(first.bindingDigest, otherWork.bindingDigest);
  assert.equal(roleLensRunBindingOf('clinical.nobody', 'work-1', 'dvp.produce'), undefined);
});

// ── ROL-07 经验档位调整队形与自治档 ─────────────────────────────
test('ROL-07: tier adjustment maps junior to production-QC/tighten and expert to single-direct/relax', (t) => {
  assert.equal(tierAdjustmentOf('junior').formation, 'production-qc');
  assert.equal(tierAdjustmentOf('junior').autonomyDelta, -1);
  assert.equal(tierAdjustmentOf('junior').requiresIndependentReview, true);
  assert.equal(tierAdjustmentOf('senior').formation, undefined);
  assert.equal(tierAdjustmentOf('expert').formation, 'single-direct');
  assert.equal(tierAdjustmentOf('expert').autonomyDelta, 1);
  assert.equal(tierAdjustmentOf(null).autonomyDelta, 0);
  assert.equal(shiftAutonomyByTier('A2', 1), 'A3');
  assert.equal(shiftAutonomyByTier('A3', 1), 'A3');
  assert.equal(shiftAutonomyByTier('A0', -1), 'A0');
});

// ── ROL-09 二期角色卡入册 ───────────────────────────────────────
test('ROL-09: stat programmer and EDC builder cards are registered in ROLE_CARDS_V2', (t) => {
  const ids = ROLE_CARDS_V2.map((card) => card.id);
  assert.ok(ids.includes('clinical.stat-programmer'));
  assert.ok(ids.includes('clinical.edc-builder'));
  assert.equal(ROLE_CARDS_V2.length, 11);
  for (const id of ['clinical.stat-programmer', 'clinical.edc-builder']) {
    assert.equal(ROLE_CARDS_V2.find((card) => card.id === id)?.version, '2.0.0');
  }
  const binding = roleLensRunBindingOf('clinical.edc-builder', 'work-1', 'dvp.produce');
  assert.deepEqual(binding?.lens.edcFamilies, ['rave', 'zelta']);
});

// ── SCN-06 / SCN-09 三种队形场景 ─────────────────────────────────
test('SCN-06/SCN-09: review-board, consult and sparring scenarios exist with matching formations', (t) => {
  const byId = new Map(SCENARIOS_FORMATION_V1.map((scenario) => [scenario.id, scenario]));
  assert.equal(SCENARIOS_FORMATION_V1.length, 3);
  // 策略型场景：未给计划时标示为 autonomous；具体队形标签由计划依赖图推导。
  assert.equal(formationForScenario(byId.get(FORMATION_SCENARIO_MAP['review-board'])!), 'autonomous');
  assert.equal(formationForScenario(byId.get(FORMATION_SCENARIO_MAP.consult)!), 'autonomous');
  assert.equal(formationForScenario(byId.get(FORMATION_SCENARIO_MAP.sparring)!), 'autonomous');
  for (const scenario of SCENARIOS_FORMATION_V1) {
    assert.equal(parseScenario(scenario).id, scenario.id);
  }
});

// ── TRN-02 对练队形用于训练 ─────────────────────────────────────
test('TRN-02: training formation whitelist includes sparring and rejects unknown formations', (t) => {
  assert.ok(TRAINING_FORMATION_IDS.includes('sparring'));
  assert.equal(isTrainingFormationId('sparring'), true);
  assert.equal(isTrainingFormationId('not-a-formation'), false);
});

// ── TRN-03 R4/R5 盲测 90% 门 ────────────────────────────────────
test('TRN-03: R4/R5 blind test applies the 90% gate while the 70% stage gate stays intact', (t) => {
  const round = (kind: 'R3' | 'R4' | 'R5', precision: number, recall: number): TrainingRound => ({
    roundId: `round-${kind}`,
    projectId: 'project-1',
    kind,
    state: 'REVIEW',
    baselineVersion: 1,
    arms: [{
      armId: 'arm-1', roundId: `round-${kind}`, knowledgeMode: 'ON', column: 'blind', state: 'SCORED',
      score: {
        'precision.EC': precision, 'recall.EC': recall,
        'precision.MR': precision, 'recall.MR': recall,
        'precision.Dynamic': precision, 'recall.Dynamic': recall,
      },
    }],
    acceptance: {},
    stopEvents: [],
    createdAt: T0,
  } as TrainingRound);
  assert.equal(blindTestGateOf(round('R4', 0.9, 0.9))?.passed, true);
  assert.equal(blindTestGateOf(round('R4', 0.89, 0.9))?.passed, false);
  assert.equal(blindTestGateOf(round('R5', 0.9, 0.95))?.precisionThreshold, 0.9);
  assert.equal(blindTestGateOf(round('R3', 0.9, 0.9)), undefined);
});
