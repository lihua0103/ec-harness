/** 控制面 schema 第 6 级（run-admission）的准入索引契约：
 *  不带队形身份的 Run 每 Work 至多一个活动；带队形身份的按（Work、队形实例、步骤）
 *  至多一个活动，不同步骤可并行，重试在前一个进入终态后放行；
 *  body 缺步骤身份或不是合法 JSON 的行按「不带队形身份」处理，不阻断建索引与升级。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONTROL_SCHEMA_VERSION, PlatformStore, type RunRecord } from '../src/store.js';
import type { FormationRecord, FormationStepRecord } from '../src/formation-store.js';
import type { FormationStepIdentity } from '../src/runs.js';

const readonly = (path: string): DatabaseSync => new DatabaseSync(path, { readOnly: true, allowExtension: false });
const pragmaNumber = (db: DatabaseSync, pragma: string): number =>
  Number((db.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown>)[pragma]);
const indexExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type='index' AND name=?").get(name) !== undefined;
const columnsOf = (db: DatabaseSync, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Array<{ name: string }>).map((entry) => entry.name);
const runCount = (db: DatabaseSync): number =>
  Number((db.prepare('SELECT COUNT(*) AS count FROM runs').get() as { count: number }).count);
/** 打开中的 store 之外再开一个只读连接数 runs 行数；store 的 db 是私有的，不从它拿。 */
const runCountOnDisk = (path: string): number => {
  const ro = readonly(path);
  try {
    return runCount(ro);
  } finally {
    ro.close();
  }
};

const NOW = '2026-01-01T00:00:00.000Z';
const BARRIER = { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false };

/** 队形步骤身份夹具：同一队形实例下的步骤可换成不同 stepId 并行。 */
const step = (stepId: string): FormationStepIdentity => ({
  formationId: 'form-1',
  planId: 'plan-1',
  stepId,
  roleId: `role.${stepId}`,
  attempt: 1,
});

/** 最小 Run 记录：满足 runs 行约束即可；队形身份写进记录体的可信上下文。 */
const runRecord = (runId: string, workId: string, formation?: FormationStepIdentity): RunRecord => ({
  ...(formation
    ? { context: { goal: '', previousRuns: [], truncated: false, formation } as RunRecord['context'] }
    : {}),
  runId,
  workId,
  appId: 'app-level6',
  appVersion: '1.0.0',
  releaseDigest: 'digest-level6',
  planDigest: 'plan-level6',
  inputDigest: 'input-level6',
  input: {},
  model: null,
  dispatchedThrough: null,
  result: null,
  snapshot: { runId, state: 'QUEUED', revision: 1, cancelRequested: false, fencingToken: 0, barrier: BARRIER },
  createdAt: NOW,
  updatedAt: NOW,
});

/** 停级打开旧库、改某一行的记录体原文、关库；升级与断言由调用方接管。 */
const rewriteBody = (path: string, runId: string, body: string): void => {
  const bare = new DatabaseSync(path);
  try {
    bare.prepare('UPDATE runs SET body=? WHERE run_id=?').run(body, runId);
  } finally {
    bare.close();
  }
};

test('a fresh store builds to v6 with both admission indexes and without the old one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level6-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    const ro = readonly(path);
    try {
      assert.equal(pragmaNumber(ro, 'user_version'), CONTROL_SCHEMA_VERSION);
      assert.equal(indexExists(ro, 'runs_one_plain_active_per_work'), true, 'runs_one_plain_active_per_work 缺失');
      assert.equal(indexExists(ro, 'runs_one_active_per_formation_step'), true, 'runs_one_active_per_formation_step 缺失');
      assert.equal(indexExists(ro, 'runs_one_active_per_work'), false, 'runs_one_active_per_work 应已被第 6 级删除');
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a v5 store with live runs upgrades to v6 keeping every row and record intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level6-'));
  const path = join(dir, 'control.sqlite');
  try {
    const stopped = new PlatformStore(path, { schemaTargetVersion: 5 });
    const plain = runRecord('run-plain-a', 'work-a');
    const stepped = runRecord('run-step-b', 'work-b', step('step-1'));
    stopped.runInsert(plain);
    stopped.runInsert(stepped);
    stopped.close();
    const before = readonly(path);
    try {
      assert.equal(pragmaNumber(before, 'user_version'), 5);
      assert.equal(indexExists(before, 'runs_one_active_per_work'), true);
    } finally {
      before.close();
    }

    const reopened = new PlatformStore(path);
    const plainRead = reopened.runGet('run-plain-a');
    const steppedRead = reopened.runGet('run-step-b');
    reopened.close();
    const ro = readonly(path);
    try {
      assert.equal(pragmaNumber(ro, 'user_version'), CONTROL_SCHEMA_VERSION);
      assert.equal(indexExists(ro, 'runs_one_plain_active_per_work'), true);
      assert.equal(indexExists(ro, 'runs_one_active_per_formation_step'), true);
      assert.equal(indexExists(ro, 'runs_one_active_per_work'), false);
      assert.equal(runCount(ro), 2);
      assert.deepEqual(plainRead, plain);
      assert.deepEqual(steppedRead, stepped);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a second plain active run on the same work is refused by the unique index', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level6-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      store.runInsert(runRecord('run-plain-1', 'work-w'));
      assert.throws(() => store.runInsert(runRecord('run-plain-2', 'work-w')), /UNIQUE/);
      assert.equal(runCountOnDisk(path), 1);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two active runs on the same work in different formation steps both land', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level6-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      store.runInsert(runRecord('run-step-a', 'work-w', step('step-a')));
      store.runInsert(runRecord('run-step-b', 'work-w', step('step-b')));
      assert.equal(runCountOnDisk(path), 2);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a second active run on the same formation step is refused even with a fresh attempt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level6-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      store.runInsert(runRecord('run-step-a-1', 'work-w', step('step-a')));
      assert.throws(
        () => store.runInsert(runRecord('run-step-a-2', 'work-w', { ...step('step-a'), attempt: 2 })),
        /UNIQUE/,
      );
      assert.equal(runCountOnDisk(path), 1);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('after the first run on a formation step reaches a terminal state the retry lands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level6-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      store.runInsert(runRecord('run-step-a-1', 'work-w', step('step-a')));
    } finally {
      store.close();
    }
    const bare = new DatabaseSync(path);
    try {
      bare.exec("UPDATE runs SET state='SUCCEEDED' WHERE run_id='run-step-a-1'");
    } finally {
      bare.close();
    }
    const reopened = new PlatformStore(path);
    try {
      reopened.runInsert(runRecord('run-step-a-2', 'work-w', { ...step('step-a'), attempt: 2 }));
      assert.equal(runCountOnDisk(path), 2);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a run whose body lacks the formation stepId counts as plain admission', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level6-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      store.runInsert(runRecord('run-partial-1', 'work-w'));
    } finally {
      store.close();
    }
    // 队形实例身份在、步骤身份缺：按「不带队形身份」处理。
    rewriteBody(path, 'run-partial-1', JSON.stringify({ context: { formation: { formationId: 'form-x' } } }));
    const reopened = new PlatformStore(path);
    try {
      assert.throws(() => reopened.runInsert(runRecord('run-partial-2', 'work-w')), /UNIQUE/);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a legacy row whose body is not valid JSON does not break the level 6 index build', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level6-'));
  const path = join(dir, 'control.sqlite');
  try {
    const stopped = new PlatformStore(path, { schemaTargetVersion: 5 });
    try {
      stopped.runInsert(runRecord('run-legacy-1', 'work-w'));
    } finally {
      stopped.close();
    }
    rewriteBody(path, 'run-legacy-1', 'not-json{');
    const reopened = new PlatformStore(path);
    reopened.close();
    const ro = readonly(path);
    try {
      assert.equal(pragmaNumber(ro, 'user_version'), CONTROL_SCHEMA_VERSION);
      assert.equal(indexExists(ro, 'runs_one_plain_active_per_work'), true);
      assert.equal(indexExists(ro, 'runs_one_active_per_formation_step'), true);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 第 6 级追加项：formations 记队形发起人。队形内所有步骤 Run 的创建主体以它为准。 */

/** 按 v4/v5 列清单插一行 formations（不带发起人两列），供停级旧库用。 */
const rawInsertFormation = (db: DatabaseSync, formationId: string, workId: string): void => {
  db.prepare(
    `INSERT INTO formations(formation_id,work_id,run_id,scenario_id,formation_kind,plan_revision,state,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  ).run(formationId, workId, formationId, 'scenario.a', 'pipeline', 1, 'ACTIVE', NOW, NOW);
};

test('a v5 store upgrades to v6 with the initiator columns; the legacy row reads as empty operator', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level6-'));
  const path = join(dir, 'control.sqlite');
  try {
    const stopped = new PlatformStore(path, { schemaTargetVersion: 5 });
    stopped.close();
    const bare = new DatabaseSync(path);
    try {
      rawInsertFormation(bare, 'f-legacy', 'work-f');
    } finally {
      bare.close();
    }
    const reopened = new PlatformStore(path);
    const snapshot = reopened.formationGet('f-legacy');
    reopened.close();
    const ro = readonly(path);
    try {
      assert.equal(pragmaNumber(ro, 'user_version'), CONTROL_SCHEMA_VERSION);
      const formationColumns = columnsOf(ro, 'formations');
      assert.equal(formationColumns.includes('initiated_by'), true, 'formations.initiated_by 缺失');
      assert.equal(formationColumns.includes('initiator_kind'), true, 'formations.initiator_kind 缺失');
      assert.ok(snapshot !== undefined);
      assert.equal(snapshot.formation.initiatedBy, '');
      assert.equal(snapshot.formation.initiatorKind, 'operator');
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh store round-trips the formation initiator through insert and read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level6-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const formation: FormationRecord = {
        formationId: 'f-initiator',
        workId: 'work-f',
        runId: 'f-initiator',
        scenarioId: 'scenario.a',
        formationKind: 'pipeline',
        planRevision: 1,
        state: 'ACTIVE',
        planId: 'plan-f-initiator',
        planVersion: 1,
        maxConcurrency: 1,
        degradable: '{}',
        degradations: '[]',
        resolutions: '[]',
        cancelRequested: 0,
        initiatedBy: 'operator.formation',
        initiatorKind: 'service',
        createdAt: NOW,
        updatedAt: NOW,
      };
      const step: FormationStepRecord = {
        formationId: 'f-initiator',
        stepId: 'step-1',
        roleId: 'role.1',
        kind: 'lead',
        dependsOn: [],
        position: 0,
        state: 'PENDING',
        attempts: 0,
        updatedAt: NOW,
      };
      store.formationInsert(formation, [step]);
      const snapshot = store.formationGet('f-initiator');
      assert.ok(snapshot !== undefined);
      assert.equal(snapshot.formation.initiatedBy, 'operator.formation');
      assert.equal(snapshot.formation.initiatorKind, 'service');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
