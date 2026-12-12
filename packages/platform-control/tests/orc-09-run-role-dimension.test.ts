/** ORC-09：运行事实带角色维度——按角色读取运行事实（问题项）。
 *  角色来源与 runDiagnosis 同口径：队形步骤身份优先，其次 Run 冻结的临床角色选角。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunDataService, type RunDataDeps } from '../src/api-data/run-data-service.js';
import type { Principal } from '../src/policy.js';
import type { RunRecord, WorkRecord } from '../src/store.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { KnowledgePrincipal } from '@ec-clinical/platform-knowledge/identity-scope';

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

const formationRun = (runId: string, roleId: string): RunRecord =>
  runRecord({
    runId,
    context: {
      goal: 'g',
      previousRuns: [],
      truncated: false,
      formation: { roleId },
    } as unknown as RunRecord['context'],
  });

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

test('issues：按 roleId 过滤只返回该角色的运行事实，不传时返回全部', () => {
  const runs = [formationRun('run-pm', 'clinical.pm'), formationRun('run-dbd', 'clinical.dbd')];
  const deps = depsBase({
    runsForWork: () => ({ items: runs }),
    findings: (runId) => [{ key: 'k', kind: 'clarification' }],
  });
  const service = createRunDataService(deps);

  const filtered = service.issues(operator, { workId: 'work-1', roleId: 'clinical.pm' });
  assert.deepEqual(filtered.items.map((item) => item.runId), ['run-pm']);

  const all = service.issues(operator, { workId: 'work-1' });
  assert.deepEqual(all.items.map((item) => item.runId), ['run-pm', 'run-dbd']);
});

test('issues：Run 没有队形身份时退回冻结的临床角色选角', () => {
  const deps = depsBase({
    runsForWork: () => ({
      items: [runRecord({ runId: 'run-stats', clinicalRoleSelection: { roles: [{ id: 'clinical.stats', version: '1.0.0' }] } })],
    }),
    findings: () => [{ key: 'k', kind: 'clarification' }],
  });
  const service = createRunDataService(deps);

  assert.deepEqual(service.issues(operator, { workId: 'work-1', roleId: 'clinical.stats' }).items.map((i) => i.runId), ['run-stats']);
  assert.deepEqual(service.issues(operator, { workId: 'work-1', roleId: 'clinical.pm' }).items, []);
});

const scenarioRun = (runId: string, scenarioId: string | null): RunRecord =>
  runRecord({
    runId,
    scenario: {
      id: scenarioId,
      formation: 'single-direct',
      match: 'declared',
    },
  } as unknown as RunRecord);

test('issues：按 scenarioId 过滤只返回该场景的运行事实，不传时返回全部', () => {
  const runs = [scenarioRun('run-dvp', 'dvp.build'), scenarioRun('run-qc', 'dvp.qc')];
  const deps = depsBase({
    runsForWork: () => ({ items: runs }),
    findings: (runId) => [{ key: 'k', kind: 'clarification' }],
  });
  const service = createRunDataService(deps);

  assert.deepEqual(
    service.issues(operator, { workId: 'work-1', scenarioId: 'dvp.build' }).items.map((item) => item.runId),
    ['run-dvp'],
  );
  assert.deepEqual(service.issues(operator, { workId: 'work-1' }).items.map((item) => item.runId), ['run-dvp', 'run-qc']);
});

test('issues：场景未冻结的运行在按场景过滤时被排除，角色与场景可同时过滤', () => {
  const runs = [
    formationRun('run-pm', 'clinical.pm'),
    { ...scenarioRun('run-qc', 'dvp.qc'), context: { formation: { roleId: 'clinical.dm' } } } as unknown as RunRecord,
  ];
  const deps = depsBase({
    runsForWork: () => ({ items: runs }),
    findings: () => [{ key: 'k', kind: 'clarification' }],
  });
  const service = createRunDataService(deps);

  assert.deepEqual(service.issues(operator, { workId: 'work-1', scenarioId: 'dvp.qc' }).items.map((i) => i.runId), ['run-qc']);
  assert.deepEqual(
    service.issues(operator, { workId: 'work-1', roleId: 'clinical.pm', scenarioId: 'dvp.qc' }).items,
    [],
  );
  assert.deepEqual(
    service.issues(operator, { runId: 'run-pm', scenarioId: 'dvp.qc' }).items,
    [],
  );
});

test('issues：runId 路径下角色不匹配返回空，匹配时返回问题项', () => {
  const deps = depsBase({
    getRun: (runId) => formationRun(runId, 'clinical.dm'),
    findings: () => [{ key: 'k', kind: 'clarification' }],
  });
  const service = createRunDataService(deps);

  assert.deepEqual(service.issues(operator, { runId: 'run-dm', roleId: 'clinical.pm' }).items, []);
  assert.equal(service.issues(operator, { runId: 'run-dm', roleId: 'clinical.dm' }).items.length, 1);
});
