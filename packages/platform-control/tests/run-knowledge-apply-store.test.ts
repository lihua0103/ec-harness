import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { knowledgeOfBinding, outboxDispatchExists, runApplyKnowledge } from '../src/run-knowledge-apply-store.js';
import type { RunKnowledgeBindingResult } from '../src/service.js';
import { PlatformStore } from '../src/store.js';

const now = '2026-01-01T00:00:10.000Z';

/** 一份绑定结果的固定形状；测试只改关心的字段。 */
const binding = (overrides: Partial<RunKnowledgeBindingResult> = {}): RunKnowledgeBindingResult => ({
  bindId: 'bind-1',
  bindDigest: 'sha256:bind-1',
  bindingEpoch: 3,
  snapshotDigest: 'sha256:snap-1',
  total: 2,
  issuedAt: now,
  validUntil: '2026-01-02T00:00:00.000Z',
  pluginId: 'plugin-1',
  projectId: 'proj-1',
  ...overrides,
});

/** 独立写连接：PlatformStore 负责建表，裸函数直接收这条连接。 */
const writable = (path: string): DatabaseSync => new DatabaseSync(path, { allowExtension: false });

/** 直接插一条最小 Run 行（只含被测函数读写的列），knowledge 由用例按需给。 */
const insertRun = (db: DatabaseSync, runId: string, state: string, revision: number, knowledge?: unknown): void => {
  const body = JSON.stringify({
    runId,
    snapshot: { state, revision },
    ...(knowledge === undefined ? {} : { knowledge }),
  });
  db.prepare(
    'INSERT INTO runs(run_id,app_id,app_version,release_digest,plan_digest,state,revision,input_digest,input_body,body,created_at,updated_at) ' +
      "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(runId, 'app-1', '1.0.0', 'rd', 'pd', state, revision, 'digest', '{}', body, now, now);
};

/** 派发消息入队（镜像 outboxEnqueue 的最小列）；runApplyKnowledge 经它补派发意图。 */
const enqueueDispatch = (db: DatabaseSync, runId: string): void => {
  db.prepare(
    'INSERT INTO outbox_messages(message_id,run_id,kind,state,attempts,next_attempt_at,created_at,updated_at) ' +
      "VALUES(?,?,'run.dispatch','PENDING',0,?,?,?)",
  ).run(`dispatch-${runId}`, runId, now, now, now);
};

/** 与 store 委托同构：事务里跑裸函数，绑定写回与派发消息同一事务落库。 */
const applyInTransaction = (db: DatabaseSync, runId: string, b: RunKnowledgeBindingResult) => {
  db.exec('BEGIN');
  try {
    const result = runApplyKnowledge(db, runId, b, now, () => enqueueDispatch(db, runId));
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
};

test('write-back stays decodable through the store read port (regression)', () => {
  const root = mkdtempSync(join(tmpdir(), 'apply-store-decode-'));
  const dbPath = join(root, 'control.sqlite');
  const store = new PlatformStore(dbPath);
  const db = writable(dbPath);
  try {
    const runId = 'run-decode';
    insertRun(db, runId, 'QUEUED', 0);
    assert.equal(applyInTransaction(db, runId, binding()), 'APPLIED');
    // 读口按记录体修订号与修订号列的一致性做完整性校验；写回后必须仍能读回。
    const run = store.runGet(runId);
    assert.ok(run, '写回后 store 读口不应抛 RUN_RECORD_CHANGED');
    assert.equal(run!.snapshot.revision, 1, '记录体修订号应等于写回后的修订号列');
    const row = db.prepare('SELECT body, revision FROM runs WHERE run_id=?').get(runId) as {
      body: string;
      revision: number;
    };
    assert.equal(JSON.parse(row.body).snapshot.revision, row.revision, '记录体与修订号列一致');
  } finally {
    db.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
const readBack = (db: DatabaseSync, runId: string) => {
  const row = db.prepare('SELECT body, revision FROM runs WHERE run_id=?').get(runId) as {
    body: string;
    revision: number;
  };
  const count = db.prepare('SELECT COUNT(*) AS count FROM outbox_messages WHERE run_id=?').get(runId) as {
    count: number;
  };
  return { body: JSON.parse(row.body) as Record<string, unknown>, revision: Number(row.revision), dispatches: Number(count.count) };
};

/** 临时库；PlatformStore 只负责建表。 */
function freshDb(): { dir: string; db: DatabaseSync; store: PlatformStore } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-run-knowledge-apply-store-'));
  const store = new PlatformStore(join(dir, 'control.sqlite'));
  return { dir, db: writable(join(dir, 'control.sqlite')), store };
}

test('APPLIED：绑定写进 body.knowledge、修订号加一、派发消息出现', () => {
  const { dir, db, store } = freshDb();
  try {
    insertRun(db, 'run-1', 'QUEUED', 0);
    assert.equal(applyInTransaction(db, 'run-1', binding()), 'APPLIED');
    const back = readBack(db, 'run-1');
    assert.equal(back.revision, 1);
    assert.equal(back.dispatches, 1);
    assert.deepEqual(outboxDispatchExists(db, 'run-1'), true);
    const knowledge = back.body.knowledge as Record<string, unknown>;
    assert.equal(knowledge.bindId, 'bind-1');
    assert.equal(knowledge.bindDigest, 'sha256:bind-1');
    assert.equal(knowledge.snapshotDigest, 'sha256:snap-1');
    assert.equal(knowledge.pluginId, 'plugin-1');
    assert.equal(knowledge.projectId, 'proj-1');
    assert.equal(knowledge.boundAt, now);
    assert.equal(knowledge.bindingEpoch, 3);
    assert.equal(knowledge.bindingMode, 'service');
    assert.deepEqual(knowledgeOfBinding(binding()), knowledge);
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SAME：重复投递不再写绑定，派发消息始终只有一条', () => {
  const { dir, db, store } = freshDb();
  try {
    insertRun(db, 'run-1', 'QUEUED', 0);
    assert.equal(applyInTransaction(db, 'run-1', binding()), 'APPLIED');
    assert.equal(applyInTransaction(db, 'run-1', binding()), 'SAME');
    const back = readBack(db, 'run-1');
    assert.equal(back.revision, 1);
    assert.equal(back.dispatches, 1);
    // 派发消息意外丢失时 SAME 会补入（幂等重建派发意图）。
    db.prepare('DELETE FROM outbox_messages WHERE run_id=?').run('run-1');
    assert.equal(applyInTransaction(db, 'run-1', binding()), 'SAME');
    assert.equal(readBack(db, 'run-1').dispatches, 1);
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CONFLICT：已有不同绑定时零写入', () => {
  const { dir, db, store } = freshDb();
  try {
    insertRun(db, 'run-1', 'QUEUED', 0);
    assert.equal(applyInTransaction(db, 'run-1', binding()), 'APPLIED');
    assert.equal(applyInTransaction(db, 'run-1', binding({ bindId: 'bind-2', bindDigest: 'sha256:bind-2' })), 'CONFLICT');
    const back = readBack(db, 'run-1');
    assert.equal(back.revision, 1);
    assert.equal(back.dispatches, 1);
    assert.equal((back.body.knowledge as Record<string, unknown>).bindId, 'bind-1');
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RUN_NOT_FOUND 与 RUN_NOT_QUEUED 均零写入', () => {
  const { dir, db, store } = freshDb();
  try {
    insertRun(db, 'run-1', 'DISPATCHED', 0);
    assert.equal(applyInTransaction(db, 'run-absent', binding()), 'RUN_NOT_FOUND');
    assert.equal(applyInTransaction(db, 'run-1', binding()), 'RUN_NOT_QUEUED');
    assert.equal(readBack(db, 'run-1').dispatches, 0);
    assert.deepEqual(outboxDispatchExists(db, 'run-1'), false);
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('并发改修订号：条件写不命中即 CONFLICT 且零覆盖', () => {
  const { dir, db, store } = freshDb();
  try {
    // 模拟写回瞬间行已被并发写者改走：任何 UPDATE 都被 RAISE(IGNORE) 吞掉，条件写零命中。
    db.exec("CREATE TRIGGER block_binding_apply BEFORE UPDATE ON runs WHEN NEW.run_id='run-cas' BEGIN SELECT RAISE(IGNORE); END");
    insertRun(db, 'run-cas', 'QUEUED', 0);
    assert.equal(applyInTransaction(db, 'run-cas', binding()), 'CONFLICT');
    const row = db.prepare('SELECT body, revision FROM runs WHERE run_id=?').get('run-cas') as {
      body: string;
      revision: number;
    };
    assert.equal(Number(row.revision), 0);
    assert.equal((JSON.parse(row.body) as Record<string, unknown>).knowledge, undefined);
    assert.deepEqual(outboxDispatchExists(db, 'run-cas'), false);
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('并发推进修订号后：不同绑定仍 CONFLICT，不覆盖既有绑定', () => {
  const { dir, db, store } = freshDb();
  try {
    insertRun(db, 'run-1', 'QUEUED', 0);
    assert.equal(applyInTransaction(db, 'run-1', binding()), 'APPLIED');
    // 模拟并发写者推进了修订号（行级 raw 更新，不动 knowledge）。
    db.prepare('UPDATE runs SET revision=revision+1 WHERE run_id=?').run('run-1');
    assert.equal(
      applyInTransaction(db, 'run-1', binding({ bindId: 'bind-2', bindDigest: 'sha256:bind-2' })),
      'CONFLICT',
    );
    const back = readBack(db, 'run-1');
    assert.equal(back.revision, 2);
    assert.equal((back.body.knowledge as Record<string, unknown>).bindId, 'bind-1');
    assert.equal(back.dispatches, 1);
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
