/** 队形接线用例：显式入口（start/get）、调度泵（pump）、步骤 Run 终态结算、活动约束与 HTTP 面。
 *  测试默认关闭，配置层默认开启：关闭时显式入口与泵都零操作，普通 Run 路径照常；打开后按应用默认场景生成计划，
 *  泵放行就绪步骤并以稳定 runId（fs-…）建 Run，终态结算推进队形。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrchestrationPlan } from '@ec-clinical/platform-runtime';
import { PlatformControlService, type RunExecutor, type RunOutcome } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';
import { validateConfig } from '../src/config.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';
import {
  createScenarioRegistry,
  loadBuiltinScenarios,
  type ScenarioRegistry,
} from '../src/scenarios/scenario-registry.js';
import { planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { templateScenario } from '../src/scenarios/templates.v1.js';
import { planDigestOf } from '../src/orchestration-plan-digest.js';
import { draft, withDescriptor } from './helpers.js';

const operator: Principal = { actorId: 'session:formation-wiring', kind: 'operator' };
const scheduler: Principal = { actorId: 'service:scheduler', kind: 'service' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const KNOWN_ROLES = [
  'clinical.dm-programmer', 'clinical.dm', 'clinical.dm-lead', 'clinical.dbd',
  'clinical.stats', 'clinical.medical', 'clinical.qc', 'clinical.pm',
];
const roleExists = (roleId: string) => KNOWN_ROLES.includes(roleId);

const scenarioRegistry = (): ScenarioRegistry => {
  const registry = createScenarioRegistry({ roleExists });
  const target = templateScenario('dvp.produce');
  if (target === undefined) throw new Error('templateScenario(dvp.produce) missing');
  registry.register(target, { purpose: 'evaluation' });
  return registry;
};

/** 合成成功结局：exitProven/cleanedUp 都证明，consumedThrough 覆盖单条输入。 */
const succeededOutcome = (): RunOutcome => ({
  status: 'succeeded', exitProven: true, cleanedUp: true, finishReason: 'completed',
  descendantsDone: true, consumedThrough: 1, artifacts: [],
} as RunOutcome);

/** 可控结局执行器：dispatch 记下在途 launch，结局由测试显式放行，供终态结算路径使用。 */
class ControlledExecutor implements RunExecutor {
  readonly kind = 'controlled';
  private readonly pending = new Map<string, (outcome: RunOutcome) => void>();
  async dispatch(input: { launchId?: string }) {
    const launchId = input.launchId ?? `launch-${this.pending.size}`;
    return {
      launchId,
      fencingToken: 1,
      outcome: new Promise<RunOutcome>((resolve) => {
        this.pending.set(launchId, resolve);
      }),
    };
  }
  /** 放行全部在途 launch 的成功结局。 */
  succeedAll(): void {
    for (const resolve of this.pending.values()) resolve(succeededOutcome());
    this.pending.clear();
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
  executor: ControlledExecutor;
  workId: string;
}

const probe = (service: PlatformControlService) =>
  (service as unknown as { store: PlatformStore }).store;

const setup = async (options: { enabled?: boolean } = {}): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-formation-wiring-'));
  const executor = new ControlledExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, {
    scenarios: scenarioRegistry(),
    requireArtifacts: false,
  });
  service.registerApp(withDescriptor(draft('ec.dvp'), { defaultScenario: 'dvp.produce' }), operator);
  service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: '队形接线', goal: '合成队形工作的总目标' },
    operator,
  );
  service.setFormationEnabled(options.enabled === true);
  return { root, service, store: probe(service), executor, workId: work.workId };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

/** 轮询等待异步结算落库；超时按断言失败处理。 */
const waitFor = async (predicate: () => boolean, what: string): Promise<void> => {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), `等待超时：${what}`);
};

const auditItems = (ctx: Ctx) => ctx.service.audit(0, 100, operator).items;

test('开关关闭：显式入口与泵零操作，普通 Run 路径照常', async () => {
  const ctx = await setup();
  try {
    assert.throws(
      () => ctx.service.startWorkFormation(ctx.workId, {}, operator),
      isPlatformError('FORMATION_DISABLED'),
    );
    assert.throws(
      () => ctx.service.getWorkFormation(ctx.workId, operator),
      isPlatformError('FORMATION_NOT_FOUND'),
    );
    assert.deepEqual(await ctx.service.pumpFormations(scheduler), {
      formations: 0, launched: 0, deferred: 0, dispatched: 0, failed: 0,
    });
    const run = ctx.service.createWorkRun(ctx.workId, {}, operator);
    assert.equal(ctx.service.getRun(run.runId, operator).snapshot.state, 'QUEUED');
    assert.equal(ctx.store.formationListActive().length, 0);
    assert.equal(ctx.store.orchestrationPlanActive(ctx.workId), undefined);
  } finally {
    await teardown(ctx);
  }
});

test('开关打开：不传计划按应用默认场景生成计划并落库，审计带发起人与队形种类', async () => {
  const ctx = await setup({ enabled: true });
  try {
    const view = ctx.service.startWorkFormation(ctx.workId, {}, operator);
    const templateScenarioAsset = templateScenario('dvp.produce');
    assert.ok(templateScenarioAsset);
    const template = planFromScenario({ scenario: templateScenarioAsset, planId: 'template', version: 1 });
    assert.equal(view.steps.length, template.steps.length);
    assert.equal(view.steps.find((step) => step.stepId === 'lead')?.state, 'PENDING');
    assert.equal(view.maxConcurrency, template.budget.maxConcurrency);

    const record = ctx.store.orchestrationPlanActive(ctx.workId);
    assert.ok(record !== undefined, '活动编排计划必须已落库');
    const document = JSON.parse(record.document) as OrchestrationPlan;
    assert.equal(document.scenarioId, 'dvp.produce');
    assert.equal(record.version, 1);
    assert.equal(record.digest, planDigestOf(document));
    assert.equal(view.planId, record.planId);
    assert.match(record.planId, /^plan-form-/);

    const started = auditItems(ctx).filter((entry) => entry.action === 'FORMATION_STARTED');
    assert.equal(started.length, 1);
    const details = started[0]?.details as Record<string, unknown>;
    assert.equal(details.workId, ctx.workId);
    assert.equal(details.planId, record.planId);
    assert.equal(details.formationKind, 'coauthor');
    assert.equal(details.scenarioId, 'dvp.produce');
    assert.equal(details.initiatedBy, operator.actorId);
    assert.equal(started[0]?.actor, operator.actorId);
  } finally {
    await teardown(ctx);
  }
});

test('泵一次：主笔步骤建稳定 runId 的 Run，队形身份冻结、发起人创建；再泵不重复建', async () => {
  const ctx = await setup({ enabled: true });
  try {
    ctx.service.startWorkFormation(ctx.workId, {}, operator);
    const first = await ctx.service.pumpFormations(scheduler);
    assert.deepEqual(first, { formations: 1, launched: 1, deferred: 0, dispatched: 1, failed: 0 });

    const created = auditItems(ctx).filter((entry) => entry.action === 'FORMATION_STEP_RUN_CREATED');
    assert.equal(created.length, 1);
    const runId = created[0]?.target ?? '';
    assert.match(runId, /^fs-[0-9a-f]{32}$/);
    assert.equal(created[0]?.actor, operator.actorId, '创建审计的操作者必须是队形发起人');

    const run = ctx.service.getRun(runId, operator);
    assert.equal(run.snapshot.state, 'STARTING');
    const formation = (run.context as typeof run.context & {
      formation?: { formationId: string; planId: string; stepId: string; roleId: string; attempt: number };
    }).formation;
    const snapshot = ctx.store.formationLatestByWork(ctx.workId);
    assert.ok(snapshot !== undefined);
    assert.deepEqual(formation, {
      formationId: snapshot.formation.formationId,
      planId: `plan-${snapshot.formation.formationId}`,
      stepId: 'lead',
      roleId: 'clinical.dm-programmer',
      attempt: 1,
    });

    const second = await ctx.service.pumpFormations(scheduler);
    assert.deepEqual(second, { formations: 1, launched: 0, deferred: 0, dispatched: 0, failed: 0 });
    assert.equal(
      auditItems(ctx).filter((entry) => entry.action === 'FORMATION_STEP_RUN_CREATED').length,
      1,
      '重复泵不得再建步骤 Run',
    );
  } finally {
    await teardown(ctx);
  }
});

test('主笔 Run 终态结算后步骤 DONE，再泵并行放行多个供稿步骤', async () => {
  const ctx = await setup({ enabled: true });
  try {
    ctx.service.startWorkFormation(ctx.workId, {}, operator);
    await ctx.service.pumpFormations(scheduler);
    ctx.executor.succeedAll();
    await waitFor(() => {
      const steps = ctx.store.formationLatestByWork(ctx.workId)?.steps ?? [];
      return steps.find((step) => step.stepId === 'lead')?.state === 'DONE';
    }, '主笔步骤应在终态结算后变为 DONE');

    const second = await ctx.service.pumpFormations(scheduler);
    // 5 条供稿就绪，maxConcurrency=4：一次泵放行 4 条并行 Run（同一 Work 可并行多个队形步骤 Run）。
    assert.equal(second.launched, 4);
    assert.equal(second.dispatched, 4);
    const contributions = (ctx.store.formationLatestByWork(ctx.workId)?.steps ?? [])
      .filter((step) => step.stepId.startsWith('contribute-') && typeof step.activeRunId === 'string');
    assert.ok(contributions.length >= 2, `应有多个供稿步骤同时持有 Run，实际 ${contributions.length}`);
    for (const step of contributions) {
      const runId = step.activeRunId ?? '';
      assert.match(runId, /^fs-[0-9a-f]{32}$/, 'activeRunId 应是新建 Run 的真实 runId');
      assert.equal(ctx.store.formationAttemptByRun(runId)?.runId, runId, '按 Run 的 runId 应能查到尝试行');
    }
  } finally {
    await teardown(ctx);
  }
});

test('已有活动队形再 start 拒绝；有活动的普通 Run 的 Work start 也拒绝', async () => {
  const ctx = await setup({ enabled: true });
  try {
    ctx.service.startWorkFormation(ctx.workId, {}, operator);
    assert.throws(
      () => ctx.service.startWorkFormation(ctx.workId, {}, operator),
      isPlatformError('FORMATION_ACTIVE_EXISTS'),
    );
    const other = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: '普通运行' },
      operator,
    );
    ctx.service.createWorkRun(other.workId, {}, operator);
    assert.throws(
      () => ctx.service.startWorkFormation(other.workId, {}, operator),
      isPlatformError('WORK_ACTIVE_RUN_EXISTS'),
    );
  } finally {
    await teardown(ctx);
  }
});

test('普通 Run 结束不写队形表：无尝试记录、无活动队形', async () => {
  const ctx = await setup({ enabled: true });
  try {
    const work = ctx.service.createWork(
      { projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: '普通运行终态' },
      operator,
    );
    const run = ctx.service.createWorkRun(work.workId, {}, operator);
    await ctx.service.dispatchRun(run.runId, run.snapshot.revision, scheduler);
    ctx.executor.succeedAll();
    await waitFor(
      () => ctx.service.getRun(run.runId, operator).snapshot.state === 'SUCCEEDED',
      '普通 Run 应走到 SUCCEEDED',
    );
    assert.equal(ctx.store.formationAttemptByRun(run.runId), undefined);
    assert.equal(ctx.store.formationListActive().length, 0);
  } finally {
    await teardown(ctx);
  }
});

test('HTTP：无队形 GET 404；开关打开后 POST 201 且视图带步骤', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-formation-wiring-http-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), undefined, undefined, {
    scenarios: scenarioRegistry(),
  });
  service.registerApp(withDescriptor(draft('ec.dvp'), { defaultScenario: 'dvp.produce' }), operator);
  service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
  const api: RunningWorkbenchApi = await startWorkbenchServer({ service, authenticate: () => operator });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${api.url}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  try {
    const work = await call('POST', '/api/works', {
      projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: '队形 HTTP',
    });
    assert.equal(work.status, 201);
    const workId = (work.body as { workId: string }).workId;

    const missing = await call('GET', `/api/works/${workId}/formation`);
    assert.equal(missing.status, 404);
    assert.equal((missing.body as { code: string }).code, 'FORMATION_NOT_FOUND');

    service.setFormationEnabled(true);
    const started = await call('POST', `/api/works/${workId}/formation`, {});
    assert.equal(started.status, 201);
    const view = started.body as { steps: Array<{ stepId: string }> };
    assert.ok(Array.isArray(view.steps) && view.steps.length > 0);

    const read = await call('GET', `/api/works/${workId}/formation`);
    assert.equal(read.status, 200);
    assert.equal((read.body as { steps: unknown[] }).steps.length, view.steps.length);
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('配置：formation.enabled 通过校验；非布尔值按 PLATFORM_CONFIG_INVALID 拒绝', () => {
  const ok = validateConfig({ formation: { enabled: true } });
  assert.deepEqual(ok.formation, { enabled: true });
  assert.throws(
    () => validateConfig({ formation: { enabled: 'yes' } }),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'PLATFORM_CONFIG_INVALID'
      && error.message.includes('formation.enabled'),
  );
});
