/** pg/store 队形步骤领取/释放与尝试列表 3 个方法的 PostgreSQL 合同测试：
 *  连真实 PostgreSQL 临时库（fst_<随机>），用例前建库并应用 pg/control-schema.sql，结束后删库。
 *  覆盖 src/pg/store/formation-steps.ts 新增的 3 个方法。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  formationAttemptList, formationStepClaim, formationStepRelease,
} from '../src/pg/store/formation-steps.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = `fst_${randomBytes(4).toString('hex')}`;

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);
const NOW = '2026-01-01T00:00:00.000Z';

let conn: PgConnection;

/** 插一行步骤；只给必填列，其余用 schema 默认值。 */
const insertStep = (formationId: string, stepId: string): void => {
  conn.prepare(
    `INSERT INTO formation_steps(formation_id,step_id,role_id,kind,depends_on,position,state,attempts,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  ).run(formationId, stepId, 'role-1', 'TASK', '[]', 1, 'PENDING', 0, NOW);
};

const insertAttempt = (
  formationId: string,
  stepId: string,
  attempt: number,
  runId: string,
  outcome: string | null,
  settledAt: string | null = null,
): void => {
  conn.prepare(
    `INSERT INTO formation_step_attempts(formation_id,step_id,attempt,run_id,outcome,claimed_at,settled_at)
     VALUES(?,?,?,?,?,?,?)`,
  ).run(formationId, stepId, attempt, runId, outcome, NOW, settledAt);
};

const stepRow = (formationId: string, stepId: string): { state: unknown; active_run_id: unknown; attempts: unknown } =>
  conn
    .prepare('SELECT state, active_run_id, attempts FROM formation_steps WHERE formation_id=? AND step_id=?')
    .get(formationId, stepId) as { state: unknown; active_run_id: unknown; attempts: unknown };

const claimCount = (formationId: string, stepId: string): number => {
  const row = conn
    .prepare('SELECT COUNT(*) AS count FROM formation_step_claims WHERE formation_id=? AND step_id=?')
    .get(formationId, stepId) as { count: unknown };
  return Number(row.count);
};

before(() => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  conn = new PgConnection(DB_URL);
  conn.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
});

after(() => {
  try {
    conn?.close();
  } finally {
    const admin = new PgConnection(connectionString('postgres'));
    try {
      admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    } finally {
      admin.close();
    }
  }
});

test('① formationStepClaim：首次领取成功，插 claims 行并把步骤置 RUNNING、attempts+1', () => {
  insertStep('f-claim', 'step-a');
  assert.equal(formationStepClaim(conn, 'f-claim', 'step-a', 'run-1'), true);
  assert.equal(claimCount('f-claim', 'step-a'), 1);
  const row = stepRow('f-claim', 'step-a');
  assert.equal(String(row.state), 'RUNNING');
  assert.equal(String(row.active_run_id), 'run-1');
  assert.equal(Number(row.attempts), 1);
});

test('② formationStepClaim：槽位已被占用或步骤不存在都返回 false，且零写入', () => {
  assert.equal(formationStepClaim(conn, 'f-claim', 'step-a', 'run-2'), false);
  const row = stepRow('f-claim', 'step-a');
  assert.equal(String(row.active_run_id), 'run-1');
  assert.equal(Number(row.attempts), 1);
  assert.equal(formationStepClaim(conn, 'f-claim', 'step-missing', 'run-1'), false);
  assert.equal(claimCount('f-claim', 'step-missing'), 0);
});

test('③ formationStepRelease：run_id 一致时删 claims 行并清 active_run_id', () => {
  assert.equal(formationStepRelease(conn, 'f-claim', 'step-a', 'run-1'), true);
  assert.equal(claimCount('f-claim', 'step-a'), 0);
  assert.equal(stepRow('f-claim', 'step-a').active_run_id, null);
});

test('④ formationStepRelease：重复释放与旧 runId 晚到都返回 false 且幂等', () => {
  assert.equal(formationStepRelease(conn, 'f-claim', 'step-a', 'run-1'), false);
  // 重新领取后，旧 runId 不能释放新槽位。
  assert.equal(formationStepClaim(conn, 'f-claim', 'step-a', 'run-3'), true);
  assert.equal(formationStepRelease(conn, 'f-claim', 'step-a', 'run-1'), false);
  assert.equal(claimCount('f-claim', 'step-a'), 1);
  assert.equal(String(stepRow('f-claim', 'step-a').active_run_id), 'run-3');
});

test('⑤ formationAttemptList：按 step_id、attempt 升序返回全部尝试并解码 outcome', () => {
  insertAttempt('f-attempt', 'step-b', 1, 'run-b1', 'DONE', '2026-01-02T00:00:00.000Z');
  insertAttempt('f-attempt', 'step-b', 2, 'run-b2', null);
  insertAttempt('f-attempt', 'step-a', 1, 'run-a1', 'UNKNOWN');
  const list = formationAttemptList(conn, 'f-attempt');
  assert.deepEqual(list.map((item) => `${item.stepId}#${item.attempt}`), ['step-a#1', 'step-b#1', 'step-b#2']);
  assert.equal(list[0].outcome, 'UNKNOWN');
  assert.equal(list[0].settledAt, null);
  assert.equal(list[1].outcome, 'DONE');
  assert.equal(list[1].settledAt, '2026-01-02T00:00:00.000Z');
  assert.equal(list[2].outcome, null);
  assert.equal(list[2].runId, 'run-b2');
});

test('⑥ formationAttemptList：没有尝试的队形返回空数组', () => {
  assert.deepEqual(formationAttemptList(conn, 'f-empty'), []);
});
