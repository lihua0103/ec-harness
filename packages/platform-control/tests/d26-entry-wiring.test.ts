// D26 验收（P 泳道）：入口接线 —— HTTP 与 cordis 的 createWork/createRun/createRetry 补传 D20
// 参数（场景/风险等级、幂等键），授权复核上下文只来自认证主体；缺省按 D20 默认语义并在响应/
// 审计可见；场景准入在重试路径同样生效。
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import Tools from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import * as Plugin from '../src/cordis.ts';
import { PlatformControlService, type ScenarioAdmissionRequest } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { type Principal } from '../src/policy.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { createFixtureDatabase } from './pg-fixture.js';
import { draft } from './helpers.js';

// 本套件测的就是门面克隆路径：在任何 store/service 构造之前显式切回，跑完恢复。
process.env.EC_TEST_CONTROL_FACADE = 'clone';
after(() => { delete process.env.EC_TEST_CONTROL_FACADE; });

const operator: Principal = { actorId: 'session:d26-http', kind: 'operator' };

// 控制存储 PG 已成唯一口径（SQLite 回落已删除）：cordis bundle 装配缺 PG 连接即拒绝启动。
// 本套件自给自足——经隔离守卫取本轮唯一连接参数（缺本轮标志或不一致直接抛错，绝不回落
// 连共享/普通 PG），随机唯一名测试库经统一建库入口 before 自建（建库即记账延迟删库）；
// 门面库由存储路径派生，库段只提供同机坐标并作 bundle PG 门禁。
const pg = requireIsolatedPg();
const connectionString = (database: string): string => {
  const url = new URL(pg.url);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
};
const DB_NAME = `ecctlx_d26_${process.pid}_${randomBytes(3).toString('hex')}`;
const DB_URL = connectionString(DB_NAME);

before(() => {
  createFixtureDatabase({ prefix: 'd26', name: DB_NAME });
});

const code = (expected: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === expected;

/** 场景准入策略表：只有「高风险的 Listing 生产场景、操作者角色」被准许。 */
const matrix = (request: ScenarioAdmissionRequest) =>
  request.scenario === 'listing-production' && request.riskLevel === 'high' && request.role === 'operator'
    ? { allowed: true }
    : { allowed: false, reason: `MATRIX_MISS:${request.scenario}/${request.riskLevel}/${request.role}` };

const call = async (api: RunningWorkbenchApi, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const setupHttp = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d26-http-'));
  const service = new PlatformControlService(join(root, 'control.store'));
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  service.setScenarioAdmissionPolicy(matrix);
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  return { root, service, api };
};

const createWork = async (api: RunningWorkbenchApi, title: string) => {
  const work = await call(api, 'POST', '/api/works', {
    projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title,
  });
  assert.equal(work.status, 201);
  return work.body as { workId: string };
};
const audits = (service: PlatformControlService) => service.audit(0, 100, operator).items;

test('D26/HTTP: work-run 创建接线场景/风险/幂等键，响应与审计对同一事实可见；默认值按 D20 语义判定', async () => {
  const { root, service, api } = await setupHttp();
  try {
    const work = await createWork(api, 'D26 准入工作');
    const created = await call(api, 'POST', `/api/works/${work.workId}/runs`, {
      input: { goal: 'D26 准入运行' },
      scenario: 'listing-production',
      riskLevel: 'high',
      idempotencyKey: 'idem-http-1',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    // 幂等键随 Run 记录持久，响应可见。
    assert.equal(created.body.idempotencyKey, 'idem-http-1');
    // 授权复核上下文来自认证主体，不是请求体。
    assert.deepEqual(created.body.admission, {
      scenario: 'listing-production',
      riskLevel: 'high',
      idempotencyKey: 'idem-http-1',
      role: 'operator',
      actorId: operator.actorId,
      policyConfigured: true,
    });
    const grants = audits(service).filter((entry) => entry.action === 'RUN_SCENARIO_ADMISSION_GRANTED');
    assert.equal(grants.length, 1, '准入结论落审计');
    assert.equal(grants[0].target, created.body.runId);
    assert.deepEqual(grants[0].details, {
      appId: 'listing',
      appVersion: '1.0.0',
      plugins: [{ pluginId: 'plugin-listing', pluginVersion: '1.0.0' }],
      scenario: 'listing-production',
      projectId: 'SYN-001',
      workId: work.workId,
      role: 'operator',
      riskLevel: 'high',
      actorId: operator.actorId,
    });

    // 缺省：按 D20 默认语义（default/standard）判定，策略拒绝即拒绝并留审计。
    const workDefault = await createWork(api, 'D26 缺省工作');
    const denied = await call(api, 'POST', `/api/works/${workDefault.workId}/runs`, { input: { goal: '缺省' } });
    assert.equal(denied.status, 409);
    assert.equal(denied.body.code, 'RUN_SCENARIO_ADMISSION_DENIED');
    const denials = audits(service).filter((entry) => entry.action === 'RUN_SCENARIO_ADMISSION_DENIED');
    assert.equal(denials.length, 1);
    const denial = denials[0].details as Record<string, unknown>;
    assert.equal(denial.scenario, 'default');
    assert.equal(denial.riskLevel, 'standard');
    assert.equal(denial.role, 'operator');
    assert.match(String(denial.reason), /MATRIX_MISS:default\/standard\/operator/);

    // 请求体声明身份（role/actorId）被明确拒绝，不静默忽略、不落任何 Run。
    const before = service.listRuns(undefined, 0, 100, operator).total;
    const identity = await call(api, 'POST', `/api/works/${work.workId}/runs`, {
      input: { goal: '冒充身份' },
      scenario: 'listing-production',
      riskLevel: 'high',
      role: 'service',
    });
    assert.equal(identity.status, 400);
    assert.equal(identity.body.code, 'RUN_AUTHORIZATION_CONTEXT_INVALID');
    assert.equal(service.listRuns(undefined, 0, 100, operator).total, before, '冒充身份的请求零写入');
    const actor = await call(api, 'POST', `/api/works/${work.workId}/runs`, {
      input: { goal: '冒充 actor' }, actorId: 'user:someone-else',
    });
    assert.equal(actor.body.code, 'RUN_AUTHORIZATION_CONTEXT_INVALID');

    // 非法标签：400，审计留痕（不静默改写成默认值）。
    const invalid = await call(api, 'POST', `/api/works/${work.workId}/runs`, {
      input: { goal: '非法标签' }, scenario: 'bad scenario!',
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'RUN_SCENARIO_ADMISSION_INVALID');
    assert.equal(audits(service).filter((entry) => entry.action === 'RUN_SCENARIO_ADMISSION_INVALID').length, 1);

    // 幂等：另一个 Work 用同一键提交 → 409 并按既有 Run 拒绝（不产生第二次执行）。
    const workDup = await createWork(api, 'D26 幂等工作');
    const duplicate = await call(api, 'POST', `/api/works/${workDup.workId}/runs`, {
      input: { goal: '重复键' },
      scenario: 'listing-production',
      riskLevel: 'high',
      idempotencyKey: 'idem-http-1',
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.code, 'RUN_IDEMPOTENCY_CONFLICT');
    const dupAudit = audits(service).find((entry) => entry.action === 'RUN_IDEMPOTENCY_DUPLICATE_REJECTED');
    assert.ok(dupAudit, '重复提交留审计');
    assert.equal((dupAudit!.details as { existingRunId?: string }).existingRunId, created.body.runId);

    // 未装配策略的部署：不伪造「已判定」，响应如实标注 policyConfigured=false。
    service.setScenarioAdmissionPolicy(null);
    const workNoPolicy = await createWork(api, 'D26 无策略工作');
    const unjudged = await call(api, 'POST', `/api/works/${workNoPolicy.workId}/runs`, { input: { goal: '无策略' } });
    assert.equal(unjudged.status, 201);
    assert.equal(unjudged.body.admission.policyConfigured, false);
    assert.equal(unjudged.body.admission.scenario, 'default');
    assert.equal(unjudged.body.admission.riskLevel, 'standard');
    assert.equal(unjudged.body.admission.idempotencyKey, null);
    assert.equal(
      audits(service).filter((entry) => entry.target === unjudged.body.runId && entry.action === 'RUN_SCENARIO_ADMISSION_GRANTED').length,
      0,
      '没有判定就没有「已准入」审计',
    );
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D26/HTTP: 重试入口接线相同参数；重试是新 Run，场景准入与幂等键同样生效', async () => {
  const { root, service, api } = await setupHttp();
  try {
    const work = await createWork(api, 'D26 重试工作');
    const first = await call(api, 'POST', `/api/works/${work.workId}/runs`, {
      input: { goal: '重试前运行' },
      scenario: 'listing-production',
      riskLevel: 'high',
    });
    assert.equal(first.status, 201);
    const cancelled = await call(api, 'POST', `/api/runs/${first.body.runId}/cancel`, {
      expectedRevision: first.body.snapshot.revision,
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.record.snapshot.state, 'CANCELLED');

    // 重试缺省标签 → 按 default/standard 判定，策略拒绝。
    const denied = await call(api, 'POST', `/api/runs/${first.body.runId}/retry`, {});
    assert.equal(denied.status, 409);
    assert.equal(denied.body.code, 'RUN_SCENARIO_ADMISSION_DENIED');

    // 带齐声明与幂等键 → 201；新 Run 上有独立准入审计。
    const retried = await call(api, 'POST', `/api/runs/${first.body.runId}/retry`, {
      scenario: 'listing-production',
      riskLevel: 'high',
      idempotencyKey: 'retry-http-1',
      role: 'service',
    });
    assert.equal(retried.body.code, 'RUN_AUTHORIZATION_CONTEXT_INVALID', '重试同样拒绝请求体身份');
    const ok = await call(api, 'POST', `/api/runs/${first.body.runId}/retry`, {
      scenario: 'listing-production',
      riskLevel: 'high',
      idempotencyKey: 'retry-http-1',
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.notEqual(ok.body.runId, first.body.runId);
    assert.equal(ok.body.idempotencyKey, 'retry-http-1');
    assert.equal(ok.body.admission.scenario, 'listing-production');
    assert.equal(ok.body.admission.role, 'operator');
    const grant = audits(service).find(
      (entry) => entry.action === 'RUN_SCENARIO_ADMISSION_GRANTED' && entry.target === ok.body.runId,
    );
    assert.ok(grant, '重试的新 Run 有自己的准入审计');
    assert.equal((grant!.details as { actorId?: string }).actorId, operator.actorId);
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D26/service: 重试幂等键跨 Work 去重；重试判定失败不落 Run、审计记录拒绝事实', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d26-retry-'));
  const service = new PlatformControlService(join(root, 'control.store'));
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    service.setScenarioAdmissionPolicy(matrix);
    const workA = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 'A' }, operator);
    const workB = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 'B' }, operator);
    const runA = service.createWorkRun(workA.workId, { goal: 'A1' }, operator, {
      scenario: 'listing-production', riskLevel: 'high',
    });
    const runB = service.createWorkRun(workB.workId, { goal: 'B1' }, operator, {
      scenario: 'listing-production', riskLevel: 'high',
    });
    for (const run of [runA, runB]) {
      const current = service.getRun(run.runId, operator);
      service.cancelRun(run.runId, current.snapshot.revision, operator);
    }
    const retryA = service.retryRun(runA.runId, operator, {
      scenario: 'listing-production', riskLevel: 'high', idempotencyKey: 'retry-dup',
    });
    assert.equal(retryA.idempotencyKey, 'retry-dup');
    assert.throws(
      () => service.retryRun(runB.runId, operator, {
        scenario: 'listing-production', riskLevel: 'high', idempotencyKey: 'retry-dup',
      }),
      code('RUN_IDEMPOTENCY_CONFLICT'),
    );
    assert.ok(
      service.audit(0, 100, operator).items.some((entry) => entry.action === 'RUN_IDEMPOTENCY_DUPLICATE_REJECTED'),
      '重复重试留审计',
    );

    // 重试判定被拒：重试本身不落 Run（原 Run 仍 CANCELLED），审计记录拒绝原因。
    service.cancelRun(retryA.runId, service.getRun(retryA.runId, operator).snapshot.revision, operator);
    assert.throws(
      () => service.retryRun(retryA.runId, operator),
      code('RUN_SCENARIO_ADMISSION_DENIED'),
    );
    assert.equal(service.getRun(retryA.runId, operator).snapshot.state, 'CANCELLED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

// ── cordis 工具面接线（真实宿主注册，直接调用工具体）────────────────────────────
const callTool = async (
  ctx: Context,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  const tool = ctx.tools.get(name);
  assert.ok(tool, `${name} 已注册`);
  const exec = {
    agent: { session: { header: { id: 'session:d26-cordis' } } },
  } as unknown as Parameters<NonNullable<typeof tool>['execute']>[1];
  const text = await tool!.execute(args as never, exec);
  return JSON.parse(text as unknown as string) as Record<string, unknown>;
};

test('D26/cordis: work_run_create / run_create / run_retry 工具补传 D20 参数，对账与冻结清单只读开放', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-control-d26-cordis-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  const ctx = new Context();
  try {
    // alpha.4 SystemPrompt 需要 sessionProjections 服务链，测试装配解析不到；本用例不依赖 prompt 内容。
    ctx.provide('systemPrompt', { tools: () => () => {} } satisfies Pick<Context['systemPrompt'], 'tools'>);
    await ctx.plugin(Tools);
    // alpha.4 工具查找经挂载的根注册表解析，与宿主一致装上原生注册表。
    ctx.tools.setRoot(new NativeToolRegistry());
    const fiber = ctx.plugin(Plugin, { controlPgUrl: DB_URL });
    await fiber;
    const service = ctx.platformControl;
    service.registerApp(draft(), { actorId: 'session:d26-cordis', kind: 'operator' });
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, { actorId: 'session:d26-cordis', kind: 'operator' });
    service.setScenarioAdmissionPolicy(matrix);
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: 'cordis 工作' },
      { actorId: 'session:d26-cordis', kind: 'operator' },
    );

    const workRun = await callTool(ctx, 'platform_work_run_create', {
      workId: work.workId,
      inputJson: JSON.stringify({ goal: '工具面运行' }),
      scenario: 'listing-production',
      riskLevel: 'high',
      idempotencyKey: 'idem-tool-work',
    });
    assert.equal((workRun.snapshot as { state?: string }).state, 'QUEUED');
    assert.equal(workRun.idempotencyKey, 'idem-tool-work');
    const deniedTool = await callTool(ctx, 'platform_work_run_create', {
      workId: work.workId,
      inputJson: JSON.stringify({ goal: 'x' }),
      scenario: 'listing-production',
      riskLevel: 'high',
      idempotencyKey: 'idem-tool-work',
    });
    assert.equal(deniedTool.code, 'WORK_ACTIVE_RUN_EXISTS');

    const appRun = await callTool(ctx, 'platform_run_create', {
      appId: 'listing',
      appVersion: '1.0.0',
      inputJson: JSON.stringify({ goal: '直接创建' }),
      scenario: 'listing-production',
      riskLevel: 'high',
      idempotencyKey: 'idem-tool-app',
    });
    assert.equal(appRun.idempotencyKey, 'idem-tool-app');
    const dupApp = await callTool(ctx, 'platform_run_create', {
      appId: 'listing',
      appVersion: '1.0.0',
      inputJson: JSON.stringify({ goal: '重复' }),
      scenario: 'listing-production',
      riskLevel: 'high',
      idempotencyKey: 'idem-tool-app',
    });
    assert.equal(dupApp.code, 'RUN_IDEMPOTENCY_CONFLICT');

    // 重试工具：终态后带幂等键与声明创建新 Run。
    const appRunRecord = service.getRun(String(appRun.runId), { actorId: 'session:d26-cordis', kind: 'operator' });
    service.cancelRun(appRunRecord.runId, appRunRecord.snapshot.revision, { actorId: 'session:d26-cordis', kind: 'operator' });
    const retriedTool = await callTool(ctx, 'platform_run_retry', {
      runId: appRunRecord.runId,
      scenario: 'listing-production',
      riskLevel: 'high',
      idempotencyKey: 'idem-tool-retry',
    });
    assert.equal(retriedTool.idempotencyKey, 'idem-tool-retry');
    assert.notEqual(retriedTool.runId, appRunRecord.runId);

    // 只读工具：对账与候选冻结清单。
    const reconcile = await callTool(ctx, 'platform_outbox_reconcile', { limit: 50 });
    assert.ok((reconcile.dispatch as { items?: unknown[] }).items !== undefined);
    assert.ok((reconcile.verdict as { limits?: string[] }).limits!.length >= 3, '读不到的字段被如实标注');
    const freeze = await callTool(ctx, 'platform_candidate_freeze_manifest', {});
    assert.equal(freeze.schemaVersion, 'candidate-freeze/v1');
    assert.match(String(freeze.manifestDigest), /^[a-f0-9]{64}$/);
    const frozenApp = (freeze.apps as Array<Record<string, unknown>>)[0];
    const listed = service.getApp('listing', '1.0.0', { actorId: 'session:d26-cordis', kind: 'operator' });
    assert.equal(frozenApp.appId, 'listing');
    assert.equal(frozenApp.appVersion, '1.0.0');
    assert.equal(frozenApp.releaseDigest, listed.releaseDigest);
    assert.equal(frozenApp.planDigest, listed.plan.planDigest);
    assert.equal(frozenApp.runtimeBundleDigest, 'b'.repeat(64));
    assert.equal(frozenApp.descriptorDigest, listed.plan.descriptorDigest, '描述符摘要随计划冻结');
    assert.equal(frozenApp.approval, null);
    assert.equal(frozenApp.knowledgePluginId, null);
    const capability = (frozenApp.capabilities as Array<Record<string, unknown>>)[0];
    assert.deepEqual(capability, {
      capabilityId: 'listing',
      version: '1.0.0',
      pluginId: 'plugin-listing',
      pluginVersion: '1.0.0',
      artifactDigest: 'a'.repeat(64),
      protocolVersion: '1',
      inputSchemaVersion: 'in-1.0.0',
      outputSchemaVersion: 'out-1.0.0',
    });
    assert.deepEqual(freeze.defaults, [{ appId: 'listing', appVersion: '1.0.0', revision: 1 }]);
    await fiber.dispose();
  } finally {
    await ctx.fiber.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});