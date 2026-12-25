/** 计划数据服务：计划活动形状、快照、改派成功与三种拒改码、无活动计划抛错。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlanDataService, type PlanDataPorts } from '../src/api-data/plan-data-service.js';
import { PlatformError } from '../src/registry.js';
import type { FormationRecord, FormationSnapshot, FormationStepRecord, FormationStepState } from '../src/formation-store.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';
import type { RunRecord } from '../src/store.js';
import {
  createFrozenRoleContextStrict,
  frozenRoleContextOf,
  parseFrozenPlanStrict,
} from '../src/scenarios/frozen-role-runtime.js';

const planDocument = (): string => JSON.stringify({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan-1',
  version: 2,
  parentVersion: 1,
  scenarioId: 'scenario-1',
  predicateRegistryRevision: 'control-generated/1',
  steps: [
    { stepId: 'lead', roleId: 'writer', dependsOn: [], inputs: [], outputs: ['lead-draft'],
      alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: [] }, budget: {}, started: false },
    { stepId: 'review', roleId: 'reader', dependsOn: [], inputs: [], outputs: ['verdict'],
      alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: [] }, budget: {}, started: false },
  ],
  budget: { maxSteps: 8, maxTokens: 1, maxDurationMs: 1, maxRetries: 0, maxConcurrency: 1 },
});

const planOf = (version: number): OrchestrationPlanRecord => ({
  workId: 'work-1',
  planId: 'plan-1',
  version,
  parentVersion: version > 1 ? version - 1 : null,
  scenarioId: 'scenario-1',
  triggerObservationRef: null,
  changeReason: null,
  status: 'ACTIVE',
  digest: 'digest',
  document: planDocument(),
  createdAt: '2026-01-01T00:00:00.000Z',
});

const formationStepOf = (
  stepId: string,
  roleId: string,
  position: number,
  state: FormationStepState,
  activeRunId?: string,
): FormationStepRecord => ({
  formationId: 'formation-1',
  stepId,
  roleId,
  kind: 'lead',
  dependsOn: [],
  position,
  state,
  attempts: 0,
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...(activeRunId === undefined ? {} : { activeRunId }),
});

const formationOf = (steps: FormationStepRecord[]): FormationSnapshot => ({
  formation: {
    formationId: 'formation-1', workId: 'work-1', runId: 'formation-1', scenarioId: 'scenario-1',
    formationKind: 'coauthor', planRevision: 2, state: 'ACTIVE',
    planId: 'plan-1', planVersion: 2, maxConcurrency: 1, degradable: '{}',
    degradations: '[]', resolutions: '[]', cancelRequested: 0,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  } as FormationRecord,
  steps,
});

const runOf = (runId: string, state: string, revision: number, formation?: Record<string, unknown>): RunRecord => ({
  runId,
  workId: 'work-1',
  appId: 'app-1',
  appVersion: '1.0.0',
  releaseDigest: 'release-digest',
  planDigest: 'plan-digest',
  inputDigest: 'input-digest',
  input: {},
  model: null,
  dispatchedThrough: null,
  result: null,
  ...(formation === undefined
    ? {}
    : { context: { goal: '', previousRuns: [], truncated: false, formation } as unknown as RunRecord['context'] }),
  snapshot: { runId, state, revision, cancelRequested: false, fencingToken: 0 } as unknown as RunRecord['snapshot'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

/** 端口替身：记录改派写入调用，可注入已启动步骤与 CAS 结果。 */
const portsOf = (options: {
  plans?: OrchestrationPlanRecord[];
  formation?: FormationSnapshot;
  runs?: RunRecord[];
  started?: string[];
  supersedeOk?: boolean;
} = {}): { ports: PlanDataPorts; calls: string[]; saved: OrchestrationPlanRecord[] } => {
  const calls: string[] = [];
  const saved: OrchestrationPlanRecord[] = [];
  const plans = options.plans ?? [planOf(2)];
  const started = new Set(options.started ?? []);
  const ports: PlanDataPorts = {
    activePlanOf: (workId) => plans.filter((plan) => plan.workId === workId).sort((l, r) => r.version - l.version)[0],
    plansOf: () => plans,
    formationOf: () => options.formation,
    runsOf: () => options.runs ?? [],
    artifactsOf: (runId) => (runId === 'run-1' ? [{ name: 'draft', digest: 'd1' }] : []),
    stepStartedOf: (_workId, stepId) => started.has(stepId),
    digestOf: (plan) => `digest:${plan.version}`,
    now: () => '2026-01-02T00:00:00.000Z',
    supersedePlan: () => {
      calls.push('supersede');
      return options.supersedeOk !== false;
    },
    saveNewPlan: (record) => {
      calls.push('save');
      saved.push(record);
    },
  };
  return { ports, calls, saved };
};

test('planActivity：按队形步骤给角色目标，计划版本按序输出', () => {
  const { ports } = portsOf({
    plans: [planOf(1), planOf(2)],
    formation: formationOf([
      formationStepOf('lead', 'writer', 0, 'PENDING', 'run-1'),
      formationStepOf('review', 'reader', 1, 'DONE'),
    ]),
    runs: [runOf('run-1', 'SUCCEEDED', 7, { formationId: 'formation-1', stepId: 'lead' })],
  });
  const result = createPlanDataService(ports).planActivity('work-1');
  assert.equal(result.workId, 'work-1');
  assert.deepEqual(result.roleGoals, [
    { roleId: 'writer', goal: '产出 lead-draft' },
    { roleId: 'reader', goal: '产出 verdict' },
  ]);
  assert.deepEqual(result.planVersions, [{ revision: 1 }, { revision: 2 }]);
  assert.deepEqual(result.observedResults, ['lead: PENDING', 'review: DONE']);
  assert.deepEqual(result.artifacts, [{ artifactId: 'run-1:draft', revision: 7 }]);
});

test('planActivity：没有队形时目标从计划步骤取，观察结果省略', () => {
  const { ports } = portsOf({ plans: [planOf(2)] });
  const result = createPlanDataService(ports).planActivity('work-1');
  assert.deepEqual(result.roleGoals, [
    { roleId: 'writer', goal: '产出 lead-draft' },
    { roleId: 'reader', goal: '产出 verdict' },
  ]);
  assert.equal('observedResults' in result, false);
});

test('planSnapshot：修订号取活动计划 version，步骤状态按队形与 Run 推导', () => {
  const { ports } = portsOf({
    formation: formationOf([formationStepOf('lead', 'writer', 0, 'PENDING', 'run-1')]),
    runs: [runOf('run-1', 'RUNNING', 3)],
  });
  const result = createPlanDataService(ports).planSnapshot('work-1');
  assert.equal(result.plan.planId, 'plan-1');
  assert.equal(result.plan.revision, 2);
  assert.equal(result.expectedPlanRevision, 2);
  assert.deepEqual(result.plan.steps, [
    { stepId: 'lead', roleId: 'writer' },
    { stepId: 'review', roleId: 'reader' },
  ]);
  assert.equal(result.stepStates['lead'], 'running');
  assert.equal(result.stepStates['review'], 'not-started');
});

test('planSnapshot：没有活动计划抛 ORCHESTRATION_PLAN_NOT_FOUND', () => {
  const { ports } = portsOf({ plans: [] });
  const service = createPlanDataService(ports);
  assert.throws(
    () => service.planSnapshot('work-1'),
    (error: unknown) => error instanceof PlatformError && error.code === 'ORCHESTRATION_PLAN_NOT_FOUND',
  );
});

test('reassign：成功时先置旧版本再落新版本各一次，返回 ok: true', () => {
  const { ports, calls, saved } = portsOf();
  const outcome = createPlanDataService(ports).reassign('work-1', {
    changes: [{ stepId: 'lead', toRoleId: 'editor' }],
    expectedPlanRevision: 2,
  });
  assert.ok(outcome.ok);
  assert.deepEqual(calls, ['supersede', 'save']);
  assert.equal(saved.length, 1);
  assert.equal(outcome.affectedSteps.includes('lead'), true);
  assert.equal(outcome.newPlanRevision, 3);
  assert.equal(saved[0]?.version, 3);
  assert.equal(saved[0]?.digest, 'digest:3');
  assert.equal(saved[0]?.createdAt, '2026-01-02T00:00:00.000Z');
});

test('reassign：修订号不符拒改 PLAN_REVISION_CONFLICT 且零写入', () => {
  const { ports, calls } = portsOf();
  const outcome = createPlanDataService(ports).reassign('work-1', {
    changes: [{ stepId: 'lead', toRoleId: 'editor' }],
    expectedPlanRevision: 1,
  });
  assert.deepEqual(outcome, { ok: false, code: 'PLAN_REVISION_CONFLICT' });
  assert.deepEqual(calls, []);
});

test('reassign：引用计划外步骤拒改 STEP_NOT_FOUND 且零写入', () => {
  const { ports, calls } = portsOf();
  const outcome = createPlanDataService(ports).reassign('work-1', {
    changes: [{ stepId: 'no-such-step', toRoleId: 'editor' }],
    expectedPlanRevision: 2,
  });
  assert.deepEqual(outcome, { ok: false, code: 'STEP_NOT_FOUND' });
  assert.deepEqual(calls, []);
});

test('reassign：已启动步骤拒改 STEP_ALREADY_STARTED 并列出 untouched', () => {
  const { ports, calls } = portsOf({ started: ['review'] });
  const outcome = createPlanDataService(ports).reassign('work-1', {
    changes: [{ stepId: 'lead', toRoleId: 'editor' }, { stepId: 'review', toRoleId: 'editor' }],
    expectedPlanRevision: 2,
  });
  assert.equal(outcome.ok, false);
  assert.equal((outcome as Extract<typeof outcome, { ok: false }>).code, 'STEP_ALREADY_STARTED');
  assert.deepEqual((outcome as Extract<typeof outcome, { ok: false }>).untouchedSteps, ['review']);
  assert.deepEqual(calls, []);
});

test('reassign：CAS 置旧版本失败时返回 ok:false 且零写入', () => {
  const { ports, calls, saved } = portsOf({ supersedeOk: false });
  const outcome = createPlanDataService(ports).reassign('work-1', {
    changes: [{ stepId: 'lead', toRoleId: 'editor' }],
    expectedPlanRevision: 2,
  });
  assert.deepEqual(outcome, { ok: false, code: 'PLAN_REVISION_CONFLICT' });
  assert.deepEqual(calls, ['supersede']);
  assert.equal(saved.length, 0);
});

test('reassign：改动清单为空时拒改 REASSIGN_INPUT_INVALID 且零写入', () => {
  const { ports, calls, saved } = portsOf();
  const outcome = createPlanDataService(ports).reassign('work-1', {
    changes: [],
    expectedPlanRevision: 2,
  });
  assert.deepEqual(outcome, { ok: false, code: 'REASSIGN_INPUT_INVALID' });
  assert.deepEqual(calls, []);
  assert.equal(saved.length, 0);
});

test('reassign：改动与现状相同（无生效改动）时成功但零写入', () => {
  const { ports, calls, saved } = portsOf();
  const outcome = createPlanDataService(ports).reassign('work-1', {
    changes: [{ stepId: 'lead', toRoleId: 'writer' }],
    expectedPlanRevision: 2,
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(calls, []);
  assert.equal(saved.length, 0);
  assert.equal((outcome as Extract<typeof outcome, { ok: true }>).newPlanRevision, 2);
  assert.deepEqual((outcome as Extract<typeof outcome, { ok: true }>).affectedSteps, []);
});

test('planSnapshot：队形 planVersion 与活动计划 version 不同也按 stepId 对齐', () => {
  const formation = formationOf([formationStepOf('lead', 'writer', 0, 'PENDING', 'run-1')]);
  // 队形停在 planVersion 2，活动计划已是 version 3。
  const { ports } = portsOf({ plans: [planOf(3)], formation, runs: [runOf('run-1', 'RUNNING', 3)] });
  const result = createPlanDataService(ports).planSnapshot('work-1');
  assert.equal(result.plan.revision, 3);
  assert.equal(result.stepStates['lead'], 'running');
  assert.equal(result.stepStates['review'], 'not-started');
});

/** 带冻结角色上下文的 edc.build 计划文档：供材/执行分列与 budget 随冻结绑定（经 PC 能力守卫生成）。 */
const frozenDocument = (version = 2): string => {
  const base = {
    schema: 'dsh.orchestration-plan/1',
    planId: 'plan-edc',
    version,
    parentVersion: version - 1,
    scenarioId: 'edc.build',
    predicateRegistryRevision: 'control-generated/1',
    steps: [
      { stepId: 'lead', roleId: 'clinical.dbd', dependsOn: [], inputs: [], outputs: ['lead-draft'],
        alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: ['p-lead'] },
        budget: { tokens: 1000, durationMs: 60000 }, started: false },
      { stepId: 'review', roleId: 'clinical.qc', dependsOn: ['lead'], inputs: ['lead-draft'], outputs: ['verdict'],
        alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: ['p-review'] },
        budget: { tokens: 1000, durationMs: 60000 }, started: false },
    ],
    budget: { maxSteps: 16, maxTokens: 100000, maxDurationMs: 600000, maxRetries: 1, maxConcurrency: 4 },
  };
  const frozenRoleContext = createFrozenRoleContextStrict({
    scenarioId: 'edc.build',
    scenarioDigest: 'b'.repeat(64),
    supplierRoles: ['edc-builder'],
    executionRoles: ['clinical.dbd', 'clinical.qc'],
    planWithoutContext: base as unknown as Record<string, unknown>,
  });
  return JSON.stringify({ ...base, frozenRoleContext });
};

const frozenPlanOf = (version = 2, document = frozenDocument(version)): OrchestrationPlanRecord => ({
  ...planOf(version),
  planId: 'plan-edc',
  scenarioId: 'edc.build',
  document,
});

test('reassign：冻结计划先校原再按真实改派版重绑，供材不变、执行清单随步骤更新', () => {
  const { ports, calls, saved } = portsOf({ plans: [frozenPlanOf(2)] });
  const before = frozenRoleContextOf(parseFrozenPlanStrict(JSON.parse(frozenDocument(2))));
  const outcome = createPlanDataService(ports).reassign('work-1', {
    changes: [{ stepId: 'review', toRoleId: 'clinical.dm' }],
    expectedPlanRevision: 2,
  });
  assert.ok(outcome.ok);
  assert.deepEqual(calls, ['supersede', 'save']);
  assert.equal(saved.length, 1);
  const savedDoc = parseFrozenPlanStrict(JSON.parse(saved[0]!.document));
  assert.equal(savedDoc.version, 3);
  assert.equal(savedDoc.parentVersion, 2);
  assert.equal(savedDoc.steps[1]?.roleId, 'clinical.dm');
  const after = frozenRoleContextOf(savedDoc);
  assert.ok(before && after);
  assert.deepEqual(after.supplierRoles, ['edc-builder']);
  assert.deepEqual(after.executionRoles, ['clinical.dbd', 'clinical.dm']);
  assert.equal(after.scenarioDigest, before.scenarioDigest);
  assert.notEqual(after.bindingDigest, before.bindingDigest);
  assert.equal(saved[0]?.digest, 'digest:3');
});

test('reassign：改派到供材角色拒改 REASSIGN_INPUT_INVALID 零写入', () => {
  for (const toRoleId of ['edc-builder', 'clinical.edc-builder']) {
    const { ports, calls, saved } = portsOf({ plans: [frozenPlanOf(2)] });
    const outcome = createPlanDataService(ports).reassign('work-1', {
      changes: [{ stepId: 'review', toRoleId }],
      expectedPlanRevision: 2,
    });
    assert.deepEqual(outcome, { ok: false, code: 'REASSIGN_INPUT_INVALID' });
    assert.deepEqual(calls, []);
    assert.equal(saved.length, 0);
  }
});

test('reassign：冻结文档被篡改抛 PlatformError，不吞成 STEP_NOT_FOUND', () => {
  const tampered = JSON.parse(frozenDocument(2));
  tampered.frozenRoleContext.bindingDigest = '0'.repeat(64);
  const { ports, calls, saved } = portsOf({ plans: [frozenPlanOf(2, JSON.stringify(tampered))] });
  assert.throws(
    () => createPlanDataService(ports).reassign('work-1', {
      changes: [{ stepId: 'review', toRoleId: 'clinical.dm' }],
      expectedPlanRevision: 2,
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ORCHESTRATION_PLAN_INVALID',
  );
  assert.deepEqual(calls, []);
  assert.equal(saved.length, 0);
});

test('reassign：冻结声明为 null 严验拒；旧无冻结计划保持原宽松合同', () => {
  const nullContext = JSON.parse(frozenDocument(2));
  nullContext.frozenRoleContext = null;
  const { ports, calls } = portsOf({ plans: [frozenPlanOf(2, JSON.stringify(nullContext))] });
  assert.throws(
    () => createPlanDataService(ports).reassign('work-1', {
      changes: [{ stepId: 'review', toRoleId: 'clinical.dm' }],
      expectedPlanRevision: 2,
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ORCHESTRATION_PLAN_INVALID',
  );
  assert.deepEqual(calls, []);
  // 旧夹具（predicateIds 空 / step budget 缺省）仍可改派，派生文档不带冻结键。
  const legacy = portsOf();
  const outcome = createPlanDataService(legacy.ports).reassign('work-1', {
    changes: [{ stepId: 'lead', toRoleId: 'editor' }],
    expectedPlanRevision: 2,
  });
  assert.ok(outcome.ok);
  const savedDoc = JSON.parse(legacy.saved[0]!.document);
  assert.equal('frozenRoleContext' in savedDoc, false);
  assert.equal(savedDoc.steps[0].roleId, 'editor');
});

test('planSnapshot：冻结文档校验身份版本分列后投影，损坏与错版显式拒，旧无件延续原行为', () => {
  const { ports } = portsOf({ plans: [frozenPlanOf(2)] });
  const snapshot = createPlanDataService(ports).planSnapshot('work-1');
  assert.equal(snapshot.plan.planId, 'plan-edc');
  assert.equal(snapshot.plan.revision, 2);
  assert.deepEqual(snapshot.plan.steps, [
    { stepId: 'lead', roleId: 'clinical.dbd' },
    { stepId: 'review', roleId: 'clinical.qc' },
  ]);
  // 冻结文档版本与记录身份不符：PlatformError 拒。
  const { ports: mismatchPorts } = portsOf({ plans: [frozenPlanOf(3, frozenDocument(2))] });
  assert.throws(
    () => createPlanDataService(mismatchPorts).planSnapshot('work-1'),
    (error: unknown) => error instanceof PlatformError && error.code === 'ORCHESTRATION_PLAN_MISMATCH',
  );
  // 冻结件被篡改或声明为 null：严格拒，不静默空步骤。
  const mutateOf = [
    (doc: Record<string, unknown>) => {
      (doc.frozenRoleContext as Record<string, unknown>).bindingDigest = '0'.repeat(64);
    },
    (doc: Record<string, unknown>) => {
      doc.frozenRoleContext = null;
    },
  ];
  for (const mutate of mutateOf) {
    const tampered = JSON.parse(frozenDocument(2));
    mutate(tampered);
    const { ports: tamperedPorts } = portsOf({ plans: [frozenPlanOf(2, JSON.stringify(tampered))] });
    assert.throws(
      () => createPlanDataService(tamperedPorts).planSnapshot('work-1'),
      (error: unknown) => error instanceof PlatformError && error.code === 'ORCHESTRATION_PLAN_INVALID',
    );
  }
  // 旧无冻结文档保持原行为：损坏按无步骤静默、版本不做额外核对。
  const { ports: legacyCorrupt } = portsOf({ plans: [{ ...planOf(2), document: '{broken' }] });
  assert.deepEqual(createPlanDataService(legacyCorrupt).planSnapshot('work-1').plan.steps, []);
  const { ports: legacyVersion } = portsOf({ plans: [planOf(3)] });
  assert.deepEqual(createPlanDataService(legacyVersion).planSnapshot('work-1').plan.steps, [
    { stepId: 'lead', roleId: 'writer' },
    { stepId: 'review', roleId: 'reader' },
  ]);
});
