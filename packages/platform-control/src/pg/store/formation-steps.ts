/** PostgreSQL 版队形步骤领取/释放与尝试列表：SQL 文本与 SQLite 版（formation-store.ts /
 *  formation-attempt-store.ts）同口径，差异集中在：
 *  - `INSERT OR IGNORE` → `INSERT ... ON CONFLICT(formation_id, step_id) DO NOTHING`，
 *    `changes` 为 0 即表示槽位已被占用；
 *  - BIGINT 列经 pg 驱动回读为字符串，解码处统一 Number()。
 *  全部函数收 conn 参数；多语句方法不自带事务（与 SQLite 版一致）。 */
import type { PgConnection, PgRow } from '../pg-connection.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../../formation-attempt-store.js';

const ATTEMPT_OUTCOMES: readonly FormationAttemptOutcome[] = ['DONE', 'FAILED', 'UNKNOWN', 'CANCELLED'];

/** 把行里的 outcome 收敛到封闭枚举（NULL 保留为 null）；越界值显式报错。 */
function attemptOutcomeOf(value: unknown): FormationAttemptOutcome | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  const hit = ATTEMPT_OUTCOMES.find((item) => item === text);
  if (hit === undefined) throw new Error(`FORMATION_ATTEMPT_ROW_INVALID outcome=${text}`);
  return hit;
}

/** formation_step_attempts 一行的解码；未结算的 outcome/settled_at 如实还原为 null。 */
const decodeAttemptRow = (row: PgRow): FormationStepAttemptRecord => ({
  formationId: String(row.formation_id),
  stepId: String(row.step_id),
  attempt: Number(row.attempt),
  runId: String(row.run_id),
  outcome: attemptOutcomeOf(row.outcome),
  claimedAt: String(row.claimed_at),
  settledAt: row.settled_at === null || row.settled_at === undefined ? null : String(row.settled_at),
});

/** 领取步骤槽位：步骤不存在返回 false；claims 主键已占（RUNNING 与 UNKNOWN 都算占用）返回 false。
 *  单次成功由 `INSERT ... ON CONFLICT DO NOTHING` 保证（changes=0 即已被别人领走）。
 *  成功时 claims 插一行、steps 改一行（state=RUNNING、active_run_id、attempts+1、updated_at）；
 *  失败时零写入。不自带事务。 */
export function formationStepClaim(
  conn: PgConnection,
  formationId: string,
  stepId: string,
  runId: string,
): boolean {
  const stepExists = conn
    .prepare('SELECT 1 AS one FROM formation_steps WHERE formation_id=? AND step_id=?')
    .get(formationId, stepId);
  if (!stepExists) return false;
  const claimedAt = new Date().toISOString();
  const result = conn
    .prepare(
      'INSERT INTO formation_step_claims(formation_id,step_id,run_id,claimed_at) VALUES(?,?,?,?)'
      + ' ON CONFLICT(formation_id, step_id) DO NOTHING',
    )
    .run(formationId, stepId, runId, claimedAt);
  if (result.changes === 0) return false;
  conn.prepare(
    "UPDATE formation_steps SET state='RUNNING', active_run_id=?, attempts=attempts+1, updated_at=? WHERE formation_id=? AND step_id=?",
  ).run(runId, claimedAt, formationId, stepId);
  return true;
}

/** 释放步骤槽位：仅当 claims 行的 run_id 与传入一致才删除（旧 runId 晚到不释放、返回 false；
 *  重复释放也返回 false，零写入，因此幂等）。成功时顺带清掉步骤上的 active_run_id；状态本身由
 *  formationStepUpdate 按处置证据改。不自带事务。 */
export function formationStepRelease(
  conn: PgConnection,
  formationId: string,
  stepId: string,
  runId: string,
): boolean {
  const result = conn
    .prepare('DELETE FROM formation_step_claims WHERE formation_id=? AND step_id=? AND run_id=?')
    .run(formationId, stepId, runId);
  if (result.changes === 0) return false;
  conn.prepare('UPDATE formation_steps SET active_run_id=NULL WHERE formation_id=? AND step_id=?')
    .run(formationId, stepId);
  return true;
}

/** 某队形的全部步骤尝试，按 step_id、attempt 升序；没有返回空数组。只读。 */
export function formationAttemptList(
  conn: PgConnection,
  formationId: string,
): FormationStepAttemptRecord[] {
  const rows = conn
    .prepare('SELECT * FROM formation_step_attempts WHERE formation_id=? ORDER BY step_id, attempt')
    .all(formationId);
  return rows.map((row) => decodeAttemptRow(row));
}
