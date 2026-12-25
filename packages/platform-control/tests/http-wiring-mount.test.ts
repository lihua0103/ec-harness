/** 接线模块在控制面 HTTP 分发处的挂载：交付四轴事实、抽检、审计（含齐全率）、角色评测与 Work
 *  交接都经同一入口转调；未装配台账的训练路由保持既有 404；/api/audit/export 仍走原有分支，
 *  响应头与 NDJSON 正文不变。全部合成夹具与临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';
import type { PlatformStore } from '../src/store.js';
import { createCandidateProvenanceWiring } from '../src/wiring/candidate-provenance-wiring.js';
import { createCandidateProvenanceService } from '../src/delivery/candidate-provenance-service.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'dev:wiring-operator', kind: 'operator' };

interface Ctx {
  root: string;
  service: PlatformControlService;
  api: RunningWorkbenchApi;
  workId: string;
}

/** 合成应用 + 项目 + 一个 Work：交接列表按 Work 归属判定，需要真实台账行。 */
const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-http-wiring-mount-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const project = service.createProject({ name: '接线挂载合成项目' }, operator);
  const work = service.createWork({
    projectId: project.projectId,
    appId: 'listing',
    appVersion: '1.0.0',
    title: '接线挂载工作',
  }, operator);
  const api = await startWorkbenchServer({
    service,
    authenticate: (_req: IncomingMessage) => operator,
  });
  return { root, service, api, workId: work.workId };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const call = async (api: RunningWorkbenchApi, method: string, path: string) => {
  const response = await fetch(`${api.url}${path}`, { method });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
};

test('GET /api/delivery-facts 缺 state 按入参非法拒绝（400）', async () => {
  const ctx = await setup();
  try {
    const missing = await call(ctx.api, 'GET', '/api/delivery-facts?axis=knowledgeState');
    assert.equal(missing.status, 400);
    assert.equal(missing.body?.code, 'DELIVERY_FACT_QUERY_INVALID');
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/spot-checks 空列表返回 200 与 { items: [], total: 0 }', async () => {
  const ctx = await setup();
  try {
    const listed = await call(ctx.api, 'GET', '/api/spot-checks');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body?.items, []);
    assert.equal(listed.body?.total, 0);
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/audit/completeness 响应含 corrupted 与四要素统计', async () => {
  const ctx = await setup();
  try {
    const stats = await call(ctx.api, 'GET', '/api/audit/completeness');
    assert.equal(stats.status, 200);
    assert.equal(stats.body?.total, 0);
    assert.equal(stats.body?.complete, 0);
    assert.equal(stats.body?.ratio, null, '无事件时比例如实为 null');
    assert.equal(stats.body?.corrupted, 0);
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/audit 走接线模块，返回 { items, total }', async () => {
  const ctx = await setup();
  try {
    const listed = await call(ctx.api, 'GET', '/api/audit?limit=10');
    assert.equal(listed.status, 200);
    assert.ok(Array.isArray(listed.body?.items));
    assert.equal(typeof listed.body?.total, 'number');
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/role-evaluation/sets 走接线模块，返回空集合列表', async () => {
  const ctx = await setup();
  try {
    const listed = await call(ctx.api, 'GET', '/api/role-evaluation/sets');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body?.items, []);
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/works/:id/handoffs 走接线模块，返回该 Work 的空交接台账', async () => {
  const ctx = await setup();
  try {
    const listed = await call(ctx.api, 'GET', `/api/works/${ctx.workId}/handoffs`);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body?.items, []);
    assert.equal(listed.body?.total, 0);
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/training/projects 未装配台账时训练路由返回 503', async () => {
  const ctx = await setup();
  try {
    const listed = await call(ctx.api, 'GET', '/api/training/projects');
    assert.equal(listed.status, 503);
    assert.equal(listed.body?.code, 'TRAINING_SERVICE_UNAVAILABLE');
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/audit/export 行为未变：NDJSON 正文与审计头', async () => {
  const ctx = await setup();
  try {
    const response = await fetch(`${ctx.api.url}/api/audit/export?limit=10`);
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/x-ndjson/);
    assert.match(response.headers.get('x-audit-head') ?? '', /^[0-9a-f]{64}$/);
    const lastSequence = Number(response.headers.get('x-audit-last-sequence'));
    assert.ok(Number.isSafeInteger(lastSequence) && lastSequence >= 0);
    // 正文是 NDJSON：每行一个带链摘要的审计条目，不是被接线模块改成的 JSON 对象。
    const lines = text.split('\n').filter((line) => line !== '');
    assert.equal(lines.length, Math.min(lastSequence, 10));
    for (const line of lines) {
      const entry = JSON.parse(line) as Record<string, unknown>;
      assert.match(String(entry.digest), /^[0-9a-f]{64}$/);
      assert.equal(typeof entry.prevDigest, 'string');
    }
  } finally {
    await teardown(ctx);
  }
});

/** 取服务的持久化端口：来源登记在库内完成，HTTP 只读回同一份记录。 */
const stored = (ctx: Ctx): PlatformStore => (ctx.service as unknown as { store: PlatformStore }).store;

test('GET /api/runs/:id/change-report 走接线模块：存在返回 200 且 structure 为 null，不存在 404', async () => {
  const ctx = await setup();
  try {
    const before = ctx.service.createRun('listing', '1.0.0', { goal: '变更前' }, operator);
    const after = ctx.service.createRun('listing', '1.0.0', { goal: '变更后' }, operator);
    const report = await call(
      ctx.api,
      'GET',
      `/api/runs/${before.runId}/change-report?against=${after.runId}`,
    );
    assert.equal(report.status, 200);
    assert.equal(report.body?.fromRunId, before.runId);
    assert.equal(report.body?.toRunId, after.runId);
    const facts = report.body?.facts as { before: Record<string, unknown>; after: Record<string, unknown> };
    // structure 类无数据源：两侧一律 null，不伪造。
    assert.equal(facts.before.structure, null);
    assert.equal(facts.after.structure, null);

    const missing = await call(ctx.api, 'GET', `/api/runs/run-absent/change-report?against=${after.runId}`);
    assert.equal(missing.status, 404);
    assert.equal(missing.body?.code, 'RUN_NOT_FOUND');
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/runs/:id/artifacts/:name/provenance 走接线模块：登记后 200 且无源字段为 null，未登记 404', async () => {
  const ctx = await setup();
  try {
    const run = ctx.service.createRun('listing', '1.0.0', { goal: '来源登记' }, operator);
    const store = stored(ctx);
    const now = () => '2026-12-10T00:00:00.000Z';
    // 登记走模块自身的服务入口（同一份 sourceOf），HTTP 侧再读回同一行。
    const wiring = createCandidateProvenanceWiring({
      db: store.db,
      runGet: (runId) => store.runGet(runId),
      // C-06：夹具按 Run 存在性核对归属（同宿主 getRun 形状）。
      runScopeAuthorize: (principal, runId) => {
        if (store.runGet(runId) === undefined) throw new PlatformError('RUN_NOT_FOUND', runId);
        void principal;
      },
      workGet: (workId) => store.workGet(workId),
      formationLatestByWork: (workId) => store.formationLatestByWork(workId),
      reviewsForRun: (runId) => store.reviewsForRun(runId),
      inputs: (runId, offset, limit) => store.inputs(runId, offset, limit),
      authorize: () => undefined,
      now,
    });
    const service = createCandidateProvenanceService({
      db: store.db,
      sourceOf: (runId) => wiring.sourceOf(runId),
      authorize: () => undefined,
      runScopeAuthorize: () => undefined,
      now,
    });
    service.register(run.runId, 'candidate.json', 'dev:wiring-operator');

    const found = await call(ctx.api, 'GET', `/api/runs/${run.runId}/artifacts/candidate.json/provenance`);
    assert.equal(found.status, 200);
    assert.equal(found.body?.runId, run.runId);
    assert.equal(found.body?.artifactName, 'candidate.json');
    assert.equal(found.body?.completeness && (found.body.completeness as Record<string, unknown>).total, 8);
    const segments = found.body?.segments as Record<string, { facts: Record<string, unknown>; status: string }>;
    // 装配证据与运行期模型选用在库中没有数据源：按 null 如实给出。
    assert.equal(segments.runtimeBundle.facts.assembled, null);
    assert.equal(segments.modelRouting.facts.modelSelections, null);

    const missing = await call(ctx.api, 'GET', `/api/runs/${run.runId}/artifacts/missing.json/provenance`);
    assert.equal(missing.status, 404);
    assert.equal(missing.body?.code, 'CANDIDATE_PROVENANCE_NOT_FOUND');
  } finally {
    await teardown(ctx);
  }
});
