import test from 'node:test';
import { PgConnection } from '../src/pg/pg-connection.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { facadePgUrlForStore, PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';
import type { FormationRecord, FormationStepRecord } from '../src/formation-store.js';

const readonly = (path: string): PgConnection => new PgConnection(facadePgUrlForStore(path));

const formationRecord = (
  formationId: string, workId = 'work-1', createdAt = '2026-01-01T00:00:00.000Z',
): FormationRecord => ({
  formationId,
  workId,
  runId: 'run-1',
  scenarioId: 'scenario.a',
  formationKind: 'lead-contrib-integration-review',
  planRevision: 3,
  state: 'ACTIVE',
  planId: `plan-${formationId}`,
  planVersion: 3,
  maxConcurrency: 2,
  degradable: '{}',
  degradations: '[]',
  resolutions: '[]',
  cancelRequested: 0,
  initiatedBy: 'operator-1',
  initiatorKind: 'operator',
  createdAt,
  updatedAt: createdAt,
});

const stepRecord = (formationId: string, stepId: string, position: number, dependsOn: string[]): FormationStepRecord => ({
  formationId,
  stepId,
  roleId: `role.${stepId}`,
  kind: position === 0 ? 'lead' : 'contribution',
  dependsOn,
  position,
  state: 'PENDING',
  attempts: 0,
  updatedAt: '2026-01-01T00:00:00.000Z',
});

/** 两步队形：draft（主笔起草，无依赖）→ review（供稿，依赖 draft）。 */
const twoStepFormation = (store: PlatformStore, formationId: string): void => {
  store.formationInsert(formationRecord(formationId), [
    stepRecord(formationId, 'draft', 0, []),
    stepRecord(formationId, 'review', 1, ['draft']),
  ]);
};
const findStep = (store: PlatformStore, formationId: string, stepId: string): FormationStepRecord | undefined =>
  store.formationGet(formationId)?.steps.find((step) => step.stepId === stepId);

test('a second claim of the same step is refused while the first attempt holds the slot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      twoStepFormation(store, 'f-claim');
      assert.equal(store.formationStepClaim('f-claim', 'draft', 'run-1'), true);
      // RUNNING 占用：同一时刻只允许一个活动 attempt。
      assert.equal(store.formationStepClaim('f-claim', 'draft', 'run-2'), false);
      const draft = findStep(store, 'f-claim', 'draft');
      assert.equal(draft?.state, 'RUNNING');
      assert.equal(draft?.activeRunId, 'run-1');
      assert.equal(draft?.attempts, 1);
      // 不同步骤互不影响。
      assert.equal(store.formationStepClaim('f-claim', 'review', 'run-2'), true);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claiming a step that does not exist returns false and writes no claim row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const ro = readonly(path);
    try {
      twoStepFormation(store, 'f-absent');
      // 不存在的 step（队形也不存在）一律拒绝，不往 claims 里插行。
      assert.equal(store.formationStepClaim('f-absent', 'no-such-step', 'run-1'), false);
      assert.equal(store.formationStepClaim('f-other', 'draft', 'run-1'), false);
      assert.deepEqual(ro.prepare('SELECT * FROM formation_step_claims').all(), []);
      const draft = findStep(store, 'f-absent', 'draft');
      assert.equal(draft?.state, 'PENDING');
      assert.equal(draft?.attempts, 0);
    } finally {
      ro.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a release whose runId does not match the claim leaves the slot occupied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const ro = readonly(path);
    try {
      twoStepFormation(store, 'f-release');
      store.formationStepClaim('f-release', 'draft', 'run-1');
      assert.equal(store.formationStepRelease('f-release', 'draft', 'run-x'), false);
      // 槽位仍被 run-1 占用：run-2 认领被拒。
      assert.equal(store.formationStepClaim('f-release', 'draft', 'run-2'), false);
      const claims = ro
        .prepare('SELECT run_id FROM formation_step_claims WHERE formation_id=? AND step_id=?')
        .all('f-release', 'draft');
      assert.deepEqual(claims.map((row) => String(row.run_id)), ['run-1']);
      // 按原认领的 runId 处置后释放，槽位让给后续 attempt。
      assert.equal(store.formationStepRelease('f-release', 'draft', 'run-1'), true);
      assert.equal(store.formationStepClaim('f-release', 'draft', 'run-2'), true);
      const draft = findStep(store, 'f-release', 'draft');
      assert.equal(draft?.attempts, 2);
      assert.equal(draft?.activeRunId, 'run-2');
    } finally {
      ro.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an UNKNOWN step still occupies the slot until it is settled by evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      twoStepFormation(store, 'f-unknown');
      store.formationStepClaim('f-unknown', 'draft', 'run-1');
      assert.equal(
        store.formationStepUpdate('f-unknown', 'draft', { state: 'UNKNOWN', updatedAt: '2026-01-01T00:05:00.000Z' }),
        true,
      );
      const draft = findStep(store, 'f-unknown', 'draft');
      assert.equal(draft?.state, 'UNKNOWN');
      assert.equal(draft?.activeRunId, 'run-1');
      // UNKNOWN 也占用槽位：新认领被拒。
      assert.equal(store.formationStepClaim('f-unknown', 'draft', 'run-2'), false);
      // 按证据收口为 FAILED 后释放，下一步 attempt 才能认领。
      assert.equal(store.formationStepRelease('f-unknown', 'draft', 'run-1'), true);
      assert.equal(
        store.formationStepUpdate('f-unknown', 'draft', { state: 'FAILED', updatedAt: '2026-01-01T00:06:00.000Z' }),
        true,
      );
      assert.equal(store.formationStepClaim('f-unknown', 'draft', 'run-2'), true);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a duplicate handoff on the same (formation, from, to, revision) is rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      twoStepFormation(store, 'f-handoff');
      store.formationHandoffAppend({
        handoffId: 'h-1',
        formationId: 'f-handoff',
        fromStep: 'draft',
        toStep: 'review',
        runId: 'run-1',
        artifactDigest: 'a'.repeat(64),
        revision: 'r1',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      assert.throws(
        () =>
          store.formationHandoffAppend({
            handoffId: 'h-2',
            formationId: 'f-handoff',
            fromStep: 'draft',
            toStep: 'review',
            runId: 'run-1',
            revision: 'r1',
            createdAt: '2026-01-01T00:01:00.000Z',
          }),
        /UNIQUE/,
      );
      // 换了修订就是新的交接事实，可以再交一次。
      store.formationHandoffAppend({
        handoffId: 'h-3',
        formationId: 'f-handoff',
        fromStep: 'draft',
        toStep: 'review',
        runId: 'run-2',
        revision: 'r2',
        createdAt: '2026-01-01T00:02:00.000Z',
      });
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formations round-trip with steps ordered by position and patches hit only existing rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      // 故意乱序插入，读取必须按 position 升序。
      store.formationInsert(formationRecord('f-round'), [
        stepRecord('f-round', 'integrate', 2, ['draft', 'review']),
        stepRecord('f-round', 'draft', 0, []),
        stepRecord('f-round', 'review', 1, ['draft']),
      ]);
      const snapshot = store.formationGet('f-round');
      assert.deepEqual(snapshot?.formation, formationRecord('f-round'));
      assert.deepEqual(snapshot?.steps.map((step) => step.stepId), ['draft', 'review', 'integrate']);
      assert.deepEqual(snapshot?.steps[2].dependsOn, ['draft', 'review']);
      assert.equal(snapshot?.steps[0].attempts, 0);
      assert.equal(snapshot?.steps[0].activeRunId, undefined);
      assert.equal(snapshot?.steps[0].outputRevision, undefined);
      assert.equal(store.formationGet('absent'), undefined);
      assert.deepEqual(store.formationStepsList('absent'), []);
      assert.equal(
        store.formationStepUpdate('absent', 'draft', { state: 'DONE', updatedAt: '2026-01-01T00:00:00.000Z' }),
        false,
      );
      assert.equal(
        store.formationStepUpdate('f-round', 'draft', {
          state: 'DONE',
          outputRevision: 'r1',
          inputRevision: 'r0',
          updatedAt: '2026-01-01T00:03:00.000Z',
        }),
        true,
      );
      const draft = findStep(store, 'f-round', 'draft');
      assert.equal(draft?.state, 'DONE');
      assert.equal(draft?.outputRevision, 'r1');
      assert.equal(draft?.inputRevision, 'r0');
      assert.deepEqual(store.formationStepsList('f-round').map((step) => step.stepId), ['draft', 'review', 'integrate']);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formations 头行的第 5 级编排列插入后逐列读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      store.formationInsert(
        {
          ...formationRecord('f-level5'),
          planId: 'plan.round', planVersion: 7, maxConcurrency: 4,
          degradable: '{"draft":"role.sub"}',
          degradations: '[{"stepId":"draft","fromRoleId":"role.lead","degradedTo":"role.sub","vacancyNoted":true}]',
          resolutions: '[{"stepId":"draft","disposition":"DONE","evidenceRef":"evidence.1"}]',
          cancelRequested: 1,
        },
        [stepRecord('f-level5', 'draft', 0, [])],
      );
      const formation = store.formationGet('f-level5')?.formation;
      assert.ok(formation !== undefined);
      assert.equal(formation.planId, 'plan.round');
      assert.equal(formation.planVersion, 7);
      assert.equal(formation.maxConcurrency, 4);
      assert.equal(formation.degradable, '{"draft":"role.sub"}');
      assert.equal(
        formation.degradations,
        '[{"stepId":"draft","fromRoleId":"role.lead","degradedTo":"role.sub","vacancyNoted":true}]',
      );
      assert.equal(formation.resolutions, '[{"stepId":"draft","disposition":"DONE","evidenceRef":"evidence.1"}]');
      assert.equal(formation.cancelRequested, 1);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('degradations 列不是合法 JSON 数组时读回抛 FORMATION_ROW_INVALID', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      store.formationInsert(
        { ...formationRecord('f-bad-json'), degradations: '{' },
        [stepRecord('f-bad-json', 'draft', 0, [])],
      );
      assert.throws(
        () => store.formationGet('f-bad-json'),
        (error: unknown) => error instanceof PlatformError && error.code === 'FORMATION_ROW_INVALID',
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formationLatestByWork returns the newest formation of a work and none for unknown works', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      store.formationInsert(formationRecord('f-old', 'work-1', '2026-01-01T00:00:00.000Z'), [
        stepRecord('f-old', 'draft', 0, []),
      ]);
      store.formationInsert(formationRecord('f-new', 'work-1', '2026-01-02T00:00:00.000Z'), [
        stepRecord('f-new', 'draft', 0, []),
      ]);
      store.formationInsert(formationRecord('f-other', 'work-2', '2026-01-03T00:00:00.000Z'), [
        stepRecord('f-other', 'draft', 0, []),
      ]);
      const latest = store.formationLatestByWork('work-1');
      assert.ok(latest !== undefined);
      assert.equal(latest.formation.formationId, 'f-new');
      assert.equal(latest.formation.initiatedBy, 'operator-1');
      assert.deepEqual(latest.steps.map((step) => step.stepId), ['draft']);
      assert.equal(store.formationLatestByWork('work-absent'), undefined);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formationListActive drops a formation once every step reaches a terminal state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      store.formationInsert(formationRecord('f-active'), [
        stepRecord('f-active', 'draft', 0, []),
        stepRecord('f-active', 'review', 1, ['draft']),
      ]);
      // 两个步骤都是 PENDING（非终态）：队形在活动列表里。
      assert.deepEqual(store.formationListActive().map((snapshot) => snapshot.formation.formationId), ['f-active']);
      assert.equal(
        store.formationStepUpdate('f-active', 'draft', { state: 'DONE', updatedAt: '2026-01-01T00:01:00.000Z' }),
        true,
      );
      // 还有一步 PENDING：仍在活动列表里。
      assert.deepEqual(store.formationListActive().map((snapshot) => snapshot.formation.formationId), ['f-active']);
      assert.equal(
        store.formationStepUpdate('f-active', 'review', { state: 'DEGRADED', updatedAt: '2026-01-01T00:02:00.000Z' }),
        true,
      );
      // 全部步骤终态后不再出现。
      assert.deepEqual(store.formationListActive(), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
