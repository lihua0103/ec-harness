import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backupControlStore, verifyBackup } from '../src/backup.js';
import { PlatformError } from '../src/registry.js';
import { CONTROL_APPLICATION_ID } from '../src/store.js';
import { WRITER_LEASE_DDL } from '../src/writer-lease-schema.js';
import { factWatermarksOf, type FactWatermarks } from '../src/recovery/fact-watermarks.js';
import { guardedRestore } from '../src/recovery/guarded-restore.js';
import { readRecoveryEpoch } from '../src/recovery/recovery-epoch.js';

// 合成控制面库：平台身份 + 五张事实表 + 租约表，灌 auditRows 条审计事实让水位 > 0。
// 备份入口（P0-1）要求平台身份，因此写入控制面自己的 application_id/user_version。
const FACT_DDL = `
    CREATE TABLE audit_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, target TEXT, details TEXT, created_at TEXT, correlation_id TEXT);
    CREATE TABLE decision_audit(sequence INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT);
    CREATE TABLE autonomy_audit_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT);
    CREATE TABLE run_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT);
    CREATE TABLE writer_handoffs(sequence INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT);
`;

const SEED_INSERT =
  "INSERT INTO audit_events(actor, action, target, details, created_at) VALUES ('user:seed', 'seed', 'seed', '{}', '2026-01-01T00:00:00.000Z')";

const seedControlStore = async (storePath: string, auditRows: number): Promise<void> => {
  const db = new DatabaseSync(storePath);
  try {
    db.exec(`PRAGMA application_id=${CONTROL_APPLICATION_ID}; PRAGMA user_version=1;`);
    db.exec(FACT_DDL);
    db.exec(WRITER_LEASE_DDL);
    for (let index = 0; index < auditRows; index += 1) db.prepare(SEED_INSERT).run();
  } finally {
    db.close();
  }
};

const insertAuditRow = async (storePath: string): Promise<void> => {
  const db = new DatabaseSync(storePath);
  try {
    db.prepare(SEED_INSERT).run();
  } finally {
    db.close();
  }
};

const cleanup = async (root: string): Promise<void> => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
};

const fileExists = async (path: string): Promise<boolean> => stat(path).then(() => true).catch(() => false);

const zeros = (auditEvents: number): FactWatermarks => ({
  auditEvents,
  decisionAudit: 0,
  autonomyAuditEvents: 0,
  runEvents: 0,
  writerHandoffs: 0,
});

test('受守卫恢复：目标在备份后出现新事实 → 拒绝，目标一个字节都不动、不挪移、代次未变', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-guarded-restore-stale-'));
  try {
    const storePath = join(root, 'control.sqlite');
    await seedControlStore(storePath, 2);
    const backupDir = join(root, 'backup');
    const backup = await backupControlStore({ storePath, outDir: backupDir });
    assert.ok(backup.manifest.facts?.control.auditEvents === 2);

    await insertAuditRow(storePath); // 备份之后的新事实
    const bytesBefore = await readFile(storePath);
    const epochBefore = readRecoveryEpoch(storePath).epoch;

    await assert.rejects(
      guardedRestore({ backupDir, targetStorePath: storePath, reason: 'drill', actor: 'user:op' }),
      (error: unknown) => error instanceof PlatformError && error.code === 'BACKUP_STALE_OVER_NEW_FACTS',
    );
    assert.deepEqual(factWatermarksOf(storePath), zeros(3), '目标水位必须保持新事实');
    assert.deepEqual(await readFile(storePath), bytesBefore, '目标字节不得被改动');
    assert.equal(readRecoveryEpoch(storePath).epoch, epochBefore, '拒绝时不得推进代次');
    assert.equal((await readdir(root)).some((name) => name.includes('.pre-restore-')), false, '不得发生挪移');
  } finally {
    await cleanup(root);
  }
});

test('受守卫恢复：全新目标 → 成功，代次从 0 推进到 1，恢复后水位与清单一致', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-guarded-restore-fresh-'));
  try {
    const storePath = join(root, 'control.sqlite');
    await seedControlStore(storePath, 2);
    const backupDir = join(root, 'backup');
    const backup = await backupControlStore({ storePath, outDir: backupDir });
    const target = join(root, 'target', 'control.sqlite');

    const report = await guardedRestore({
      backupDir,
      targetStorePath: target,
      reason: 'fresh-target',
      actor: 'user:op',
    });
    assert.equal(report.assessment.allowed, true);
    assert.equal(report.epoch, 1);
    assert.equal(readRecoveryEpoch(target).epoch, 1);
    assert.equal(report.asidePath, undefined, '全新目标没有原库可挪');
    assert.deepEqual(report.restoredWatermarks, backup.manifest.facts?.control);
    assert.deepEqual(factWatermarksOf(target), backup.manifest.facts?.control);
    assert.deepEqual(report.verification.problems, []);
  } finally {
    await cleanup(root);
  }
});

test('受守卫恢复：旧库（事实更少）→ 成功，原库挪到一旁保留且仍可读', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-guarded-restore-aside-'));
  try {
    const storePath = join(root, 'control.sqlite');
    await seedControlStore(storePath, 1);
    const target = join(root, 'older.sqlite');
    await copyFile(storePath, target);
    await insertAuditRow(storePath);
    await insertAuditRow(storePath);
    const backupDir = join(root, 'backup');
    const backup = await backupControlStore({ storePath, outDir: backupDir });
    assert.ok(backup.manifest.facts?.control.auditEvents === 3);

    const report = await guardedRestore({
      backupDir,
      targetStorePath: target,
      reason: 'rollback',
      actor: 'user:op',
    });
    assert.equal(report.assessment.allowed, true);
    assert.ok(report.asidePath);
    assert.ok(await fileExists(report.asidePath), '原库必须被保留');
    assert.deepEqual(factWatermarksOf(report.asidePath), zeros(1), '挪到一旁的原库仍可读');
    assert.deepEqual(factWatermarksOf(target), backup.manifest.facts?.control);
    assert.equal(readRecoveryEpoch(target).epoch, 1);
  } finally {
    await cleanup(root);
  }
});

test('受守卫恢复：租约未过期 → RESTORE_WRITER_ACTIVE；assumeWriterStopped 显式越过 → 成功', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-guarded-restore-lease-'));
  try {
    const storePath = join(root, 'control.sqlite');
    await seedControlStore(storePath, 1);
    const backupDir = join(root, 'backup');
    await backupControlStore({ storePath, outDir: backupDir });
    const target = join(root, 'target.sqlite');
    await copyFile(storePath, target);
    const lease = new DatabaseSync(target);
    try {
      lease
        .prepare(
          'INSERT INTO writer_lease(lease_id, owner, epoch, acquired_at, heartbeat_at, expires_at) VALUES (1, ?, 1, ?, ?, ?)',
        )
        .run('host|1|abc', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', Date.now() + 60_000);
    } finally {
      lease.close();
    }

    await assert.rejects(
      guardedRestore({ backupDir, targetStorePath: target, reason: 'drill', actor: 'user:op' }),
      (error: unknown) => error instanceof PlatformError && error.code === 'RESTORE_WRITER_ACTIVE',
    );
    assert.ok(await fileExists(target), '拒绝时目标不得被挪走');
    assert.equal(readRecoveryEpoch(target).epoch, 0, '拒绝时不得推进代次');

    const report = await guardedRestore({
      backupDir,
      targetStorePath: target,
      reason: 'drill',
      actor: 'user:op',
      assumeWriterStopped: true,
    });
    assert.equal(report.assessment.allowed, true);
    assert.ok(report.asidePath);
    assert.equal(readRecoveryEpoch(target).epoch, 1);
    assert.deepEqual(factWatermarksOf(target), zeros(1));
  } finally {
    await cleanup(root);
  }
});

test('受守卫恢复：旧清单没有水位段而目标已有事实 → BACKUP_WATERMARK_UNKNOWN', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-guarded-restore-legacy-'));
  try {
    const storePath = join(root, 'control.sqlite');
    await seedControlStore(storePath, 2);
    const backupDir = join(root, 'backup');
    await backupControlStore({ storePath, outDir: backupDir });
    // 把清单退回旧形状（没有 facts 段）：verifyBackup 仍通过
    const manifestPath = join(backupDir, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    delete manifest.facts;
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    assert.deepEqual((await verifyBackup(backupDir)).problems, []);

    const target = join(root, 'older.sqlite');
    await seedControlStore(target, 1);
    await assert.rejects(
      guardedRestore({ backupDir, targetStorePath: target, reason: 'drill', actor: 'user:op' }),
      (error: unknown) => error instanceof PlatformError && error.code === 'BACKUP_WATERMARK_UNKNOWN',
    );
    assert.ok(await fileExists(target));
    assert.deepEqual(factWatermarksOf(target), zeros(1));
    assert.equal(readRecoveryEpoch(target).epoch, 0);
    assert.equal((await readdir(root)).some((name) => name.includes('.pre-restore-')), false);
  } finally {
    await cleanup(root);
  }
});
