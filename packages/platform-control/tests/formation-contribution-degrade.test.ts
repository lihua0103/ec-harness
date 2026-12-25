/** 可降级供稿失败终态测试：可降级供稿在重试耗尽（含 no-retry 拦截类）后一律落 DEGRADED，
 *  degradedTo 取仲裁补位角色并保留原失败原因码；非供稿、不可降级供稿与取消保持原行为；
 *  DONE / DEGRADED 混合的供稿让 integrate 被 readySteps 判定就绪。端口为内存假实现，不落真库。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readySteps } from '@ec-clinical/platform-runtime';
import type {
  FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import {
  applyStepFailureDisposition, type StepFailureTarget,
} from '../src/fault/step-failure-wiring.js';
import { toFormation } from '../src/formation-executor/formation-mapping.js';

const FORMATION_ID = 'formation.contribution-degrade';
const AT = '2026-12-19T00:00:00.000Z';
const ARBITRATION_ROLE = 'clinical.dm-lead';

type StepSeed = Partial<FormationStepRecord> & Pick<FormationStepRecord, 'stepId'>;

/** 一条步骤行：默认 FAILED、已尝试一次、供稿步骤。 */
const stepOf = (seed: StepSeed): FormationStepRecord => ({
  formationId: FORMATION_ID,
  roleId: `role.${seed.stepId}`,
  kind: 'contribution',
  dependsOn: [],
  position: 0,
  state: 'FAILED',
  attempts: 1,
  updatedAt: AT,
  ...seed,
});

/** 队形快照：degradable 以 JSON 文本给，与真实列一致。 */
const snapshotOf = (
  steps: FormationStepRecord[],
  degradable: Readonly<Record<string, string>> = {},
): FormationSnapshot => {
  const formation: FormationRecord = {
    formationId: FORMATION_ID,
    workId: 'work.contribution-degrade',
    runId: FORMATION_ID,
    scenarioId: 'dvp.produce',
    formationKind: 'coauthor',
    planRevision: 1,
    state: 'ACTIVE',
    planId: 'plan.contribution-degrade',
    planVersion: 1,
    maxConcurrency: 4,
    degradable: JSON.stringify(degradable),
    degradations: '[]',
    resolutions: '[]',
    cancelRequested: 0,
    createdAt: AT,
    updatedAt: AT,
  };
  return { formation, steps };
};

/** 内存端口：步骤补丁直接改快照，审计按调用顺序收集。 */
const createPorts = (snapshot: FormationSnapshot) => {
  const audits: { actor: string; action: string; target: string; details: Record<string, unknown> }[] = [];
  const patches: { stepId: string; patch: FormationStepPatch }[] = [];
  return {
    audits,
    patches,
    ports: {
      formationGet: (formationId: string) =>
        formationId === FORMATION_ID ? snapshot : undefined,
      formationStepUpdate: (formationId: string, stepId: string, patch: FormationStepPatch): boolean => {
        if (formationId !== FORMATION_ID) return false;
        const step = snapshot.steps.find((item) => item.stepId === stepId);
        if (step === undefined) return false;
        Object.assign(step, patch);
        patches.push({ stepId, patch });
        return true;
      },
      audit: (actor: string, action: string, target: string, details: Record<string, unknown>) => {
        audits.push({ actor, action, target, details });
      },
      now: () => AT,
    },
  };
};

const targetOf = (stepId: string, attempt: number, reason?: string): StepFailureTarget => ({
  formationId: FORMATION_ID,
  stepId,
  roleId: `role.${stepId}`,
  attempt,
  ...(reason === undefined ? {} : { reason }),
});

test('可降级供稿首次普通失败：退回 PENDING 重试一次，行为不变', () => {
  const snapshot = snapshotOf([stepOf({ stepId: 'contribute-1' })], { 'contribute-1': ARBITRATION_ROLE });
  const { ports, audits, patches } = createPorts(snapshot);

  const disposition = applyStepFailureDisposition(ports, targetOf('contribute-1', 1, 'MODEL_GATEWAY_UNAVAILABLE'));

  assert.equal(disposition, 'RETRY');
  assert.equal(snapshot.steps[0].state, 'PENDING');
  assert.deepEqual(patches.map((item) => item.patch.state), ['PENDING']);
  assert.deepEqual(audits.map((item) => item.action), ['FORMATION_STEP_RETRY']);
  assert.equal(audits[0].details.reason, 'MODEL_GATEWAY_UNAVAILABLE');
});

test('可降级供稿遇可降级类失败、重试耗尽后仍为 DEGRADED（行为不变）', () => {
  const snapshot = snapshotOf([stepOf({ stepId: 'contribute-1', attempts: 2 })], { 'contribute-1': ARBITRATION_ROLE });
  const { ports, audits } = createPorts(snapshot);

  const disposition = applyStepFailureDisposition(ports, targetOf('contribute-1', 2, 'MODEL_GATEWAY_UNAVAILABLE'));

  assert.equal(disposition, 'DEGRADED');
  assert.equal(snapshot.steps[0].state, 'DEGRADED');
  assert.equal(snapshot.steps[0].degradedTo, ARBITRATION_ROLE);
  assert.deepEqual(audits.map((item) => item.action), ['FORMATION_STEP_DEGRADED']);
  assert.equal(audits[0].details.degradedTo, ARBITRATION_ROLE);
  assert.equal(audits[0].details.vacancyNoted, true);
  assert.equal(audits[0].details.reason, 'MODEL_GATEWAY_UNAVAILABLE');
});

test('可降级供稿遇原不可降级类失败、重试耗尽后终态 DEGRADED 并保留原因码', () => {
  const snapshot = snapshotOf([stepOf({ stepId: 'contribute-2', attempts: 2 })], { 'contribute-2': ARBITRATION_ROLE });
  const { ports, audits, patches } = createPorts(snapshot);

  const disposition = applyStepFailureDisposition(
    ports,
    targetOf('contribute-2', 2, 'SUBJECT_DATA_BLOCKED:subject-data-guard'),
  );

  assert.equal(disposition, 'DEGRADED');
  assert.equal(snapshot.steps[0].state, 'DEGRADED');
  assert.equal(snapshot.steps[0].degradedTo, ARBITRATION_ROLE);
  assert.deepEqual(patches.map((item) => item.patch.state), ['DEGRADED']);
  assert.deepEqual(audits.map((item) => item.action), ['FORMATION_STEP_DEGRADED']);
  assert.equal(audits[0].details.reason, 'SUBJECT_DATA_BLOCKED');
  assert.equal(audits[0].details.vacancyNoted, true);
});

test('可降级供稿遇受试者数据拦截（no-retry）不重试、直接 DEGRADED 并保留原因码', () => {
  const snapshot = snapshotOf([stepOf({ stepId: 'contribute-3' })], { 'contribute-3': ARBITRATION_ROLE });
  const { ports, audits } = createPorts(snapshot);

  const disposition = applyStepFailureDisposition(
    ports,
    targetOf('contribute-3', 1, 'SUBJECT_DATA_BLOCKED:subject-data-guard'),
  );

  assert.equal(disposition, 'DEGRADED');
  assert.equal(snapshot.steps[0].state, 'DEGRADED');
  assert.equal(snapshot.steps[0].degradedTo, ARBITRATION_ROLE);
  assert.deepEqual(audits.map((item) => item.action), ['FORMATION_STEP_DEGRADED']);
  assert.equal(audits[0].details.reason, 'SUBJECT_DATA_BLOCKED');
});

test('主笔与整合步骤同样失败仍保持 FAILED 并登记未过 QC', () => {
  const cases = [
    { stepId: 'lead', kind: 'lead' as const },
    { stepId: 'integrate', kind: 'integration' as const },
  ];
  for (const item of cases) {
    for (const reason of ['MODEL_GATEWAY_UNAVAILABLE', 'SUBJECT_DATA_BLOCKED:subject-data-guard']) {
      const snapshot = snapshotOf(
        [stepOf({ stepId: item.stepId, kind: item.kind, attempts: 2 })],
        { [item.stepId]: ARBITRATION_ROLE },
      );
      const { ports, audits, patches } = createPorts(snapshot);

      const disposition = applyStepFailureDisposition(ports, targetOf(item.stepId, 2, reason));

      assert.equal(disposition, 'NOT_QC_PASSED', `${item.kind}:${reason}`);
      assert.equal(snapshot.steps[0].state, 'FAILED', `${item.kind}:${reason}`);
      assert.equal(patches.length, 0, `${item.kind}:${reason}`);
      assert.deepEqual(audits.map((entry) => entry.action), ['FORMATION_STEP_NOT_QC_PASSED'], item.kind);
    }
  }
});

test('已取消的可降级供稿仍保持 CANCELLED，不进入失败处置', () => {
  const snapshot = snapshotOf(
    [stepOf({ stepId: 'contribute-1', state: 'CANCELLED', attempts: 2 })],
    { 'contribute-1': ARBITRATION_ROLE },
  );
  const { ports, audits, patches } = createPorts(snapshot);

  const disposition = applyStepFailureDisposition(
    ports,
    targetOf('contribute-1', 2, 'SUBJECT_DATA_BLOCKED:subject-data-guard'),
  );

  assert.equal(disposition, 'IGNORED');
  assert.equal(snapshot.steps[0].state, 'CANCELLED');
  assert.equal(patches.length, 0);
  assert.equal(audits.length, 0);
});

test('不在 degradable 映射中的供稿失败仍保持 FAILED 并登记未过 QC', () => {
  const snapshot = snapshotOf(
    [stepOf({ stepId: 'contribute-2', attempts: 2 })],
    { 'contribute-1': ARBITRATION_ROLE },
  );
  const { ports, audits, patches } = createPorts(snapshot);

  const disposition = applyStepFailureDisposition(ports, targetOf('contribute-2', 2, 'MODEL_GATEWAY_UNAVAILABLE'));

  assert.equal(disposition, 'NOT_QC_PASSED');
  assert.equal(snapshot.steps[0].state, 'FAILED');
  assert.equal(patches.length, 0);
  assert.deepEqual(audits.map((item) => item.action), ['FORMATION_STEP_NOT_QC_PASSED']);
  assert.equal(audits[0].details.reason, 'MODEL_GATEWAY_UNAVAILABLE');
});

test('供稿终态 DONE / DEGRADED 混合时 integrate 被 readySteps 判定就绪', () => {
  const snapshot = snapshotOf([
    stepOf({ stepId: 'lead', roleId: 'clinical.dm-programmer', kind: 'lead', state: 'DONE', position: 0 }),
    stepOf({ stepId: 'contribute-1', roleId: 'clinical.dm', state: 'DONE', position: 1 }),
    stepOf({ stepId: 'contribute-2', roleId: 'clinical.dbd', attempts: 2, position: 2 }),
    stepOf({
      stepId: 'integrate', roleId: 'clinical.dm-programmer', kind: 'integration',
      dependsOn: ['contribute-1', 'contribute-2'], state: 'PENDING', attempts: 0, position: 3,
    }),
    stepOf({
      stepId: 'review', roleId: 'clinical.qc', kind: 'review',
      dependsOn: ['integrate'], state: 'PENDING', attempts: 0, position: 4,
    }),
  ], { 'contribute-2': ARBITRATION_ROLE });
  const limits = { runningCount: 0, maxConcurrency: 4 };
  const before = readySteps(toFormation(snapshot), limits).map((step) => step.stepId);
  assert.deepEqual(before, []);

  const { ports } = createPorts(snapshot);
  const disposition = applyStepFailureDisposition(
    ports,
    targetOf('contribute-2', 2, 'SUBJECT_DATA_BLOCKED:subject-data-guard'),
  );
  assert.equal(disposition, 'DEGRADED');

  const after = readySteps(toFormation(snapshot), limits).map((step) => step.stepId);
  assert.deepEqual(after, ['integrate']);
});
