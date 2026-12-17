import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyTaskStateSchema } from '../src/task-state/task-state-schema.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  ingestTaskOutboxFile,
  ingestTaskOutboxLines,
  ingestTaskStateEvent,
  latestTaskState,
  taskStateEvents,
  type TaskStateEvent,
} from '../src/task-state/task-state-ingest.js';

/** 内存连接 + 建表；测试自建库，不依赖 PlatformStore。 */
const freshDb = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  applyTaskStateSchema(db);
  return db;
};

/** 与插件 task-outbox.ts 的 messageId 生成规则一致。 */
const event = (owner: string, taskId: string, revision: number, overrides: Partial<TaskStateEvent> = {}): TaskStateEvent => ({
  messageId: `task.state:${owner}:${taskId}:${revision}`,
  kind: 'task.state',
  taskId,
  owner,
  revision,
  operation: 'upsert',
  payload: JSON.stringify({ revision, status: 'running' }),
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

test('single event ingests and is readable from both event stream and projection', (t) => {
  const db = freshDb(t);
  assert.equal(ingestTaskStateEvent(db, event('owner-a', 'task-1', 1)), 'inserted');
  const latest = latestTaskState(db, 'owner-a', 'task-1');
  assert.equal(latest?.revision, 1);
  assert.deepEqual(taskStateEvents(db, 'owner-a', 'task-1').map((row) => row.revision), [1]);
  closeFixtureDb(db);
});

test('the same messageId is ingested once', (t) => {
  const db = freshDb(t);
  const one = event('owner-a', 'task-1', 1);
  assert.equal(ingestTaskStateEvent(db, one), 'inserted');
  assert.equal(ingestTaskStateEvent(db, one), 'duplicate');
  assert.equal(taskStateEvents(db, 'owner-a', 'task-1').length, 1);
  closeFixtureDb(db);
});

test('a newer revision advances the projection', (t) => {
  const db = freshDb(t);
  ingestTaskStateEvent(db, event('owner-a', 'task-1', 1, { payload: '{"v":1}' }));
  ingestTaskStateEvent(db, event('owner-a', 'task-1', 2, { payload: '{"v":2}' }));
  const latest = latestTaskState(db, 'owner-a', 'task-1');
  assert.equal(latest?.revision, 2);
  assert.equal(latest?.payload, '{"v":2}');
  closeFixtureDb(db);
});

test('an older revision never moves the projection backwards', (t) => {
  const db = freshDb(t);
  ingestTaskStateEvent(db, event('owner-a', 'task-1', 5, { payload: '{"v":5}' }));
  // 回放旧事件（不同 messageId，因此事件流照常落库）
  assert.equal(ingestTaskStateEvent(db, event('owner-a', 'task-1', 2, { payload: '{"v":2}' })), 'inserted');
  const latest = latestTaskState(db, 'owner-a', 'task-1');
  assert.equal(latest?.revision, 5);
  assert.equal(latest?.payload, '{"v":5}');
  assert.deepEqual(taskStateEvents(db, 'owner-a', 'task-1').map((row) => row.revision), [2, 5]);
  closeFixtureDb(db);
});

test('owners are isolated from each other', (t) => {
  const db = freshDb(t);
  ingestTaskStateEvent(db, event('owner-a', 'task-1', 3, { payload: '{"who":"a"}' }));
  ingestTaskStateEvent(db, event('owner-b', 'task-1', 1, { payload: '{"who":"b"}' }));
  assert.equal(latestTaskState(db, 'owner-a', 'task-1')?.payload, '{"who":"a"}');
  assert.equal(latestTaskState(db, 'owner-b', 'task-1')?.payload, '{"who":"b"}');
  assert.equal(taskStateEvents(db, 'owner-b', 'task-1').length, 1);
  closeFixtureDb(db);
});

test('a jsonl file is ingested end to end', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-task-state-'));
  const db = freshDb(t);
  try {
    const file = join(dir, 'task-outbox.jsonl');
    const lines = [event('owner-a', 'task-1', 1), event('owner-a', 'task-1', 2), event('owner-a', 'task-2', 1)];
    writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
    const result = ingestTaskOutboxFile(db, file);
    assert.equal(result.inserted, 3);
    assert.deepEqual(result.skipped, []);
    assert.equal(latestTaskState(db, 'owner-a', 'task-1')?.revision, 2);
    // 重放同一文件不重复落库
    assert.equal(ingestTaskOutboxFile(db, file).inserted, 0);
    assert.equal(taskStateEvents(db, 'owner-a', 'task-1').length, 2);
  } finally {
    closeFixtureDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('illegal lines are skipped and reported with their line numbers', (t) => {
  const db = freshDb(t);
  const good = event('owner-a', 'task-1', 1);
  const result = ingestTaskOutboxLines(db, [
    JSON.stringify(good),
    '{not json',
    JSON.stringify({ ...event('owner-a', 'task-2', 1), kind: 'run.dispatch' }),
    JSON.stringify({ ...event('owner-a', 'task-3', 1), revision: 'one' }),
    '',
  ]);
  assert.equal(result.inserted, 1);
  assert.deepEqual(result.skipped, [
    { line: 2, reason: 'invalid json' },
    { line: 3, reason: 'kind' },
    { line: 4, reason: 'revision' },
  ]);
  assert.equal(latestTaskState(db, 'owner-a', 'task-2'), undefined);
  closeFixtureDb(db);
});
