/** 训练族在控制面 HTTP 分发处的挂载：台账装配时训练路由经接线转调（200）；未装配时按部署缺口
 *  明确回 503（TRAINING_SERVICE_UNAVAILABLE），不混进兜底 404；无权限仍由服务层拒绝（403）。
 *  全部临时目录与合成夹具。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { LocalOperatorPolicy, type Principal } from '../src/policy.js';
import { TrainingLedger } from '../src/training.js';
import { createTrainingWiring } from '../src/wiring/training-wiring.js';

const operator: Principal = { actorId: 'dev:training-operator', kind: 'operator' };
/** 服务主体没有训练读写动作：用于验证鉴权仍在服务层发起，不被挂载层放行。 */
const servicePrincipal: Principal = { actorId: 'service:training-probe', kind: 'service' };

interface Ctx {
  root: string;
  service: PlatformControlService;
  api: RunningWorkbenchApi;
}

/** 台账给定时按启动层的口径装配训练接线（同一台账实例、同一策略）；不给就完全不装配。 */
const setup = async (withLedger: boolean, principal: Principal = operator): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-http-training-'));
  const policy = new LocalOperatorPolicy();
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, policy);
  const api = await startWorkbenchServer({
    service,
    authenticate: (_req: IncomingMessage) => principal,
    ...(withLedger
      ? {
        training: createTrainingWiring({
          ledger: new TrainingLedger(join(root, 'training-ledger.json'), () => '2026-12-10T00:00:00Z'),
          authorize: (who, action, resource) => policy.authorize(who, action, resource),
          now: () => '2026-12-10T00:00:00Z',
        }),
      }
      : {}),
  });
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
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
};

test('GET /api/training/projects 台账装配时经训练接线返回 200 与空清单', async () => {
  const ctx = await setup(true);
  try {
    const listed = await call(ctx.api, 'GET', '/api/training/projects');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body?.items, []);
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/training/projects 未装配台账时回 503 与 TRAINING_SERVICE_UNAVAILABLE', async () => {
  const ctx = await setup(false);
  try {
    const listed = await call(ctx.api, 'GET', '/api/training/projects');
    assert.equal(listed.status, 503);
    assert.equal(listed.body?.code, 'TRAINING_SERVICE_UNAVAILABLE');
  } finally {
    await teardown(ctx);
  }
});

test('GET /api/training/projects 无训练读权限时回 403', async () => {
  const ctx = await setup(true, servicePrincipal);
  try {
    const listed = await call(ctx.api, 'GET', '/api/training/projects');
    assert.equal(listed.status, 403);
    assert.equal(listed.body?.code, 'PLATFORM_AUTHORIZATION_DENIED');
  } finally {
    await teardown(ctx);
  }
});
