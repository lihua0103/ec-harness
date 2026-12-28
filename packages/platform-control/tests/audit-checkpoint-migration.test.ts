/** R3-B CR-05 迁移回归：旧库缺 audit_integrity_checkpoint / audit_by_action 时，
 *  controlMigrationsUpToDate 哨兵判不就绪 → PlatformStore 生产启动重放权威 DDL 补齐；
 *  旧审计行原样、缺表旧库重放后封禁读写成功、重复启动幂等。
 *  范式仿 project-profile-migration.test.ts：内存精确剔除目标建表/索引行后整段应用，
 *  不改任何 SQL 文件；只经公开入口断言；禁 DROP/TRUNCATE/DELETE；仅隔离 PG 运行。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { requireIsolatedPg } from './isolated-pg-config.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 与 src/store.ts CONTROL_PG_MIGRATION_PATHS 顺序一一对应。 */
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

/** control-schema.sql 的内存精确剔除副本：只移除 audit_integrity_checkpoint 建表块与
 *  audit_by_action 索引行，其余字节原样；不改任何 SQL 文件。 */
const truncatedControlSchemaSql = (): string => {
  const lines = readFileSync(join(PACKAGE_ROOT, 'pg', 'control-schema.sql'), 'utf8').replace(/\r\n/g, '\n').split('\n');
  let removedTable = 0;
  let removedIndex = 0;
  let inCheckpoint = false;
  const kept: string[] = [];
  for (const line of lines) {
    if (!inCheckpoint && /^CREATE TABLE IF NOT EXISTS audit_integrity_checkpoint\($/.test(line)) {
      inCheckpoint = true;
      removedTable++;
      continue;
    }
    if (inCheckpoint) {
      if (line.trim() === ');') inCheckpoint = false;
      continue;
    }
    if (/^CREATE INDEX IF NOT EXISTS audit_by_action ON audit_events\(action, sequence\);$/.test(line)) {
      removedIndex++;
      continue;
    }
    kept.push(line);
  }
  assert.equal(removedTable, 1, 'control-schema.sql 恰有一张 audit_integrity_checkpoint 建表');
  assert.equal(removedIndex, 1, 'control-schema.sql 恰有一条 audit_by_action 索引');
  assert.equal(inCheckpoint, false, 'checkpoint 建表块已完整剔除');
  return kept.join('\n');
};

/** store.ts controlMigrationsUpToDate 同款判据镜像（含 R3-B 新增四项 checkpoint 哨兵）。 */
const unmetProbes = (conn: PgConnection): string[] => {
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
    'audit_integrity_checkpoint', 'audit_by_action',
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
    ['audit_integrity_checkpoint', 'chain_consistent'],
    ['audit_integrity_checkpoint', 'first_broken_sequence'],
  ] as const) column(`column:${table}.${name}`, table, name);
  if (explicitDecisionSchemaDefects(explicitDecisionSchemaSnapshot(conn)).length !== 0) unmet.push('defects:explicit-decision');
  if (runAuthorizationSchemaDefects(runAuthorizationSchemaSnapshot(conn)).length !== 0) unmet.push('defects:run-authorization');
  if (nextRoundExecutionSchemaDefects(nextRoundExecutionSchemaSnapshot(conn)).length !== 0) unmet.push('defects:next-round-execution');
  return unmet.sort();
};

/** 入口前应只缺这四项（其余探针全部成立）。 */
const EXPECTED_MISSING_PROBES = [
  'column:audit_integrity_checkpoint.chain_consistent',
  'column:audit_integrity_checkpoint.first_broken_sequence',
  'regclass:audit_by_action',
  'regclass:audit_integrity_checkpoint',
].sort();

test('正式闸直测：旧库缺 audit_integrity_checkpoint/audit_by_action，PlatformStore 生产启动重放补齐、旧审计行不动、封禁读写成功、重复启动幂等', (t) => {
  if (!isIsolatedTestRun()) return t.skip('非隔离运行：生产启动函数禁止连库，跳过');
  const config = requireIsolatedPg();
  const storePath = `./.tmp-audit-checkpoint-migration/store-${randomBytes(6).toString('hex')}`;
  const target = resolveControlStoreTarget(config.url, storePath, {});
  const schema = target.schema;
  assert.ok(schema, '隔离运行内应为 schema 策略（缺表重放路径的前置）');
  const pre = new PgConnection(target.connectionString);
  let legacyRaw: { actor: string; action: string; target: string; details: string; created_at: string };
  try {
    pre.exec(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    pre.exec(`SET search_path TO "${schema}"`);
    pre.exec([
      truncatedControlSchemaSql(),
      ...MIGRATION_FILES.map((file) => readFileSync(join(PACKAGE_ROOT, 'pg', 'migrations', file), 'utf8').replace(/\r\n/g, '\n')),
    ].join('\n'));
    pre.prepare('INSERT INTO audit_events(actor, action, target, details, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(
        'user:op-legacy', 'RELEASE_EMERGENCY_BANNED', 'legacy-app@1.0.0',
        JSON.stringify({ level: 'normal', reason: '历史封禁', blocked: ['read'], safetyCancellation: false }),
        '2025-01-01T00:00:00.000Z',
      );
    legacyRaw = pre.prepare(
      "SELECT actor, action, target, details, created_at FROM audit_events WHERE action = 'RELEASE_EMERGENCY_BANNED' AND target = 'legacy-app@1.0.0'",
    ).get() as { actor: string; action: string; target: string; details: string; created_at: string };
    assert.deepEqual(unmetProbes(pre), EXPECTED_MISSING_PROBES, '其余探针全在，仅缺 checkpoint 表/列与索引');
  } finally {
    pre.close();
  }
  const store = new PlatformStore(storePath);
  try {
    const db = new PgConnection(target.connectionString);
    try {
      db.exec(`SET search_path TO "${schema}"`);
      assert.deepEqual(unmetProbes(db), [], '重放后探针全部成立');
      const after = db.prepare(
        "SELECT actor, action, target, details, created_at FROM audit_events WHERE action = 'RELEASE_EMERGENCY_BANNED' AND target = 'legacy-app@1.0.0'",
      ).get();
      assert.deepEqual(after, legacyRaw, '旧审计行原样');
      // 缺表旧库重放后封禁读写成功：list 历史行回退拆 target；新登记与权威读正常。
      assert.equal(
        store.emergencyBanList().some((fact) => fact.appId === 'legacy-app' && fact.appVersion === '1.0.0' && fact.level === 'normal'),
        true,
      );
      const written = store.emergencyBanRegister({
        appId: 'new-app', appVersion: '2.0.0', level: 'safety', reason: '演练',
        actor: 'user:op-new', at: '2026-12-25T00:00:00.000Z',
        blocked: ['read', 'dispatch', 'release', 'download', 'input', 'answer'], safetyCancellation: true,
      });
      assert.equal(written.level, 'safety');
      assert.equal(store.emergencyBanFactOf('new-app', '2.0.0')?.level, 'safety');
    } finally {
      db.close();
    }
    const again = new PlatformStore(storePath);
    const db2 = new PgConnection(target.connectionString);
    try {
      db2.exec(`SET search_path TO "${schema}"`);
      assert.equal(
        Number((db2.prepare('SELECT count(*) AS n FROM audit_events').get() as { n: string | number }).n),
        2,
      );
    } finally {
      db2.close();
      (again as { close?: () => void }).close?.();
    }
  } finally {
    (store as { close?: () => void }).close?.();
  }
});
