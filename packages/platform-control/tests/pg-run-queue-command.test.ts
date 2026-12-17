/** PostgreSQL 版 queuedRuns / runCommandList（run-artifacts 的派发队列扫描与命令列表）的合同测试：
 *  经统一夹具在应用库建本文件专属 schema（自动应用 pg/control-schema.sql），连接串由
 *  search_path 指向该 schema，覆盖「只取 QUEUED、按 created_at 升序、limit 生效」与
 *  「按 runId 升序返回、未知 runId 返回空数组」。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openFixtureSchemaUrl } from './pg-fixture.js';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import type { RunRecord } from '../src/store.js';
import type { RunCommandRecord } from '../src/command-outbox-store.js';

const NOW = '2026-01-01T00:00:00.000Z';

const BARRIER = { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false };

let store: PgPlatformStore;

/** workId 留空：runs_one_plain_active_per_work 唯一索引不允许同 Work 有两条 QUEUED。 */
const runRecord = (runId: string, state: string, createdAt: string): RunRecord => ({
  runId,
  workId: null,
  appId: 'app-1',
  appVersion: '1.0.0',
  releaseDigest: 'digest',
  planDigest: 'plan',
  inputDigest: 'input',
  input: { goal: runId },
  model: null,
  dispatchedThrough: null,
  result: null,
  snapshot: { runId, state, revision: 1, cancelRequested: false, fencingToken: 0, barrier: BARRIER } as RunRecord['snapshot'],
  createdAt,
  updatedAt: createdAt,
});

const commandRecord = (messageId: string, runId: string, createdAt: string): RunCommandRecord => ({
  messageId,
  kind: 'run.cancel',
  runId,
  idempotencyKey: `idem-${messageId}`,
  payloadVersion: 1,
  payloadDigest: 'payload-digest',
  payload: '{"kind":"run.cancel"}',
  expectedRevision: 3,
  createdAt,
});

before(() => {
  store = new PgPlatformStore(openFixtureSchemaUrl(undefined, 'run-queue-command'));
});

after(() => {
  store?.close();
});

test('queuedRuns：只返回 QUEUED，按 created_at 升序，limit 生效', () => {
  store.runInsert(runRecord('run-q-late', 'QUEUED', '2026-01-01T00:03:00.000Z'));
  store.runInsert(runRecord('run-q-early', 'QUEUED', '2026-01-01T00:01:00.000Z'));
  store.runInsert(runRecord('run-running', 'RUNNING', '2026-01-01T00:00:00.000Z'));
  store.runInsert(runRecord('run-q-mid', 'QUEUED', '2026-01-01T00:02:00.000Z'));

  const all = store.queuedRuns(10);
  assert.deepEqual(all.map((run) => run.runId), ['run-q-early', 'run-q-mid', 'run-q-late']);
  assert.ok(all.every((run) => run.snapshot.state === 'QUEUED'));

  const limited = store.queuedRuns(2);
  assert.deepEqual(limited.map((run) => run.runId), ['run-q-early', 'run-q-mid']);
});

test('runCommandList：按 created_at、message_id 升序返回，字段一致；未知 runId 返回空数组', () => {
  store.runCommandEnqueue(commandRecord('cmd-2', 'run-cmd', '2026-01-01T00:02:00.000Z'));
  store.runCommandEnqueue(commandRecord('cmd-1', 'run-cmd', '2026-01-01T00:01:00.000Z'));

  const list = store.runCommandList('run-cmd');
  assert.deepEqual(list.map((message) => message.messageId), ['cmd-1', 'cmd-2']);
  assert.equal(list[0].kind, 'run.cancel');
  assert.equal(list[0].runId, 'run-cmd');
  assert.equal(list[0].idempotencyKey, 'idem-cmd-1');
  assert.equal(list[0].payloadVersion, 1);
  assert.equal(list[0].payloadDigest, 'payload-digest');
  assert.equal(list[0].payload, '{"kind":"run.cancel"}');
  assert.equal(list[0].state, 'PENDING');
  assert.equal(list[0].attempts, 0);
  assert.equal(list[0].nextAttemptAt, '2026-01-01T00:01:00.000Z');
  assert.equal(list[0].claimedBy, null);
  assert.equal(list[0].claimExpiresAt, null);
  assert.equal(list[0].claimEpoch, 0);
  assert.equal(list[0].lastError, null);
  assert.equal(list[0].expectedRevision, 3, 'BIGINT 可空列回读为数字');
  assert.equal(list[0].createdAt, '2026-01-01T00:01:00.000Z');

  assert.deepEqual(store.runCommandList('run-absent'), []);
});
