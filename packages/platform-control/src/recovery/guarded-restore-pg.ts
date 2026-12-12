/** PostgreSQL 受守卫恢复（R10/X-43）：把 SQLite 版 `guardedRestore` 的三层守卫搬到 PG 上。
 *
 *  引擎差异决定了实现顺序：
 *    - 没有库文件可挪、没有 `-wal`/`-shm`；恢复是 `pg_restore --clean --single-transaction`，
 *      失败由 PostgreSQL 自己回滚，恢复后内容摘要由 `restoreBackup` 复核；
 *    - 水位不是「快照里的 max(sequence)」（PG 备份清单不记 facts 段），而是**目标库最新事实时间**
 *      与**备份创建时间**的比对：目标在备份之后写过任何事实 → 拒绝，旧备份不得覆盖新写入；
 *    - 写者租约与恢复代次都在库内（writer_lease / recovery_fence），会随恢复被归档替换，
 *      所以代次推进与租约接管必须在恢复成功之后、对恢复库执行。
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isPostgresTarget, restoreBackup, type BackupManifest } from '../backup.js';
import { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import { FACT_WATERMARK_FIELDS, type FactWatermarks } from './fact-watermarks.js';
import type { GuardedRestoreReport } from './guarded-restore.js';
import type { RestoreAssessment } from './restore-guard.js';

/** 五张事实表在 PG 侧的库内表名（水位列统一是 sequence）。 */
const FACT_TABLE_BY_FIELD: Record<(typeof FACT_WATERMARK_FIELDS)[number], string> = {
  auditEvents: 'audit_events',
  decisionAudit: 'decision_audit',
  autonomyAuditEvents: 'autonomy_audit_events',
  runEvents: 'run_events',
  writerHandoffs: 'writer_handoffs',
};

/** 目标库仍被持有的写者租约（已释放或已过期的租约不算）。 */
export interface PgWriterLease {
  owner: string;
  epoch: number;
  expiresAt: number;
}

/** 恢复前对目标库的一次只读探测；`undefined` 表示目标库不存在（等同于「没有可覆盖的事实」）。 */
export interface PgTargetProbe {
  watermarks: FactWatermarks;
  /** 目标库事实里最大的时间戳（ISO 串），没有任何事实时缺省。 */
  latestFactAt?: string;
  /** 仍被持有的写者租约。 */
  lease?: PgWriterLease;
  /** 库内已安装的恢复代次（recovery_fence，缺行/缺表算 0）。 */
  installedEpoch: number;
}

/** 参与「最新写入」比对的事实表：只取四张业务事实流。`writer_handoffs` 刻意排除——受守卫
 *  恢复自己会在恢复库里追加一条交接行（接管租约时），若把它计入时间比对，同一份备份就再也
 *  恢复不了第二次；租约交接属于账本簿记，不是会被旧备份覆盖的业务写入。 */
const LATEST_FACT_TABLES: ReadonlyArray<{ table: string; at: string }> = [
  { table: 'audit_events', at: 'created_at' },
  { table: 'decision_audit', at: 'created_at' },
  { table: 'autonomy_audit_events', at: 'at' },
  { table: 'run_events', at: 'created_at' },
];

const zeroWatermarks = (): FactWatermarks => ({
  auditEvents: 0,
  decisionAudit: 0,
  autonomyAuditEvents: 0,
  runEvents: 0,
  writerHandoffs: 0,
});

const errorCode = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : undefined;

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 单值查询；缺表/缺列一律降级为 undefined（目标库可能还没建平台 schema）。 */
function queryValue(conn: PgConnection, sql: string): string | undefined {
  try {
    const row = conn.prepare(sql).get() as { value?: unknown } | undefined;
    const value = row?.value;
    return value === null || value === undefined ? undefined : String(value);
  } catch {
    return undefined;
  }
}

/** 只读探测目标库：五张事实表的水位、业务事实的最新时间、写者租约、已安装代次。 */
export function probePgTarget(connectionString: string): PgTargetProbe | undefined {
  let conn: PgConnection;
  try {
    conn = new PgConnection(connectionString);
  } catch (error) {
    // 3D000 = invalid_catalog_name：库不存在，等价于 SQLite 侧的「目标文件不存在」。
    if (errorCode(error) === '3D000') return undefined;
    throw new PlatformError('RESTORE_TARGET_UNREACHABLE', errorMessage(error));
  }
  try {
    const watermarks = zeroWatermarks();
    for (const field of FACT_WATERMARK_FIELDS) {
      const table = FACT_TABLE_BY_FIELD[field];
      const high = queryValue(conn, `SELECT MAX(sequence)::text AS value FROM public."${table}"`);
      const sequence = Number(high ?? 0);
      watermarks[field] = Number.isFinite(sequence) && sequence > 0 ? sequence : 0;
    }
    let latestFactAt: string | undefined;
    for (const { table, at } of LATEST_FACT_TABLES) {
      const latest = queryValue(conn, `SELECT MAX("${at}")::text AS value FROM public."${table}"`);
      if (latest !== undefined && Number.isFinite(Date.parse(latest))) {
        if (latestFactAt === undefined || Date.parse(latest) > Date.parse(latestFactAt)) latestFactAt = latest;
      }
    }
    let lease: PgWriterLease | undefined;
    try {
      const row = conn
        .prepare('SELECT owner, epoch, expires_at, released_at FROM writer_lease WHERE lease_id=1')
        .get() as { owner: unknown; epoch: unknown; expires_at: unknown; released_at: unknown } | undefined;
      const expiresAt = Number(row?.expires_at ?? Number.NaN);
      if (row && row.owner !== null && row.released_at === null && Number.isFinite(expiresAt) && expiresAt > Date.now()) {
        lease = { owner: String(row.owner), epoch: Number(row.epoch), expiresAt };
      }
    } catch {
      /* 没有租约表 = 没有可证明的写者 */
    }
    const installed = queryValue(conn, 'SELECT installed_epoch::text AS value FROM recovery_fence WHERE fence_id=1');
    const installedEpoch = Number(installed ?? 0);
    return {
      watermarks,
      ...(latestFactAt !== undefined ? { latestFactAt } : {}),
      ...(lease !== undefined ? { lease } : {}),
      installedEpoch: Number.isFinite(installedEpoch) && installedEpoch > 0 ? installedEpoch : 0,
    };
  } finally {
    conn.close();
  }
}

/** 纯判定（无 IO）：目标库存在事实且最新事实晚于备份创建时间 → 拒绝；目标无事实或目标缺失 →
 *  放行。备份没有可用 createdAt 而目标已有事实时按「水位未知」拒绝，与 SQLite 版同口径。 */
export function assessPgRestore(input: { backup: { createdAt?: string }; current?: PgTargetProbe }): RestoreAssessment {
  const { backup, current } = input;
  if (!current) return { allowed: true, detail: 'target database absent; nothing to overwrite' };
  if (!FACT_WATERMARK_FIELDS.some((field) => current.watermarks[field] > 0)) {
    return { allowed: true, detail: 'target database holds no facts' };
  }
  const createdAtMs = backup.createdAt === undefined ? Number.NaN : Date.parse(backup.createdAt);
  if (!Number.isFinite(createdAtMs)) {
    return {
      allowed: false,
      code: 'BACKUP_WATERMARK_UNKNOWN',
      detail: 'backup manifest carries no usable createdAt while the target already has facts',
    };
  }
  const latestMs = current.latestFactAt === undefined ? Number.NaN : Date.parse(current.latestFactAt);
  if (!Number.isFinite(latestMs)) {
    return { allowed: false, code: 'BACKUP_WATERMARK_UNKNOWN', detail: 'target facts carry no readable timestamps' };
  }
  if (latestMs > createdAtMs) {
    return {
      allowed: false,
      code: 'BACKUP_STALE_OVER_NEW_FACTS',
      detail: `latest target fact ${current.latestFactAt} is newer than backup ${backup.createdAt}`,
    };
  }
  return { allowed: true, detail: 'every target fact predates the backup' };
}

/** 恢复成功后推进库内代次并记审计：recovery_fence 单行置为 `max(备份时代次, 恢复前目标代次)+1`
 *  （缺行时从 0 起算并插入），recovery_fence_events 追加一行；接管写者租约时同一事务内补一条
 *  `owner_dead` 交接（恢复前写会被归档替换掉，所以放在恢复之后）。 */
function advanceEpochAfterRestore(
  connectionString: string,
  input: {
    actor: string;
    reason: string;
    at: string;
    backupCreatedAt: string;
    contentDigest: string;
    priorEpoch: number;
    takeover?: PgWriterLease;
  },
): { epoch: number; takeover?: { fromOwner: string; epoch: number; reason: 'owner_dead' } } {
  const conn = new PgConnection(connectionString);
  try {
    return conn.transaction(() => {
      const row = conn
        .prepare('SELECT installed_epoch FROM recovery_fence WHERE fence_id=1')
        .get() as { installed_epoch: unknown } | undefined;
      const backupEpoch = row ? Number(row.installed_epoch) : 0;
      const fromEpoch = Number.isFinite(backupEpoch) ? Math.max(backupEpoch, input.priorEpoch) : input.priorEpoch;
      const toEpoch = fromEpoch + 1;
      conn
        .prepare(
          `INSERT INTO recovery_fence(fence_id,installed_epoch,phase,installed_at,actor,reason) VALUES(1,?,'SERVING',?,?,?)
           ON CONFLICT(fence_id) DO UPDATE SET installed_epoch=excluded.installed_epoch, phase=excluded.phase,
             installed_at=excluded.installed_at, actor=excluded.actor, reason=excluded.reason`,
        )
        .run(toEpoch, input.at, input.actor, input.reason);
      const takeover = input.takeover
        ? { fromOwner: input.takeover.owner, epoch: input.takeover.epoch, reason: 'owner_dead' as const }
        : undefined;
      const detail = JSON.stringify({
        kind: 'RECOVERY',
        restore: {
          actor: input.actor,
          reason: input.reason,
          backupCreatedAt: input.backupCreatedAt,
          contentDigest: input.contentDigest,
        },
        ...(takeover ? { leaseTakeover: takeover } : {}),
      });
      conn
        .prepare(
          `INSERT INTO recovery_fence_events(sequence,at,actor,action,from_epoch,to_epoch,detail)
           VALUES((SELECT COALESCE(MAX(sequence),0)+1 FROM recovery_fence_events),?,?,'FENCE_INSTALLED',?,?,?)`,
        )
        .run(input.at, input.actor, fromEpoch, toEpoch, detail);
      if (takeover) {
        // 显式给 sequence：`pg_restore` 重放后 identity 序列的 setval 不一定前进到 max(sequence)，
        // 让 identity 自行取值可能撞主键。
        conn
          .prepare(
            `INSERT INTO writer_handoffs(sequence,from_owner,to_owner,epoch,reason,at)
             VALUES((SELECT COALESCE(MAX(sequence),0)+1 FROM writer_handoffs),?,?,?,'owner_dead',?)`,
          )
          .run(takeover.fromOwner, input.actor, takeover.epoch, input.at);
      }
      return { epoch: toEpoch, ...(takeover ? { takeover } : {}) };
    });
  } finally {
    conn.close();
  }
}

export interface GuardedRestorePgOptions {
  backupDir: string;
  targetStorePath: string;
  targetKnowledgePath?: string;
  targetArtifactsRoot?: string;
  /** Why the restore happens; recorded verbatim in the recovery fence event. */
  reason: string;
  /** Who performs the restore; recorded verbatim in the recovery fence event. */
  actor: string;
  at?: string;
  /** 显式接管仍被持有的写者租约（记一条 owner_dead 交接）；不接管则拒绝。 */
  takeoverWriterLease?: boolean;
}

/** 守卫决策只读清单：内容完整性仍由 `restoreBackup` 自己的 `verifyBackup` 复核，这里只取
 *  创建时间与 PG 内容摘要。清单缺失/不可解析时抛与恢复同口径的 BACKUP_MANIFEST_MISSING。 */
async function readManifestForGuard(backupDir: string): Promise<BackupManifest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(resolve(backupDir), 'manifest.json'), 'utf8'));
  } catch {
    throw new PlatformError('BACKUP_MANIFEST_MISSING', resolve(backupDir));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PlatformError('BACKUP_MANIFEST_MISSING', resolve(backupDir));
  }
  return parsed as BackupManifest;
}

export async function guardedRestorePg(options: GuardedRestorePgOptions): Promise<GuardedRestoreReport> {
  if (!isPostgresTarget(options.targetStorePath)) {
    throw new PlatformError('RESTORE_TARGET_NOT_POSTGRESQL', options.targetStorePath);
  }
  const manifest = await readManifestForGuard(options.backupDir);
  if (manifest.engine !== 'postgresql' || !manifest.pg) {
    throw new PlatformError('RESTORE_ENGINE_MISMATCH', 'backup is not a PostgreSQL backup');
  }
  // ① 水位守卫：目标在备份之后写过事实 → 拒绝，一个对象都还没动。
  const probe = probePgTarget(options.targetStorePath);
  const assessment = assessPgRestore({
    backup: { createdAt: manifest.createdAt },
    ...(probe ? { current: probe } : {}),
  });
  if (!assessment.allowed) throw new PlatformError(assessment.code ?? 'RESTORE_GUARD_REFUSED', assessment.detail);
  // ② 租约守卫：写者还持有租约 → 拒绝，除非调用方显式接管。
  const lease = probe?.lease;
  if (lease && !options.takeoverWriterLease) {
    throw new PlatformError(
      'RESTORE_WRITER_ACTIVE',
      `writer lease held by ${lease.owner} until ${new Date(lease.expiresAt).toISOString()}`,
    );
  }
  // ③ 已校验的重放：`pg_restore --clean --single-transaction` + 内容摘要复核，失败由 PG 回滚。
  const restored = await restoreBackup({
    backupDir: options.backupDir,
    targetStorePath: options.targetStorePath,
    ...(options.targetKnowledgePath ? { targetKnowledgePath: options.targetKnowledgePath } : {}),
    ...(options.targetArtifactsRoot ? { targetArtifactsRoot: options.targetArtifactsRoot } : {}),
  });
  // ④ 代次守卫：恢复库上代次 +1 并落审计锚点；接管租约在同一事务里记交接。
  const at = options.at ?? new Date().toISOString();
  const epochRecord = advanceEpochAfterRestore(options.targetStorePath, {
    actor: options.actor,
    reason: options.reason,
    at,
    backupCreatedAt: manifest.createdAt,
    contentDigest: manifest.pg.contentDigest,
    priorEpoch: probe?.installedEpoch ?? 0,
    ...(lease && options.takeoverWriterLease ? { takeover: lease } : {}),
  });
  const after = probePgTarget(options.targetStorePath);
  return {
    assessment,
    epoch: epochRecord.epoch,
    verification: restored,
    restoredWatermarks: after?.watermarks ?? zeroWatermarks(),
    contentDigest: manifest.pg.contentDigest,
    ...(epochRecord.takeover ? { leaseTakeover: epochRecord.takeover } : {}),
  };
}
