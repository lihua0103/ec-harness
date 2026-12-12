/** pg/store/knowledge-training.ts 合同测试：连真实 PostgreSQL（测试库 ecpgknw_test）。
 *  覆盖知识 outbox 10 个 + 评估 6 个 + 学习个案 4 个方法的方言转换；
 *  并发认领 / epoch 围栏 / 过期回收用子进程或真实行锁验证。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PgConnection } from '../src/pg/pg-connection.js';
import {
  evaluationRunGet,
  evaluationRunInsert,
  evaluationRunsBySet,
  evaluationSetGet,
  evaluationSetInsert,
  evaluationSetsByApp,
  evaluationSetUpdate,
  knowledgeOutboxClaim,
  knowledgeOutboxComplete,
  knowledgeOutboxDeadLetter,
  knowledgeOutboxReplayDead,
  knowledgeOutboxRetry,
  knowledgeUsageClaim,
  knowledgeUsageComplete,
  knowledgeUsageDeadLetter,
  knowledgeUsageEnqueue,
  knowledgeUsageRetry,
  learningEpisodeAdvance,
  learningEpisodeClaim,
  learningEpisodeReclaimExpired,
} from '../src/pg/store/knowledge-training.js';
import type { EvaluationRunRecord, EvaluationSetRecord } from '../src/store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpgknw_test';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);
const NOW = '2026-01-01T00:00:00.000Z';
const NODE = process.execPath;
const TSX = join(process.cwd(), 'node_modules/tsx/dist/cli.mjs');
const SRC = (file: string): string => pathToFileURL(join(process.cwd(), 'src/pg', file)).href;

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

const runChild = (scriptPath: string, args: string[]): Promise<{ stdout: string; code: number | null }> =>
  new Promise((resolve) => {
    execFile(NODE, ['--import', 'tsx', scriptPath, ...args], { cwd: process.cwd() }, (error, stdout) => {
      resolve({ stdout: String(stdout).trim(), code: error ? ((error.code as number) ?? 1) : 0 });
    });
  });

const insertKnowledgeOutbox = (messageId: string, nextAttemptAt = NOW, at = NOW): void => {
  conn
    .prepare(
      "INSERT INTO knowledge_capture_outbox(message_id,kind,event_id,state,attempts,next_attempt_at,payload,created_at,updated_at) VALUES(?,?,?,'PENDING',0,?,?,?,?)",
    )
    .run(messageId, 'RUN_TERMINAL', `evt-${messageId}`, nextAttemptAt, JSON.stringify({ messageId }), at, at);
};

const insertEpisode = (episodeId: string, state = 'PENDING_ANALYSIS', expiresAt: string | null = null): void => {
  conn
    .prepare(
      `INSERT INTO learning_episodes(episode_id,source_event_id,contributor,projection_version,run_id,plugin_id,state,budget,claim_epoch,expires_at,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,0,?,?,?)`,
    )
    .run(episodeId, `evt-${episodeId}`, 'contrib', 'v1', 'run-1', 'plugin-1', state,
      JSON.stringify({ max: 10, used: 0 }), expiresAt, NOW, NOW);
};

const evaluationSet = (evaluationSetId: string, appId = 'app-a', state: 'ACTIVE' | 'ARCHIVED' = 'ACTIVE'): EvaluationSetRecord => ({
  evaluationSetId,
  appId,
  name: `set-${evaluationSetId}`,
  description: 'd',
  entries: [],
  state,
  createdBy: 'actor',
  createdAt: NOW,
  updatedAt: NOW,
});

const evaluationRun = (evaluationRunId: string, evaluationSetId: string, createdAt = NOW): EvaluationRunRecord => ({
  evaluationRunId,
  evaluationSetId,
  runId: `run-${evaluationRunId}`,
  appId: 'app-a',
  state: 'COMPLETED',
  results: [],
  passed: 0,
  failed: 0,
  createdBy: 'actor',
  createdAt,
});

before(() => {
  resetDatabase();
  conn = new PgConnection(DB_URL);
  tmp = mkdtempSync(join(tmpdir(), 'pg-knw-'));
});

after(() => {
  conn?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('① knowledgeOutboxClaim：领取到期 PENDING，分配 token/epoch、递增 attempts', () => {
  insertKnowledgeOutbox('ko-1');
  insertKnowledgeOutbox('ko-2');
  insertKnowledgeOutbox('ko-future', '2099-01-01T00:00:00.000Z');
  const claimed = knowledgeOutboxClaim(conn, NOW, 10, 30_000);
  assert.equal(claimed.length, 2);
  for (const message of claimed) {
    assert.equal(message.state, 'CLAIMED');
    assert.equal(message.claimedBy, 'knowledge-pump');
    assert.ok(message.claimToken);
    assert.equal(message.claimEpoch, 1);
    assert.equal(message.attempts, 1);
    assert.equal(message.claimExpiresAt, '2026-01-01T00:00:30.000Z');
  }
  assert.deepEqual(claimed.map((m) => m.messageId).sort(), ['ko-1', 'ko-2']);
});

test('② knowledgeOutboxComplete：token 匹配才生效，重复完结返回 false', () => {
  insertKnowledgeOutbox('ko-complete');
  const [message] = knowledgeOutboxClaim(conn, NOW, 10, 30_000);
  assert.ok(message);
  assert.equal(knowledgeOutboxComplete(conn, message.messageId, 'wrong-token'), false);
  assert.equal(knowledgeOutboxComplete(conn, message.messageId, message.claimToken), true);
  const row = conn.prepare('SELECT state FROM knowledge_capture_outbox WHERE message_id=?').get(message.messageId) as { state: string };
  assert.equal(row.state, 'DONE');
  assert.equal(knowledgeOutboxComplete(conn, message.messageId, message.claimToken), false);
});

test('③ knowledgeOutboxRetry：token 匹配回 PENDING，last_error 截断 2000', () => {
  insertKnowledgeOutbox('ko-retry');
  const [message] = knowledgeOutboxClaim(conn, NOW, 10, 30_000);
  assert.ok(message);
  assert.equal(knowledgeOutboxRetry(conn, message.messageId, 'bad', 'x'.repeat(3000), '2026-01-01T00:01:00.000Z'), false);
  assert.equal(knowledgeOutboxRetry(conn, message.messageId, message.claimToken, 'x'.repeat(3000), '2026-01-01T00:01:00.000Z'), true);
  const row = conn.prepare('SELECT state, last_error, next_attempt_at FROM knowledge_capture_outbox WHERE message_id=?').get(message.messageId) as
    { state: string; last_error: string; next_attempt_at: string };
  assert.equal(row.state, 'PENDING');
  assert.equal(row.last_error.length, 2000);
  assert.equal(row.next_attempt_at, '2026-01-01T00:01:00.000Z');
});

test('④ knowledgeOutboxDeadLetter + knowledgeOutboxReplayDead：DEAD 重放回 PENDING 且预算清零', () => {
  insertKnowledgeOutbox('ko-dead');
  const [message] = knowledgeOutboxClaim(conn, NOW, 10, 30_000);
  assert.ok(message);
  assert.equal(knowledgeOutboxDeadLetter(conn, message.messageId, 'nope', 'boom'), false);
  assert.equal(knowledgeOutboxDeadLetter(conn, message.messageId, message.claimToken, 'boom'), true);
  assert.equal(knowledgeOutboxReplayDead(conn, '2026-01-01T00:02:00.000Z'), 1);
  const row = conn.prepare('SELECT state, attempts, next_attempt_at FROM knowledge_capture_outbox WHERE message_id=?').get(message.messageId) as
    { state: string; attempts: string | number; next_attempt_at: string };
  assert.equal(row.state, 'PENDING');
  assert.equal(Number(row.attempts), 0);
  assert.equal(row.next_attempt_at, '2026-01-01T00:02:00.000Z');
});

test('⑤ knowledgeUsageEnqueue：ON CONFLICT DO NOTHING 幂等', () => {
  knowledgeUsageEnqueue(conn, { messageId: 'ku-1', runId: 'run-1', payload: { a: 1 }, at: NOW });
  knowledgeUsageEnqueue(conn, { messageId: 'ku-1', runId: 'run-1', payload: { a: 2 }, at: NOW });
  const row = conn.prepare('SELECT COUNT(*) AS count FROM knowledge_usage_outbox WHERE message_id=?').get('ku-1') as { count: string };
  assert.equal(Number(row.count), 1);
});

test('⑥ knowledgeUsageClaim：领取到期行并返回 payload/attempts', () => {
  const claimed = knowledgeUsageClaim(conn, NOW, 10, 30_000);
  assert.equal(claimed.length, 1);
  assert.deepEqual(claimed[0], { messageId: 'ku-1', runId: 'run-1', payload: '{"a":1}', attempts: 0 });
  const row = conn.prepare('SELECT state, claimed_by FROM knowledge_usage_outbox WHERE message_id=?').get('ku-1') as { state: string; claimed_by: string };
  assert.equal(row.state, 'CLAIMED');
  assert.equal(row.claimed_by, 'worker');
});

test('⑦ knowledgeUsageComplete：CLAIMED→DONE', () => {
  knowledgeUsageComplete(conn, 'ku-1', '2026-01-01T00:03:00.000Z');
  const row = conn.prepare('SELECT state, updated_at FROM knowledge_usage_outbox WHERE message_id=?').get('ku-1') as { state: string; updated_at: string };
  assert.equal(row.state, 'DONE');
  assert.equal(row.updated_at, '2026-01-01T00:03:00.000Z');
});

test('⑧ knowledgeUsageRetry：attempts+1 且回 PENDING', () => {
  knowledgeUsageEnqueue(conn, { messageId: 'ku-retry', runId: 'run-2', payload: null, at: NOW });
  knowledgeUsageClaim(conn, NOW, 10, 30_000);
  knowledgeUsageRetry(conn, 'ku-retry', 'e'.repeat(400), '2026-01-01T00:04:00.000Z', '2026-01-01T00:04:00.000Z');
  const row = conn.prepare('SELECT state, attempts, last_error FROM knowledge_usage_outbox WHERE message_id=?').get('ku-retry') as
    { state: string; attempts: string | number; last_error: string };
  assert.equal(row.state, 'PENDING');
  assert.equal(Number(row.attempts), 1);
  assert.equal(row.last_error.length, 300);
});

test('⑨ knowledgeUsageDeadLetter：CLAIMED→DEAD', () => {
  knowledgeUsageClaim(conn, '2026-01-01T00:05:00.000Z', 10, 30_000);
  knowledgeUsageDeadLetter(conn, 'ku-retry', 'fatal', '2026-01-01T00:05:00.000Z');
  const row = conn.prepare('SELECT state, last_error FROM knowledge_usage_outbox WHERE message_id=?').get('ku-retry') as { state: string; last_error: string };
  assert.equal(row.state, 'DEAD');
  assert.equal(row.last_error, 'fatal');
});

test('⑩ evaluationSetInsert + evaluationSetGet 回读 body', () => {
  const record = evaluationSet('es-1');
  evaluationSetInsert(conn, record);
  assert.deepEqual(evaluationSetGet(conn, 'es-1'), record);
  assert.equal(evaluationSetGet(conn, 'missing'), undefined);
});

test('⑪ evaluationSetsByApp：appId 过滤与 undefined 全量、created_at 升序', () => {
  evaluationSetInsert(conn, { ...evaluationSet('es-2', 'app-b'), createdAt: '2026-01-02T00:00:00.000Z' });
  evaluationSetInsert(conn, { ...evaluationSet('es-3', 'app-b'), createdAt: '2026-01-03T00:00:00.000Z' });
  assert.deepEqual(evaluationSetsByApp(conn, 'app-b').map((r) => r.evaluationSetId), ['es-2', 'es-3']);
  assert.equal(evaluationSetsByApp(conn, undefined).length, 3);
});

test('⑫ evaluationSetUpdate：state/body/updated_at 更新', () => {
  evaluationSetUpdate(conn, { ...evaluationSet('es-1', 'app-a', 'ARCHIVED'), updatedAt: '2026-01-04T00:00:00.000Z' });
  const updated = evaluationSetGet(conn, 'es-1');
  assert.equal(updated!.state, 'ARCHIVED');
  assert.equal(updated!.updatedAt, '2026-01-04T00:00:00.000Z');
});

test('⑬ evaluationRunInsert + evaluationRunGet 回读 body', () => {
  const record = evaluationRun('er-1', 'es-1');
  evaluationRunInsert(conn, record);
  assert.deepEqual(evaluationRunGet(conn, 'er-1'), record);
  assert.equal(evaluationRunGet(conn, 'missing'), undefined);
});

test('⑭ evaluationRunsBySet：created_at 降序', () => {
  evaluationRunInsert(conn, evaluationRun('er-2', 'es-1', '2026-01-05T00:00:00.000Z'));
  evaluationRunInsert(conn, evaluationRun('er-3', 'es-1', '2026-01-06T00:00:00.000Z'));
  assert.deepEqual(evaluationRunsBySet(conn, 'es-1').map((r) => r.evaluationRunId), ['er-3', 'er-2', 'er-1']);
});

test('⑮ learningEpisodeClaim：PENDING_ANALYSIS 可领，epoch+1 且扣预算', () => {
  insertEpisode('ep-1');
  const result = learningEpisodeClaim(conn, 'ep-1', 'holder-a', '2026-01-01T00:10:00.000Z', NOW, 3);
  assert.equal(result.claimed, true);
  assert.equal(result.record!.state, 'LEASED');
  assert.equal(result.record!.claimEpoch, 1);
  assert.equal(result.record!.leaseHolder, 'holder-a');
  assert.deepEqual(result.record!.budget, { max: 10, used: 3 });
  const again = learningEpisodeClaim(conn, 'ep-1', 'holder-b', '2026-01-01T00:20:00.000Z', NOW, 1);
  assert.equal(again.claimed, false);
  assert.equal(again.reason, 'LEASE_NOT_AVAILABLE');
});

test('⑯ learningEpisodeClaim：预算耗尽返回 BUDGET_EXHAUSTED', () => {
  insertEpisode('ep-budget');
  const result = learningEpisodeClaim(conn, 'ep-budget', 'holder', '2026-01-01T00:10:00.000Z', NOW, 99);
  assert.equal(result.claimed, false);
  assert.equal(result.reason, 'BUDGET_EXHAUSTED');
});

test('⑰ learningEpisodeAdvance：epoch 匹配推进，陈旧 epoch 被拒', () => {
  const ok = learningEpisodeAdvance(conn, 'ep-1', 1, { state: 'PROPOSED', decisionDigest: 'digest-1', at: '2026-01-01T00:11:00.000Z' });
  assert.equal(ok.advanced, true);
  assert.equal(ok.record!.state, 'PROPOSED');
  assert.equal(ok.record!.decisionDigest, 'digest-1');
  assert.equal(ok.record!.leaseHolder, undefined);
  const stale = learningEpisodeAdvance(conn, 'ep-1', 0, { state: 'PROPOSED', at: NOW });
  assert.equal(stale.advanced, false);
});

test('⑱ learningEpisodeReclaimExpired：只回收真正过期的 LEASED 行', () => {
  insertEpisode('ep-expired', 'LEASED', '2026-01-01T00:00:00.000Z');
  insertEpisode('ep-live', 'LEASED', '2099-01-01T00:00:00.000Z');
  insertEpisode('ep-pending', 'PENDING_ANALYSIS', '2026-01-01T00:00:00.000Z');
  assert.equal(learningEpisodeReclaimExpired(conn, NOW), 1);
  const expired = conn.prepare('SELECT state, expires_at FROM learning_episodes WHERE episode_id=?').get('ep-expired') as { state: string; expires_at: string | null };
  assert.equal(expired.state, 'PENDING_ANALYSIS');
  assert.equal(expired.expires_at, null);
  const live = conn.prepare('SELECT state FROM learning_episodes WHERE episode_id=?').get('ep-live') as { state: string };
  assert.equal(live.state, 'LEASED');
  const pending = conn.prepare('SELECT state FROM learning_episodes WHERE episode_id=?').get('ep-pending') as { state: string };
  assert.equal(pending.state, 'PENDING_ANALYSIS');
});

test('⑲ epoch 围栏：回收后旧持有者凭旧 epoch 结算被拒', () => {
  insertEpisode('ep-fence');
  const first = learningEpisodeClaim(conn, 'ep-fence', 'holder-a', '2026-01-01T00:00:00.000Z', NOW, 1);
  assert.equal(first.claimed, true);
  assert.equal(first.record!.claimEpoch, 1);
  assert.equal(learningEpisodeReclaimExpired(conn, NOW), 1);
  const stale = learningEpisodeAdvance(conn, 'ep-fence', 1, { state: 'PROPOSED', at: NOW });
  assert.equal(stale.advanced, false, '旧 epoch 不能续约');
  const second = learningEpisodeClaim(conn, 'ep-fence', 'holder-b', '2026-01-01T00:30:00.000Z', NOW, 1);
  assert.equal(second.claimed, true);
  assert.equal(second.record!.claimEpoch, 2);
  assert.equal(learningEpisodeAdvance(conn, 'ep-fence', 1, { state: 'PROPOSED', at: NOW }).advanced, false);
});

test('⑳ knowledgeOutboxClaim 并发：两连接同时认领不重复', async () => {
  for (let i = 0; i < 4; i++) insertKnowledgeOutbox(`ko-race-${i}`);
  const claimer = join(tmp, 'claimer.mjs');
  const go = join(tmp, 'go');
  writeFileSync(claimer, `
import { existsSync } from 'node:fs';
import { PgConnection } from ${JSON.stringify(SRC('pg-connection.js'))};
import { knowledgeOutboxClaim } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/pg/store/knowledge-training.js')).href)};
const conn = new PgConnection(${JSON.stringify(DB_URL)});
while (!existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
const claimed = knowledgeOutboxClaim(conn, ${JSON.stringify(NOW)}, 10, 30000);
conn.close();
process.stdout.write(JSON.stringify(claimed.map((m) => m.messageId)));
`);
  const runs = [runChild(claimer, []), runChild(claimer, [])];
  writeFileSync(go, 'go');
  const results = await Promise.all(runs);
  assert.deepEqual(results.map((r) => r.code), [0, 0]);
  const ids = results.flatMap((r) => JSON.parse(r.stdout || '[]') as string[]);
  assert.equal(new Set(ids).size, ids.length, '不应重复认领');
  assert.equal(ids.length, 4, `并集应覆盖全部 4 条，实测 ${ids.length}`);
});
