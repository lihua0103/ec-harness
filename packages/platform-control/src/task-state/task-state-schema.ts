/** 插件本地库状态迁入控制面（ADR-0007 D2 / STG-09）的建表：task_state_events 事实流与
 *  task_state_latest 投影两张表。DDL 风格与其它 schema 文件一致（复合主键；STRICT 已去掉：SQLite 专有，
 *  PG 不支持），
 *  全部 CREATE TABLE IF NOT EXISTS，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** 两张表的 DDL 原文：events 按 message_id 幂等去重，latest 每个 (owner, task_id) 一条。 */
export const TASK_STATE_SCHEMA_DDL = `
    -- 插件 task-outbox.jsonl 的逐条事件：message_id 即插件侧幂等键，重复摄取不再插行。
    CREATE TABLE IF NOT EXISTS task_state_events(
      message_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      owner TEXT NOT NULL,
      revision INTEGER NOT NULL,
      operation TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_state_events_task ON task_state_events(owner, task_id, revision);
    -- 投影：每个 (owner, task_id) 只保留最大 revision，回放旧事件时不回退。
    CREATE TABLE IF NOT EXISTS task_state_latest(
      owner TEXT NOT NULL,
      task_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(owner, task_id)
    );
`;

/** 在事务内执行两张表的 CREATE TABLE IF NOT EXISTS 与查询索引。副作用：可能建表建索引。 */
export function applyTaskStateSchema(db: PgConnection): void {
  db.exec(TASK_STATE_SCHEMA_DDL);
}
