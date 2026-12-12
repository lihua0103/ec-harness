/** Guarded restore (R10/X-43): orchestration around the plain `restoreBackup`.
 *
 *  Order is deliberate, and every refusal happens before any file is touched:
 *    1. assess the target's fact watermarks against the manifest (NFR-04) — a stale backup never
 *       overwrites newer facts;
 *    2. refuse while the target's writer lease is alive, unless the caller explicitly attests the
 *       writer stopped (`assumeWriterStopped`);
 *    3. move the previous store (with its `-wal`/`-shm`) aside, never delete it;
 *    4. advance the independent recovery epoch (X-43) so a rolled-back store can never pass as
 *       current;
 *    5. run the existing verified, rollback-capable `restoreBackup`;
 *    6. re-read the restored watermarks and require equality with the manifest when it carries
 *       them.
 */
import { statSync } from 'node:fs';
import { mkdir, readFile, rename } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { restoreBackup, isPostgresTarget, type BackupManifest, type BackupVerification } from '../backup.js';
import { PlatformError } from '../registry.js';
import { FACT_WATERMARK_FIELDS, factWatermarksOf, isManifestFacts, type FactWatermarks } from './fact-watermarks.js';
import { advanceRecoveryEpoch } from './recovery-epoch.js';
import { assessRestore, type RestoreAssessment } from './restore-guard.js';

export interface GuardedRestoreReport {
  assessment: RestoreAssessment;
  /** Previous store moved aside; absent when the target did not exist (SQLite only). */
  asidePath?: string;
  /** Recovery epoch after the mandatory advance. */
  epoch: number;
  verification: BackupVerification;
  restoredWatermarks: FactWatermarks;
  /** PostgreSQL only: content digest the restore proved against the backup. */
  contentDigest?: string;
  /** PostgreSQL only: writer lease taken over during the restore (`owner_dead` handoff). */
  leaseTakeover?: { fromOwner: string; epoch: number; reason: 'owner_dead' };
}

/** Read-only manifest for the guard decision; content integrity is still verified by
 *  `restoreBackup`'s own `verifyBackup`. A missing or shape-broken manifest reads as "no
 *  watermarks", which drives the guard to its conservative branch. */
async function readManifestForGuard(backupDir: string): Promise<BackupManifest | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(resolve(backupDir), 'manifest.json'), 'utf8'));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const manifest = parsed as BackupManifest;
  if (manifest.facts !== undefined && !isManifestFacts(manifest.facts)) return undefined;
  return manifest;
}

/** The target's live writer lease expiry (epoch ms), or undefined when the table is absent or the
 *  database cannot be opened — a store that cannot be probed has no provable writer. */
function writerLeaseExpiresAt(storePath: string): number | undefined {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(storePath, { readOnly: true, allowExtension: false });
  } catch {
    return undefined;
  }
  try {
    const row = db.prepare('SELECT expires_at FROM writer_lease WHERE lease_id=1').get() as
      | { expires_at: unknown }
      | undefined;
    const expiresAt = Number(row?.expires_at ?? Number.NaN);
    return Number.isFinite(expiresAt) ? expiresAt : undefined;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/** Move the previous store plus its `-wal`/`-shm` aside under one sibling name; returns the aside
 *  base path, or undefined when the target does not exist. Nothing is ever deleted here. */
async function moveStoreAside(target: string): Promise<string | undefined> {
  if (!statSync(target, { throwIfNoEntry: false })) return undefined;
  const aside = `${target}.pre-restore-${Date.now()}-${process.pid}`;
  await rename(target, aside);
  for (const suffix of ['-wal', '-shm']) {
    if (statSync(`${target}${suffix}`, { throwIfNoEntry: false })) {
      await rename(`${target}${suffix}`, `${aside}${suffix}`);
    }
  }
  return aside;
}

const isSameWatermarks = (left: FactWatermarks, right: FactWatermarks): boolean =>
  FACT_WATERMARK_FIELDS.every((field) => left[field] === right[field]);

export async function guardedRestore(options: {
  backupDir: string;
  targetStorePath: string;
  targetKnowledgePath?: string;
  targetArtifactsRoot?: string;
  /** Why the restore happens; recorded verbatim in the recovery epoch log. */
  reason: string;
  /** Who performs the restore; recorded verbatim in the recovery epoch log. */
  actor: string;
  at?: string;
  /** Explicit operator attestation that no writer is alive; skips the lease probe only. */
  assumeWriterStopped?: boolean;
  /** PostgreSQL only: take over a still-held writer lease instead of refusing (records an
   *  `owner_dead` handoff). Without it a live lease is a refusal. */
  takeoverWriterLease?: boolean;
}): Promise<GuardedRestoreReport> {
  // 引擎分派：PG 目标没有库文件可挪，水位/租约/代次都落在库内，守卫实现在 guarded-restore-pg.ts。
  if (isPostgresTarget(options.targetStorePath)) {
    const { guardedRestorePg } = await import('./guarded-restore-pg.js');
    return guardedRestorePg(options);
  }
  const target = resolve(options.targetStorePath);
  // ① 水位守卫：旧备份不得覆盖新事实。不允许就抛错，此时一个文件都还没动。
  const manifest = await readManifestForGuard(options.backupDir);
  const assessment = assessRestore({
    backup: manifest?.facts ? { facts: manifest.facts.control, recoveryEpoch: manifest.facts.recoveryEpoch } : {},
    current: factWatermarksOf(target),
  });
  if (!assessment.allowed) throw new PlatformError(assessment.code ?? 'RESTORE_GUARD_REFUSED', assessment.detail);
  // ② 写者检查：目标库租约仍活着就不动目标（R10：恢复前确认所有写入口已停）。
  if (!options.assumeWriterStopped) {
    const expiresAt = writerLeaseExpiresAt(target);
    if (expiresAt !== undefined && expiresAt > Date.now()) {
      throw new PlatformError('RESTORE_WRITER_ACTIVE', `writer lease held until ${new Date(expiresAt).toISOString()}`);
    }
  }
  // ③ 原库连同 -wal/-shm 挪到一旁保留，供事后取证；恢复失败时它仍在原地。
  const asidePath = await moveStoreAside(target);
  // ④ 恢复前推进独立 recoveryEpoch：被回滚的库永远对不上新代次（X-43）。
  await mkdir(dirname(target), { recursive: true });
  const epochRecord = advanceRecoveryEpoch(target, {
    reason: options.reason,
    actor: options.actor,
    at: options.at ?? new Date().toISOString(),
  });
  // ⑤ 既有恢复流程：自带完整校验、暂存、swap 与回滚。
  const verification = await restoreBackup({
    backupDir: options.backupDir,
    targetStorePath: target,
    targetKnowledgePath: options.targetKnowledgePath,
    targetArtifactsRoot: options.targetArtifactsRoot,
  });
  // ⑥ 复核：清单带水位时，恢复后的库必须与之逐字段相等，否则恢复结果不可信。
  const restoredWatermarks = factWatermarksOf(target);
  if (manifest?.facts && (!restoredWatermarks || !isSameWatermarks(restoredWatermarks, manifest.facts.control))) {
    throw new PlatformError(
      'RESTORE_WATERMARK_MISMATCH',
      `restored ${JSON.stringify(restoredWatermarks)} != manifest ${JSON.stringify(manifest.facts.control)}`,
    );
  }
  if (!restoredWatermarks) throw new PlatformError('RESTORE_WATERMARK_MISMATCH', 'restored store is unreadable');
  return { assessment, ...(asidePath ? { asidePath } : {}), epoch: epochRecord.epoch, verification, restoredWatermarks };
}
