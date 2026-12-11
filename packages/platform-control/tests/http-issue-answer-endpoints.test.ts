/** 发现项回答的 HTTP 装配：POST /api/runs/:runId/findings/:key/answer 命中即读 JSON 体并写回答；
 *  run.review 可用照旧，被拒时仅 run.answer 对同一 Run 资源也允许才回落；两者都无权 403；
 *  项目范围外的 Run 拒绝。全部合成夹具与临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { PlatformStore } from '../src/store.js';
import {
  LocalOperatorPolicy,
  type PlatformAction,
  type PlatformPolicy,
  type Principal,
  type ResourceScope,
} from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'dev:answer-operator', kind: 'operator' };
/** employee 有 run.answer 但没有 run.review。 */
const employee: Principal = { actorId: 'dev:answer-employee', kind: 'operator', role: 'employee' };
/** qa 只有读权限：run.review 与 run.answer 都没有。 */
const qa: Principal = { actorId: 'dev:answer-qa', kind: 'operator', role: 'qa' };

const PROJECT_A = 'SYN-A';
const PROJECT_B = 'SYN-B';

/** 项目隔离策略：employee 只可见创建后登记进来的项目（默认空，范围外一律拒绝）；
 *  其余沿用平台策略。 */
class ScopedPolicy implements PlatformPolicy {
  private readonly base = new LocalOperatorPolicy();
  /** 建项目后由夹具填入真实项目 id。 */
  visible: string[] = [];
  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void {
    this.base.authorize(principal, action, resource);
  }
  visibleProjects(principal: Principal): string[] | null {
    return principal.role === 'employee' ? [...this.visible] : null;
  }
}

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
  api: RunningWorkbenchApi;
  runA: string;
  runB: string;
}

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-issue-answer-http-'));
  const policy = new ScopedPolicy();
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, policy, {
    requireArtifacts: false,
  });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const store = (service as unknown as { store: PlatformStore }).store;
  const projectA = service.createProject({ name: '回答合成项目A', code: PROJECT_A }, operator);
  const projectB = service.createProject({ name: '回答合成项目B', code: PROJECT_B }, operator);
  // employee 只可见项目 A：项目 B 的 Run 在资源范围检查处被拒。
  policy.visible = [projectA.projectId];
  const workA = service.createWork({
    projectId: projectA.projectId, appId: 'listing', appVersion: '1.0.0', title: '回答工作A',
  }, operator);
  const workB = service.createWork({
    projectId: projectB.projectId, appId: 'listing', appVersion: '1.0.0', title: '回答工作B',
  }, operator);
  const runA = service.createWorkRun(workA.workId, { goal: '回答问题' }, operator);
  const runB = service.createWorkRun(workB.workId, { goal: '跨范围问题' }, operator);
  store.findingsReplace(runA.runId, [{ key: 'k-1', kind: 'clarification', summary: '口径待确认' }]);
  store.findingsReplace(runB.runId, [{ key: 'k-2', kind: 'clarification', summary: '跨范围问题' }]);
  const api = await startWorkbenchServer({
    service,
    authenticate: (req: IncomingMessage) => {
      const role = req.headers['x-test-role'];
      if (role === 'employee') return employee;
      if (role === 'qa') return qa;
      return operator;
    },
  });
  return { root, service, store, api, runA: runA.runId, runB: runB.runId };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const call = async (
  api: RunningWorkbenchApi,
  path: string,
  body: unknown,
  role?: 'employee' | 'qa',
) => {
  const response = await fetch(`${api.url}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(role === undefined ? {} : { 'x-test-role': role }),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const answerPath = (runId: string, key: string) => `/api/runs/${runId}/findings/${key}/answer`;

test('run.review 可用时回答成功，返回该发现项的最新条目', async () => {
  const ctx = await setup();
  try {
    const answered = await call(ctx.api, answerPath(ctx.runA, 'k-1'), {
      answer: '按对齐口径执行',
      expectedRevision: 0,
    });
    assert.equal(answered.status, 200);
    assert.equal(answered.body.id, `${ctx.runA}:k-1`);
    assert.equal(answered.body.revision, 1);
    assert.equal(answered.body.answers[0].answer, '按对齐口径执行');
    assert.equal(answered.body.answers[0].answeredBy, operator.actorId);
  } finally {
    await teardown(ctx);
  }
});

test('只有 run.answer 的 employee 在同一 Run 上回落成功', async () => {
  const ctx = await setup();
  try {
    const answered = await call(ctx.api, answerPath(ctx.runA, 'k-1'), {
      answer: '员工补充说明',
      expectedRevision: 0,
    }, 'employee');
    assert.equal(answered.status, 200);
    assert.equal(answered.body.revision, 1);
    assert.equal(answered.body.answers[0].answeredBy, employee.actorId);
  } finally {
    await teardown(ctx);
  }
});

test('run.review 与 run.answer 都无权的 qa 被拒 403 且零写入', async () => {
  const ctx = await setup();
  try {
    const refused = await call(ctx.api, answerPath(ctx.runA, 'k-1'), {
      answer: '越权回答',
      expectedRevision: 0,
    }, 'qa');
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'PLATFORM_AUTHORIZATION_DENIED');
    const rows = ctx.store.db
      .prepare('SELECT COUNT(*) AS n FROM finding_answers WHERE run_id=?')
      .get(ctx.runA) as { n: number };
    assert.equal(rows.n, 0, '无权回答不落库');
  } finally {
    await teardown(ctx);
  }
});

test('项目范围外的 Run 回答被拒 403', async () => {
  const ctx = await setup();
  try {
    const refused = await call(ctx.api, answerPath(ctx.runB, 'k-2'), {
      answer: '跨范围回答',
      expectedRevision: 0,
    }, 'employee');
    assert.equal(refused.status, 403);
    const rows = ctx.store.db
      .prepare('SELECT COUNT(*) AS n FROM finding_answers WHERE run_id=?')
      .get(ctx.runB) as { n: number };
    assert.equal(rows.n, 0, '跨范围回答不落库');
  } finally {
    await teardown(ctx);
  }
});
