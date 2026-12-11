/** 计划数据端点（E2/E3/E4）的 HTTP 接线：
 *  A. 无计划时 E2 照常 200 且不带计划版本；E3 按 ORCHESTRATION_PLAN_NOT_FOUND 404；
 *  B. 有计划时 E3 给出计划版本与修订号；
 *  C. E4 成功改派先置旧版本再落新版本（同一事务），修订号不符时 200 + ok:false 且计划未被改写；
 *  D. 无权主体读别的项目的工作被拒。
 *  全部合成数据/临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { DirectoryAccessPolicy } from '../src/identity-access.js';
import { PlatformStore } from '../src/store.js';
import type { FormationRecord, FormationStepRecord } from '../src/formation-store.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:plan-endpoints', kind: 'operator' };

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
  api: RunningWorkbenchApi;
}

/** 允许的项目集合可在用例内增减，用来模拟“别的项目不可见”。 */
const setup = async (allowedProjects?: Set<string>): Promise<Ctx & { allowed: Set<string> }> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-plan-endpoints-'));
  const allowed = allowedProjects ?? new Set<string>();
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    null,
    new DirectoryAccessPolicy({ allows: (_principal, projectId) => allowed.has(projectId) }, { testAdapter: true }),
  );
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  const store = (service as unknown as { store: PlatformStore }).store;
  return { root, service, store, api, allowed };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const call = async (api: RunningWorkbenchApi, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const planDocument = (): string => JSON.stringify({
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan-1',
  version: 1,
  parentVersion: null,
  scenarioId: 'scenario-1',
  predicateRegistryRevision: 'control-generated/1',
  steps: [
    { stepId: 'lead', roleId: 'writer', dependsOn: [], inputs: [], outputs: ['lead-draft'],
      alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: [] }, budget: {}, started: false },
    { stepId: 'review', roleId: 'reader', dependsOn: [], inputs: [], outputs: ['verdict'],
      alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: [] }, budget: {}, started: false },
  ],
  budget: { maxSteps: 8, maxTokens: 1, maxDurationMs: 1, maxRetries: 0, maxConcurrency: 1 },
});

const planOf = (workId: string): OrchestrationPlanRecord => ({
  workId,
  planId: 'plan-1',
  version: 1,
  parentVersion: null,
  scenarioId: 'scenario-1',
  triggerObservationRef: null,
  changeReason: null,
  status: 'ACTIVE',
  digest: 'digest-1',
  document: planDocument(),
  createdAt: '2026-01-01T00:00:00.000Z',
});

const stepOf = (stepId: string, roleId: string, position: number): FormationStepRecord => ({
  formationId: 'formation-1',
  stepId,
  roleId,
  kind: 'lead',
  dependsOn: [],
  position,
  state: 'PENDING',
  attempts: 0,
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const formationOf = (workId: string): FormationRecord => ({
  formationId: 'formation-1',
  workId,
  runId: 'formation-1',
  scenarioId: 'scenario-1',
  formationKind: 'coauthor',
  planRevision: 1,
  state: 'ACTIVE',
  planId: 'plan-1',
  planVersion: 1,
  maxConcurrency: 1,
  degradable: '{}',
  degradations: '[]',
  resolutions: '[]',
  cancelRequested: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

/** 建一个项目与一条 Work；返回两者的 id。 */
const seedWork = async (ctx: Ctx & { allowed: Set<string> }): Promise<{ projectId: string; workId: string }> => {
  const project = ctx.service.createProject({ name: 'Synthetic plan project' }, operator);
  ctx.allowed.add(project.projectId);
  const work = ctx.service.createWork({
    projectId: project.projectId,
    appId: 'listing',
    appVersion: '1.0.0',
    title: 'Synthetic plan work',
  }, operator);
  return { projectId: project.projectId, workId: work.workId };
};

test('E2：没有计划时 200，计划版本为空', async () => {
  const ctx = await setup();
  try {
    const { workId } = await seedWork(ctx);
    const response = await call(ctx.api, 'GET', `/api/works/${workId}/plan-activity`);
    assert.equal(response.status, 200);
    assert.equal(response.body.workId, workId);
    assert.deepEqual(response.body.planVersions ?? [], []);
  } finally {
    await teardown(ctx);
  }
});

test('E3：没有活动计划时 404 ORCHESTRATION_PLAN_NOT_FOUND', async () => {
  const ctx = await setup();
  try {
    const { workId } = await seedWork(ctx);
    const response = await call(ctx.api, 'GET', `/api/works/${workId}/plan`);
    assert.equal(response.status, 404);
    assert.equal(response.body.code, 'ORCHESTRATION_PLAN_NOT_FOUND');
  } finally {
    await teardown(ctx);
  }
});

test('E3：有计划时给出计划版本、步骤与修订号', async () => {
  const ctx = await setup();
  try {
    const { workId } = await seedWork(ctx);
    ctx.store.orchestrationPlanInsert(planOf(workId));
    ctx.store.formationInsert(formationOf(workId), [stepOf('lead', 'writer', 0), stepOf('review', 'reader', 1)]);
    const response = await call(ctx.api, 'GET', `/api/works/${workId}/plan`);
    assert.equal(response.status, 200);
    assert.equal(response.body.plan.planId, 'plan-1');
    assert.equal(response.body.plan.revision, 1);
    assert.equal(response.body.expectedPlanRevision, 1);
    assert.deepEqual(response.body.plan.steps, [
      { stepId: 'lead', roleId: 'writer' },
      { stepId: 'review', roleId: 'reader' },
    ]);
    assert.deepEqual(response.body.stepStates, { lead: 'not-started', review: 'not-started' });
  } finally {
    await teardown(ctx);
  }
});

test('E4：成功改派先置旧版本再落新版本，返回 200 与 ok:true', async () => {
  const ctx = await setup();
  try {
    const { workId } = await seedWork(ctx);
    ctx.store.orchestrationPlanInsert(planOf(workId));
    ctx.store.formationInsert(formationOf(workId), [stepOf('lead', 'writer', 0), stepOf('review', 'reader', 1)]);
    const response = await call(ctx.api, 'POST', `/api/works/${workId}/plan/reassign`, {
      changes: [{ stepId: 'lead', toRoleId: 'editor' }],
      expectedPlanRevision: 1,
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.newPlanRevision, 2);
    const versions = ctx.store.orchestrationPlanList(workId);
    assert.deepEqual(versions.map((plan) => plan.version), [1, 2]);
    assert.equal(versions[0]?.status, 'SUPERSEDED');
    assert.equal(versions[1]?.status, 'ACTIVE');
  } finally {
    await teardown(ctx);
  }
});

test('E4：修订号不符时 200 + ok:false PLAN_REVISION_CONFLICT，库里计划未被改写', async () => {
  const ctx = await setup();
  try {
    const { workId } = await seedWork(ctx);
    ctx.store.orchestrationPlanInsert(planOf(workId));
    ctx.store.formationInsert(formationOf(workId), [stepOf('lead', 'writer', 0), stepOf('review', 'reader', 1)]);
    const before = ctx.store.orchestrationPlanList(workId);
    const response = await call(ctx.api, 'POST', `/api/works/${workId}/plan/reassign`, {
      changes: [{ stepId: 'lead', toRoleId: 'editor' }],
      expectedPlanRevision: 7,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: false, code: 'PLAN_REVISION_CONFLICT' });
    assert.deepEqual(ctx.store.orchestrationPlanList(workId), before);
  } finally {
    await teardown(ctx);
  }
});

test('无权主体读别的项目的工作被拒（403）', async () => {
  const allowed = new Set<string>();
  const ctx = await setup(allowed);
  try {
    const { projectId, workId } = await seedWork(ctx);
    allowed.delete(projectId);
    for (const path of [`/api/works/${workId}/plan-activity`, `/api/works/${workId}/plan`]) {
      const response = await call(ctx.api, 'GET', path);
      assert.equal(response.status, 403);
      assert.equal(response.body.code, 'PLATFORM_PROJECT_ACCESS_DENIED');
    }
  } finally {
    await teardown(ctx);
  }
});
