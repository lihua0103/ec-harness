import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONTROL_SCHEMA_VERSION, PlatformStore } from '../src/store.js';

const readonly = (path: string): DatabaseSync => new DatabaseSync(path, { readOnly: true, allowExtension: false });

const columnNames = (db: DatabaseSync, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Array<{ name: string }>).map((entry) => entry.name);

/** 老库模拟：已在第 7 级、formation_steps 存在但缺级别列（第 4 级不会再跑）。 */
const dropEscalationLevel = (path: string): void => {
  const bare = new DatabaseSync(path);
  try {
    bare.exec('ALTER TABLE formation_steps DROP COLUMN escalation_level;');
  } finally {
    bare.close();
  }
};

test('a fresh store carries formation_steps.escalation_level', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-step-column-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    const ro = readonly(path);
    try {
      assert.equal(columnNames(ro, 'formation_steps').includes('escalation_level'), true);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reopening an existing v7 store adds the missing escalation_level column', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-step-column-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    dropEscalationLevel(path);
    const roBefore = readonly(path);
    try {
      assert.equal(columnNames(roBefore, 'formation_steps').includes('escalation_level'), false);
      assert.equal(Number((roBefore.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), CONTROL_SCHEMA_VERSION);
    } finally {
      roBefore.close();
    }

    new PlatformStore(path).close();

    const roAfter = readonly(path);
    try {
      assert.equal(columnNames(roAfter, 'formation_steps').includes('escalation_level'), true);
      assert.equal(Number((roAfter.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), CONTROL_SCHEMA_VERSION);
    } finally {
      roAfter.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('repeated opens of the same store stay idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-formation-step-column-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    dropEscalationLevel(path);
    new PlatformStore(path).close();
    new PlatformStore(path).close();
    const ro = readonly(path);
    try {
      const names = columnNames(ro, 'formation_steps');
      assert.equal(names.filter((name) => name === 'escalation_level').length, 1);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
