/** 建表阶梯覆盖性（第 8 级）：原先把候选工件来源、就绪条件、异常目录、上下文预算、平级复核、
 *  项目档案、身份接入、隔离取证、角色模型路由、发布默认指针、场景目录/队形声明、决策策略这 12 个
 *  apply 留给懒建表或 PG 生成器补跑；现全部挂进 CONTROL_SCHEMA_STEPS 第 8 级，另挂企业域 4 个
 *  applier（租户目录、资产目录、SLO 目标、发布兼容窗/灰度计划）。本测试锁定三件事：
 *  空库一次建全这些表、user_version 为 8、src/ 里任何 CREATE TABLE IF NOT EXISTS 都不再漏在阶梯外。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { CONTROL_SCHEMA_VERSION, PlatformStore } from '../src/store.js';

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = resolve(here, '../src');

/** 第 8 级负责的 16 个 apply 直接建出的全部表（共 20 张）。 */
const LEVEL8_TABLES = [
  'artifact_provenance',            // candidate-provenance
  'ready_conditions',               // readiness
  'readiness_observations',         // readiness
  'fault_catalog',                  // fault-catalog
  'context_budgets',                // context-budget
  'peer_review_runs',               // peer-review
  'project_profile',                // project-profile
  'identity_blocker_state',         // tenant-channel
  'membership_channel_events',      // tenant-channel
  'isolation_evidence',             // isolation
  'role_model_routing',             // role-model-routing
  'release_default_pointer',        // default-pointer
  'scenario_catalog',               // scenario-catalog
  'formation_declaration',          // scenario-catalog
  'decision_policy',                // decision-policy
  'tenant_directory',               // tenant-directory
  'asset_catalog',                  // asset-catalog
  'slo_targets',                    // slo-targets
  'release_compat_window',          // release-compat-window
  'release_rollout_plan',           // release-compat-window
];

/** 第 9 级负责的 2 个 applier 直接建出的全部表（共 5 张）：ENT-02 区域拓扑与 ENT-03 多维配额。 */
const LEVEL9_TABLES = [
  'region_topology',                // region-topology
  'region_data_authority',          // region-topology
  'region_replica_grant',           // region-topology
  'quota_policy',                   // quota-governor
  'quota_usage',                    // quota-governor
];

/** 第 10 级负责的 7 个 applier 直接建出的全部表（共 7 张）：撤回水位、回退窗口、演练登记、保留策略、集成登记、写入台账与资产影响处置。 */
const LEVEL10_TABLES = [
  'release_withdrawals',            // release-withdrawal
  'rollback_window',                // rollback-window
  'restore_drills',                 // restore-drill（OPS-03）
  'retention_policies',             // retention-policy
  'integration_connectors',         // connector-store
  'integration_write_ledger',       // pg-write-ledger
  'asset_impact_actions',           // asset-impact（ENT-04）
];

/** 第 11 级负责的表：原生会话治理（ADR-0014 §5）的平台侧主体撤权登记。 */
const LEVEL11_TABLES = [
  'governed_session_subjects',      // store.ts applyLevel11
];

const readonly = (path: string): DatabaseSync => new DatabaseSync(path, { readOnly: true, allowExtension: false });
const userVersion = (db: DatabaseSync): number => Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
const tableExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;

/** 递归列出 src 下的 .ts 源文件（不含 node_modules，src 里也没有）。 */
function sourceFiles(root: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    const full = join(root, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (extname(name) === '.ts') out.push(full);
  }
  return out;
}

const tableNamesInFile = (file: string): string[] =>
  [...readFileSync(file, 'utf8').matchAll(/CREATE TABLE IF NOT EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]!);
const applierNamesInFile = (file: string): string[] =>
  [...readFileSync(file, 'utf8').matchAll(/export function (apply[A-Za-z0-9]*Schema)\s*\(/g)].map((m) => m[1]!);

/** 在临时目录里用 PlatformStore 建一个新库，回调里检查完即销毁。 */
function withFreshStore(run: (db: DatabaseSync, path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-steps-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    const db = readonly(path);
    try {
      run(db, path);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('空库建到第 11 级：各级 apply 的表全部存在', () => {
  withFreshStore((db) => {
    for (const table of [...LEVEL8_TABLES, ...LEVEL9_TABLES, ...LEVEL10_TABLES, ...LEVEL11_TABLES]) {
      assert.equal(tableExists(db, table), true, `阶梯未建表 ${table}`);
    }
    assert.equal(userVersion(db), 11);
    assert.equal(userVersion(db), CONTROL_SCHEMA_VERSION);
  });
});

test('重复打开同一库不报错，user_version 仍为 11（幂等）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-schema-steps-'));
  const path = join(dir, 'control.sqlite');
  try {
    new PlatformStore(path).close();
    new PlatformStore(path).close();
    const db = readonly(path);
    try {
      assert.equal(userVersion(db), 11);
      for (const table of [...LEVEL8_TABLES, ...LEVEL9_TABLES, ...LEVEL10_TABLES, ...LEVEL11_TABLES]) {
        assert.equal(tableExists(db, table), true, `重开后缺表 ${table}`);
      }
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('覆盖性：src/ 里每个 apply*Schema 建的每张表都已由阶梯建出', () => {
  const storeSource = readFileSync(resolve(srcRoot, 'store.ts'), 'utf8');
  const gaps: string[] = [];
  withFreshStore((db) => {
    for (const file of sourceFiles(srcRoot)) {
      // 表级：任何 CREATE TABLE IF NOT EXISTS 都必须已存在于空库（防止新表再漏）。
      for (const table of tableNamesInFile(file)) {
        if (!tableExists(db, table)) gaps.push(`${file}: 表 ${table} 未由阶梯建出`);
      }
      // 入口级：未在 store.ts 里显名的 apply*Schema，其模块自建的表必须已被阶梯（经聚合入口）建出。
      for (const name of applierNamesInFile(file)) {
        if (storeSource.includes(name)) continue;
        for (const table of tableNamesInFile(file)) {
          if (!tableExists(db, table)) gaps.push(`${name}（${file}）建的表 ${table} 未挂进 CONTROL_SCHEMA_STEPS`);
        }
      }
    }
  });
  // task-state 的两张表已随第 8 级挂入阶梯（store.ts 的 applyLevel8 调用 applyTaskStateSchema），
  // 例外清单清空：任何漏项都直接失败。
  assert.deepEqual(gaps, []);
});
