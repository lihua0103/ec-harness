/** 认领时 attempts 落库的用例：真实 sqlite 临时库配真实存储端口（只有步骤 Run 的创建与派发是
 *  内存假实现），验证建队形初值、一次认领后库内取值，以及失败步骤不再进就绪集时的取值。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FormationScenarioInput, OrchestrationPlan, PlanStep } from '@ec-clinical/platform-runtime';
import { PlatformStore } from '../src/store.js';
import type { FormationHandoffRecord, FormationStepPatch, FormationStepRecord } from '../src/formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import {
  launchReadySteps, onStepRunTerminal, startFormation,
  type FormationExecutorPorts, type StepRunRequest, type StepRunResult,
} from '../src/formation-executor/formation-executor.js';

const FORMATION_ID = 'formation.attempts';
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
  planId: 'plan.attempts',
  version: 1,
  scenarioId: 'scenario.attempts',
  predicateRegistryRevision: 'predicates.1',
  steps: [planStep('draft', 'role.lead', []), planStep('review', 'role.review', ['draft'])],
  budget: { maxSteps: 10, maxTokens: 10000, maxDurationMs: 60000, maxRetries: 1, maxConcurrency: 2 },
};

const SCENARIO: FormationScenarioInput = { scenarioId: 'scenario.attempts', maxConcurrency: 2, degradable: {} };

/** 用真实存储装配端口：落库全部走 PlatformStore，只有建 Run 与派发是假实现。 */
const portsOf = (
  store: PlatformStore, results: Map<string, StepRunResult>,
): FormationExecutorPorts => ({
  formationInsert(formation, steps): void {
    store.formationInsert(formation, steps);
  },
  formationGet(formationId) {
    return store.formationGet(formationId);
  },
  formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean {
    return store.formationStepUpdate(formationId, stepId, patch);
  },
  formationHandoffAppend(handoff: FormationHandoffRecord): void {
    store.formationHandoffAppend(handoff);
  },
  formationAttemptInsert(record: FormationStepAttemptRecord): void {
    store.formationAttemptInsert(record);
  },
  formationAttemptSettle(
    formationId: string, stepId: string, attempt: number,
    outcome: FormationAttemptOutcome, settledAt: string,
  ): boolean {
    return store.formationAttemptSettle(formationId, stepId, attempt, outcome, settledAt);
  },
  formationAttemptByRun(runId: string): FormationStepAttemptRecord | undefined {
    return store.formationAttemptByRun(runId);
  },
  scenarioOf(scenarioId: string): FormationScenarioInput | undefined {
    return scenarioId === SCENARIO.scenarioId ? SCENARIO : undefined;
  },
  createStepRun(request: StepRunRequest): string {
    return `${request.formationId}:${request.stepId}:${request.attempt}`;
  },
  async dispatchStepRun(): Promise<void> {},
  runResultOf(runId: string): StepRunResult | undefined {
    return results.get(runId);
  },
  now(): string {
    return AT;
  },
});

/** 在临时库上建队形，返回库、端口与可控结局表；调用方负责关闭与清理。 */
const seeded = (): {
  store: PlatformStore;
  root: string;
  ports: FormationExecutorPorts;
  results: Map<string, StepRunResult>;
} => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-attempts-'));
  const store = new PlatformStore(join(root, 'control.sqlite'));
  const results = new Map<string, StepRunResult>();
  const ports = portsOf(store, results);
  startFormation(ports, {
    formationId: FORMATION_ID,
    workId: 'work.attempts',
    plan: PLAN,
    formationKind: 'single-direct',
    initiator: { actorId: 'operator.attempts', kind: 'operator' },
  });
  return { store, root, ports, results };
};

/** 从库里读回指定步骤行；步骤必须存在。 */
const storedStep = (store: PlatformStore, stepId: string): FormationStepRecord => {
  const step = store.formationGet(FORMATION_ID)?.steps.find((item) => item.stepId === stepId);
  assert.ok(step !== undefined, `步骤 ${stepId} 必须存在`);
  return step;
};

test('建队形后 formation_steps.attempts 初值为 0', () => {
  const { store, root } = seeded();
  try {
    assert.equal(storedStep(store, 'draft').attempts, 0);
    assert.equal(storedStep(store, 'review').attempts, 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('一次认领后库里的 attempts 递增到 1', () => {
  const { store, root, ports } = seeded();
  try {
    assert.deepEqual(launchReadySteps(ports, FORMATION_ID), [`${FORMATION_ID}:draft:1`]);
    const draft = storedStep(store, 'draft');
    assert.equal(draft.state, 'RUNNING');
    assert.equal(draft.activeRunId, `${FORMATION_ID}:draft:1`);
    assert.equal(draft.attempts, 1);
    // 依赖未满足的步骤保持初值。
    assert.equal(storedStep(store, 'review').attempts, 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('失败后不再被放行认领，库里的 attempts 停在 1', () => {
  const { store, root, ports, results } = seeded();
  try {
    const [firstRun] = launchReadySteps(ports, FORMATION_ID);
    assert.ok(firstRun !== undefined);
    results.set(firstRun, { outcome: 'FAILED' });
    assert.equal(onStepRunTerminal(ports, firstRun), 'SETTLED');
    assert.equal(storedStep(store, 'draft').state, 'FAILED');
    assert.equal(storedStep(store, 'draft').attempts, 1);

    // 依据：就绪集只挑 PENDING 步骤（runtime readySteps 的 state 过滤），FAILED 步骤不进就绪集，
    // 因此这条路径不会产生第二次认领，库里的 attempts 保持 1。
    assert.deepEqual(launchReadySteps(ports, FORMATION_ID), []);
    assert.equal(storedStep(store, 'draft').attempts, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
