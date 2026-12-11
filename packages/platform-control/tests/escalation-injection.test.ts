/** 建队形时注入升级级别的测试：级别按步骤号随步骤行落库，缺省与未知步骤号都不影响既有行为。
 *  端口是内存假实现，不落真库。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type {
  FormationScenarioInput, OrchestrationPlan, PlanStep,
} from '@ec-clinical/platform-runtime';
import type {
  FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import {
  startFormation, type FormationExecutorPorts, type StepRunRequest,
} from '../src/formation-executor/formation-executor.js';
import {
  createFormationService, type FormationServiceDeps,
} from '../src/formation-executor/formation-service.js';
import type { Principal } from '../src/policy.js';
import type { Scenario } from '../src/scenarios/scenario-schema.js';

const FORMATION_ID = 'formation.injection';
const AT = '2026-12-10T00:00:00.000Z';

/** 构造计划步骤：只填执行用得上的字段，其余取最小合法形状。 */
const planStep = (stepId: string, roleId: string, dependsOn: readonly string[]): PlanStep => ({
  stepId,
  roleId,
  dependsOn,
  inputs: [],
  outputs: [],
  alternativeTools: [],
  evidenceRefs: [],
  doneWhen: { predicateIds: [`predicate.${stepId}`] },
  budget: { tokens: 100, durationMs: 1000 },
  started: false,
});

/** 两步最小计划：draft 起草 → review 复核。 */
const PLAN: OrchestrationPlan = {
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan.injection',
  version: 1,
  scenarioId: 'scenario.injection',
  predicateRegistryRevision: 'predicates.1',
  steps: [planStep('draft', 'role.lead', []), planStep('review', 'role.review', ['draft'])],
  budget: { maxSteps: 10, maxTokens: 10000, maxDurationMs: 60000, maxRetries: 1, maxConcurrency: 2 },
};

const SCENARIO: FormationScenarioInput = { scenarioId: 'scenario.injection', maxConcurrency: 2, degradable: {} };

/** 内存假端口：只实现建队形路径用到的方法。 */
const createPorts = (): { ports: FormationExecutorPorts; snapshots: Map<string, FormationSnapshot> } => {
  const snapshots = new Map<string, FormationSnapshot>();
  const ports: FormationExecutorPorts = {
    formationInsert(formation: FormationRecord, steps: readonly FormationStepRecord[]): void {
      snapshots.set(formation.formationId, {
        formation,
        steps: steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn] })),
      });
    },
    formationGet(formationId: string): FormationSnapshot | undefined {
      return snapshots.get(formationId);
    },
    formationStepUpdate(_formationId: string, _stepId: string, _patch: FormationStepPatch): boolean {
      return true;
    },
    formationHandoffAppend(): void {},
    formationAttemptInsert(_record: FormationStepAttemptRecord): void {},
    formationAttemptSettle(
      _formationId: string, _stepId: string, _attempt: number,
      _outcome: FormationAttemptOutcome, _settledAt: string,
    ): boolean {
      return false;
    },
    formationAttemptByRun(): FormationStepAttemptRecord | undefined {
      return undefined;
    },
    scenarioOf(scenarioId: string): FormationScenarioInput | undefined {
      return scenarioId === SCENARIO.scenarioId ? SCENARIO : undefined;
    },
    createStepRun(request: StepRunRequest): string {
      return `${request.formationId}:${request.stepId}:${request.attempt}`;
    },
    async dispatchStepRun(): Promise<void> {},
    runResultOf(): undefined {
      return undefined;
    },
    now(): string {
      return AT;
    },
  };
  return { ports, snapshots };
};

/** 建队形并取回落库的步骤行；级别按用例给。 */
const seeded = (escalationLevels?: Readonly<Record<string, string>>): FormationStepRecord[] => {
  const { ports, snapshots } = createPorts();
  startFormation(ports, {
    formationId: FORMATION_ID,
    workId: 'work.injection',
    plan: PLAN,
    formationKind: 'single-direct',
    initiator: { actorId: 'operator.injection', kind: 'operator' },
    ...(escalationLevels !== undefined ? { escalationLevels } : {}),
  });
  const snapshot = snapshots.get(FORMATION_ID);
  assert.ok(snapshot !== undefined, '队形必须已落库');
  return snapshot.steps;
};

/** 取指定步骤行；不存在即断言失败。 */
const stepRecordOf = (steps: readonly FormationStepRecord[], stepId: string): FormationStepRecord => {
  const step = steps.find((item) => item.stepId === stepId);
  assert.ok(step !== undefined, `步骤 ${stepId} 必须已落库`);
  return step;
};

test('注入 escalationLevels：指定步骤落库带级别，其他步骤无该键', () => {
  const steps = seeded({ draft: 'blocking' });
  assert.equal(steps.length, 2);
  assert.equal(stepRecordOf(steps, 'draft').escalationLevel, 'blocking');
  assert.equal('escalationLevel' in stepRecordOf(steps, 'review'), false);
});

test('不传 escalationLevels：所有步骤都无级别键（既有行为不变）', () => {
  const steps = seeded();
  assert.equal(steps.length, 2);
  for (const step of steps) {
    assert.equal('escalationLevel' in step, false);
  }
});

test('注入未知步骤号：不报错，该键不落库', () => {
  const steps = seeded({ 'step.unknown': 'blocking' });
  assert.equal(steps.length, 2);
  for (const step of steps) {
    assert.equal('escalationLevel' in step, false);
  }
});

/** 与 PLAN 同场景号的最小场景声明：单人直达、无合著结构。 */
const SCENARIO_DECLARATION: Scenario = {
  id: PLAN.scenarioId,
  apps: ['ec.injection'],
  inputArtifacts: ['unit_sheet'],
  deliverables: ['单元交付物'],
  defaultFormation: 'single-direct',
  requiredRoles: ['role.lead'],
  riskLevel: 'standard',
  verification: { status: 'pending' },
};

test('服务入口 start 透传 escalationLevels：指定步骤落库带级别，其他步骤无该键', () => {
  const { ports, snapshots } = createPorts();
  const audits: Array<{ action: string; details: Record<string, unknown> }> = [];
  const deps: FormationServiceDeps = {
    ...ports,
    runBindingPending(): boolean {
      return false;
    },
    formationLatestByWork(): FormationSnapshot | undefined {
      return undefined;
    },
    formationListActive(): FormationSnapshot[] {
      return [];
    },
    orchestrationPlanGet(): undefined {
      return undefined;
    },
    orchestrationPlanInsert(): void {},
    activeRunForWork(): undefined {
      return undefined;
    },
    scenarioById(scenarioId: string): Scenario | undefined {
      return scenarioId === SCENARIO_DECLARATION.id ? SCENARIO_DECLARATION : undefined;
    },
    defaultScenarioIdOf(): undefined {
      return undefined;
    },
    audit(_actorId: string, action: string, _target: string, details: Record<string, unknown>): void {
      audits.push({ action, details });
    },
    enabled(): boolean {
      return true;
    },
  };
  const principal: Principal = { actorId: 'operator.injection', kind: 'operator' };

  createFormationService(deps).start(
    'work.injection',
    { plan: PLAN, formationId: FORMATION_ID, escalationLevels: { draft: 'blocking' } },
    principal,
  );

  const snapshot = snapshots.get(FORMATION_ID);
  assert.ok(snapshot !== undefined, '队形必须已落库');
  assert.equal(stepRecordOf(snapshot.steps, 'draft').escalationLevel, 'blocking');
  assert.equal('escalationLevel' in stepRecordOf(snapshot.steps, 'review'), false);
  const startedAudit = audits.find((item) => item.action === 'FORMATION_STARTED');
  assert.ok(startedAudit !== undefined, '必须留 FORMATION_STARTED 审计');
  assert.deepEqual(startedAudit.details.escalationLevels, { draft: 'blocking' });
});
