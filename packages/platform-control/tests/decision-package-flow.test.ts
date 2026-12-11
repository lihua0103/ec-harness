// 决定包流转：用真实 runtime 内核 + 内存假端口，覆盖建包落库、批准、到期拒绝、
// 逐级升级与三级全无转 EXPIRED，以及行与内核对象互转的异常路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DecisionPackageError,
  type BuildDecisionPackageInput,
  type DecisionPackage,
  type PostHolderDirectory,
} from '@ec-clinical/platform-runtime';
import {
  advanceDueDecisionPackages,
  decideDecisionPackage,
  openDecisionPackage,
  reassignDecisionPackage,
  toDecisionPackage,
  toDecisionPackageRecord,
  withdrawDecisionPackage,
  type DecisionPackageFlowPorts,
} from '../src/autonomy/decision-package-flow.js';
import type { DecisionPackageRecord } from '../src/decision-package-store.js';
import { PlatformError } from '../src/registry.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

/** 一次流转所需的全部内存端口：行表、审计流、可替换的岗位目录与项目成员、可控时钟。 */
interface FakeFlow {
  ports: DecisionPackageFlowPorts;
  rows: Map<string, DecisionPackageRecord>;
  audits: unknown[];
  setDirectory(directory: PostHolderDirectory[]): void;
  setMembers(members: string[]): void;
  setNow(now: string): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 从审计流里取事件类型序列；非对象项记为 undefined，便于断言事件顺序。 */
const auditTypes = (audits: readonly unknown[]): unknown[] =>
  audits.map((event) => (isRecord(event) ? event.type : undefined));

const directoryWith = (holders: { post: string[]; projectOwner: string[]; platformOwner: string[] }): PostHolderDirectory[] => [
  { postId: 'post-x', holders: holders.post, transitional: false },
  { postId: 'project-owner', holders: holders.projectOwner, transitional: false },
  { postId: 'platform-owner', holders: holders.platformOwner, transitional: false },
];

/** 假端口：due 模拟调度器本轮的候选集（全部未决行，按到期时刻与 packageId 排序）。 */
const fakeFlow = (): FakeFlow => {
  const rows = new Map<string, DecisionPackageRecord>();
  const audits: unknown[] = [];
  let directory = directoryWith({ post: ['u1'], projectOwner: ['po1'], platformOwner: ['plat1'] });
  let members = ['u1', 'po1', 'plat1'];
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
        .sort((left, right) => (left.validUntil ?? '').localeCompare(right.validUntil ?? '')
          || left.packageId.localeCompare(right.packageId))
        .slice(0, limit);
    },
    routing() { return { directory, projectMembers: members, now }; },
    audit(event) { audits.push(event); },
  };
  return {
    ports,
    rows,
    audits,
    setDirectory(next) { directory = next; },
    setMembers(next) { members = next; },
    setNow(next) { now = next; },
  };
};

const baseInput = (packageId = 'pkg-1', overrides: Partial<BuildDecisionPackageInput> = {}): BuildDecisionPackageInput => ({
  packageId,
  subject: '是否按对齐口径放量',
  scenarioId: 'triage',
  evidence: [{ ref: 'knowledge:kb-1@2', label: '口径说明' }, { ref: 'artifact:deadbeef01' }],
  options: [{ id: 'opt-a', summary: '维持现状' }, { id: 'opt-b', summary: '放量一档' }],
  recommendation: 'opt-b',
  counterEvidence: [{ ref: 'run:run-9/steps/1.json' }],
  rejectedOptions: [],
  validUntil: at(7200),
  waitPolicy: { levelTimeoutSeconds: [60, 600, 3600], onExpiry: 'hold' },
  routing: { postId: 'post-x', assignees: ['u1'] },
  createdAt: T0,
  ...overrides,
});

const throwsPackageCode = (code: string) => (error: unknown): boolean =>
  error instanceof DecisionPackageError && error.code === code;

/** 到期拦截由控制面在调内核之前完成，错误类是控制面自己的 PlatformError（不是内核类），
 *  所以这里按错误码断言：两类都带着同一个机器可读码。 */
const throwsExpiredCode = (error: unknown): boolean =>
  (error instanceof DecisionPackageError || error instanceof PlatformError)
  && error.code === 'DECISION_PACKAGE_EXPIRED';

const throwsPlatformCode = (code: string) => (error: unknown): boolean =>
  error instanceof PlatformError && error.code === code;

test('opening a package inserts a PENDING row and writes an open audit', () => {
  const flow = fakeFlow();
  const pkg = openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: 'work-1' });
  assert.equal(pkg.status, 'PENDING');
  const row = flow.rows.get('pkg-1');
  assert.ok(row !== undefined);
  assert.equal(row.status, 'PENDING');
  assert.equal(row.level, 0);
  assert.equal(row.runId, 'run-1');
  assert.equal(row.workId, 'work-1');
  assert.deepEqual(toDecisionPackage(row), pkg);
  assert.deepEqual(auditTypes(flow.audits), ['DECISION_PACKAGE_OPENED']);
});

test('approving a routed package persists DECIDED with the kernel decision', () => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  const decided = decideDecisionPackage(flow.ports, 'pkg-1', { outcome: 'approve', actor: 'u1', note: '同意', at: at(30) });
  assert.equal(decided.status, 'DECIDED');
  assert.deepEqual(decided.decision, { outcome: 'approve', actor: 'u1', note: '同意', at: at(30), level: 0 });
  assert.equal(flow.rows.get('pkg-1')?.status, 'DECIDED');
  assert.deepEqual(auditTypes(flow.audits), ['DECISION_PACKAGE_OPENED', 'DECISION_PACKAGE_DECIDED']);
});

test('an actor outside the route is rejected by the kernel code', () => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  assert.throws(
    () => decideDecisionPackage(flow.ports, 'pkg-1', { outcome: 'approve', actor: 'po1', note: '', at: at(1) }),
    throwsPackageCode('DECISION_ACTOR_NOT_ROUTED'),
  );
  assert.equal(flow.rows.get('pkg-1')?.status, 'PENDING');
});

test('an expired package cannot be approved and the expiry code passes through', () => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput('pkg-exp', { validUntil: at(120) }), runId: 'run-1', workId: null });
  flow.setNow(at(180));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(180), 10), { advanced: 0, expired: 1, unchanged: 0 });
  assert.equal(flow.rows.get('pkg-exp')?.status, 'EXPIRED');
  assert.throws(
    () => decideDecisionPackage(flow.ports, 'pkg-exp', { outcome: 'approve', actor: 'u1', note: '', at: at(181) }),
    throwsExpiredCode,
  );
  assert.equal(auditTypes(flow.audits).at(-1), 'DECISION_PACKAGE_EXPIRED');
  const last = flow.audits.at(-1);
  assert.ok(isRecord(last));
  assert.equal(last.disposition, 'HELD_NOT_RELEASED');
});

test('advance escalates one level at a time while the wait times out', () => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  // 开包落在第 0 级；开包后本岗位没人了，等待超时才逐级向上。
  flow.setDirectory(directoryWith({ post: [], projectOwner: ['po1'], platformOwner: ['plat1'] }));
  flow.setNow(at(61));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(61), 10), { advanced: 1, expired: 0, unchanged: 0 });
  assert.equal(flow.rows.get('pkg-1')?.status, 'ESCALATED');
  assert.equal(flow.rows.get('pkg-1')?.level, 1);
  flow.setNow(at(700));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(700), 10), { advanced: 1, expired: 0, unchanged: 0 });
  assert.equal(flow.rows.get('pkg-1')?.level, 2);
});

test('advance expires a package when no level has any qualified member', () => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  // 开包后三级目录都空了，等待超时时无处可升，转 EXPIRED。
  flow.setDirectory(directoryWith({ post: [], projectOwner: [], platformOwner: [] }));
  flow.setMembers([]);
  flow.setNow(at(61));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(61), 10), { advanced: 0, expired: 1, unchanged: 0 });
  assert.equal(flow.rows.get('pkg-1')?.status, 'EXPIRED');
  const last = flow.audits.at(-1);
  assert.ok(isRecord(last));
  assert.equal(last.type, 'DECISION_PACKAGE_EXPIRED');
  assert.equal(last.packageId, 'pkg-1');
  assert.equal(last.at, at(61));
  assert.equal(last.disposition, 'HELD_NOT_RELEASED');
  assert.equal(last.level, 'A1');
  assert.deepEqual(last.object, { kind: 'decision-package', id: 'pkg-1', version: '0' });
});

test('advance leaves a package unchanged while it still waits', () => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  flow.setNow(at(30));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(30), 10), { advanced: 0, expired: 0, unchanged: 1 });
  assert.equal(flow.rows.get('pkg-1')?.status, 'PENDING');
});

test('manual reassignment pins the assignee and keeps the package open', () => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  const reassigned = reassignDecisionPackage(flow.ports, 'pkg-1', { actor: 'boss', at: at(20), assignee: 'po1' });
  assert.equal(reassigned.status, 'PENDING');
  assert.deepEqual(reassigned.routing.assignees, ['po1']);
  assert.equal(flow.rows.get('pkg-1')?.status, 'PENDING');
});

test('withdraw closes the package and a later decision is rejected by the kernel', () => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  assert.equal(withdrawDecisionPackage(flow.ports, 'pkg-1', { actor: 'u1', at: at(10) }).status, 'WITHDRAWN');
  assert.equal(flow.rows.get('pkg-1')?.status, 'WITHDRAWN');
  assert.throws(
    () => decideDecisionPackage(flow.ports, 'pkg-1', { outcome: 'approve', actor: 'u1', note: '', at: at(11) }),
    throwsPackageCode('DECISION_PACKAGE_CLOSED'),
  );
});

test('row and package conversion rejects unknown ids, malformed documents and a null run', () => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  assert.throws(
    () => decideDecisionPackage(flow.ports, 'pkg-missing', { outcome: 'approve', actor: 'u1', note: '', at: at(1) }),
    throwsPlatformCode('DECISION_PACKAGE_NOT_FOUND'),
  );
  const row = flow.rows.get('pkg-1');
  assert.ok(row !== undefined);
  assert.throws(() => toDecisionPackage({ ...row, document: '{' }), throwsPlatformCode('DECISION_PACKAGE_DOCUMENT_INVALID'));
  assert.throws(
    () => toDecisionPackage({ ...row, document: JSON.stringify({ packageId: 'pkg-1' }) }),
    throwsPlatformCode('DECISION_PACKAGE_DOCUMENT_INVALID'),
  );
  const pkg: DecisionPackage = toDecisionPackage(row);
  assert.throws(() => toDecisionPackageRecord(pkg, null, null), throwsPlatformCode('DECISION_PACKAGE_RUN_REQUIRED'));
});
