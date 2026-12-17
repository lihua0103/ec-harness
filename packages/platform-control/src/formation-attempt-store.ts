/** 步骤尝试的持久化（formation-attempt-store）：formation_step_attempts 表的读写。每次领取步骤
 *  产生一条尝试，outcome 只在结算后写入且只写一次；run_id 索引供按运行回查尝试。
 *  全部函数收 db 参数，供 PlatformStore 一行委托；多语句方法不自带事务。 */
import type { PgConnection } from './pg/pg-connection.js';

/** 尝试结局的封闭枚举；未结算时为 null。 */
export type FormationAttemptOutcome = 'DONE' | 'FAILED' | 'UNKNOWN' | 'CANCELLED';

/** formation_step_attempts 一行的内存形态；outcome 与 settled_at 未结算时为 null。 */
export interface FormationStepAttemptRecord {
  formationId: string;
  stepId: string;
  attempt: number;
  runId: string;
  outcome: FormationAttemptOutcome | null;
  claimedAt: string;
  settledAt: string | null;
}

const ATTEMPT_OUTCOMES: readonly FormationAttemptOutcome[] = ['DONE', 'FAILED', 'UNKNOWN', 'CANCELLED'];

/** 把行里的 outcome 收敛到封闭枚举（NULL 保留为 null）；越界值显式报错。 */
function attemptOutcomeOf(value: unknown): FormationAttemptOutcome | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  const hit = ATTEMPT_OUTCOMES.find((item) => item === text);
  if (hit === undefined) throw new Error(`FORMATION_ATTEMPT_ROW_INVALID outcome=${text}`);
  return hit;
}

/** 可空文本列：SQL NULL 映射为 null，其余转字符串。 */
function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** formation_step_attempts 一行的解码；未结算的 outcome/settled_at 如实还原为 null。 */
const decodeAttemptRow = (row: Record<string, unknown>): FormationStepAttemptRecord => ({
  formationId: String(row.formation_id),
  stepId: String(row.step_id),
  attempt: Number(row.attempt),
  runId: String(row.run_id),
  outcome: attemptOutcomeOf(row.outcome),
  claimedAt: String(row.claimed_at),
  settledAt: nullableText(row.settled_at),
});

/** 插入一次步骤尝试；主键 (formation_id, step_id, attempt) 重复由 UNIQUE 当场拒绝（原始
 *  SqliteError 向上抛）。不自带事务。副作用：插一行。 */
export function formationAttemptInsert(db: PgConnection, record: FormationStepAttemptRecord): void {
  db.prepare(
    'INSERT INTO formation_step_attempts(formation_id,step_id,attempt,run_id,outcome,claimed_at,settled_at) VALUES(?,?,?,?,?,?,?)',
  ).run(
    record.formationId, record.stepId, record.attempt, record.runId, record.outcome, record.claimedAt,
    record.settledAt,
  );
}

/** 结算一次尝试：只在 outcome 仍为 NULL 时写入 outcome 与 settledAt，返回是否改动一行；
 *  已结算或尝试不存在返回 false 且零写入。不自带事务。副作用：成功时改一行。 */
export function formationAttemptSettle(
  db: PgConnection,
  formationId: string,
  stepId: string,
  attempt: number,
  outcome: FormationAttemptOutcome,
  settledAt: string,
): boolean {
  const result = db
    .prepare(
      'UPDATE formation_step_attempts SET outcome=?, settled_at=? WHERE formation_id=? AND step_id=? AND attempt=? AND outcome IS NULL',
    )
    .run(outcome, settledAt, formationId, stepId, attempt);
  return Number(result.changes) === 1;
}

/** 某队形的全部尝试，按 step_id、attempt 升序；没有返回空数组。只读。 */
export function formationAttemptList(db: PgConnection, formationId: string): FormationStepAttemptRecord[] {
  const rows = db
    .prepare('SELECT * FROM formation_step_attempts WHERE formation_id=? ORDER BY step_id, attempt')
    .all(formationId);
  return rows.map((row) => decodeAttemptRow(row));
}

/** 按 run_id 索引取尝试；正常的 run 只对应一条尝试，没有返回 undefined。只读。 */
export function formationAttemptByRun(db: PgConnection, runId: string): FormationStepAttemptRecord | undefined {
  const row = db.prepare('SELECT * FROM formation_step_attempts WHERE run_id=? LIMIT 1').get(runId);
  return row ? decodeAttemptRow(row) : undefined;
}
