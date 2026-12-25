import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import {
  AuthorizationError,
  LocalOperatorPolicy,
  type PlatformAction,
  type Principal,
  type ResourceScope,
} from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:anchor-test', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:anchor-test', kind: 'service' };
const foreign: Principal = { actorId: 'session:anchor-foreign', kind: 'operator' };
const digest = 'd'.repeat(64);

class ProjectScopedPolicy extends LocalOperatorPolicy {
  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void {
    if (principal.actorId === foreign.actorId && resource?.projectId !== undefined) {
      throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', resource.projectId);
    }
    super.authorize(principal, action, resource);
  }
}

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-anchor-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, new ProjectScopedPolicy());
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  return { root, service, api };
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

const workWithBinding = (service: PlatformControlService, title: string, sessionId: string) => {
  const work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title }, operator);
  const domain = service.registerDomain({ owner: `owner:${operator.actorId}`, kind: 'local', capabilities: [] }, operator);
  const binding = service.bindWorkSession(
    { workId: work.workId, domainId: domain.domainId, sessionId, releaseDigest: digest },
    operator,
  );
  return { work, binding, domain };
};

interface RawStore {
  db: {
    prepare(sql: string): { get(...args: unknown[]): unknown; run(...args: unknown[]): unknown };
  };
  artifactInsert(runId: string, artifact: unknown): void;
}
const storeOf = (service: PlatformControlService): RawStore =>
  (service as unknown as { store: RawStore }).store;
const recordActivityOf = (service: PlatformControlService, runId: string, activity: unknown): void =>
  (service as unknown as { recordActivity(runId: string, activity: unknown): void }).recordActivity(runId, activity);

test('page run freezes the bound session anchor, records a page submission and writes RUN_CHAT_ANCHORED', async () => {
  const { root, service, api } = await setup();
  try {
    const { work, binding } = workWithBinding(service, '锚点页面发起', 'session-page-1');
    // 请求体伪造 sessionId/source 不被信任：锚点只取服务端当前绑定与入口声明的来源。
    const created = await call(api, 'POST', `/api/works/${work.workId}/runs`, {
      input: { goal: '检查批次' }, sessionId: 'session-forged', source: 'formation',
    });
    assert.equal(created.status, 201);
    const run = created.body as {
      runId: string;
      anchor?: { workId: string; bindingId: string; sessionId: string; source: string; submissionId?: string; anchoredAt: string } | null;
      sessionId?: string | null;
    };
    assert.equal(run.anchor?.workId, work.workId);
    assert.equal(run.anchor?.bindingId, binding.bindingId);
    assert.equal(run.anchor?.sessionId, 'session-page-1');
    assert.equal(run.anchor?.source, 'page');
    assert.equal(run.sessionId, 'session-page-1');
    assert.equal(typeof run.anchor?.anchoredAt, 'string');

    const detail = await call(api, 'GET', `/api/runs/${run.runId}`);
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.anchor, run.anchor);
    assert.equal(detail.body.sessionId, 'session-page-1');

    const list = await call(api, 'GET', `/api/works/${work.workId}/runs`);
    assert.equal(list.status, 200);
    assert.equal(list.body.items[0].anchor.sessionId, 'session-page-1');
    assert.equal(list.body.items[0].sessionId, 'session-page-1');

    const submissions = service.submissionsForWork(work.workId, operator);
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].submissionId, run.anchor?.submissionId);
    assert.equal(submissions[0].source, 'page');
    assert.equal(submissions[0].runId, run.runId);
    assert.equal(submissions[0].sessionId, 'session-page-1');
    // 幂等：同一 runId 的登记重放不会产生第二条提交意图。
    const replay = (service as unknown as {
      submissions: { record(draft: unknown, actor: string): { submissionId: string } };
    }).submissions.record({
      workId: work.workId, domainId: binding.domainId, sessionId: binding.sessionId,
      requestId: `run:${run.runId}`, submittedBy: operator.actorId, input: { goal: '检查批次' },
      source: 'page', runId: run.runId,
    }, operator.actorId);
    assert.equal(replay.submissionId, submissions[0].submissionId);
    assert.equal(service.submissionsForWork(work.workId, operator).length, 1);

    const audit = await call(api, 'GET', `/api/audit?action=RUN_CHAT_ANCHORED&target=${run.runId}`);
    assert.equal(audit.status, 200);
    assert.equal(audit.body.total, 1);
    assert.equal(audit.body.items[0].details.sessionId, 'session-page-1');
    assert.equal(audit.body.items[0].details.bindingId, binding.bindingId);
    assert.equal(audit.body.items[0].details.source, 'page');
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('chat runs keep chat source without a page submission; unbound works keep anchor null', async () => {
  const { root, service, api } = await setup();
  try {
    const chatWork = workWithBinding(service, '锚点会话发起', 'session-chat-1');
    const chatRun = service.createWorkRun(chatWork.work.workId, { goal: '会话发起' }, operator, { source: 'chat' });
    assert.equal(chatRun.anchor?.source, 'chat');
    assert.equal(chatRun.anchor?.sessionId, 'session-chat-1');
    assert.equal(chatRun.anchor?.submissionId, undefined);
    assert.equal(service.submissionsForWork(chatWork.work.workId, operator).length, 0);

    assert.throws(
      () => service.createWorkRun(chatWork.work.workId, { goal: '无效来源' }, operator, { source: 'bogus' as 'page' }),
      (error: unknown) => error instanceof PlatformError && error.code === 'RUN_ANCHOR_SOURCE_INVALID',
    );

    const loose = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '无绑定工作' }, operator);
    const looseRun = service.createWorkRun(loose.workId, { goal: '无绑定' }, operator);
    assert.equal(looseRun.anchor, null);
    const detail = await call(api, 'GET', `/api/runs/${looseRun.runId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.anchor, null);
    assert.equal(detail.body.sessionId, null);
    const audit = await call(api, 'GET', `/api/audit?action=RUN_CHAT_ANCHORED&target=${looseRun.runId}`);
    assert.equal(audit.body.total, 0);
    assert.equal(service.submissionsForWork(loose.workId, operator).length, 0);
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('run conversation is derived on read from record/events/artifacts, works without anchor, and fails closed', async () => {
  const { root, service, api } = await setup();
  try {
    const { work } = workWithBinding(service, '投影工作', 'session-conv-1');
    const run = service.createWorkRun(work.workId, { goal: '投影输入' }, operator);
    storeOf(service).artifactInsert(run.runId, {
      name: 'report.csv', digest: 'e'.repeat(64), bytes: 128, mediaType: 'text/csv', createdAt: new Date().toISOString(),
    });
    service.fail(run.runId, run.snapshot.revision, 'SYNTHETIC_FAILURE', supervisor);

    const conv = await call(api, 'GET', `/api/works/${work.workId}/runs/${run.runId}/conversation`);
    assert.equal(conv.status, 200);
    assert.equal(conv.body.workId, work.workId);
    assert.equal(conv.body.runId, run.runId);
    assert.equal(conv.body.anchor.sessionId, 'session-conv-1');
    const items = conv.body.items as Array<{
      seq: number; kind: string; status?: string; text?: string; errorCode?: string;
      artifact?: { name: string };
    }>;
    assert.deepEqual(items.map((item) => item.seq), items.map((_item, index) => index + 1));
    assert.equal(items.some((item) => item.kind === 'input' && item.text?.includes('投影输入')), true);
    assert.equal(items.some((item) => item.kind === 'failure' && item.errorCode?.includes('SYNTHETIC_FAILURE')), true);
    assert.equal(items.some((item) => item.kind === 'status' && item.status === 'FAILED'), true);
    assert.equal(items.some((item) => item.kind === 'artifact' && item.artifact?.name === 'report.csv'), true);

    // 无锚点历史 Run：把已存 body 的 anchor 去掉（旧记录形态），解码归一化为 null，投影仍只读可见。
    const store = storeOf(service);
    const row = store.db.prepare('SELECT body FROM runs WHERE run_id=?').get(run.runId) as { body: string };
    const legacy = JSON.parse(row.body) as Record<string, unknown>;
    delete legacy.anchor;
    store.db.prepare('UPDATE runs SET body=? WHERE run_id=?').run(JSON.stringify(legacy), run.runId);
    assert.equal(service.getRun(run.runId, operator).anchor ?? null, null);
    const legacyConv = await call(api, 'GET', `/api/works/${work.workId}/runs/${run.runId}/conversation`);
    assert.equal(legacyConv.status, 200);
    assert.equal(legacyConv.body.anchor, null);
    assert.equal(legacyConv.body.items.some((item: { kind: string }) => item.kind === 'input'), true);
    assert.equal(legacyConv.body.items.some((item: { kind: string }) => item.kind === 'failure'), true);

    const other = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '另一个工作' }, operator);
    const wrongWork = await call(api, 'GET', `/api/works/${other.workId}/runs/${run.runId}/conversation`);
    assert.equal(wrongWork.status >= 400, true);
    assert.equal(wrongWork.body.code, 'RUN_NOT_FOUND');
    assert.throws(
      () => service.runConversation(work.workId, run.runId, foreign),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
    );
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('run conversation projects live model activities between events and the final status, skipping empty text', async () => {
  const { root, service, api } = await setup();
  try {
    const { work } = workWithBinding(service, '活动投影工作', 'session-conv-2');
    const run = service.createWorkRun(work.workId, { goal: '活动投影输入' }, operator);
    recordActivityOf(service, run.runId, { kind: 'reasoning', text: '先核对数据字典', sessionId: 's1', createdAt: 't1' });
    recordActivityOf(service, run.runId, { kind: 'tool-call', text: 'query_cohort', detail: '{"cohort":"A"}', sessionId: 's1', createdAt: 't2' });
    recordActivityOf(service, run.runId, { kind: 'text', text: '', detail: '空文本不投影', sessionId: 's1', createdAt: 't3' });
    const long = '长'.repeat(4100);
    recordActivityOf(service, run.runId, { kind: 'text', text: long, sessionId: 's1', createdAt: 't4' });
    service.fail(run.runId, run.snapshot.revision, 'SYNTHETIC_FAILURE', supervisor);

    const conv = await call(api, 'GET', `/api/works/${work.workId}/runs/${run.runId}/conversation`);
    assert.equal(conv.status, 200);
    const items = conv.body.items as Array<{ seq: number; kind: string; status?: string; text?: string }>;
    const activities = items.filter((item) => item.kind === 'activity');
    // 空文本活动被跳过；其余按记录顺序投影，status 承载活动 kind 原值。
    assert.equal(activities.length, 3);
    assert.equal(activities[0]?.status, 'reasoning');
    assert.equal(activities[0]?.text, '先核对数据字典');
    assert.equal(activities[1]?.status, 'tool-call');
    assert.equal(activities[1]?.text, 'query_cohort');
    // 活动文本截断到 4000 字符。
    assert.equal(activities[2]?.text?.length, 4000);
    // 活动条目位于 run 事件之后、最终快照状态之前，seq 保持连续。
    const finalStatusIndex = items.findIndex((item) => item.kind === 'status' && item.status === 'FAILED');
    assert.notEqual(finalStatusIndex, -1);
    assert.equal(activities.every((item) => item.seq < items[finalStatusIndex]!.seq), true);
    assert.deepEqual(items.map((item) => item.seq), items.map((_item, index) => index + 1));
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
