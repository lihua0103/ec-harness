/** PostgreSQL 版「运行/工件/发现项」方法（第二批）合同测试：连真实 PostgreSQL（测试库 ecpgrun_test），
 *  每个用例前重建库并应用 control-schema.sql。只覆盖本批 16 个函数。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  artifacts, artifactInsert, artifactCount,
  findings, findingsReplace,
  clinicalJudgmentsGet, clinicalJudgmentsReplace,
  insertReadReceipt, readReceipts,
  runList, runQuery, runCounts, runCountForProjectDay,
  runSetResult, runMarkReconciled, runEventsAfter,
} from '../src/pg/store/run-artifacts.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpgrun_test';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

const NOW = '2026-01-01T00:00:00.000Z';
const BARRIER = { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false };

let conn: PgConnection;

const resetDatabase = (): void => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  const fresh = new PgConnection(DB_URL);
  try {
    fresh.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    fresh.close();
  }
};

interface SeedRunOptions {
  runId: string;
  appId?: string;
  workId?: string | null;
  state?: string;
  createdAt?: string;
  updatedAt?: string;
  goal?: string;
}

const seedRun = (options: SeedRunOptions): void => {
  const runId = options.runId;
  const appId = options.appId ?? 'app-1';
  const state = options.state ?? 'QUEUED';
  const createdAt = options.createdAt ?? NOW;
  const updatedAt = options.updatedAt ?? NOW;
  const body = {
    runId,
    workId: options.workId ?? null,
    appId,
    appVersion: '1.0.0',
    releaseDigest: 'digest',
    planDigest: 'plan',
    inputDigest: 'input',
    input: { goal: options.goal ?? runId },
    model: null,
    dispatchedThrough: null,
    result: null,
    snapshot: { runId, state, revision: 1, cancelRequested: false, fencingToken: 0, barrier: BARRIER },
    createdAt,
    updatedAt,
  };
  conn
    .prepare(
      `INSERT INTO runs(run_id,work_id,idempotency_key,dispatched_through,result_body,app_id,app_version,release_digest,plan_digest,state,revision,input_digest,input_body,body,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      runId,
      options.workId ?? null,
      null,
      null,
      null,
      appId,
      '1.0.0',
      'digest',
      'plan',
      state,
      1,
      'input',
      JSON.stringify({ goal: options.goal ?? runId }),
      JSON.stringify(body),
      createdAt,
      updatedAt,
    );
};

const seedWork = (workId: string, projectId: string): void => {
  const body = { workId, projectId, appId: 'app-1', state: 'ACTIVE' };
  conn
    .prepare(
      `INSERT INTO works(work_id,project_id,app_id,app_version,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
    )
    .run(workId, projectId, 'app-1', '1.0.0', 'ACTIVE', JSON.stringify(body), NOW, NOW);
};

before(() => {
  resetDatabase();
  conn = new PgConnection(DB_URL);
});

after(() => {
  conn?.close();
});

test('① artifactInsert + artifacts + artifactCount：写入、按 name 排序回读、可空列省略', () => {
  artifactInsert(conn, 'run-a', { name: 'b.txt', digest: 'd2', bytes: 20, createdAt: NOW });
  artifactInsert(conn, 'run-a', { name: 'a.txt', digest: 'd1', bytes: 10, mediaType: 'text/plain', createdAt: NOW });
  const rows = artifacts(conn, 'run-a');
  assert.deepEqual(rows.map((row) => row.name), ['a.txt', 'b.txt']);
  assert.equal(rows[0].bytes, 10);
  assert.equal(rows[0].mediaType, 'text/plain');
  assert.equal('mediaType' in rows[1], false);
  assert.equal(artifactCount(conn), 2);
});

test('② findingsReplace 替换语义：旧行被删、新行写入，同一事务内可见', () => {
  findingsReplace(conn, 'run-f', [
    { key: 'k1', kind: 'risk', severity: 'warning', summary: 'old' },
    { key: 'k2', kind: 'risk' },
  ]);
  assert.equal(findings(conn, 'run-f').length, 2);
  findingsReplace(conn, 'run-f', [
    { key: 'k1', kind: 'risk', summary: 'new', fields: { a: 1 }, evidenceRefs: ['e1'] },
  ]);
  const after = findings(conn, 'run-f');
  assert.equal(after.length, 1);
  assert.equal(after[0].summary, 'new');
  assert.deepEqual(after[0].fields, { a: 1 });
  assert.deepEqual(after[0].evidenceRefs, ['e1']);
});

test('③ findingsReplace 删掉 no-longer-present 的 finding_answers 行；缺表时跳过', () => {
  conn.exec(`CREATE TABLE IF NOT EXISTS finding_answers(
    run_id TEXT NOT NULL, finding_key TEXT NOT NULL, sequence BIGINT NOT NULL,
    answer TEXT NOT NULL, answered_by TEXT NOT NULL, answered_at TEXT NOT NULL,
    PRIMARY KEY(run_id, finding_key, sequence))`);
  findingsReplace(conn, 'run-g', [{ key: 'keep', kind: 'risk' }, { key: 'drop', kind: 'risk' }]);
  conn.prepare('INSERT INTO finding_answers(run_id,finding_key,sequence,answer,answered_by,answered_at) VALUES(?,?,?,?,?,?)')
    .run('run-g', 'keep', 1, '"a"', 'op', NOW);
  conn.prepare('INSERT INTO finding_answers(run_id,finding_key,sequence,answer,answered_by,answered_at) VALUES(?,?,?,?,?,?)')
    .run('run-g', 'drop', 1, '"b"', 'op', NOW);
  findingsReplace(conn, 'run-g', [{ key: 'keep', kind: 'risk' }]);
  const answers = conn.prepare('SELECT finding_key FROM finding_answers WHERE run_id=?').all('run-g') as Array<{ finding_key: string }>;
  assert.deepEqual(answers.map((row) => row.finding_key), ['keep']);
});

test('④ clinicalJudgmentsReplace 覆盖写 + clinicalJudgmentsGet 回读', () => {
  clinicalJudgmentsReplace(conn, 'run-j', { verdict: 'first' });
  clinicalJudgmentsReplace(conn, 'run-j', { verdict: 'second' });
  assert.deepEqual(clinicalJudgmentsGet(conn, 'run-j'), { verdict: 'second' });
  assert.equal(clinicalJudgmentsGet(conn, 'run-j-missing'), undefined);
});

test('⑤ insertReadReceipt 幂等去重 + readReceipts 回执', () => {
  const receipt = { runId: 'run-r', tool: 'read', logicalName: 'n', contentDigest: 'digest', at: NOW };
  assert.equal(insertReadReceipt(conn, receipt), true);
  assert.equal(insertReadReceipt(conn, receipt), false);
  const rows = readReceipts(conn, 'run-r');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].logicalName, 'n');
});

test('⑥ runList：appId 过滤 + total 为 number', () => {
  seedRun({ runId: 'rl-1', appId: 'chat', updatedAt: '2026-01-02T00:00:00.000Z' });
  seedRun({ runId: 'rl-2', appId: 'chat', updatedAt: '2026-01-01T00:00:00.000Z' });
  seedRun({ runId: 'rl-3', appId: 'other' });
  const page = runList(conn, 'chat', 0, 10);
  assert.equal(page.total, 2);
  assert.equal(typeof page.total, 'number');
  assert.deepEqual(page.items.map((item) => item.runId), ['rl-1', 'rl-2']);
  assert.equal(runList(conn, 'chat', 0, 10, []).total, 0);
});

test('⑦ runList：projectIds 过滤经 works 子查询', () => {
  seedWork('w-p1', 'proj-1');
  seedRun({ runId: 'rp-1', workId: 'w-p1' });
  seedRun({ runId: 'rp-2', workId: null });
  const page = runList(conn, undefined, 0, 10, ['proj-1']);
  assert.deepEqual(page.items.map((item) => item.runId), ['rp-1']);
});

test('⑧ runQuery：q 走 jsonb goal 过滤 + keyset cursor', () => {
  seedRun({ runId: 'rq-1', goal: 'alpha', updatedAt: '2026-02-03T00:00:00.000Z' });
  seedRun({ runId: 'rq-2', goal: 'beta', updatedAt: '2026-02-02T00:00:00.000Z' });
  seedRun({ runId: 'rq-3', goal: 'alpha', updatedAt: '2026-02-01T00:00:00.000Z' });
  const match = runQuery(conn, { q: 'alpha' }, null, 10);
  assert.deepEqual(match.items.map((item) => item.runId), ['rq-1', 'rq-3']);
  const first = runQuery(conn, {}, null, 1);
  assert.equal(first.items.length, 1);
  assert.ok(first.nextCursor !== null);
  const second = runQuery(conn, {}, first.nextCursor, 100);
  assert.equal(second.nextCursor, null);
  assert.equal(second.items.length >= 1, true);
  assert.throws(() => runQuery(conn, {}, 'not-a-cursor', 1), (error: Error) => (error as Error & { code?: string }).code === 'RUN_PAGE_INVALID');
});

test('⑨ runCounts：按 state 聚合且值为 number', () => {
  seedRun({ runId: 'rc-1', state: 'QUEUED' });
  seedRun({ runId: 'rc-2', state: 'SUCCEEDED' });
  seedRun({ runId: 'rc-3', state: 'SUCCEEDED' });
  const counts = runCounts(conn);
  assert.equal(counts.SUCCEEDED, 2);
  assert.equal(typeof counts.SUCCEEDED, 'number');
  assert.equal(counts.QUEUED >= 1, true);
});

test('⑩ runCountForProjectDay：project + created_at 前缀过滤', () => {
  seedWork('w-day', 'proj-day');
  seedRun({ runId: 'rd-1', workId: 'w-day', state: 'SUCCEEDED', createdAt: '2026-03-05T01:00:00.000Z' });
  seedRun({ runId: 'rd-2', workId: 'w-day', state: 'SUCCEEDED', createdAt: '2026-03-05T09:00:00.000Z' });
  seedRun({ runId: 'rd-3', workId: 'w-day', state: 'SUCCEEDED', createdAt: '2026-03-06T00:00:00.000Z' });
  assert.equal(runCountForProjectDay(conn, 'proj-day', '2026-03-05'), 2);
  assert.equal(typeof runCountForProjectDay(conn, 'proj-day', '2026-03-05'), 'number');
});

test('⑪ runSetResult：写 result_body 并刷新 updated_at；不存在抛 RUN_NOT_FOUND', () => {
  seedRun({ runId: 'rs-1' });
  runSetResult(conn, 'rs-1', { finalResponse: 'done', at: NOW });
  const stored = conn.prepare('SELECT result_body FROM runs WHERE run_id=?').get('rs-1') as { result_body: string };
  assert.deepEqual(JSON.parse(stored.result_body), { finalResponse: 'done', at: NOW });
  assert.throws(() => runSetResult(conn, 'rs-missing', null), /RUN_NOT_FOUND/);
});

test('⑫ runMarkReconciled：写 reconciledAt + updatedAt；不存在抛 RUN_NOT_FOUND', () => {
  seedRun({ runId: 'rm-1' });
  runMarkReconciled(conn, 'rm-1', '2026-04-01T00:00:00.000Z');
  const row = conn.prepare('SELECT body, updated_at FROM runs WHERE run_id=?').get('rm-1') as { body: string; updated_at: string };
  assert.equal(JSON.parse(row.body).reconciledAt, '2026-04-01T00:00:00.000Z');
  assert.equal(row.updated_at, '2026-04-01T00:00:00.000Z');
  assert.throws(() => runMarkReconciled(conn, 'rm-missing', NOW), /RUN_NOT_FOUND/);
});

test('⑬ runEventsAfter：按 sequence 升序截断', () => {
  const insert = conn.prepare('INSERT INTO run_events(run_id,revision,event,actor,created_at) VALUES(?,?,?,?,?)');
  insert.run('re-1', 1, '{"n":1}', 'op', NOW);
  insert.run('re-1', 2, '{"n":2}', 'op', NOW);
  insert.run('re-1', 3, '{"n":3}', 'op', NOW);
  const all = runEventsAfter(conn, 're-1', 0, 10);
  assert.deepEqual(all.map((row) => row.revision), [1, 2, 3]);
  assert.equal(typeof all[0].sequence, 'number');
  const rest = runEventsAfter(conn, 're-1', all[0].sequence, 10);
  assert.deepEqual(rest.map((row) => row.revision), [2, 3]);
});
