/** Consistent backup and verified restore for the control-plane store.
 *
 *  PostgreSQL is the only store engine and is backed up logically with `pg_dump --format=custom`
 *  (see `backup-pg.ts`). Sealed artifacts are copied byte-for-byte and every file is digested in a
 *  manifest, so a restore can prove it restored exactly what was backed up. The engine is chosen by
 *  the source: a `postgres://`/`postgresql://` URL means PostgreSQL, anything else is refused.
 *
 *  This is a deployment capability, not a high-availability story: it does not stream, replicate
 *  or schedule itself, and it does not claim an RPO/RTO.
 */
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { AuthorizationError, type PlatformPolicy, type Principal } from './policy.js';
import { PlatformError } from './registry.js';
import { isManifestFacts, type FactWatermarks } from './recovery/fact-watermarks.js';
import type { PgBackupMetadata } from './backup-pg.js';

const PG_URL_PATTERN = /^postgres(ql)?:\/\//i;

/** True when `target` is a PostgreSQL connection string rather than a SQLite file path. */
export const isPostgresTarget = (target: string): boolean => PG_URL_PATTERN.test(target.trim());

export interface BackupManifest {
  format: 'platform-control-backup/v1';
  createdAt: string;
  store: { file: string; bytes: number; digest: string };
  /** Optional knowledge store. Backups produced without `knowledgeStorePath` keep the exact v1
   *  shape so existing callers/tests are unaffected. */
  knowledge?: { file: string; bytes: number; digest: string };
  /** REG-12/REG-03③：知识库旁的库外资产库（模板等不可变资产），与知识库同一份清单覆盖。 */
  knowledgeAssets?: { dir: string; files: number; bytes: number; digest: string };
  artifacts?: { files: number; bytes: number; digest: string };
  /** STG-07：库外审计锚点文件随备份复制；恢复前重算 sha256 比对，缺失或改动都拒绝。 */
  auditAnchor?: { file: string; digest: string };
  /** NFR-04：备份时点的事实水位与恢复代次。受守卫恢复据此拒绝「旧备份覆盖新事实」；
   *  旧清单没有该段照常通过。 */
  facts?: { control: FactWatermarks; recoveryEpoch: number };
  /** 存储引擎。缺省（旧清单）= sqlite；`postgresql` 时 `store.file` 是 pg_dump 归档，`pg` 段必填。 */
  engine?: 'sqlite' | 'postgresql';
  /** PostgreSQL 引擎专属元数据（仅 engine === 'postgresql' 时出现）。 */
  pg?: PgBackupMetadata;
}

export const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

/** Relative-path + content digest tree, stable across platforms (forward slashes, sorted). */
export async function treeDigest(root: string): Promise<{ files: number; bytes: number; digest: string }> {
  const entries: Array<{ path: string; digest: string; bytes: number }> = [];
  const walk = async (directory: string): Promise<void> => {
    const items = await readdir(directory, { withFileTypes: true });
    for (const item of items.sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = join(directory, item.name);
      if (item.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!item.isFile()) continue;
      const data = await readFile(absolute);
      entries.push({
        path: relative(root, absolute).split('\\').join('/'),
        digest: sha256(data),
        bytes: data.length,
      });
    }
  };
  if (!(await stat(root).then((info) => info.isDirectory()).catch(() => false))) {
    return { files: 0, bytes: 0, digest: sha256(Buffer.alloc(0)) };
  }
  await walk(root);
  const digest = sha256(Buffer.from(JSON.stringify(entries), 'utf8'));
  return {
    files: entries.length,
    bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    digest,
  };
}

export interface BackupResult {
  outDir: string;
  manifestPath: string;
  manifest: BackupManifest;
}

export interface BackupOptions {
  storePath: string;
  /** P0-4：知识库与主库同一份备份清单，避免恢复后 Run 的 knowledge 引用悬空。 */
  knowledgeStorePath?: string;
  artifactsRoot?: string;
  /** STG-07：库外审计锚点文件；给出时其 sha256 进入备份清单。 */
  auditAnchorPath?: string;
  outDir: string;
  now?: Date;
}

/**
 * Copy the control store (and, when provided, the knowledge store and the sealed-artifact root)
 * into a new directory. The target must be empty or absent; an existing backup is never silently
 * overwritten, and a failed backup never leaves a half-written directory.
 *
 * Engine dispatch: `storePath` must be a PostgreSQL URL (`postgres://`/`postgresql://`) → logical
 * `pg_dump` backup (`backup-pg.ts`); PostgreSQL is the only store engine, anything else is refused.
 */
export async function backupControlStore(options: BackupOptions): Promise<BackupResult> {
  if (!isPostgresTarget(options.storePath)) {
    throw new PlatformError('BACKUP_TARGET_ENGINE_UNSUPPORTED', options.storePath);
  }
  const { pgBackupControlStore } = await import('./backup-pg.js');
  return pgBackupControlStore(options);
}

export interface BackupVerification {
  ok: boolean;
  manifest: BackupManifest;
  problems: string[];
}

/** Recompute every digest a backup claims; any mismatch is reported, never repaired in place.
 *  P0-11：字节相同不等于「能用的库」——PostgreSQL 额外做 `pg_restore --list` 归档完整性校验，
 *  否则一个哈希自洽的空库/损坏库可以通过验收。引擎按清单的 `engine` 段（缺省 sqlite）分派；
 *  SQLite 清单已无对应引擎，按校验失败报告而不是通过。 */
export async function verifyBackup(outDir: string): Promise<BackupVerification> {
  const root = resolve(outDir);
  const problems: string[] = [];
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8')) as BackupManifest;
  } catch {
    throw new PlatformError('BACKUP_MANIFEST_MISSING', root);
  }
  if (manifest.format !== 'platform-control-backup/v1') problems.push('FORMAT_UNSUPPORTED');
  // NFR-04：清单带 facts 段时必须形状完整；旧清单没有该段照常通过。
  if (manifest.facts !== undefined && !isManifestFacts(manifest.facts)) problems.push('FACTS_SHAPE_INVALID');
  if (manifest.engine === 'postgresql' || manifest.pg !== undefined) {
    const { verifyPgStore, verifyPgKnowledge } = await import('./backup-pg.js');
    problems.push(...(await verifyPgStore(root, manifest)));
    problems.push(...(await verifyPgKnowledge(root, manifest)));
  } else {
    problems.push('STORE_ENGINE_UNSUPPORTED');
  }
  if (manifest.artifacts) {
    const actual = await treeDigest(join(root, 'artifacts'));
    if (actual.files !== manifest.artifacts.files) problems.push('ARTIFACT_FILE_COUNT_MISMATCH');
    if (actual.bytes !== manifest.artifacts.bytes) problems.push('ARTIFACT_BYTES_MISMATCH');
    if (actual.digest !== manifest.artifacts.digest) problems.push('ARTIFACT_DIGEST_MISMATCH');
  }
  if (manifest.knowledgeAssets) {
    // REG-12：资产目录同样按相对路径+内容摘要校验；缺失/多/改都算验收失败。
    const actual = await treeDigest(join(root, manifest.knowledgeAssets.dir)).catch(() => ({ files: -1, bytes: -1, digest: '' }));
    if (actual.files !== manifest.knowledgeAssets.files) problems.push('KNOWLEDGE_ASSET_FILE_COUNT_MISMATCH');
    if (actual.bytes !== manifest.knowledgeAssets.bytes) problems.push('KNOWLEDGE_ASSET_BYTES_MISMATCH');
    if (actual.digest !== manifest.knowledgeAssets.digest) problems.push('KNOWLEDGE_ASSET_DIGEST_MISMATCH');
  }
  return { ok: problems.length === 0, manifest, problems };
}

/**
 * Restore a verified backup into the target paths.
 *
 *   1. `verifyBackup` must pass entirely — nothing is written otherwise.
 *   2. a PostgreSQL manifest is replayed by `pg_restore --clean --single-transaction` and proved
 *      by content digest (see `backup-pg.ts`).
 *
 *  SQLite manifests have no engine to restore into any more and are refused before any write.
 */
export async function restoreBackup(options: {
  backupDir: string;
  targetStorePath: string;
  /** P0-4：备份含 knowledge 段时必须给出知识库目标路径，否则恢复后 Run 的引用会悬空。 */
  targetKnowledgePath?: string;
  targetArtifactsRoot?: string;
}): Promise<BackupVerification> {
  // 1. 先完整校验；未通过一个字节都不写。
  const verification = await verifyBackup(options.backupDir);
  if (!verification.ok) throw new PlatformError('BACKUP_VERIFY_FAILED', verification.problems.join(','));
  const manifest = verification.manifest;
  if (manifest.engine === 'postgresql' || manifest.pg !== undefined) {
    // PostgreSQL：目标是连接串（不是文件路径），不能走文件替换流程；由 PG 实现
    // 用 `pg_restore --clean --single-transaction` 重放，再按内容摘要核对。
    const { restorePgBackup } = await import('./backup-pg.js');
    return restorePgBackup(options, verification);
  }
  throw new PlatformError('BACKUP_MANIFEST_ENGINE_UNSUPPORTED', options.targetStorePath);
}

/** One audit event emitted for every dead-letter replay attempt (allowed or refused). */
export interface OpsReplayAudit {
  action: 'DEAD_LETTER_REPLAY';
  actorId: string;
  kind: Principal['kind'];
  allowed: boolean;
  reason: string;
  at: string;
}

/**
 * D27 ops gate: replaying dead letters is a privileged administrative operation. This gate mirrors
 * the production service-layer rule (`PlatformControlService.replayKnowledgeCaptureDeadLetters`
 * authorizes the operator-only `run.reconcile` action) so the synthetic drill exercises the same
 * authority model, and it additionally emits an audit event for **both** allowed and refused
 * attempts through the caller-supplied `audit` sink — the service only audits successful replays,
 * so a refused attempt would otherwise leave no trail.
 *
 * Returns the authorized identity on success and throws `PLATFORM_AUTHORIZATION_DENIED` on refusal
 * (after the audit event). A service or any other non-operator principal is refused because
 * `run.reconcile` is an operator-only action.
 *
 * Scope note (D27): this ticket may not edit service/store/http, so the production HTTP route
 * (`POST /api/learning/capture-outbox`) is wired to the service method by the concurrent ticket that
 * owns those files; this gate is the D27 drill/test surface and is used by
 * `scripts/drill-backup-restore.cjs`.
 */
export function authorizeOpsReplay(
  policy: PlatformPolicy,
  principal: Principal,
  audit: (event: OpsReplayAudit) => void,
  now: Date = new Date(),
): { actorId: string; kind: Principal['kind'] } {
  let allowed = true;
  let reason = 'AUTHORIZED';
  try {
    policy.authorize(principal, 'run.reconcile');
  } catch (error) {
    allowed = false;
    reason = error instanceof AuthorizationError ? error.code : 'POLICY_DENIED';
  }
  audit({
    action: 'DEAD_LETTER_REPLAY',
    actorId: principal.actorId,
    kind: principal.kind,
    allowed,
    reason,
    at: now.toISOString(),
  });
  if (!allowed) throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', `dead-letter.replay:${reason}`);
  return { actorId: principal.actorId, kind: principal.kind };
}
