/** 工作草稿条件写合同测试：连隔离器本轮应用库的本例专属 schema，
 *  验证 draftPut 的修订号条件写：同一 (work_id,actor_id) 同修订并发只允许一胜，败者零写入返回 null。
 *  并发写者用独立 worker 线程里的一条真实连接模拟：先持行锁，commitDelayMs 后提交；
 *  期间主线程被同步桥阻塞也能让写者提交，复现 READ COMMITTED 下「比较通过后他人抢先提交」的竞态。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { PgConnection } from '../src/pg/pg-connection.js';
import { openFixtureSchemaUrl } from './pg-fixture.js';
import { draftGet, draftPut } from '../src/pg/store/work-crud.js';
import type { WorkDraftRecord } from '../src/store.js';

const NOW = '2026-01-01T00:00:00.000Z';
const PG_MODULE = createRequire(import.meta.url).resolve('pg');

let conn: PgConnection;
let racerConn: PgConnection;
let DB_URL: string;
let pgAvailable = true;

interface RacerMessage {
  stage: 'locked' | 'committed' | 'error';
  message?: string;
}

const RACER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { Client } = require(workerData.pgModule);
let client;
(async () => {
  client = new Client({ connectionString: workerData.connectionString });
  await client.connect();
  await client.query('BEGIN');
  await client.query(workerData.sql, workerData.params);
  parentPort.postMessage({ stage: 'locked' });
  await new Promise((resolve) => setTimeout(resolve, workerData.commitDelayMs));
  await client.query('COMMIT');
  await client.end();
  parentPort.postMessage({ stage: 'committed' });
})().catch(async (error) => {
  try { await client.end(); } catch { /* 已断开 */ }
  parentPort.postMessage({ stage: 'error', message: String(error && error.message) });
});
`;

/** 独立线程里的并发写者：执行与 draftPut 同形的一行写并持锁，延迟后提交。
 *  它持锁期间同步执行 action()（主线程会阻塞到写者提交、条件写完成 WHERE 复判），
 *  返回 action 结果与写者最终结果。 */
async function raceWithDelayedWrite(
  action: () => WorkDraftRecord | null,
  options: { sql: string; params: unknown[]; commitDelayMs?: number },
): Promise<{ raced: WorkDraftRecord | null; writer: RacerMessage }> {
  const worker = new Worker(RACER_SOURCE, {
    eval: true,
    workerData: { pgModule: PG_MODULE, connectionString: DB_URL, commitDelayMs: 400, ...options },
  });
  const nextMessage = (): Promise<RacerMessage> => new Promise((resolve, reject) => {
    const cleanup = (): void => {
      worker.off('message', onMessage);
      worker.off('error', onError);
      worker.off('exit', onExit);
    };
    const onMessage = (message: RacerMessage): void => { cleanup(); resolve(message); };
    const onError = (error: Error): void => { cleanup(); reject(error); };
    const onExit = (): void => { cleanup(); reject(new Error('racer worker 提前退出')); };
    worker.once('message', onMessage);
    worker.once('error', onError);
    worker.once('exit', onExit);
  });
  try {
    const locked = await nextMessage();
    if (locked.stage !== 'locked') return { raced: null, writer: locked };
    const raced = action();
    const writer = await nextMessage();
    return { raced, writer };
  } finally {
    await worker.terminate();
  }
}

before(() => {
  try {
    DB_URL = openFixtureSchemaUrl(undefined, 'draftcas');
    conn = new PgConnection(DB_URL);
    racerConn = new PgConnection(DB_URL);
  } catch {
    pgAvailable = false;
  }
});

after(() => {
  conn?.close();
  racerConn?.close();
});

test('① 修订不符返回 null 且零写入', (t) => {
  if (!pgAvailable) return t.skip('本机 PostgreSQL 不可达，跳过草稿条件写测试');
  assert.equal(draftPut(conn, 'w-c1', 'alice', '行不存在而预期修订为 5', 5), null);
  assert.deepEqual(draftGet(conn, 'w-c1', 'alice'), { text: '', revision: 0, updatedAt: '' });
  assert.equal(draftPut(conn, 'w-c1', 'alice', '首写', 0)!.revision, 1);
  assert.equal(draftPut(conn, 'w-c1', 'alice', '过期写入', 0), null);
  const after = draftGet(conn, 'w-c1', 'alice');
  assert.equal(after.revision, 1);
  assert.equal(after.text, '首写');
});

test('② 存量行同修订并发写恰一次成功，修订只进一格', async (t) => {
  if (!pgAvailable) return t.skip('本机 PostgreSQL 不可达，跳过草稿条件写测试');
  assert.equal(draftPut(conn, 'w-c2', 'alice', '基线', 0)!.revision, 1);
  const { raced, writer } = await raceWithDelayedWrite(
    () => draftPut(racerConn, 'w-c2', 'alice', '竞态写入', 1),
    {
      sql: 'UPDATE work_drafts SET text=$1,revision=$2,updated_at=$3 WHERE work_id=$4 AND actor_id=$5',
      params: ['并发写入', 2, NOW, 'w-c2', 'alice'],
    },
  );
  assert.equal(writer.stage, 'committed');
  assert.equal(raced, null);
  const after = draftGet(conn, 'w-c2', 'alice');
  assert.equal(after.revision, 2);
  assert.equal(after.text, '并发写入');
});

test('③ 两并发首写恰一胜', async (t) => {
  if (!pgAvailable) return t.skip('本机 PostgreSQL 不可达，跳过草稿条件写测试');
  const { raced, writer } = await raceWithDelayedWrite(
    () => draftPut(racerConn, 'w-c3', 'alice', '竞态首写', 0),
    {
      sql: 'INSERT INTO work_drafts(work_id,actor_id,text,revision,updated_at) VALUES($1,$2,$3,$4,$5)',
      params: ['w-c3', 'alice', '并发首写', 1, NOW],
    },
  );
  assert.equal(writer.stage, 'committed');
  assert.equal(raced, null);
  const after = draftGet(conn, 'w-c3', 'alice');
  assert.equal(after.revision, 1);
  assert.equal(after.text, '并发首写');
});

test('④ 成功路径修订递增且回读一致', (t) => {
  if (!pgAvailable) return t.skip('本机 PostgreSQL 不可达，跳过草稿条件写测试');
  const first = draftPut(conn, 'w-c4', 'bob', '第一版', 0);
  assert.deepEqual(first, { text: '第一版', revision: 1, updatedAt: first!.updatedAt });
  const second = draftPut(conn, 'w-c4', 'bob', '第二版', 1);
  assert.equal(second!.revision, 2);
  assert.equal(second!.text, '第二版');
  const after = draftGet(conn, 'w-c4', 'bob');
  assert.equal(after.revision, 2);
  assert.equal(after.text, '第二版');
  assert.equal(after.updatedAt, second!.updatedAt);
});
