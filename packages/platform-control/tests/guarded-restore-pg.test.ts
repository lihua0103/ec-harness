/** PostgreSQL 受守卫恢复合同测试：连真实 PostgreSQL，只用临时库 `gr_<random>*`，`after` 里全部删除。
 *
 *  覆盖三层守卫：目标有备份之后的新事实 → BACKUP_STALE_OVER_NEW_FACTS；写者租约仍被持有 →
 *  RESTORE_WRITER_ACTIVE（显式接管则放行并记 owner_dead 交接）；目标旧/空且租约已释放 → 放行，
 *  恢复后事实条数与内容摘要与清单一致，recovery_fence 代次递增并落审计事件。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { backupControlStore } from '../src/backup.js';
import { PlatformError } from '../src/registry.js';
import { guardedRestore } from '../src/recovery/guarded-restore.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;

const suffix = randomBytes(4).toString('hex');
const SOURCE_DB = `gr_${suffix}`;
const STALE_TARGET_DB = `gr_${suffix}_stale`;
const LEASE_TARGET_DB = `gr_${suffix}_lease`;
const CLEAN_TARGET_DB = `gr_${suffix}_clean`;

let root: string;

const admin = (sql: string): void => {
  const conn = new PgConnection(connectionString('postgres'));
  try {
    conn.exec(sql);
  } finally {
    conn.close();
  }
};

const dropDatabase = (database: string): void => {
  try {
    admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  } catch {
    /* 清理失败不掩盖测试结论 */
  }
};

/** 用生产同款 schema 建库（含五张事实表、writer_lease、writer_handoffs、recovery_fence）。 */
const createSchema = (database: string): void => {
  const conn = new PgConnection(connectionString(database));
  try {
    conn.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    conn.close();
  }
};

const insertAudit = (database: string, createdAt: string): void => {
  const conn = new PgConnection(connectionString(database));
  try {
    conn
      .prepare(
        "INSERT INTO audit_events(actor,action,target,details,created_at) VALUES('user:seed','seed','seed','{}',?)",
      )
      .run(createdAt);
  } finally {
    conn.close();
  }
};

const setFenceEpoch = (database: string, epoch: number): void => {
  const conn = new PgConnection(connectionString(database));
  try {
    conn
      .prepare(
        `INSERT INTO recovery_fence(fence_id,installed_epoch,phase,installed_at,actor,reason)
         VALUES(1,?,'SERVING','2026-01-01T00:00:00.000Z','user:seed','SEED')
         ON CONFLICT(fence_id) DO UPDATE SET installed_epoch=excluded.installed_epoch`,
      )
      .run(epoch);
  } finally {
    conn.close();
  }
};

const setLease = (database: string, owner: string | null, expiresAt: number, releasedAt: string | null): void => {
  const conn = new PgConnection(connectionString(database));
  try {
    conn
      .prepare(
        `INSERT INTO writer_lease(lease_id,owner,epoch,acquired_at,heartbeat_at,expires_at,released_at)
         VALUES(1,?,1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',?,?)
         ON CONFLICT(lease_id) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at, released_at=excluded.released_at`,
      )
      .run(owner, expiresAt, releasedAt);
  } finally {
    conn.close();
  }
};

const auditCount = (database: string): number => {
  const conn = new PgConnection(connectionString(database));
  try {
    const row = conn.prepare('SELECT count(*) AS n FROM audit_events').get() as { n?: unknown } | undefined;
    return Number(row?.n ?? 0);
  } finally {
    conn.close();
  }
};

const installedEpoch = (database: string): number => {
  const conn = new PgConnection(connectionString(database));
  try {
    const row = conn.prepare('SELECT installed_epoch FROM recovery_fence WHERE fence_id=1').get() as
      | { installed_epoch?: unknown }
      | undefined;
    return Number(row?.installed_epoch ?? 0);
  } finally {
    conn.close();
  }
};

const handoffs = (database: string): Array<{ from_owner: string; to_owner: string; reason: string }> => {
  const conn = new PgConnection(connectionString(database));
  try {
    return conn
      .prepare('SELECT from_owner, to_owner, reason FROM writer_handoffs ORDER BY sequence')
      .all() as Array<{ from_owner: string; to_owner: string; reason: string }>;
  } finally {
    conn.close();
  }
};

before(() => {
  for (const database of [SOURCE_DB, STALE_TARGET_DB, LEASE_TARGET_DB, CLEAN_TARGET_DB]) dropDatabase(database);
  for (const database of [SOURCE_DB, STALE_TARGET_DB, LEASE_TARGET_DB, CLEAN_TARGET_DB]) {
    admin(`CREATE DATABASE ${database}`);
    createSchema(database);
  }
  // 源库：一条 2026-01-01 的审计事实 + 已安装第 4 代栅栏（恢复后代次必须从 4 起算）。
  insertAudit(SOURCE_DB, '2026-01-01T00:00:00.000Z');
  setFenceEpoch(SOURCE_DB, 4);
  root = mkdtempSync(join(tmpdir(), 'pg-guarded-restore-'));
});

after(() => {
  for (const database of [SOURCE_DB, STALE_TARGET_DB, LEASE_TARGET_DB, CLEAN_TARGET_DB]) dropDatabase(database);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('PG 守卫：目标在备份之后写过事实 → BACKUP_STALE_OVER_NEW_FACTS，目标不动', async () => {
  const backupDir = join(root, 'backup-stale');
  await backupControlStore({ storePath: connectionString(SOURCE_DB), outDir: backupDir });
  // 目标比备份新：插入一条时间戳晚于备份创建时间的事实。
  insertAudit(STALE_TARGET_DB, new Date(Date.now() + 60_000).toISOString());
  const before = auditCount(STALE_TARGET_DB);

  await assert.rejects(
    guardedRestore({
      backupDir,
      targetStorePath: connectionString(STALE_TARGET_DB),
      reason: 'drill',
      actor: 'user:op',
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'BACKUP_STALE_OVER_NEW_FACTS',
  );
  assert.equal(auditCount(STALE_TARGET_DB), before, '拒绝时目标库不得被重放');
  assert.equal(installedEpoch(STALE_TARGET_DB), 0, '拒绝时不得推进代次');
});

test('PG 守卫：写者租约仍被持有 → RESTORE_WRITER_ACTIVE；显式接管 → 放行并记 owner_dead', async () => {
  const backupDir = join(root, 'backup-lease');
  await backupControlStore({ storePath: connectionString(SOURCE_DB), outDir: backupDir });
  // 目标没有比备份新的事实（空事实表），但租约被一个还活着的写者持有。
  setLease(LEASE_TARGET_DB, 'host|1|deadbeef', Date.now() + 60_000, null);

  await assert.rejects(
    guardedRestore({
      backupDir,
      targetStorePath: connectionString(LEASE_TARGET_DB),
      reason: 'drill',
      actor: 'user:op',
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'RESTORE_WRITER_ACTIVE',
  );
  assert.equal(auditCount(LEASE_TARGET_DB), 0, '拒绝时目标库不得被重放');

  const report = await guardedRestore({
    backupDir,
    targetStorePath: connectionString(LEASE_TARGET_DB),
    reason: 'drill-takeover',
    actor: 'user:op',
    takeoverWriterLease: true,
  });
  assert.equal(report.assessment.allowed, true);
  assert.equal(report.leaseTakeover?.fromOwner, 'host|1|deadbeef');
  assert.equal(report.epoch, 5, '恢复前目标代次 0、备份代次 4 → 恢复后 5');
  assert.equal(auditCount(LEASE_TARGET_DB), 1, '恢复后回到备份时点的一条事实');
  assert.deepEqual(handoffs(LEASE_TARGET_DB).map((row) => row.reason), ['owner_dead'], '接管必须记交接');
});

test('PG 守卫：目标旧且租约已释放 → 放行，内容摘要一致、代次递增', async () => {
  const backupDir = join(root, 'backup-clean');
  const backup = await backupControlStore({ storePath: connectionString(SOURCE_DB), outDir: backupDir });
  // 目标旧（2025 年的一条事实）且租约已释放。
  insertAudit(CLEAN_TARGET_DB, '2025-01-01T00:00:00.000Z');
  setLease(CLEAN_TARGET_DB, null, Date.now() - 60_000, '2025-01-01T00:00:00.000Z');

  const report = await guardedRestore({
    backupDir,
    targetStorePath: connectionString(CLEAN_TARGET_DB),
    reason: 'rollback',
    actor: 'user:op',
  });
  assert.equal(report.assessment.allowed, true);
  assert.equal(report.verification.ok, true);
  assert.deepEqual(report.verification.problems, []);
  assert.equal(report.contentDigest, backup.manifest.pg?.contentDigest, '恢复后的内容摘要必须等于备份时点');
  assert.equal(report.restoredWatermarks.auditEvents, 1, '恢复后事实条数与备份一致');
  assert.equal(auditCount(CLEAN_TARGET_DB), 1);
  assert.equal(report.epoch, 5);
  assert.equal(installedEpoch(CLEAN_TARGET_DB), 5);
});
