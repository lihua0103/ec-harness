import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunDataService, type RunDataDeps } from '../src/api-data/run-data-service.js';
import { PlatformError } from '../src/registry.js';
import { AuthorizationError, LocalOperatorPolicy, type Principal } from '../src/policy.js';
import type { RunRecord, WorkRecord, ModelHealthRecord } from '../src/store.js';
import type { ModelConfigSnapshot, ModelCatalogRecord } from '../src/models.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { KnowledgePrincipal } from '@ec-clinical/platform-knowledge/identity-scope';
import type { RunFinding } from '../src/service.js';

const operator: Principal = { actorId: 'user:jia', kind: 'operator' };

const runRecord = (overrides: Partial<RunRecord> = {}): RunRecord =>
  ({
    runId: 'run-1',
    workId: 'work-1',
    appId: 'app-1',
    appVersion: '1',
    releaseDigest: 'd',
    planDigest: 'p',
    inputDigest: 'i',
    input: {},
    model: null,
    dispatchedThrough: null,
    result: null,
    snapshot: { state: 'SUCCEEDED', revision: 1 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }) as unknown as RunRecord;

const workRecord = (overrides: Partial<WorkRecord> = {}): WorkRecord =>
  ({
    workId: 'work-1',
    appId: 'app-1',
    appVersion: '1',
    state: 'ACTIVE',
    projectId: 'prj-1',
    ...overrides,
  }) as unknown as WorkRecord;

const depsBase = (overrides: Partial<RunDataDeps> = {}): RunDataDeps => ({
  authorize: () => {},
  getRun: (runId) => runRecord({ runId }),
  getWork: (workId) => workRecord({ workId }),
  knowledgeAccess: () => ({ coverageFacts: async () => ({ facts: [], skipped: 0 }) } as unknown as KnowledgeAccess),
  toKnowledgePrincipal: (p) => p as unknown as KnowledgePrincipal,
  findings: () => [],
  runsForWork: () => ({ items: [] }),
  modelCatalogGet: () => undefined,
  modelHealthGet: () => undefined,
  ...overrides,
});

test('coverageMatrix：鉴权 work.read、调用知识 coverageFacts、返回矩阵输入', async () => {
  const calls: string[] = [];
  const deps = depsBase({
    authorize: (_p, action) => calls.push(action),
    knowledgeAccess: () => ({
      coverageFacts: async () => ({ facts: [], skipped: 2 }),
    } as unknown as KnowledgeAccess),
  });
  const service = createRunDataService(deps);
  const input = await service.coverageMatrix(operator);
  assert.deepEqual(calls, ['work.read']);
  assert.deepEqual(input, { pluginIds: [], scenarioFamilies: [], pageSets: [], edcFamilies: [], facts: [] });
});

test('coverageMatrix：知识读口缺成员不抛错，得到空事实', async () => {
  const deps = depsBase({
    knowledgeAccess: () => ({} as unknown as KnowledgeAccess),
  });
  const service = createRunDataService(deps);
  const input = await service.coverageMatrix(operator);
  assert.deepEqual(input, { pluginIds: [], scenarioFamilies: [], pageSets: [], edcFamilies: [], facts: [] });
});

test('projectProfile：鉴权 work.read、调用知识 projectProfile、返回档案入参', async () => {
  const calls: string[] = [];
  const deps = depsBase({
    authorize: (_p, action) => calls.push(action),
    knowledgeAccess: () => ({
      projectProfile: async () => undefined,
    } as unknown as KnowledgeAccess),
  });
  const service = createRunDataService(deps);
  const input = await service.projectProfile(operator, 'prj-1');
  assert.deepEqual(calls, ['work.read']);
  assert.deepEqual(input, { projectId: 'prj-1' });
});

test('projectProfile：知识读口缺成员不抛错', async () => {
  const deps = depsBase({
    knowledgeAccess: () => ({} as unknown as KnowledgeAccess),
  });
  const service = createRunDataService(deps);
  const input = await service.projectProfile(operator, 'prj-1');
  assert.deepEqual(input, { projectId: 'prj-1' });
});

test('projectProfile：KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND 按无档案处理', async () => {
  const deps = depsBase({
    knowledgeAccess: () => ({
      projectProfile: async () => { throw new Error('KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND'); },
    } as unknown as KnowledgeAccess),
  });
  const service = createRunDataService(deps);
  const input = await service.projectProfile(operator, 'prj-1');
  assert.deepEqual(input, { projectId: 'prj-1' });
});

test('projectProfile：其他知识错误透传', async () => {
  const deps = depsBase({
    knowledgeAccess: () => ({
      projectProfile: async () => { throw new Error('KNOWLEDGE_BOOM'); },
    } as unknown as KnowledgeAccess),
  });
  const service = createRunDataService(deps);
  await assert.rejects(() => service.projectProfile(operator, 'prj-1'), (err: unknown) => err instanceof Error && (err as Error).message === 'KNOWLEDGE_BOOM');
});

test('projectProfile：带项目白名单的主体读别的项目被拒，且不调用知识读口', async () => {
  const policy = new LocalOperatorPolicy({ allowedProjects: ['prj-allowed'] });
  let knowledgeAccessed = false;
  const deps = depsBase({
    authorize: (principal, action, scope) => policy.authorize(principal, action, scope as { projectId?: string }),
    knowledgeAccess: () => { knowledgeAccessed = true; return {} as unknown as KnowledgeAccess; },
  });
  const service = createRunDataService(deps);
  await assert.rejects(
    () => service.projectProfile(operator, 'prj-other'),
    (err: unknown) => err instanceof AuthorizationError && err.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
  );
  assert.equal(knowledgeAccessed, false);
});

test('projectProfile：白名单内的项目放行，authorize 带上 projectId 范围', async () => {
  const scopes: unknown[] = [];
  const deps = depsBase({
    authorize: (_principal, _action, scope) => { scopes.push(scope); },
    knowledgeAccess: () => ({
      projectProfile: async () => undefined,
    } as unknown as KnowledgeAccess),
  });
  const service = createRunDataService(deps);
  await service.projectProfile(operator, 'prj-1');
  assert.deepEqual(scopes, [{ projectId: 'prj-1' }]);
});

test('projectProfile：知识错误对象带 code 时按 code 判无档案', async () => {
  const deps = depsBase({
    knowledgeAccess: () => ({
      projectProfile: async () => {
        throw Object.assign(new Error('some other text'), { code: 'KNOWLEDGE_PROJECT_PROFILE_NOT_FOUND' });
      },
    } as unknown as KnowledgeAccess),
  });
  const service = createRunDataService(deps);
  const input = await service.projectProfile(operator, 'prj-1');
  assert.deepEqual(input, { projectId: 'prj-1' });
});

test('issues：workId 为 null 的 Run 跳过问题项，不伪造空串 workId', () => {
  const deps = depsBase({
    getRun: (runId) => runRecord({ runId, workId: null }),
    findings: () => [{ key: 'k1', kind: 'clarification' }],
  });
  const service = createRunDataService(deps);
  const result = service.issues(operator, { runId: 'run-bare' });
  assert.deepEqual(result.items, []);
});

test('issues：runId 给定时鉴权 run.read、getRun、取 findings', () => {
  const calls: string[] = [];
  const deps = depsBase({
    authorize: (_p, action) => calls.push(action),
    getRun: (runId) => runRecord({ runId, workId: 'work-9', snapshot: { state: 'SUCCEEDED', revision: 2 } as unknown as RunRecord['snapshot'] }),
    findings: (runId) => [{ key: 'k1', kind: 'clarification' }],
  });
  const service = createRunDataService(deps);
  const result = service.issues(operator, { runId: 'run-9' });
  assert.deepEqual(calls, ['run.read']);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 'run-9:k1');
});

test('issues：workId 给定时鉴权 work.read、getWork、取全部运行', () => {
  const calls: string[] = [];
  const deps = depsBase({
    authorize: (_p, action) => calls.push(action),
    getWork: (workId) => workRecord({ workId }),
    runsForWork: () => ({ items: [runRecord({ runId: 'run-a', workId: 'work-1' }), runRecord({ runId: 'run-b', workId: 'work-1' })] }),
    findings: (runId) => (runId === 'run-a' ? [{ key: 'x', kind: 'clarification' }] : []),
  });
  const service = createRunDataService(deps);
  const result = service.issues(operator, { workId: 'work-1' });
  assert.deepEqual(calls, ['work.read']);
  assert.equal(result.items.length, 1);
});

test('issues：两个参数都没给抛 ISSUE_FILTER_REQUIRED', () => {
  const service = createRunDataService(depsBase());
  assert.throws(() => service.issues(operator, {}), (err: unknown) => err instanceof PlatformError && (err as PlatformError).code === 'ISSUE_FILTER_REQUIRED');
});

test('knowledgeCitations：鉴权 run.read、getRun、调用知识 runCitationFacts、返回 items', async () => {
  const calls: string[] = [];
  const deps = depsBase({
    authorize: (_p, action) => calls.push(action),
    knowledgeAccess: () => ({
      runCitationFacts: async () => [],
    } as unknown as KnowledgeAccess),
  });
  const service = createRunDataService(deps);
  const result = await service.knowledgeCitations(operator, 'run-1');
  assert.deepEqual(calls, ['run.read']);
  assert.deepEqual(result, { items: [] });
});

test('knowledgeCitations：知识读口缺成员返回空 items', async () => {
  const deps = depsBase({
    knowledgeAccess: () => ({} as unknown as KnowledgeAccess),
  });
  const service = createRunDataService(deps);
  const result = await service.knowledgeCitations(operator, 'run-1');
  assert.deepEqual(result, { items: [] });
});

test('knowledgeCitations：运行不可见抛授权错误且不调用知识读口', async () => {
  let knowledgeAccessed = false;
  const deps = depsBase({
    authorize: () => { throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'run.read'); },
    getRun: () => runRecord(),
    knowledgeAccess: () => { knowledgeAccessed = true; return {} as unknown as KnowledgeAccess; },
  });
  const service = createRunDataService(deps);
  await assert.rejects(() => service.knowledgeCitations(operator, 'run-1'), (err: unknown) => err instanceof AuthorizationError);
  assert.equal(knowledgeAccessed, false);
});

test('modelRoute：鉴权 run.read、getRun、取目录/健康、返回四态', () => {
  const calls: string[] = [];
  const deps = depsBase({
    authorize: (_p, action) => calls.push(action),
    getRun: () => runRecord({ runId: 'run-1', model: { selectionId: 'sel-1' } as unknown as ModelConfigSnapshot }),
    modelCatalogGet: () => ({ entries: [{ selectionId: 'sel-1' }] } as unknown as ModelCatalogRecord),
    modelHealthGet: () => ({ state: 'healthy' } as unknown as ModelHealthRecord),
  });
  const service = createRunDataService(deps);
  const result = service.modelRoute(operator, 'run-1');
  assert.deepEqual(calls, ['run.read']);
  assert.equal(result.declared, true);
  assert.equal(result.configured, true);
  assert.equal(result.probed, true);
  assert.equal(result.succeeded, true);
});
