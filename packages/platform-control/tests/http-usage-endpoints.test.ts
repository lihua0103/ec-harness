/** 用量与运行诊断端点（WB-07）的 HTTP 接线：
 *  A. 零报告时用量如实 UNKNOWN、totals 为 null、两维计数为空（不填 0）；
 *  B. 写入一份 COMPLETE 报告后状态为 REPORTED 且合计正确；
 *  C. 零 Run 时诊断各数组为空；
 *  D. 有一个 FAILED Run 时 byState 计 1 且 recentFailures 含它。
 *  全部合成数据/临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { PlatformStore } from '../src/store.js';
import type { UsageReportRecord } from '../src/integration/usage-report-store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:usage-endpoints', kind: 'operator' };
/** 终态事件（run.fail）属于 supervisor 服务动作，operator 主体没有该动作。 */
const supervisor: Principal = { actorId: 'service:usage-endpoints', kind: 'service' };

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
  api: RunningWorkbenchApi;
}

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-usage-endpoints-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  const store = (service as unknown as { store: PlatformStore }).store;
  return { root, service, store, api };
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

const seedWork = (ctx: Ctx): { projectId: string; workId: string } => {
  const project = ctx.service.createProject({ name: 'Synthetic usage project' }, operator);
  const work = ctx.service.createWork({
    projectId: project.projectId,
    appId: 'listing',
    appVersion: '1.0.0',
    title: 'Synthetic usage work',
  }, operator);
  return { projectId: project.projectId, workId: work.workId };
};

const reportOf = (projectId: string, workId: string): UsageReportRecord => ({
  reportId: 'report-1',
  tenantId: 'tenant-1',
  projectId,
  workId,
  runId: null,
  source: 'test-channel',
  roleId: 'clinical.dm',
  modelId: 'deepseek-flash',
  modelVersion: '1',
  completeness: 'COMPLETE',
  payload: JSON.stringify({ metrics: { tokens: { input: 100, output: 40 }, toolCalls: 3 } }),
  payloadDigest: 'digest-1',
  reportedAt: '2026-01-01T00:00:00.000Z',
  receivedAt: '2026-01-01T00:00:01.000Z',
});

test('零报告时用量如实 UNKNOWN、totals 为 null、两维为空', async () => {
  const ctx = await setup();
  try {
    const { workId } = seedWork(ctx);
    const response = await call(ctx.api, 'GET', `/api/usage/works/${workId}`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, {
      status: 'UNKNOWN',
      reportCount: 0,
      totals: null,
      byRole: [],
      byModel: [],
    });
  } finally {
    await teardown(ctx);
  }
});

test('写入一份 COMPLETE 报告后状态 REPORTED 且合计正确', async () => {
  const ctx = await setup();
  try {
    const { projectId, workId } = seedWork(ctx);
    assert.equal(ctx.store.usageReportInsert(reportOf(projectId, workId)), 'INSERTED');
    const response = await call(ctx.api, 'GET', `/api/usage/works/${workId}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.status, 'REPORTED');
    assert.equal(response.body.reportCount, 1);
    assert.equal(response.body.totals.inputTokens, 100);
    assert.equal(response.body.totals.outputTokens, 40);
    assert.equal(response.body.totals.toolCalls, 3);
    assert.deepEqual(response.body.byRole, [{ roleId: 'clinical.dm', reportCount: 1 }]);
    assert.deepEqual(response.body.byModel, [
      { modelId: 'deepseek-flash', modelVersion: '1', reportCount: 1 },
    ]);
  } finally {
    await teardown(ctx);
  }
});

test('零 Run 时诊断各数组为空', async () => {
  const ctx = await setup();
  try {
    const response = await call(ctx.api, 'GET', '/api/usage/diagnosis');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.byState, []);
    assert.deepEqual(response.body.byRole, []);
    assert.deepEqual(response.body.byProject, []);
    assert.deepEqual(response.body.recentFailures, []);
    assert.equal(typeof response.body.generatedAt, 'string');
  } finally {
    await teardown(ctx);
  }
});

test('有一个 FAILED Run 时 byState 计 1 且 recentFailures 含它', async () => {
  const ctx = await setup();
  try {
    const { projectId, workId } = seedWork(ctx);
    const run = ctx.service.createWorkRun(workId, { goal: 'synthetic' }, operator);
    ctx.service.fail(run.runId, run.snapshot.revision, 'SYNTHETIC_FAILURE', supervisor);
    const response = await call(ctx.api, 'GET', '/api/usage/diagnosis');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.byState, [{ key: 'FAILED', count: 1 }]);
    assert.deepEqual(response.body.byProject, [{ key: projectId, count: 1 }]);
    assert.equal(response.body.recentFailures.length, 1);
    assert.equal(response.body.recentFailures[0].runId, run.runId);
    assert.equal(response.body.recentFailures[0].code, 'SYNTHETIC_FAILURE');
  } finally {
    await teardown(ctx);
  }
});
