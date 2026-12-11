/** Deployment CLI: consistent control-plane backup, verification and guarded restore.
 *
 *  Usage:
 *    node --import tsx src/backup-cli.ts backup --store <control.sqlite> --out <dir>
 *        [--knowledge <knowledge.sqlite>] [--artifacts <dir>]
 *    node --import tsx src/backup-cli.ts verify --backup <dir>
 *    node --import tsx src/backup-cli.ts restore --backup <dir> --store <target.sqlite>
 *        --reason <why> --actor <who> [--knowledge-target <knowledge.sqlite>] [--artifacts <dir>]
 *        [--assume-writer-stopped]
 *
 *  The knowledge store participates in the same manifest, verification and atomic restore as the
 *  control store (P0-4): a restore never leaves the knowledge store behind. Restore is guarded
 *  (NFR-04/R10): a backup is refused when the target holds facts the backup does not cover, a
 *  live writer lease blocks the restore unless `--assume-writer-stopped` explicitly attests the
 *  writer stopped, the previous store is moved aside (never deleted), and the recovery epoch is
 *  advanced before the swap. The target store is never overwritten unless the backup verifies
 *  first, and stale `-wal`/`-shm` beside the targets are removed before the swap so a restore
 *  cannot replay pre-backup writes.
 */
import { backupControlStore, verifyBackup } from './backup.js';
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

try {
  if (command === 'backup') {
    const storePath = arg('store') ?? fail('backup requires --store <control.sqlite>');
    const outDir = arg('out') ?? fail('backup requires --out <directory>');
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
    const storePath = arg('store') ?? fail('restore requires --store <target.sqlite>');
    const reason = arg('reason') ?? fail('restore requires --reason <why, e.g. incident id>');
    const actor = arg('actor') ?? fail('restore requires --actor <who>');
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
  } else {
    fail(
      'usage: backup-cli.ts <backup|verify|restore> ...\n' +
        '  backup  --store <control.sqlite> --out <dir> [--knowledge <knowledge.sqlite>] [--artifacts <dir>]\n' +
        '  verify  --backup <dir>\n' +
        '  restore --backup <dir> --store <target.sqlite> --reason <why> --actor <who>\n' +
        '          [--knowledge-target <knowledge.sqlite>] [--artifacts <dir>] [--assume-writer-stopped]',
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
