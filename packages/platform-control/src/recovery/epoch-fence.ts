/** 恢复代次栅栏内核（R10）：库内已安装代次（recovery_fence 单行）与库外单调权威
 *  （旁车 recovery-epoch 日志）比对后的安装、作废与判定。代次被推进过说明发生过恢复：
 *  旧代次的在途外发物作废（outbox 转 DEAD、GRANTED 许可转 REVOKED），旧 launch 只收集
 *  不改状态（Run 的处置由接线任务按 supersededRunIds 做）；代次倒退拒绝安装。
 *  schema（DDL 与补列）在 recovery-fence-schema.ts，本文件只做读、判、装；
 *  启动路径、派发与回执路径的接线不在本文件。判定语义对齐
 *  platform-runtime/src/operations/recovery-fence.ts 的 checkPermit / redispatchDecision。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

/** 栅栏阶段：SERVING 在役放行；DRAINING 已停发、FENCED 写入口已装栅栏、RECOVERING 核对与新代次
 *  验权中，这三者都只收对账、不放行新外发。取值与 recovery_fence.phase 的 CHECK 一一对应。 */
export type RecoveryFencePhase = 'SERVING' | 'DRAINING' | 'FENCED' | 'RECOVERING';

/** recovery_fence 单行读回的形状。 */
export interface RecoveryFenceState {
  installedEpoch: number;
  phase: RecoveryFencePhase;
  installedAt: string;
  actor: string;
  reason?: string;
}

/** 安装前比对出的迁移类别。REGRESSED 只出现在 plan 阶段，安装直接抛错。 */
export type FenceTransitionKind = 'FIRST_ADOPTION' | 'NORMAL' | 'RECOVERY' | 'REGRESSED';

/** 一次安装的报告：kind 只会是 FIRST_ADOPTION（首装，仅盖章不作废）或 RECOVERY
 *  （含 NORMAL 幂等路径的零计数返回）；supersededRunIds 是被作废 outbox 行与被收集
 *  在途 launch 的 run_id 去重并集，供接线任务处置 Run。 */
export interface FenceInstallReport {
  kind: 'FIRST_ADOPTION' | 'RECOVERY';
  fromEpoch: number | null;
  toEpoch: number;
  outbox: { stamped: number; superseded: number };
  permits: { stamped: number; superseded: number };
  openLaunches: { stamped: number; supersededLaunchIds: string[] };
  supersededRunIds: string[];
}

/** 安装输入：authorityEpoch 来自旁车权威，now 是安装时刻的 ISO 串。 */
export interface FenceInstallInput {
  authorityEpoch: number;
  actor: string;
  now: string;
  reason?: string;
}

const FENCE_ROW = 'SELECT * FROM recovery_fence WHERE fence_id = 1';

/** 非负安全整数校验：代次只能以 0,1,2,… 出现，其余（负数、小数、NaN、非数、超出
 *  Number.MAX_SAFE_INTEGER）一律无效；口径与 platform-runtime 的 isNonNegativeInteger 一致。 */
const isEpoch = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 非空短文本校验，复用 recovery-epoch 的口径（trim 后非空、长度上限 500）。 */
const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) {
    throw new PlatformError('RECOVERY_EPOCH_INPUT_INVALID', field);
  }
  return value.trim();
};

/** 读栅栏单行；没有行返回 undefined（库从未装过栅栏）。 */
export function readRecoveryFence(db: PgConnection): RecoveryFenceState | undefined {
  const row = db.prepare(`${FENCE_ROW}`).get() as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return {
    installedEpoch: Number(row.installed_epoch),
    phase: String(row.phase) as RecoveryFencePhase,
    installedAt: String(row.installed_at),
    actor: String(row.actor),
    ...(row.reason === null || row.reason === undefined ? {} : { reason: String(row.reason) }),
  };
}

/** 读已安装代次；没有栅栏行视为第 0 代（从未安装 = 从未恢复）。 */
export function recoveryEpochOf(db: PgConnection): number {
  const row = db.prepare('SELECT installed_epoch FROM recovery_fence WHERE fence_id = 1').get() as
    | { installed_epoch: number }
    | undefined;
  return row ? Number(row.installed_epoch) : 0;
}

/** 纯比对：installed 缺失 → FIRST_ADOPTION；权威小于已装 → REGRESSED；大于 → RECOVERY；
 *  相等 → NORMAL。任一入参不是非负整数即 RECOVERY_EPOCH_INVALID。 */
export function planFenceTransition(installedEpoch: number | undefined, authorityEpoch: number): FenceTransitionKind {
  if (!isEpoch(authorityEpoch)) throw new PlatformError('RECOVERY_EPOCH_INVALID', `authorityEpoch ${String(authorityEpoch)}`);
  if (installedEpoch !== undefined && !isEpoch(installedEpoch)) {
    throw new PlatformError('RECOVERY_EPOCH_INVALID', `installedEpoch ${String(installedEpoch)}`);
  }
  if (installedEpoch === undefined) return 'FIRST_ADOPTION';
  if (authorityEpoch < installedEpoch) return 'REGRESSED';
  if (authorityEpoch > installedEpoch) return 'RECOVERY';
  return 'NORMAL';
}

/** 幂等报告：NORMAL 路径不写任何东西，只返回各计数为 0 的 RECOVERY 形状报告。 */
const idleReport = (fromEpoch: number | null, toEpoch: number): FenceInstallReport => ({
  kind: 'RECOVERY',
  fromEpoch,
  toEpoch,
  outbox: { stamped: 0, superseded: 0 },
  permits: { stamped: 0, superseded: 0 },
  openLaunches: { stamped: 0, supersededLaunchIds: [] },
  supersededRunIds: [],
});

/** 作废旧代次在途外发物（RECOVERY 路径）：只碰 recovery_epoch 落后于权威的行，返回各项计数。
 *  调用点必须先开保存点：作废对象的读取与更新在同一保存点内完成，中途出错时读取到的
 *  supersededRunIds 一并作废。outbox 的 run_id 取自 UPDATE 自身的 RETURNING，不用先读后改，
 *  避免读到某行是 PENDING、更新时它已被别的连接改成 SENT 而让报告里留下没作废的 run_id。 */
function supersedeStaleRows(db: PgConnection, authorityEpoch: number, now: string) {
  const staleLaunches = db
    .prepare("SELECT launch_id, run_id FROM launch_attempts WHERE state IN ('STARTING','RUNNING') AND recovery_epoch < ? ORDER BY launch_id")
    .all(authorityEpoch) as Array<{ launch_id: string; run_id: string }>;
  const supersededLaunchIds = staleLaunches.map((row) => row.launch_id);
  const supersededOutbox = db
    .prepare(
      "UPDATE outbox_messages SET state='DEAD', last_error='RECOVERY_EPOCH_SUPERSEDED', updated_at=? WHERE state IN ('PENDING','CLAIMED') AND recovery_epoch < ? RETURNING run_id",
    )
    .all(now, authorityEpoch) as Array<{ run_id: string }>;
  const permits = db
    .prepare(
      "UPDATE spawn_permits SET state='REVOKED', reason='RECOVERY_EPOCH_SUPERSEDED', ended_at=? WHERE state='GRANTED' AND recovery_epoch < ?",
    )
    .run(now, authorityEpoch);
  const runIds = new Set<string>([...supersededOutbox.map((row) => row.run_id), ...staleLaunches.map((row) => row.run_id)]);
  return {
    outbox: { stamped: 0, superseded: supersededOutbox.length },
    permits: { stamped: 0, superseded: Number(permits.changes) },
    openLaunches: { stamped: 0, supersededLaunchIds },
    supersededRunIds: [...runIds],
  };
}

/** 首装盖章（FIRST_ADOPTION 路径）：把全部在途行的代次写成权威代次（视为本代次合法在途），
 *  不作废任何东西；终态行保持缺省 0。返回各项 stamped 计数。 */
function stampInFlightRows(db: PgConnection, authorityEpoch: number) {
  const outbox = db
    .prepare("UPDATE outbox_messages SET recovery_epoch=? WHERE state IN ('PENDING','CLAIMED')")
    .run(authorityEpoch);
  const permits = db.prepare("UPDATE spawn_permits SET recovery_epoch=? WHERE state IN ('GRANTED','CONSUMED')").run(authorityEpoch);
  const launches = db.prepare("UPDATE launch_attempts SET recovery_epoch=? WHERE state IN ('STARTING','RUNNING')").run(authorityEpoch);
  return {
    outbox: { stamped: Number(outbox.changes), superseded: 0 },
    permits: { stamped: Number(permits.changes), superseded: 0 },
    openLaunches: { stamped: Number(launches.changes), supersededLaunchIds: [] as string[] },
    supersededRunIds: [] as string[],
  };
}

/** 栅栏单行写入（UPSERT，首装插入、重装覆盖）+ 事件账追加，同一事务内完成。 */
function recordFence(db: PgConnection, input: FenceInstallInput, report: FenceInstallReport): void {
  db.prepare(
    `INSERT INTO recovery_fence(fence_id,installed_epoch,phase,installed_at,actor,reason) VALUES(1,?,'SERVING',?,?,?)
     ON CONFLICT(fence_id) DO UPDATE SET installed_epoch=excluded.installed_epoch, phase=excluded.phase,
       installed_at=excluded.installed_at, actor=excluded.actor, reason=excluded.reason`,
  ).run(input.authorityEpoch, input.now, input.actor, input.reason ?? null);
  const detail = JSON.stringify({
    kind: report.kind,
    outbox: report.outbox,
    permits: report.permits,
    openLaunches: { stamped: report.openLaunches.stamped, superseded: report.openLaunches.supersededLaunchIds.length },
  });
  db.prepare(
    "INSERT INTO recovery_fence_events(at,actor,action,from_epoch,to_epoch,detail) VALUES(?,?,'FENCE_INSTALLED',?,?,?)",
  ).run(input.now, input.actor, report.fromEpoch ?? 0, input.authorityEpoch, detail);
}

/** 安装栅栏：先读库内状态比对权威代次——REGRESSED 抛错（代次倒退说明库不是权威的延续），
 *  NORMAL 幂等返回零计数；RECOVERY 作废旧代次在途外发物、FIRST_ADOPTION 只盖章在途行，
 *  两者都在 SAVEPOINT 内完成（嵌套事务也成立，出错 ROLLBACK TO 后原样抛出），最后写
 *  栅栏单行与事件账。入参（actor/now/reason）在分支前统一校验，幂等路径不跳过校验。
 *  副作用：可能改写 outbox_messages / spawn_permits / 两张栅栏表。 */
export function installRecoveryFence(db: PgConnection, input: FenceInstallInput): FenceInstallReport {
  const authorityEpoch = input?.authorityEpoch;
  const installed = readRecoveryFence(db);
  const kind = planFenceTransition(installed?.installedEpoch, authorityEpoch);
  if (kind === 'REGRESSED') {
    throw new PlatformError(
      'RECOVERY_EPOCH_REGRESSED',
      `authority epoch ${String(authorityEpoch)} behind installed epoch ${String(installed?.installedEpoch)}`,
    );
  }
  const actor = requireText(input?.actor, 'actor');
  const now = requireText(input?.now, 'now');
  const reason = input.reason === undefined ? undefined : requireText(input.reason, 'reason');
  if (kind === 'NORMAL') return idleReport(installed ? installed.installedEpoch : null, authorityEpoch);
  const report: FenceInstallReport = {
    kind: kind === 'FIRST_ADOPTION' ? 'FIRST_ADOPTION' : 'RECOVERY',
    fromEpoch: installed ? installed.installedEpoch : null,
    toEpoch: authorityEpoch,
    outbox: { stamped: 0, superseded: 0 },
    permits: { stamped: 0, superseded: 0 },
    openLaunches: { stamped: 0, supersededLaunchIds: [] },
    supersededRunIds: [],
  };
  // PG 的 SAVEPOINT 只在事务块内合法；裸连接进入时先开顶层事务（与 pg-connection.transaction() 的
  // 「顶层 BEGIN/COMMIT、内层 SAVEPOINT」语义一致），已在事务里则保持原样。
  const installWithinSavepoint = (): FenceInstallReport => {
    db.exec('SAVEPOINT install_recovery_fence');
    try {
      const outcome = kind === 'RECOVERY' ? supersedeStaleRows(db, authorityEpoch, now) : stampInFlightRows(db, authorityEpoch);
      const merged: FenceInstallReport = { ...report, ...outcome };
      recordFence(db, { authorityEpoch, actor, now, ...(reason === undefined ? {} : { reason }) }, merged);
      db.exec('RELEASE install_recovery_fence');
      return merged;
    } catch (error) {
      // SQLite 可能已因语句失败自动回滚掉整个保存点，此时 ROLLBACK TO 自己会抛「no such savepoint」；
      // 回滚是尽力而为的清理，失败不得顶掉真正的原始错误。
      try {
        db.exec('ROLLBACK TO install_recovery_fence');
        db.exec('RELEASE install_recovery_fence');
      } catch {
        // 保存点已不存在：原始错误照原样抛出。
      }
      throw error;
    }
  };
  return db.isTransaction ? installWithinSavepoint() : db.transaction(installWithinSavepoint);
}

/** 外发物代次判定（纯函数），对应 platform-runtime recovery-fence.ts:112-115 checkPermit 语义：
 *  没有栅栏行（从未恢复过）→ 一律 ALLOW；等于已安装代次且 SERVING → ALLOW；
 *  小于已安装代次且 kind 是 receipt → RECONCILE_ONLY（旧回执只作对账证据）；
 *  其余（旧代次非回执、代次超前、非 SERVING 阶段）→ REJECT。 */
export function recoveryPermitVerdict(
  fence: RecoveryFenceState | undefined,
  itemEpoch: number,
  kind: 'claim' | 'write' | 'receipt' | 'outbound',
): 'ALLOW' | 'RECONCILE_ONLY' | 'REJECT' {
  if (!fence) return 'ALLOW';
  if (itemEpoch === fence.installedEpoch) return fence.phase === 'SERVING' ? 'ALLOW' : 'REJECT';
  if (itemEpoch < fence.installedEpoch && kind === 'receipt') return 'RECONCILE_ONLY';
  return 'REJECT';
}
