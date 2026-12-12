/** Consistent backup and verified restore for the control-plane store.
 *
 *  Two engines share one manifest contract:
 *    - SQLite is backed up with `VACUUM INTO`, which produces a transactionally consistent copy
 *      even while WAL is active.
 *    - PostgreSQL is backed up logically with `pg_dump --format=custom` (see `backup-pg.ts`).
 *
 *  Sealed artifacts are copied byte-for-byte and every file is digested in a manifest, so a restore
 *  can prove it restored exactly what was backed up. The engine is chosen by the source: a
 *  `postgres://`/`postgresql://` URL means PostgreSQL, anything else is a SQLite file path.
 *
 *  This is a deployment capability, not a high-availability story: it does not stream, replicate
 *  or schedule itself, and it does not claim an RPO/RTO.
 */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { AuthorizationError, type PlatformPolicy, type Principal } from './policy.js';
import { PlatformError } from './registry.js';
import { isManifestFacts, readFactWatermarks, type FactWatermarks } from './recovery/fact-watermarks.js';
import { readRecoveryEpoch } from './recovery/recovery-epoch.js';
import { CONTROL_APPLICATION_ID } from './store.js';
import type { PgBackupMetadata } from './backup-pg.js';

const PG_URL_PATTERN = /^postgres(ql)?:\/\//i;

/** True when `target` is a PostgreSQL connection string rather than a SQLite file path. */
export const isPostgresTarget = (target: string): boolean => PG_URL_PATTERN.test(target.trim());

/** 知识库的 SQLite application_id（与 platform-knowledge/src/store.ts 的常量保持一致）。
 *  两侧必须相等才能把知识库当作知识库备份/恢复——「非零」不足以区分两个库。 */
const KNOWLEDGE_APPLICATION_ID = 1162038091;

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
  /** NFR-04：备份时点的事实水位（取自快照副本，与备份字节严格一致）与恢复代次（取自活库旁的
   *  recovery-epoch sidecar）。受守卫恢复据此拒绝「旧备份覆盖新事实」；旧清单没有该段照常通过。 */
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

/**
 * P0-4：源库存在性 + 完整性 + 身份校验。控制面库与知识库复用同一套标准，
 * 只是 `expectedApplicationId` 不同（两个库的 application_id 必须各自精确匹配，
 * 「非零即可」会让一个 knowledge.sqlite 冒充控制面库并通过验收）。
 * `new DatabaseSync(path)` 对不存在的路径会顺手创建空库，因此必须在打开前先 stat。
 */
async function assertBackupSource(
  sourcePath: string,
  expectedApplicationId: number,
  codes: { missing: string; notDatabase: string },
): Promise<void> {
  const info = await stat(sourcePath).catch(() => undefined);
  if (!info || !info.isFile() || info.size === 0) throw new PlatformError(codes.missing, sourcePath);
  const probe = new DatabaseSync(sourcePath, { readOnly: true, allowExtension: false });
  try {
    probe.exec('PRAGMA busy_timeout=5000');
    const integrity = probe.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
    const verdict = integrity ? String(Object.values(integrity)[0] ?? '') : '';
    if (verdict.toLowerCase() !== 'ok') throw new PlatformError(codes.notDatabase, verdict);
    const applicationId = Number((probe.prepare('PRAGMA application_id').get() as Record<string, unknown> | undefined)?.application_id ?? 0);
    // 空库/未初始化库（0/0）、外部构造的库，以及「另一个平台库」一律拒绝：备份一个空库不是备份。
    if (applicationId !== expectedApplicationId) {
      throw new PlatformError(codes.notDatabase, `EXPECTED_APPLICATION_ID_${expectedApplicationId}_GOT_${applicationId}`);
    }
    const tables = probe
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => String((row as Record<string, unknown>).name));
    if (tables.length === 0) throw new PlatformError(codes.notDatabase, 'NO_TABLES');
  } finally {
    probe.close();
  }
}

/** 备份清单的事实水位取自已生成的快照副本（不是活库），与备份字节严格一致。 */
function readSnapshotWatermarks(snapshotPath: string): FactWatermarks {
  const db = new DatabaseSync(snapshotPath, { readOnly: true, allowExtension: false });
  try {
    return readFactWatermarks(db);
  } finally {
    db.close();
  }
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
 * Copy the control store, the knowledge store (when provided) and the sealed-artifact root
 * (when provided) into a new directory. The target must be empty or absent; an existing backup
 * is never silently overwritten, and a failed backup never leaves a half-written directory.
 *
 * Engine dispatch: `storePath` is a PostgreSQL URL (`postgres://`/`postgresql://`) → logical
 * `pg_dump` backup (`backup-pg.ts`); otherwise it is a SQLite file path → `VACUUM INTO`.
 */
export async function backupControlStore(options: BackupOptions): Promise<BackupResult> {
  if (isPostgresTarget(options.storePath)) {
    const { pgBackupControlStore } = await import('./backup-pg.js');
    return pgBackupControlStore(options);
  }
  return sqliteBackupControlStore(options);
}

async function sqliteBackupControlStore(options: BackupOptions): Promise<BackupResult> {
  const outDir = resolve(options.outDir);
  // P0-1/P0-A：源库存在性 + 平台身份（必须等于控制面 application_id，而不是「非零即可」，
  // 否则 knowledge.sqlite 也会被当控制面库备份并通过验收）。
  await assertBackupSource(resolve(options.storePath), CONTROL_APPLICATION_ID, {
    missing: 'BACKUP_SOURCE_MISSING',
    notDatabase: 'BACKUP_SOURCE_NOT_A_DATABASE',
  });
  await mkdir(dirname(outDir), { recursive: true });
  const preexisting = await stat(outDir).then(() => true).catch(() => false);
  const existing = await readdir(outDir).catch(() => [] as string[]);
  if (existing.length > 0) throw new PlatformError('BACKUP_TARGET_NOT_EMPTY', outDir);
  await mkdir(outDir, { recursive: true });

  try {
    // P0-4：知识库与主库同标准校验后再 VACUUM INTO，避免空库/伪库进入备份清单。
    // 校验先于产出任何文件；失败由 catch 清理刚建的目录，不留半成品。
    const knowledgeSource = options.knowledgeStorePath ? resolve(options.knowledgeStorePath) : undefined;
    if (knowledgeSource) {
      await assertBackupSource(knowledgeSource, KNOWLEDGE_APPLICATION_ID, {
        missing: 'KNOWLEDGE_STORE_MISSING',
        notDatabase: 'KNOWLEDGE_STORE_NOT_A_DATABASE',
      });
    }
    const storeFile = 'control.sqlite';
    const target = join(outDir, storeFile);
    const db = new DatabaseSync(resolve(options.storePath), { allowExtension: false });
    try {
      db.exec('PRAGMA busy_timeout=5000');
      db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
    } finally {
      db.close();
    }
    const storeData = await readFile(target);
    const manifest: BackupManifest = {
      format: 'platform-control-backup/v1',
      createdAt: (options.now ?? new Date()).toISOString(),
      store: { file: storeFile, bytes: storeData.length, digest: sha256(storeData) },
    };
    // NFR-04：水位读刚生成的快照副本，代次读活库旁的 recovery-epoch sidecar。
    manifest.facts = {
      control: readSnapshotWatermarks(target),
      recoveryEpoch: readRecoveryEpoch(resolve(options.storePath)).epoch,
    };
    if (knowledgeSource) {
      const knowledgeFile = 'knowledge.sqlite';
      const knowledgeTarget = join(outDir, knowledgeFile);
      const knowledgeDb = new DatabaseSync(knowledgeSource, { allowExtension: false });
      try {
        knowledgeDb.exec('PRAGMA busy_timeout=5000');
        knowledgeDb.exec(`VACUUM INTO '${knowledgeTarget.replaceAll("'", "''")}'`);
      } finally {
        knowledgeDb.close();
      }
      const knowledgeData = await readFile(knowledgeTarget);
      manifest.knowledge = { file: knowledgeFile, bytes: knowledgeData.length, digest: sha256(knowledgeData) };
      // REG-12：模板字节已迁出知识库 BLOB，落在库旁 knowledge-assets/；不纳入清单则恢复后引用悬空。
      const knowledgeAssetsSource = join(dirname(knowledgeSource), 'knowledge-assets');
      if (await pathExists(knowledgeAssetsSource)) {
        const knowledgeAssetsTarget = join(outDir, 'knowledge-assets');
        await cp(knowledgeAssetsSource, knowledgeAssetsTarget, { recursive: true, force: false, errorOnExist: false });
        manifest.knowledgeAssets = { dir: 'knowledge-assets', ...(await treeDigest(knowledgeAssetsTarget)) };
      }
    }
    if (options.artifactsRoot) {
      const artifactsTarget = join(outDir, 'artifacts');
      await cp(resolve(options.artifactsRoot), artifactsTarget, { recursive: true, force: false, errorOnExist: false });
      manifest.artifacts = await treeDigest(artifactsTarget);
    }
    // STG-07：审计锚点文件纳入清单并复制进备份目录；读不到就拒绝备份。
    if (options.auditAnchorPath !== undefined) {
      let anchor: Buffer;
      try {
        anchor = await readFile(options.auditAnchorPath);
      } catch {
        throw new PlatformError('BACKUP_AUDIT_ANCHOR_MISSING', options.auditAnchorPath);
      }
      const anchorFile = 'audit-anchor.jsonl';
      await writeFile(join(outDir, anchorFile), anchor);
      manifest.auditAnchor = { file: anchorFile, digest: sha256(anchor) };
    }
    const manifestPath = join(outDir, 'manifest.json');
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    return { outDir, manifestPath, manifest };
  } catch (error) {
    // 失败即拒绝，不留半成品。目录若由本次调用创建则整体移除；调用方自带的空目录只删产物，
    // 避免把别人的目录结构一并删掉。
    if (preexisting) {
      await rm(join(outDir, 'control.sqlite'), { force: true }).catch(() => undefined);
      await rm(join(outDir, 'knowledge.sqlite'), { force: true }).catch(() => undefined);
      await rm(join(outDir, 'knowledge-assets'), { recursive: true, force: true }).catch(() => undefined);
      await rm(join(outDir, 'artifacts'), { recursive: true, force: true }).catch(() => undefined);
      await rm(join(outDir, 'manifest.json'), { force: true }).catch(() => undefined);
    } else {
      await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}

export interface BackupVerification {
  ok: boolean;
  manifest: BackupManifest;
  problems: string[];
}

/** Recompute every digest a backup claims; any mismatch is reported, never repaired in place.
 *  P0-11：字节相同不等于「能用的库」——SQLite 额外做 quick_check、身份 pragma 与关键表存在性校验，
 *  PostgreSQL 额外做 `pg_restore --list` 归档完整性校验，否则一个哈希自洽的空库/损坏库可以通过验收。
 *  引擎按清单的 `engine` 段（缺省 sqlite）分派。 */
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
    await verifySqliteStores(root, manifest, problems);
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

/** SQLite store/knowledge verification: byte digest + quick_check + application_id + table count. */
async function verifySqliteStores(root: string, manifest: BackupManifest, problems: string[]): Promise<void> {
  if (manifest.auditAnchor !== undefined) {
    try {
      const data = await readFile(resolve(root, manifest.auditAnchor.file));
      if (sha256(data) !== manifest.auditAnchor.digest) problems.push('AUDIT_ANCHOR_DIGEST_MISMATCH');
    } catch {
      problems.push('AUDIT_ANCHOR_MISSING');
    }
  }
  let storePath: string | undefined;
  try {
    // P2-1：manifest 里的 file 不得逃出备份目录。
    const candidate = resolve(root, manifest.store.file);
    if (!candidate.startsWith(root)) problems.push('STORE_PATH_ESCAPES_BACKUP');
    else storePath = candidate;
    const data = await readFile(candidate);
    if (data.length !== manifest.store.bytes) problems.push('STORE_BYTES_MISMATCH');
    if (sha256(data) !== manifest.store.digest) problems.push('STORE_DIGEST_MISMATCH');
  } catch {
    problems.push('STORE_MISSING');
  }
  if (storePath && problems.length === 0) {
    // 内容真实性：摘要对得上仍要证明是平台库。
    try {
      const probe = new DatabaseSync(storePath, { readOnly: true, allowExtension: false });
      try {
        const integrity = probe.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
        const verdict = integrity ? String(Object.values(integrity)[0] ?? '') : '';
        if (verdict.toLowerCase() !== 'ok') problems.push('STORE_QUICK_CHECK_FAILED');
        const applicationId = Number((probe.prepare('PRAGMA application_id').get() as Record<string, unknown> | undefined)?.application_id ?? 0);
        const userVersion = Number((probe.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined)?.user_version ?? 0);
        if (applicationId !== CONTROL_APPLICATION_ID) problems.push(`STORE_WRONG_APPLICATION_ID:${applicationId}`);
        const tableCount = Number(
          (probe.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").get() as Record<string, unknown> | undefined)?.n ?? 0,
        );
        if (tableCount === 0) problems.push('STORE_HAS_NO_TABLES');
      } finally {
        probe.close();
      }
    } catch {
      problems.push('STORE_UNREADABLE');
    }
  }
  // P0-4：知识库段与主库同一套验收——字节/摘要、quick_check、身份 pragma、表存在性。
  if (manifest.knowledge) {
    let knowledgePath: string | undefined;
    let knowledgeBytesOk = false;
    const escaped = !resolve(root, manifest.knowledge.file).startsWith(root);
    if (escaped) {
      // 逃出备份目录的路径一律不读，避免把目录外内容当成备份的一部分。
      problems.push('KNOWLEDGE_PATH_ESCAPES_BACKUP');
    } else {
      try {
        knowledgePath = resolve(root, manifest.knowledge.file);
        const data = await readFile(knowledgePath);
        const bytesOk = data.length === manifest.knowledge.bytes;
        const digestOk = sha256(data) === manifest.knowledge.digest;
        if (!bytesOk) problems.push('KNOWLEDGE_BYTES_MISMATCH');
        if (!digestOk) problems.push('KNOWLEDGE_DIGEST_MISMATCH');
        knowledgeBytesOk = bytesOk && digestOk;
      } catch {
        problems.push('KNOWLEDGE_STORE_MISSING');
      }
    }
    if (knowledgePath && knowledgeBytesOk) {
      try {
        const probe = new DatabaseSync(knowledgePath, { readOnly: true, allowExtension: false });
        try {
          const integrity = probe.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
          const verdict = integrity ? String(Object.values(integrity)[0] ?? '') : '';
          if (verdict.toLowerCase() !== 'ok') problems.push('KNOWLEDGE_QUICK_CHECK_FAILED');
          const applicationId = Number((probe.prepare('PRAGMA application_id').get() as Record<string, unknown> | undefined)?.application_id ?? 0);
          const userVersion = Number((probe.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined)?.user_version ?? 0);
          if (applicationId !== KNOWLEDGE_APPLICATION_ID) problems.push(`KNOWLEDGE_WRONG_APPLICATION_ID:${applicationId}`);
          const tableCount = Number(
            (probe.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").get() as Record<string, unknown> | undefined)?.n ?? 0,
          );
          if (tableCount === 0) problems.push('KNOWLEDGE_HAS_NO_TABLES');
        } finally {
          probe.close();
        }
      } catch {
        problems.push('KNOWLEDGE_UNREADABLE');
      }
    }
  }
}

/** True when `path` exists as a file or directory (any stat error means "not there"). */
async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(() => true).catch(() => false);
}

/** P0-2：把数据库旁的 `-wal`/`-shm` 从目标路径移走（等效删除，但保留回滚能力）。
 *  恢复必须发生在清理之后，否则 SQLite 会在打开时重放旧 WAL，把备份时点之后的事务带回恢复库。
 *  移不走就拒绝（`code`），绝不带着旧 WAL 继续替换。 */
async function stashSqliteSidecars(
  path: string,
  token: string,
  code: string,
): Promise<{ restore: () => Promise<void>; discard: () => Promise<void> }> {
  const stashed: Array<{ original: string; aside: string }> = [];
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${path}${suffix}`;
    if (!(await pathExists(sidecar))) continue;
    const aside = `${sidecar}.replaced-${token}`;
    try {
      await rename(sidecar, aside);
    } catch {
      /* 落到存在性检查，统一以 PlatformError 报出 */
    }
    if (await pathExists(sidecar)) {
      for (const entry of stashed) await rename(entry.aside, entry.original).catch(() => undefined);
      throw new PlatformError(code, sidecar);
    }
    stashed.push({ original: sidecar, aside });
  }
  return {
    restore: async () => {
      for (const entry of stashed) await rename(entry.aside, entry.original).catch(() => undefined);
    },
    discard: async () => {
      for (const entry of stashed) await rm(entry.aside, { force: true }).catch(() => undefined);
    },
  };
}

/** Replace `target` with `staged` via rename, remembering how to undo it.
 *  先原路径改名让位、再 rename 暂存，失败时把原资产放回——任一步失败都不会留下被替换的目标。
 *  成功后由调用方在**全部** rename 完成后再 `finalize`（删除让位的旧副本），
 *  这样多资产恢复不会在中途提交或留下垃圾。
 *  资产种类（数据库文件 / 产物目录）必须一致：否则改名会用一个文件顶掉整棵目录树。 */
async function replaceByRename(
  staged: string,
  target: string,
  token: string,
): Promise<{ rollback: () => Promise<void>; finalize: () => Promise<void> }> {
  const stagedIsDirectory = (await stat(staged)).isDirectory();
  const targetInfo = await stat(target).catch(() => undefined);
  if (targetInfo && targetInfo.isDirectory() !== stagedIsDirectory) {
    throw new PlatformError('RESTORE_ASSET_KIND_MISMATCH', target);
  }
  const aside = `${target}.replaced-${token}`;
  const hadTarget = targetInfo !== undefined;
  if (hadTarget) await rename(target, aside);
  try {
    await rename(staged, target);
  } catch (error) {
    if (hadTarget) await rename(aside, target).catch(() => undefined);
    throw error;
  }
  return {
    rollback: async () => {
      await rename(target, staged).catch(() => undefined);
      if (hadTarget) await rename(aside, target).catch(() => undefined);
    },
    finalize: async () => {
      if (hadTarget) await rm(aside, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

/**
 * Restore a verified backup into the target paths. The order is deliberate:
 *
 *   1. `verifyBackup` must pass entirely — nothing is written otherwise.
 *   2. store and knowledge are copied to sibling staging files (same filesystem, rename-safe).
 *   3. the targets' `-wal`/`-shm` are removed (P0-2) — a restore must not replay pre-backup WAL.
 *   4. artifacts are copied to a staging directory (still no target asset replaced).
 *   5. only then are the staging assets renamed into place, with rollback of anything already
 *      swapped if a later rename fails (P0-3).
 *
 *  A restore that fails at any point leaves the previous store/knowledge untouched.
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
    // PostgreSQL：目标是连接串（不是文件路径），不能走下面的 resolve/rename 流程；由 PG 实现
    // 用 `pg_restore --clean --single-transaction` 重放，再按内容摘要核对。
    const { restorePgBackup } = await import('./backup-pg.js');
    return restorePgBackup(options, verification);
  }
  const backupRoot = resolve(options.backupDir);

  const target = resolve(options.targetStorePath);
  const knowledgeTarget = options.targetKnowledgePath ? resolve(options.targetKnowledgePath) : undefined;
  if (manifest.knowledge && !knowledgeTarget) throw new PlatformError('KNOWLEDGE_TARGET_REQUIRED', target);
  if (!manifest.knowledge && knowledgeTarget) throw new PlatformError('KNOWLEDGE_NOT_IN_BACKUP', knowledgeTarget);
  const artifactsTarget =
    manifest.artifacts && options.targetArtifactsRoot ? resolve(options.targetArtifactsRoot) : undefined;

  const token = `${process.pid}-${Date.now()}`;
  const stagedStore = `${target}.restoring-${token}`;
  const stagedKnowledge = knowledgeTarget ? `${knowledgeTarget}.restoring-${token}` : undefined;
  // REG-12：资产目录跟随知识库目标（库旁 knowledge-assets），同批 swap。
  const knowledgeAssetsTarget = knowledgeTarget && manifest.knowledgeAssets
    ? join(dirname(knowledgeTarget), 'knowledge-assets')
    : undefined;
  const stagedKnowledgeAssets = knowledgeAssetsTarget ? `${knowledgeAssetsTarget}.restoring-${token}` : undefined;
  const stagedArtifacts = artifactsTarget ? `${artifactsTarget}.restoring-${token}` : undefined;
  const cleanStaging = async (): Promise<void> => {
    await rm(stagedStore, { force: true }).catch(() => undefined);
    if (stagedKnowledge) await rm(stagedKnowledge, { force: true }).catch(() => undefined);
    if (stagedKnowledgeAssets) await rm(stagedKnowledgeAssets, { recursive: true, force: true }).catch(() => undefined);
    if (stagedArtifacts) await rm(stagedArtifacts, { recursive: true, force: true }).catch(() => undefined);
  };

  try {
    // 2. 拷贝到暂存（先落到目标同目录的 sibling，避免跨盘 rename）。
    await mkdir(dirname(target), { recursive: true });
    await cp(join(backupRoot, manifest.store.file), stagedStore);
    const stagedStoreData = await readFile(stagedStore);
    if (stagedStoreData.length !== manifest.store.bytes || sha256(stagedStoreData) !== manifest.store.digest) {
      throw new PlatformError('BACKUP_VERIFY_FAILED', 'STAGED_STORE_MISMATCH');
    }
    if (knowledgeTarget && stagedKnowledge && manifest.knowledge) {
      await mkdir(dirname(knowledgeTarget), { recursive: true });
      await cp(join(backupRoot, manifest.knowledge.file), stagedKnowledge);
      const stagedKnowledgeData = await readFile(stagedKnowledge);
      if (stagedKnowledgeData.length !== manifest.knowledge.bytes || sha256(stagedKnowledgeData) !== manifest.knowledge.digest) {
        throw new PlatformError('BACKUP_VERIFY_FAILED', 'STAGED_KNOWLEDGE_MISMATCH');
      }
    }

    // 3. P0-2：替换前把两侧旧 `-wal`/`-shm` 移出目标路径，否则旧 WAL 会在恢复后被重放。
    //    用移走而非直接删除，失败时可把旧库连同旧 WAL 一起原样放回。
    const storeSidecars = await stashSqliteSidecars(target, token, 'STORE_SIDECAR_PRESENT');
    let knowledgeSidecars: Awaited<ReturnType<typeof stashSqliteSidecars>> | undefined;
    try {
      knowledgeSidecars = knowledgeTarget
        ? await stashSqliteSidecars(knowledgeTarget, token, 'KNOWLEDGE_SIDECAR_PRESENT')
        : undefined;
    } catch (error) {
      await storeSidecars.restore();
      throw error;
    }

    // 4. 产物与知识资产拷到暂存：这一步仍在替换任何目标资产之前，失败时 store 必然未被替换。
    try {
      if (stagedKnowledgeAssets) {
        await mkdir(dirname(knowledgeAssetsTarget!), { recursive: true });
        await cp(join(backupRoot, manifest.knowledgeAssets!.dir), stagedKnowledgeAssets, { recursive: true });
      }
      if (artifactsTarget && stagedArtifacts) {
        await mkdir(dirname(artifactsTarget), { recursive: true });
        await cp(join(backupRoot, 'artifacts'), stagedArtifacts, { recursive: true });
      }
    } catch (error) {
      await storeSidecars.restore();
      if (knowledgeSidecars) await knowledgeSidecars.restore();
      throw error;
    }

    // 5. 最后一步才是 rename；任一 rename 失败就回滚已替换的资产（P0-3）。
    const swaps: Array<Awaited<ReturnType<typeof replaceByRename>>> = [];
    try {
      swaps.push(await replaceByRename(stagedStore, target, token));
      if (knowledgeTarget && stagedKnowledge) {
        swaps.push(await replaceByRename(stagedKnowledge, knowledgeTarget, token));
      }
      if (knowledgeAssetsTarget && stagedKnowledgeAssets) {
        swaps.push(await replaceByRename(stagedKnowledgeAssets, knowledgeAssetsTarget, token));
      }
      if (artifactsTarget && stagedArtifacts) {
        swaps.push(await replaceByRename(stagedArtifacts, artifactsTarget, token));
      }
    } catch (error) {
      for (const swap of [...swaps].reverse()) await swap.rollback().catch(() => undefined);
      await storeSidecars.restore();
      if (knowledgeSidecars) await knowledgeSidecars.restore();
      throw error;
    }
    // 全部 rename 成功后才丢弃让位的旧副本与旧 WAL；此处失败不影响已提交的恢复结果。
    for (const swap of swaps) await swap.finalize();
    await storeSidecars.discard();
    if (knowledgeSidecars) await knowledgeSidecars.discard();
  } catch (error) {
    await cleanStaging();
    throw error;
  }
  return verification;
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