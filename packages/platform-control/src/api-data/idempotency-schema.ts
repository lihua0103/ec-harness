/** 创建命令幂等记录的建表（idempotency_records）：非天然幂等的新建命令按 `Idempotency-Key` 登记
 *  一次已提交结果，同键同体返回原引用、同键异体 409。唯一键由租户、主体、动作、资源、幂等键组成
 *  （架构 §命令面幂等）。与 run_command_outbox 的 idempotency_key 列同风格，但语义不同：outbox 是
 *  命令队列（重复提交按既有 Run 拒绝），本表是创建命令的结果登记（同体返回原引用）。
 *  STRICT 已去掉（SQLite 专有，PG 不支持），DDL 风格与 issue-answer-schema 一致。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** idempotency_records 表的 DDL 原文，由 applyIdempotencySchema 执行。 */
export const IDEMPOTENCY_SCHEMA_DDL = `
    -- 每条创建命令一行：五段唯一键 + 规范化请求摘要 + 已提交资源引用。expires_at 预留给保留期
    -- 清理策略，当前只写入、不按它删除记录。
    CREATE TABLE IF NOT EXISTS idempotency_records(
      tenant TEXT NOT NULL,
      subject TEXT NOT NULL,
      action TEXT NOT NULL,
      resource TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      result_ref TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      PRIMARY KEY(tenant, subject, action, resource, idempotency_key)
    );
`;

/** 执行 idempotency_records 的 CREATE TABLE IF NOT EXISTS。副作用：可能建表。 */
export function applyIdempotencySchema(db: PgConnection): void {
  db.exec(IDEMPOTENCY_SCHEMA_DDL);
}
