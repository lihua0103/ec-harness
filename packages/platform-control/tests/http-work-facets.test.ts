/** WB-10 工作索引控制面：工作可选批次字段、组合筛选与分面。
 *  A. 建三条工作（两个批次、两个应用、同一项目下两个空间）后 facets 五维的 key/count 正确，
 *     projectIds 与 workspaces 带 label；
 *  B. GET /api/works?batch= 与 /api/works/query?batch=&workspaceId= 各只回对应项；
 *  C. 带 batch 的工作创建后读回带 batch；
 *  D. batch 超长或空白被拒（WORK_BATCH_INVALID）。
 *  全部合成数据/临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:work-facets', kind: 'operator' };

interface Ctx {
  root: string;
  service: PlatformControlService;
  api: RunningWorkbenchApi;
}

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-work-facets-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  service.registerApp(draft(), operator);
  service.registerApp(draft('listing-b', '2.0.0'), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  service.setDefaultRelease('listing-b', '2.0.0', { expectedRevision: null }, operator);
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  return { root, service, api };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const call = async (api: RunningWorkbenchApi, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const workIds = (body: { items: Array<{ workId: string }> }): string[] => body.items.map((item) => item.workId);

interface Seeded {
  projectId: string;
  workspaceA: string;
  workspaceB: string;
  workA: string;
  workB: string;
  workC: string;
}

/** 同一项目下两个空间；三条工作分属两个批次、两个应用。 */
const seed = async (ctx: Ctx): Promise<Seeded> => {
  const project = ctx.service.createProject({ name: 'Synthetic facets project' }, operator);
  const dirA = join(ctx.root, 'space-a');
  const dirB = join(ctx.root, 'space-b');
  await mkdir(dirA);
  await mkdir(dirB);
  const workspaceA = await ctx.service.createWorkspace(
    { projectId: project.projectId, name: '空间甲', directory: dirA }, operator);
  const workspaceB = await ctx.service.createWorkspace(
    { projectId: project.projectId, name: '空间乙', directory: dirB }, operator);
  const workA = ctx.service.createWork({
    projectId: project.projectId, appId: 'listing', appVersion: '1.0.0',
    title: '批次一甲', workspaceId: workspaceA.workspaceId, batch: 'batch-1',
  }, operator);
  const workB = ctx.service.createWork({
    projectId: project.projectId, appId: 'listing', appVersion: '1.0.0',
    title: '批次一乙', workspaceId: workspaceB.workspaceId, batch: 'batch-1',
  }, operator);
  const workC = ctx.service.createWork({
    projectId: project.projectId, appId: 'listing-b', appVersion: '2.0.0',
    title: '批次二', batch: 'batch-2',
  }, operator);
  return {
    projectId: project.projectId,
    workspaceA: workspaceA.workspaceId,
    workspaceB: workspaceB.workspaceId,
    workA: workA.workId,
    workB: workB.workId,
    workC: workC.workId,
  };
};

test('facets 五维的 key/count 正确，项目与空间带 label', async () => {
  const ctx = await setup();
  try {
    const seeded = await seed(ctx);
    const response = await call(ctx.api, 'GET', '/api/works/facets');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.states, [{ key: 'ACTIVE', count: 3 }]);
    assert.deepEqual(response.body.appIds, [{ key: 'listing', count: 2 }, { key: 'listing-b', count: 1 }]);
    assert.deepEqual(response.body.projectIds, [{ key: seeded.projectId, count: 3, label: 'Synthetic facets project' }]);
    // 空间 id 是随机 UUID：同计数时按 key 升序，所以断言集合相等并单独核对升序。
    const workspaces: Array<{ key: string }> = response.body.workspaces;
    assert.deepEqual(
      [...workspaces].sort((left, right) => left.key.localeCompare(right.key)),
      [
        { key: seeded.workspaceA, count: 1, label: '空间甲' },
        { key: seeded.workspaceB, count: 1, label: '空间乙' },
      ].sort((left, right) => left.key.localeCompare(right.key)),
    );
    assert.deepEqual(
      workspaces.map((bucket) => bucket.key),
      workspaces.map((bucket) => bucket.key).sort((left, right) => left.localeCompare(right)),
    );
    assert.deepEqual(response.body.batches, [{ key: 'batch-1', count: 2 }, { key: 'batch-2', count: 1 }]);
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/works?batch= 只回该批次的工作', async () => {
  const ctx = await setup();
  try {
    const seeded = await seed(ctx);
    const response = await call(ctx.api, 'GET', '/api/works?batch=batch-1');
    assert.equal(response.status, 200);
    assert.deepEqual(workIds(response.body).sort(), [seeded.workA, seeded.workB].sort());
    assert.equal(response.body.total, 2);
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/works/query?batch=&workspaceId= 只回同时匹配两者的工作', async () => {
  const ctx = await setup();
  try {
    const seeded = await seed(ctx);
    const response = await call(
      ctx.api,
      'GET',
      `/api/works/query?batch=batch-1&workspaceId=${encodeURIComponent(seeded.workspaceB)}`,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(workIds(response.body), [seeded.workB]);
    assert.equal(response.body.nextCursor, null);
  } finally {
    await teardown(ctx);
  }
});

test('带 batch 的工作创建后读回带 batch', async () => {
  const ctx = await setup();
  try {
    const project = ctx.service.createProject({ name: 'Synthetic readback project' }, operator);
    const created = await call(ctx.api, 'POST', '/api/works', {
      projectId: project.projectId,
      appId: 'listing',
      appVersion: '1.0.0',
      title: '读回批次',
      batch: 'batch-readback',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.batch, 'batch-readback');
    const read = await call(ctx.api, 'GET', `/api/works/${created.body.workId}`);
    assert.equal(read.status, 200);
    assert.equal(read.body.batch, 'batch-readback');
  } finally {
    await teardown(ctx);
  }
});

test('batch 超长或空白被拒（WORK_BATCH_INVALID）', async () => {
  const ctx = await setup();
  try {
    const project = ctx.service.createProject({ name: 'Synthetic invalid batch project' }, operator);
    for (const batch of ['   ', 'x'.repeat(201)]) {
      const response = await call(ctx.api, 'POST', '/api/works', {
        projectId: project.projectId,
        appId: 'listing',
        appVersion: '1.0.0',
        title: '非法批次',
        batch,
      });
      assert.equal(response.status, 400);
      assert.equal(response.body.code, 'WORK_BATCH_INVALID');
    }
  } finally {
    await teardown(ctx);
  }
});
