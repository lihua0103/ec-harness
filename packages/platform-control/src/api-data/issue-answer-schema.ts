/** 发现项回答的建表（finding_answers）：回答按 (run, finding_key, sequence) 追加，一条回答一行。
 *  run_findings 是执行器每次上报整批替换的事实表，回答不能存在那张表里，所以单独一张表。
 *  STRICT 已去掉（SQLite 专有，PG 不支持），DDL 风格与 issue-ledger-schema 一致。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** finding_answers 表的 DDL 原文，由 applyIssueAnswerSchema 执行。 */
export const ISSUE_ANSWER_SCHEMA_DDL = `
    -- 每条回答一行：sequence 从 1 起单调递增，主键保证同一发现项的同一修订号只落一次。
    CREATE TABLE IF NOT EXISTS finding_answers(
      run_id TEXT NOT NULL,
      finding_key TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      answer TEXT NOT NULL,
      answered_by TEXT NOT NULL,
      answered_at TEXT NOT NULL,
      PRIMARY KEY(run_id, finding_key, sequence)
    );
`;

/** 执行 finding_answers 的 CREATE TABLE IF NOT EXISTS。副作用：可能建表。 */
export function applyIssueAnswerSchema(db: PgConnection): void {
  db.exec(ISSUE_ANSWER_SCHEMA_DDL);
}
