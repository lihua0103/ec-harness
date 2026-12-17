/** 控制面 schema（review）：平级复核 Run 的台账表。一条复核 Run 一行，记录独立身份、会话、
 *  角色绑定、工具面与可见输入；tool_face 与 visible_inputs 存 JSON 数组文本。
 *  DDL 风格与 issue-ledger-schema 一致：CREATE TABLE IF NOT EXISTS（STRICT 已去掉：SQLite 专有，PG 不支持），由
 *  applyPeerReviewSchema 执行；不自带事务、不改既有表。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** peer_review_runs 的 DDL 原文（含 work_id 一条查询索引），由 applyPeerReviewSchema 执行。
 *  run_id 主键即复核 Run 自己的 id，与源 Run 平级；source_run_id 只作指向，不参与主键。 */
export const PEER_REVIEW_SCHEMA_DDL = `
    -- 平级复核 Run：tool_face 与 visible_inputs 是 JSON 数组文本，principal_id/session_id 独立于源 Run。
    CREATE TABLE IF NOT EXISTS peer_review_runs(
      run_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      source_run_id TEXT NOT NULL,
      reviewer_role_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      tool_face TEXT NOT NULL,
      visible_inputs TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS peer_review_runs_work ON peer_review_runs(work_id);
`;

/** 执行 peer_review_runs 的 CREATE TABLE IF NOT EXISTS 与索引。副作用：可能建表、建索引。 */
export function applyPeerReviewSchema(db: PgConnection): void {
  db.exec(PEER_REVIEW_SCHEMA_DDL);
}
