/** OPS-05：五类对象保留策略的 SQLite 内存库合同测试。
 *  覆盖：seed 幂等（跑两次仍五行）、默认期限与恢复路径齐全、到期计数只统计不删除、未知类别报错。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  RETENTION_DEFAULTS, RETENTION_OBJECT_CLASSES, applyRetentionPolicySchema, evaluateRetention,
  listRetentionPolicies, retentionDefaultsFor, seedRetentionPolicies,
} from '../src/ops/retention-policy.js';

const NOW = '2026-12-11T00:00:00.000Z';
const OLD = '2010-01-01T00:00:00.000Z';
const FRESH = '2026-12-10T00:00:00.000Z';

/** 内存库：只建到期计数用到的五张来源表（列集合与 schema-tables.ts 的相关列一致）。 */
const memory = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  db.exec(`
    CREATE TABLE audit_events(sequence INTEGER PRIMARY KEY, created_at TEXT NOT NULL);
    CREATE TABLE work_session_bindings(binding_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
    CREATE TABLE run_inputs(commit_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
    CREATE TABLE app_releases(
      app_id TEXT NOT NULL, app_version TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(app_id, app_version)
    );
    CREATE TABLE run_artifacts(
      run_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(run_id, name)
    );
  `);
  return db;
};

/** 每张来源表各放一条过期、一条未过期，用于核对按类计数。 */
const seedSourceRows = (db: PgConnection): void => {
  db.prepare('INSERT INTO audit_events(sequence, created_at) VALUES(1, ?), (2, ?)').run(OLD, FRESH);
  db.prepare('INSERT INTO work_session_bindings(binding_id, created_at) VALUES(?, ?), (?, ?)').run('b-old', OLD, 'b-fresh', FRESH);
  db.prepare('INSERT INTO run_inputs(commit_id, created_at) VALUES(?, ?), (?, ?)').run('c-old', OLD, 'c-fresh', FRESH);
  db.prepare('INSERT INTO app_releases(app_id, app_version, created_at) VALUES(?, ?, ?), (?, ?, ?)')
    .run('app', '1.0.0', OLD, 'app', '1.0.1', FRESH);
  db.prepare('INSERT INTO run_artifacts(run_id, name, created_at) VALUES(?, ?, ?), (?, ?, ?)')
    .run('run', 'old.bin', OLD, 'run', 'fresh.bin', FRESH);
};

test('seed 幂等：跑两次仍是五行，期限与恢复路径齐全', (t) => {
  const db = memory(t);
  applyRetentionPolicySchema(db);
  applyRetentionPolicySchema(db);
  seedRetentionPolicies(db, NOW);
  seedRetentionPolicies(db, NOW);

  const count = db.prepare('SELECT COUNT(*) AS n FROM retention_policies').get() as { n: number };
  assert.equal(Number(count.n), RETENTION_OBJECT_CLASSES.length);

  const policies = listRetentionPolicies(db);
  assert.deepEqual(policies.map((policy) => policy.objectClass), [...RETENTION_OBJECT_CLASSES]);
  for (const policy of policies) {
    const defaults = RETENTION_DEFAULTS[policy.objectClass];
    assert.equal(policy.retentionDays, defaults.retentionDays);
    assert.equal(policy.restorePath, defaults.restorePath);
    assert.equal(policy.updatedAt, NOW);
  }
});

test('evaluateRetention 按类给出到期计数，只统计不删除', (t) => {
  const db = memory(t);
  seedSourceRows(db);
  seedRetentionPolicies(db, NOW);

  const evaluations = evaluateRetention(db, NOW);
  assert.deepEqual(evaluations.map((entry) => entry.objectClass), [...RETENTION_OBJECT_CLASSES]);
  for (const entry of evaluations) {
    assert.equal(entry.retentionDays, RETENTION_DEFAULTS[entry.objectClass].retentionDays);
    assert.equal(entry.expiredCount, 1);
    assert.ok(Date.parse(entry.cutoff) < Date.parse(NOW));
  }

  // 未删除任何对象：五张来源表仍是各两条。
  for (const table of ['audit_events', 'work_session_bindings', 'run_inputs', 'app_releases', 'run_artifacts']) {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    assert.equal(Number(row.n), 2, `${table} 不应被删除`);
  }
});

test('未知类别报错 RETENTION_CLASS_UNKNOWN', (t) => {
  assert.throws(
    () => retentionDefaultsFor('unknown_class'),
    (error: unknown) => error instanceof PlatformError && error.code === 'RETENTION_CLASS_UNKNOWN',
  );
});

test('OPS-05：控制面读写面——读幂等 seed、按类调整留审计、非法字段拒绝', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ops05-retention-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
  });
  const operator: Principal = { actorId: 'session:ops05', kind: 'operator' };
  try {
    const policies = service.retentionPolicies(operator);
    assert.deepEqual(policies.map((policy) => policy.objectClass), [...RETENTION_OBJECT_CLASSES]);
    const evaluations = service.retentionEvaluations(operator, NOW);
    assert.equal(evaluations.length, RETENTION_OBJECT_CLASSES.length, '五类都有到期统计');

    const updated = service.updateRetentionPolicy({
      objectClass: 'input',
      retentionDays: 900,
      restorePath: '按 run/提交序号抽样恢复并核对内容摘要',
      legalBasis: '监管要求：输入留档不少于 2 年',
    }, operator);
    assert.equal(updated.retentionDays, 900);
    assert.equal(updated.legalBasis, '监管要求：输入留档不少于 2 年');
    assert.equal(
      service.retentionPolicies(operator).find((policy) => policy.objectClass === 'input')?.retentionDays,
      900,
      '调整后读回新期限，其余类别不变',
    );
    const audits = (service as unknown as { store: { db: PgConnection } }).store.db
      .prepare("SELECT action FROM audit_events WHERE action='RETENTION_POLICY_UPDATED'").all();
    assert.equal(audits.length, 1, '调整留一条审计');

    assert.throws(
      () => service.updateRetentionPolicy({ objectClass: 'input', retentionDays: 0, restorePath: 'x' }, operator),
      (error: unknown) => error instanceof PlatformError && error.code === 'RETENTION_UPDATE_INVALID',
    );
    assert.throws(
      () => service.updateRetentionPolicy({ objectClass: 'input', retentionDays: 30, restorePath: '  ' }, operator),
      (error: unknown) => error instanceof PlatformError && error.code === 'RETENTION_UPDATE_INVALID',
    );
    // 服务主体没有保留策略写权限。
    assert.throws(
      () => service.updateRetentionPolicy(
        { objectClass: 'input', retentionDays: 30, restorePath: 'x' },
        { actorId: 'service:ops05', kind: 'service' },
      ),
      (error: unknown) => (error as { code?: string }).code === 'PLATFORM_AUTHORIZATION_DENIED',
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
