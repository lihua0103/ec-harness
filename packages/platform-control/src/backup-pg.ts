/** PostgreSQL backup implementation for the control plane (and, when it is PostgreSQL too, the
 *  knowledge store).
 *
 *  Logical backup: `pg_dump --format=custom` writes one self-describing archive per database, which
 *  `pg_restore` can list (integrity/metadata proof) and replay (restore). The archive bytes are
 *  **not** reproducible run to run — the custom format embeds a dump timestamp and per-object TOC
 *  ids — so the byte digest is only used for tamper detection, never as an equality claim between
 *  two dumps.
 *
 *  Digest split (deliberate):
 *    - `store.digest` / `knowledge.digest` = sha256 of the archive file bytes. A single flipped
 *      byte in the backup directory therefore fails `verifyBackup` with STORE_DIGEST_MISMATCH, and
 *      a failed verification blocks the restore before anything is written.
 *    - `pg.contentDigest` = content digest of the database, computed identically at backup time
 *      (from the live source) and after restore (from the target). It is what proves "the restore
 *      reproduced the same rows", independent of dump bytes.
 *
 *  Content digest algorithm (order-independent, schema-order-independent):
 *    for every base table in schema `public`, ordered by table name:
 *      h_i   = md5(row_to_json(t)::text)   for each row (PostgreSQL-side, one md5 per row)
 *      table = count(*) || ':' || coalesce(md5(string_agg(h_i, '' ORDER BY h_i)), '')
 *    digest = sha256(JSON.stringify([{ table, rows, digest }, ...]))
 *  Sorting the per-row hashes makes the digest independent of physical row order; hashing the
 *  canonical `row_to_json` text keeps it independent of column ordering quirks in queries. Two
 *  databases with the same rows yield the same digest even though their dumps differ byte-wise.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { PgConnection } from './pg/pg-connection.js';
import { PlatformError } from './registry.js';
import { isPostgresTarget, sha256, treeDigest } from './backup.js';
import type { BackupManifest, BackupOptions, BackupResult, BackupVerification } from './backup.js';

/** Metadata the PostgreSQL engine stores in the manifest. All fields are additive to v1. */
export interface PgBackupMetadata {
  format: 'pg_dump-custom';
  /** Content digest of the control database at backup time (algorithm in the file header). */
  contentDigest: string;
  /** Content digest of the knowledge database when one is part of this backup. */
  knowledgeContentDigest?: string;
  database: string;
  serverVersion: string;
  toolVersion: string;
  /** STG-07：角色与 RLS 策略清单摘要（恢复时重算并比对）。 */
  securityDigest?: string;
  rolesDigest?: string;
  rlsDigest?: string;
  /** STG-07：库外审计锚点文件的 sha256；备份时给出锚点路径才出现。 */
  auditAnchorDigest?: string;
  auditAnchorFile?: string;
}

/** 角色与 RLS 清单：名称/属性/策略都进摘要，恢复后重算即可发现策略被改或缺失。 */
export interface PgSecurityInventory {
  rolesDigest: string;
  rlsDigest: string;
  digest: string;
  roleCount: number;
  policyCount: number;
}

/** 计算角色与 RLS 清单摘要；连接失败按调用方传播。 */
export function pgSecurityInventory(connectionString: string): PgSecurityInventory {
  const conn = new PgConnection(connectionString);
  try {
    const roles = conn
      .prepare('SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles ORDER BY rolname')
      .all();
    const policies = conn
      .prepare('SELECT schemaname, tablename, policyname, cmd, roles, qual, with_check FROM pg_policies ORDER BY schemaname, tablename, policyname')
      .all();
    const rolesDigest = sha256(Buffer.from(JSON.stringify(roles), 'utf8'));
    const rlsDigest = sha256(Buffer.from(JSON.stringify(policies), 'utf8'));
    return {
      rolesDigest,
      rlsDigest,
      digest: sha256(Buffer.from(JSON.stringify({ rolesDigest, rlsDigest }), 'utf8')),
      roleCount: roles.length,
      policyCount: policies.length,
    };
  } finally {
    conn.close();
  }
}

/** Resolve a PostgreSQL client binary: explicit dir > PATH > Windows default install roots. */
const pgBinEnv = 'EC_CLINICAL_PG_BIN';
let cachedBinDir: string | undefined;

function pgBinDir(): string {
  if (cachedBinDir !== undefined) return cachedBinDir;
  const configured = process.env[pgBinEnv] ?? process.env.PG_BIN;
  const exe = process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump';
  if (configured && existsSync(join(configured, exe))) {
    cachedBinDir = configured;
    return configured;
  }
  try {
    execFileSync(exe, ['--version'], { stdio: 'ignore' });
    cachedBinDir = '';
    return '';
  } catch {
    /* not on PATH — fall through to the default install roots */
  }
  if (process.platform === 'win32') {
    const root = 'C:/Program Files/PostgreSQL';
    const versions = existsSync(root)
      ? readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }))
      : [];
    for (const version of versions) {
      const candidate = join(root, version, 'bin');
      if (existsSync(join(candidate, exe))) {
        cachedBinDir = candidate;
        return candidate;
      }
    }
  }
  throw new PlatformError('PG_TOOL_NOT_FOUND', `pg_dump not found on PATH; set ${pgBinEnv} to the PostgreSQL bin directory`);
}

const pgTool = (name: string): string => {
  const dir = pgBinDir();
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  return dir === '' ? exe : join(dir, exe);
};

const toolVersion = (name: string): string => {
  try {
    return execFileSync(pgTool(name), ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
};

const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Content digest of every base table in `public`; see the algorithm note in the file header. */
function contentDigestOf(conn: PgConnection): { digest: string; tables: Array<{ table: string; rows: number; digest: string }> } {
  const tables = conn
    .prepare("SELECT table_name AS name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name")
    .all()
    .map((row) => String(row.name));
  const entries: Array<{ table: string; rows: number; digest: string }> = [];
  for (const table of tables) {
    const row = conn
      .prepare(
        `SELECT count(*)::text AS rows, coalesce(md5(string_agg(h, '' ORDER BY h)), md5('')) AS digest
           FROM (SELECT md5(row_to_json(t)::text) AS h FROM public.${quoteIdent(table)} t) s`,
      )
      .get() as { rows?: unknown; digest?: unknown } | undefined;
    entries.push({
      table,
      rows: Number(row?.rows ?? 0),
      digest: String(row?.digest ?? ''),
    });
  }
  const digest = sha256(Buffer.from(JSON.stringify(entries), 'utf8'));
  return { digest, tables: entries };
}

/** Read the content digest of a database (opens and closes its own connection). */
export function pgContentDigest(connectionString: string): string {
  const conn = new PgConnection(connectionString);
  try {
    return contentDigestOf(conn).digest;
  } finally {
    conn.close();
  }
}

/** Source-side checks: the database must be reachable and hold at least one base table. A
 *  connection failure is the PostgreSQL analogue of a missing SQLite file; an empty schema is the
 *  analogue of "not a platform database" (backing up an empty database is not a backup). */
function assertPgSource(connectionString: string, codes: { unreachable: string; notDatabase: string }): void {
  let conn: PgConnection;
  try {
    conn = new PgConnection(connectionString);
  } catch (error) {
    throw new PlatformError(codes.unreachable, error instanceof Error ? error.message : String(error));
  }
  try {
    const row = conn
      .prepare("SELECT count(*) AS n FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")
      .get() as { n?: unknown } | undefined;
    if (Number(row?.n ?? 0) === 0) throw new PlatformError(codes.notDatabase, 'NO_TABLES');
  } finally {
    conn.close();
  }
}

/** One logical dump. `--no-owner/--no-privileges` keeps the archive portable across deployments
 *  whose role names differ; the custom format is required for `pg_restore --list` verification. */
function runPgDump(connectionString: string, outFile: string): void {
  execFileSync(
    pgTool('pg_dump'),
    ['--format=custom', '--no-owner', '--no-privileges', '--file', outFile, connectionString],
    { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 },
  );
}

/** Archive integrity: the TOC must parse and it must contain table data. This proves the file is a
 *  readable dump of a non-empty database, not just a file with a matching hash. */
function archiveProblems(archivePath: string, prefix: string): string[] {
  let listing: string;
  try {
    listing = execFileSync(pgTool('pg_restore'), ['--list', archivePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    // 客户端工具缺失与归档损坏都算「不能证明归档可用」，但报不同的 code 便于运维定位。
    return [error instanceof PlatformError ? `${prefix}_ARCHIVE_TOOL_MISSING` : `${prefix}_ARCHIVE_UNREADABLE`];
  }
  return /TABLE DATA/.test(listing) ? [] : [`${prefix}_ARCHIVE_HAS_NO_TABLE_DATA`];
}

const pgManifestProblems = (manifest: BackupManifest): string[] => {
  const pg = manifest.pg;
  if (!pg || typeof pg !== 'object') return ['PG_METADATA_MISSING'];
  const problems: string[] = [];
  if (pg.format !== 'pg_dump-custom') problems.push('PG_FORMAT_UNSUPPORTED');
  if (typeof pg.contentDigest !== 'string' || !/^[a-f0-9]{64}$/.test(pg.contentDigest)) {
    problems.push('PG_CONTENT_DIGEST_INVALID');
  }
  if (manifest.knowledge !== undefined) {
    const knowledgeDigest = pg.knowledgeContentDigest;
    if (typeof knowledgeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(knowledgeDigest)) {
      problems.push('PG_KNOWLEDGE_CONTENT_DIGEST_INVALID');
    }
  }
  return problems;
};

/** Store-side verification for a PostgreSQL backup: manifest metadata shape, archive byte
 *  identity, and archive readability. Artifacts/knowledge-assets trees are checked by the caller
 *  because they are engine-independent files. */
export async function verifyPgStore(root: string, manifest: BackupManifest): Promise<string[]> {
  const problems = pgManifestProblems(manifest);
  if (manifest.auditAnchor !== undefined) {
    try {
      const anchor = await readFile(resolve(root, manifest.auditAnchor.file));
      if (sha256(anchor) !== manifest.auditAnchor.digest) problems.push('AUDIT_ANCHOR_DIGEST_MISMATCH');
    } catch {
      problems.push('AUDIT_ANCHOR_MISSING');
    }
  }
  let archivePath: string | undefined;
  try {
    const candidate = resolve(root, manifest.store.file);
    if (!candidate.startsWith(root)) problems.push('STORE_PATH_ESCAPES_BACKUP');
    else archivePath = candidate;
    const data = await readFile(candidate);
    if (data.length !== manifest.store.bytes) problems.push('STORE_BYTES_MISMATCH');
    if (sha256(data) !== manifest.store.digest) problems.push('STORE_DIGEST_MISMATCH');
  } catch {
    problems.push('STORE_MISSING');
  }
  if (archivePath && problems.length === 0) problems.push(...archiveProblems(archivePath, 'STORE'));
  return problems;
}

/** Knowledge-side verification for a PostgreSQL backup (same standard as the control archive). */
export async function verifyPgKnowledge(root: string, manifest: BackupManifest): Promise<string[]> {
  if (!manifest.knowledge) return [];
  const problems: string[] = [];
  let archivePath: string | undefined;
  const escaped = !resolve(root, manifest.knowledge.file).startsWith(root);
  if (escaped) {
    problems.push('KNOWLEDGE_PATH_ESCAPES_BACKUP');
  } else {
    try {
      archivePath = resolve(root, manifest.knowledge.file);
      const data = await readFile(archivePath);
      if (data.length !== manifest.knowledge.bytes) problems.push('KNOWLEDGE_BYTES_MISMATCH');
      if (sha256(data) !== manifest.knowledge.digest) problems.push('KNOWLEDGE_DIGEST_MISMATCH');
    } catch {
      problems.push('KNOWLEDGE_STORE_MISSING');
    }
  }
  if (archivePath && problems.length === 0) problems.push(...archiveProblems(archivePath, 'KNOWLEDGE'));
  return problems;
}

/**
 * Logical backup of the control database plus (optionally) the knowledge database and the
 * sealed-artifact tree. Same contract as `backupControlStore`: the target must be empty or absent,
 * a failure leaves no half-written directory, and the manifest keeps the v1 shape plus `engine`
 * and `pg`.
 */
export async function pgBackupControlStore(options: BackupOptions): Promise<BackupResult> {
  const outDir = resolve(options.outDir);
  assertPgSource(options.storePath, {
    unreachable: 'BACKUP_SOURCE_MISSING',
    notDatabase: 'BACKUP_SOURCE_NOT_A_DATABASE',
  });
  const knowledgeSource = options.knowledgeStorePath;
  if (knowledgeSource !== undefined) {
    if (!isPostgresTarget(knowledgeSource)) {
      // Mixed engines (PostgreSQL control + SQLite knowledge) are not supported by this engine:
      // the knowledge SQLite copy is owned by the SQLite path in backup.ts.
      throw new PlatformError('BACKUP_ENGINE_MISMATCH', 'knowledge store must be a PostgreSQL URL when the control store is PostgreSQL');
    }
    assertPgSource(knowledgeSource, {
      unreachable: 'KNOWLEDGE_STORE_MISSING',
      notDatabase: 'KNOWLEDGE_STORE_NOT_A_DATABASE',
    });
  }
  await mkdir(dirname(outDir), { recursive: true });
  const preexisting = await stat(outDir).then(() => true).catch(() => false);
  const existing = await readdir(outDir).catch(() => [] as string[]);
  if (existing.length > 0) throw new PlatformError('BACKUP_TARGET_NOT_EMPTY', outDir);
  await mkdir(outDir, { recursive: true });

  const storeFile = 'control.pgdump';
  const knowledgeFile = 'knowledge.pgdump';
  try {
    runPgDump(options.storePath, join(outDir, storeFile));
    const storeData = await readFile(join(outDir, storeFile));
    const conn = new PgConnection(options.storePath);
    let contentDigest: string;
    let database: string;
    let serverVersion: string;
    try {
      const identity = conn.prepare("SELECT current_database() AS db, current_setting('server_version') AS version").get() as
        | { db?: unknown; version?: unknown }
        | undefined;
      database = String(identity?.db ?? '');
      serverVersion = String(identity?.version ?? '');
      contentDigest = contentDigestOf(conn).digest;
    } finally {
      conn.close();
    }
    const pg: PgBackupMetadata = {
      format: 'pg_dump-custom',
      contentDigest,
      database,
      serverVersion,
      toolVersion: toolVersion('pg_dump'),
    };
    // STG-07：角色与 RLS 清单进清单；恢复时重算 rlsDigest 比对，发现策略被改/缺失即失败。
    const inventory = pgSecurityInventory(options.storePath);
    pg.securityDigest = inventory.digest;
    pg.rolesDigest = inventory.rolesDigest;
    pg.rlsDigest = inventory.rlsDigest;
    // STG-07：库外审计锚点文件不可读时拒绝备份，绝不悄悄漏掉锚点。
    if (options.auditAnchorPath !== undefined) {
      try {
        const anchor = await readFile(options.auditAnchorPath);
        pg.auditAnchorFile = options.auditAnchorPath;
        pg.auditAnchorDigest = sha256(anchor);
        await writeFile(join(outDir, 'audit-anchor.jsonl'), anchor);
      } catch {
        throw new PlatformError('BACKUP_AUDIT_ANCHOR_MISSING', options.auditAnchorPath);
      }
    }
    const manifest: BackupManifest = {
      format: 'platform-control-backup/v1',
      createdAt: (options.now ?? new Date()).toISOString(),
      store: { file: storeFile, bytes: storeData.length, digest: sha256(storeData) },
      engine: 'postgresql',
      pg,
    };
    if (pg.auditAnchorDigest !== undefined) {
      manifest.auditAnchor = { file: 'audit-anchor.jsonl', digest: pg.auditAnchorDigest };
    }
    if (knowledgeSource !== undefined) {
      runPgDump(knowledgeSource, join(outDir, knowledgeFile));
      const knowledgeData = await readFile(join(outDir, knowledgeFile));
      manifest.knowledge = { file: knowledgeFile, bytes: knowledgeData.length, digest: sha256(knowledgeData) };
      pg.knowledgeContentDigest = pgContentDigest(knowledgeSource);
    }
    if (options.artifactsRoot) {
      const artifactsTarget = join(outDir, 'artifacts');
      await cp(resolve(options.artifactsRoot), artifactsTarget, { recursive: true, force: false, errorOnExist: false });
      manifest.artifacts = await treeDigest(artifactsTarget);
    }
    const manifestPath = join(outDir, 'manifest.json');
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    return { outDir, manifestPath, manifest };
  } catch (error) {
    if (preexisting) {
      await rm(join(outDir, storeFile), { force: true }).catch(() => undefined);
      await rm(join(outDir, knowledgeFile), { force: true }).catch(() => undefined);
      await rm(join(outDir, 'artifacts'), { recursive: true, force: true }).catch(() => undefined);
      await rm(join(outDir, 'manifest.json'), { force: true }).catch(() => undefined);
    } else {
      await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Restore a verified PostgreSQL backup. The caller (`restoreBackup`) has already verified every
 * digest and refused on mismatch, so nothing is replayed from an unverified archive.
 *
 * `pg_restore --clean --if-exists --single-transaction` drops and recreates the objects inside one
 * transaction: a failed replay leaves the target database exactly as it was. The target database
 * must exist (the restore never creates databases; that is a deployment decision) and the caller
 * is responsible for having stopped writers (PG has no `-wal` sidecars to stash).
 *
 * After the replay the content digest is recomputed from the target and must equal the one recorded
 * at backup time; a mismatch raises BACKUP_VERIFY_FAILED/RESTORE_CONTENT_MISMATCH.
 */
export async function restorePgBackup(
  options: { backupDir: string; targetStorePath: string; targetKnowledgePath?: string; targetArtifactsRoot?: string },
  verification: BackupVerification,
): Promise<BackupVerification> {
  const manifest = verification.manifest;
  const pg = manifest.pg;
  if (!pg) throw new PlatformError('BACKUP_VERIFY_FAILED', 'PG_METADATA_MISSING');
  const backupRoot = resolve(options.backupDir);
  if (manifest.knowledge && !options.targetKnowledgePath) {
    throw new PlatformError('KNOWLEDGE_TARGET_REQUIRED', options.targetStorePath);
  }
  if (!manifest.knowledge && options.targetKnowledgePath) {
    throw new PlatformError('KNOWLEDGE_NOT_IN_BACKUP', options.targetKnowledgePath);
  }
  if (!isPostgresTarget(options.targetStorePath)) {
    throw new PlatformError('RESTORE_TARGET_NOT_POSTGRESQL', options.targetStorePath);
  }
  const replay = (archive: string, target: string): void => {
    execFileSync(
      pgTool('pg_restore'),
      ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--single-transaction', '--exit-on-error', '--dbname', target, archive],
      { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 },
    );
  };
  replay(join(backupRoot, manifest.store.file), options.targetStorePath);
  const restoredDigest = pgContentDigest(options.targetStorePath);
  if (restoredDigest !== pg.contentDigest) {
    throw new PlatformError('BACKUP_VERIFY_FAILED', `RESTORE_CONTENT_MISMATCH:${restoredDigest}!=${pg.contentDigest}`);
  }
  // STG-07：恢复后重算 RLS/角色清单摘要；清单不匹配说明策略被改或缺失，按恢复失败处理。
  if (typeof pg.rlsDigest === 'string' && /^[a-f0-9]{64}$/.test(pg.rlsDigest)) {
    const restoredSecurity = pgSecurityInventory(options.targetStorePath);
    if (restoredSecurity.rlsDigest !== pg.rlsDigest) {
      throw new PlatformError('BACKUP_VERIFY_FAILED', 'RESTORE_RLS_DIGEST_MISMATCH');
    }
  }
  if (options.targetKnowledgePath && manifest.knowledge) {
    if (!isPostgresTarget(options.targetKnowledgePath)) {
      throw new PlatformError('RESTORE_TARGET_NOT_POSTGRESQL', options.targetKnowledgePath);
    }
    replay(join(backupRoot, manifest.knowledge.file), options.targetKnowledgePath);
    const restoredKnowledgeDigest = pgContentDigest(options.targetKnowledgePath);
    if (restoredKnowledgeDigest !== pg.knowledgeContentDigest) {
      throw new PlatformError(
        'BACKUP_VERIFY_FAILED',
        `RESTORE_KNOWLEDGE_CONTENT_MISMATCH:${restoredKnowledgeDigest}!=${String(pg.knowledgeContentDigest)}`,
      );
    }
  }
  if (options.targetArtifactsRoot && manifest.artifacts) {
    // Artifact trees are plain files. Stage next to the target and swap by rename, so a failed copy
    // leaves the previous artifact tree untouched (same guarantee as the SQLite engine).
    const artifactsTarget = resolve(options.targetArtifactsRoot);
    const staged = `${artifactsTarget}.restoring-${process.pid}-${Date.now()}`;
    await mkdir(dirname(artifactsTarget), { recursive: true });
    try {
      await cp(join(backupRoot, 'artifacts'), staged, { recursive: true });
      const previous = await stat(artifactsTarget).then(() => true).catch(() => false);
      const aside = `${artifactsTarget}.replaced-${process.pid}-${Date.now()}`;
      if (previous) await rename(artifactsTarget, aside);
      try {
        await rename(staged, artifactsTarget);
      } catch (error) {
        if (previous) await rename(aside, artifactsTarget).catch(() => undefined);
        throw error;
      }
      if (previous) await rm(aside, { recursive: true, force: true }).catch(() => undefined);
    } catch (error) {
      await rm(staged, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }
  return verification;
}
