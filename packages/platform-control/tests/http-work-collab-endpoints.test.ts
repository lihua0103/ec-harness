/** 工作协作四端点的 HTTP 装配：GET /api/works/:id 在既有记录上叠 revision 与 assignee；
 *  PATCH 修改、POST 改派、GET/POST 评论按工作台合同接线；修订号过期 409 且零写入；
 *  无写权限的角色 403。全部合成夹具与临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'dev:collab-operator', kind: 'operator' };
/** pilot 只有读权限，没有 work.edit / work.assign / work.comment。 */
const pilot: Principal = { actorId: 'dev:collab-pilot', kind: 'operator', role: 'pilot' };

interface Ctx {
  root: string;
  service: PlatformControlService;
  api: RunningWorkbenchApi;
  workId: string;
}

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-work-collab-http-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const project = service.createProject({ name: '协作合成项目' }, operator);
  const work = service.createWork({
    projectId: project.projectId,
    appId: 'listing',
    appVersion: '1.0.0',
    title: '协作工作',
    goal: '旧目标',
  }, operator);
  const api = await startWorkbenchServer({
    service,
    authenticate: (req: IncomingMessage) => (req.headers['x-test-role'] === 'pilot' ? pilot : operator),
  });
  return { root, service, api, workId: work.workId };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const call = async (
  api: RunningWorkbenchApi,
  method: string,
  path: string,
  body?: unknown,
  role?: 'pilot',
) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(role === undefined ? {} : { 'x-test-role': role }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

test('GET /api/works/:id 保留既有字段并叠 revision=1 与 assignee=null', async () => {
  const ctx = await setup();
  try {
    const detail = await call(ctx.api, 'GET', `/api/works/${ctx.workId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.workId, ctx.workId);
    assert.equal(detail.body.title, '协作工作');
    assert.equal(detail.body.goal, '旧目标');
    assert.equal(detail.body.state, 'ACTIVE');
    assert.equal(detail.body.revision, 1);
    assert.equal(detail.body.assignee, null);
  } finally {
    await teardown(ctx);
  }
});

test('PATCH 修改与 POST 改派成功；过期修订号 409 且零写入', async () => {
  const ctx = await setup();
  try {
    const updated = await call(ctx.api, 'PATCH', `/api/works/${ctx.workId}`, {
      title: '新标题',
      expectedRevision: 1,
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.title, '新标题');
    assert.equal(updated.body.revision, 2);

    const stale = await call(ctx.api, 'PATCH', `/api/works/${ctx.workId}`, {
      title: '过期写入',
      expectedRevision: 1,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'WORK_REVISION_STALE');
    const after = await call(ctx.api, 'GET', `/api/works/${ctx.workId}`);
    assert.equal(after.body.title, '新标题', '过期修改零写入');
    assert.equal(after.body.revision, 2);

    const assigned = await call(ctx.api, 'POST', `/api/works/${ctx.workId}/assign`, {
      assignee: 'dev:collab-pilot',
      expectedRevision: 2,
    });
    assert.equal(assigned.status, 200);
    assert.equal(assigned.body.assignee, 'dev:collab-pilot');
    assert.equal(assigned.body.revision, 3);
  } finally {
    await teardown(ctx);
  }
});

test('评论：POST 201 后 GET 列表可见；过期修订号 409 不追加', async () => {
  const ctx = await setup();
  try {
    const created = await call(ctx.api, 'POST', `/api/works/${ctx.workId}/comments`, {
      text: '第一条评论',
      expectedRevision: 1,
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.text, '第一条评论');
    assert.equal(created.body.authorId, operator.actorId);

    const list = await call(ctx.api, 'GET', `/api/works/${ctx.workId}/comments`);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.items.map((item: { text: string }) => item.text), ['第一条评论']);

    await call(ctx.api, 'PATCH', `/api/works/${ctx.workId}`, { title: '推进修订号', expectedRevision: 1 });
    const stale = await call(ctx.api, 'POST', `/api/works/${ctx.workId}/comments`, {
      text: '过期评论',
      expectedRevision: 1,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'WORK_REVISION_STALE');
    const after = await call(ctx.api, 'GET', `/api/works/${ctx.workId}/comments`);
    assert.equal(after.body.items.length, 1, '过期评论零写入');
  } finally {
    await teardown(ctx);
  }
});

test('无写权限的角色改派被拒 403，工作保持不变', async () => {
  const ctx = await setup();
  try {
    const refused = await call(ctx.api, 'POST', `/api/works/${ctx.workId}/assign`, {
      assignee: 'dev:collab-pilot',
      expectedRevision: 1,
    }, 'pilot');
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'PLATFORM_AUTHORIZATION_DENIED');
    const after = await call(ctx.api, 'GET', `/api/works/${ctx.workId}`);
    assert.equal(after.body.assignee, null);
    assert.equal(after.body.revision, 1);
  } finally {
    await teardown(ctx);
  }
});
