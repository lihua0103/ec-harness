/** S6 诊断性特征测试（只取证，不预设成败）：连真实 PostgreSQL，在两种建库口径下各走一遍
 *  「建工单 → 建 Run」，把 createWorkRun 的结果（成功 runId 或首个错误的 code + message 原文）
 *  落成证据 JSON 写进本轮独占临时子目录并读回断言（绝不写仓库 evidence/）。背景：控制面连真
 *  PG 时建 Run 500、runs/input_baselines 0 行，日志只见 25P02（事务已中止），首个真错误被顶掉；
 *  本测试用于拿到两口径下各自的第一个错误。库名带 pid+随机后缀，绝不碰 ecpgctl_test 等既有测试库。 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { PgConnection } from '../src/pg/pg-connection.js';
import { createFixtureDatabase } from './pg-fixture.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { PlatformControlService, type RunExecutor, type RunLaunch, type RunOutcome } from '../src/service.js';
import { openControlStore } from '../src/bootstrap.js';
import { validateConfig } from '../src/config.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { parseScenario, type Scenario } from '../src/scenarios/scenario-schema.js';
import { createScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { draft, withDescriptor } from './helpers.js';

// 连接配置只认隔离运行器本轮注入：任何探测/写入/before 之前经统一入口 requireIsolatedPg 校验，
// 缺本轮标志或不一致在 import 阶段即抛错硬拒，绝不回落连共享/普通 PG（无任何默认连接值）。
const isolatedPg = requireIsolatedPg();

// 本文件断言门面 clone 策略语义（控制存储经 PlatformStore 门面按 storePath 派生库供给，见
// runScenario 注释）：任何 store 构造之前强制切回 clone，after 里删除。
process.env.EC_TEST_CONTROL_FACADE = 'clone';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PG_DIR = join(REPO_ROOT, 'packages', 'platform-control', 'pg');

/** 逐字取自实际包装器 scripts/lib/isolated-pg.cjs 的标记文件名与归属值：只作核对，不猜测路径。 */
const WRAPPER_MARKER_FILE = '.isolated-pg-owner.json';
const WRAPPER_MARKER_OWNER = 'scripts/lib/isolated-pg.cjs';

// 库名唯一（pid + 随机后缀），避免与并行 PG 测试互相 DROP，也不与既有 ecpgctl_test 等重名。
const DB_CTL = `ecctlx_repro_ctl_${process.pid}_${randomBytes(3).toString('hex')}`;
const DB_LADDER = `ecctlx_repro_ladder_${process.pid}_${randomBytes(3).toString('hex')}`;

// 口令是包装器随机 base64（含 +/= 等保留字符）：与 pg-fixture 同口径 encodeURIComponent 后再拼。
const connectionString = (database: string): string =>
  `postgresql://${isolatedPg.user}:${encodeURIComponent(isolatedPg.password)}@${isolatedPg.host}:${isolatedPg.port}/${database}`;
const OPERATOR: Principal = { actorId: 'session:pg-repro', kind: 'operator' };

/** 12 张补表 DDL：逐字取自 scripts/lib/trn-05-real/pg-scratch.mjs，PG 梯子差额（src 各 ensure
 *  模块的 CREATE TABLE IF NOT EXISTS；schema-ladder.sql 与 control-schema.sql 均未覆盖）。 */
const MISSING_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS asset_impact_actions(
  asset_id TEXT NOT NULL,
  impact_ref TEXT NOT NULL,
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  disposition TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(asset_id, impact_ref)
);
CREATE TABLE IF NOT EXISTS autonomy_relaxations(
  package_id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  action TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  CHECK(state IN ('PENDING','CONFIRMED','REJECTED'))
);
CREATE TABLE IF NOT EXISTS consult_conclusions(
  run_id TEXT PRIMARY KEY,
  formation_id TEXT,
  step_id TEXT,
  body TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deadlock_arbitrations(
  arbitration_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  ruled_key TEXT NOT NULL,
  verdict TEXT NOT NULL,
  evidence_refs TEXT NOT NULL,
  remaining TEXT NOT NULL,
  ruled_by TEXT NOT NULL,
  ruled_at TEXT NOT NULL,
  CHECK(verdict IN ('producer','reviewer'))
);
CREATE TABLE IF NOT EXISTS defect_patterns(
  pattern_id TEXT PRIMARY KEY,
  finding_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  owner_role_id TEXT NOT NULL,
  source_run_id TEXT NOT NULL,
  occurrences INTEGER NOT NULL,
  state TEXT NOT NULL,
  proposed_by TEXT NOT NULL,
  proposed_at TEXT NOT NULL,
  verified_by TEXT,
  verified_at TEXT,
  note TEXT,
  CHECK(state IN ('CANDIDATE','VERIFIED','REJECTED'))
);
CREATE TABLE IF NOT EXISTS project_profile_center_bindings(
  project_id TEXT NOT NULL,
  center_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  bound_by TEXT NOT NULL,
  bound_at TEXT NOT NULL,
  PRIMARY KEY(project_id, center_id)
);
CREATE TABLE IF NOT EXISTS relay_handoffs(
  handoff_id TEXT PRIMARY KEY,
  formation_id TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  from_app_id TEXT NOT NULL,
  to_app_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  registration_key TEXT NOT NULL,
  accepted INTEGER NOT NULL,
  note TEXT,
  at TEXT NOT NULL,
  CHECK(accepted IN (0,1))
);
CREATE TABLE IF NOT EXISTS restore_drills(
  drill_id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  executed_at TEXT NOT NULL,
  steps INTEGER NOT NULL,
  passed INTEGER NOT NULL,
  evidence_ref TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS revision_verifications(
  verification_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  finding_keys TEXT NOT NULL,
  original_ref TEXT NOT NULL,
  original_digest TEXT NOT NULL,
  revised_ref TEXT NOT NULL,
  revised_digest TEXT NOT NULL,
  change_note TEXT NOT NULL,
  changed_lines INTEGER NOT NULL,
  verified_by TEXT NOT NULL,
  verified_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS run_context_summaries(
  run_id TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_budget_extensions(
  extension_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  field TEXT NOT NULL,
  previous INTEGER NOT NULL,
  next INTEGER NOT NULL,
  reason TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  CHECK(field IN ('maxSteps','maxTokens','maxDurationMs'))
);
CREATE TABLE IF NOT EXISTS work_cancellations(
  work_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  cancelled_by TEXT NOT NULL,
  cancelled_at TEXT NOT NULL,
  run_ids TEXT NOT NULL,
  unsettled TEXT NOT NULL
);
`;

const tempRoots: string[] = [];

/** 包装器本轮 tmp 守卫：TEMP/TMP/TMPDIR 必须同指隔离运行器本轮 run-<runId>/tmp（真实目录，
 *  非软链/重定向），父目录归属标记 owner/runId 与本轮一致才放行；标记逐字核对实际包装器，
 *  缺失或不符一律拒绝——禁止共享或猜测任何临时路径。 */
const wrapperTmpRoot = (): string => {
  const resolved = new Set(['TEMP', 'TMP', 'TMPDIR'].map((key) => resolve(process.env[key] ?? '')));
  const [tmpRoot] = [...resolved];
  if (tmpRoot === undefined || resolved.size !== 1) {
    throw new Error(`TEMP/TMP/TMPDIR 未同时指向本轮同一目录：${[...resolved].join(' | ')}`);
  }
  const runDir = dirname(tmpRoot);
  // 目录名与本轮 runId 精确相等（requireIsolatedPg 已保证其为 12 位小写 hex），与下方标记
  // runId 构成「目录名/标记/环境」三方同源，不认任何猜测的 run 目录。
  if (basename(tmpRoot) !== 'tmp' || basename(runDir) !== `run-${process.env.EC_TEST_PG_RUN}`) {
    throw new Error(`本轮 tmp 不在隔离运行器本轮 run-${process.env.EC_TEST_PG_RUN}/tmp 内：${tmpRoot}`);
  }
  for (const dir of [tmpRoot, runDir]) {
    const stats = lstatSync(dir);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`本轮目录 ${dir} 是软链或非真实目录，拒绝在其下落任何临时产物`);
    }
  }
  const markerPath = join(runDir, WRAPPER_MARKER_FILE);
  let marker: { owner?: unknown; runId?: unknown } | null = null;
  try {
    marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { owner?: unknown; runId?: unknown };
  } catch {
    // 标记缺失或损坏：保持 null，走下面统一拒绝。
  }
  if (marker === null || marker.owner !== WRAPPER_MARKER_OWNER || marker.runId !== process.env.EC_TEST_PG_RUN) {
    throw new Error(`本轮归属标记缺失或与实际包装器不符：${markerPath}`);
  }
  return tmpRoot;
};

const tempDir = (): string => {
  const root = mkdtempSync(join(wrapperTmpRoot(), 'pg-create-run-repro-'));
  tempRoots.push(root);
  return root;
};

/** psql 元命令（\encoding 等以 \ 开头的行）不是 SQL，驱动执行前逐行剔除（照 pg-scratch.mjs）。 */
const readLadderSql = (name: string): string =>
  readFileSync(join(PG_DIR, name), 'utf8')
    .split('\n')
    .filter((line) => line.trimStart().charCodeAt(0) !== 92)
    .join('\n');

const applySql = (database: string, sql: string): void => {
  const conn = new PgConnection(connectionString(database));
  try {
    conn.exec(sql);
  } finally {
    conn.close();
  }
};

/** 建 Run 结果的证据形态：成功记 runId；失败记 code（PlatformError 的 code / 普通 Error 的
 *  name）+ message 原文，底层驱动带 SQLSTATE（.code 属性）时一并记。 */
type RunCreationEvidence =
  | { ok: true; runId: string }
  | { ok: false; code: string; message: string; sqlstate?: string };

interface ScenarioEvidence {
  database: string;
  dbPolicy: string;
  result: RunCreationEvidence;
}

/** 每次派发挂起一个结果句柄，由用例决定何时晚到；本测试只走到建 Run 落库，不需要真正执行。 */
class DeferredExecutor implements RunExecutor {
  readonly kind = 'pg-repro-deferred';
  readonly resolvers: Array<(outcome: RunOutcome) => void> = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    let resolve!: (outcome: RunOutcome) => void;
    const outcome = new Promise<RunOutcome>((done) => { resolve = done; });
    this.resolvers.push(resolve);
    return { launchId: input.launchId ?? `launch-pg-repro-${this.resolvers.length}`, fencingToken: input.fencingToken ?? 1, outcome };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const scenarioOf = (id: string): Scenario => parseScenario({
  id,
  apps: ['ec.dvp'],
  inputArtifacts: ['case'],
  deliverables: ['report'],
  defaultFormation: 'single-direct',
  requiredRoles: ['clinical.dm'],
  riskLevel: 'D20',
  verification: { status: 'pending' },
});

/** 捕获一次同步 createWorkRun 的结果：成功/失败都不抛出，交由证据落盘。 */
const captureCreateRun = (service: PlatformControlService, workId: string): RunCreationEvidence => {
  try {
    const run = service.createWorkRun(workId, { goal: 'PG 复现探针' }, OPERATOR);
    return { ok: true, runId: run.runId };
  } catch (error) {
    if (error instanceof PlatformError) {
      return { ok: false, code: error.code, message: error.message };
    }
    const err = error as Error & { code?: string };
    const base = { ok: false as const, code: err.name ?? 'UnknownError', message: err.message ?? String(error) };
    // sqlstate 仅在底层驱动确实带 SQLSTATE 时写入：undefined 值入 JSON 会被丢键，读回断言会假失败。
    return err.code === undefined ? base : { ...base, sqlstate: err.code };
  }
};

/** 单场景：openControlStore 注入 PG store；建应用/发布/工单（断言成功），
 *  再捕获建 Run 结果并收尾。夹具照 control-pg-wiring + b2-orc02 的既有口径。
 *  隔离：控制存储统一走 PlatformStore 门面，库名由 resolveStorePath 派生（controlPgUrl 的库段
 *  不参与派生），两场景必须各给一份 storePath，否则同进程落同一派生库，场景 B 会因
 *  场景 A 已初始化的 ec.dvp 默认指向而报 APP_DEFAULT_REVISION_STALE。 */
const runScenario = (database: string, dbPolicy: string): ScenarioEvidence => {
  const wiring = openControlStore(
    validateConfig({ controlPgUrl: connectionString(database), storePath: join(tempDir(), 'pg-store.sqlite') }),
    { env: {} },
  );
  assert.ok(wiring.store !== undefined, `场景库 ${database} 应装配出 PG store`);
  const registry = createScenarioRegistry({ roleExists: () => true });
  const scenario = scenarioOf('scenario.pg-repro');
  registry.register(scenario, { purpose: 'evaluation' });
  const service = new PlatformControlService(join(tempDir(), 'control.sqlite'), new DeferredExecutor(), undefined, {
    store: wiring.store,
    artifactRoot: wiring.artifactRoot,
    scenarios: registry,
    requireArtifacts: false,
  });
  let result: RunCreationEvidence;
  try {
    service.registerApp(withDescriptor(draft('ec.dvp'), { defaultScenario: scenario.id }), OPERATOR);
    service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, OPERATOR);
    service.setFormationEnabled(true);
    const work = service.createWork(
      { projectId: 'SYN-REPRO', appId: 'ec.dvp', appVersion: '1.0.0', title: 'PG 建 Run 复现' },
      OPERATOR,
    );
    assert.ok(work.workId, 'createWork 应返回 workId');
    result = captureCreateRun(service, work.workId);
  } finally {
    service.close();
    wiring.store?.close();
  }
  return { database, dbPolicy, result };
};

before(() => {
  // 首句先验本轮包装器 tmp（wrapperTmpRoot）：任何记账/建库之前硬拒，非隔离环境一个库都不建。
  wrapperTmpRoot();
  // 两库经统一建库入口只建不删（延迟删库记账随入口完成）：库名本轮唯一，无重名可清。
  for (const database of [DB_CTL, DB_LADDER]) {
    createFixtureDatabase({ prefix: 'repro', name: database });
  }
  // 场景 A（wiring 口径）：一份 control-schema.sql。
  applySql(DB_CTL, readFileSync(join(PG_DIR, 'control-schema.sql'), 'utf8'));
  // 场景 B（梯子口径）：identity + schema-ladder，再逐字补 12 张差额表。
  applySql(DB_LADDER, [readLadderSql('identity.sql'), readLadderSql('schema-ladder.sql'), MISSING_TABLES_SQL].join('\n'));
});

after(() => {
  delete process.env.EC_TEST_CONTROL_FACADE;
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

test('两种建库口径各建一次 Run 并把结果落成证据 JSON', () => {
  const scenarioA = runScenario(DB_CTL, 'pg/control-schema.sql 一份');
  const scenarioB = runScenario(DB_LADDER, 'pg/identity.sql + pg/schema-ladder.sql + 12 张补表');
  const payload = { capturedAt: new Date().toISOString(), scenarioA, scenarioB };
  // 证据只写本轮独占子目录并读回断言，绝不写仓库 evidence/；临时产物由 after 的 tempRoots 回收。
  const evidencePath = join(tempDir(), 'pg-create-run-repro-evidence.json');
  writeFileSync(evidencePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  // 特征测试：不预设成功还是失败，只要两场景都拿到明确结果且证据写出后能原样读回。
  assert.ok(scenarioA.result, '场景 A 未拿到建 Run 结果');
  assert.ok(scenarioB.result, '场景 B 未拿到建 Run 结果');
  assert.ok(existsSync(evidencePath), '证据文件未写出');
  assert.deepEqual(JSON.parse(readFileSync(evidencePath, 'utf8')), payload, '读回的证据与内存 payload 不一致');
  console.log(`[场景 A] ${scenarioA.dbPolicy} → ${JSON.stringify(scenarioA.result)}`);
  console.log(`[场景 B] ${scenarioB.dbPolicy} → ${JSON.stringify(scenarioB.result)}`);
});
