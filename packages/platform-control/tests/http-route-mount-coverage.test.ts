/** 控制面 HTTP 分发处各族路由的端到端装配覆盖：交付四轴事实、抽检、审计（含齐全率与导出）、
 *  角色评测、Work 交接、就绪条件、工作协作与发现项回答都经真实请求路径转调；
 *  各族补一例无权限 403。全部合成夹具与临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type ServiceOptions } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { PlatformStore } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'dev:route-operator', kind: 'operator' };
/** pilot 只有读权限：没有 work.delivery，也没有 audit.read。 */
const pilot: Principal = { actorId: 'dev:route-pilot', kind: 'operator', role: 'pilot' };
/** qa 只有读权限：run.review / run.answer 都没有。 */
const qa: Principal = { actorId: 'dev:route-qa', kind: 'operator', role: 'qa' };

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
  api: RunningWorkbenchApi;
  workId: string;
  runId: string;
}

/** 合成应用 + 项目 + Work + 一个带发现项的 Run：回答与交接都需要真实台账行。 */
const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-route-mount-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
  } satisfies ServiceOptions);
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const project = service.createProject({ name: '路由覆盖合成项目' }, operator);
  const work = service.createWork({
    projectId: project.projectId,
    appId: 'listing',
    appVersion: '1.0.0',
    title: '路由覆盖工作',
  }, operator);
  const run = service.createWorkRun(work.workId, { goal: '路由覆盖' }, operator);
  const store = (service as unknown as { store: PlatformStore }).store;
  store.findingsReplace(run.runId, [{ key: 'k-1', kind: 'clarification', summary: '口径待确认' }]);
  const api = await startWorkbenchServer({
    service,
    authenticate: (req: IncomingMessage) => {
      const role = req.headers['x-test-role'];
      if (role === 'pilot') return pilot;
      if (role === 'qa') return qa;
      return operator;
    },
  });
  return { root, service, store, api, workId: work.workId, runId: run.runId };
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
  role?: 'pilot' | 'qa',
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

test('GET /api/delivery-facts 缺 state 按入参非法拒绝（400），给全入参返回空页', async () => {
  const ctx = await setup();
  try {
    const missing = await call(ctx.api, 'GET', '/api/delivery-facts?axis=knowledgeState');
    assert.equal(missing.status, 400);
    assert.equal(missing.body?.code, 'DELIVERY_FACT_QUERY_INVALID');
    const listed = await call(ctx.api, 'GET', '/api/delivery-facts?axis=knowledgeState&state=ACTIVE');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body?.items, []);
    assert.equal(listed.body?.total, 0);
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/delivery-packages/:id/facts 未命中交付包按包不存在回 404（非 API_ROUTE_NOT_FOUND）', async () => {
  const ctx = await setup();
  try {
    const facts = await call(ctx.api, 'GET', '/api/delivery-packages/pkg-none/facts');
    assert.equal(facts.status, 404);
    assert.equal(facts.body?.code, 'DELIVERY_PACKAGE_NOT_FOUND');
    assert.notEqual(facts.body?.code, 'API_ROUTE_NOT_FOUND');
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

test('GET /api/audit/completeness 响应含 corrupted 数字', async () => {
  const ctx = await setup();
  try {
    const stats = await call(ctx.api, 'GET', '/api/audit/completeness');
    assert.equal(stats.status, 200);
    assert.equal(stats.body?.total, 0);
    assert.equal(typeof stats.body?.corrupted, 'number');
    assert.equal(stats.body?.corrupted, 0);
    assert.equal(stats.body?.ratio, null);
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/audit 走接线模块返回 { items, total }', async () => {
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
    assert.equal(text.split('\n').filter((line) => line !== '').length, Math.min(lastSequence, 10));
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/role-evaluation/sets 走接线模块返回空集合列表', async () => {
  const ctx = await setup();
  try {
    const listed = await call(ctx.api, 'GET', '/api/role-evaluation/sets');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body?.items, []);
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/works/:id/handoffs 走接线模块返回该 Work 的空交接台账', async () => {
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

test('POST /api/works/:id/handoffs 缺 work.delivery 的角色回 403', async () => {
  const ctx = await setup();
  try {
    const denied = await call(ctx.api, 'POST', `/api/works/${ctx.workId}/handoffs`, {
      counterpart: '对方',
      artifactDigest: 'a'.repeat(64),
    }, 'pilot');
    assert.equal(denied.status, 403);
    assert.equal(denied.body?.code, 'PLATFORM_AUTHORIZATION_DENIED');
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/works/:id/readiness 未登记条件时给分母未知的就绪视图', async () => {
  const ctx = await setup();
  try {
    const readiness = await call(ctx.api, 'GET', `/api/works/${ctx.workId}/readiness`);
    assert.equal(readiness.status, 200);
    assert.equal(readiness.body?.workId, ctx.workId);
    assert.equal(readiness.body?.denominatorKnown, false);
    assert.equal(readiness.body?.ready, false);
  } finally {
    await teardown(ctx);
  }
});

test('POST /api/apps/:id/ready-conditions 登记后 Work 就绪视图拿到已知分母', async () => {
  const ctx = await setup();
  try {
    const registered = await call(ctx.api, 'POST', '/api/apps/listing/ready-conditions', {
      required: ['visit-matrix'],
      approvedExceptions: [],
    });
    assert.equal(registered.status, 201);
    assert.equal(registered.body?.condition?.version, 1);

    const readiness = await call(ctx.api, 'GET', `/api/works/${ctx.workId}/readiness`);
    assert.equal(readiness.status, 200);
    assert.equal(readiness.body?.denominatorKnown, true);
    assert.equal(readiness.body?.expected, 1);
    assert.equal(readiness.body?.received, 0);
  } finally {
    await teardown(ctx);
  }
});

test('工作协作：PATCH /api/works/:id 与评论读写可用，无 work.edit 的角色 403', async () => {
  const ctx = await setup();
  try {
    const updated = await call(ctx.api, 'PATCH', `/api/works/${ctx.workId}`, {
      title: '改过的标题',
      expectedRevision: 1,
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body?.title, '改过的标题');

    const commented = await call(ctx.api, 'POST', `/api/works/${ctx.workId}/comments`, { text: '一条评论' });
    assert.equal(commented.status, 201);
    const comments = await call(ctx.api, 'GET', `/api/works/${ctx.workId}/comments`);
    assert.equal(comments.status, 200);
    assert.equal(comments.body?.items?.length, 1);

    const denied = await call(ctx.api, 'PATCH', `/api/works/${ctx.workId}`, {
      title: '越权改',
      expectedRevision: 2,
    }, 'pilot');
    assert.equal(denied.status, 403);
  } finally {
    await teardown(ctx);
  }
});

test('发现项回答：POST /api/runs/:runId/findings/:key/answer 可用，无 run.review 与 run.answer 的角色 403', async () => {
  const ctx = await setup();
  try {
    const answered = await call(
      ctx.api,
      'POST',
      `/api/runs/${ctx.runId}/findings/k-1/answer`,
      { answer: '按对齐口径', expectedRevision: 0 },
    );
    assert.equal(answered.status, 200);
    assert.equal(answered.body?.id, `${ctx.runId}:k-1`);
    assert.equal(answered.body?.answers?.[0]?.answer, '按对齐口径');

    const denied = await call(
      ctx.api,
      'POST',
      `/api/runs/${ctx.runId}/findings/k-1/answer`,
      { answer: '越权回答', expectedRevision: 1 },
      'qa',
    );
    assert.equal(denied.status, 403);
  } finally {
    await teardown(ctx);
  }
});
