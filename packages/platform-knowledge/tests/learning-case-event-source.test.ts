/** EL13S3C2A：learningCaseByCorrectionEvent 无库测试——真实函数 + 内存行桩 conn（不连 PG）。
 *  覆盖：命中取 proposal.knowledgeId / 空 / 同事件多假设歧义拒 / 异域插件不命中 /
 *  近似ID精确不命中 / 坏行 JSON 错误传播 / 解码锚点不符拒绝 / conn 错误传播 / 入参校验。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { learningCaseByCorrectionEvent } from '../src/pg/store/learning.js';
import type { PgKnowledgeConn } from '../src/pg/store/connection.js';
import { PgKnowledgeStore } from '../src/pg/pg-knowledge-store.js';

const EVENT_ID = 'revision:run9:correction:c1';

const caseRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  case_id: 'case-1',
  org_id: 'org1',
  region: 'r1',
  plugin_id: 'p1',
  project_id: 'proj1',
  event_id: EVENT_ID,
  source_event: JSON.stringify({
    eventId: EVENT_ID, contributor: 'platform-control', projectionVersion: 'l01-case/1',
    kind: 'revision.manual_edited', runId: 'run9', payloadVersion: 2,
  }),
  hypothesis_key: 'h1',
  category: null,
  status: 'PROPOSED',
  proposal: JSON.stringify({
    knowledgeId: 'k-new', revision: 1, proposedAt: '2026-01-01T00:00:00.000Z', proposedBy: 'op1',
  }),
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:01.000Z',
  ...over,
});

/** 内存桩 conn：按绑定参数 org/region/plugin/event_id 全等过滤，逐条走真实 SQL 语义（无库）。 */
function stubConn(rows: Array<Record<string, unknown>>, onQuery?: (sql: string, params: unknown[]) => void): PgKnowledgeConn {
  return {
    query(sql: string, params: unknown[]) {
      onQuery?.(sql, params);
      return rows.filter((row) =>
        row.org_id === params[0] && row.region === params[1] &&
        row.plugin_id === params[2] && row.event_id === params[3]);
    },
  } as unknown as PgKnowledgeConn;
}

const lookup = (conn: PgKnowledgeConn, runId = 'run9', correctionId = 'c1') =>
  learningCaseByCorrectionEvent(conn, { orgId: 'org1', region: 'r1' }, 'p1', runId, correctionId);

test('命中：按规范事件号唯一读回，新知识ID取自 proposal', () => {
  const seen: Array<{ sql: string; params: unknown[] }> = [];
  const record = lookup(stubConn([caseRow()], (sql, params) => seen.push({ sql, params })));
  assert.ok(record);
  assert.equal(record.caseId, 'case-1');
  assert.equal(record.proposal?.knowledgeId, 'k-new');
  assert.equal(record.sourceEvent.eventId, EVENT_ID);
  const { sql, params } = seen[0]!;
  assert.match(sql, /event_id=\? LIMIT 2$/);
  assert.deepEqual(params.slice(0, 3), ['org1', 'r1', 'p1']);
  assert.equal(params[3], EVENT_ID);
});

test('空：同域同插件无该事件返回 undefined', () => {
  assert.equal(lookup(stubConn([])), undefined);
});

test('同事件多假设：LIMIT 2 歧义显式拒绝，不任选一条', () => {
  const rows = [caseRow({ hypothesis_key: 'h1' }), caseRow({ hypothesis_key: 'h2' })];
  assert.throws(() => lookup(stubConn(rows)), /LEARNING_CASE_EVENT_AMBIGUOUS/);
});

test('异域插件：其他插件/租户的行不命中', () => {
  const rows = [caseRow({ plugin_id: 'p2' }), caseRow({ org_id: 'org2' })];
  assert.equal(lookup(stubConn(rows)), undefined);
});

test('近似ID：精确匹配，correctionId/runId 近似不命中（无前缀猜测）', () => {
  const rows = [caseRow({ event_id: 'revision:run9:correction:c12' })];
  assert.equal(lookup(stubConn(rows), 'run9', 'c1'), undefined);
  assert.equal(lookup(stubConn([caseRow()]), 'run', 'c1'), undefined);
});

test('坏行：source_event 非法 JSON，错误原样上抛不退化为 undefined', () => {
  assert.throws(() => lookup(stubConn([caseRow({ source_event: 'not-json' })])), SyntaxError);
});

test('解码锚点不符：行 event_id 与 sourceEvent.eventId 不同键，拒绝该行', () => {
  const corrupt = caseRow();
  corrupt.source_event = JSON.stringify({
    ...JSON.parse(String(corrupt.source_event)), eventId: 'revision:run9:correction:OTHER',
  });
  assert.throws(() => lookup(stubConn([corrupt])), /LEARNING_CASE_EVENT_ROW_INVALID/);
});

test('错误传播：conn.query 抛错原样上抛', () => {
  const conn = {
    query() { throw new Error('CONN_DOWN'); },
  } as unknown as PgKnowledgeConn;
  assert.throws(() => lookup(conn), /CONN_DOWN/);
});

test('入参校验：空 runId 或带分隔/空白 correctionId 显式拒绝', () => {
  const conn = stubConn([caseRow()]);
  assert.throws(() => lookup(conn, '', 'c1'), /LEARNING_RUN_ID_INVALID/);
  assert.throws(() => lookup(conn, 'run9', 'c/1'), /LEARNING_CORRECTION_ID_INVALID/);
  assert.throws(() => lookup(conn, 'run9', 'c 1'), /LEARNING_CORRECTION_ID_INVALID/);
});

/** 门面真测：真实 PgKnowledgeStore 原型方法 + 内存 conn（不运行构造、不连 PG、不伪转发）。 */
function facadeStore(rows: Array<Record<string, unknown>>, onQuery?: (sql: string, params: unknown[]) => void): PgKnowledgeStore {
  const store = Object.create(PgKnowledgeStore.prototype) as PgKnowledgeStore;
  Object.defineProperty(store, 'conn', { value: stubConn(rows, onQuery) });
  return store;
}

const facadeLookup = (store: PgKnowledgeStore, runId = 'run9', correctionId = 'c1') =>
  store.learningCaseByCorrectionEvent({ orgId: 'org1', region: 'r1' }, 'p1', runId, correctionId);

test('门面：真实原型方法透传完整参数，命中取回个案', () => {
  const seen: Array<{ sql: string; params: unknown[] }> = [];
  const record = facadeLookup(facadeStore([caseRow()], (sql, params) => seen.push({ sql, params })));
  assert.ok(record);
  assert.equal(record.caseId, 'case-1');
  assert.equal(record.proposal?.knowledgeId, 'k-new');
  assert.equal(record.sourceEvent.eventId, EVENT_ID);
  const { sql, params } = seen[0]!;
  assert.match(sql, /event_id=\? LIMIT 2$/);
  assert.deepEqual(params, ['org1', 'r1', 'p1', EVENT_ID]);
});

test('门面：空返回 undefined；歧义/坏行/连接异常原样上抛不吞', () => {
  assert.equal(facadeLookup(facadeStore([])), undefined);
  const ambiguous = [caseRow({ hypothesis_key: 'h1' }), caseRow({ hypothesis_key: 'h2' })];
  assert.throws(() => facadeLookup(facadeStore(ambiguous)), /LEARNING_CASE_EVENT_AMBIGUOUS/);
  assert.throws(() => facadeLookup(facadeStore([caseRow({ source_event: 'not-json' })])), SyntaxError);
  const down = Object.create(PgKnowledgeStore.prototype) as PgKnowledgeStore;
  Object.defineProperty(down, 'conn', { value: { query() { throw new Error('CONN_DOWN'); } } as unknown as PgKnowledgeConn });
  assert.throws(() => facadeLookup(down), /CONN_DOWN/);
  assert.throws(() => facadeLookup(facadeStore([caseRow()]), '', 'c1'), /LEARNING_RUN_ID_INVALID/);
});

test('拼合串歧义：两侧同串与交界重叠在查询前显式拒绝，零查询', () => {
  const pairs: Array<[string, string]> = [
    ['a', 'b:correction:c'],
    ['a:correction:b', 'c'],
    ['a:correction', 'b'],
    ['a', 'correction:b'],
  ];
  for (const [runId, correctionId] of pairs) {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    assert.throws(
      () => lookup(stubConn([caseRow()], (sql, params) => seen.push({ sql, params })), runId, correctionId),
      /LEARNING_CASE_EVENT_AMBIGUOUS/,
    );
    assert.equal(seen.length, 0);
  }
});

test('普通冒号：runId/correctionId 含普通冒号仍唯一核回', () => {
  const eventId = 'revision:run:a:correction:cor:1';
  const row = caseRow({
    event_id: eventId,
    source_event: JSON.stringify({
      eventId, contributor: 'platform-control', projectionVersion: 'l01-case/1',
      kind: 'revision.manual_edited', runId: 'run:a', payloadVersion: 2,
    }),
  });
  const seen: Array<{ sql: string; params: unknown[] }> = [];
  const record = lookup(stubConn([row], (sql, params) => seen.push({ sql, params })), 'run:a', 'cor:1');
  assert.equal(record?.caseId, 'case-1');
  assert.equal(record?.sourceEvent.eventId, eventId);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.params[3], eventId);
});

test('门面：拼合串歧义零查询拒绝，普通冒号正常透传', () => {
  const seen: number[] = [];
  assert.throws(
    () => facadeLookup(facadeStore([caseRow()], () => seen.push(1)), 'a', 'b:correction:c'),
    /LEARNING_CASE_EVENT_AMBIGUOUS/,
  );
  assert.equal(seen.length, 0);
  const eventId = 'revision:run:a:correction:cor:1';
  const row = caseRow({
    event_id: eventId,
    source_event: JSON.stringify({
      eventId, contributor: 'platform-control', projectionVersion: 'l01-case/1',
      kind: 'revision.manual_edited', runId: 'run:a', payloadVersion: 2,
    }),
  });
  const record = facadeLookup(facadeStore([row]), 'run:a', 'cor:1');
  assert.equal(record?.caseId, 'case-1');
});
