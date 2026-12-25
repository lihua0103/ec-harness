/** EL-01 冻结运行证据只读入口：GET /api/runs/:runId/run-freeze 的定点测试（不依赖 PG）。
 *  覆盖真实 collectRunFreeze→writeRunFreeze→授权读取正例、run/租户/项目/round/摘要错绑拒绝、
 *  请求路径/A 根不可信（只从已授权 run 的可信工作区推导）、七维缺键显式原因、未冻结 vs 缺维度区分、
 *  摘要异常 fail-closed、真实主体与项目范围的 run 授权（越项目/无权 run 拒绝），以及只投影允许元数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URLSearchParams } from 'node:url';
import {
  FREEZE_SCHEMA_VERSION,
  FREEZE_DIMENSIONS,
  digestOf,
  handleRunFreezeRequest,
  matchRunFreezeRoute,
  type RunFreezeRouteResponse,
  type RunFreezeRunContext,
} from '../src/observation/run-freeze-route.js';
import { publicRun } from '../src/http.js';
import { RunRepository, roundIdFromWorkBatch } from '../src/runs.js';
import {
  AuthorizationError,
  LocalOperatorPolicy,
  type PlatformAction,
  type PlatformPolicy,
  type Principal,
  type ResourceScope,
} from '../src/policy.js';
import { PlatformError } from '../src/registry.js';

// @ts-ignore 根 scripts ESM 实现无 .d.ts；测试直接走真实 collectRunFreeze→writeRunFreeze→路由读取
const freezeImpl = await import('../../../scripts/lib/dvp-observation/run-freeze.mjs') as {
  buildRunFreezeBinding: (input: Record<string, unknown>) => { tenantId: string; projectId: string; runId: string; roundId: string };
  collectRunFreeze: (input: Record<string, unknown>, options?: { now?: string; binding?: unknown }) => Record<string, any>;
  writeRunFreeze: (args: { freeze: Record<string, any>; outDir: string }) => { path: string; digest: string; existed: boolean };
  digestOf: (value: unknown) => string;
};

/** 项目隔离策略：employee 只可见登记进来的项目，其余沿用平台策略。 */
class ScopedPolicy implements PlatformPolicy {
  private readonly base = new LocalOperatorPolicy();
  visible: string[] = [];
  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void {
    this.base.authorize(principal, action, resource);
  }
  visibleProjects(principal: Principal): string[] | null {
    return principal.role === 'employee' ? [...this.visible] : null;
  }
}

const sha = (seed: string): string => createHash('sha256').update(seed).digest('hex');

const freezeInput = (
  binding: { tenantId: string; projectId: string; runId: string; roundId: string },
  options: { missingDimensions?: boolean } = {},
): Record<string, unknown> => ({
  binding,
  app: { version: '1.0.0', commit: 'c0ffee1', dirty: false },
  knowledge: { manifestPath: 'knowledge/manifest.json', manifestDigest: sha('manifest') },
  roles: [{ roleId: 'lead', version: 'r1', guidanceDigest: sha('guidance:lead') }],
  model: { modelId: 'model-a', policyVersion: 'policy-v1' },
  input: {
    files: [{ path: 'inputs/input.txt', sha256: sha('input') }],
    paramsDigest: sha('params'),
  },
  ...(options.missingDimensions
    ? {}
    : {
      formation: {
        steps: [
          { stepId: 's1', roleId: 'lead', state: 'DONE', runId: binding.runId, lastReason: null },
          { stepId: 's2', roleId: 'reviewer', state: 'RUNNING', runId: null, lastReason: 'QUORUM_PENDING' },
        ],
      },
      timeline: {
        runStartedAt: '2026-12-22T00:00:00.000Z',
        lastUsableAt: '2026-12-22T00:05:00.000Z',
        steps: [{ stepId: 's1', startedAt: '2026-12-22T00:00:01.000Z', endedAt: '2026-12-22T00:04:00.000Z', terminal: 'DONE' }],
        workerTimeoutMin: 240,
        concurrency: 2,
        gateMode: 'strict',
        autoCuration: false,
      },
    }),
});

test('A11 结构化 round：服务端从已落库 Work.batch 派生校验并冻结，忽略调用方自报；序列化后仅最小投影 roundId', () => {
  const inserted: any[] = [];
  const work: Record<string, unknown> = {
    workId: 'work-1', projectId: 'proj-1', appId: 'app-1', appVersion: '1.0.0',
    title: 't', createdBy: 'actor', state: 'ACTIVE', batch: 'R14', createdAt: 'x', updatedAt: 'x',
  };
  const store = {
    workGet: (id: string) => (id === 'work-1' ? work : undefined),
    transaction: <T>(fn: () => T): T => fn(),
    runInsert: (record: any) => { inserted.push(record); },
    inputInsert: () => {},
    outboxEnqueue: () => {},
    audit: () => {},
  } as any;
  const repo = new RunRepository(store);
  const app = {
    appId: 'app-1', appVersion: '1.0.0', releaseDigest: 'rel',
    plan: { planDigest: 'plan' }, draft: { descriptor: {} },
  } as any;
  const rec = repo.createStep(app, {}, 'actor', null, 'work-1', {
    context: { goal: 'roundId=EVIL', previousRuns: [], truncated: false, roundId: 'EVIL' },
  } as any, 'run-1');
  assert.equal(rec.context?.roundId, 'R14');
  assert.equal(rec.context?.goal, 'roundId=EVIL');
  assert.equal(inserted[0].context?.roundId, 'R14');
  const projected = publicRun(rec as any) as any;
  assert.equal(projected.roundId, 'R14');
  assert.equal('context' in projected, false);
  assert.equal('input' in projected, false);
  work.batch = 'free text batch';
  const noRound = repo.createStep(app, {}, 'actor', null, 'work-1', {
    context: { goal: 'roundId=R14', previousRuns: [], truncated: false, roundId: 'EVIL' },
  } as any, 'run-2');
  assert.equal(noRound.context?.roundId, undefined);
  assert.equal((publicRun(noRound as any) as any).roundId, null);
  // 回归：null/数组/非对象上下文不得解构抛 TypeError；按原契约保留且不派生 roundId。
  work.batch = 'R14';
  for (const [index, badContext] of [null, [], 'goal-only', 42].entries()) {
    const recBad = repo.createStep(app, {}, 'actor', null, 'work-1', { context: badContext } as any, `run-bad-${index}`);
    assert.equal(recBad.context, badContext as any);
    assert.equal((publicRun(recBad as any) as any).roundId, null);
  }
  assert.equal(roundIdFromWorkBatch('R14'), 'R14');
  assert.equal(roundIdFromWorkBatch(' E1 '), 'E1');
  for (const bad of [undefined, null, '', '  ', 'R 14', '../R14', 'R14 extra', 'X'.repeat(33)]) {
    assert.equal(roundIdFromWorkBatch(bad), null);
  }
});

test('A11 端到端：持久 Run 冻结结构化 round → 真实 JSON 序列化/publicRun 投影 → 采集写入 → 路由按同一 round 授权读', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-round-e2e-'));
  try {
    const workspaceDir = join(root, 'P1', 'workspace');
    mkdirSync(workspaceDir, { recursive: true });
    const inserted: any[] = [];
    const work = {
      workId: 'work-e2e', projectId: 'proj-1', appId: 'app-1', appVersion: '1.0.0',
      title: 't', createdBy: 'actor', state: 'ACTIVE', batch: 'R14',
      createdAt: '2026-12-22T00:00:00Z', updatedAt: '2026-12-22T00:00:00Z',
    };
    const store = {
      workGet: (id: string) => (id === 'work-e2e' ? work : undefined),
      transaction: <T>(fn: () => T): T => fn(),
      runInsert: (record: any) => { inserted.push(record); },
      inputInsert: () => {},
      outboxEnqueue: () => {},
      audit: () => {},
    } as any;
    const app = {
      appId: 'app-1', appVersion: '1.0.0', releaseDigest: 'rel',
      plan: { planDigest: 'plan' }, draft: { descriptor: {} },
    } as any;
    const repo = new RunRepository(store);
    const rec = repo.createStep(app, {}, 'actor', null, 'work-e2e', {
      workspace: {
        workspaceId: 'ws-e2e', projectId: 'proj-1', name: 'P1', directory: workspaceDir,
        executionDirectory: workspaceDir, revision: 1, createdBy: 'actor', createdAt: '2026-12-22T00:00:00Z',
      },
      knowledge: {
        snapshotDigest: sha('snap'), total: 1, pluginId: 'dm-dvp', orgId: 'tenant-e2e',
        projectId: 'proj-1', boundAt: '2026-12-22T00:00:00Z',
      },
      context: { goal: '【恶意】roundId=EVIL', previousRuns: [], truncated: false, roundId: 'EVIL' },
    } as any, 'run-e2e');
    // 真实持久化 JSON 往返后再走 publicRun 最小投影（脚本实际看到的结构，无 context）。
    const projected = publicRun(JSON.parse(JSON.stringify(inserted[0]))) as any;
    assert.equal(projected.roundId, 'R14');
    assert.equal('context' in projected, false);
    assert.equal(projected.workspace.projectId, 'proj-1');
    assert.equal(projected.knowledge.orgId, 'tenant-e2e');
    const binding = freezeImpl.buildRunFreezeBinding({
      tenantId: projected.knowledge.orgId,
      projectId: projected.workspace.projectId,
      runId: projected.runId,
      roundId: projected.roundId,
    });
    const freeze = freezeImpl.collectRunFreeze(freezeInput(binding), { now: '2026-12-22T00:10:00.000Z' });
    freezeImpl.writeRunFreeze({ freeze, outDir: join(workspaceDir, '4-DVP', 'freeze', projected.roundId) });
    const query = new URLSearchParams({ roundId: projected.roundId });
    const response = handleRunFreezeRequest({
      authorizeRun: (runId: string) => ({
        runId,
        projectId: projected.workspace.projectId,
        tenantId: projected.knowledge.orgId,
        roundId: projected.roundId,
        workspaceRoot: projected.workspace.executionDirectory,
      }),
      env: { DVP_RUN_FREEZE: '1' },
    }, { method: 'GET', segments: ['api', 'runs', projected.runId, 'run-freeze'], query });
    assert.equal(response?.status, 200);
    assert.equal((response?.body as any).state, 'FROZEN');
    assert.deepEqual((response?.body as any).freeze.binding, binding);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('EL-01 冻结运行证据只读入口（GET /api/runs/:runId/run-freeze）', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-freeze-route-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const wsA = join(root, 'project-a', 'workspace');
  const wsB = join(root, 'project-b', 'workspace');
  const wsKey = join(root, 'project-key', 'workspace');
  const wsExtra = join(root, 'project-extra', 'workspace');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  mkdirSync(wsKey, { recursive: true });
  mkdirSync(wsExtra, { recursive: true });

  const operator: Principal = { actorId: 'dev:freeze-operator', kind: 'operator' };
  const employee: Principal = { actorId: 'dev:freeze-employee', kind: 'operator', role: 'employee' };
  const ctxA: RunFreezeRunContext = {
    runId: 'run-a', projectId: 'FRZ-A', tenantId: 'tenant-a', roundId: 'round-1', workspaceRoot: wsA,
  };
  const ctxB: RunFreezeRunContext = {
    runId: 'run-b', projectId: 'FRZ-B', tenantId: 'tenant-b', roundId: 'round-b', workspaceRoot: wsB,
  };
  const ctxExtra: RunFreezeRunContext = {
    runId: 'run-extra', projectId: 'FRZ-EXTRA', tenantId: 'tenant-extra', roundId: 'round-1', workspaceRoot: wsExtra,
  };
  const runs = new Map<string, RunFreezeRunContext>([['run-a', ctxA], ['run-b', ctxB]]);
  const policy = new ScopedPolicy();
  policy.visible = ['FRZ-A'];
  // 非 PG 定点：以与 service.getRun → authorizeRunScope 同口径的 run 主体/项目范围判定；
  // http.ts 装配侧从真实 RunRecord 返回 projectId/tenantId/workspaceRoot 给本路由。
  const authorizeRunWith = (principal: Principal) => (runId: string): RunFreezeRunContext => {
    const context = runs.get(runId);
    if (context === undefined) throw new PlatformError('RUN_NOT_FOUND');
    policy.authorize(principal, 'run.read', { projectId: context.projectId ?? undefined });
    const scope = policy.visibleProjects?.(principal) ?? null;
    if (scope !== null && (context.projectId === null || !scope.includes(context.projectId))) {
      throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED');
    }
    return context;
  };

  const envFor = (options: { gate?: string; root?: string | null } = {}): Record<string, string | undefined> => ({
    DVP_RUN_FREEZE: options.gate ?? '1',
    ...(options.root === null ? {} : { DSH_DVP_FREEZE_ROOT: options.root }),
  });

  const call = (
    runId: string,
    options: {
      env?: Record<string, string | undefined>;
      principal?: Principal;
      context?: RunFreezeRunContext;
      roundId?: string | null;
      digest?: string;
    } = {},
  ): RunFreezeRouteResponse | null => {
    const env = options.env ?? envFor();
    const principal = options.principal ?? operator;
    const query = new URLSearchParams();
    if (options.roundId !== undefined && options.roundId !== null) query.set('roundId', options.roundId);
    if (options.digest !== undefined) query.set('digest', options.digest);
    return handleRunFreezeRequest({
      authorizeRun: (id: string) => {
        if (options.context !== undefined) {
          if (id !== options.context.runId) throw new Error('context-run-mismatch');
          return options.context;
        }
        return authorizeRunWith(principal)(id);
      },
      env,
    }, {
      method: 'GET',
      segments: ['api', 'runs', runId, 'run-freeze'],
      query,
    });
  };

  // 真实实现：collectRunFreeze → writeRunFreeze（强绑定 + 摘要覆盖 binding/dimensions）。
  const bindingA = freezeImpl.buildRunFreezeBinding({
    tenantId: 'tenant-a', projectId: 'FRZ-A', runId: 'run-a', roundId: 'round-1',
  });
  const freezeA = freezeImpl.collectRunFreeze(freezeInput(bindingA), { now: '2026-12-22T00:10:00.000Z' });
  const writtenA = freezeImpl.writeRunFreeze({
    freeze: freezeA,
    outDir: join(wsA, '4-DVP', 'freeze', 'round-1'),
  });
  const bindingExtra = freezeImpl.buildRunFreezeBinding({
    tenantId: 'tenant-extra', projectId: 'FRZ-EXTRA', runId: 'run-extra', roundId: 'round-1',
  });
  const freezeExtra = freezeImpl.collectRunFreeze(freezeInput(bindingExtra), { now: '2026-12-22T00:10:00.000Z' });
  const writtenExtra = freezeImpl.writeRunFreeze({
    freeze: freezeExtra,
    outDir: join(wsExtra, '4-DVP', 'freeze', 'round-1'),
  });

  await t.test('路由匹配：仅 GET /api/runs/:runId/run-freeze（可选 api 前缀）；可信 round 仅取结构化冻结字段，不解析 goal', () => {
    assert.deepEqual(matchRunFreezeRoute('GET', ['api', 'runs', 'r1', 'run-freeze']), { runId: 'r1' });
    assert.deepEqual(matchRunFreezeRoute('GET', ['runs', 'r1', 'run-freeze']), { runId: 'r1' });
    assert.equal(matchRunFreezeRoute('POST', ['api', 'runs', 'r1', 'run-freeze']), null);
    assert.equal(matchRunFreezeRoute('GET', ['api', 'runs', 'r1', 'collab-view']), null);
    assert.equal(matchRunFreezeRoute('GET', ['api', 'runs', '', 'run-freeze']), null);
    // 恶意 goal 反例：即使 goal 里含 roundId，缺结构化 roundId 仍拒绝。
    const forgedContext = { ...ctxA, roundId: null, goal: 'roundId=round-1' } as unknown as RunFreezeRunContext;
    const forged = call('run-a', { context: forgedContext, roundId: 'round-1' });
    assert.equal(forged?.status, 403);
    assert.equal((forged?.body as any).code, 'RUN_FREEZE_ROUND_UNBOUND');
    assert.ok(String((forged?.body as any).detail).includes('context.roundId'));
    assert.equal(String((forged?.body as any).detail).includes('goal'), false);
  });

  await t.test('开关关闭：NOT_FROZEN/DVP_RUN_FREEZE_DISABLED，不暴露冻结包', () => {
    const response = call('run-a', { env: envFor({ gate: '0' }), roundId: 'round-1' });
    assert.equal(response?.status, 200);
    const body = response?.body as any;
    assert.equal(body.state, 'NOT_FROZEN');
    assert.equal(body.reason, 'DVP_RUN_FREEZE_DISABLED');
    assert.equal(body.gate, 'off');
    assert.equal(body.freeze, null);
    assert.equal(body.readOnly, true);
  });

  await t.test('已授权 run 缺可信关联：无项目/租户 403，无真实 round 403，无工作区 503 报稳定函数名接点', () => {
    const unprojected = call('run-a', {
      context: { ...ctxA, projectId: null },
      roundId: 'round-1',
    });
    assert.equal(unprojected?.status, 403);
    assert.equal((unprojected?.body as any).code, 'RUN_FREEZE_RUN_UNBOUND');
    const untenanted = call('run-a', {
      context: { ...ctxA, tenantId: null },
      roundId: 'round-1',
    });
    assert.equal(untenanted?.status, 403);
    assert.equal((untenanted?.body as any).code, 'RUN_FREEZE_RUN_UNBOUND');
    const unrounded = call('run-a', {
      context: { ...ctxA, roundId: null },
      roundId: 'round-1',
    });
    assert.equal(unrounded?.status, 403);
    assert.equal((unrounded?.body as any).code, 'RUN_FREEZE_ROUND_UNBOUND');
    const noWorkspace = call('run-a', {
      context: { ...ctxA, workspaceRoot: null },
      roundId: 'round-1',
    });
    assert.equal(noWorkspace?.status, 503);
    const noWorkspaceBody = noWorkspace?.body as any;
    assert.equal(noWorkspaceBody.code, 'RUN_FREEZE_PATH_UNAVAILABLE');
    assert.equal(noWorkspaceBody.upstream.binding, 'buildRunFreezeBinding');
    assert.equal(noWorkspaceBody.upstream.collect, 'collectRunFreeze');
    assert.equal(noWorkspaceBody.upstream.write, 'writeRunFreeze');
    assert.equal(noWorkspaceBody.upstream.contact, 'scripts/lib/dvp-observation/run-freeze.mjs:buildRunFreezeBinding/collectRunFreeze/writeRunFreeze');

    // 部署配置根未覆盖可信工作区 → 拒绝改读其他项目根
    const wrongBase = call('run-a', { env: envFor({ root: join(root, 'project-b') }), roundId: 'round-1' });
    assert.equal(wrongBase?.status, 503);
    assert.equal((wrongBase?.body as any).code, 'RUN_FREEZE_PATH_UNAVAILABLE');
    const coveringBase = call('run-a', { env: envFor({ root }), roundId: 'round-1' });
    assert.equal(coveringBase?.status, 200);
  });

  await t.test('真实采集→写入→授权读正例：七维/绑定/时间轴可见，且不泄露绝对路径与额外字段', () => {
    const response = call('run-a', { roundId: 'round-1' });
    assert.equal(response?.status, 200);
    const body = response?.body as any;
    assert.equal(body.state, 'FROZEN');
    assert.equal(body.gate, 'on');
    assert.equal(body.readOnly, true);
    const freeze = body.freeze;
    assert.equal(freeze.schemaVersion, FREEZE_SCHEMA_VERSION);
    assert.equal(freeze.digest, writtenA.digest);
    assert.equal(freeze.digest, freezeA.digest);
    assert.deepEqual(freeze.binding, bindingA);
    assert.equal(freeze.complete, true);
    assert.deepEqual(freeze.missingFields, []);
    assert.deepEqual(Object.keys(freeze.dimensions), [...FREEZE_DIMENSIONS]);
    assert.equal(freeze.dimensions.app.version, '1.0.0');
    assert.equal(freeze.dimensions.model.modelId, 'model-a');
    assert.deepEqual(freeze.timelineSummary.done, ['s1']);
    assert.deepEqual(freeze.timelineSummary.running, ['s2']);
    assert.equal(freeze.timelineSummary.workerTimeoutMin, 240);
    assert.equal(freeze.evidenceScope.kind, 'OBSERVATION_ONLY');
    assert.equal(freeze.evidenceScope.formalUsability, 'NOT_DETERMINED_BY_FREEZE');
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes(writtenA.path), false);
    assert.equal(serialized.includes(wsA), false);

    // 不带 roundId 时由已授权 run 的强绑定推导真实关联 round（不信请求自报）
    const derived = call('run-a', { roundId: null });
    assert.equal(derived?.status, 200);
    const derivedFreeze = (derived?.body as any).freeze;
    assert.equal(derivedFreeze.digest, writtenA.digest);
    assert.deepEqual(derivedFreeze.binding, bindingA);

    // digest 选择：错摘要 → 未冻结；非法摘要/路径形 roundId → 400
    const selectedMissing = call('run-a', { roundId: 'round-1', digest: 'b'.repeat(64) });
    assert.equal(selectedMissing?.status, 200);
    assert.equal((selectedMissing?.body as any).reason, 'FREEZE_ARTIFACT_MISSING');
    const badDigest = call('run-a', { roundId: 'round-1', digest: 'C:/absolute/path' });
    assert.equal(badDigest?.status, 400);
    assert.equal((badDigest?.body as any).code, 'RUN_FREEZE_DIGEST_INVALID');
    const pathLike = call('run-a', { roundId: '../escape' });
    assert.equal(pathLike?.status, 400);
    assert.equal((pathLike?.body as any).code, 'RUN_FREEZE_ROUND_REQUIRED');
  });

  await t.test('错绑拒绝：错租户/项目/run/round 均 404 且不回显任何冻结内容', () => {
    const wrongTenant = call('run-a', {
      context: { ...ctxA, tenantId: 'tenant-b' },
      roundId: 'round-1',
    });
    assert.equal(wrongTenant?.status, 404);
    const wtBody = wrongTenant?.body as any;
    assert.equal(wtBody.code, 'RUN_FREEZE_NOT_ASSOCIATED');
    assert.deepEqual(wtBody.reasons, ['TENANT_MISMATCH']);
    assert.equal(JSON.stringify(wtBody).includes(freezeA.digest), false);
    assert.equal(JSON.stringify(wtBody).includes('model-a'), false);

    const wrongProject = call('run-a', {
      context: { ...ctxA, projectId: 'FRZ-B' },
      roundId: 'round-1',
    });
    assert.equal(wrongProject?.status, 404);
    assert.deepEqual((wrongProject?.body as any).reasons, ['PROJECT_MISMATCH']);

    const wrongRun = call('run-b', {
      context: { runId: 'run-b', projectId: 'FRZ-A', tenantId: 'tenant-a', roundId: 'round-1', workspaceRoot: wsA },
      roundId: 'round-1',
    });
    assert.equal(wrongRun?.status, 404);
    assert.deepEqual((wrongRun?.body as any).reasons, ['RUN_MISMATCH']);

    // 同一文件被放到其他 round 目录：目录名/请求 round 与绑定 round 不一致 → 拒绝
    const round2Dir = join(wsExtra, '4-DVP', 'freeze', 'round-2');
    mkdirSync(round2Dir, { recursive: true });
    copyFileSync(writtenExtra.path, join(round2Dir, `${freezeExtra.digest}.json`));
    const wrongRound = call('run-extra', { context: ctxExtra, roundId: 'round-2' });
    assert.equal(wrongRound?.status, 404);
    assert.deepEqual((wrongRound?.body as any).reasons, ['ROUND_MISMATCH']);
    assert.equal(JSON.stringify(wrongRound?.body).includes(freezeExtra.digest), false);
    // 即使请求删去 roundId，可信 round=round-2 目录内文件绑定 round-1 也拒绝
    const wrongTrustedRound = call('run-extra', { context: { ...ctxExtra, roundId: 'round-2' }, roundId: null });
    assert.equal(wrongTrustedRound?.status, 404);
    assert.deepEqual((wrongTrustedRound?.body as any).reasons, ['ROUND_MISMATCH']);
  });

  await t.test('未绑定/缺维度/篡改：无绑定拒读；缺键显式原因不误判 complete；篡改 409', () => {
    // 无 binding 记录（即使摘要自洽）拒绝
    const legacyFreeze = {
      schemaVersion: FREEZE_SCHEMA_VERSION,
      frozenAt: '2026-12-22T00:10:00.000Z',
      nulls: [],
      dimensions: freezeExtra.dimensions,
    };
    const legacyDigest = digestOf({ schemaVersion: FREEZE_SCHEMA_VERSION, binding: null, dimensions: legacyFreeze.dimensions });
    const legacyDir = join(wsExtra, '4-DVP', 'freeze', 'round-unbound');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, `${legacyDigest}.json`), JSON.stringify({ ...legacyFreeze, digest: legacyDigest }, null, 2));
    const unbound = call('run-extra', {
      context: { ...ctxExtra, roundId: 'round-unbound' },
      roundId: 'round-unbound',
    });
    assert.equal(unbound?.status, 404);
    assert.equal((unbound?.body as any).code, 'RUN_FREEZE_NOT_ASSOCIATED');
    assert.deepEqual((unbound?.body as any).reasons, ['BINDING_MISSING']);

    // 真实采集缺维度：显式 nulls 原因，complete=false
    const bindingMissing = freezeImpl.buildRunFreezeBinding({
      tenantId: 'tenant-extra', projectId: 'FRZ-EXTRA', runId: 'run-extra', roundId: 'round-missing-dims',
    });
    const missingFreeze = freezeImpl.collectRunFreeze(freezeInput(bindingMissing, { missingDimensions: true }));
    freezeImpl.writeRunFreeze({
      freeze: missingFreeze,
      outDir: join(wsExtra, '4-DVP', 'freeze', 'round-missing-dims'),
    });
    const missingResponse = call('run-extra', {
      context: { ...ctxExtra, roundId: 'round-missing-dims' },
      roundId: 'round-missing-dims',
    });
    assert.equal(missingResponse?.status, 200);
    const missingBody = (missingResponse?.body as any).freeze;
    assert.equal(missingBody.complete, false);
    const missingReasons = missingBody.missingFields.map((entry: any) => entry.reason);
    assert.ok(missingReasons.includes('FORMATION_VIEW_MISSING'));
    assert.ok(missingReasons.includes('TIMELINE_MISSING'));
    assert.equal(missingBody.dimensions.formation.steps, null);
    assert.equal(missingBody.dimensions.timeline.runStartedAt, null);

    // 维度缺键（摘要自洽）不得误判 complete：必须显式 FREEZE_DIMENSION_MISSING
    const bindingKey = freezeImpl.buildRunFreezeBinding({
      tenantId: 'tenant-key', projectId: 'FRZ-KEY', runId: 'run-key', roundId: 'round-key',
    });
    const keyFreeze = freezeImpl.collectRunFreeze(freezeInput(bindingKey));
    delete (keyFreeze.dimensions as Record<string, unknown>).model;
    keyFreeze.digest = freezeImpl.digestOf({
      schemaVersion: FREEZE_SCHEMA_VERSION,
      binding: bindingKey,
      dimensions: keyFreeze.dimensions,
    });
    const keyDir = join(wsKey, '4-DVP', 'freeze', 'round-key');
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(join(keyDir, `${keyFreeze.digest}.json`), JSON.stringify(keyFreeze, null, 2));
    const keyResponse = call('run-key', {
      context: { runId: 'run-key', projectId: 'FRZ-KEY', tenantId: 'tenant-key', roundId: 'round-key', workspaceRoot: wsKey },
      roundId: 'round-key',
    });
    assert.equal(keyResponse?.status, 200);
    const keyBody = (keyResponse?.body as any).freeze;
    assert.equal(keyBody.complete, false, '缺维度键不得误判 complete');
    assert.deepEqual(keyBody.missingFields, [{ field: 'model', reason: 'FREEZE_DIMENSION_MISSING' }]);

    // 篡改（摘要不符）/文件名不符/不可解析 → 409 FREEZE_INCOMPLETE
    const tampered = JSON.parse(JSON.stringify(freezeExtra));
    tampered.dimensions.app.version = '9.9.9-tampered';
    const tamperDir = join(wsExtra, '4-DVP', 'freeze', 'round-tampered');
    mkdirSync(tamperDir, { recursive: true });
    writeFileSync(join(tamperDir, `${freezeExtra.digest}.json`), JSON.stringify(tampered));
    // 绑定 round 也不符（round-tampered vs round-1），但摘要校验先失败 → 409
    const tamperedResponse = call('run-extra', {
      context: { ...ctxExtra, roundId: 'round-tampered' },
      roundId: 'round-tampered',
    });
    assert.equal(tamperedResponse?.status, 409);
    assert.equal((tamperedResponse?.body as any).code, 'FREEZE_INCOMPLETE');

    const nameMismatchDir = join(wsExtra, '4-DVP', 'freeze', 'round-name-mismatch');
    mkdirSync(nameMismatchDir, { recursive: true });
    writeFileSync(join(nameMismatchDir, `${'f'.repeat(64)}.json`), JSON.stringify(freezeExtra));
    const nameMismatch = call('run-extra', {
      context: { ...ctxExtra, roundId: 'round-name-mismatch' },
      roundId: 'round-name-mismatch',
    });
    assert.equal(nameMismatch?.status, 409);
    assert.equal((nameMismatch?.body as any).code, 'FREEZE_INCOMPLETE');

    const brokenDir = join(wsExtra, '4-DVP', 'freeze', 'round-broken-json');
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, `${'a'.repeat(64)}.json`), '{not-json');
    const broken = call('run-extra', {
      context: { ...ctxExtra, roundId: 'round-broken-json' },
      roundId: 'round-broken-json',
    });
    assert.equal(broken?.status, 409);
    assert.equal((broken?.body as any).code, 'FREEZE_INCOMPLETE');
  });

  await t.test('真实主体项目run校验：越项目/无权 run 拒绝，授权 run 可读', () => {
    assert.throws(
      () => call('run-b', { principal: employee }),
      (error: unknown) => error instanceof AuthorizationError,
    );
    assert.throws(
      () => call('run-does-not-exist', { principal: operator }),
      (error: unknown) => error instanceof Error && !(error instanceof AuthorizationError),
    );
    const allowed = call('run-a', { principal: operator, roundId: 'round-1' });
    assert.equal(allowed?.status, 200);
    const allowedDerived = call('run-a', { principal: operator, roundId: null });
    assert.equal(allowedDerived?.status, 200);
  });
});
