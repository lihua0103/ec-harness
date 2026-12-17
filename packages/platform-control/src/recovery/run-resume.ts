/** STG-11：跨进程续跑的持久位点。
 *
 *  Run 的正文（body JSON）就是执行位点：dispatchedThrough 记录已派发到的输入序号，
 *  snapshot.state 记录进程退出前的状态。重启后只对 `RUNNING` 且租约失效（没有仍有效的
 *  launch_attempts 租约）的 Run 续跑，位点取自正文；其他状态一律不续跑，避免重复执行。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { RunSnapshot } from '@ec-clinical/platform-runtime';
import { canonical, type RunRecord } from '../store.js';

export interface ExecutionPosition {
  runId: string;
  state: 'RUNNING';
  dispatchedThrough: number | null;
  revision: number;
  body: RunRecord;
}

/** 从持久 Run 正文取执行位点；只认 RUNNING，其余返回 null。纯函数。 */
export function persistedExecutionPosition(record: RunRecord): ExecutionPosition | null {
  if (record.snapshot.state !== 'RUNNING') return null;
  return {
    runId: record.runId,
    state: 'RUNNING',
    dispatchedThrough: record.dispatchedThrough,
    revision: record.snapshot.revision,
    body: record,
  };
}

/** 重启后的续跑候选：state='RUNNING' 且没有仍有效的 launch_attempts 租约（STARTING/RUNNING
 *  attempt 的 lease_expires_at 为空或已过期）。按 updated_at 升序返回位点，最多 limit 条。只读。 */
export function resumableRuns(db: PgConnection, now: string, limit = 50): ExecutionPosition[] {
  const rows = db.prepare(
    `SELECT body FROM runs r
      WHERE r.state='RUNNING'
        AND NOT EXISTS (
          SELECT 1 FROM launch_attempts a
           WHERE a.run_id=r.run_id
             AND a.state IN ('STARTING','RUNNING')
             AND (a.lease_expires_at IS NULL OR a.lease_expires_at > ?)
        )
      ORDER BY r.updated_at, r.run_id
      LIMIT ?`,
  ).all(now, limit) as Array<{ body: string }>;
  return rows
    .map((row) => persistedExecutionPosition(JSON.parse(row.body) as RunRecord))
    .filter((position): position is ExecutionPosition => position !== null);
}

/** 新 attempt 复位的结论：RESET=已复位为 QUEUED；ACTIVE_RUN_EXISTS=同一 Work 另有活动 Run
 *  （RUN-01）；STALE=状态或修订已被其他写者推进。 */
export type ResumeResetResult =
  | { outcome: 'RESET' }
  | { outcome: 'ACTIVE_RUN_EXISTS'; activeRunId: string }
  | { outcome: 'STALE' };

/** 同一 Work 的另一个活动 Run（不含本 Run）；已人工对账的 UNKNOWN 不再算占用，与 store 的
 *  activeRunForWork 同口径。队形步骤 Run 按 formation_step_claims 互斥、不受 Work 级限制。 */
const otherActiveRunOf = (db: PgConnection, record: RunRecord): string | undefined => {
  const step = (record.context as RunRecord['context'] & { formation?: { stepId: string } })?.formation;
  if (record.workId === null || step !== undefined) return undefined;
  const rows = db.prepare(
    `SELECT run_id, body FROM runs
      WHERE work_id=? AND run_id<>? AND state IN ('QUEUED','STARTING','RUNNING','UNKNOWN')
      ORDER BY created_at, run_id`,
  ).all(record.workId, record.runId) as Array<{ run_id: string; body: string }>;
  for (const row of rows) {
    const candidate = JSON.parse(row.body) as RunRecord;
    if (candidate.reconciledAt === undefined) return row.run_id;
  }
  return undefined;
};

/** 续跑复位（STG-11 新 attempt 语义）：把 RUNNING 且租约失效的位点在**调用方事务内**复位为
 *  QUEUED，revision 与 fencingToken 各 +1（旧 launch 被新代次围栏），输入、dispatchedThrough 与
 *  完成栅栏原样保留；QUEUED 不再携带 launchId。同一 Work 另有活动 Run 时拒绝复位（RUN-01），
 *  由调用方跳过并审计。派发消息与审计由调用方在同一事务里补写，本函数只改 runs/run_events。 */
export function resetResumableRun(
  db: PgConnection,
  position: ExecutionPosition,
  now: string,
  actor = 'service:startup',
): ResumeResetResult {
  const row = db.prepare('SELECT body FROM runs WHERE run_id=?').get(position.runId) as
    | { body: string }
    | undefined;
  if (row === undefined) return { outcome: 'STALE' };
  const current = JSON.parse(row.body) as RunRecord;
  if (current.snapshot.state !== 'RUNNING' || current.snapshot.revision !== position.revision) {
    return { outcome: 'STALE' };
  }
  const activeRunId = otherActiveRunOf(db, current);
  if (activeRunId !== undefined) return { outcome: 'ACTIVE_RUN_EXISTS', activeRunId };
  const previous = current.snapshot;
  const snapshot: RunSnapshot = {
    runId: previous.runId,
    state: 'QUEUED',
    revision: previous.revision + 1,
    cancelRequested: previous.cancelRequested,
    fencingToken: previous.fencingToken + 1,
    barrier: { ...previous.barrier },
  };
  const next: RunRecord = { ...current, snapshot, updatedAt: now };
  const update = db.prepare('UPDATE runs SET state=?, revision=?, body=?, updated_at=? WHERE run_id=? AND revision=?')
    .run(snapshot.state, snapshot.revision, canonical(next), now, position.runId, position.revision);
  if (Number(update.changes) !== 1) return { outcome: 'STALE' };
  db.prepare('INSERT INTO run_events(run_id,revision,event,actor,created_at) VALUES(?,?,?,?,?)')
    .run(
      position.runId,
      snapshot.revision,
      JSON.stringify({ type: 'requeue', reason: 'RUN_RESUMED_AS_NEW_ATTEMPT' }),
      actor,
      now,
    );
  return { outcome: 'RESET' };
}
