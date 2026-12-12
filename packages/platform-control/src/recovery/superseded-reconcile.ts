/** 恢复后作废行扫描（PG 控制面启动）：SQLite 侧启动栅栏靠旁车 `recovery-epoch` 拿权威代次，
 *  PG 控制存储没有旁车，权威代次只落在库内 `recovery_fence.installed_epoch`（恢复成功后由
 *  guarded-restore-pg 推进）。本文件只读该单行，把 `recovery_epoch` 落后于已装代次的在途行作废
 *  （outbox 转 DEAD、GRANTED 许可转 REVOKED），并把受影响的在途 Run 经端口记 UNKNOWN + 审计。
 *
 *  与 epoch-fence.ts 的 supersedeStaleRows 同口径，但入参连接既可以是 SQLite DatabaseSync 也可以是
 *  PgConnection（两者的 prepare/run/get/all 面兼容，见 pg-platform-store 的 db 视图）。刻意不写
 *  recovery_fence：installed_epoch 只由恢复路径推进，启动扫描不得改动它，也不新增表。 */
import { DatabaseSync } from 'node:sqlite';
import type { PgConnection } from '../pg/pg-connection.js';
import {
  RECOVERY_EPOCH_SUPERSEDED,
  RUN_NOT_IN_FLIGHT,
  RUN_UNKNOWN_FAILED,
  RUN_UNKNOWN_REFUSED,
  SUPERSEDED_RUN_AUDIT_ACTION,
  type StartupFencePorts,
} from './startup-fence.js';

/** 可执行本扫描的连接：SQLite 句柄或 PG 连接的兼容视图。 */
export type ReconcileConnection = DatabaseSync | PgConnection;

/** 扫描入参：db 只读 recovery_fence；ports 与控制面服务同形；actor/now 原样用于审计与时间列。 */
export interface SupersededReconcileOptions {
  db: ReconcileConnection;
  ports: Pick<StartupFencePorts, 'inFlightRuns' | 'markRunUnknown' | 'audit'>;
  actor: string;
  now: string;
}

/** 一次扫描的结局：skipped=true 表示库里没有栅栏行（从未恢复过），其余字段为零值；
 *  reconciled 是本次真正记成 UNKNOWN 的 Run 数，第二次调用应为 0。 */
export interface SupersededReconcileReport {
  skipped: boolean;
  installedEpoch: number;
  reconciled: number;
  runsSkipped: Array<{ runId: string; reason: string }>;
}

/** 端口抛错时取错误码：只认对象上的 string 码（控制面 PlatformError 与 runtime RunError 同形），
 *  其余一律 RUN_UNKNOWN_FAILED。刻意不用 instanceof，跨包同名错误类不能互相判定。 */
const errorCodeOf = (error: unknown): string => {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === 'string' && code) return code;
  }
  return RUN_UNKNOWN_FAILED;
};

/** 恢复后作废行扫描：读 recovery_fence 已装代次——没有行直接返回 skipped（不碰任何表）；
 *  有行则按 supersedeStaleRows 同口径作废旧代次在途外发物，再把受影响的 Run（以端口给出的在途
 *  集合为准，取快照修订号做 CAS）逐个记 UNKNOWN 并写一条审计。幂等：第二次调用 reconciled=0。
 *  不改 recovery_fence、不新增表、不重派 Run。 */
export function reconcileSupersededAfterRestore(options: SupersededReconcileOptions): SupersededReconcileReport {
  const { db, ports, actor, now } = options;
  const fence = db.prepare('SELECT installed_epoch FROM recovery_fence WHERE fence_id = 1').get() as
    | Record<string, unknown>
    | undefined;
  if (fence === undefined) return { skipped: true, installedEpoch: 0, reconciled: 0, runsSkipped: [] };
  const installedEpoch = Number(fence.installed_epoch);
  if (!Number.isSafeInteger(installedEpoch) || installedEpoch <= 0) {
    // 第 0 代没有可作废的旧代次行；非法值同样不处置（不拿猜测的代次改写数据）。
    return { skipped: false, installedEpoch: Number.isFinite(installedEpoch) ? installedEpoch : 0, reconciled: 0, runsSkipped: [] };
  }
  const staleLaunches = db
    .prepare(
      "SELECT launch_id, run_id FROM launch_attempts WHERE state IN ('STARTING','RUNNING') AND recovery_epoch < ? ORDER BY launch_id",
    )
    .all(installedEpoch) as Array<Record<string, unknown>>;
  const supersededOutbox = db
    .prepare(
      "UPDATE outbox_messages SET state='DEAD', last_error='RECOVERY_EPOCH_SUPERSEDED', updated_at=? WHERE state IN ('PENDING','CLAIMED') AND recovery_epoch < ? RETURNING run_id",
    )
    .all(now, installedEpoch) as Array<Record<string, unknown>>;
  db.prepare(
    "UPDATE spawn_permits SET state='REVOKED', reason='RECOVERY_EPOCH_SUPERSEDED', ended_at=? WHERE state='GRANTED' AND recovery_epoch < ?",
  ).run(now, installedEpoch);
  const staleRunIds: string[] = [];
  const seen = new Set<string>();
  for (const value of [...supersededOutbox.map((row) => row.run_id), ...staleLaunches.map((row) => row.run_id)]) {
    const runId = String(value);
    if (seen.has(runId)) continue;
    seen.add(runId);
    staleRunIds.push(runId);
  }
  const inFlight = new Map(ports.inFlightRuns().map((run) => [run.runId, run]));
  const runsSkipped: Array<{ runId: string; reason: string }> = [];
  let reconciled = 0;
  for (const runId of staleRunIds) {
    const run = inFlight.get(runId);
    if (run === undefined) {
      runsSkipped.push({ runId, reason: RUN_NOT_IN_FLIGHT });
      continue;
    }
    try {
      const marked = ports.markRunUnknown({
        runId,
        expectedRevision: run.revision,
        reason: RECOVERY_EPOCH_SUPERSEDED,
        actor,
      });
      if (!marked) {
        runsSkipped.push({ runId, reason: RUN_UNKNOWN_REFUSED });
        continue;
      }
    } catch (error) {
      runsSkipped.push({ runId, reason: errorCodeOf(error) });
      continue;
    }
    reconciled += 1;
    ports.audit(actor, SUPERSEDED_RUN_AUDIT_ACTION, runId, {
      reason: RECOVERY_EPOCH_SUPERSEDED,
      installedEpoch,
      previousState: run.state,
      expectedRevision: run.revision,
    });
  }
  return { skipped: false, installedEpoch, reconciled, runsSkipped };
}
