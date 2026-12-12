import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONTROL_SCHEMA_VERSION, PlatformStore } from '../src/store.js';
import type { FormationRecord, FormationStepRecord } from '../src/formation-store.js';

const readonly = (path: string): DatabaseSync => new DatabaseSync(path, { readOnly: true, allowExtension: false });
const pragmaNumber = (db: DatabaseSync, pragma: string): number =>
  Number((db.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown>)[pragma]);
const tableExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
const indexExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type='index' AND name=?").get(name) !== undefined;
const columnsOf = (db: DatabaseSync, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Array<{ name: string }>).map((entry) => entry.name);

const NEW_TABLES = [
  'orchestration_plans',
  'formation_step_attempts',
  'global_stop',
  'decision_packages',
  'autonomy_audit_events',
  'launch_exit_evidence',
  'release_tier_receipts',
  'run_command_outbox',
];

const NEW_INDEXES = [
  'formation_steps_active_run',
  'orchestration_plans_work',
  'formation_step_attempts_run',
  'decision_packages_due',
  'decision_packages_run',
  'autonomy_audit_type_time',
  'autonomy_audit_trace',
  'run_command_outbox_due',
  'run_command_outbox_run',
];

const NEW_FORMATION_COLUMNS = [
  'plan_id', 'plan_version', 'max_concurrency', 'degradable', 'degradations', 'resolutions', 'cancel_requested',
];

const formationRecord = (formationId: string): FormationRecord => ({
  formationId,
  workId: 'work-level5',
  runId: 'run-level5',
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
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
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

const insertDecisionPackage = (db: DatabaseSync, packageId: string, status: string): void => {
  db.prepare(
    `INSERT INTO decision_packages(package_id, run_id, scenario_id, subject, status, level, document, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  ).run(packageId, 'run-level5', 'scenario.a', 'subject.a', status, 2, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
};

const insertRunCommand = (db: DatabaseSync, messageId: string, idempotencyKey: string): void => {
  db.prepare(
    `INSERT INTO run_command_outbox(message_id, kind, run_id, idempotency_key, payload_version, payload_digest,
       payload, state, next_attempt_at, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    messageId, 'run.cancel', 'run-level5', idempotencyKey, 1, 'digest-level5', '{}', 'PENDING',
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
  );
};

test('an empty store builds to v5 with every new table, column and index', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level5-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    const ro = readonly(path);
    try {
      assert.equal(pragmaNumber(ro, 'user_version'), CONTROL_SCHEMA_VERSION);
      for (const name of NEW_TABLES) assert.equal(tableExists(ro, name), true, `${name} 缺失`);
      const formationColumns = columnsOf(ro, 'formations');
      for (const name of NEW_FORMATION_COLUMNS) assert.equal(formationColumns.includes(name), true, `formations.${name} 缺失`);
      for (const name of NEW_INDEXES) assert.equal(indexExists(ro, name), true, `${name} 缺失`);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a v4 store upgrades to v5 without losing formation rows and gets the new column defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level5-'));
  const path = join(dir, 'control.sqlite');
  try {
    const stopped = new PlatformStore(path, { schemaTargetVersion: 4 });
    twoStepFormation(stopped, 'f-level5');
    stopped.close();
    const before = readonly(path);
    try {
      assert.equal(pragmaNumber(before, 'user_version'), 4);
      assert.equal(tableExists(before, 'orchestration_plans'), false);
    } finally {
      before.close();
    }

    const reopened = new PlatformStore(path);
    const snapshot = reopened.formationGet('f-level5');
    reopened.close();
    const ro = readonly(path);
    try {
      assert.equal(pragmaNumber(ro, 'user_version'), CONTROL_SCHEMA_VERSION);
      assert.equal(tableExists(ro, 'orchestration_plans'), true);
      assert.equal(snapshot?.steps.length, 2);
      const row = ro.prepare(
        `SELECT plan_id, plan_version, max_concurrency, degradable, degradations, resolutions, cancel_requested
         FROM formations WHERE formation_id='f-level5'`,
      ).get() as Record<string, unknown>;
      assert.equal(row.plan_id, '');
      assert.equal(row.plan_version, 0);
      assert.equal(row.max_concurrency, 1);
      assert.equal(row.degradable, '{}');
      assert.equal(row.degradations, '[]');
      assert.equal(row.resolutions, '[]');
      assert.equal(row.cancel_requested, 0);
      assert.equal(Number((ro.prepare("SELECT COUNT(*) AS count FROM formation_steps WHERE formation_id='f-level5'").get() as { count: number }).count), 2);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reopening an up-to-date v5 store applies nothing and stays at v5', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level5-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    new PlatformStore(path).close();
    const ro = readonly(path);
    try {
      assert.equal(pragmaNumber(ro, 'user_version'), CONTROL_SCHEMA_VERSION);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 以指定版本建库再重开到默认目标，断言停在 v5 且八张新表都在。 */
const upgradeFrom = (target: number): void => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level5-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path, { schemaTargetVersion: target }).close();
    const stopped = readonly(path);
    try {
      assert.equal(pragmaNumber(stopped, 'user_version'), target);
    } finally {
      stopped.close();
    }
    new PlatformStore(path).close();
    const ro = readonly(path);
    try {
      assert.equal(pragmaNumber(ro, 'user_version'), CONTROL_SCHEMA_VERSION, `从 v${target} 升级后版本不对`);
      for (const name of NEW_TABLES) assert.equal(tableExists(ro, name), true, `从 v${target} 升级后 ${name} 缺失`);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('a store stopped at v1 upgrades to v5 through the normal entry', () => {
  upgradeFrom(1);
});

test('a store stopped at v2 upgrades to v5 through the normal entry', () => {
  upgradeFrom(2);
});

test('a store stopped at v3 upgrades to v5 through the normal entry', () => {
  upgradeFrom(3);
});

test('decision_packages refuses a status outside the closed domain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level5-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    const db = new DatabaseSync(path);
    try {
      assert.throws(() => insertDecisionPackage(db, 'pkg-bad', 'WAITING'), /CHECK constraint failed/);
      insertDecisionPackage(db, 'pkg-ok', 'PENDING');
      assert.equal(Number((db.prepare('SELECT COUNT(*) AS count FROM decision_packages').get() as { count: number }).count), 1);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run_command_outbox refuses a duplicate idempotency key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level5-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    const db = new DatabaseSync(path);
    try {
      insertRunCommand(db, 'msg-1', 'key-1');
      assert.throws(() => insertRunCommand(db, 'msg-2', 'key-1'), /UNIQUE constraint failed/);
      insertRunCommand(db, 'msg-2', 'key-2');
      assert.equal(Number((db.prepare('SELECT COUNT(*) AS count FROM run_command_outbox').get() as { count: number }).count), 2);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('global_stop refuses any singleton id other than 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-level5-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    const db = new DatabaseSync(path);
    try {
      assert.throws(
        () => db.prepare('INSERT INTO global_stop(id, active, epoch) VALUES(2, 1, 1)').run(),
        /CHECK constraint failed/,
      );
      db.prepare('INSERT INTO global_stop(id, active, epoch) VALUES(1, 0, 0)').run();
      assert.equal(Number((db.prepare('SELECT COUNT(*) AS count FROM global_stop').get() as { count: number }).count), 1);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
