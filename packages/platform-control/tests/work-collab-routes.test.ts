/** 工作协作控制面路由用例：用 node:http 起最小服务，适配层只做「解析方法/路径/query/JSON 体 →
 *  调 handleWorkCollabRequest → 写状态码与 JSON；错误按 http-error-status 的例外表映射」，覆盖四条
 *  路由（PATCH 修改、POST 改派、GET/POST 评论）、201、409 WORK_REVISION_STALE、400 WORK_TITLE_INVALID
 *  / WORK_COMMENT_INVALID、403 无权限与不匹配返回 null。夹具口径同 work-comment-store.test.ts：
 *  真实 PlatformStore 落 $TEMP 临时目录建一条工作。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthorizationError, type Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import { PlatformStore, type WorkRecord } from '../src/store.js';
import { typedErrorCodeStatus } from '../src/http-error-status.js';
import {
  createWorkCollabService,
  type WorkCollabAction,
  type WorkCollabService,
} from '../src/collaboration/work-collab-service.js';
import { handleWorkCollabRequest, matchWorkCollabRoute } from '../src/collaboration/work-collab-routes.js';

const AT = '2026-12-10T00:00:00.000Z';
const operator: Principal = { actorId: 'op-1', kind: 'operator' };
/** 只读账号：能读工作与评论，不能改派、修改或评论。 */
const reader: Principal = { actorId: 'reader-1', kind: 'operator' };

const workRecord = (workId: string, patch: Partial<WorkRecord> = {}): WorkRecord => ({
  workId,
  projectId: 'SYN-001',
  appId: 'listing',
  appVersion: '1.0.0',
  title: '合成工作',
  goal: '旧目标',
  createdBy: 'op-1',
  state: 'ACTIVE',
  createdAt: AT,
  updatedAt: AT,
  ...patch,
});

/** 读请求体：空体给 undefined，非 JSON 由适配层按 REQUEST_JSON_INVALID 拒绝（与本路由无关）。 */
const readJsonBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

const writeJson = (res: ServerResponse, status: number, body: unknown): void => {
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
};

/** 最小适配层：只做协议转换；路由未命中给 404，错误按例外表映射状态码。 */
const startAdapter = async (service: WorkCollabService, principalOf: () => Principal) => {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const segments = url.pathname.split('/').filter(Boolean);
    try {
      const result = await handleWorkCollabRequest(service, {
        method: req.method ?? 'GET',
        segments,
        query: url.searchParams,
        readJsonBody: () => readJsonBody(req),
        principal: principalOf(),
      });
      if (result === null) {
        writeJson(res, 404, { ok: false, code: 'ROUTE_NOT_MATCHED' });
        return;
      }
      writeJson(res, result.status, result.body);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const text = typeof code === 'string' ? code : 'PLATFORM_OPERATION_FAILED';
      writeJson(res, typedErrorCodeStatus(text), { ok: false, code: text, detail: (error as Error).message });
    }
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
};

/** 权限表：操作者四个动作全给，只读账号只有 work.read。 */
const grantsOf = (principal: Principal): readonly WorkCollabAction[] =>
  principal.actorId === reader.actorId ? ['work.read'] : ['work.read', 'work.edit', 'work.assign', 'work.comment'];

/** 一套真实台账 + 服务 + 适配服务；库只有一条工作，临时目录用例结束即删。 */
const rig = async (t: import('node:test').TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-work-collab-'));
  const store = new PlatformStore(join(dir, 'control.sqlite'));
  store.workInsert(workRecord('work-1'));
  const service = createWorkCollabService({
    getWork: (workId) => {
      const work = store.workGet(workId);
      if (work === undefined) throw new PlatformError('WORK_NOT_FOUND', workId);
      return work;
    },
    updateWork: (work, expectedRevision) => store.workUpdate(work, expectedRevision),
    insertComment: (record) => store.workCommentInsert(record),
    commentsForWork: (workId, limit, offset) => store.workCommentsForWork(workId, limit, offset),
    authorize: (principal, action) => {
      if (!grantsOf(principal).includes(action)) throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', action);
    },
    now: () => AT,
  });
  let principal: Principal = operator;
  const api = await startAdapter(service, () => principal);
  t.after(async () => {
    await api.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, service, api, actAs: (next: Principal) => { principal = next; } };
};

const call = async (api: { url: string }, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

test('matchWorkCollabRoute：只认四条方法与路径，其余一律 null', () => {
  assert.deepEqual(matchWorkCollabRoute('PATCH', ['api', 'works', 'w-1']), { op: 'work.update', params: { workId: 'w-1' } });
  assert.deepEqual(matchWorkCollabRoute('POST', ['api', 'works', 'w-1', 'assign']), { op: 'work.assign', params: { workId: 'w-1' } });
  assert.deepEqual(matchWorkCollabRoute('GET', ['api', 'works', 'w-1', 'comments']), { op: 'comment.list', params: { workId: 'w-1' } });
  assert.deepEqual(matchWorkCollabRoute('POST', ['api', 'works', 'w-1', 'comments']), { op: 'comment.add', params: { workId: 'w-1' } });
  // 带不带 api 前缀都认；方法或路径形状不符一律不匹配。
  assert.deepEqual(matchWorkCollabRoute('PATCH', ['works', 'w-1']), { op: 'work.update', params: { workId: 'w-1' } });
  assert.equal(matchWorkCollabRoute('GET', ['api', 'works', 'w-1']), null);
  assert.equal(matchWorkCollabRoute('PUT', ['api', 'works', 'w-1']), null);
  assert.equal(matchWorkCollabRoute('GET', ['api', 'works']), null);
  assert.equal(matchWorkCollabRoute('PATCH', ['api', 'works', 'w-1', 'comments']), null);
  assert.equal(matchWorkCollabRoute('POST', ['api', 'works', 'w-1', 'archive']), null);
  assert.equal(matchWorkCollabRoute('GET', ['api', 'training', 'projects']), null);
});

test('handleWorkCollabRequest：非工作协作路径返回 null，不调服务', async (t) => {
  const { service } = await rig(t);
  const result = await handleWorkCollabRequest(service, {
    method: 'GET',
    segments: ['api', 'works', 'w-1'],
    query: new URLSearchParams(),
    readJsonBody: async () => undefined,
    principal: operator,
  });
  assert.equal(result, null);
});

test('工作视图：带 revision 与 assignee，记录没有修订号字段时按 1', async (t) => {
  const { service } = await rig(t);
  const view = service.workView(operator, 'work-1');
  assert.equal(view.revision, 1);
  assert.equal(view.title, '合成工作');
  assert.equal('assignee' in view, false, '未标注负责人时不补字段');
  assert.throws(() => service.workView(operator, 'work-missing'), (error: { code?: string }) => error.code === 'WORK_NOT_FOUND');
});

test('改派路由：修订号加一且负责人落库，过期修订号 409 且零写入', async (t) => {
  const { api, store } = await rig(t);
  const assigned = await call(api, 'POST', '/api/works/work-1/assign', { assignee: 'alice', expectedRevision: 1 });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.body.assignee, 'alice');
  assert.equal(assigned.body.revision, 2);
  assert.equal(store.workGet('work-1')?.assignee, 'alice', '负责人落库');

  const stale = await call(api, 'POST', '/api/works/work-1/assign', { assignee: 'bob', expectedRevision: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'WORK_REVISION_STALE');
  assert.equal(store.workGet('work-1')?.assignee, 'alice', '过期写零写入');

  const cleared = await call(api, 'POST', '/api/works/work-1/assign', { assignee: null, expectedRevision: 2 });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.assignee, null, 'null 是明确清空负责人');
  assert.equal(cleared.body.revision, 3);
});

test('修改路由：标题与目标都改、只改一项时另一项保留，空标题 400', async (t) => {
  const { api, store } = await rig(t);
  const both = await call(api, 'PATCH', '/api/works/work-1', { title: ' 新标题 ', goal: '新目标', expectedRevision: 1 });
  assert.equal(both.status, 200);
  assert.equal(both.body.title, '新标题', '标题去首尾空白后入库');
  assert.equal(both.body.goal, '新目标');
  assert.equal(both.body.revision, 2);

  const titleOnly = await call(api, 'PATCH', '/api/works/work-1', { title: '只改标题', expectedRevision: 2 });
  assert.equal(titleOnly.status, 200);
  assert.equal(titleOnly.body.goal, '新目标', '未给的 goal 保留原值');
  assert.equal(titleOnly.body.revision, 3);

  const cleared = await call(api, 'PATCH', '/api/works/work-1', { goal: null, expectedRevision: 3 });
  assert.equal(cleared.status, 200);
  assert.equal('goal' in cleared.body, false, 'goal 传 null 是清空，不写 null');
  assert.equal(store.workGet('work-1')?.title, '只改标题');

  const empty = await call(api, 'PATCH', '/api/works/work-1', { title: '   ', expectedRevision: 4 });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.code, 'WORK_TITLE_INVALID');
  assert.equal(store.workGet('work-1')?.title, '只改标题', '空标题零写入');

  const stale = await call(api, 'PATCH', '/api/works/work-1', { title: '过期写', expectedRevision: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'WORK_REVISION_STALE');
});

test('评论路由：列表与新增 201、空白正文 400、过期修订号 409、评论不动工作修订号', async (t) => {
  const { api, store } = await rig(t);
  const empty = await call(api, 'GET', '/api/works/work-1/comments');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.items, []);

  const added = await call(api, 'POST', '/api/works/work-1/comments', { text: ' 请补充依据。 ', expectedRevision: 1 });
  assert.equal(added.status, 201);
  assert.equal(added.body.text, '请补充依据。', '正文去首尾空白后入库');
  assert.equal(added.body.authorId, 'op-1');
  assert.equal(added.body.workId, 'work-1');
  assert.equal(store.workGet('work-1')?.revision, undefined, '评论只追加，不动工作修订号');

  const second = await call(api, 'POST', '/api/works/work-1/comments', { text: '第二条' });
  assert.equal(second.status, 201, 'expectedRevision 可省略');

  const listed = await call(api, 'GET', '/api/works/work-1/comments');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.items.map((item: { text: string }) => item.text), ['请补充依据。', '第二条']);

  const blank = await call(api, 'POST', '/api/works/work-1/comments', { text: '   ' });
  assert.equal(blank.status, 400);
  assert.equal(blank.body.code, 'WORK_COMMENT_INVALID');

  const stale = await call(api, 'POST', '/api/works/work-1/comments', { text: '过期写', expectedRevision: 9 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'WORK_REVISION_STALE');
  assert.equal(store.workCommentsForWork('work-1').items.length, 2, '过期评论零写入');
});

test('无权限的账号改派、修改、评论都 403，读评论仍 200', async (t) => {
  const { api, actAs } = await rig(t);
  actAs(reader);
  const read = await call(api, 'GET', '/api/works/work-1/comments');
  assert.equal(read.status, 200);

  for (const [method, path, body] of [
    ['POST', '/api/works/work-1/assign', { assignee: 'alice', expectedRevision: 1 }],
    ['PATCH', '/api/works/work-1', { title: '新标题', expectedRevision: 1 }],
    ['POST', '/api/works/work-1/comments', { text: '评论' }],
  ] as const) {
    const denied = await call(api, method, path, body);
    assert.equal(denied.status, 403, `${method} ${path} 应 403`);
    assert.equal(denied.body.code, 'PLATFORM_AUTHORIZATION_DENIED');
  }
});

test('不匹配的路径走适配层 404，请求体非对象按入参非法 400', async (t) => {
  const { api } = await rig(t);
  const unknown = await call(api, 'GET', '/api/works/work-1');
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'ROUTE_NOT_MATCHED');

  const badBody = await call(api, 'PATCH', '/api/works/work-1', [1, 2]);
  assert.equal(badBody.status, 400);
  assert.equal(badBody.body.code, 'WORK_INVALID');
});

test('工作不存在沿用 getWork 的既有错误（404）', async (t) => {
  const { api } = await rig(t);
  const missing = await call(api, 'POST', '/api/works/work-missing/comments', { text: '评论' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'WORK_NOT_FOUND');
});
