// FAL-07 验收：决定包带有效期，到期按等待策略处置、绝不默认通过；路由无合格对象时逐级升级，
// 最高级仍无合格对象转到期处置。用真实 runtime 内核 + 内存假端口，只断言可观察的落库状态与审计。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DecisionPackageError,
  expiryDisposition,
  type BuildDecisionPackageInput,
  type PostHolderDirectory,
  type WaitPolicy,
} from '@ec-clinical/platform-runtime';
import {
  advanceDueDecisionPackages,
  decideDecisionPackage,
  openDecisionPackage,
  toDecisionPackage,
  type DecisionPackageFlowPorts,
} from '../src/autonomy/decision-package-flow.js';
import {
  DECISION_EXPIRED_REASON,
  DECISION_EXPIRY_ACTOR,
  onPackageExpired,
  type DecisionOutcomeCancel,
  type DecisionOutcomePorts,
  type DecisionOutcomeRun,
} from '../src/autonomy/decision-outcome.js';
import {
  DECISION_PARK_MS,
  packageIdOfError,
  pendingDecisionError,
} from '../src/autonomy/decision-wait.js';
import type { DecisionAuditRecord } from '../src/decision-store.js';
import type { DecisionPackageRecord } from '../src/decision-package-store.js';
import { PlatformError } from '../src/registry.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

const rejectPolicy: WaitPolicy = { levelTimeoutSeconds: [60, 600, 3600], onExpiry: 'reject' };
const holdPolicy: WaitPolicy = { levelTimeoutSeconds: [60, 600, 3600], onExpiry: 'hold' };
/** 各层等待都长于有效期的策略：让到期由 validUntil 触发，而不是层级等待超时。 */
const holdLongPolicy: WaitPolicy = { levelTimeoutSeconds: [86400, 86400, 86400], onExpiry: 'hold' };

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

/** 裁决回写用的内存端口：Run 表、放行依据与取消记录、操作审计流、可控时钟。 */
interface FakeOutcome {
  ports: DecisionOutcomePorts;
  approvals: DecisionAuditRecord[];
  cancels: DecisionOutcomeCancel[];
  audits: { actor: string; action: string; target: string; details: unknown }[];
}

const fakeOutcome = (now = T0): FakeOutcome => {
  const runs = new Map<string, DecisionOutcomeRun>(
    Object.entries({ 'run-1': { state: 'QUEUED', workId: 'work-1', revision: 3 } as DecisionOutcomeRun }),
  );
  const approvals: DecisionAuditRecord[] = [];
  const cancels: DecisionOutcomeCancel[] = [];
  const audits: { actor: string; action: string; target: string; details: unknown }[] = [];
  const ports: DecisionOutcomePorts = {
    runOf: (runId) => runs.get(runId),
    appendDecisionAudit: (record) => {
      approvals.push(record);
      return approvals.length;
    },
    findApproval: (packageId) => {
      const index = approvals.findIndex((row) => row.correlationId === packageId && row.action === 'run.create' && !row.rejected);
      return index === -1 ? undefined : { sequence: index + 1 };
    },
    cancelRun: (input) => {
      const run = runs.get(input.runId);
      if (run === undefined || run.state !== 'QUEUED') return false;
      cancels.push(input);
      runs.set(input.runId, { ...run, state: 'CANCELLED', revision: run.revision + 1 });
      return true;
    },
    audit: (actor, action, target, details) => { audits.push({ actor, action, target, details }); },
    now: () => now,
  };
  return { ports, approvals, cancels, audits };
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
  waitPolicy: holdPolicy,
  routing: { postId: 'post-x', assignees: ['u1'] },
  createdAt: T0,
  ...overrides,
});

/** 到期拦截在控制面（PlatformError）与内核（DecisionPackageError）里用同一个机器可读码。 */
const throwsExpiredCode = (error: unknown): boolean =>
  (error instanceof DecisionPackageError || error instanceof PlatformError)
  && error.code === 'DECISION_PACKAGE_EXPIRED';

test('FAL-07 到期按等待策略处置：转 EXPIRED、人工批准被拦，不触发任何通过', () => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput('pkg-1', { waitPolicy: holdLongPolicy }), runId: 'run-1', workId: null });
  // 有效期前一刻仍只等待，不做判定。
  flow.setNow(at(7199));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(7199), 10), { advanced: 0, expired: 0, unchanged: 1 });
  // 到 validUntil 即按等待策略落为 EXPIRED（hold → HELD_NOT_RELEASED）。
  flow.setNow(at(7200));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(7200), 10), { advanced: 0, expired: 1, unchanged: 0 });
  const row = flow.rows.get('pkg-1');
  assert.ok(row !== undefined);
  assert.equal(row.status, 'EXPIRED');
  const expired = toDecisionPackage(row);
  assert.equal(expired.decision, undefined);
  assert.equal(expiryDisposition(expired), 'HELD_NOT_RELEASED');
  // 到期后人工批准被到期闸拦下：零写入，不产生 DECIDED 审计。
  assert.throws(
    () => decideDecisionPackage(flow.ports, 'pkg-1', { outcome: 'approve', actor: 'u1', note: '', at: at(7201) }),
    throwsExpiredCode,
  );
  const after = flow.rows.get('pkg-1');
  assert.ok(after !== undefined);
  assert.equal(after.status, 'EXPIRED');
  assert.equal(toDecisionPackage(after).decision, undefined);
  assert.equal(auditTypes(flow.audits).includes('DECISION_PACKAGE_DECIDED'), false);
  const expiredAudit = flow.audits.at(-1);
  assert.ok(isRecord(expiredAudit));
  assert.equal(expiredAudit.type, 'DECISION_PACKAGE_EXPIRED');
  assert.equal(expiredAudit.disposition, 'HELD_NOT_RELEASED');
});

test('FAL-07 到期回写：reject 取消排队 Run，hold 零写入，两条路都不写放行依据', () => {
  const reject = fakeOutcome();
  const cancelled = onPackageExpired(reject.ports, {
    package: { packageId: 'pkg-1', runId: 'run-1', scenarioId: 'triage', level: 0 },
    waitPolicy: rejectPolicy,
  });
  assert.equal(cancelled.action, 'RUN_CANCELLED');
  assert.equal(reject.cancels.length, 1);
  assert.equal(reject.cancels[0]?.reason, DECISION_EXPIRED_REASON);
  assert.equal(reject.cancels[0]?.actor, DECISION_EXPIRY_ACTOR);
  // 到期取消不是通过：没有 run.create 放行依据，也没有任何批准审计。
  assert.equal(reject.approvals.length, 0);
  assert.equal(reject.audits.length, 1);

  const hold = fakeOutcome();
  const held = onPackageExpired(hold.ports, {
    package: { packageId: 'pkg-1', runId: 'run-1', scenarioId: 'triage', level: 0 },
    waitPolicy: holdPolicy,
  });
  assert.equal(held.action, 'NONE');
  assert.equal(hold.cancels.length, 0);
  assert.equal(hold.approvals.length, 0);
  assert.equal(hold.audits.length, 0);
});

test('FAL-07 无合格对象时逐级升级，最高级仍无对象转到期处置（不通过）', () => {
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  assert.equal(flow.rows.get('pkg-1')?.level, 0);
  // 本岗位没了：第 0 级等待超时后升到第 1 级（项目负责人）。
  flow.setDirectory(directoryWith({ post: [], projectOwner: ['po1'], platformOwner: ['plat1'] }));
  flow.setNow(at(61));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(61), 10), { advanced: 1, expired: 0, unchanged: 0 });
  assert.equal(flow.rows.get('pkg-1')?.level, 1);
  assert.equal(flow.rows.get('pkg-1')?.status, 'ESCALATED');
  // 第 1 级也没人：继续升到第 2 级（平台负责人）。
  flow.setDirectory(directoryWith({ post: [], projectOwner: [], platformOwner: ['plat1'] }));
  flow.setNow(at(700));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(700), 10), { advanced: 1, expired: 0, unchanged: 0 });
  assert.equal(flow.rows.get('pkg-1')?.level, 2);
  // 第 2 级也没人：无处可升，按等待策略转 EXPIRED，不通过。
  flow.setDirectory(directoryWith({ post: [], projectOwner: [], platformOwner: [] }));
  flow.setMembers([]);
  flow.setNow(at(4300));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(4300), 10), { advanced: 0, expired: 1, unchanged: 0 });
  const row = flow.rows.get('pkg-1');
  assert.ok(row !== undefined);
  assert.equal(row.status, 'EXPIRED');
  assert.equal(expiryDisposition(toDecisionPackage(row)), 'HELD_NOT_RELEASED');
  assert.throws(
    () => decideDecisionPackage(flow.ports, 'pkg-1', { outcome: 'approve', actor: 'plat1', note: '', at: at(4301) }),
    throwsExpiredCode,
  );
  // 开包时三级都无合格对象：直接拒开，不落一个可被默认通过的包。
  const empty = fakeFlow();
  empty.setDirectory(directoryWith({ post: [], projectOwner: [], platformOwner: [] }));
  empty.setMembers([]);
  assert.throws(
    () => openDecisionPackage(empty.ports, { ...baseInput('pkg-2'), runId: 'run-1', workId: null }),
    (error: unknown): boolean => error instanceof PlatformError && error.code === 'NO_QUALIFIED_ROUTE',
  );
});

test('FAL-07 等待窗口内不判定，挂起时长由 DECISION_PARK_MS 给定', () => {
  assert.equal(DECISION_PARK_MS, 15_000);
  const firstLevelSeconds = baseInput().waitPolicy.levelTimeoutSeconds[0] ?? 0;
  // 挂起时长小于第 0 级等待窗口：派发挂起到期不会提前裁决决定包。
  assert.equal(DECISION_PARK_MS / 1000 < firstLevelSeconds, true);
  const flow = fakeFlow();
  openDecisionPackage(flow.ports, { ...baseInput(), runId: 'run-1', workId: null });
  // 窗口内（59 秒 < 第 0 级 60 秒）不推进、不判定。
  flow.setNow(at(59));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(59), 10), { advanced: 0, expired: 0, unchanged: 1 });
  assert.equal(flow.rows.get('pkg-1')?.status, 'PENDING');
  assert.equal(auditTypes(flow.audits).includes('DECISION_PACKAGE_DECIDED'), false);
  // 超窗才推进：本岗位仍在，按升级链升到第 1 级。
  flow.setNow(at(60));
  assert.deepEqual(advanceDueDecisionPackages(flow.ports, at(60), 10), { advanced: 1, expired: 0, unchanged: 0 });
  assert.equal(flow.rows.get('pkg-1')?.level, 1);
  // 待决错误携带包号，供调度器挂起派发而不是放行。
  assert.equal(packageIdOfError(pendingDecisionError('DECISION_PACKAGE_PENDING', 'pkg-1')), 'pkg-1');
});
