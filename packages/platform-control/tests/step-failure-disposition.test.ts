/** FAL-05 控制面步骤失败处置测试：首次失败退回 PENDING 重试一次；重试仍失败按可降级角色表
 *  置 DEGRADED 并留痕；不可降级时保持 FAILED 并登记未过 QC。端口是内存假实现，不落真库。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { claimStep, markStep } from '@ec-clinical/platform-runtime';
import type {
  FormationRecord, FormationSnapshot, FormationStepPatch, FormationStepRecord,
} from '../src/formation-store.js';
import {
  applyStepFailureDisposition,
  type StepFailureTarget,
} from '../src/fault/step-failure-wiring.js';
import { toFormation } from '../src/formation-executor/formation-mapping.js';

const FORMATION_ID = 'formation.fal05';
const STEP_ID = 'step.contribution';
const AT = '2026-12-11T00:00:00.000Z';

/** 一条步骤行：默认 FAILED、已尝试一次、供稿步骤。 */
const stepOf = (overrides: Partial<FormationStepRecord> = {}): FormationStepRecord => ({
  formationId: FORMATION_ID,
  stepId: STEP_ID,
  roleId: 'role.contributor',
  kind: 'contribution',
  dependsOn: [],
  position: 0,
  state: 'FAILED',
  attempts: 1,
  updatedAt: AT,
  ...overrides,
});

/** 队形快照：degradable 以 JSON 文本给，与真实列一致。 */
const snapshotOf = (
  steps: FormationStepRecord[],
  degradable: Readonly<Record<string, string>> = {},
): FormationSnapshot => {
  const formation: FormationRecord = {
    formationId: FORMATION_ID,
    workId: 'work.fal05',
    runId: FORMATION_ID,
    scenarioId: 'scenario.fal05',
    formationKind: 'single-direct',
    planRevision: 1,
    state: 'ACTIVE',
    planId: 'plan.fal05',
    planVersion: 1,
    maxConcurrency: 1,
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

const targetOf = (attempt: number): StepFailureTarget => ({
  formationId: FORMATION_ID,
  stepId: STEP_ID,
  roleId: 'role.contributor',
  attempt,
});

test('首次失败：退回 PENDING 重试一次，并留一条重试审计', () => {
  const snapshot = snapshotOf([stepOf()]);
  const { ports, audits, patches } = createPorts(snapshot);

  const disposition = applyStepFailureDisposition(ports, targetOf(1));

  assert.equal(disposition, 'RETRY');
  assert.equal(snapshot.steps[0].state, 'PENDING');
  assert.equal(snapshot.steps[0].attempts, 1);
  assert.deepEqual(patches.map((item) => item.patch.state), ['PENDING']);
  assert.deepEqual(audits.map((item) => item.action), ['FORMATION_STEP_RETRY']);
  assert.equal(audits[0].target, FORMATION_ID);
  assert.equal(audits[0].details.attempts, 1);
});

test('首次失败重试后再次认领并成功：PENDING 步骤按 attempts+1 重跑，终态 DONE', () => {
  const snapshot = snapshotOf([stepOf()]);
  const { ports } = createPorts(snapshot);
  assert.equal(applyStepFailureDisposition(ports, targetOf(1)), 'RETRY');

  const formation = toFormation(snapshot);
  const claimed = claimStep(formation, { stepId: STEP_ID, runId: 'run.retry' });
  if (!claimed.ok) throw new Error(`claim rejected: ${claimed.code}`);
  assert.equal(claimed.formation.steps[0].attempts, 2);
  const done = markStep(claimed.formation, { stepId: STEP_ID, runId: 'run.retry', outcome: 'DONE' });
  if (!done.ok) throw new Error(`mark rejected: ${done.code}`);
  assert.equal(done.formation.steps[0].state, 'DONE');
});

test('重试仍失败且步骤在可降级表内：置 DEGRADED 并写补位角色与缺岗标注', () => {
  const snapshot = snapshotOf([stepOf({ attempts: 2 })], { [STEP_ID]: 'role.lead' });
  const { ports, audits } = createPorts(snapshot);

  const disposition = applyStepFailureDisposition(ports, targetOf(2));

  assert.equal(disposition, 'DEGRADED');
  assert.equal(snapshot.steps[0].state, 'DEGRADED');
  assert.equal(snapshot.steps[0].degradedTo, 'role.lead');
  assert.deepEqual(audits.map((item) => item.action), ['FORMATION_STEP_DEGRADED']);
  assert.equal(audits[0].details.degradedTo, 'role.lead');
  assert.equal(audits[0].details.vacancyNoted, true);
});

test('重试仍失败且不可降级：保持 FAILED 并登记未过 QC', () => {
  const snapshot = snapshotOf([stepOf({ attempts: 2, kind: 'review', roleId: 'role.review' })]);
  const { ports, audits, patches } = createPorts(snapshot);

  const disposition = applyStepFailureDisposition(ports, {
    formationId: FORMATION_ID,
    stepId: STEP_ID,
    roleId: 'role.review',
    attempt: 2,
  });

  assert.equal(disposition, 'NOT_QC_PASSED');
  assert.equal(snapshot.steps[0].state, 'FAILED');
  assert.equal(patches.length, 0);
  assert.deepEqual(audits.map((item) => item.action), ['FORMATION_STEP_NOT_QC_PASSED']);
});

test('旧尝试晚到的终态回调不改状态', () => {
  const snapshot = snapshotOf([stepOf({ attempts: 2 })]);
  const { ports, audits, patches } = createPorts(snapshot);

  assert.equal(applyStepFailureDisposition(ports, targetOf(1)), 'IGNORED');
  assert.equal(snapshot.steps[0].state, 'FAILED');
  assert.equal(patches.length, 0);
  assert.equal(audits.length, 0);
});

test('受试者数据拦截（no-retry）首次失败即停止：不回 PENDING，登记未过 QC', () => {
  const snapshot = snapshotOf([stepOf()]);
  const { ports, audits, patches } = createPorts(snapshot);

  const disposition = applyStepFailureDisposition(ports, {
    ...targetOf(1),
    reason: 'SUBJECT_DATA_BLOCKED:subject-data-guard',
  });

  assert.equal(disposition, 'NOT_QC_PASSED');
  assert.equal(snapshot.steps[0].state, 'FAILED');
  assert.equal(patches.length, 0);
  assert.deepEqual(audits.map((item) => item.action), ['FORMATION_STEP_NOT_QC_PASSED']);
  assert.equal(audits[0].details.reason, 'SUBJECT_DATA_BLOCKED');
});
