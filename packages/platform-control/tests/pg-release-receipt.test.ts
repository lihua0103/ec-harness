/** pg/store 放行回执与绑定写回 5 个方法的 PostgreSQL 合同测试：
 *  连真实 PostgreSQL 临时库（rrcpt_<随机>），用例前建库并应用 pg/control-schema.sql，结束后删库。
 *  覆盖 src/pg/store/release-receipt.ts 新增的 releaseReceiptInsert / releaseReceiptGet /
 *  releaseReceiptLatest / outboxDispatchExists / runApplyKnowledgeBinding。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  outboxDispatchExists, releaseReceiptGet, releaseReceiptInsert, releaseReceiptLatest,
  runApplyKnowledgeBinding,
} from '../src/pg/store/release-receipt.js';
import type { ReleaseTierReceiptRecord } from '../src/release-receipt-store.js';
import type { RunKnowledgeBindingResult } from '../src/service.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = `rrcpt_${randomBytes(4).toString('hex')}`;

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);
const NOW = '2026-01-01T00:00:00.000Z';

let conn: PgConnection;

const receiptRecord = (receiptId: string, overrides: Partial<ReleaseTierReceiptRecord> = {}): ReleaseTierReceiptRecord => ({
  receiptId,
  appId: 'app-1',
  appVersion: '1.0.0',
  releaseDigest: 'digest-1',
  tier: 'A1',
  autoReleasable: true,
  environment: 'production',
  dataClass: 'clinical',
  independence: 'independent',
  decidedAt: NOW,
  actor: 'operator-1',
  document: '{"verdict":"pass"}',
  ...overrides,
});

const binding = (overrides: Partial<RunKnowledgeBindingResult> = {}): RunKnowledgeBindingResult => ({
  bindId: 'bind-1',
  bindDigest: 'bind-digest-1',
  bindingEpoch: 1,
  snapshotDigest: 'snap-1',
  total: 0,
  issuedAt: NOW,
  validUntil: '2027-01-01T00:00:00.000Z',
  pluginId: 'plugin-1',
  projectId: 'project-1',
  ...overrides,
});

/** runs 行的记录体：runApplyKnowledgeBinding 只用到 snapshot 与 knowledge 两处。 */
const runBody = (runId: string): Record<string, unknown> => ({
  runId,
  workId: null,
  snapshot: { runId, revision: 1, state: 'QUEUED' },
  appId: 'app-1',
  appVersion: '1.0.0',
  releaseDigest: 'digest-1',
  planDigest: 'plan-1',
  inputDigest: 'input-1',
  input: {},
  model: null,
  dispatchedThrough: null,
  createdAt: NOW,
  updatedAt: NOW,
});

const insertRun = (runId: string, state = 'QUEUED'): void => {
  conn.prepare(
    `INSERT INTO runs(run_id,work_id,idempotency_key,dispatched_through,result_body,app_id,app_version,release_digest,plan_digest,state,revision,input_digest,input_body,body,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    runId, null, null, null, null, 'app-1', '1.0.0', 'digest-1', 'plan-1', state, 1,
    'input-1', '{}', JSON.stringify(runBody(runId)), NOW, NOW,
  );
};

/** 派发消息入队的替身：与 PgPlatformStore 的入队列同口径，供 SAME 分支核对只补一次。 */
const dispatchEnqueue = (runId: string) => (): void => {
  conn.prepare(
    `INSERT INTO outbox_messages(message_id,run_id,kind,state,attempts,next_attempt_at,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?)`,
  ).run(`dispatch-${runId}`, runId, 'run.dispatch', 'PENDING', 0, NOW, NOW, NOW);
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

test('① releaseReceiptInsert：插入可回读，receipt_id 重复由主键拒绝', () => {
  releaseReceiptInsert(conn, receiptRecord('receipt-a'));
  const found = releaseReceiptGet(conn, 'receipt-a')!;
  assert.equal(found.receiptId, 'receipt-a');
  assert.equal(found.appId, 'app-1');
  assert.equal(found.tier, 'A1');
  assert.equal(found.autoReleasable, true);
  assert.equal(found.decidedAt, NOW);
  assert.equal(found.document, '{"verdict":"pass"}');
  // PG 报错文本随 locale 变，按 SQLSTATE 23505（唯一约束冲突）断言。
  assert.throws(
    () => releaseReceiptInsert(conn, receiptRecord('receipt-a')),
    (error: unknown) => (error as { code?: string }).code === '23505',
  );
});

test('② releaseReceiptGet：不存在返回 undefined；tier 越界由 CHECK 拒绝', () => {
  assert.equal(releaseReceiptGet(conn, 'receipt-missing'), undefined);
  assert.throws(
    () => releaseReceiptInsert(conn, receiptRecord('receipt-bad', { tier: 'B9' as never })),
    (error: unknown) => (error as { code?: string }).code === '23514',
  );
});

test('③ releaseReceiptLatest：同三元组取 decided_at 最大，时刻相同按 receipt_id 倒序', () => {
  releaseReceiptInsert(conn, receiptRecord('latest-old', { decidedAt: '2025-12-01T00:00:00.000Z' }));
  releaseReceiptInsert(conn, receiptRecord('latest-new', { decidedAt: '2026-01-05T00:00:00.000Z' }));
  releaseReceiptInsert(conn, receiptRecord('latest-other-digest', {
    releaseDigest: 'digest-2', decidedAt: '2026-02-01T00:00:00.000Z',
  }));
  assert.equal(releaseReceiptLatest(conn, 'app-1', '1.0.0', 'digest-1')!.receiptId, 'latest-new');

  releaseReceiptInsert(conn, receiptRecord('tie-a', { decidedAt: '2026-03-01T00:00:00.000Z' }));
  releaseReceiptInsert(conn, receiptRecord('tie-b', { decidedAt: '2026-03-01T00:00:00.000Z' }));
  assert.equal(releaseReceiptLatest(conn, 'app-1', '1.0.0', 'digest-1')!.receiptId, 'tie-b');
  assert.equal(releaseReceiptLatest(conn, 'app-1', '1.0.0', 'digest-missing'), undefined);
});

test('④ outboxDispatchExists：dispatch-<runId> 在库为 true，不在为 false', () => {
  assert.equal(outboxDispatchExists(conn, 'run-dispatch'), false);
  conn.prepare(
    `INSERT INTO outbox_messages(message_id,run_id,kind,state,attempts,next_attempt_at,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?)`,
  ).run('dispatch-run-dispatch', 'run-dispatch', 'run.dispatch', 'PENDING', 0, NOW, NOW, NOW);
  assert.equal(outboxDispatchExists(conn, 'run-dispatch'), true);
  assert.equal(outboxDispatchExists(conn, 'run-other'), false);
});

test('⑤ runApplyKnowledgeBinding：无绑定写回 APPLIED，修订号加一并补入派发消息', () => {
  insertRun('run-apply');
  let enqueued = 0;
  const result = runApplyKnowledgeBinding(conn, 'run-apply', binding(), NOW, () => {
    enqueued += 1;
    dispatchEnqueue('run-apply')();
  });
  assert.equal(result, 'APPLIED');
  assert.equal(enqueued, 1);
  const row = conn.prepare('SELECT revision, body FROM runs WHERE run_id=?').get('run-apply')!;
  assert.equal(Number(row.revision), 2);
  const body = JSON.parse(String(row.body)) as { snapshot: { revision: number }; knowledge?: { bindId: string; bindDigest: string } };
  assert.equal(body.snapshot.revision, 2);
  assert.equal(body.knowledge?.bindId, 'bind-1');
  assert.equal(body.knowledge?.bindDigest, 'bind-digest-1');
  assert.equal(outboxDispatchExists(conn, 'run-apply'), true);
});

test('⑥ runApplyKnowledgeBinding：同一绑定重复投递返回 SAME，缺派发消息才补一次', () => {
  let enqueued = 0;
  const same = runApplyKnowledgeBinding(conn, 'run-apply', binding(), NOW, () => {
    enqueued += 1;
    dispatchEnqueue('run-apply')();
  });
  assert.equal(same, 'SAME');
  assert.equal(enqueued, 0);
  conn.prepare('DELETE FROM outbox_messages WHERE message_id=?').run('dispatch-run-apply');
  const repaired = runApplyKnowledgeBinding(conn, 'run-apply', binding(), NOW, () => {
    enqueued += 1;
    dispatchEnqueue('run-apply')();
  });
  assert.equal(repaired, 'SAME');
  assert.equal(enqueued, 1);
  assert.equal(outboxDispatchExists(conn, 'run-apply'), true);
});

test('⑦ runApplyKnowledgeBinding：已有不同绑定返回 CONFLICT 且零写入', () => {
  let enqueued = 0;
  const result = runApplyKnowledgeBinding(conn, 'run-apply', binding({ bindId: 'bind-2' }), NOW, () => {
    enqueued += 1;
  });
  assert.equal(result, 'CONFLICT');
  assert.equal(enqueued, 0);
  const row = conn.prepare('SELECT revision, body FROM runs WHERE run_id=?').get('run-apply')!;
  assert.equal(Number(row.revision), 2);
  const body = JSON.parse(String(row.body)) as { knowledge?: { bindId: string } };
  assert.equal(body.knowledge?.bindId, 'bind-1');
});

test('⑧ runApplyKnowledgeBinding：Run 不存在/状态非 QUEUED 零写入并如实返回', () => {
  assert.equal(runApplyKnowledgeBinding(conn, 'run-missing', binding(), NOW, () => {}), 'RUN_NOT_FOUND');
  insertRun('run-running', 'RUNNING');
  assert.equal(runApplyKnowledgeBinding(conn, 'run-running', binding(), NOW, () => {}), 'RUN_NOT_QUEUED');
  const row = conn.prepare('SELECT revision, body FROM runs WHERE run_id=?').get('run-running')!;
  assert.equal(Number(row.revision), 1);
  assert.equal((JSON.parse(String(row.body)) as { knowledge?: unknown }).knowledge, undefined);
});
