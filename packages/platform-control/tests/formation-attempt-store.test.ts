import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore } from '../src/store.js';
import {
  formationAttemptByRun,
  formationAttemptInsert,
  formationAttemptList,
  formationAttemptSettle,
  type FormationStepAttemptRecord,
} from '../src/formation-attempt-store.js';

/** 独立写连接：PlatformStore 负责建表，模块函数直接收这条连接。 */
const writable = (path: string): DatabaseSync => new DatabaseSync(path, { allowExtension: false });

const attemptRecord = (
  stepId: string,
  attempt: number,
  overrides: Partial<FormationStepAttemptRecord> = {},
): FormationStepAttemptRecord => ({
  formationId: 'formation-1',
  stepId,
  attempt,
  runId: `run-${stepId}-${attempt}`,
  outcome: null,
  claimedAt: '2026-01-01T00:00:00.000Z',
  settledAt: null,
  ...overrides,
});

test('attempts round-trip with unsettled nulls and list by step_id then attempt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-attempt-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      formationAttemptInsert(db, attemptRecord('review', 1));
      formationAttemptInsert(db, attemptRecord('draft', 2, { runId: 'run-draft-2' }));
      formationAttemptInsert(db, attemptRecord('draft', 1, { runId: 'run-draft-1' }));
      const list = formationAttemptList(db, 'formation-1');
      assert.deepEqual(list.map((entry) => `${entry.stepId}:${entry.attempt}`), ['draft:1', 'draft:2', 'review:1']);
      assert.equal(list[0].outcome, null);
      assert.equal(list[0].settledAt, null);
      assert.equal(formationAttemptByRun(db, 'run-draft-2')?.stepId, 'draft');
      assert.equal(formationAttemptByRun(db, 'run-draft-2')?.attempt, 2);
      assert.equal(formationAttemptByRun(db, 'run-absent'), undefined);
      assert.deepEqual(formationAttemptList(db, 'formation-absent'), []);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settling an attempt succeeds once and a second settlement is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-attempt-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      formationAttemptInsert(db, attemptRecord('draft', 1));
      assert.equal(
        formationAttemptSettle(db, 'formation-1', 'draft', 1, 'DONE', '2026-01-01T00:05:00.000Z'),
        true,
      );
      // 已结算：再按另一结局结算不生效，原结局保持不变。
      assert.equal(
        formationAttemptSettle(db, 'formation-1', 'draft', 1, 'FAILED', '2026-01-01T00:06:00.000Z'),
        false,
      );
      const settled = formationAttemptList(db, 'formation-1')[0];
      assert.equal(settled.outcome, 'DONE');
      assert.equal(settled.settledAt, '2026-01-01T00:05:00.000Z');
      // 不存在的尝试同样 false 且零写入。
      assert.equal(
        formationAttemptSettle(db, 'formation-1', 'draft', 2, 'DONE', '2026-01-01T00:07:00.000Z'),
        false,
      );
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a duplicate (formation, step, attempt) is rejected by the primary key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-attempt-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      formationAttemptInsert(db, attemptRecord('draft', 1));
      assert.throws(() => formationAttemptInsert(db, attemptRecord('draft', 1)), /UNIQUE/);
      assert.equal(formationAttemptList(db, 'formation-1').length, 1);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a settled attempt keeps its outcome while other steps stay untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-attempt-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const db = writable(path);
    try {
      formationAttemptInsert(db, attemptRecord('draft', 1, { runId: 'run-d', outcome: 'CANCELLED', settledAt: '2026-01-01T00:01:00.000Z' }));
      formationAttemptInsert(db, attemptRecord('draft', 2, { runId: 'run-d2' }));
      formationAttemptInsert(db, attemptRecord('review', 1, { runId: 'run-r' }));
      assert.equal(
        formationAttemptSettle(db, 'formation-1', 'review', 1, 'UNKNOWN', '2026-01-01T00:04:00.000Z'),
        true,
      );
      const list = formationAttemptList(db, 'formation-1');
      assert.deepEqual(list.map((entry) => entry.outcome), ['CANCELLED', null, 'UNKNOWN']);
      assert.equal(formationAttemptByRun(db, 'run-d2')?.outcome, null);
      assert.equal(formationAttemptByRun(db, 'run-d')?.settledAt, '2026-01-01T00:01:00.000Z');
    } finally {
      db.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
