/** I-26 r1 AC05-A：队形计划回执 planDigest 测试（非 PG、内存 deps、真实 createFormationService）。
 *  覆盖：正常回执（start/get 同源）、缺计划行旧兼容、跨 Work 不披露、保守回退取实际接受模板摘要、
 *  错版/篡改/空摘要不披露、原 formationId/planId/planVersion 链不变、回退审计不早于成功校验。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { OrchestrationPlan } from '@ec-clinical/platform-runtime';
import type { Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import type {
  FormationHandoffRecord, FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';
import {
  createFormationService, PLAN_REPAIR_LIMIT, type FormationServiceDeps,
} from '../src/formation-executor/formation-service.js';
import type { StepRunRequest } from '../src/formation-executor/formation-executor.js';
import { planDigestOf } from '../src/orchestration-plan-digest.js';
import { formationScenarioInput, planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { SCENARIOS_V1 } from '../src/scenarios/templates.v1.js';

const FORMATION_ID = 'form.receipt';
const WORK_ID = 'work.receipt';
const AT = '2026-12-25T00:00:00.000Z';
const PRINCIPAL: Principal = { actorId: 'operator.receipt', kind: 'operator' };
const SCENARIO_ID = 'dvp.produce';

/** 内存库：队形快照、计划行、审计流水与 Run 台账（仅本测试用）。 */
interface FakeStore {
  formations: Map<string, FormationSnapshot>;
  attempts: FormationStepAttemptRecord[];
  handoffs: FormationHandoffRecord[];
  runs: Map<string, { request: StepRunRequest; dispatched: boolean }>;
  plans: Map<string, OrchestrationPlanRecord>;
  audits: Array<{ actorId: string; action: string; target: string; details: Record<string, unknown> }>;
}

const createStore = (): FakeStore => ({
  formations: new Map(),
  attempts: [],
  handoffs: [],
  runs: new Map(),
  plans: new Map(),
  audits: [],
});

/** 把步骤补丁落到内存步骤行（与 formation-store 增量补丁同形）。 */
const patchedStep = (current: FormationStepRecord, patch: FormationStepPatch): FormationStepRecord => ({
  ...current,
  ...(patch.state !== undefined ? { state: patch.state } : {}),
  ...(patch.activeRunId !== undefined ? { activeRunId: patch.activeRunId ?? undefined } : {}),
  ...(patch.outputRevision !== undefined ? { outputRevision: patch.outputRevision } : {}),
  ...(patch.inputRevision !== undefined ? { inputRevision: patch.inputRevision } : {}),
  ...(patch.degradedTo !== undefined ? { degradedTo: patch.degradedTo } : {}),
  ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
  updatedAt: patch.updatedAt,
});

const scenarioOf = () => {
  const scenario = SCENARIOS_V1.find((item) => item.id === SCENARIO_ID);
  assert.ok(scenario !== undefined, `内置场景 ${SCENARIO_ID} 必须存在`);
  return scenario;
};

/** 装配真实 createFormationService 的内存 deps（镜像 a01-formation-audit 的端口形状）。 */
const buildService = (store: FakeStore) => {
  const scenario = scenarioOf();
  const deps = {
    enabled: (): boolean => true,
    now: (): string => AT,
    audit: (actorId: string, action: string, target: string, details: Record<string, unknown>): void => {
      store.audits.push({ actorId, action, target, details });
    },
    formationLatestByWork: (workId: string): FormationSnapshot | undefined =>
      [...store.formations.values()].reverse().find((item) => item.formation.workId === workId),
    formationListActive: (): FormationSnapshot[] =>
      [...store.formations.values()].filter((item) => item.formation.state === 'ACTIVE'),
    formationGet: (formationId: string): FormationSnapshot | undefined => store.formations.get(formationId),
    formationInsert: (formation: FormationRecord, steps: readonly FormationStepRecord[]): void => {
      store.formations.set(formation.formationId, {
        formation,
        steps: steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn] })),
      });
    },
    formationStepUpdate: (formationId: string, stepId: string, patch: FormationStepPatch): boolean => {
      const snapshot = store.formations.get(formationId);
      const index = snapshot?.steps.findIndex((step) => step.stepId === stepId) ?? -1;
      const current = snapshot?.steps[index];
      if (snapshot === undefined || index < 0 || current === undefined) return false;
      snapshot.steps[index] = patchedStep(current, patch);
      return true;
    },
    formationHandoffAppend: (handoff: FormationHandoffRecord): void => { store.handoffs.push(handoff); },
    formationAttemptInsert: (record: FormationStepAttemptRecord): void => { store.attempts.push(record); },
    formationAttemptSettle: (
      formationId: string,
      stepId: string,
      attempt: number,
      outcome: FormationAttemptOutcome,
      settledAt: string,
    ): boolean => {
      const target = store.attempts.find((item) => item.formationId === formationId && item.stepId === stepId
        && item.attempt === attempt && item.outcome === null);
      if (target === undefined) return false;
      target.outcome = outcome;
      target.settledAt = settledAt;
      return true;
    },
    formationAttemptByRun: (runId: string): FormationStepAttemptRecord | undefined =>
      store.attempts.find((item) => item.runId === runId),
    scenarioOf: (scenarioId: string, plan: OrchestrationPlan) =>
      (scenarioId === scenario.id ? formationScenarioInput(scenario, plan) : undefined),
    scenarioById: (id: string) => (id === scenario.id ? scenario : undefined),
    defaultScenarioIdOf: (): string | undefined => undefined,
    activeRunForWork: (): undefined => undefined,
    orchestrationPlanGet: (planId: string, version: number): OrchestrationPlanRecord | undefined =>
      store.plans.get(`${planId}@${String(version)}`),
    orchestrationPlanInsert: (record: OrchestrationPlanRecord): void => {
      store.plans.set(`${record.planId}@${String(record.version)}`, record);
    },
    roleExists: (): boolean => true,
    usageTokensForWork: (): undefined => undefined,
    runBindingPending: (): boolean => false,
    createStepRun: (request: StepRunRequest): string => {
      const runId = `${request.formationId}:${request.stepId}:${String(request.attempt)}`;
      store.runs.set(runId, { request, dispatched: false });
      return runId;
    },
    dispatchStepRun: async (runId: string): Promise<void> => {
      const run = store.runs.get(runId);
      if (run !== undefined) run.dispatched = true;
    },
    runResultOf: (): undefined => undefined,
  };
  const service = createFormationService(deps as unknown as FormationServiceDeps);
  return { store, service, scenario };
};

/** 基于场景合法模板构造循环依赖的非法计划（触发 ORC-01/ORC-12 拒绝与回退）。 */
const cyclicPlan = (scenario: ReturnType<typeof scenarioOf>): OrchestrationPlan => {
  const valid = planFromScenario({ scenario, planId: 'plan.rejected', version: 1 });
  assert.ok(valid.steps.length >= 2, '保守模板至少两步才可构造环');
  const [first, second] = valid.steps;
  return {
    ...valid,
    steps: valid.steps.map((step) => {
      if (step.stepId === first.stepId) return { ...step, dependsOn: [second.stepId] };
      if (step.stepId === second.stepId) return { ...step, dependsOn: [first.stepId] };
      return step;
    }),
  };
};

test('AC05-A：start/get 回执带真实已接受 planDigest，原 formationId/planId/planVersion 链不变', () => {
  const store = createStore();
  const { service } = buildService(store);
  const started = service.start(WORK_ID, { scenarioId: SCENARIO_ID, formationId: FORMATION_ID }, PRINCIPAL);
  const planId = `plan-${FORMATION_ID}`;
  const record = store.plans.get(`${planId}@1`);
  assert.ok(record !== undefined, 'start 必须落已接受计划行');
  assert.equal(started.planDigest, record.digest);
  assert.equal(
    started.planDigest,
    planDigestOf(planFromScenario({ scenario: scenarioOf(), planId, version: 1 })),
    '回执摘要应等于实际接受计划的规范摘要',
  );
  assert.equal(started.formationId, FORMATION_ID);
  assert.equal(started.planId, planId);
  assert.equal(started.planVersion, 1);
  const got = service.get(WORK_ID);
  assert.equal(got.planDigest, record.digest, 'get 与 start 同源');
  assert.equal(got.formationId, FORMATION_ID);
  assert.equal(got.planId, planId);
  assert.equal(got.planVersion, 1);
});

test('AC05-A：计划行缺失时回执不带 planDigest（旧无行兼容，不伪造、不宣称）', () => {
  const store = createStore();
  const { service } = buildService(store);
  service.start(WORK_ID, { scenarioId: SCENARIO_ID, formationId: FORMATION_ID }, PRINCIPAL);
  store.plans.clear();
  const got = service.get(WORK_ID);
  assert.equal(got.planDigest, undefined);
  assert.equal('planDigest' in got, false);
  assert.equal(got.formationId, FORMATION_ID);
  assert.equal(got.planId, `plan-${FORMATION_ID}`);
});

test('AC05-A：同 planId@version 记录归属别的 Work 时不披露摘要', () => {
  const store = createStore();
  const { service } = buildService(store);
  service.start(WORK_ID, { scenarioId: SCENARIO_ID, formationId: FORMATION_ID }, PRINCIPAL);
  const key = `plan-${FORMATION_ID}@1`;
  const record = store.plans.get(key);
  assert.ok(record !== undefined);
  store.plans.set(key, { ...record, workId: 'work.other' });
  const got = service.get(WORK_ID);
  assert.equal(got.planDigest, undefined);
  assert.equal('planDigest' in got, false);
});

test('AC05-A：保守回退回执取实际接受模板摘要，不是被拒提案摘要；回退审计不早于成功校验', () => {
  const store = createStore();
  const { service, scenario } = buildService(store);
  const rejected = cyclicPlan(scenario);
  assert.throws(
    () => service.start(WORK_ID, { plan: rejected, planAttempt: PLAN_REPAIR_LIMIT - 1 }, PRINCIPAL),
    (error: unknown) => error instanceof PlatformError && error.code === 'ORCHESTRATION_PLAN_REPAIR_REQUIRED',
  );
  assert.equal(
    store.audits.some((item) => item.action === 'FORMATION_PLAN_FALLBACK_CONSERVATIVE'),
    false,
    '修复机会未用尽时不得声称已回退成功',
  );
  const view = service.start(WORK_ID, { plan: rejected, planAttempt: PLAN_REPAIR_LIMIT }, PRINCIPAL);
  assert.ok(view.formationId !== undefined, '原 formationId 链必须保留');
  const fallbackPlanId = `plan-${view.formationId}`;
  const expected = planDigestOf(planFromScenario({ scenario, planId: fallbackPlanId, version: 1 }));
  assert.notEqual(expected, planDigestOf(rejected), '被拒提案摘要不得被当成接受摘要');
  assert.equal(view.planId, fallbackPlanId);
  assert.equal(view.planVersion, 1);
  assert.equal(view.planDigest, expected);
  const record = store.plans.get(`${fallbackPlanId}@1`);
  assert.ok(record !== undefined);
  assert.equal(record.digest, expected);
  const fallbackIndex = store.audits.findIndex((item) => item.action === 'FORMATION_PLAN_FALLBACK_CONSERVATIVE');
  const startedIndex = store.audits.findIndex((item) => item.action === 'FORMATION_STARTED');
  assert.equal(fallbackIndex >= 0, true, '回退成功须留审计');
  assert.equal(fallbackIndex < startedIndex, true, '回退审计在队形启动审计之前');
  assert.equal(service.get(WORK_ID).planDigest, expected);
});

test('AC05-A：持久记录版本/场景身份不符或摘要为空时不披露摘要（错版/篡改不泄露）', () => {
  const store = createStore();
  const { service } = buildService(store);
  service.start(WORK_ID, { scenarioId: SCENARIO_ID, formationId: FORMATION_ID }, PRINCIPAL);
  const key = `plan-${FORMATION_ID}@1`;
  const record = store.plans.get(key);
  assert.ok(record !== undefined);
  store.plans.set(key, { ...record, version: 2 });
  assert.equal(service.get(WORK_ID).planDigest, undefined);
  store.plans.set(key, { ...record, scenarioId: 'scenario.tampered' });
  assert.equal(service.get(WORK_ID).planDigest, undefined);
  store.plans.set(key, { ...record, digest: '' });
  assert.equal(service.get(WORK_ID).planDigest, undefined);
  store.plans.set(key, { ...record, planId: 'plan.other' });
  assert.equal(service.get(WORK_ID).planDigest, undefined);
});
