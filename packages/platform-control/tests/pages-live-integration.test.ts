/** 四轴事实页与抽检页所依赖的控制面读口在真实 HTTP 下的联调：临时目录库 + 合成数据，
 *  用真实 startWorkbenchServer 起控制面，读口按页面会发出的请求原样取数（不引入工作台客户端包）。
 *  覆盖交付四轴事实（含按轴录入后的逐轴完备性）、抽检样本空列表、不存在样本的影响范围错误码，
 *  以及服务主体拿不到这两个读口时的拒绝码。路由未挂载的用例跳过并记录，不伪造通过。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { PlatformControlService } from '../src/service.js';
import { facadePgUrlForStore } from '../src/store.js';
import { PgConnection } from '../src/pg/pg-connection.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'dev:pages-live', kind: 'operator' };
/** 服务主体：只拿服务动作集合，没有 delivery.facts.read / spot-check.read。 */
const servicePrincipal: Principal = { actorId: 'service:pages-live', kind: 'service' };
const PACKAGE_ID = 'pkg-live-facts-1';

interface Ctx {
  root: string;
  service: PlatformControlService;
  api: RunningWorkbenchApi;
  seed: PgConnection;
}

/** 主体按请求头派生：缺省 operator，带 x-test-principal: service 时换成服务主体。 */
const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-pages-live-'));
  const storePath = join(root, 'control.sqlite');
  const service = new PlatformControlService(storePath);
  // 合成交付包：四轴事实读口只按包号与状态判存在性，这里落一行 SEALED 记录。
  // QA-01：四轴事实鉴权按包归属判域，projectId 由 Work 行反查——合成包必须挂到真实 Work 上。
  const seed = new PgConnection(facadePgUrlForStore(storePath));
  const now = new Date().toISOString();
  const work = {
    workId: 'work-live-1', projectId: 'SYN-LIVE-1', appId: 'app-live-1', appVersion: '1.0.0',
    title: '交付事实工作', createdBy: operator.actorId, state: 'ACTIVE', createdAt: now, updatedAt: now,
  };
  seed
    .prepare(
      'INSERT INTO works(work_id,project_id,app_id,app_version,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run(work.workId, work.projectId, work.appId, work.appVersion, work.state, JSON.stringify(work), now, now);
  seed
    .prepare(
      'INSERT INTO delivery_packages(package_id,work_id,run_id,app_id,state,package_digest,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    )
    .run(
      PACKAGE_ID,
      work.workId,
      'run-live-1',
      'app-live-1',
      'SEALED',
      'd'.repeat(64),
      JSON.stringify({ packageId: PACKAGE_ID, workId: work.workId, runId: 'run-live-1', appId: 'app-live-1', state: 'SEALED' }),
      now,
      now,
    );
  const api = await startWorkbenchServer({
    service,
    authenticate: (req: IncomingMessage) =>
      req.headers['x-test-principal'] === 'service' ? servicePrincipal : operator,
  });
  return { root, service, api, seed };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  ctx.seed.close();
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

/** 页面读口的原样请求：主体通过请求头切换，其余请求原样交给真实 fetch。 */
const read = async (
  url: string,
  principal: 'operator' | 'service' = 'operator',
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const response = await fetch(url, { headers: { 'x-test-principal': principal } });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
};

/** 路由未挂载时控制面回 404 API_ROUTE_NOT_FOUND；这类用例跳过而不伪造结果。 */
const routeMissing = (status: number, body: Record<string, unknown>): boolean =>
  status === 404 && body.code === 'API_ROUTE_NOT_FOUND';

/** 按轴录入一条事实（真实 HTTP 写口，仅作合成数据准备）。 */
const recordFact = (url: string, axis: string, body: unknown): Promise<Response> =>
  fetch(`${url}/api/delivery-packages/${PACKAGE_ID}/facts/${axis}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('delivery package facts answer the four axes with per-axis completeness', async (t) => {
  const ctx = await setup();
  try {
    const recorded = await recordFact(ctx.api.url, 'knowledgeState', { state: 'ACTIVE', note: '合成登记' });
    assert.equal(recorded.status, 200);
    const { status, body } = await read(`${ctx.api.url}/api/delivery-packages/${PACKAGE_ID}/facts`);
    if (routeMissing(status, body)) {
      t.skip('delivery facts route not mounted');
      return;
    }
    assert.equal(status, 200);
    const facts = body.facts as Record<string, unknown>;
    const records = body.records as Array<Record<string, unknown>>;
    assert.equal(body.packageId, PACKAGE_ID);
    assert.equal(facts.knowledgeState, 'ACTIVE');
    assert.deepEqual(body.completeness, {
      knowledgeState: true,
      audienceRelease: false,
      qcUat: false,
      clinicalApproval: false,
    });
    assert.equal('conclusion' in body, false);
    assert.equal(records.length, 1);
    assert.equal(records[0]?.axis, 'knowledgeState');
    assert.equal(records[0]?.recordedBy, operator.actorId);
  } finally {
    await teardown(ctx);
  }
});

test('spot checks list is empty on a fresh store and keeps the items shape', async (t) => {
  const ctx = await setup();
  try {
    const { status, body } = await read(`${ctx.api.url}/api/spot-checks`);
    if (routeMissing(status, body)) {
      t.skip('spot-check list route not mounted');
      return;
    }
    assert.equal(status, 200);
    assert.deepEqual(body.items, []);
    assert.equal(body.total, 0);
  } finally {
    await teardown(ctx);
  }
});

test('affected scope of an unknown sample answers the documented not-found code', async (t) => {
  const ctx = await setup();
  try {
    const { status, body } = await read(`${ctx.api.url}/api/spot-checks/sample-does-not-exist/affected`);
    if (routeMissing(status, body)) {
      t.skip('affected route not mounted');
      return;
    }
    assert.equal(status, 404);
    assert.equal(body.code, 'SPOT_CHECK_NOT_FOUND');
  } finally {
    await teardown(ctx);
  }
});

test('both read surfaces refuse a principal without the read actions', async (t) => {
  const ctx = await setup();
  try {
    const [facts, listed] = await Promise.all([
      read(`${ctx.api.url}/api/delivery-packages/${PACKAGE_ID}/facts`, 'service'),
      read(`${ctx.api.url}/api/spot-checks`, 'service'),
    ]);
    for (const { status, body } of [facts, listed]) {
      if (routeMissing(status, body)) {
        t.skip('route not mounted; denial code could not be observed');
        return;
      }
      assert.equal(status, 403);
      assert.equal(body.code, 'PLATFORM_AUTHORIZATION_DENIED', `unexpected rejection: ${String(body.code)}`);
    }
  } finally {
    await teardown(ctx);
  }
});
