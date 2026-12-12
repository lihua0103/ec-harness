/** pg/store/misc-crud.ts 追加的 9 个零散方法合同测试：连真实 PostgreSQL，
 *  临时库名带随机后缀，每个用例前重建库并应用 pg/control-schema.sql，跑完删库。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  attemptSetDomain, baselineGet, baselineInsert, baselineLatestRevision, bindingCount, bindingGet,
  knowledgeOutboxReclaimStale, knowledgeUsageCounts, outboxCancelRun, spawnPermitsOpen,
} from '../src/pg/store/misc-crud.js';
import { canonical, type InputBaselineRecord, type WorkSessionBindingRecord } from '../src/store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = `ecpgmisc2_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const NOW = '2026-01-01T00:00:00.000Z';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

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

const dropDatabase = (): void => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  } finally {
    admin.close();
  }
};

before(() => {
  resetDatabase();
  conn = new PgConnection(DB_URL);
});

after(() => {
  conn?.close();
  dropDatabase();
});

const insertSpawnPermit = (permitId: string, state: string, grantedAt: string, consumedAt?: string): void => {
  conn
    .prepare(
      'INSERT INTO spawn_permits(permit_id,run_id,launch_id,fencing_token,state,granted_at,consumed_at) VALUES(?,?,?,?,?,?,?)',
    )
    .run(permitId, `run-${permitId}`, `launch-${permitId}`, 7, state, grantedAt, consumedAt ?? null);
};

test('spawnPermitsOpen 只回 GRANTED/CONSUMED，按 granted_at 升序', () => {
  insertSpawnPermit('sp-1', 'GRANTED', '2026-01-02T00:00:00.000Z');
  insertSpawnPermit('sp-2', 'CONSUMED', '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z');
  insertSpawnPermit('sp-3', 'REVOKED', '2026-01-03T00:00:00.000Z');
  insertSpawnPermit('sp-4', 'EXPIRED', '2026-01-04T00:00:00.000Z');
  const open = spawnPermitsOpen(conn);
  assert.deepEqual(open.map((permit) => permit.permitId), ['sp-2', 'sp-1']);
  assert.equal(open[0].fencingToken, 7);
  assert.equal(open[0].consumedAt, '2026-01-01T01:00:00.000Z');
  assert.equal(open[1].consumedAt, undefined);
});

test('attemptSetDomain 写入控制文件路径，缺行抛 LAUNCH_ATTEMPT_NOT_FOUND', () => {
  conn
    .prepare(
      'INSERT INTO launch_attempts(launch_id,run_id,fencing_token,state,started_at) VALUES(?,?,?,?,?)',
    )
    .run('launch-1', 'run-1', 3, 'RUNNING', NOW);
  attemptSetDomain(conn, 'launch-1', '/tmp/domain-control.json');
  const row = conn.prepare('SELECT domain_control_path FROM launch_attempts WHERE launch_id=?').get('launch-1') as {
    domain_control_path: string;
  };
  assert.equal(row.domain_control_path, '/tmp/domain-control.json');
  assert.throws(() => attemptSetDomain(conn, 'missing', '/tmp/x'), /LAUNCH_ATTEMPT_NOT_FOUND/);
});

const bindingRecord = (bindingId: string, workId: string, relation: 'primary' | 'fork'): WorkSessionBindingRecord => ({
  bindingId,
  workId,
  domainId: 'domain-1',
  sessionId: `session-${bindingId}`,
  releaseDigest: 'digest',
  relation,
  revision: 1,
  createdBy: 'alice',
  createdAt: NOW,
});

test('bindingGet 命中/未命中，bindingCount 按 Work 计数', () => {
  const insert = conn.prepare(
    'INSERT INTO work_session_bindings(binding_id,work_id,domain_id,session_id,release_digest,relation,body,created_at) VALUES(?,?,?,?,?,?,?,?)',
  );
  for (const binding of [bindingRecord('b-1', 'work-1', 'primary'), bindingRecord('b-2', 'work-1', 'fork')]) {
    insert.run(
      binding.bindingId, binding.workId, binding.domainId, binding.sessionId,
      binding.releaseDigest, binding.relation, canonical(binding), binding.createdAt,
    );
  }
  assert.equal(bindingGet(conn, 'b-1')?.relation, 'primary');
  assert.equal(bindingGet(conn, 'missing'), undefined);
  assert.equal(bindingCount(conn, 'work-1'), 2);
  assert.equal(bindingCount(conn, 'work-none'), 0);
});

const baselineRecord = (baselineId: string, workId: string, revision: number): InputBaselineRecord => ({
  baselineId,
  workId,
  revision,
  sourceRef: `/tmp/${baselineId}`,
  digest: `digest-${revision}`,
  createdBy: 'alice',
  createdAt: NOW,
});

test('baselineGet 命中/未命中，baselineLatestRevision 取最大值', () => {
  baselineInsert(conn, baselineRecord('base-1', 'work-b', 1));
  baselineInsert(conn, baselineRecord('base-2', 'work-b', 2));
  assert.equal(baselineGet(conn, 'base-1')?.digest, 'digest-1');
  assert.equal(baselineGet(conn, 'missing'), undefined);
  assert.equal(baselineLatestRevision(conn, 'work-b'), 2);
  assert.equal(baselineLatestRevision(conn, 'work-none'), 0);
});

const insertOutbox = (messageId: string, runId: string, state: string, updatedAt: string): void => {
  conn
    .prepare(
      'INSERT INTO outbox_messages(message_id,run_id,kind,state,attempts,next_attempt_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run(messageId, runId, 'run.dispatch', state, 0, NOW, NOW, updatedAt);
};

test('outboxCancelRun 只把 PENDING/CLAIMED 置 DONE 并记原因', () => {
  insertOutbox('m-1', 'run-cancel', 'PENDING', NOW);
  insertOutbox('m-2', 'run-cancel', 'CLAIMED', NOW);
  insertOutbox('m-3', 'run-cancel', 'DONE', '2025-12-31T00:00:00.000Z');
  const changed = outboxCancelRun(conn, 'run-cancel', 'run cancelled');
  assert.equal(changed, 2);
  const rows = conn
    .prepare('SELECT message_id, state, last_error, updated_at FROM outbox_messages WHERE run_id=? ORDER BY message_id')
    .all('run-cancel') as Array<{ message_id: string; state: string; last_error: string | null; updated_at: string }>;
  assert.deepEqual(rows.map((row) => row.state), ['DONE', 'DONE', 'DONE']);
  assert.equal(rows[0].last_error, 'run cancelled');
  assert.equal(rows[2].updated_at, '2025-12-31T00:00:00.000Z', '已 DONE 的不再改写');
  assert.equal(outboxCancelRun(conn, 'run-none', 'x'), 0);
});

const insertKnowledgeOutbox = (messageId: string, state: string, claimExpiresAt: string | null): void => {
  conn
    .prepare(
      `INSERT INTO knowledge_capture_outbox(message_id,kind,event_id,state,attempts,next_attempt_at,claimed_by,claim_expires_at,claim_token,payload,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(messageId, 'run.terminal', messageId, state, 1, NOW, 'knowledge-pump', claimExpiresAt, 'token-1', '{}', NOW, NOW);
};

test('knowledgeOutboxReclaimStale 只回收过期租约', () => {
  insertKnowledgeOutbox('k-1', 'CLAIMED', '2025-12-31T23:59:59.000Z');
  insertKnowledgeOutbox('k-2', 'CLAIMED', '2026-01-02T00:00:00.000Z');
  knowledgeOutboxReclaimStale(conn, NOW);
  const rows = conn
    .prepare('SELECT message_id, state, claimed_by, claim_token FROM knowledge_capture_outbox ORDER BY message_id')
    .all() as Array<{ message_id: string; state: string; claimed_by: string | null; claim_token: string | null }>;
  assert.equal(rows[0].state, 'PENDING');
  assert.equal(rows[0].claimed_by, null);
  assert.equal(rows[0].claim_token, null);
  assert.equal(rows[1].state, 'CLAIMED', '未过期的不动');
  assert.equal(rows[1].claim_token, 'token-1');
});

test('knowledgeUsageCounts 按状态计数', () => {
  const insert = conn.prepare(
    'INSERT INTO knowledge_usage_outbox(message_id,run_id,state,attempts,next_attempt_at,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
  );
  insert.run('u-1', 'run-1', 'PENDING', 0, NOW, '{}', NOW, NOW);
  insert.run('u-2', 'run-2', 'PENDING', 0, NOW, '{}', NOW, NOW);
  insert.run('u-3', 'run-3', 'DONE', 1, NOW, '{}', NOW, NOW);
  assert.deepEqual(knowledgeUsageCounts(conn), { PENDING: 2, DONE: 1 });
});
