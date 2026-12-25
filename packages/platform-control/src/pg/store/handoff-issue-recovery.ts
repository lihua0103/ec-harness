/** PostgreSQL 版交接台账（external_handoffs）、问题台账（issue_ledgers）与恢复代次栅栏
 *  （recovery_fence / recovery_fence_events）读写：签名与 SQLite 版（delivery/handoff-store.ts、
 *  review/issue-ledger-store.ts、recovery/epoch-fence.ts）一一对应，收 PgConnection 参数，
 *  供 PgPlatformStore 一行委托；除 recoveryFenceInstall 内部自带事务外不自带事务。
 *
 *  与 SQLite 版的差异集中在：
 *  - `INSERT ... ON CONFLICT DO NOTHING` + `changes` 判重（与 SQLite 的 changes 口径一致）；
 *  - CAS / 围栏写用 `UPDATE ... WHERE ... RETURNING`，按返回行数判成功；
 *  - BIGINT 列（revision/installed_epoch/from_epoch/to_epoch/sequence）经驱动回读为字符串，解码处统一 Number()；
 *  - 时间列是 TEXT，字典序比较口径与 SQLite 一致，不做显式类型转换。 */
import type { HandoffStage, IssueLedger } from '@ec-clinical/platform-runtime';
import type { PgConnection, PgRow } from '../pg-connection.js';
import { PlatformError } from '../../registry.js';
import type { HandoffRow } from '../../delivery/handoff-store.js';
import type { IssueLedgerRow } from '../../review/issue-ledger-store.js';
import {
  planFenceTransition,
  type FenceInstallInput, type FenceInstallReport, type RecoveryFenceState,
} from '../../recovery/epoch-fence.js';

// ── 解码：与 SQLite 版逐字段同口径（行来自 pg 驱动，BIGINT 为字符串）──────────────────

/** external_handoffs 一行的解码；列名下划线转驼峰，文本原样。 */
const decodeHandoffRow = (row: PgRow): HandoffRow => ({
  handoffId: String(row.handoff_id),
  workId: String(row.work_id),
  counterpart: String(row.counterpart),
  artifactDigest: String(row.artifact_digest),
  stage: String(row.stage) as HandoffStage,
  record: String(row.record),
  revision: Number(row.revision),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

/** 解析 ledger 列的整份台账 JSON：行内容损坏时转成 ISSUE_LEDGER_CORRUPT，
 *  不让 SyntaxError 冒到 HTTP 层变成无错误码的 500。 */
const decodeLedger = (appId: string, text: string): IssueLedger => {
  try {
    return JSON.parse(text) as IssueLedger;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PlatformError('ISSUE_LEDGER_CORRUPT', `${appId}: ${reason}`);
  }
};

// ── 交接台账 ────────────────────────────────────────────────────────────────

/** 写入被版本保护拒绝：detail 说明期望的版本号。 */
const stale = (handoffId: string, expected: number | null): PlatformError =>
  new PlatformError('HANDOFF_REVISION_STALE', `${handoffId}: 期望版本 ${String(expected)}`);

/** 更新漏传版本号：已存在的行不接受无版本号的整行覆盖。 */
const revisionRequired = (handoffId: string): PlatformError =>
  new PlatformError('HANDOFF_REVISION_REQUIRED', handoffId);

/** 按 handoff_id 写入一条台账行，返回写入后的版本号（新建为 0，更新为原版本加一）。
 *  expectedRevision 为 null 表示新建、行已存在即冲突；为数字表示更新、库内版本与之不等即冲突，
 *  两种情况都不写入并抛 HANDOFF_REVISION_STALE。缺省只用于新建，行已存在时抛
 *  HANDOFF_REVISION_REQUIRED，不做无版本校验的覆盖。
 *  不自带事务。副作用：插入或覆盖一行。 */
export function handoffUpsert(conn: PgConnection, row: HandoffRow, expectedRevision?: number | null): number {
  if (expectedRevision === undefined) {
    if (handoffGet(conn, row.handoffId) !== undefined) throw revisionRequired(row.handoffId);
    conn.prepare(
      `INSERT INTO external_handoffs(handoff_id,work_id,counterpart,artifact_digest,stage,record,revision,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(
      row.handoffId, row.workId, row.counterpart, row.artifactDigest, row.stage, row.record, row.revision,
      row.createdAt, row.updatedAt,
    );
    return row.revision;
  }

  if (expectedRevision === null) {
    const inserted = conn.prepare(
      `INSERT INTO external_handoffs(handoff_id,work_id,counterpart,artifact_digest,stage,record,revision,created_at,updated_at)
       VALUES(?,?,?,?,?,?,0,?,?)
       ON CONFLICT(handoff_id) DO NOTHING`,
    ).run(
      row.handoffId, row.workId, row.counterpart, row.artifactDigest, row.stage, row.record,
      row.createdAt, row.updatedAt,
    );
    if (inserted.changes === 0) throw stale(row.handoffId, expectedRevision);
    return 0;
  }

  const nextRevision = expectedRevision + 1;
  const updated = conn.prepare(
    `UPDATE external_handoffs
        SET work_id=?, counterpart=?, artifact_digest=?, stage=?, record=?, revision=?, updated_at=?
      WHERE handoff_id=? AND revision=?`,
  ).run(
    row.workId, row.counterpart, row.artifactDigest, row.stage, row.record, nextRevision, row.updatedAt,
    row.handoffId, expectedRevision,
  );
  if (updated.changes === 0) throw stale(row.handoffId, expectedRevision);
  return nextRevision;
}

/** 按 handoff_id 读取一条台账行；不存在返回 undefined。只读。 */
export function handoffGet(conn: PgConnection, handoffId: string): HandoffRow | undefined {
  const row = conn.prepare('SELECT * FROM external_handoffs WHERE handoff_id=?').get(handoffId);
  return row === undefined ? undefined : decodeHandoffRow(row);
}

/** 某 Work 的全部台账行，按 created_at、handoff_id 升序；没有返回空数组。只读。 */
export function handoffsForWork(conn: PgConnection, workId: string): HandoffRow[] {
  const rows = conn.prepare('SELECT * FROM external_handoffs WHERE work_id=? ORDER BY created_at, handoff_id')
    .all(workId);
  return rows.map((row) => decodeHandoffRow(row));
}

// ── 问题台账 ────────────────────────────────────────────────────────────────

/** 按 app_id 读取一份台账；没有行返回 undefined。只读。 */
export function issueLedgerGet(conn: PgConnection, appId: string): IssueLedgerRow | undefined {
  const row = conn.prepare('SELECT ledger, revision, updated_at FROM issue_ledgers WHERE app_id=?').get(appId);
  if (row === undefined) return undefined;
  return {
    ledger: decodeLedger(appId, String(row.ledger)),
    revision: Number(row.revision),
    updatedAt: String(row.updated_at),
  };
}

/** 按 app_id 保存整份台账并返回新修订号：expectedRevision 为 null 表示新建（已有行即冲突），
 *  否则要求当前修订号与之相等后加一。修订号不符抛 ISSUE_LEDGER_REVISION_STALE，零写入。
 *  不自带事务。副作用：插入或覆盖一行。 */
export function issueLedgerSave(
  conn: PgConnection,
  appId: string,
  ledger: IssueLedger,
  expectedRevision: number | null,
  now: string,
): number {
  const current = conn.prepare('SELECT revision FROM issue_ledgers WHERE app_id=?').get(appId);
  const currentRevision = current === undefined ? null : Number(current.revision);
  if (currentRevision !== expectedRevision) {
    throw new PlatformError(
      'ISSUE_LEDGER_REVISION_STALE',
      `台账 ${appId} 修订号不符：期望 ${String(expectedRevision)}，实际 ${String(currentRevision)}`,
    );
  }
  const nextRevision = currentRevision === null ? 1 : currentRevision + 1;
  const document = JSON.stringify(ledger);
  if (currentRevision === null) {
    conn.prepare('INSERT INTO issue_ledgers(app_id,ledger,revision,updated_at) VALUES(?,?,?,?)')
      .run(appId, document, nextRevision, now);
  } else {
    // 条件更新带 revision 护栏：并发写已推进修订号时本写零命中、显式报 stale（C-14）。
    const result = conn
      .prepare('UPDATE issue_ledgers SET ledger=?, revision=?, updated_at=? WHERE app_id=? AND revision=?')
      .run(document, nextRevision, now, appId, currentRevision);
    if (Number(result.changes) !== 1) {
      throw new PlatformError(
        'ISSUE_LEDGER_REVISION_STALE',
        `台账 ${appId} 修订号不符：期望 ${String(expectedRevision)}，实际已推进`,
      );
    }
  }
  return nextRevision;
}

// ── 恢复代次栅栏 ────────────────────────────────────────────────────────────

/** 非空短文本校验，复用 recovery-epoch 的口径（trim 后非空、长度上限 500）。 */
const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) {
    throw new PlatformError('RECOVERY_EPOCH_INPUT_INVALID', field);
  }
  return value.trim();
};

/** 读栅栏单行；没有行返回 undefined（库从未装过栅栏）。forUpdate 为 true 时带行锁（仅安装路径用）。 */
const readFence = (conn: PgConnection, forUpdate = false): RecoveryFenceState | undefined => {
  const row = conn
    .prepare(`SELECT * FROM recovery_fence WHERE fence_id=1${forUpdate ? ' FOR UPDATE' : ''}`)
    .get();
  if (row === undefined) return undefined;
  return {
    installedEpoch: Number(row.installed_epoch),
    phase: String(row.phase) as RecoveryFenceState['phase'],
    installedAt: String(row.installed_at),
    actor: String(row.actor),
    ...(row.reason === null || row.reason === undefined ? {} : { reason: String(row.reason) }),
  };
};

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
 *  调用点必须先在事务（或保存点）内：作废对象的读取与更新在同一事务内完成，中途出错时读取到的
 *  supersededRunIds 一并作废。outbox 的 run_id 取自 UPDATE 自身的 RETURNING，不用先读后改，
 *  避免读到某行是 PENDING、更新时它已被别的连接改成 SENT 而让报告里留下没作废的 run_id。 */
function supersedeStaleRows(conn: PgConnection, authorityEpoch: number, now: string) {
  const staleLaunches = conn
    .prepare("SELECT launch_id, run_id FROM launch_attempts WHERE state IN ('STARTING','RUNNING') AND recovery_epoch < ? ORDER BY launch_id")
    .all(authorityEpoch);
  const supersededLaunchIds = staleLaunches.map((row) => String(row.launch_id));
  const supersededOutbox = conn
    .prepare(
      "UPDATE outbox_messages SET state='DEAD', last_error='RECOVERY_EPOCH_SUPERSEDED', updated_at=? WHERE state IN ('PENDING','CLAIMED') AND recovery_epoch < ? RETURNING run_id",
    )
    .all(now, authorityEpoch);
  const permits = conn
    .prepare(
      "UPDATE spawn_permits SET state='REVOKED', reason='RECOVERY_EPOCH_SUPERSEDED', ended_at=? WHERE state='GRANTED' AND recovery_epoch < ?",
    )
    .run(now, authorityEpoch);
  const runIds = new Set<string>([
    ...supersededOutbox.map((row) => String(row.run_id)),
    ...staleLaunches.map((row) => String(row.run_id)),
  ]);
  return {
    outbox: { stamped: 0, superseded: supersededOutbox.length },
    permits: { stamped: 0, superseded: Number(permits.changes) },
    openLaunches: { stamped: 0, supersededLaunchIds },
    supersededRunIds: [...runIds],
  };
}

/** 首装盖章（FIRST_ADOPTION 路径）：把全部在途行的代次写成权威代次（视为本代次合法在途），
 *  不作废任何东西；终态行保持缺省 0。返回各项 stamped 计数。 */
function stampInFlightRows(conn: PgConnection, authorityEpoch: number) {
  const outbox = conn
    .prepare("UPDATE outbox_messages SET recovery_epoch=? WHERE state IN ('PENDING','CLAIMED')")
    .run(authorityEpoch);
  const permits = conn.prepare("UPDATE spawn_permits SET recovery_epoch=? WHERE state IN ('GRANTED','CONSUMED')").run(authorityEpoch);
  const launches = conn.prepare("UPDATE launch_attempts SET recovery_epoch=? WHERE state IN ('STARTING','RUNNING')").run(authorityEpoch);
  return {
    outbox: { stamped: Number(outbox.changes), superseded: 0 },
    permits: { stamped: Number(permits.changes), superseded: 0 },
    openLaunches: { stamped: Number(launches.changes), supersededLaunchIds: [] as string[] },
    supersededRunIds: [] as string[],
  };
}

/** 栅栏单行写入（UPSERT，首装插入、重装覆盖）+ 事件账追加，同一事务内完成。 */
function recordFence(conn: PgConnection, input: FenceInstallInput, report: FenceInstallReport): void {
  conn.prepare(
    `INSERT INTO recovery_fence(fence_id,installed_epoch,phase,installed_at,actor,reason) VALUES(1,?,'SERVING',?,?,?)
     ON CONFLICT(fence_id) DO UPDATE SET installed_epoch=excluded.installed_epoch, phase=excluded.phase,
       installed_at=excluded.installed_at, actor=excluded.actor, reason=excluded.reason
     WHERE recovery_fence.installed_epoch < excluded.installed_epoch`,
  ).run(input.authorityEpoch, input.now, input.actor, input.reason ?? null);
  const detail = JSON.stringify({
    kind: report.kind,
    outbox: report.outbox,
    permits: report.permits,
    openLaunches: { stamped: report.openLaunches.stamped, superseded: report.openLaunches.supersededLaunchIds.length },
  });
  conn.prepare(
    "INSERT INTO recovery_fence_events(at,actor,action,from_epoch,to_epoch,detail) VALUES(?,?,'FENCE_INSTALLED',?,?,?)",
  ).run(input.now, input.actor, report.fromEpoch ?? 0, input.authorityEpoch, detail);
}

/** 读已安装代次；没有栅栏行视为第 0 代（从未安装 = 从未恢复）。只读。 */
export function recoveryEpochCurrent(conn: PgConnection): number {
  const row = conn.prepare('SELECT installed_epoch FROM recovery_fence WHERE fence_id=1').get();
  return row === undefined ? 0 : Number(row.installed_epoch);
}

/** 安装栅栏：先读库内状态比对权威代次——REGRESSED 抛错（代次倒退说明库不是权威的延续），
 *  NORMAL 幂等返回零计数；RECOVERY 作废旧代次在途外发物、FIRST_ADOPTION 只盖章在途行，
 *  两者都在事务内完成（嵌套调用时退化为保存点，出错回滚后原样抛出），最后写栅栏单行与事件账。
 *  入参（actor/now/reason）在分支前统一校验，幂等路径不跳过校验。
 *  副作用：可能改写 outbox_messages / spawn_permits / 两张栅栏表。 */
export function recoveryFenceInstall(conn: PgConnection, input: FenceInstallInput): FenceInstallReport {
  const authorityEpoch = input?.authorityEpoch;
  // 全路径入事务（嵌套调用时退化为保存点）：栅栏行 FOR UPDATE 行锁串行化并发安装，
  // 读到的栅栏与最终写入之间不再有事务外窗口；UPSERT 另带「只前进」代次条件兜底（C-16）。
  return conn.transaction(() => {
    const installed = readFence(conn, true);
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
    const outcome = kind === 'RECOVERY'
      ? supersedeStaleRows(conn, authorityEpoch, now)
      : stampInFlightRows(conn, authorityEpoch);
    const merged: FenceInstallReport = { ...report, ...outcome };
    recordFence(conn, { authorityEpoch, actor, now, ...(reason === undefined ? {} : { reason }) }, merged);
    return merged;
  });
}
