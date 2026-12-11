/** 控制面工作台运行数据接线（E5–E9）：
 *  A. E9 不存在的 Run 按 RUN_NOT_FOUND 如实 404；
 *  B. E5 未装配知识访问面时按部署降级 503；
 *  C. E7 带 workId 返回 { items } 形状；
 *  D. E6 对不存在的项目按无档案处理（200，只含 projectId）；
 *  E. service 主体访问 Work 级端点被项目作用域策略拒绝（403）。
 *  全部合成数据/临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { DirectoryAccessPolicy } from '../src/identity-access.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:run-data', kind: 'operator' };
const serviceActor: Principal = { actorId: 'service:run-data', kind: 'service' };

const catalogDraft = {
  catalogId: 'test.catalog',
  runtimeBundleDigest: 'b'.repeat(64),
  defaultSelectionId: 'model.flash',
  entries: [
    {
      selectionId: 'model.flash',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      displayName: 'DeepSeek-V4.1-Flash',
      adapter: 'dsh-llm-deepseek',
      enabled: true,
      verification: 'provider-declared',
      parameters: { maxTokens: true },
    },
  ],
};

interface Ctx {
  root: string;
  service: PlatformControlService;
  api: RunningWorkbenchApi;
}

const setup = async (authenticate: () => Principal = () => operator): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-data-'));
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    null,
    new DirectoryAccessPolicy({ allows: () => true }, { testAdapter: true }),
  );
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  service.registerModelCatalog(catalogDraft, operator);
  const api = await startWorkbenchServer({ service, authenticate });
  return { root, service, api };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const call = async (api: RunningWorkbenchApi, method: string, path: string) => {
  const response = await fetch(`${api.url}${path}`, { method });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

/** 用 operator 建一个项目与一条 Work，供 Work 级端点使用。 */
const seedWork = (service: PlatformControlService): { projectId: string; workId: string } => {
  const project = service.createProject({ name: 'Synthetic project' }, operator);
  const work = service.createWork({
    projectId: project.projectId,
    appId: 'listing',
    appVersion: '1.0.0',
    title: 'Synthetic work',
  }, operator);
  return { projectId: project.projectId, workId: work.workId };
};

test('E9：不存在的 Run 返回 404 RUN_NOT_FOUND', async () => {
  const ctx = await setup();
  try {
    const response = await call(ctx.api, 'GET', '/api/runs/does-not-exist/model-route');
    assert.equal(response.status, 404);
    assert.equal(response.body.code, 'RUN_NOT_FOUND');
    assert.equal(response.body.ok, false);
  } finally {
    await teardown(ctx);
  }
});

test('E5：未装配知识访问面时 503 KNOWLEDGE_SERVICE_UNAVAILABLE', async () => {
  const ctx = await setup();
  try {
    const response = await call(ctx.api, 'GET', '/api/coverage-matrix');
    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'KNOWLEDGE_SERVICE_UNAVAILABLE');
  } finally {
    await teardown(ctx);
  }
});

test('E7：带 workId 返回 { items } 形状', async () => {
  const ctx = await setup();
  try {
    const { workId } = seedWork(ctx.service);
    const response = await call(ctx.api, 'GET', `/api/issues?workId=${encodeURIComponent(workId)}`);
    assert.equal(response.status, 200);
    assert.ok(Array.isArray(response.body.items));
  } finally {
    await teardown(ctx);
  }
});

test('E6：不存在的项目按无档案处理，只回 projectId', async () => {
  const ctx = await setup();
  try {
    ctx.service.setKnowledgeAccess({
      projectProfile: async () => { throw new Error('KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND'); },
    } as unknown as KnowledgeAccess);
    const response = await call(ctx.api, 'GET', '/api/projects/missing-project/profile');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { projectId: 'missing-project' });
  } finally {
    await teardown(ctx);
  }
});

test('E7：service 主体访问 Work 级端点被拒绝（403）', async () => {
  const ctx = await setup(() => serviceActor);
  try {
    const { workId } = seedWork(ctx.service);
    const response = await call(ctx.api, 'GET', `/api/issues?workId=${encodeURIComponent(workId)}`);
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'PLATFORM_PROJECT_ACCESS_DENIED');
  } finally {
    await teardown(ctx);
  }
});
