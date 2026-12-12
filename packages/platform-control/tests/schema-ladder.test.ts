import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applySchemaLadder, computeSchemaFingerprint, readSchemaVersion, SchemaStepFailure, type SchemaStep } from '../src/schema-ladder.js';
import { applyBaseSchema } from '../src/schema-tables.js';
import { CONTROL_APPLICATION_ID, CONTROL_SCHEMA_STEPS, CONTROL_SCHEMA_VERSION, PlatformStore } from '../src/store.js';

const readonly = (path: string): DatabaseSync => new DatabaseSync(path, { readOnly: true, allowExtension: false });
const pragmaNumber = (db: DatabaseSync, pragma: string): number =>
  Number((db.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown>)[pragma]);
const tableExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
const indexExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type='index' AND name=?").get(name) !== undefined;
const columnExists = (db: DatabaseSync, table: string, column: string): boolean =>
  (db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Array<{ name: string }>).some((entry) => entry.name === column);

/** Fresh store built by the ladder, whose fingerprint every other layout must reproduce. */
const freshStoreFingerprint = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-ladder-fresh-'));
  try {
    const path = join(dir, 'control.sqlite');
    const store = new PlatformStore(path);
    store.close();
    const ro = readonly(path);
    try {
      return computeSchemaFingerprint(ro);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Regress a built store to a pre-ladder v1 layout: drop lease-era objects and one migrated column. */
const regressToV1 = (path: string): void => {
  const bare = new DatabaseSync(path);
  try {
    bare.exec('DROP TABLE run_findings;');
    bare.exec('DROP INDEX runs_idempotency;');
    bare.exec('ALTER TABLE runs DROP COLUMN idempotency_key;');
    bare.exec('PRAGMA user_version=1;');
  } finally {
    bare.close();
  }
};

const modelCatalogRow = () => ({
  catalogId: 'catalog-ladder-test',
  runtimeBundleDigest: 'digest-ladder-test',
  entries: [],
  catalogDigest: 'digest-ladder-test',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

test('an empty store builds to the latest version with the lease tables and a stable fingerprint', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-ladder-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const ro = readonly(path);
    try {
      assert.equal(pragmaNumber(ro, 'user_version'), CONTROL_SCHEMA_VERSION);
      assert.equal(pragmaNumber(ro, 'application_id'), 1162038092);
      assert.equal(tableExists(ro, 'writer_lease'), true);
      assert.equal(tableExists(ro, 'writer_handoffs'), true);
      const fingerprint = computeSchemaFingerprint(ro);
      assert.match(fingerprint, /^[0-9a-f]{64}$/);
      assert.equal(fingerprint, computeSchemaFingerprint(ro));
      assert.equal(fingerprint, freshStoreFingerprint());
    } finally {
      ro.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reopening an up-to-date store runs no ladder step again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-ladder-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    const reopened = new PlatformStore(path, {});
    reopened.close();
    const ro = readonly(path);
    try {
      assert.equal(readSchemaVersion(ro), CONTROL_SCHEMA_VERSION);
      const result = applySchemaLadder(ro, CONTROL_SCHEMA_STEPS, { applicationId: CONTROL_APPLICATION_ID });
      assert.deepEqual(result.applied, []);
      assert.equal(result.version, CONTROL_SCHEMA_VERSION);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a regressed v1 store converges back to the latest version without losing data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-ladder-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    store.modelCatalogPut(modelCatalogRow());
    store.close();
    regressToV1(path);

    const reopened = new PlatformStore(path);
    const ro = readonly(path);
    try {
      assert.equal(pragmaNumber(ro, 'user_version'), CONTROL_SCHEMA_VERSION);
      assert.equal(tableExists(ro, 'run_findings'), true);
      assert.equal(indexExists(ro, 'runs_idempotency'), true);
      assert.equal(columnExists(ro, 'runs', 'idempotency_key'), true);
      assert.equal(reopened.modelCatalogGet()?.catalogId, modelCatalogRow().catalogId);
      // Column order differs after ALTER TABLE ADD COLUMN, so equality proves order independence.
      assert.equal(computeSchemaFingerprint(ro), freshStoreFingerprint());
    } finally {
      ro.close();
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a store claiming a newer schema version than this build is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-ladder-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    const bare = new DatabaseSync(path);
    try {
      bare.exec('PRAGMA user_version=99;');
    } finally {
      bare.close();
    }
    assert.throws(() => new PlatformStore(path), /PLATFORM_STORE_IDENTITY_MISMATCH/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failing ladder step rolls back its own transaction and leaves the previous version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-ladder-'));
  const path = join(dir, 'ladder.sqlite');
  try {
    const db = new DatabaseSync(path);
    try {
      const steps: SchemaStep[] = [
        { version: 1, name: 'base', convergent: true, apply: applyBaseSchema },
        {
          version: 2,
          name: 'half',
          convergent: false,
          apply: (stepDb) => {
            stepDb.exec('CREATE TABLE half_done(x INTEGER)');
            throw new Error('boom');
          },
        },
      ];
      assert.throws(
        () => applySchemaLadder(db, steps, { applicationId: CONTROL_APPLICATION_ID }),
        (error: unknown) => {
          assert.ok(error instanceof SchemaStepFailure);
          assert.equal(error.version, 2);
          assert.match(error.message, /SCHEMA_STEP_FAILED version=2 name=half/);
          return true;
        },
      );
      assert.equal(pragmaNumber(db, 'user_version'), 1);
      assert.equal(tableExists(db, 'half_done'), false);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('four processes opening the same fresh store concurrently all succeed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-ladder-'));
  const path = join(dir, 'control.sqlite');
  try {
    // 同一尚不存在的库路径：4 个子进程同时各开一次并关闭；探测/主连接的 busy timeout
    // 保证并发首开不会立刻报 database is locked。
    const code = `const { PlatformStore } = require('./src/store.ts'); const store = new PlatformStore(${JSON.stringify(path)}); store.close();`;
    const children = Array.from({ length: 4 }, () =>
      spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', '-e', code], { cwd: process.cwd(), timeout: 60000 }),
    );
    const exits = await Promise.all(children.map((child, index) => new Promise<{ index: number; code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`concurrent opener ${index} did not exit within 60s`));
      }, 60000);
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('exit', (exitCode) => { clearTimeout(timer); resolve({ index, code: exitCode, stdout, stderr }); });
    })));
    for (const exit of exits) {
      const stdoutTail = exit.stdout.slice(-4000);
      const stderrTail = exit.stderr.slice(-4000);
      assert.equal(exit.code, 0, `child ${exit.index} exited ${exit.code}: stdout tail: ${stdoutTail}; stderr tail: ${stderrTail}`);
    }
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
