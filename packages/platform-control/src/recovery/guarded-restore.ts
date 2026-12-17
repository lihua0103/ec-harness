/** Guarded restore (R10/X-43): orchestration entry over the engine-specific implementations.
 *
 *  PostgreSQL is the only restore target: the target holds no store file to move aside — watermarks,
 *  writer lease and recovery epoch all live inside the database — so the guard itself is implemented
 *  in `guarded-restore-pg.ts`:
 *    1. a backup is refused when the target holds facts the backup does not cover (NFR-04);
 *    2. a live writer lease blocks the restore unless the caller takes the lease over
 *       (`takeoverWriterLease`, recorded as an `owner_dead` handoff);
 *    3. the recovery epoch is advanced after the swap (X-43).
 *  SQLite file targets are no longer a supported store engine and are refused before any write.
 */
import { isPostgresTarget, type BackupVerification } from '../backup.js';
import { PlatformError } from '../registry.js';
import type { RestoreAssessment } from './restore-guard.js';
import type { FactWatermarks } from './fact-watermarks.js';

export interface GuardedRestoreReport {
  assessment: RestoreAssessment;
  /** Recovery epoch after the mandatory advance. */
  epoch: number;
  verification: BackupVerification;
  restoredWatermarks: FactWatermarks;
  /** PostgreSQL only: content digest the restore proved against the backup. */
  contentDigest?: string;
  /** PostgreSQL only: writer lease taken over during the restore (`owner_dead` handoff). */
  leaseTakeover?: { fromOwner: string; epoch: number; reason: 'owner_dead' };
}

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
  // PostgreSQL 是唯一存储引擎：文件路径目标在写任何字节之前直接拒绝。
  throw new PlatformError('RESTORE_TARGET_ENGINE_UNSUPPORTED', options.targetStorePath);
}
