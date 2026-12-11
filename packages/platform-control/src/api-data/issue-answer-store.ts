/** 发现项回答的持久化（issue-answer-store）：finding_answers 一张表的读写。回答只追加不覆盖，
 *  发现项的修订号就是该发现项的最大 sequence（没有回答为 0）。全部函数收 db 参数，
 *  写方法自带一个事务，读方法只读。 */
import { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '../registry.js';

/** finding_answers 一行的内存形态：修订号即 sequence，作答人与作答时刻如实带出。 */
export interface FindingAnswerRecord {
  readonly sequence: number;
  readonly answer: string;
  readonly answeredBy: string;
  readonly answeredAt: string;
}

/** 追加一条回答的入参：expectedRevision 是提交者读到的修订号，不符即拒绝而不是覆盖。 */
export interface AppendAnswerInput {
  readonly runId: string;
  readonly findingKey: string;
  readonly expectedRevision: number;
  readonly answer: string;
  readonly answeredBy: string;
  readonly answeredAt: string;
}

/** 单层事务：成功提交、失败回滚后原样抛出；本模块的写方法不与外部事务嵌套。 */
function inTransaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** 取该 Run 下全部回答，按发现项的 finding_key 聚合成 map；没有回答的发现项不出现该键。只读。 */
export function answersForRun(db: DatabaseSync, runId: string): Record<string, FindingAnswerRecord[]> {
  const rows = db
    .prepare(
      'SELECT finding_key, sequence, answer, answered_by, answered_at FROM finding_answers WHERE run_id=? ORDER BY finding_key ASC, sequence ASC',
    )
    .all(runId) as Array<Record<string, unknown>>;
  const grouped: Record<string, FindingAnswerRecord[]> = {};
  for (const row of rows) {
    const key = String(row.finding_key);
    const bucket = grouped[key] ?? [];
    bucket.push({
      sequence: Number(row.sequence),
      answer: String(row.answer),
      answeredBy: String(row.answered_by),
      answeredAt: String(row.answered_at),
    });
    grouped[key] = bucket;
  }
  return grouped;
}

/** 追加一条回答并返回新修订号（即新 sequence）。
 *
 *  事务内先确认该 Run 下确有这个 finding_key（没有抛 ISSUE_NOT_FOUND），再取当前最大 sequence
 *  与 expectedRevision 比较（不符抛 ISSUE_REVISION_STALE，零写入），相符则以 sequence + 1 插入。
 *  answer 去首尾空白后为空抛 ISSUE_ANSWER_INVALID，落库的是去空白后的正文。
 *  副作用：成功时插一行。 */
export function appendAnswer(db: DatabaseSync, input: AppendAnswerInput): number {
  const answer = input.answer.trim();
  if (answer === '') throw new PlatformError('ISSUE_ANSWER_INVALID', 'answer 为空');
  return inTransaction(db, () => {
    const finding = db
      .prepare('SELECT finding_key FROM run_findings WHERE run_id=? AND finding_key=?')
      .get(input.runId, input.findingKey);
    if (finding === undefined) {
      throw new PlatformError('ISSUE_NOT_FOUND', `${input.runId}:${input.findingKey}`);
    }
    const current = Number(
      (db
        .prepare('SELECT COALESCE(MAX(sequence), 0) AS sequence FROM finding_answers WHERE run_id=? AND finding_key=?')
        .get(input.runId, input.findingKey) as { sequence: number }).sequence,
    );
    if (input.expectedRevision !== current) {
      throw new PlatformError(
        'ISSUE_REVISION_STALE',
        `发现项 ${input.runId}:${input.findingKey} 修订号不符：期望 ${String(input.expectedRevision)}，实际 ${String(current)}`,
      );
    }
    const next = current + 1;
    db.prepare(
      'INSERT INTO finding_answers(run_id,finding_key,sequence,answer,answered_by,answered_at) VALUES(?,?,?,?,?,?)',
    ).run(input.runId, input.findingKey, next, answer, input.answeredBy, input.answeredAt);
    return next;
  });
}
