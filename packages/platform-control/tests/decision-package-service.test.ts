// 决定包服务：用真实流转内核 + 内存假端口，覆盖鉴权、分页视图、开包、裁决/撤回/分派，
// 决策门拒绝时的幂等开包，以及到期推进与到期回调。
import test from 'node:test';
import assert from 'node:assert/strict';
import type { PostHolderDirectory, WaitPolicy } from '@ec-clinical/platform-runtime';
import type { Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import type {
  DecisionPackagePage,
  DecisionPackageQuery,
  DecisionPackageRecord,
} from '../src/decision-package-store.js';
import type { DecisionPackageFlowPorts } from '../src/autonomy/decision-package-flow.js';
import {
  createDecisionPackageService,
  DEFAULT_SYSTEM_WAIT_POLICY,
  type DecisionPackageServiceDeps,
  type OpenDecisionPackageInput,
} from '../src/autonomy/decision-package-service.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const principal: Principal = { actorId: 'u1', kind: 'operator' };

const waitPolicy: WaitPolicy = { levelTimeoutSeconds: [60, 600, 3600], onExpiry: 'hold' };

/** 一条开包入参：run/work 归属与处理人可用参数覆盖。 */
const openInput = (overrides: Partial<OpenDecisionPackageInput> = {}): OpenDecisionPackageInput => ({
  packageId: 'pkg-1',
  subject: '是否按对齐口径放量',
  scenarioId: 'triage',
  evidence: [{ ref: 'artifact:abc123', label: '口径说明' }],
  options: [{ id: 'opt-a', summary: '维持现状' }, { id: 'opt-b', summary: '放量一档' }],
  recommendation: 'opt-b',
  counterEvidence: [{ ref: 'run:run-1/steps/1.json' }],
  validUntil: at(7200),
  waitPolicy,
  routing: { postId: 'post-x' },
  runId: 'run-1',
  workId: 'work-1',
  ...overrides,
});

/** 内存假端口 + 假读口：行表、到期候选、审计流与可控时钟。 */
interface FakeService {
  deps: DecisionPackageServiceDeps;
  rows: Map<string, DecisionPackageRecord>;
  authorized: { action: string; resource?: unknown }[];
  decided: { packageId: string; outcome: string; actor: string }[];
  expired: string[];
  setNow(now: string): void;
}

const fakeService = (options: { deny?: string; defaultWaitPolicy?: WaitPolicy } = {}): FakeService => {
  const rows = new Map<string, DecisionPackageRecord>();
  const authorized: { action: string; resource?: unknown }[] = [];
  const decided: { packageId: string; outcome: string; actor: string }[] = [];
  const expired: string[] = [];
  // 目录按路由适配的真实形状给全三级：本岗位 + 项目负责人 + 平台负责人（开包按目录定层级）。
  const directory: PostHolderDirectory[] = [
    { postId: 'post-x', holders: ['u1'], transitional: false },
    { postId: 'post', holders: ['u1'], transitional: false },
    { postId: 'project-owner', holders: ['po1'], transitional: false },
    { postId: 'platform-owner', holders: ['plat1'], transitional: false },
  ];
  let now = T0;
  const ports: DecisionPackageFlowPorts = {
    insert(record) { rows.set(record.packageId, record); },
    save(record) {
      if (!rows.has(record.packageId)) return false;
      rows.set(record.packageId, record);
      return true;
    },
    get(packageId) { return rows.get(packageId); },
    due(_now, limit) {
      return [...rows.values()]
        .filter((row) => row.status === 'PENDING' || row.status === 'ESCALATED')
        .slice(0, limit);
    },
    routing() { return { directory, projectMembers: ['u1'], now }; },
    audit() {},
  };
  /** 读口共用的筛选：按条件过滤行并切窗口，total 为窗口前的命中数。 */
  const pageOf = (query: DecisionPackageQuery): DecisionPackagePage => {
    const matched = [...rows.values()].filter((row) => {
      if (query.runId !== undefined && row.runId !== query.runId) return false;
      if (query.status === 'OPEN' && row.status !== 'PENDING' && row.status !== 'ESCALATED') return false;
      if (query.status !== undefined && query.status !== 'OPEN' && row.status !== query.status) return false;
      return true;
    });
    return { items: matched.slice(query.offset, query.offset + query.limit), total: matched.length };
  };
  const deps: DecisionPackageServiceDeps = {
    ports: () => ports,
    authorize(_principal, action, resource) {
      if (options.deny === action) throw new PlatformError('PLATFORM_AUTHORIZATION_DENIED', action);
      authorized.push({ action, resource });
    },
    query: pageOf,
    listForAssignee(assignee, limit, offset) {
      const matched = [...rows.values()].filter((row) => {
        if (row.status !== 'PENDING' && row.status !== 'ESCALATED') return false;
        return (JSON.parse(row.document) as { routing: { assignees: string[] } }).routing.assignees.includes(assignee);
      });
      return { items: matched.slice(offset, offset + limit), total: matched.length };
    },
    listByRun: (runId) => [...rows.values()].filter((row) => row.runId === runId),
    now: () => now,
    ...(options.defaultWaitPolicy === undefined ? {} : { defaultWaitPolicy: options.defaultWaitPolicy }),
    onDecided(pkg, outcome, actor) { decided.push({ packageId: pkg.packageId, outcome, actor: actor.actorId }); },
    onExpired(pkg) { expired.push(pkg.packageId); },
  };
  return {
    deps,
    rows,
    authorized,
    decided,
    expired,
    setNow(next: string) { now = next; },
  };
};

const actionsOf = (fake: FakeService): string[] => fake.authorized.map((call) => call.action);

test('list authorizes decision.read, returns parsed views and rejects an out-of-range limit', () => {
  const fake = fakeService();
  const service = createDecisionPackageService(fake.deps);
  service.open(openInput(), principal);
  const page = service.list({ limit: 10, offset: 0 }, principal);
  assert.equal(page.total, 1);
  assert.equal(page.items[0]?.document.packageId, 'pkg-1');
  assert.deepEqual(fake.authorized.at(-1), { action: 'decision.read', resource: undefined });
  assert.throws(
    () => service.list({ limit: 101, offset: 0 }, principal),
    (error: unknown) => error instanceof PlatformError && error.code === 'DECISION_PAGE_INVALID',
  );
});

test('list rejects a malformed stored document with DECISION_PACKAGE_DOCUMENT_INVALID', () => {
  const fake = fakeService();
  const service = createDecisionPackageService(fake.deps);
  service.open(openInput(), principal);
  fake.rows.set('pkg-1', { ...fake.rows.get('pkg-1')!, document: '{' });
  assert.throws(
    () => service.list({ limit: 10, offset: 0 }, principal),
    (error: unknown) => error instanceof PlatformError && error.code === 'DECISION_PACKAGE_DOCUMENT_INVALID',
  );
});

test('todo reads the todo of the principal actorId and get rejects an unknown package', () => {
  const fake = fakeService();
  const service = createDecisionPackageService(fake.deps);
  service.open(openInput(), principal);
  assert.equal(service.todo(principal, 10, 0).items[0]?.packageId, 'pkg-1');
  assert.equal(service.todo({ actorId: 'u2', kind: 'operator' }, 10, 0).total, 0);
  assert.throws(
    () => service.get('pkg-missing', principal),
    (error: unknown) => error instanceof PlatformError && error.code === 'DECISION_PACKAGE_NOT_FOUND',
  );
});

test('open authorizes decision.open and work.read when a workId is given', () => {
  const fake = fakeService();
  const service = createDecisionPackageService(fake.deps);
  const view = service.open(openInput(), principal);
  assert.equal(view.document.status, 'PENDING');
  assert.deepEqual(view.document.routing.assignees, ['u1']);
  assert.equal(view.runId, 'run-1');
  assert.deepEqual(fake.authorized, [
    { action: 'decision.open', resource: undefined },
    { action: 'work.read', resource: { workId: 'work-1' } },
  ]);
});

test('decide authorizes, calls the kernel and fires onDecided', () => {
  const fake = fakeService();
  const service = createDecisionPackageService(fake.deps);
  service.open(openInput(), principal);
  const view = service.decide('pkg-1', { outcome: 'approve', note: '同意' }, principal);
  assert.equal(view.document.status, 'DECIDED');
  assert.deepEqual(fake.decided, [{ packageId: 'pkg-1', outcome: 'approve', actor: 'u1' }]);
  assert.ok(actionsOf(fake).includes('decision.decide'));
});

test('withdraw and reassign authorize their own actions and change the stored status', () => {
  const fake = fakeService();
  const service = createDecisionPackageService(fake.deps);
  service.open(openInput(), principal);
  assert.equal(service.reassign('pkg-1', { assignee: 'u2', note: '换人' }, principal).document.routing.assignees[0], 'u2');
  assert.equal(service.withdraw('pkg-1', { reason: '作废' }, principal).document.status, 'WITHDRAWN');
  assert.ok(actionsOf(fake).includes('decision.reassign'));
  assert.ok(actionsOf(fake).includes('decision.withdraw'));
});

test('openForDecision reuses the open package of the same run instead of opening a second one', () => {
  const fake = fakeService();
  const service = createDecisionPackageService(fake.deps);
  service.open(openInput(), principal);
  const reused = service.openForDecision({
    runId: 'run-1', scenarioId: 'triage', subject: '重试', action: 'run.dispatch', reason: '档位不足', basis: 'A1',
  }, principal);
  assert.equal(reused.reused, true);
  assert.equal(reused.package.packageId, 'pkg-1');
  assert.equal(fake.rows.size, 1);
});

test('openForDecision opens an A1 package with approve/reject options and run evidence', () => {
  const fake = fakeService();
  const service = createDecisionPackageService(fake.deps);
  const opened = service.openForDecision({
    runId: 'run-2', workId: 'work-1', scenarioId: 'triage', subject: '放量需人工确认',
    action: 'run.dispatch', reason: '档位超出上限', basis: 'HUMAN_APPROVAL_ABSENT',
  }, principal);
  assert.equal(opened.reused, false);
  const pkg = opened.package.document;
  assert.deepEqual(pkg.options.map((option) => option.id), ['approve', 'reject']);
  assert.equal(pkg.recommendation, 'approve');
  assert.deepEqual(pkg.counterEvidence.map((item) => item.label), ['档位超出上限', 'HUMAN_APPROVAL_ABSENT']);
  assert.ok(pkg.evidence.every((item) => item.ref.startsWith('run:run-2/')));
  assert.deepEqual(pkg.waitPolicy, DEFAULT_SYSTEM_WAIT_POLICY);
  assert.equal(opened.package.workId, 'work-1');
});

test('openForDecision falls back to the built-in wait policy and prefers a configured one', () => {
  const withoutPolicy = fakeService();
  const builtIn = createDecisionPackageService(withoutPolicy.deps).openForDecision({
    runId: 'run-3', scenarioId: 'triage', subject: 'x', action: 'run.dispatch', reason: 'r', basis: 'b',
  }, principal);
  assert.deepEqual(builtIn.package.document.waitPolicy, { levelTimeoutSeconds: [3600, 3600, 3600], onExpiry: 'hold' });

  const configured: WaitPolicy = { levelTimeoutSeconds: [120], onExpiry: 'reject' };
  const withPolicy = fakeService({ defaultWaitPolicy: configured });
  const fromDeps = createDecisionPackageService(withPolicy.deps).openForDecision({
    runId: 'run-4', scenarioId: 'triage', subject: 'y', action: 'run.dispatch', reason: 'r', basis: 'b',
  }, principal);
  assert.deepEqual(fromDeps.package.document.waitPolicy, configured);
});

test('advanceDue expires the overdue package and fires onExpired once', () => {
  const fake = fakeService();
  const service = createDecisionPackageService(fake.deps);
  service.open(openInput({ validUntil: at(120) }), principal);
  fake.setNow(at(180));
  const result = service.advanceDue(principal);
  assert.equal(result.expired, 1);
  assert.equal(result.advanced, 0);
  assert.deepEqual(result.expiredPackages.map((view) => view.packageId), ['pkg-1']);
  assert.deepEqual(fake.expired, ['pkg-1']);
  assert.ok(actionsOf(fake).includes('decision.decide'));
});

test('a denied authorization stops the method before it touches the store', () => {
  const fake = fakeService({ deny: 'decision.open' });
  const service = createDecisionPackageService(fake.deps);
  assert.throws(() => service.open(openInput(), principal), (error: unknown) =>
    error instanceof PlatformError && error.code === 'PLATFORM_AUTHORIZATION_DENIED');
  assert.equal(fake.rows.size, 0);
  assert.deepEqual(actionsOf(fake), []);

  const deniedRead = fakeService({ deny: 'decision.read' });
  assert.throws(() => createDecisionPackageService(deniedRead.deps).list({ limit: 10, offset: 0 }, principal));
  assert.equal(deniedRead.rows.size, 0);
});
