/** 新基线来源可靠性（DMDBD-02 / R2-P r4 CR01）回归：
 *  ① 服务真实入口（隔离 PG）：createWorkRun 冻结的 Work 基线 profileRevision 只取「已确认
 *     且来源可靠」的最新版本——无档案省略、仅草稿省略、最新 confirmed 来源为纯空白时跨版本
 *     回落到更早可靠版、confirmed 对照。不经 latestConfirmed 直测替代服务入口；种子数据在
 *     本轮专属 schema 内先于服务启动直落库（不删列/删表/无条件 DML），断言全走公开入口。
 *  ② store 级游标回归（PG fixture）：latestConfirmed 版本降序 keyset 游标跨批回落，
 *     制表/换行/全角空格/BOM/nbsp/ASCII 空格等纯空白来源行一律不参与，全无效返回 undefined。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { PgConnection } from '../src/pg/pg-connection.js';
import { resolveControlStoreTarget } from '../src/pg/control-store-target.js';
import { isIsolatedTestRun } from '../src/pg/isolated-test-target.js';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PROJECT_PROFILE_SCHEMA_DDL } from '../src/project/profile-schema.js';
import {
  PROFILE_FIELD_KEYS,
  ProjectProfileStore,
  type ProfileFields,
  type SourceRevision,
} from '../src/project/profile.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const operator: Principal = { actorId: 'session:pp-baseline', kind: 'operator' };

const field = (value: string) => ({
  value,
  confidence: 0.95,
  needsConfirmation: false,
  evidence: [{ kind: 'protocol' as const, locator: 'p.1', digest: 'digest-1' }],
});

/** 十字段全填：落库 profile 列的合法 JSON（decode 读回时 validateProfileFields 可过）。 */
const fieldsJson = (): string => {
  const base: { -readonly [K in keyof ProfileFields]?: ProfileFields[K] } = {};
  for (const key of PROFILE_FIELD_KEYS) base[key] = field(`${key}-v1`);
  return JSON.stringify(base);
};

const fieldsObj = (): ProfileFields => JSON.parse(fieldsJson()) as ProfileFields;

const sources = (protocolVersion: string, alsVersion: string): SourceRevision => ({
  protocolVersion,
  alsVersion,
});

/** 9 列全形表（先行建出，PROJECT_PROFILE_SCHEMA_DDL 的 IF NOT EXISTS 随后全部跳过）。 */
const FULL_SHAPE_CREATE = `CREATE TABLE IF NOT EXISTS project_profile(
      project_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version >= 1),
      profile TEXT NOT NULL,
      confidence TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('draft','confirmed')),
      created_at TEXT NOT NULL,
      applicability TEXT,
      source_protocol_version TEXT,
      source_als_version TEXT,
      PRIMARY KEY(project_id, version)
    )`;

const INSERT_ROW =
  'INSERT INTO project_profile(project_id, version, profile, confidence, status, created_at, applicability, source_protocol_version, source_als_version) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)';

const insertRow = (
  db: PgConnection,
  projectId: string,
  version: number,
  status: 'draft' | 'confirmed',
  protocolVersion: string,
  alsVersion: string,
): void => {
  db.prepare(INSERT_ROW).run(
    projectId, version, fieldsJson(), '{}', status, '2026-01-01T00:00:00.000Z', protocolVersion, alsVersion,
  );
};

/** 直落任意 profile JSON 的 confirmed 历史行（误标行口径：append 按资格门拒收，只能按历史行直落）。 */
const insertRaw = (
  db: PgConnection,
  projectId: string,
  version: number,
  profileJson: string,
  protocolVersion: string,
  alsVersion: string,
): void => {
  db.prepare(INSERT_ROW).run(
    projectId, version, profileJson, '{}', 'confirmed', '2026-01-01T00:00:00.000Z', protocolVersion, alsVersion,
  );
};

/** 与 no-progress-run-wiring 同款活动执行器：创建路径不会被调用（不 dispatchRun）。 */
const idleExecutor = {
  kind: 'activity',
  async dispatch(input: { launchId?: string; fencingToken?: number; onStarted?: () => void }) {
    input.onStarted?.();
    return { launchId: input.launchId ?? 'launch-pp-baseline', fencingToken: input.fencingToken ?? 1 };
  },
  async cancel(): Promise<boolean> {
    return true;
  },
} as unknown as RunExecutor;

test('服务真实入口（隔离 PG）：基线 profileRevision 草稿省略、纯空白来源跨版本回落、confirmed 对照', (t) => {
  if (!isIsolatedTestRun()) return t.skip('非隔离运行：生产启动函数禁止连库，跳过');
  const config = requireIsolatedPg();
  const storePath = `./.tmp-project-profile-baseline/store-${randomBytes(6).toString('hex')}`;
  const target = resolveControlStoreTarget(config.url, storePath, {});
  const schema = target.schema;
  assert.ok(schema, '隔离运行内应为 schema 策略（服务与种子同 schema 的前置）');
  // 种子：本轮专属 schema 内 9 列全形表 + 对照行（旧行此后只读，不删列/删表/无条件 DML）。
  const pre = new PgConnection(target.connectionString);
  try {
    pre.exec(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    pre.exec(`SET search_path TO "${schema}"`);
    pre.exec(FULL_SHAPE_CREATE);
    pre.exec(PROJECT_PROFILE_SCHEMA_DDL);
    insertRow(pre, 'PRJ-BASE-CONF', 1, 'confirmed', 'proto-1', 'als-1');
    insertRow(pre, 'PRJ-BASE-CONF', 2, 'draft', 'proto-2', 'als-2');
    insertRow(pre, 'PRJ-BASE-DRAFT', 1, 'draft', 'proto-9', 'als-9');
    insertRow(pre, 'PRJ-BASE-DIRTY', 2, 'confirmed', 'proto-2', 'als-2');
    insertRow(pre, 'PRJ-BASE-DIRTY', 3, 'confirmed', '\t', 'als-3');
  } finally {
    pre.close();
  }
  // 与正式闸直测同款解析：同一 storePath → 服务内 PlatformStore 落在同一 schema。
  const service = new PlatformControlService(storePath, idleExecutor, undefined, {});
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const baselineRevisionOf = (projectId: string): number | null | undefined => {
      const work = service.createWork(
        { projectId, appId: 'listing', appVersion: '1.0.0', title: '基线来源可靠性对照' },
        operator,
      );
      service.createWorkRun(work.workId, { goal: '冻结基线来源对照' }, operator);
      return service.workBaseline(work.workId).baseline?.profileRevision;
    };
    assert.equal(baselineRevisionOf('PRJ-BASE-ABSENT'), undefined, '无档案项目：基线省略 profileRevision');
    assert.equal(baselineRevisionOf('PRJ-BASE-DRAFT'), undefined, '仅草稿：草稿不入新基线');
    assert.equal(baselineRevisionOf('PRJ-BASE-CONF'), 1, 'confirmed 可靠来源入基线；更高版本草稿不代用');
    assert.equal(
      baselineRevisionOf('PRJ-BASE-DIRTY'),
      2,
      '最新 confirmed 来源纯空白（制表符，btrim 不去除）时跨版本回落到更早可靠版',
    );
  } finally {
    const closable = service as { close?: () => void };
    if (typeof closable.close === 'function') closable.close();
  }
});

test('store 级游标回归：纯空白来源行（含 BOM/全角/换行/nbsp）不参与、跨批回落、全无效拒绝', (t) => {
  const db = openFixtureDb(t, 'ppbase');
  const store = new ProjectProfileStore(db);

  const cleanConfirmed = (projectId: string, version: number): void => {
    store.append({
      projectId,
      version,
      status: 'confirmed',
      fields: fieldsObj(),
      sources: sources(`proto-${version}`, `als-${version}`),
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  };
  const dirtyConfirmed = (projectId: string, version: number, protocol: string, als: string): void => {
    // 纯空白来源属历史脏行：append 入口按 DMDBD-01 拒收，只能按历史行口径直落库。
    db.prepare(INSERT_ROW).run(
      projectId, version, fieldsJson(), '{}', 'confirmed', '2026-01-01T00:00:00.000Z', protocol, als,
    );
  };

  // 1) 最新 confirmed 行任一来源列为纯空白 → 回落到更早可靠版本；两列分别覆盖。
  const dirtySamples: ReadonlyArray<readonly [string, string]> = [
    ['\t', 'als-x'],
    ['\n', 'als-x'],
    ['　', 'als-x'],
    ['\uFEFF', 'als-x'],
    ['\u00A0', 'als-x'],
    ['   ', 'als-x'],
    ['proto-x', '\t'],
    ['proto-x', '　'],
  ];
  for (const [index, [protocol, als]] of dirtySamples.entries()) {
    const projectId = `prj-ws-${index}`;
    cleanConfirmed(projectId, 1);
    dirtyConfirmed(projectId, 2, protocol, als);
    const found = store.latestConfirmed(projectId);
    assert.equal(found?.version, 1, `纯空白来源行不参与（样本 ${index}）`);
    assert.deepEqual(found?.sources, sources('proto-1', 'als-1'));
  }

  // 2) 跨批回落：60 条脏行（v61..v2）压满首批 50 条游标后，仍能回落到 v1 可靠版。
  dirtyConfirmed('prj-batch', 61, '\uFEFF', '\u3000');
  for (let version = 60; version >= 2; version -= 1) dirtyConfirmed('prj-batch', version, '\t', '\n');
  cleanConfirmed('prj-batch', 1);
  assert.equal(store.latestConfirmed('prj-batch')?.version, 1, '跨批回落到更早可靠版本');

  // 3) 全无效拒绝：只有 confirmed 纯空白行时返回 undefined（由调用方省略，不代用）。
  dirtyConfirmed('prj-all-dirty', 1, '\t', 'als-x');
  dirtyConfirmed('prj-all-dirty', 2, '\u3000', '\uFEFF');
  assert.equal(store.latestConfirmed('prj-all-dirty'), undefined, '全无效拒绝');

  // 4) 草稿不入新基线：更高版本的可靠来源草稿不得代用 confirmed。
  cleanConfirmed('prj-draft', 1);
  store.append({
    projectId: 'prj-draft',
    version: 2,
    status: 'draft',
    fields: fieldsObj(),
    sources: sources('proto-2', 'als-2'),
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(store.latestConfirmed('prj-draft')?.version, 1, '草稿不入新基线');

  // 5) I-26 资格门：低信历史误标 confirmed 行不改写，也不入新基线——回落更早合格版，且不可绑中心。
  const lowConfJson = JSON.stringify({ ...fieldsObj(), phase: { ...field('phase-low'), confidence: 0.5 } });
  insertRaw(db, 'prj-lowconf', 2, lowConfJson, 'proto-2', 'als-2');
  cleanConfirmed('prj-lowconf', 1);
  assert.equal(store.latestConfirmed('prj-lowconf')?.version, 1, '低信误标行不入新基线，回落合格版');
  assert.throws(
    () => store.bindCenter('prj-lowconf', 'center-g', 2, 'session:ppbase', '2026-01-02T00:00:00.000Z'),
    (error: unknown) => typeof error === 'object' && error !== null && (error as { code?: string }).code === 'PROJECT_PROFILE_NOT_BINDABLE',
    '低信误标行不可绑中心',
  );
  // 6) 全部低信误标：无合格省略。
  insertRaw(db, 'prj-all-mis', 1, lowConfJson, 'proto-1', 'als-1');
  insertRaw(db, 'prj-all-mis', 2, lowConfJson, 'proto-2', 'als-2');
  assert.equal(store.latestConfirmed('prj-all-mis'), undefined, '全误标项目无合格版本，省略不代用');

  closeFixtureDb(db);
});
