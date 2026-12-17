/** Outbox-shaped artifact journal for synthetic task state (ADR-0007 D2 / STG-09).
 *  The journal is the authority; the PG namespace store is a disposable cache that is rebuilt from it.
 *  Events follow the control-plane outbox message shape so they can be ingested later. */
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ListingError } from './workbook.js';

export const TASK_STATE_KIND = 'task.state';
const JOURNAL = 'task-outbox.jsonl';
/** 缓存写入的最小连接契约（PG 命名空间）：由 storage.ts 用其同步连接适配，本文件不引用跨包/驱动类型。 */
export interface TaskStateCacheConnection {
  /** 执行一条带 $n 占位符的写语句（INSERT/UPSERT）。 */
  run(sql: string, params?: unknown[]): unknown;
  /** 执行无参数的简单查询（事务控制 BEGIN/COMMIT/ROLLBACK）。 */
  exec(sql: string): unknown;
}
export interface TaskStateEvent {
  messageId: string; kind: typeof TASK_STATE_KIND; taskId: string; owner: string;
  revision: number; operation: string; payload: string; createdAt: string;
}
export class TaskStateOutbox {
  private readonly file: string;
  private readonly latest = new Map<string, TaskStateEvent>();
  constructor(root: string) {
    mkdirSync(root, { recursive: true });
    if (lstatSync(root).isSymbolicLink()) throw new ListingError('STORE_PATH_CHANGED');
    this.file = join(root, JOURNAL);
    if (!existsSync(this.file)) return;
    if (lstatSync(this.file).isSymbolicLink()) throw new ListingError('STORE_PATH_CHANGED');
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let event: TaskStateEvent;
      try { event = JSON.parse(line) as TaskStateEvent; } catch { throw new ListingError('TASK_OUTBOX_CORRUPT'); }
      this.remember(event);
    }
  }
  private key(owner: string, taskId: string): string { return `${owner}\u0000${taskId}`; }
  private remember(event: TaskStateEvent): void {
    const key = this.key(event.owner, event.taskId), current = this.latest.get(key);
    if (!current || event.revision > current.revision) this.latest.set(key, event);
  }
  /** Idempotent: the same (owner, taskId, revision) is journaled once. */
  append(event: TaskStateEvent): void {
    const current = this.latest.get(this.key(event.owner, event.taskId));
    if (current && current.revision >= event.revision) return;
    appendFileSync(this.file, `${JSON.stringify(event)}\n`);
    this.remember(event);
  }
  latestFor(owner: string, taskId: string): TaskStateEvent | undefined { return this.latest.get(this.key(owner, taskId)); }
  list(owner: string): TaskStateEvent[] {
    return [...this.latest.values()].filter((event) => event.owner === owner).sort((a, b) => (a.taskId < b.taskId ? -1 : 1));
  }
  /** Rebuild the cache from the journal without ever moving a cached row backwards. */
  hydrate(db: TaskStateCacheConnection): void {
    const upsert = 'INSERT INTO tasks(id,owner,revision,payload) VALUES($1,$2,$3,$4) ' +
      'ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, revision=excluded.revision, payload=excluded.payload ' +
      'WHERE excluded.revision > tasks.revision';
    const record = 'INSERT INTO task_events(task_id,owner,revision,operation,created_at) ' +
      'SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS (SELECT 1 FROM task_events WHERE task_id=$6 AND revision=$7)';
    db.exec('BEGIN');
    try {
      for (const event of this.latest.values()) {
        db.run(upsert, [event.taskId, event.owner, event.revision, event.payload]);
        db.run(record, [event.taskId, event.owner, event.revision, event.operation, event.createdAt, event.taskId, event.revision]);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
}
