/** Deployment CLI: consistent control-plane backup, verification and guarded restore.
 *
 *  Usage:
 *    node --import tsx src/backup-cli.ts backup --store <control.sqlite|postgres://...> --out <dir>
 *        [--knowledge <knowledge.sqlite|postgres://...>] [--artifacts <dir>] [--engine auto|sqlite|postgresql]
 *    node --import tsx src/backup-cli.ts verify --backup <dir>
 *    node --import tsx src/backup-cli.ts restore --backup <dir> --store <target.sqlite|postgres://...>
 *        --reason <why> --actor <who> [--knowledge-target <knowledge.sqlite|postgres://...>]
 *        [--artifacts <dir>] [--assume-writer-stopped | --takeover-writer-lease]
 *
 *  Engine selection is automatic by default: a `postgres://`/`postgresql://` URL means a logical
 *  `pg_dump` backup, any other `--store` value is a SQLite file path (`VACUUM INTO`). `--engine`
 *  pins the choice and rejects a mismatched argument instead of silently falling back.
 *
 *  The knowledge store participates in the same manifest, verification and atomic restore as the
 *  control store (P0-4): a restore never leaves the knowledge store behind. Restore is guarded
 *  (NFR-04/R10) for both engines: a backup is refused when the target holds facts the backup does
 *  not cover, a live writer lease blocks the restore unless the operator attests the writer stopped
 *  (`--assume-writer-stopped`, SQLite) or explicitly takes the lease over (`--takeover-writer-lease`,
 *  PostgreSQL, recorded as an `owner_dead` handoff), the previous store is moved aside (SQLite only,
 *  never deleted), and the recovery epoch is advanced after the swap. The target store is never
 *  overwritten unless the backup verifies first, and stale `-wal`/`-shm` beside the targets are
 *  removed before the swap so a restore cannot replay pre-backup writes.
 */
import { backupControlStore, isPostgresTarget, verifyBackup } from './backup.js';
import { guardedRestore } from './recovery/guarded-restore.js';

const args = process.argv.slice(2);
const command = args[0];
const arg = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const flag = (name: string): boolean => args.includes(`--${name}`);

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

/** 引擎探测与 `--engine` 显式指定必须一致；不一致直接拒绝，不静默降级到另一种引擎。 */
const assertEngine = (storePath: string): void => {
  const requested = arg('engine') ?? 'auto';
  if (!['auto', 'sqlite', 'postgresql'].includes(requested)) {
    fail(`unknown --engine ${requested}; expected auto|sqlite|postgresql`);
  }
  const detected = isPostgresTarget(storePath) ? 'postgresql' : 'sqlite';
  if (requested !== 'auto' && requested !== detected) {
    fail(`--engine ${requested} does not match --store ${detected === 'postgresql' ? 'URL' : 'file path'}`);
  }
};

try {
  if (command === 'backup') {
    const storePath = arg('store') ?? fail('backup requires --store <control.sqlite|postgres://...>');
    const outDir = arg('out') ?? fail('backup requires --out <directory>');
    assertEngine(storePath);
    const result = await backupControlStore({
      storePath,
      outDir,
      ...(arg('knowledge') ? { knowledgeStorePath: arg('knowledge') as string } : {}),
      ...(arg('artifacts') ? { artifactsRoot: arg('artifacts') as string } : {}),
    });
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  } else if (command === 'verify') {
    const backupDir = arg('backup') ?? fail('verify requires --backup <directory>');
    const result = await verifyBackup(backupDir);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exit(2);
  } else if (command === 'restore') {
    const backupDir = arg('backup') ?? fail('restore requires --backup <directory>');
    const storePath = arg('store') ?? fail('restore requires --store <target.sqlite|postgres://...>');
    const reason = arg('reason') ?? fail('restore requires --reason <why, e.g. incident id>');
    const actor = arg('actor') ?? fail('restore requires --actor <who>');
    assertEngine(storePath);
    if (isPostgresTarget(storePath)) {
      // PostgreSQL 目标没有文件可挪、也没有 `-wal`/`-shm` 可清；水位/租约/代次三层守卫走
      // `guarded-restore-pg.ts`（目标最新事实晚于备份 → 拒绝；租约仍被持有 → 拒绝，除非
      // `--takeover-writer-lease` 显式接管并记 owner_dead 交接；恢复后代次 +1）。
      const report = await guardedRestore({
        backupDir,
        targetStorePath: storePath,
        reason,
        actor,
        ...(arg('knowledge-target') ? { targetKnowledgePath: arg('knowledge-target') as string } : {}),
        ...(arg('artifacts') ? { targetArtifactsRoot: arg('artifacts') as string } : {}),
        ...(flag('takeover-writer-lease') ? { takeoverWriterLease: true } : {}),
      });
      console.log(JSON.stringify({ ok: true, restored: storePath, engine: 'postgresql', ...report }, null, 2));
    } else {
      const report = await guardedRestore({
        backupDir,
        targetStorePath: storePath,
        reason,
        actor,
        ...(arg('knowledge-target') ? { targetKnowledgePath: arg('knowledge-target') as string } : {}),
        ...(arg('artifacts') ? { targetArtifactsRoot: arg('artifacts') as string } : {}),
        ...(flag('assume-writer-stopped') ? { assumeWriterStopped: true } : {}),
      });
      console.log(JSON.stringify({ ok: true, restored: storePath, ...report }, null, 2));
    }
  } else {
    fail(
      'usage: backup-cli.ts <backup|verify|restore> ...\n' +
        '  backup  --store <control.sqlite|postgres://...> --out <dir> [--knowledge <store>] [--artifacts <dir>] [--engine auto|sqlite|postgresql]\n' +
        '  verify  --backup <dir>\n' +
        '  restore --backup <dir> --store <target.sqlite|postgres://...> --reason <why> --actor <who>\n' +
        '          [--knowledge-target <store>] [--artifacts <dir>] [--assume-writer-stopped | --takeover-writer-lease] [--engine auto|sqlite|postgresql]',
    );
  }
} catch (error) {
  // 运维需要看到拒绝的**代码**（例如 BACKUP_STALE_OVER_NEW_FACTS / RESTORE_WRITER_ACTIVE），
  // 只打印 message 会把关键判据藏起来。
  const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : undefined;
  console.error(
    error instanceof Error ? `${code ? `${code}: ` : ''}${error.message}` : String(error),
  );
  process.exit(1);
}
