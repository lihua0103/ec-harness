/** KNW-17：知识引用四要素展示端点。
 *  覆盖：装配时按事实返回来源/适用性/反例/验证范围；缺失要素如实置 null 并标 unknown；
 *  知识权威服务未装配时按部署缺口回 503，不伪造空引用。全部合成数据/临时目录。 */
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

const operator: Principal = { actorId: 'session:knw-17', kind: 'operator' };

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
  runId: string;
}

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-knw17-'));
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    null,
    new DirectoryAccessPolicy({ allows: () => true }, { testAdapter: true }),
  );
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  service.registerModelCatalog(catalogDraft, operator);
  const run = service.createRun('listing', '1.0.0', { synthetic: true }, operator);
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  return { root, service, api, runId: run.runId };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const call = async (api: RunningWorkbenchApi, path: string) => {
  const response = await fetch(`${api.url}${path}`);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const fact = (runId: string, overrides: Record<string, unknown> = {}) => ({
  runId,
  knowledgeId: 'kn-1',
  revision: 2,
  contentDigest: 'd'.repeat(64),
  citedBy: 'rule-1',
  citedAt: '2026-01-01T00:00:00.000Z',
  locator: 'knowledge:kn-1@2',
  pageSet: 'S1-S3',
  edcFamilies: ['EDC-A'],
  conflictsWith: ['kn-2'],
  validationScope: '已验证 12 例',
  ...overrides,
});

test('KNW-17：装配时返回来源/适用性/反例/验证范围四要素', async () => {
  const ctx = await setup();
  try {
    ctx.service.setKnowledgeAccess({
      runCitationFacts: async () => [fact(ctx.runId)],
    } as unknown as KnowledgeAccess);
    const response = await call(ctx.api, `/api/knowledge/citations?runId=${encodeURIComponent(ctx.runId)}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.items.length, 1);
    assert.deepEqual(response.body.items[0], {
      source: 'knowledge:kn-1@2',
      applicability: '页集合 S1-S3；EDC 族 EDC-A',
      counterExamples: ['kn-2'],
      validationScope: '已验证 12 例',
      unknown: false,
    });
  } finally {
    await teardown(ctx);
  }
});

test('KNW-17：缺失要素置 null 并标 unknown', async () => {
  const ctx = await setup();
  try {
    ctx.service.setKnowledgeAccess({
      runCitationFacts: async () => [fact(ctx.runId, {
        pageSet: undefined,
        edcFamilies: [],
        conflictsWith: [],
        validationScope: undefined,
      })],
    } as unknown as KnowledgeAccess);
    const response = await call(ctx.api, `/api/knowledge/citations?runId=${encodeURIComponent(ctx.runId)}`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.items[0], {
      source: 'knowledge:kn-1@2',
      applicability: null,
      counterExamples: null,
      validationScope: null,
      unknown: true,
    });
  } finally {
    await teardown(ctx);
  }
});

test('KNW-17：知识权威服务未装配时 503 KNOWLEDGE_SERVICE_UNAVAILABLE', async () => {
  const ctx = await setup();
  try {
    const response = await call(ctx.api, `/api/knowledge/citations?runId=${encodeURIComponent(ctx.runId)}`);
    assert.equal(response.status, 503);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.code, 'KNOWLEDGE_SERVICE_UNAVAILABLE');
  } finally {
    await teardown(ctx);
  }
});
