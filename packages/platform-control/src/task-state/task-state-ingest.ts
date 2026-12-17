/** 插件 task-outbox.jsonl 的摄取器（ADR-0007 D2 / STG-09）：把插件 tasks.sqlite 降级后的真相
 *  接进控制面。事件按 message_id 幂等落 task_state_events；投影 task_state_latest 只前进不回退。
 *  全部函数收 db 参数，不自带长期状态；写路径在同一事务内完成。 */
import { readFileSync } from 'node:fs';
import type { PgConnection } from '../pg/pg-connection.js';

/** 插件侧的事件 kind 常量，与 plugins/dm-listing/src/task-outbox.ts 的 TASK_STATE_KIND 对齐。 */
export const TASK_STATE_EVENT_KIND = 'task.state';

/** 插件侧 task-outbox.jsonl 一行的事件体；字段与插件 TaskStateEvent 逐一对应。 */
export interface TaskStateEvent {
  messageId: string;
  kind: typeof TASK_STATE_EVENT_KIND;
  taskId: string;
  owner: string;
  revision: number;
  operation: string;
  payload: string;
  createdAt: string;
}

/** task_state_latest 一行的内存形态；updated_at 记事件自带的 createdAt。 */
export interface TaskStateLatest {
  owner: string;
  taskId: string;
  revision: number;
  payload: string;
  updatedAt: string;
}

/** 一次摄取的结果：落库条数与被跳过的非法行（带行号与原因）。 */
export interface TaskStateIngestResult {
  inserted: number;
  skipped: Array<{ line: number; reason: string }>;
}

/** 非法行跳过原因：字段缺失、类型不符或 kind 不是 task.state。 */
const invalidReason = (value: unknown): string | undefined => {
  if (typeof value !== 'object' || value === null) return 'not an object';
  const event = value as Record<string, unknown>;
  if (typeof event.messageId !== 'string' || event.messageId === '') return 'messageId';
  if (event.kind !== TASK_STATE_EVENT_KIND) return 'kind';
  if (typeof event.taskId !== 'string' || event.taskId === '') return 'taskId';
  if (typeof event.owner !== 'string' || event.owner === '') return 'owner';
  if (typeof event.revision !== 'number' || !Number.isInteger(event.revision) || event.revision < 0) return 'revision';
  if (typeof event.operation !== 'string') return 'operation';
  if (typeof event.payload !== 'string') return 'payload';
  if (typeof event.createdAt !== 'string' || event.createdAt === '') return 'createdAt';
  return undefined;
};

/** 用途：把 jsonl 的一行解析成事件；非法行返回 undefined 而不是抛出。
 *  参数：line 为文件的一行原文（调用方已剔除空行）。
 *  返回：合法事件或 undefined。 */
export function parseTaskStateEvent(line: string): TaskStateEvent | undefined {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  if (invalidReason(value) !== undefined) return undefined;
  const event = value as TaskStateEvent;
  return {
    messageId: event.messageId,
    kind: TASK_STATE_EVENT_KIND,
    taskId: event.taskId,
    owner: event.owner,
    revision: event.revision,
    operation: event.operation,
    payload: event.payload,
    createdAt: event.createdAt,
  };
}

/** 用途：单事件幂等落库并推进投影。同一 message_id 重复摄取不再插行；投影仅在新 revision
 *  更大时覆盖，旧事件回放不会把投影改回去。不自带事务（调用方或本模块的批量入口负责）。
 *  参数：db 为控制面连接；event 为已校验的事件。
 *  返回：'inserted' 表示新落一行，'duplicate' 表示已存在且零写入。 */
export function ingestTaskStateEvent(db: PgConnection, event: TaskStateEvent): 'inserted' | 'duplicate' {
  const result = db
    .prepare(
      `INSERT INTO task_state_events(message_id,task_id,owner,revision,operation,payload,created_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(message_id) DO NOTHING`,
    )
    .run(event.messageId, event.taskId, event.owner, event.revision, event.operation, event.payload, event.createdAt);
  if (Number(result.changes) !== 1) return 'duplicate';
  db.prepare(
    `INSERT INTO task_state_latest(owner,task_id,revision,payload,updated_at) VALUES(?,?,?,?,?)
     ON CONFLICT(owner,task_id) DO UPDATE SET revision=excluded.revision, payload=excluded.payload, updated_at=excluded.updated_at
     WHERE excluded.revision > task_state_latest.revision`,
  ).run(event.owner, event.taskId, event.revision, event.payload, event.createdAt);
  return 'inserted';
}

/** 用途：批量摄取 jsonl 行（纯函数版本，便于测试）。非法行跳过并记录行号与原因；整批在同一
 *  事务内完成，任一 SQL 失败整批回滚。
 *  参数：db 为控制面连接；lines 为 jsonl 行数组（空行忽略）。
 *  返回：落库条数与跳过明细。 */
export function ingestTaskOutboxLines(db: PgConnection, lines: readonly string[]): TaskStateIngestResult {
  const result: TaskStateIngestResult = { inserted: 0, skipped: [] };
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] as string;
      if (!line.trim()) continue;
      let value: unknown;
      try { value = JSON.parse(line); } catch {
        result.skipped.push({ line: index + 1, reason: 'invalid json' });
        continue;
      }
      const reason = invalidReason(value);
      if (reason !== undefined) {
        result.skipped.push({ line: index + 1, reason });
        continue;
      }
      if (ingestTaskStateEvent(db, value as TaskStateEvent) === 'inserted') result.inserted += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return result;
}

/** 用途：摄取一个 task-outbox.jsonl 文件（端到端入口）。文件缺失时由 readFileSync 抛 ENOENT。
 *  参数：db 为控制面连接；filePath 为插件产出的 jsonl 路径。
 *  返回：落库条数与跳过明细。 */
export function ingestTaskOutboxFile(db: PgConnection, filePath: string): TaskStateIngestResult {
  return ingestTaskOutboxLines(db, readFileSync(filePath, 'utf8').split('\n'));
}

/** 用途：读投影里某 (owner, taskId) 的最新状态。只读。
 *  参数：db 为控制面连接；owner 与 taskId 定位一行。
 *  返回：投影行或 undefined。 */
export function latestTaskState(db: PgConnection, owner: string, taskId: string): TaskStateLatest | undefined {
  const row = db
    .prepare('SELECT owner,task_id,revision,payload,updated_at FROM task_state_latest WHERE owner=? AND task_id=?')
    .get(owner, taskId) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return {
    owner: String(row.owner),
    taskId: String(row.task_id),
    revision: Number(row.revision),
    payload: String(row.payload),
    updatedAt: String(row.updated_at),
  };
}

/** 用途：某 (owner, taskId) 的全部事件，按 revision 升序。只读。
 *  参数：db 为控制面连接；owner 与 taskId 定位事件流。
 *  返回：事件数组；没有返回空数组。 */
export function taskStateEvents(db: PgConnection, owner: string, taskId: string): TaskStateEvent[] {
  const rows = db
    .prepare(
      'SELECT message_id,task_id,owner,revision,operation,payload,created_at FROM task_state_events WHERE owner=? AND task_id=? ORDER BY revision ASC, message_id ASC',
    )
    .all(owner, taskId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    messageId: String(row.message_id),
    kind: TASK_STATE_EVENT_KIND,
    taskId: String(row.task_id),
    owner: String(row.owner),
    revision: Number(row.revision),
    operation: String(row.operation),
    payload: String(row.payload),
    createdAt: String(row.created_at),
  }));
}
