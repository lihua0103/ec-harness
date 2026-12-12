/** PostgreSQL 版 run/input 域（第三批 7 个函数）合同测试：连真实 PostgreSQL，
 *  临时库名带随机后缀，用例前建库并应用 pg/control-schema.sql，跑完删库。
 *  inputNextSequence 并发用两个子进程（各自一条连接）制造真并发。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  activeRunForDirectory, runUpdate, runSetDispatchedThrough,
  inputs, inputNextSequence, inputMark, runEvents,
} from '../src/pg/store/run-artifacts.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = `ecpgrin_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

const NOW = '2026-01-01T00:00:00.000Z';
const BARRIER = { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false };

let conn: PgConnection;
let tmp: string;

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

const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const runChild = (scriptPath: string): Promise<{ stdout: string; code: number | null }> =>
  new Promise((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', scriptPath], { cwd: process.cwd() }, (error, stdout) => {
      resolve({ stdout: String(stdout).trim(), code: error ? ((error.code as number) ?? 1) : 0 });
    });
  });

interface SeedRunOptions {
  runId: string;
  state?: string;
  revision?: number;
  directory?: string;
  reconciledAt?: string;
}

const seedRun = (options: SeedRunOptions): void => {
  const revision = options.revision ?? 1;
  const state = options.state ?? 'QUEUED';
  const body: Record<string, unknown> = {
    runId: options.runId,
    workId: null,
    appId: 'app-1',
    appVersion: '1.0.0',
    releaseDigest: 'digest',
    planDigest: 'plan',
    inputDigest: 'input',
    input: { goal: options.runId },
    model: null,
    dispatchedThrough: null,
    result: null,
    snapshot: { runId: options.runId, state, revision, cancelRequested: false, fencingToken: 0, barrier: BARRIER },
    createdAt: NOW,
    updatedAt: NOW,
  };
  if (options.directory !== undefined) {
    body.workspace = {
      workspaceId: `ws-${options.runId}`,
      projectId: 'proj-1',
      name: 'ws',
      directory: options.directory,
      revision: 1,
      createdBy: 'op',
      createdAt: NOW,
      updatedAt: NOW,
    };
  }
  if (options.reconciledAt !== undefined) body.reconciledAt = options.reconciledAt;
  conn
    .prepare(
      `INSERT INTO runs(run_id,work_id,idempotency_key,dispatched_through,result_body,app_id,app_version,release_digest,plan_digest,state,revision,input_digest,input_body,body,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      options.runId, null, null, null, null, 'app-1', '1.0.0', 'digest', 'plan', state, revision,
      'input', JSON.stringify({ goal: options.runId }), JSON.stringify(body), NOW, NOW,
    );
};

const seedInput = (runId: string, commitId: string, sequence: number, state = 'PENDING'): void => {
  conn
    .prepare('INSERT INTO run_inputs(commit_id,run_id,sequence,content_digest,body,state,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(commitId, runId, sequence, `digest-${commitId}`, JSON.stringify({ text: commitId }), state, NOW);
};

before(() => {
  resetDatabase();
  conn = new PgConnection(DB_URL);
  tmp = mkdtempSync(join(tmpdir(), 'ecpgrin-'));
});

after(() => {
  conn?.close();
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } finally {
    admin.close();
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test('① activeRunForDirectory：同目录取未结算的非终态 Run；终态/已结算/他目录不命中', () => {
  seedRun({ runId: 'ard-1', state: 'RUNNING', directory: '/w/a' });
  seedRun({ runId: 'ard-2', state: 'RUNNING', directory: '/w/a', reconciledAt: NOW });
  seedRun({ runId: 'ard-3', state: 'SUCCEEDED', directory: '/w/a' });
  seedRun({ runId: 'ard-4', state: 'QUEUED', directory: '/w/b' });
  assert.equal(activeRunForDirectory(conn, '/w/a')?.runId, 'ard-1');
  assert.equal(activeRunForDirectory(conn, '/w/b')?.runId, 'ard-4');
  assert.equal(activeRunForDirectory(conn, '/w/none'), undefined);
});

test('② runUpdate：CAS 推进 revision + 写 body + 追加 run_events；旧 revision / 缺行抛错', () => {
  seedRun({ runId: 'ru-1' });
  const snapshot = {
    runId: 'ru-1', state: 'RUNNING' as const, revision: 2, cancelRequested: false, fencingToken: 0, barrier: BARRIER,
  };
  const next = runUpdate(conn, snapshot, 1, { type: 'started' }, 'op');
  assert.equal(next.snapshot.revision, 2);
  assert.equal(next.snapshot.state, 'RUNNING');
  const row = conn.prepare('SELECT state, revision, body FROM runs WHERE run_id=?').get('ru-1') as {
    state: string; revision: string; body: string;
  };
  assert.equal(row.state, 'RUNNING');
  assert.equal(Number(row.revision), 2);
  assert.equal(JSON.parse(row.body).snapshot.revision, 2);
  const events = conn.prepare('SELECT * FROM run_events WHERE run_id=?').all('ru-1') as Array<Record<string, unknown>>;
  assert.equal(events.length, 1);
  assert.equal(Number(events[0].revision), 2);
  assert.deepEqual(JSON.parse(String(events[0].event)), { type: 'started' });
  assert.equal(events[0].actor, 'op');
  assert.throws(
    () => runUpdate(conn, { ...snapshot, revision: 3 }, 1, { type: 'started' }, 'op'),
    /RUN_REVISION_STALE/,
  );
  assert.throws(
    () => runUpdate(conn, { ...snapshot, runId: 'ru-missing' }, 1, { type: 'started' }, 'op'),
    /RUN_NOT_FOUND/,
  );
});

test('③ runSetDispatchedThrough：水位前进写列；Run 不存在抛 RUN_NOT_FOUND', () => {
  seedRun({ runId: 'ds-1' });
  runSetDispatchedThrough(conn, 'ds-1', 5);
  const first = conn.prepare('SELECT dispatched_through FROM runs WHERE run_id=?').get('ds-1') as {
    dispatched_through: string;
  };
  assert.equal(Number(first.dispatched_through), 5);
  runSetDispatchedThrough(conn, 'ds-1', 7);
  const second = conn.prepare('SELECT dispatched_through FROM runs WHERE run_id=?').get('ds-1') as {
    dispatched_through: string;
  };
  assert.equal(Number(second.dispatched_through), 7);
  assert.throws(() => runSetDispatchedThrough(conn, 'ds-missing', 1), /RUN_NOT_FOUND/);
});

test('④ inputs：按 sequence 升序分页，total 与 sequence 为 number，body 反序列化', () => {
  seedInput('in-1', 'c1', 1);
  seedInput('in-1', 'c2', 2);
  seedInput('in-1', 'c3', 3);
  const page = inputs(conn, 'in-1', 1, 1);
  assert.equal(page.total, 3);
  assert.equal(typeof page.total, 'number');
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].commitId, 'c2');
  assert.equal(page.items[0].sequence, 2);
  assert.equal(typeof page.items[0].sequence, 'number');
  assert.deepEqual(page.items[0].body, { text: 'c2' });
  assert.equal(page.items[0].state, 'PENDING');
  assert.deepEqual(inputs(conn, 'in-empty', 0, 10), { total: 0, items: [] });
});

test('⑤ inputNextSequence：空 Run 返回 1，已有 sequence 1 时返回 2', () => {
  assert.equal(inputNextSequence(conn, 'ix-1'), 1);
  seedInput('ix-1', 'ix-c1', 1);
  assert.equal(inputNextSequence(conn, 'ix-1'), 2);
});

test('⑥ inputMark：命中 1 行改状态；缺行抛 RUN_INPUT_NOT_FOUND', () => {
  seedInput('im-1', 'im-c1', 1, 'PENDING');
  inputMark(conn, 'im-1', 'im-c1', 'CONSUMED');
  const row = conn.prepare('SELECT state FROM run_inputs WHERE run_id=? AND commit_id=?').get('im-1', 'im-c1') as {
    state: string;
  };
  assert.equal(row.state, 'CONSUMED');
  assert.throws(() => inputMark(conn, 'im-1', 'c-missing', 'CONSUMED'), /RUN_INPUT_NOT_FOUND/);
});

test('⑦ runEvents：按 sequence 降序分页，total 正确', () => {
  const insert = conn.prepare('INSERT INTO run_events(run_id,revision,event,actor,created_at) VALUES(?,?,?,?,?)');
  insert.run('ev-1', 1, '{"n":1}', 'op', NOW);
  insert.run('ev-1', 2, '{"n":2}', 'op', NOW);
  insert.run('ev-1', 3, '{"n":3}', 'op', NOW);
  const page = runEvents(conn, 'ev-1', 0, 2);
  assert.equal(page.total, 3);
  assert.equal(typeof page.total, 'number');
  // sequence 是 identity 全局列，这里只校验本 Run 内的降序关系。
  assert.deepEqual(page.items.map((item) => item.revision), [3, 2]);
  assert.equal(typeof page.items[0].sequence, 'number');
  assert.ok(page.items[0].sequence > page.items[1].sequence);
  assert.deepEqual(page.items[0].event, { n: 3 });
  assert.deepEqual(runEvents(conn, 'ev-1', 2, 2).items.map((item) => item.revision), [1]);
});

test('⑧ runSetDispatchedThrough：回退被忽略（5 → 3 仍为 5）', () => {
  seedRun({ runId: 'ds-rb' });
  runSetDispatchedThrough(conn, 'ds-rb', 5);
  runSetDispatchedThrough(conn, 'ds-rb', 3);
  const row = conn.prepare('SELECT dispatched_through FROM runs WHERE run_id=?').get('ds-rb') as {
    dispatched_through: string;
  };
  assert.equal(Number(row.dispatched_through), 5);
});

test('⑨ inputNextSequence 并发：两个事务同时取号，得到互不相同的 1、2 且都写入成功', async () => {
  seedRun({ runId: 'run-race' });
  const script = join(tmp, 'next-seq.mjs');
  const go = join(tmp, 'go');
  writeFileSync(script, `
import { existsSync } from 'node:fs';
import { PgConnection } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/pg/pg-connection.js')).href)};
import { inputNextSequence } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/pg/store/run-artifacts.js')).href)};
const conn = new PgConnection(${JSON.stringify(DB_URL)});
while (!existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
try {
  const sequence = conn.transaction(() => {
    const value = inputNextSequence(conn, 'run-race');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    conn.prepare('INSERT INTO run_inputs(commit_id,run_id,sequence,content_digest,body,state,created_at) VALUES(?,?,?,?,?,?,?)')
      .run('c-' + process.pid, 'run-race', value, 'digest', '{}', 'PENDING', ${JSON.stringify(NOW)});
    return value;
  });
  process.stdout.write('OK:' + sequence);
} catch (error) {
  process.stdout.write('ERR:' + String(error?.code ?? error?.message));
} finally {
  conn.close();
}
`);
  const runs = [runChild(script), runChild(script)];
  sleepSync(400);
  writeFileSync(go, 'go');
  const results = await Promise.all(runs);
  assert.deepEqual(results.map((result) => result.code), [0, 0]);
  const oks = results.filter((result) => result.stdout.startsWith('OK:'));
  assert.equal(oks.length, 2, `两个事务都应成功，实测 ${JSON.stringify(results.map((result) => result.stdout))}`);
  const sequences = oks.map((result) => Number(result.stdout.slice(3))).sort((left, right) => left - right);
  assert.deepEqual(sequences, [1, 2]);
  const rows = conn.prepare("SELECT sequence FROM run_inputs WHERE run_id='run-race' ORDER BY sequence").all() as Array<{
    sequence: string;
  }>;
  assert.deepEqual(rows.map((row) => Number(row.sequence)), [1, 2]);
});
