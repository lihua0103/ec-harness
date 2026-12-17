/** ENT-07 用量上报入库与对账端点的 HTTP 接线：
 *  A. 提交回 201 INSERTED，随后 GET 汇总 REPORTED 且 totals 等于上报值；
 *  B. 同 reportId 同内容再提交回 200 SAME，同号不同内容回 409；
 *  C. 对账：期望来源齐全且一致 → RECONCILED，缺来源 → UNKNOWN，用量不等 → DISCREPANCY；
 *  D. 无 run.reconcile 的主体回 403；payload 非法与空期望清单回 400。
 *  全部合成数据/临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:usage-submit', kind: 'operator' };
/** qa 角色只有只读与 metrics.read 动作，没有 run.reconcile。 */
const qa: Principal = { actorId: 'session:usage-submit-qa', kind: 'operator', role: 'qa' };

interface Ctx {
  root: string;
  service: PlatformControlService;
  api: RunningWorkbenchApi;
}

const setup = async (authenticated: Principal = operator): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-usage-submit-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  // 登记/发版/建项目建工作都用 operator；authenticated 只决定 HTTP 端的主体（403 用例用 qa）。
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const api = await startWorkbenchServer({ service, authenticate: () => authenticated });
  return { root, service, api };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const seedWork = (ctx: Ctx): string => {
  const project = ctx.service.createProject({ name: 'Synthetic usage submit project' }, operator);
  const work = ctx.service.createWork({
    projectId: project.projectId,
    appId: 'listing',
    appVersion: '1.0.0',
    title: 'Synthetic usage submit work',
  }, operator);
  return work.workId;
};

const reportBody = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  source: 'gateway',
  roleId: 'clinical.dm',
  modelId: 'deepseek-flash',
  modelVersion: '1',
  completeness: 'COMPLETE',
  payload: { metrics: { tokens: { input: 100, output: 40 } } },
  ...patch,
});

const post = async (api: RunningWorkbenchApi, path: string, body: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const get = async (api: RunningWorkbenchApi, path: string) => {
  const response = await fetch(`${api.url}${path}`);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

test('提交回 201 INSERTED，随后 GET 汇总 REPORTED 且 totals 等于上报值', async () => {
  const ctx = await setup();
  try {
    const workId = seedWork(ctx);
    const submitted = await post(ctx.api, `/api/usage/works/${workId}/reports`, reportBody({ reportId: 'report-1' }));
    assert.equal(submitted.status, 201);
    assert.deepEqual(submitted.body, { outcome: 'INSERTED', reportId: 'report-1' });
    const usage = await get(ctx.api, `/api/usage/works/${workId}`);
    assert.equal(usage.status, 200);
    assert.equal(usage.body.status, 'REPORTED');
    assert.equal(usage.body.reportCount, 1);
    assert.equal(usage.body.totals.inputTokens, 100);
    assert.equal(usage.body.totals.outputTokens, 40);
  } finally {
    await teardown(ctx);
  }
});

test('同 reportId 同内容再提交回 200 SAME', async () => {
  const ctx = await setup();
  try {
    const workId = seedWork(ctx);
    const body = reportBody({ reportId: 'report-1' });
    assert.equal((await post(ctx.api, `/api/usage/works/${workId}/reports`, body)).status, 201);
    const again = await post(ctx.api, `/api/usage/works/${workId}/reports`, body);
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, { outcome: 'SAME', reportId: 'report-1' });
  } finally {
    await teardown(ctx);
  }
});

test('同 reportId 不同内容回 409', async () => {
  const ctx = await setup();
  try {
    const workId = seedWork(ctx);
    assert.equal((await post(ctx.api, `/api/usage/works/${workId}/reports`, reportBody({ reportId: 'report-1' }))).status, 201);
    const conflicting = await post(ctx.api, `/api/usage/works/${workId}/reports`, reportBody({
      reportId: 'report-1',
      payload: { metrics: { tokens: { input: 101, output: 40 } } },
    }));
    assert.equal(conflicting.status, 409);
    assert.equal(conflicting.body.code, 'USAGE_REPORT_CONFLICT');
  } finally {
    await teardown(ctx);
  }
});

test('期望来源齐全且用量一致 → RECONCILED', async () => {
  const ctx = await setup();
  try {
    const workId = seedWork(ctx);
    // 两个都是计量口径来源（自身即实测，两侧同值）；token 合计同为 140，逐来源对平。
    assert.equal((await post(ctx.api, `/api/usage/works/${workId}/reports`, reportBody({ source: 'gateway-metering' }))).status, 201);
    assert.equal((await post(ctx.api, `/api/usage/works/${workId}/reports`, reportBody({
      source: 'metering-proxy',
      payload: { metrics: { tokens: { input: 60, output: 80 } } },
    }))).status, 201);
    const reconciled = await post(ctx.api, `/api/usage/works/${workId}/reconcile`, {
      expectedSources: ['gateway-metering', 'metering-proxy'],
    });
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.workId, workId);
    assert.equal(reconciled.body.status, 'RECONCILED');
    assert.equal(reconciled.body.reportedTotal, 280);
    assert.equal(reconciled.body.actualTotal, 280);
    assert.deepEqual(reconciled.body.missingSources, []);
    assert.deepEqual(reconciled.body.discrepancies, []);
  } finally {
    await teardown(ctx);
  }
});

test('缺一个期望来源 → UNKNOWN 且 missingSources 含它', async () => {
  const ctx = await setup();
  try {
    const workId = seedWork(ctx);
    assert.equal((await post(ctx.api, `/api/usage/works/${workId}/reports`, reportBody({ source: 'gateway-metering' }))).status, 201);
    const reconciled = await post(ctx.api, `/api/usage/works/${workId}/reconcile`, {
      expectedSources: ['gateway-metering', 'ledger'],
    });
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.status, 'UNKNOWN');
    assert.equal(reconciled.body.reportedTotal, null);
    assert.deepEqual(reconciled.body.missingSources, ['ledger']);
  } finally {
    await teardown(ctx);
  }
});

test('上报用量与实耗不等 → DISCREPANCY', async () => {
  const ctx = await setup();
  try {
    const workId = seedWork(ctx);
    // 外部通道 gateway 自称 200（只有上报口径），我方计量实测 140：gateway 逐来源比对不平。
    assert.equal((await post(ctx.api, `/api/usage/works/${workId}/reports`, reportBody({
      source: 'gateway',
      payload: { metrics: { tokens: { input: 160, output: 40 } } },
    }))).status, 201);
    assert.equal((await post(ctx.api, `/api/usage/works/${workId}/reports`, reportBody({
      source: 'metering-proxy',
    }))).status, 201);
    const reconciled = await post(ctx.api, `/api/usage/works/${workId}/reconcile`, {
      expectedSources: ['gateway', 'metering-proxy'],
    });
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.status, 'DISCREPANCY');
    assert.equal(reconciled.body.reportedTotal, 340);
    assert.equal(reconciled.body.actualTotal, 140);
    assert.equal(reconciled.body.discrepancies.length, 1);
    assert.ok(reconciled.body.discrepancies[0].includes('gateway'));
  } finally {
    await teardown(ctx);
  }
});

test('无 run.reconcile 的主体提交回 403', async () => {
  const ctx = await setup(qa);
  try {
    const workId = seedWork(ctx);
    const denied = await post(ctx.api, `/api/usage/works/${workId}/reports`, reportBody({ reportId: 'report-1' }));
    assert.equal(denied.status, 403);
    const reconciled = await post(ctx.api, `/api/usage/works/${workId}/reconcile`, {
      expectedSources: ['gateway'],
    });
    assert.equal(reconciled.status, 403);
  } finally {
    await teardown(ctx);
  }
});

test('payload 非法回 400 USAGE_REPORT_INVALID', async () => {
  const ctx = await setup();
  try {
    const workId = seedWork(ctx);
    const negatives = [
      // 负数 token
      reportBody({ reportId: 'bad-1', payload: { metrics: { tokens: { input: -1, output: 0 } } } }),
      // 未知键
      reportBody({ reportId: 'bad-2', unexpectedKey: true }),
      reportBody({ reportId: 'bad-3', payload: { metrics: { tokens: { input: 1, output: 1 }, surprise: 1 } } }),
      // 缺 modelId
      { source: 'gateway', roleId: 'clinical.dm', payload: { metrics: { tokens: { input: 1, output: 1 } } } },
    ];
    for (const [index, body] of negatives.entries()) {
      const rejected = await post(ctx.api, `/api/usage/works/${workId}/reports`, body);
      assert.equal(rejected.status, 400, `case ${index}`);
      assert.equal(rejected.body.code, 'USAGE_REPORT_INVALID', `case ${index}`);
    }
  } finally {
    await teardown(ctx);
  }
});

test('expectedSources 为空数组回 400 USAGE_RECONCILE_INVALID', async () => {
  const ctx = await setup();
  try {
    const workId = seedWork(ctx);
    const rejected = await post(ctx.api, `/api/usage/works/${workId}/reconcile`, { expectedSources: [] });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'USAGE_RECONCILE_INVALID');
  } finally {
    await teardown(ctx);
  }
});
