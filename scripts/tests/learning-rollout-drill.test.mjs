/** EL-17 N2 灰度演练脚本单测：开关默认关（env + 真实代码读取/接线，不只信 env）；静态迁移清单含全部新增 el
 *  迁移且可发现未登记新增；expand-only/幂等 DDL（含 ALTER-only addendum）；静态盘点与故障注入/恢复演练分离，
 *  未真执行不得 ok；真实仓库隔离缺口如实报告并阻断。
 *  纯文件读写/临时目录合成夹具，不连 PG、不执行迁移/生产演练。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MIGRATION_FILES,
  ROLLOUT_FLAGS,
  checkFlagsDefaultOff,
  checkMigrations,
  discoverElMigrations,
  executeFaultInjectionDrill,
  runDrill,
  runStaticInventory,
} from '../ops/learning-rollout-drill.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const drillScript = join(repoRoot, 'scripts', 'ops', 'learning-rollout-drill.mjs');

function writeFile(root, relativePath, content) {
  const full = join(root, relativePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function withTempRoot(run) {
  const root = mkdtempSync(join(tmpdir(), 'lr-drill-'));
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('开关默认关：env 未设置或 0/false/off/no 视为关，任一开启值阻断；真实代码默认关与接线逐开关核验', () => {
  const repo = checkFlagsDefaultOff({});
  assert.equal(repo.ok, true, JSON.stringify(repo.codeProblems));
  assert.equal(repo.checkedFlags, ROLLOUT_FLAGS.length);
  assert.equal(repo.uncoveredFlags.length, 0);
  assert.equal(repo.codeProblems.length, 0);
  for (const value of ['', '0', 'false', 'off', 'no', ' FALSE ']) {
    const env = Object.fromEntries(ROLLOUT_FLAGS.map((flag) => [flag, value]));
    assert.equal(checkFlagsDefaultOff(env).ok, true, `value=${value}`);
  }
  const enabled = checkFlagsDefaultOff({ EDC_ALS_PARTIAL_REBIND_V1: '1' });
  assert.equal(enabled.ok, false);
  assert.deepEqual(enabled.enabled, ['EDC_ALS_PARTIAL_REBIND_V1']);
});

test('默认关代码反例：真实代码读取默认开启或缺真实接线时，即使 env 全关也阻断', () => {
  withTempRoot((root) => {
    writeFile(root, 'scripts/lib/dvp-observation/run-freeze.mjs',
      "export function runFreezeEnabled(env = {}) { const raw = String(env?.DVP_RUN_FREEZE ?? ''); return true; }\n");
    const broken = checkFlagsDefaultOff({}, { root });
    assert.equal(broken.ok, false, '代码默认开启不得因 env 为空而判绿');
    assert.ok(broken.codeProblems.some((problem) => problem.flag === 'DVP_RUN_FREEZE' && problem.reason === 'NOT_DEFAULT_OFF'));
    assert.ok(broken.codeProblems.some((problem) => problem.flag === 'DVP_RUN_FREEZE' && problem.reason === 'WIRING_MISSING'));
  });
});

test('真实仓库静态迁移清单含全部 el 迁移且 expand-only/幂等可重放', () => {
  for (const required of [
    'packages/platform-control/pg/migrations/el-03-consumer-grants.sql',
    'packages/platform-control/pg/migrations/el-06-scheduler-progress.sql',
    'packages/platform-control/pg/migrations/el-16-role-evaluation.sql',
  ]) {
    assert.ok(MIGRATION_FILES.includes(required), `静态清单缺 ${required}`);
  }
  assert.deepEqual(discoverElMigrations(repoRoot), [...MIGRATION_FILES].sort());
  const result = checkMigrations(repoRoot);
  assert.equal(result.ok, true, JSON.stringify(result.problems));
});

test('迁移检查反向：缺失/破坏性 SQL/非幂等 DDL/未登记新增均报问题，ALTER-only 允许', () => {
  withTempRoot((root) => {
    const missing = checkMigrations(root, {
      migrations: ['packages/platform-control/pg/migrations/el-99-missing.sql'],
      verifyDiscovery: false,
    });
    assert.ok(missing.problems.some((problem) => problem.reason === 'MISSING'));

    const destructivePath = 'packages/platform-control/pg/migrations/el-98-destructive.sql';
    writeFile(root, destructivePath, 'alter table sample drop column legacy;\ncreate table if not exists sample (id text primary key);\n');
    const destructive = checkMigrations(root, { migrations: [destructivePath], verifyDiscovery: false });
    assert.ok(destructive.problems.some((problem) => problem.reason === 'DESTRUCTIVE_SQL_FORBIDDEN'));

    const createPath = 'packages/platform-control/pg/migrations/el-97-create.sql';
    writeFile(root, createPath, 'create table sample (id text primary key);\n');
    const nonIdempotent = checkMigrations(root, { migrations: [createPath], verifyDiscovery: false });
    assert.ok(nonIdempotent.problems.some((problem) => problem.reason === 'NOT_IDEMPOTENT_CREATE'));

    const alterPath = 'packages/platform-control/pg/migrations/el-96-alter.sql';
    writeFile(root, alterPath, 'alter table sample add column extra text;\n');
    const badAlter = checkMigrations(root, { migrations: [alterPath], verifyDiscovery: false });
    assert.ok(badAlter.problems.some((problem) => problem.reason === 'NOT_IDEMPOTENT_ADD_COLUMN'));

    const addendumPath = 'packages/platform-control/pg/migrations/el-16-role-evaluation.sql';
    writeFile(root, addendumPath, [
      'alter table role_evaluation_preregistrations add column if not exists tenant_id text;',
      'create index if not exists role_evaluation_preregistrations_binding on role_evaluation_preregistrations(tenant_id);',
    ].join('\n'));
    const addendum = checkMigrations(root, { migrations: [addendumPath], verifyDiscovery: false });
    assert.equal(addendum.ok, true, JSON.stringify(addendum.problems));

    const extraPath = 'packages/platform-control/pg/migrations/el-95-extra.sql';
    writeFile(root, extraPath, 'create table if not exists extra_table (id text primary key);\n');
    const discoveredOnly = checkMigrations(root, { migrations: [], verifyDiscovery: true });
    assert.ok(discoveredOnly.problems.some((problem) => problem.file === extraPath && problem.reason === 'UNLISTED_MIGRATION'));
  });
});

test('本地字面量场景降为 simulation：可报告字面量检测结果，但 executed/ok 恒 false，不得算已执行', () => {
  const result = executeFaultInjectionDrill();
  assert.equal(result.simulation, true);
  assert.equal(result.mode, 'simulation');
  assert.equal(result.executed, false, '字面量场景不是真实执行');
  assert.equal(result.ok, false, '模拟不得 ok=true');
  assert.equal(result.reason, 'LOCAL_LITERAL_SIMULATION_NOT_REAL_EXECUTION');
  assert.equal(result.simulatedOk, true, JSON.stringify(result.scenarios));
  assert.equal(result.scenarios.length, 5);
  assert.deepEqual(result.scenarios.map((scenario) => scenario.name), [
    'timeout_non_complete_isolation',
    'receipt_digest_mismatch',
    'outbox_backlog_and_dead_letter',
    'hanging_write_reservation',
    'recovery_digest_reconcile',
  ]);
  for (const scenario of result.scenarios) {
    assert.equal(scenario.simulation, true, scenario.name);
    assert.equal(scenario.executed, false, scenario.name);
    assert.equal(scenario.injected, true, scenario.name);
    assert.equal(scenario.detected, true, scenario.name);
  }
});

test('真实仓库 drill：开关默认关但隔离缺口如实报告并阻断（执行合成演练但静态缺口未清）', () => {
  const result = runDrill({ env: {}, root: repoRoot });
  assert.equal(result.mode, 'rollout-drill');
  assert.equal(result.flags.ok, true, JSON.stringify(result.flags.codeProblems));
  assert.equal(result.migrations.ok, true);
  assert.equal(result.isolation.ok, false);
  assert.equal(result.isolation.readOnly, true);
  const gapTables = new Set(result.isolation.gaps.map((gap) => gap.table));
  assert.ok(gapTables.has('delivery_final_receipts'));
  assert.ok(gapTables.has('role_evaluation_preregistrations'));
  assert.equal(result.isolation.gaps.length, 26, '真实仓库缺隔离表数应为 26（只报告，不改权限）');
  assert.equal(result.execution.simulation, true, '字面量场景仅为 simulation，不是真实演练');
  assert.equal(result.execution.executed, false, '真实模块/隔离库未执行时 executed 必须 false');
  assert.equal(result.execution.ok, false);
  assert.equal(result.executed, false);
  assert.equal(result.realExecution, false);
  assert.equal(result.ok, false, '隔离缺口未消除且未真实执行时灰度演练不得 PASS');
  assert.equal(result.plan.syntheticOnly, true);

  const env = { ...process.env };
  for (const flag of ROLLOUT_FLAGS) env[flag] = '0';
  const cli = spawnSync(process.execPath, [drillScript], { encoding: 'utf8', env });
  assert.equal(cli.status, 1, '真仓库存在隔离缺口时 CLI 应非零');
  assert.equal(JSON.parse(cli.stdout).ok, false);
});

test('静态盘点与演练分离：未真执行故障注入/恢复时 ok 恒为 false', () => {
  withTempRoot((root) => {
    for (const relativePath of MIGRATION_FILES) {
      writeFile(root, relativePath, 'create table if not exists el_fixture_table (id text primary key);\n');
    }
    writeFile(root, 'packages/platform-control/pg/rls-policies.sql',
      "do $$\ndeclare\n  tenant_tables text[] := array['el_fixture_table'];\nbegin\nend $$;\n");
    writeFile(root, 'packages/platform-knowledge/pg/rls-policies.sql',
      "do $$\ndeclare\n  tenant_tables text[] := array['el_fixture_table'];\nbegin\nend $$;\n");
    writeFile(root, 'scripts/storage-contract/rls/registry.mjs', [
      'export const RLS_REGISTRY = {',
      '  control: [',
      "    rlsEntry('el_fixture_table', 'x'),",
      '  ],',
      '  knowledge: [',
      "    rlsEntry('el_fixture_table', 'x'),",
      '  ],',
      '};',
    ].join('\n'));

    const inventory = runStaticInventory({ env: {}, root });
    assert.equal(inventory.mode, 'static-inventory');
    assert.equal(inventory.executed, false);
    assert.equal(inventory.ok, false, '静态盘点不得 ok=true');
    assert.equal(inventory.staticOk, true, JSON.stringify({ flags: inventory.flags.codeProblems, migrations: inventory.migrations.problems }));

    const notExecuted = runDrill({ env: {}, root, execute: false });
    assert.equal(notExecuted.ok, false, '未真执行故障注入/恢复演练不得 ok');
    assert.equal(notExecuted.executed, false);
    assert.equal(notExecuted.execution.reason, 'FAULT_INJECTION_NOT_EXECUTED');
  });
});

test('合成干净根：静态检查可清洁但本地字面量 simulation 不可算执行，drill 仍 ok=false/exit1', () => {
  withTempRoot((root) => {
    for (const relativePath of MIGRATION_FILES) {
      writeFile(root, relativePath, 'create table if not exists el_fixture_table (id text primary key);\n');
    }
    writeFile(root, 'packages/platform-control/pg/rls-policies.sql',
      "do $$\ndeclare\n  tenant_tables text[] := array['el_fixture_table'];\nbegin\nend $$;\n");
    writeFile(root, 'packages/platform-knowledge/pg/rls-policies.sql',
      "do $$\ndeclare\n  tenant_tables text[] := array['el_fixture_table'];\nbegin\nend $$;\n");
    writeFile(root, 'scripts/storage-contract/rls/registry.mjs', [
      'export const RLS_REGISTRY = {',
      '  control: [',
      "    rlsEntry('el_fixture_table', 'x'),",
      '  ],',
      '  knowledge: [',
      "    rlsEntry('el_fixture_table', 'x'),",
      '  ],',
      '};',
    ].join('\n'));
    const result = runDrill({ env: {}, root });
    assert.equal(result.migrations.ok, true, JSON.stringify(result.migrations.problems));
    assert.equal(result.isolation.ok, true, JSON.stringify(result.isolation));
    assert.equal(result.staticInventory.ok, true);
    assert.equal(result.execution.simulation, true);
    assert.equal(result.execution.executed, false);
    assert.equal(result.execution.ok, false);
    assert.equal(result.executed, false);
    assert.equal(result.realExecution, false);
    assert.equal(result.ok, false, '合成场景不可算执行，drill 不得 ok=true');

    const env = { ...process.env };
    for (const flag of ROLLOUT_FLAGS) env[flag] = '0';
    const cli = spawnSync(process.execPath, [drillScript], { encoding: 'utf8', env });
    assert.equal(cli.status, 1, 'drill 默认非零退出');
    assert.equal(JSON.parse(cli.stdout).ok, false);
  });
});
