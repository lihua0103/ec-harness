/** NFR-09 / NFR-13 接线用例：
 *  - NFR-09：一次通过率高于 95% 或审阅时长低于 2 分钟的包在比例 0 下也自动入选；
 *    两个阈值都不达标的包不入选。
 *  - NFR-13：实际用量相对主路径基线超过 token 5 倍或耗时 3 倍即判耗尽（停派发 + 告警）；
 *    恰好等于上限不判；泵从用量账本读 token 合计并写进告警审计。
 *  库用内存 sqlite，队形端口为内存假实现。 */

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Formation, FormationStep, PlanBudget, SpotCheckPolicy } from '@ec-clinical/platform-runtime';
import { applyDecisionSchema } from '../src/decision-schema.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { applySpotCheckSchema } from '../src/autonomy/spot-check-schema.js';
import { decisionPackageInsert } from '../src/decision-package-store.js';
import {
  createSpotCheckService,
  type SpotCheckSampleResult,
} from '../src/autonomy/spot-check-service.js';
import { spotCheckGet, type SpotCheckRecord } from '../src/autonomy/spot-check-store.js';
import { decisionPackageCandidates } from '../src/autonomy/spot-check-candidates.js';
import {
  budgetExhausted,
  budgetExhaustionReason,
  type BudgetDegradeInput,
} from '../src/autonomy/budget-degrade-wiring.js';
import type {
  FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';
import type { FormationExecutorPorts, StepRunRequest } from '../src/formation-executor/formation-executor.js';
import {
  formationRecordOf, stepRecordsOf,
} from '../src/formation-executor/formation-mapping.js';
import { createFormationService, type FormationServiceDeps } from '../src/formation-executor/formation-service.js';
import type { Principal } from '../src/policy.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

// ---------- NFR-09：抽检自动入选阈值 ----------

/** 建内存库：决定包、审计与抽检表；调用方负责 close。 */
const memoryDb = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  applyDecisionSchema(db);
  applyAutonomySchema(db);
  applySpotCheckSchema(db);
  return db;
};

/** 插入一个已裁决的决定包；outcome 决定同场景一次通过率，createdAt/decidedAt 决定审阅时长。 */
const insertDecidedPackage = (
  db: PgConnection,
  packageId: string,
  patch: { outcome: 'approve' | 'reject'; createdAt: string; decidedAt: string },
): void => {
  const document = {
    packageId,
    status: 'DECIDED',
    createdAt: patch.createdAt,
    decision: { outcome: patch.outcome, actor: 'clinical.dm', note: 'ok', at: patch.decidedAt, level: 0 },
  };
  decisionPackageInsert(db, {
    packageId,
    runId: 'run-1',
    workId: 'work-1',
    scenarioId: 'scenario.a',
    subject: `subject-${packageId}`,
    status: 'DECIDED',
    level: 0,
    validUntil: at(7200),
    document: JSON.stringify(document),
    createdAt: patch.createdAt,
    updatedAt: patch.decidedAt,
  });
};

const zeroRatePolicy: SpotCheckPolicy = { rateByLevel: { A2: 0, A3: 0 }, seed: 'nfr09-seed' };

/** 比例 0 下采样一轮，返回结果与库内样本。 */
const sampleAtZeroRate = (db: PgConnection): { result: SpotCheckSampleResult; rows: SpotCheckRecord[] } => {
  const service = createSpotCheckService({
    db,
    policyOf: () => zeroRatePolicy,
    now: () => T0,
    audit: () => {},
  });
  const result = service.sample();
  const rows = (db.prepare('SELECT sample_id FROM spot_checks ORDER BY source_ref').all())
    .map((row) => spotCheckGet(db, String(row.sample_id))!);
  return { result, rows };
};

test('NFR-09：一次通过率高于 95% 的包在比例 0 下也自动入选', (t) => {
  const db = memoryDb(t);
  try {
    // 同场景 20 个已裁决包全部 approve → 一次通过率 1.0 > 0.95；审阅 10 分钟不触发时长阈值。
    for (let index = 1; index <= 20; index += 1) {
      insertDecidedPackage(db, `pkg-${index}`, {
        outcome: 'approve',
        createdAt: at(index),
        decidedAt: at(index + 600),
      });
    }
    // 适配器直接给出的非比例原因：高于 95% 记 HIGH_APPROVAL_RATE。
    assert.equal(
      decisionPackageCandidates(db, 50).refs.get('package:pkg-1')?.forcedReason,
      'HIGH_APPROVAL_RATE',
    );
    const { result, rows } = sampleAtZeroRate(db);
    assert.equal(result.sampled, 20);
    assert.equal(result.byReason.HIGH_APPROVAL_RATE, 20);
    assert.equal(rows.find((row) => row.sourceRef === 'pkg-1')?.reason, 'HIGH_APPROVAL_RATE');
  } finally {
    closeFixtureDb(db);
  }
});

test('NFR-09：中位审阅时长低于 2 分钟的包在比例 0 下也自动入选', (t) => {
  const db = memoryDb(t);
  try {
    // 一次通过率 0.5 不达 95%；审阅 60 秒 < 120 秒。
    insertDecidedPackage(db, 'pkg-1', { outcome: 'approve', createdAt: at(0), decidedAt: at(60) });
    insertDecidedPackage(db, 'pkg-2', { outcome: 'reject', createdAt: at(1), decidedAt: at(61) });
    // 60 秒 < 2 分钟：适配器直接给出 SHORT_REVIEW（NFR-09 两指标 OR：一次通过率高于 95% 或中位审阅时长低于 2 分钟，本包命中后者）。
    assert.equal(
      decisionPackageCandidates(db, 50).refs.get('package:pkg-1')?.forcedReason,
      'SHORT_REVIEW',
    );
    const { result, rows } = sampleAtZeroRate(db);
    assert.equal(result.sampled, 2);
    assert.equal(result.byReason.SHORT_REVIEW, 2);
    assert.equal(rows.find((row) => row.sourceRef === 'pkg-1')?.reason, 'SHORT_REVIEW');
  } finally {
    closeFixtureDb(db);
  }
});

test('NFR-09：通过率不高于 95% 且审阅时长不低于 2 分钟的包不自动入选', (t) => {
  const db = memoryDb(t);
  try {
    // 1 approve / 1 reject = 0.5 不高于 95%；审阅 10 分钟不低于 2 分钟。
    insertDecidedPackage(db, 'pkg-1', { outcome: 'approve', createdAt: at(0), decidedAt: at(600) });
    insertDecidedPackage(db, 'pkg-2', { outcome: 'reject', createdAt: at(1), decidedAt: at(601) });
    assert.equal(decisionPackageCandidates(db, 50).refs.get('package:pkg-1')?.forcedReason, undefined);
    const { result } = sampleAtZeroRate(db);
    assert.equal(result.sampled, 0);
  } finally {
    closeFixtureDb(db);
  }
});

// ---------- NFR-13：成本倍数判定与 token 账本 ----------

const PLAN_BUDGET: PlanBudget = {
  maxSteps: 10,
  maxTokens: 100_000,
  maxDurationMs: 600_000,
  maxRetries: 2,
  maxConcurrency: 2,
};

const stepOf = (stepId: string): FormationStep => ({
  stepId,
  roleId: `role.${stepId}`,
  kind: 'lead',
  dependsOn: [],
  state: 'PENDING',
  attempts: 0,
});

const formationOf = (steps: readonly FormationStep[]): Formation => ({
  scenarioId: 'scenario.nfr13',
  planId: 'plan.nfr13',
  planVersion: 1,
  maxConcurrency: 2,
  degradable: {},
  steps,
  degradations: [],
  resolutions: [],
  cancelRequested: false,
});

/** 主路径基线：计划各步骤声明预算之和（单步 1000 token / 60000ms）。 */
const BASELINE = { tokens: 1000, durationMs: 60_000 };

const budgetInputOf = (overrides: Partial<BudgetDegradeInput> = {}): BudgetDegradeInput => ({
  formation: formationOf([stepOf('lead')]),
  planBudget: PLAN_BUDGET,
  used: { steps: 0, tokens: 0, durationMs: 0 },
  baseline: BASELINE,
  ...overrides,
});

test('NFR-13：token 超过主路径基线 5 倍即判耗尽（停派发）', (t) => {
  const input = budgetInputOf({ used: { steps: 0, tokens: 5001, durationMs: 0 } });
  assert.equal(budgetExhausted(input), true);
  assert.equal(budgetExhaustionReason(input), 'MULTIPLIER');
});

test('NFR-13：耗时超过主路径基线 3 倍即判耗尽（停派发）', (t) => {
  const input = budgetInputOf({ used: { steps: 0, tokens: 0, durationMs: 180_001 } });
  assert.equal(budgetExhausted(input), true);
  assert.equal(budgetExhaustionReason(input), 'MULTIPLIER');
});

test('NFR-13：恰好 5 倍 token 与 3 倍耗时未超限则放行', (t) => {
  const input = budgetInputOf({ used: { steps: 0, tokens: 5000, durationMs: 180_000 } });
  assert.equal(budgetExhausted(input), false);
  assert.equal(budgetExhaustionReason(input), 'NONE');
});

/** 泵内端口的假实现：只保留用例要断言的部分。 */
interface UpdateCall {
  formationId: string;
  stepId: string;
  patch: FormationStepPatch;
}

interface AuditCall {
  actorId: string;
  action: string;
  target: string;
  details: Record<string, unknown>;
}

const FORMATION_ID = 'formation.nfr13';
const WORK_ID = 'work.nfr13';
const PRINCIPAL: Principal = { actorId: 'operator.nfr13', kind: 'operator' };

const createPorts = (): {
  ports: FormationExecutorPorts;
  snapshots: Map<string, FormationSnapshot>;
  updates: UpdateCall[];
  runs: StepRunRequest[];
} => {
  const snapshots = new Map<string, FormationSnapshot>();
  const updates: UpdateCall[] = [];
  const runs: StepRunRequest[] = [];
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
    formationStepUpdate(formationId: string, stepId: string, patch: FormationStepPatch): boolean {
      updates.push({ formationId, stepId, patch });
      const snapshot = snapshots.get(formationId);
      if (snapshot === undefined) return false;
      const index = snapshot.steps.findIndex((step) => step.stepId === stepId);
      const current = snapshot.steps[index];
      if (current === undefined) return false;
      snapshot.steps[index] = {
        ...current,
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.degradedTo !== undefined ? { degradedTo: patch.degradedTo } : {}),
        updatedAt: patch.updatedAt,
      };
      return true;
    },
    formationHandoffAppend(): void {},
    formationAttemptInsert(): void {},
    formationAttemptSettle(
      _formationId: string, _stepId: string, _attempt: number,
      _outcome: FormationAttemptOutcome, _settledAt: string,
    ): boolean {
      return false;
    },
    formationAttemptByRun(): FormationStepAttemptRecord | undefined {
      return undefined;
    },
    scenarioOf(): undefined {
      return undefined;
    },
    createStepRun(request: StepRunRequest): string {
      runs.push(request);
      return `${request.formationId}:${request.stepId}:${request.attempt}`;
    },
    async dispatchStepRun(): Promise<void> {},
    runResultOf(): undefined {
      return undefined;
    },
    now(): string {
      return T0;
    },
  };
  return { ports, snapshots, updates, runs };
};

/** 一份能过 parseOrchestrationPlan 的计划文档：单步声明预算 1000 token / 60000ms。 */
const planRecordOf = (): OrchestrationPlanRecord => ({
  workId: WORK_ID,
  planId: 'plan.nfr13',
  version: 1,
  parentVersion: null,
  scenarioId: 'scenario.nfr13',
  triggerObservationRef: null,
  changeReason: null,
  status: 'ACTIVE',
  digest: 'digest.nfr13',
  document: JSON.stringify({
    schema: 'dsh.orchestration-plan/1',
    planId: 'plan.nfr13',
    version: 1,
    scenarioId: 'scenario.nfr13',
    predicateRegistryRevision: 'predicates.v1',
    steps: [{
      stepId: 'lead',
      roleId: 'role.lead',
      dependsOn: [],
      inputs: [],
      outputs: [],
      alternativeTools: [],
      evidenceRefs: [],
      doneWhen: { predicateIds: ['done.lead'] },
      budget: { tokens: 1000, durationMs: 60_000 },
      started: false,
    }],
    budget: PLAN_BUDGET,
  }),
  createdAt: T0,
});

/** 组装泵依赖：队形已落库，计划行固定，token 账本由用例给定。 */
const depsOf = (
  state: ReturnType<typeof createPorts>,
  audits: AuditCall[],
  usageTokens: number | undefined,
): FormationServiceDeps => {
  const snapshot = state.snapshots.get(FORMATION_ID);
  assert.ok(snapshot !== undefined, '队形必须已落库');
  return {
    formationInsert: state.ports.formationInsert,
    formationGet: state.ports.formationGet,
    formationStepUpdate: state.ports.formationStepUpdate,
    formationHandoffAppend: state.ports.formationHandoffAppend,
    formationAttemptInsert: state.ports.formationAttemptInsert,
    formationAttemptSettle: state.ports.formationAttemptSettle,
    formationAttemptByRun: state.ports.formationAttemptByRun,
    runBindingPending(): boolean {
      return false;
    },
    scenarioOf: state.ports.scenarioOf,
    createStepRun: state.ports.createStepRun,
    dispatchStepRun: state.ports.dispatchStepRun,
    runResultOf: state.ports.runResultOf,
    now: state.ports.now,
    formationLatestByWork(): FormationSnapshot | undefined {
      return snapshot;
    },
    formationListActive(): FormationSnapshot[] {
      return [snapshot];
    },
    orchestrationPlanGet(): OrchestrationPlanRecord | undefined {
      return planRecordOf();
    },
    orchestrationPlanInsert(): void {},
    activeRunForWork(): undefined {
      return undefined;
    },
    scenarioById(): undefined {
      return undefined;
    },
    defaultScenarioIdOf(): undefined {
      return undefined;
    },
    audit(actorId: string, action: string, target: string, details: Record<string, unknown>): void {
      audits.push({ actorId, action, target, details });
    },
    usageTokensForWork(): number | undefined {
      return usageTokens;
    },
    enabled(): boolean {
      return true;
    },
  };
};

/** 落一个单步队形。 */
const seeded = (): ReturnType<typeof createPorts> => {
  const state = createPorts();
  const formation = formationOf([stepOf('lead')]);
  const record = formationRecordOf(FORMATION_ID, WORK_ID, formation, 'coauthor', {
    actorId: PRINCIPAL.actorId, kind: PRINCIPAL.kind,
  });
  state.ports.formationInsert(record, stepRecordsOf(FORMATION_ID, formation));
  return state;
};

const budgetAudits = (audits: readonly AuditCall[]): AuditCall[] =>
  audits.filter((item) => item.action === 'FORMATION_BUDGET_EXHAUSTED');

test('NFR-13：泵从用量账本读 token 合计，超 5 倍时写倍数告警审计', async (t) => {
  const state = seeded();
  const audits: AuditCall[] = [];
  await createFormationService(depsOf(state, audits, 5001)).pump(PRINCIPAL);
  const hits = budgetAudits(audits);
  assert.equal(hits.length, 1);
  const details = hits[0]!.details;
  assert.equal(details.reason, 'MULTIPLIER');
  assert.equal(details.usedTokens, 5001);
  assert.equal(details.baselineTokens, 1000);
});

test('NFR-13：泵读到 token 合计恰好 5 倍时不告警、不停止派发', async (t) => {
  const state = seeded();
  const audits: AuditCall[] = [];
  await createFormationService(depsOf(state, audits, 5000)).pump(PRINCIPAL);
  assert.equal(budgetAudits(audits).length, 0);
});

test('NFR-13：用量账本无数据时 token 维度不判，不误报超限', async (t) => {
  const state = seeded();
  const audits: AuditCall[] = [];
  await createFormationService(depsOf(state, audits, undefined)).pump(PRINCIPAL);
  assert.equal(budgetAudits(audits).length, 0);
});
