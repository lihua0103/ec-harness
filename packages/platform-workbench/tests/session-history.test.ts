/** 历史会话行的身份复用与纯筛选排序（缺陷 3 的可量化依据）。
 *
 *  宿主会话目录在每次会话活动时重投影整份快照（`ids`/`byId` 全为新引用）。页面在每次重投影时
 *  若重建全部行对象，`memo` 行组件全部重渲染，滚动被实时活动打断。`reconcileHistoryRows` 保证
 *  未变的行跨快照仍是同一个对象，这里用引用相等直接验证。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterHistoryRows,
  reconcileHistoryRows,
  type SessionHistoryRow,
  type SessionHistorySnapshotLike,
} from '../src/client/session-history.js';

const summary = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  displayTitle: `会话 ${id}`,
  running: false,
  updatedAt: 1_000,
  ...overrides,
});

const snapshotOf = (rows: ReturnType<typeof summary>[]): SessionHistorySnapshotLike => ({
  ids: rows.map((row) => row.id),
  byId: Object.fromEntries(rows.map((row) => [row.id, row])),
});

const indexRows = (rows: SessionHistoryRow[]) => new Map(rows.map((row) => [row.sessionId, row]));

test('subagent-origin and blank sessions are not continuable conversations', () => {
  const rows = reconcileHistoryRows(new Map(), snapshotOf([
    summary('a'),
    summary('child', { origin: 'subagent' }),
    summary('blank', { blank: true }),
  ]));
  assert.deepEqual(rows.map((row) => row.sessionId), ['a']);
});

test('a missing summary row is skipped instead of painting an empty conversation', () => {
  const rows = reconcileHistoryRows(new Map(), { ids: ['a', 'ghost'], byId: { a: summary('a') } });
  assert.deepEqual(rows.map((row) => row.sessionId), ['a']);
});

test('an unchanged row keeps its object across a whole-catalogue re-projection', () => {
  const first = reconcileHistoryRows(new Map(), snapshotOf([summary('a'), summary('b')]));
  const previous = indexRows(first);
  // The host re-projects the snapshot object on every session activity: same values, new objects.
  const reprojected = reconcileHistoryRows(previous, snapshotOf([summary('a'), summary('b')]));
  assert.equal(reprojected[0], previous.get('a'), 'unchanged row must keep its reference (memo rows stop re-rendering)');
  assert.equal(reprojected[1], previous.get('b'));
});

test('only the row that actually changed gets a new object', () => {
  const previous = indexRows(reconcileHistoryRows(new Map(), snapshotOf([
    summary('a'),
    summary('b', { updatedAt: 1_000 }),
  ])));
  const next = reconcileHistoryRows(previous, snapshotOf([
    summary('a'),
    summary('b', { updatedAt: 2_000 }),
  ]));
  assert.equal(next[0], previous.get('a'));
  assert.notEqual(next[1], previous.get('b'));
  assert.equal(next[1]?.updatedAt, 2_000);
});

test('a cwd appearing or disappearing is a change, an equal cwd is not', () => {
  const previous = indexRows(reconcileHistoryRows(new Map(), snapshotOf([summary('a')])));
  const sameOfAbsent = reconcileHistoryRows(previous, snapshotOf([summary('a')]));
  assert.equal(sameOfAbsent[0], previous.get('a'));
  const withCwd = reconcileHistoryRows(previous, snapshotOf([summary('a', { cwd: '/work/x' })]));
  assert.notEqual(withCwd[0], previous.get('a'));
  assert.equal(withCwd[0]?.cwd, '/work/x');
});

test('status and keyword filters combine and never mutate the input rows', () => {
  const rows: SessionHistoryRow[] = [
    { sessionId: 'a', title: 'Alpha Listing', running: true, updatedAt: 3 },
    { sessionId: 'b', title: 'Beta DVP', ...{ cwd: '/work/beta' }, running: false, updatedAt: 2 },
    { sessionId: 'c', title: 'Gamma Listing', running: false, updatedAt: 1 },
  ];
  const before = rows.map((row) => row.sessionId);
  assert.deepEqual(filterHistoryRows(rows, { query: '', status: 'all', sort: 'recent' }).map((row) => row.sessionId), ['a', 'b', 'c']);
  assert.deepEqual(filterHistoryRows(rows, { query: '', status: 'running', sort: 'recent' }).map((row) => row.sessionId), ['a']);
  assert.deepEqual(filterHistoryRows(rows, { query: 'listing', status: 'all', sort: 'recent' }).map((row) => row.sessionId), ['a', 'c']);
  assert.deepEqual(filterHistoryRows(rows, { query: 'BETA', status: 'all', sort: 'recent' }).map((row) => row.sessionId), ['b'], 'keyword matches cwd case-insensitively');
  assert.deepEqual(filterHistoryRows(rows, { query: 'listing', status: 'idle', sort: 'recent' }).map((row) => row.sessionId), ['c']);
  assert.deepEqual(rows.map((row) => row.sessionId), before, 'input order is untouched');
});

test('title sort is locale-aware and leaves the input array in place', () => {
  const rows: SessionHistoryRow[] = [
    { sessionId: 'z', title: 'zeta', running: false, updatedAt: 1 },
    { sessionId: 'a', title: 'alpha', running: false, updatedAt: 3 },
  ];
  assert.deepEqual(filterHistoryRows(rows, { query: '', status: 'all', sort: 'title' }).map((row) => row.sessionId), ['a', 'z']);
  assert.deepEqual(rows.map((row) => row.sessionId), ['z', 'a']);
});
