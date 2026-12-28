/** 存量补列迁移回归（DMDBD-01/02；PRJ-08 applicability 同款补列路径；I-26/CR03a 升级）。
 *  两层证据，缺一不可：
 *  ① 本地 DDL 层：旧形表 + 历史行在位时 applyProjectProfileSchema 幂等补列、旧行不动。
 *  ② 正式闸层（CR03a 直测「其余 v11 探针全在、仅缺画像三列」）：全新隔离 schema 先建 6 列
 *     旧形 project_profile + 一条历史 confirmed 行，再在内存中把权威 DDL
 *     （pg/control-schema.sql + 12 个迁移文件，与 src/store.ts CONTROL_PG_MIGRATION_PATHS
 *     顺序一一对应）逐行精确剔除目标三条 ALTER TABLE project_profile ADD COLUMN
 *     （断言恰三条、逐列命中）后整段应用；入口前按 store.ts controlMigrationsUpToDate
 *     同款判据镜像断言「其余探针全部成立、仅缺目标三列」（不只测单个哨兵）。随后走真实
 *     new PlatformStore(storePath) 生产启动：全新 schema 未入进程缓存 → 探针见缺列 →
 *     重放全量迁移文本补列；断言补列、旧行原样、重复启动幂等。
 *  只经公开入口断言；禁 DROP/TRUNCATE/DELETE/无条件更新；不跑真库迁移脚本；
 *  剔除只发生在内存行过滤，不改任何 SQL 文件。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlatformError } from '../src/registry.js';
import { PgConnection } from '../src/pg/pg-connection.js';
import { resolveControlStoreTarget } from '../src/pg/control-store-target.js';
import { isIsolatedTestRun } from '../src/pg/isolated-test-target.js';
import { PlatformStore } from '../src/store.js';
import {
  explicitDecisionSchemaDefects,
  explicitDecisionSchemaSnapshot,
} from '../src/delivery/explicit-decision-schema.js';
import {
  runAuthorizationSchemaDefects,
  runAuthorizationSchemaSnapshot,
} from '../src/identity/run-authorization-schema.js';
import {
  nextRoundExecutionSchemaDefects,
  nextRoundExecutionSchemaSnapshot,
} from '../src/delivery/next-round-execution-schema.js';
import { applyProjectProfileSchema } from '../src/project/profile-schema.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import {
  PROFILE_FIELD_KEYS,
  ProjectProfileStore,
  hasReliableSources,
  reExtract,
  type ProfileFields,
  type SourceRevision,
} from '../src/project/profile.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** I-26/CR03a：目标补列（pg/control-schema.sql 内恰有的三条 project_profile ADD COLUMN）。 */
const TARGET_PROFILE_COLUMNS = ['applicability', 'source_protocol_version', 'source_als_version'] as const;

/** 权威迁移清单，与 src/store.ts CONTROL_PG_MIGRATION_PATHS（store.ts:994-1010）顺序一一对应；
 *  store.ts 未导出该清单，若漂移由入口前的全量探针镜像断言失败兜底。 */
const MIGRATION_FILES = [
  'el-03-final-receipt.sql',
  'el-03-consumer-grants.sql',
  'el-11-clinical-corrections.sql',
  'el-04-collaboration.sql',
  'el-06-scheduler.sql',
  'el-06-scheduler-progress.sql',
  'el-16-role-evaluation.sql',
  'el-16-execution-facts.sql',
  'el-09-explicit-decisions.sql',
  'el-09-next-round-authority.sql',
  'el-09-run-authorization.sql',
  'el-09-next-round-execution.sql',
] as const;

/** control-schema.sql 的内存精确剔除副本：只移除目标三条 ADD（逐列各恰一条），
 *  其余字节原样；不改任何 SQL 文件，剔除只发生在本函数返回的字符串里。 */
const truncatedControlSchemaSql = (): string => {
  const lines = readFileSync(join(PACKAGE_ROOT, 'pg', 'control-schema.sql'), 'utf8').replace(/\r\n/g, '\n').split('\n');
  const allAdds = lines.filter((line) => /^ALTER TABLE project_profile ADD COLUMN IF NOT EXISTS /.test(line));
  assert.equal(allAdds.length, TARGET_PROFILE_COLUMNS.length, 'control-schema.sql 恰有 3 条 project_profile ADD COLUMN');
  const removed: string[] = [];
  const kept: string[] = [];
  for (const line of lines) {
    const match = /^ALTER TABLE project_profile ADD COLUMN IF NOT EXISTS (\w+) TEXT;$/.exec(line);
    if (match !== null && (TARGET_PROFILE_COLUMNS as readonly string[]).includes(match[1]!)) {
      removed.push(match[1]!);
      continue;
    }
    kept.push(line);
  }
  assert.deepEqual(
    [...removed].sort(),
    [...TARGET_PROFILE_COLUMNS].sort(),
    '内存剔除必须逐列精确命中目标三条 ADD（各恰一条、无多删）',
  );
  return kept.join('\n');
};

/** store.ts controlMigrationsUpToDate 同款判据镜像（入口前置/入口后断言共用）：
 *  返回未就绪探针清单（表/索引哨兵 + 关键列 + 三组真实键定义缺陷复验）。 */
const unmetV11Probes = (conn: PgConnection): string[] => {
  const unmet: string[] = [];
  const regclass = (label: string, name: string): void => {
    const hit = (conn.prepare('SELECT to_regclass(?) AS oid').get(name) as { oid?: string | null } | undefined)?.oid != null;
    if (!hit) unmet.push(label);
  };
  const column = (label: string, table: string, name: string): void => {
    const hit = conn.prepare(
      'SELECT 1 AS one FROM information_schema.columns WHERE table_name=? AND column_name=? AND table_schema=current_schema()',
    ).get(table, name) !== undefined;
    if (!hit) unmet.push(label);
  };
  for (const name of [
    'delivery_final_receipts', 'delivery_outbox', 'delivery_consumer_grants',
    'delivery_consumer_grants_idempotency_uq', 'delivery_consumer_grants_lookup_idx',
    'clinical_corrections', 'correction_decision_outbox', 'correction_receipts_idempotency_uq',
    'correction_sla_alerts', 'collaboration_revisions', 'collaboration_revisions_idempotency_uq',
    'write_reservations', 'write_reservations_idempotency_uq', 'review_attempts',
    'review_attempts_idempotency_uq', 'scheduler_job_attempts', 'scheduler_dead_letters',
    'scheduler_outbox_dedup', 'scheduler_jobs', 'project_profile',
    'role_evaluation_preregistrations_binding', 'role_evaluation_execution_facts',
    'role_evaluation_execution_facts_bind_run_uq', 'role_evaluation_execution_facts_kind_run_uq',
    'explicit_decisions', 'explicit_decisions_retracts_uq', 'explicit_decision_outbox',
    'explicit_decision_outbox_evidence_uq', 'explicit_decision_receipt_links',
    'explicit_decision_receipt_links_receipt_uq', 'explicit_decision_next_round_authority',
    'explicit_decision_next_round_authority_receipt_uq', 'explicit_decision_next_round_authority_source_uq',
    'explicit_decision_next_round_authority_evidence_idx', 'explicit_decision_next_round_execution',
    'explicit_decision_next_round_execution_execution_key_uq', 'explicit_decision_next_round_execution_receipt_uq',
    'explicit_decision_next_round_execution_source_uq', 'run_authorizations', 'run_authorizations_run_uq',
    'run_authorizations_actor_idx', 'run_authorization_revocations',
    'run_authorization_revocations_revocation_uq', 'run_authorization_revocations_run_uq',
  ]) regclass(`regclass:${name}`, name);
  for (const [table, name] of [
    ['delivery_consumer_grants', 'expires_at'],
    ['correction_decision_outbox', 'claim_token'],
    ['correction_previews', 'run_id'],
    ['scheduler_job_attempts', 'tenant_id'], ['scheduler_job_attempts', 'project_id'],
    ['scheduler_dead_letters', 'tenant_id'], ['scheduler_dead_letters', 'project_id'],
    ['scheduler_outbox_dedup', 'tenant_id'], ['scheduler_outbox_dedup', 'project_id'],
    ['role_evaluation_preregistrations', 'tenant_id'], ['role_evaluation_preregistrations', 'project_id'],
    ['project_profile', 'applicability'],
    ['project_profile', 'source_protocol_version'],
    ['project_profile', 'source_als_version'],
  ] as const) column(`column:${table}.${name}`, table, name);
  if (explicitDecisionSchemaDefects(explicitDecisionSchemaSnapshot(conn)).length !== 0) unmet.push('defects:explicit-decision');
  if (runAuthorizationSchemaDefects(runAuthorizationSchemaSnapshot(conn)).length !== 0) unmet.push('defects:run-authorization');
  if (nextRoundExecutionSchemaDefects(nextRoundExecutionSchemaSnapshot(conn)).length !== 0) unmet.push('defects:next-round-execution');
  return unmet.sort();
};

/** 入口前应只缺这三项（其余 v11 探针全部成立）。 */
const EXPECTED_MISSING_PROBES = [
  'column:project_profile.applicability',
  'column:project_profile.source_als_version',
  'column:project_profile.source_protocol_version',
].sort();

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const field = (value: string | null, confidence: number) => ({
  value,
  confidence,
  needsConfirmation: false,
  evidence: value === null ? [] : [{ kind: 'protocol' as const, locator: 'p.1', digest: 'digest-1' }],
});

/** 十字段全填（旧库历史行口径）；只用于构造合法 JSON 行内档案。 */
const fieldsWith = (): ProfileFields => {
  const base: { -readonly [K in keyof ProfileFields]?: ProfileFields[K] } = {};
  for (const key of PROFILE_FIELD_KEYS) base[key] = field(`${key}-legacy`, 0.95);
  return base as ProfileFields;
};

const LEGACY_CREATE = `CREATE TABLE project_profile(
      project_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version >= 1),
      profile TEXT NOT NULL,
      confidence TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('draft','confirmed')),
      created_at TEXT NOT NULL,
      PRIMARY KEY(project_id, version)
    )`;

test('本地 DDL 层：存量旧形表补列幂等、旧行不动、来源不可用、重抽安全、重复版本仍拒', (t) => {
  const db = openFixtureDb(t, 'migr');
  // 1) 旧形表：只有 PRJ-08 之前的列；插一条历史 confirmed 行（无来源列、无 applicability）。
  db.exec(LEGACY_CREATE);
  db.prepare('INSERT INTO project_profile(project_id, version, profile, confidence, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('prj-old', 1, JSON.stringify(fieldsWith()), '{}', 'confirmed', '2025-01-01T00:00:00.000Z');
  // 2) 既有行在位时套用新 schema，并重放一次：CREATE IF NOT EXISTS 跳过、补列 ALTER 幂等生效。
  applyProjectProfileSchema(db);
  applyProjectProfileSchema(db);
  const colNames = (db.prepare(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'project_profile' AND table_schema = current_schema() ORDER BY column_name",
  ).all() as { column_name: string }[]).map((row) => row.column_name);
  assert.ok(colNames.includes('applicability'), 'applicability 已补');
  assert.ok(colNames.includes('source_protocol_version'), 'source_protocol_version 已补');
  assert.ok(colNames.includes('source_als_version'), 'source_als_version 已补');
  // 3) 旧行原样读回：来源列 NULL＝不可用（undefined），绝不从字段值推断；applicability 缺省＝UNKNOWN。
  const store = new ProjectProfileStore(db);
  const legacy = store.get('prj-old', 1);
  assert.equal(legacy?.status, 'confirmed');
  assert.equal(legacy?.sources, undefined);
  assert.equal(hasReliableSources(legacy!), false);
  assert.equal(legacy?.applicability, undefined);
  assert.equal(legacy?.fields.protocolVersion.value, 'protocolVersion-legacy');
  // 4) 缺证旧 confirmed 不入新基线（latestConfirmed 省略），也不可绑中心。
  assert.equal(store.latestConfirmed('prj-old'), undefined);
  assert.throws(
    () => store.bindCenter('prj-old', 'center-a', 1, 'session:migr', '2026-01-02T00:00:00.000Z'),
    isPlatformError('PROJECT_PROFILE_NOT_BINDABLE'),
  );
  // 5) 安全重抽：以真实新来源出 v2 草稿；旧行一字不动（不回填），同版本重复仍拒。
  const source: SourceRevision = { protocolVersion: 'proto-10', alsVersion: 'als-10' };
  const draft = reExtract(legacy!, source, () => fieldsWith());
  store.append(draft);
  assert.deepEqual(store.versions('prj-old'), [1, 2]);
  assert.equal(store.get('prj-old', 1)?.sources, undefined);
  assert.deepEqual(store.get('prj-old', 2)?.sources, source);
  assert.equal(store.get('prj-old', 2)?.status, 'draft');
  assert.throws(() => store.append({ ...draft, version: 1 }), isPlatformError('PROJECT_PROFILE_VERSION_EXISTS'));
  // 6) 跨项目隔离：新项目查不到旧项目任何版本。
  assert.equal(store.latestConfirmed('prj-new'), undefined);
  assert.equal(store.versions('prj-new').length, 0);
  closeFixtureDb(db);
});

test('正式闸直测：全新隔离 schema 其余 v11 探针全在仅缺画像三列，PlatformStore 生产启动重放补列、旧行不变、重复启动幂等', (t) => {
  if (!isIsolatedTestRun()) return t.skip('非隔离运行：生产启动函数禁止连库，跳过');
  const config = requireIsolatedPg();
  const storePath = `./.tmp-project-profile-migration/store-${randomBytes(6).toString('hex')}`;
  const target = resolveControlStoreTarget(config.url, storePath, {});
  const schema = target.schema;
  assert.ok(schema, '隔离运行内应为 schema 策略（缺列重放路径的前置）');
  // 运行时构造旧形表 + 历史行（本轮专属 schema；无 DROP/DELETE，旧行此后只读）。
  const pre = new PgConnection(target.connectionString);
  let legacyRaw: { created_at: string; profile: string; confidence: string; status: string };
  try {
    pre.exec(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    pre.exec(`SET search_path TO "${schema}"`);
    pre.exec(LEGACY_CREATE);
    const profileJson = JSON.stringify(fieldsWith());
    pre.prepare('INSERT INTO project_profile(project_id, version, profile, confidence, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('prj-old', 1, profileJson, '{}', 'confirmed', '2025-01-01T00:00:00.000Z');
    legacyRaw = pre.prepare('SELECT created_at, profile, confidence, status FROM project_profile WHERE project_id = ? AND version = ?')
      .get('prj-old', 1) as { created_at: string; profile: string; confidence: string; status: string };
    // 内存精确剔除目标三条 ADD 后整段应用权威 DDL 副本 + 全部迁移（不碰任何 SQL 文件）。
    const truncated = [
      truncatedControlSchemaSql(),
      ...MIGRATION_FILES.map((file) => readFileSync(join(PACKAGE_ROOT, 'pg', 'migrations', file), 'utf8').replace(/\r\n/g, '\n')),
    ].join('\n');
    pre.exec(truncated);
    // 入口前镜像断言：其余 v11 探针全部成立，仅缺目标三列（不只测单个哨兵）。
    assert.deepEqual(
      unmetV11Probes(pre),
      EXPECTED_MISSING_PROBES,
      '其余 v11 探针全在，仅缺画像三列',
    );
  } finally {
    pre.close();
  }
  // 生产启动函数：migratedControlSchema 恒 true → 本地 DDL 被闸跳过；探针见仅缺三列 → 重放全量文本补齐。
  const store = new PlatformStore(storePath);
  try {
    const db = new PgConnection(target.connectionString);
    try {
      db.exec(`SET search_path TO "${schema}"`);
      const colNames = (db.prepare(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'project_profile' AND table_schema = current_schema() ORDER BY column_name",
      ).all() as { column_name: string }[]).map((row) => row.column_name);
      assert.ok(colNames.includes('applicability'), '重放已补 applicability');
      assert.ok(colNames.includes('source_protocol_version'), '重放已补 source_protocol_version');
      assert.ok(colNames.includes('source_als_version'), '重放已补 source_als_version');
      // 重放确实发生：剔除副本缺的三列连同全部哨兵就绪（全量迁移文本应用）。
      assert.deepEqual(unmetV11Probes(db), [], '重放后 v11 探针全部成立');
      // 旧行原样：值与列都未被改写；来源不可用语义保持；缺证旧 confirmed 不入新基线。
      const profileStore = new ProjectProfileStore(db);
      const legacy = profileStore.get('prj-old', 1);
      assert.equal(legacy?.status, 'confirmed');
      assert.equal(legacy?.sources, undefined);
      assert.equal(hasReliableSources(legacy!), false);
      assert.equal(legacy?.fields.protocolVersion.value, 'protocolVersion-legacy');
      assert.deepEqual(
        { created_at: legacy?.createdAt, status: legacy?.status },
        { created_at: legacyRaw.created_at, status: legacyRaw.status },
      );
      assert.equal(legacyRaw.profile, JSON.stringify(fieldsWith()));
      assert.equal(profileStore.latestConfirmed('prj-old'), undefined);
      assert.equal(profileStore.versions('prj-old').length, 1);
    } finally {
      db.close();
    }
    // 重复启动：进程内已验证缓存命中，幂等不重放、不报错、旧行仍在。
    const again = new PlatformStore(storePath);
    assert.ok(again);
    const db2 = new PgConnection(target.connectionString);
    try {
      db2.exec(`SET search_path TO "${schema}"`);
      assert.equal(new ProjectProfileStore(db2).get('prj-old', 1)?.version, 1);
    } finally {
      db2.close();
    }
  } finally {
    const closable = store as { close?: () => void };
    if (typeof closable.close === 'function') closable.close();
  }
});
