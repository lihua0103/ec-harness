import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PlatformApiError, WorkbenchApi as Api } from '../src/api.js';
import {
  appendComment,
  assignRequest,
  commentRows,
  editRequest,
  mergeWork,
  revisionOf,
  workEditDraft,
  writeFailure,
} from '../src/client/work-collab-panel.js';
import type { WorkCommentView, WorkbenchItem } from '../src/api.js';

// The collaboration panel writes against a revision it read first: every request body below is the
// contract with the control plane, so the expected revision, the PATCH verb and the "unassigned is
// null, not an empty string" rule are pinned here rather than left to the component.

interface Seen {
  method: string;
  url: string;
  body: unknown;
}

const capturingApi = (seen: Seen[], respond: (seen: Seen) => { status: number; body: unknown }): Api =>
  new Api('', (async (url: string, init?: { method?: string; body?: string }) => {
    const record: Seen = {
      method: init?.method ?? 'GET',
      url,
      body: init?.body === undefined ? undefined : JSON.parse(init.body),
    };
    seen.push(record);
    const { status, body } = respond(record);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
  }) as never);

const WORK = {
  workId: 'w 1',
  title: '合成工作',
  projectId: 'p1',
  appId: 'listing',
  appVersion: '1.0.0',
  state: 'ACTIVE' as const,
  goal: '旧目标',
  revision: 4,
  assignee: null,
};

test('getWork reads the Work itself and keeps revision/assignee as reported', async () => {
  const seen: Seen[] = [];
  const api = capturingApi(seen, () => ({ status: 200, body: WORK }));
  const work = await api.getWork('w 1');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.method, 'GET');
  assert.equal(seen[0]?.url, '/api/works/w%201');
  assert.equal(seen[0]?.body, undefined);
  assert.equal(work.revision, 4);
  assert.equal(work.assignee, null);
});

test('assignWork posts the assignee together with the expected revision', async () => {
  const seen: Seen[] = [];
  const api = capturingApi(seen, () => ({ status: 200, body: { ...WORK, assignee: 'alice', revision: 5 } }));
  await api.assignWork('w1', { assignee: 'alice', expectedRevision: 4 });
  assert.equal(seen[0]?.method, 'POST');
  assert.equal(seen[0]?.url, '/api/works/w1/assign');
  assert.deepEqual(seen[0]?.body, { assignee: 'alice', expectedRevision: 4 });
  await api.assignWork('w1', { assignee: null, expectedRevision: 5 });
  assert.deepEqual(seen[1]?.body, { assignee: null, expectedRevision: 5 });
});

test('updateWork patches only the edited fields with the expected revision', async () => {
  const seen: Seen[] = [];
  const api = capturingApi(seen, () => ({ status: 200, body: { ...WORK, title: '新标题', revision: 5 } }));
  await api.updateWork('w1', { title: '新标题', expectedRevision: 4 });
  assert.equal(seen[0]?.method, 'PATCH');
  assert.equal(seen[0]?.url, '/api/works/w1');
  assert.deepEqual(seen[0]?.body, { title: '新标题', expectedRevision: 4 });
  await api.updateWork('w1', { goal: null, expectedRevision: 5 });
  assert.deepEqual(seen[1]?.body, { goal: null, expectedRevision: 5 });
});

test('workComments asks for the newest 100 by default and addWorkComment posts the text', async () => {
  const seen: Seen[] = [];
  const comment = {
    commentId: 'c1', workId: 'w1', authorId: 'alice', text: '第一版', createdAt: '2026-12-01T00:00:00.000Z',
  };
  const api = capturingApi(seen, (record) => (record.method === 'GET'
    ? { status: 200, body: { items: [comment] } }
    : { status: 201, body: comment }));
  const page = await api.workComments('w1');
  assert.equal(seen[0]?.method, 'GET');
  assert.equal(seen[0]?.url, '/api/works/w1/comments?limit=100');
  assert.deepEqual(page.items, [comment]);
  const posted = await api.addWorkComment('w1', { text: '第一版', expectedRevision: 4 });
  assert.equal(seen[1]?.method, 'POST');
  assert.equal(seen[1]?.url, '/api/works/w1/comments');
  assert.deepEqual(seen[1]?.body, { text: '第一版', expectedRevision: 4 });
  assert.equal(posted.commentId, 'c1');
});

test('a stale revision surfaces as WORK_REVISION_STALE instead of a silent success', async () => {
  const api = capturingApi([], () => ({ status: 409, body: { code: 'WORK_REVISION_STALE' } }));
  await assert.rejects(
    () => api.updateWork('w1', { title: 'x', expectedRevision: 1 }),
    (reason: unknown) => reason instanceof PlatformApiError && reason.code === 'WORK_REVISION_STALE' && reason.status === 409,
  );
});

test('the query carries an assignee filter only when one is chosen', async () => {
  const seen: Seen[] = [];
  const api = capturingApi(seen, () => ({ status: 200, body: { items: [], nextCursor: null } }));
  await api.queryWorks({ projectId: 'p1', assignee: 'alice' });
  await api.queryWorks({ projectId: 'p1', assignee: '' });
  const withFilter = new URLSearchParams(seen[0]!.url.slice(seen[0]!.url.indexOf('?') + 1));
  const withoutFilter = new URLSearchParams(seen[1]!.url.slice(seen[1]!.url.indexOf('?') + 1));
  assert.equal(withFilter.get('assignee'), 'alice');
  assert.equal(withoutFilter.has('assignee'), false);
});

test('writeFailure separates a stale revision from every other failure (QA-01: human message)', () => {
  assert.deepEqual(writeFailure(new PlatformApiError('WORK_REVISION_STALE', 409)), { stale: true, message: '内容已被他人修改，请刷新后重试。' });
  assert.equal(writeFailure(new PlatformApiError('WORK_TITLE_INVALID', 400)).stale, false);
  assert.deepEqual(writeFailure(new Error('boom')), { stale: false, message: 'boom' });
  assert.equal(writeFailure('raw').stale, false);
});

test('revisionOf never invents a revision the read did not report', () => {
  const work: WorkbenchItem = { ...WORK, revision: undefined };
  assert.equal(revisionOf(work), null);
  assert.equal(revisionOf(null), null);
  assert.equal(revisionOf({ ...WORK, revision: 0 }), 0);
  assert.equal(revisionOf({ ...WORK, revision: 2.5 }), null);
});

test('mergeWork keeps fields the write response omitted and honours an explicit null assignee', () => {
  const previous: WorkbenchItem = { ...WORK, assignee: 'alice', revision: 4 };
  const merged = mergeWork(previous, { ...WORK, title: '新标题', revision: undefined, goal: undefined, assignee: null });
  assert.equal(merged.title, '新标题');
  assert.equal(merged.goal, previous.goal);
  assert.equal(merged.assignee, null);
  assert.equal(merged.revision, 4);
  // A response for another Work replaces the local copy instead of blending two Works.
  assert.equal(mergeWork(previous, { ...WORK, workId: 'w2' }).workId, 'w2');
});

test('commentRows marks edited and withdrawn comments and keeps the server order', () => {
  const items: WorkCommentView[] = [
    { commentId: 'c1', workId: 'w1', authorId: 'a', text: '一', createdAt: '2026-12-01T00:00:00.000Z', editedAt: '2026-12-01T01:00:00.000Z' },
    { commentId: 'c2', workId: 'w1', authorId: 'b', text: '二', createdAt: '2026-12-02T00:00:00.000Z', withdrawnAt: '2026-12-03T00:00:00.000Z' },
  ];
  const rows = commentRows(items);
  assert.deepEqual(rows.map((row) => [row.commentId, row.edited, row.withdrawn]), [['c1', true, false], ['c2', false, true]]);
});

test('appendComment de-duplicates by commentId and orders by createdAt', () => {
  const first: WorkCommentView = { commentId: 'c1', workId: 'w1', authorId: 'a', text: '一', createdAt: '2026-12-02T00:00:00.000Z' };
  const second: WorkCommentView = { commentId: 'c2', workId: 'w1', authorId: 'a', text: '二', createdAt: '2026-12-01T00:00:00.000Z' };
  assert.deepEqual(appendComment([first], second).map((item) => item.commentId), ['c2', 'c1']);
  assert.equal(appendComment([first], { ...first, text: '改' }).length, 1);
  assert.equal(appendComment([first], { ...first, text: '改' })[0]?.text, '改');
});

test('editRequest sends only changed fields, refuses an empty title and an unknown revision', () => {
  const work: WorkbenchItem = { ...WORK, revision: 4, goal: '旧目标' };
  assert.deepEqual(editRequest(work, workEditDraft(work)), null, 'no change means no request');
  assert.deepEqual(editRequest(work, { title: '新标题', goal: '旧目标' }), { title: '新标题', expectedRevision: 4 });
  assert.deepEqual(editRequest(work, { title: work.title, goal: '' }), { goal: null, expectedRevision: 4 });
  assert.equal(editRequest(work, { title: '   ', goal: '' }), null, 'a blank title is refused locally');
  assert.equal(editRequest({ ...work, revision: undefined }, { title: '新标题', goal: '' }), null);
});

test('assignRequest trims the input and turns an empty value into an explicit unassign', () => {
  assert.deepEqual(assignRequest(' alice ', 4), { assignee: 'alice', expectedRevision: 4 });
  assert.deepEqual(assignRequest('   ', 4), { assignee: null, expectedRevision: 4 });
});

test('collab panel reads are sequence-guarded and cleared per workId so stale responses never cross works (W-04)', async () => {
  const text = await readFile(new URL('../src/client/work-collab-panel.tsx', import.meta.url), 'utf8');
  for (const hook of ['function useWorkRead', 'function useCommentsRead', 'function useShareRead']) {
    const start = text.indexOf(hook);
    assert.notEqual(start, -1, `missing ${hook}`);
    const body = text.slice(start, start + 1400);
    assert.match(body, /const seq = \+\+seqRef\.current/, `${hook} 必须给每次读取记序号`);
    assert.match(body, /if \(seqRef\.current !== seq\) return/, `${hook} 的过期响应必须丢弃`);
    assert.match(body, /useEffect\(\(\) => \{[\s\S]*?void reload\(\)[\s\S]*?\}, \[reload, token\]\)/, `${hook} 重读入口在 effect 中`);
  }
  // workId 切换时三个读取状态一律清空：旧工作的 scope 不得留给 submitShare 写到新工作。
  assert.match(text, /setWork\(null\)/);
  assert.match(text, /setItems\(null\)/);
  assert.match(text, /setScope\(null\)/);
});
