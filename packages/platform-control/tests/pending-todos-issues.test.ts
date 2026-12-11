/** 统一待办里的业务复核事项：只有业务复核且档位 A1 的发现项进入待办（A2/A3 与其他三类显式排除），
 *  待办项带 workId/runId 与来源；回答 A1 业务复核发现项时经既有 openForDecision 自动开一个决定包，
 *  同一 Run 重复复核不重复开包。全部合成数据与临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PostHolderDirectory } from '@ec-clinical/platform-runtime';
import { PlatformControlService } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import { handleIssueRequest } from '../src/api-data/issue-answer-routes.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'dev:issue-todo', kind: 'operator' };

/** 岗位目录三级齐全：第 0 级岗位与升级链都有合格处理人。 */
const directory: PostHolderDirectory[] = [
  { postId: 'post', holders: [operator.actorId], transitional: false },
  { postId: 'project-owner', holders: ['dev:po'], transitional: false },
  { postId: 'platform-owner', holders: ['dev:plat'], transitional: false },
];
const projectMembers = [operator.actorId, 'dev:po', 'dev:plat'];

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
  runId: string;
  workId: string;
}

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-todos-issues-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
  });
  service.setDecisionRouting(() => ({ directory, projectMembers, now: new Date().toISOString() }));
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const project = service.createProject({ name: '业务复核合成项目', code: 'SYN-ISSUE' }, operator);
  const work = service.createWork({
    projectId: project.projectId, appId: 'listing', appVersion: '1.0.0', title: '业务复核工作',
  }, operator);
  const run = service.createWorkRun(work.workId, { goal: '上报业务复核事项' }, operator);
  const store = (service as unknown as { store: PlatformStore }).store;
  return { root, service, store, runId: run.runId, workId: work.workId };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

/** 走真实回答入口：issueRouteDeps 的 appendAnswer 端口里挂着 A1 自动开包。 */
const answer = (ctx: Ctx, key: string, expectedRevision: number) => handleIssueRequest(
  ctx.service.issueRouteDeps(operator),
  {
    method: 'POST',
    segments: ['api', 'runs', ctx.runId, 'findings', key, 'answer'],
    body: { answer: '同意按该口径执行', expectedRevision },
    principal: operator,
  },
);

const openPackages = (ctx: Ctx) => ctx.store.decisionPackageListByRun(ctx.runId)
  .filter((record) => record.status === 'PENDING' || record.status === 'ESCALATED');

test('待办只纳入业务复核 A1：A2/A3 与其他三类一律不出现', async () => {
  const ctx = await setup();
  try {
    ctx.store.findingsReplace(ctx.runId, [
      { key: 'k-a1', kind: 'business-review', severity: 'error', summary: '口径待业务复核' },
      { key: 'k-a2', kind: 'business-review', severity: 'warning' },
      { key: 'k-a3', kind: 'business-review', severity: 'info' },
      { key: 'k-a3-default', kind: 'business-review' },
      { key: 'k-clar', kind: 'clarification', severity: 'error' },
      { key: 'k-env', kind: 'environment-failure', severity: 'error' },
      { key: 'k-native', kind: 'native-authorization', severity: 'error' },
    ]);
    const issues = ctx.service.pendingTodos(operator).filter((item) => item.kind === 'issue');
    assert.deepEqual(issues.map((item) => item.id), [`${ctx.runId}:k-a1`]);
    const [item] = issues;
    assert.equal(item!.runId, ctx.runId);
    assert.equal(item!.workId, ctx.workId);
    assert.match(item!.summary, /业务复核/);
    assert.match(item!.summary, /口径待业务复核/);
    assert.match(item!.resolveHint, /findings\/:key\/answer/);
  } finally {
    await teardown(ctx);
  }
});

test('回答 A1 业务复核发现项自动开一个决定包，重复回答不重复开包', async () => {
  const ctx = await setup();
  try {
    ctx.store.findingsReplace(ctx.runId, [
      { key: 'k-a1', kind: 'business-review', severity: 'error', summary: '口径待业务复核' },
      { key: 'k-a2', kind: 'business-review', severity: 'warning' },
    ]);
    const first = answer(ctx, 'k-a1', 0);
    assert.equal(first?.status, 200);
    const opened = openPackages(ctx);
    assert.equal(opened.length, 1, 'A1 业务复核回答后应开一个未决包');
    assert.equal(opened[0]!.workId, ctx.workId);

    const second = answer(ctx, 'k-a1', 1);
    assert.equal(second?.status, 200);
    assert.equal(openPackages(ctx).length, 1, '同一 Run 重复复核复用未决包，不重复开包');

    // A2 不满足进入待办的条件，回答它不开包。
    const a2 = answer(ctx, 'k-a2', 0);
    assert.equal(a2?.status, 200);
    assert.equal(openPackages(ctx).length, 1, 'A2 复核不触发自动开包');
  } finally {
    await teardown(ctx);
  }
});
