import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONTROL_SCHEMA_VERSION, PlatformStore } from '../src/store.js';

interface CliResult { status: number; stdout: string; stderr: string }

/** 在包根用 tsx 跑迁移命令行；设超时，超时会被 spawnSync 记为 signal 退出。 */
const runCli = (args: string[]): CliResult => {
  const result = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/migrate-cli.ts', ...args], {
    encoding: 'utf8',
    timeout: 120000,
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

interface TableCount { table: string; rows: number }

const modelCatalogRow = () => ({
  catalogId: 'catalog-migrate-test',
  runtimeBundleDigest: 'digest-migrate-test',
  entries: [],
  catalogDigest: 'digest-migrate-test',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

/** 造一个「旧库」：先建到最新并写一行 model_catalog，再手动降回 v1 布局（删一张表、
 *  一个索引、一列，user_version 拨回 1）。 */
const makeOldV1Store = (path: string): void => {
  const store = new PlatformStore(path);
  store.modelCatalogPut(modelCatalogRow());
  store.close();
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

const readReport = (path: string): { before: { tables?: TableCount[] }; after: { tables?: TableCount[] }; appliedSteps: number[]; target: number; rowsPreserved: boolean; finishedAt: string } =>
  JSON.parse(readFileSync(path, 'utf8'));

test('dry-run on a missing store prints a plan and creates no file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-migrate-cli-'));
  const path = join(dir, 'absent.sqlite');
  try {
    const result = runCli(['--store', path, '--dry-run']);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /库不存在，将按阶梯创建/);
    assert.match(result.stdout, new RegExp('目标版本：' + CONTROL_SCHEMA_VERSION));
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dry-run on a regressed v1 store reports current and target versions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-migrate-cli-'));
  const path = join(dir, 'old.sqlite');
  try {
    makeOldV1Store(path);
    const result = runCli(['--store', path, '--dry-run']);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /当前版本：1/);
    assert.match(result.stdout, new RegExp('目标版本：' + CONTROL_SCHEMA_VERSION));
    assert.match(result.stdout, /1 base/);
    assert.match(result.stdout, /2 writer-lease/);
    const ro = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(Number((ro.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), 1);
    } finally {
      ro.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a real migration upgrades, preserves row counts and writes the report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-migrate-cli-'));
  const path = join(dir, 'old.sqlite');
  const reportPath = join(dir, 'report.json');
  try {
    makeOldV1Store(path);
    const result = runCli(['--store', path, '--report', reportPath]);
    assert.equal(result.status, 0, `stderr: ${result.stderr}`);
    const report = readReport(reportPath);
    assert.equal(report.rowsPreserved, true);
    assert.equal(report.appliedSteps.includes(2), true);
    assert.equal(report.target, CONTROL_SCHEMA_VERSION);
    // 迁移前已有的表，迁移后条数一致。
    for (const entry of report.before.tables ?? []) {
      const afterEntry = (report.after.tables ?? []).find((candidate) => candidate.table === entry.table);
      assert.ok(afterEntry !== undefined, `missing table ${entry.table}`);
      assert.equal(afterEntry.rows, entry.rows);
    }
    // 迁移前的数据行还在。
    const store = new PlatformStore(path);
    try {
      assert.equal(store.modelCatalogGet()?.catalogId, modelCatalogRow().catalogId);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unknown target versions and downgrades are refused with distinct exit codes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-migrate-cli-'));
  const oldPath = join(dir, 'old.sqlite');
  const latestPath = join(dir, 'latest.sqlite');
  try {
    makeOldV1Store(oldPath);
    assert.equal(runCli(['--store', oldPath, '--target', '99', '--dry-run']).status, 2);
    new PlatformStore(latestPath).close();
    assert.equal(runCli(['--store', latestPath, '--target', '1', '--dry-run']).status, 3);
    assert.match(runCli(['--store', latestPath, '--target', '1', '--dry-run']).stderr, /不支持降级/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
