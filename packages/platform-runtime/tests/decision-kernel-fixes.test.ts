import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTONOMY_AUDIT_TYPES, validateAutonomyAuditEvent, toEpochMs, DECISION_PACKAGE_ERROR_CODES,
  buildDecisionPackage, decidePackage, withdrawPackage, advancePackage, escalatePackage, reassignManual,
  initialGlobalStop, triggerGlobalStop, releaseGlobalStop, stopAdjustedLevel,
  DecisionPackageError, GlobalStopError,
  type AutonomyLevel, type BuildDecisionPackageInput, type DecisionPackage, type PostHolderDirectory,
} from '../src/decision/index.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

const baseInput = (): BuildDecisionPackageInput => ({
  packageId: 'pkg-1',
  subject: '是否按对齐口径放量',
  scenarioId: 'triage',
  evidence: [{ ref: 'knowledge:kb-1@2' }],
  options: [{ id: 'opt-a', summary: '维持现状' }, { id: 'opt-b', summary: '放量一档' }],
  recommendation: 'opt-b',
  counterEvidence: [{ ref: 'run:run-9/steps/1.json' }],
  rejectedOptions: [],
  validUntil: at(3600),
  waitPolicy: { levelTimeoutSeconds: [60, 600, 3600], onExpiry: 'hold' },
  routing: { postId: 'post-x', assignees: ['u1'] },
  createdAt: T0,
});

const build = (overrides?: Partial<BuildDecisionPackageInput>): DecisionPackage =>
  buildDecisionPackage({ ...baseInput(), ...overrides });

const baseDirectory = (): PostHolderDirectory[] => [
  { postId: 'post-x', holders: ['u1'], transitional: false },
  { postId: 'project-owner', holders: ['po1'], transitional: false },
  { postId: 'platform-owner', holders: ['plat1'], transitional: false },
];

const routing = (directory: PostHolderDirectory[], now = at(0)) =>
  ({ directory, projectMembers: ['u1', 'po1', 'plat1'], now });

const throwsPackageCode = (code: string) => (error: unknown): boolean =>
  error instanceof DecisionPackageError && error.code === code;
const throwsStopCode = (code: string) => (error: unknown): boolean =>
  error instanceof GlobalStopError && error.code === code;

/** 校验用的最小合法事件原文，负例在此基础上改写单字段。 */
const rawEvent = (overrides: object = {}): object => ({
  type: 'AUTO_RELEASE',
  tenantId: 'tenant-a',
  actor: 'runtime-agent-1',
  assertionDigest: 'digest-1',
  role: 'physician',
  basis: ['POLICY_RULE_MATCHED'],
  level: 'A2',
  action: 'vital.signs.log',
  object: { kind: 'run', id: 'run-1', version: '1' },
  epoch: 1,
  outcome: 'ALLOWED',
  evidenceRefs: ['run:run-1/evidence.json'],
  traceId: 'trace-1',
  at: T0,
  ...overrides,
});

test('A: the audit type domain accepts the decision-package and global-stop events', () => {
  const controlPlaneTypes = [
    'DECISION_PACKAGE_OPENED', 'DECISION_PACKAGE_DECIDED', 'DECISION_PACKAGE_WITHDRAWN',
    'DECISION_PACKAGE_REASSIGNED', 'DECISION_PACKAGE_ADVANCED', 'DECISION_PACKAGE_EXPIRED',
    'GLOBAL_STOP_TRIGGERED', 'GLOBAL_STOP_RELEASED',
  ];
  assert.deepEqual([...AUTONOMY_AUDIT_TYPES], [
    'AUTO_RELEASE', 'AUTO_ACTIVATION', 'AUTO_UPGRADE', 'AUTO_DOWNGRADE', 'AUTO_DISPOSITION',
    ...controlPlaneTypes,
  ]);
  assert.equal(AUTONOMY_AUDIT_TYPES.includes('DECISION_PACKAGE_ESCALATED' as never), false);
  for (const type of controlPlaneTypes) {
    const result = validateAutonomyAuditEvent(rawEvent({ type }));
    assert.equal(result.ok, true, type);
    if (result.ok) assert.equal(result.event.type, type);
  }
  for (const type of ['AUTO_RELEASE', 'AUTO_ACTIVATION', 'AUTO_UPGRADE', 'AUTO_DOWNGRADE', 'AUTO_DISPOSITION']) {
    assert.equal(validateAutonomyAuditEvent(rawEvent({ type })).ok, true, type);
  }
  assert.deepEqual(validateAutonomyAuditEvent(rawEvent({ type: 'DECISION_PACKAGE_ESCALATED' })),
    { ok: false, missing: [], invalid: ['type'] });
});

test('B: a package past validUntil cannot be decided, withdrawn or reassigned even before status flips', () => {
  const pkg = build();
  assert.equal(pkg.status, 'PENDING');
  assert.throws(
    () => decidePackage(pkg, { outcome: 'approve', actor: 'u1', note: '', at: at(3600) }),
    throwsPackageCode('DECISION_PACKAGE_EXPIRED'),
  );
  assert.throws(
    () => withdrawPackage(pkg, { actor: 'u1', at: at(3601) }),
    throwsPackageCode('DECISION_PACKAGE_EXPIRED'),
  );
  assert.throws(
    () => reassignManual(pkg, { actor: 'boss', at: at(7200), assignee: 'po1' }),
    throwsPackageCode('DECISION_PACKAGE_EXPIRED'),
  );
  assert.equal(pkg.status, 'PENDING');
  assert.deepEqual(pkg.routing.assignees, ['u1']);
  assert.equal(decidePackage(pkg, { outcome: 'approve', actor: 'u1', note: '', at: at(3599) }).status, 'DECIDED');
  assert.equal(withdrawPackage(pkg, { actor: 'u1', at: at(3599) }).status, 'WITHDRAWN');
});

test('C: manual reassignment restarts the current level wait clock', () => {
  const escalated = escalatePackage(build(), routing(baseDirectory(), at(61)));
  assert.equal(escalated.routing.level, 1);
  assert.deepEqual(escalated.routing.escalatedAt, [T0, at(61)]);
  const reassigned = reassignManual(escalated, { actor: 'boss', at: at(600), assignee: 'po2' });
  assert.deepEqual(reassigned.routing.escalatedAt, [T0, at(600)]);
  assert.equal(reassigned.status, 'PENDING');
  const stillWaiting = advancePackage(reassigned, routing(baseDirectory(), at(1199)));
  assert.equal(stillWaiting.status, 'PENDING');
  assert.equal(stillWaiting.routing.level, 1);
  const timedOut = advancePackage(reassigned, routing(baseDirectory(), at(1200)));
  assert.equal(timedOut.routing.level, 2);
  assert.deepEqual(timedOut.routing.assignees, ['plat1']);
});

test('D: escalation advances by chain level even when the declared post shares the chain name', () => {
  const directory: PostHolderDirectory[] = [
    { postId: 'project-owner', holders: ['po1'], transitional: false },
    { postId: 'platform-owner', holders: ['plat1'], transitional: false },
  ];
  const pkg = build({ routing: { postId: 'project-owner', assignees: ['po1'] } });
  const escalated = advancePackage(pkg, routing(directory, at(61)));
  assert.equal(escalated.routing.level, 1);
  assert.equal(escalated.status, 'ESCALATED');
  assert.deepEqual(escalated.routing.escalatedAt, [T0, at(61)]);
  const atTop = advancePackage(escalated, routing(directory, at(700)));
  assert.equal(atTop.routing.level, 2);
  assert.deepEqual(atTop.routing.assignees, ['plat1']);
  assert.equal(atTop.routing.level > escalated.routing.level, true);
});

test('E: an empty, zero, negative, NaN or infinite wait table is rejected', () => {
  for (const timeouts of [[], [0], [-1], [Number.NaN], [Number.POSITIVE_INFINITY], [60, -5]]) {
    assert.throws(
      () => build({ waitPolicy: { levelTimeoutSeconds: timeouts, onExpiry: 'hold' } }),
      throwsPackageCode('DECISION_WAIT_POLICY_INVALID'),
      String(timeouts),
    );
  }
  assert.ok((DECISION_PACKAGE_ERROR_CODES as readonly string[]).includes('DECISION_WAIT_POLICY_INVALID'));
  assert.equal(build({ waitPolicy: { levelTimeoutSeconds: [60], onExpiry: 'hold' } }).status, 'PENDING');
});

test('F: the stop adjustment adds the GLOBAL_STOP basis only once', () => {
  const active = triggerGlobalStop(initialGlobalStop(), { actor: 'op1', at: at(10) }).state;
  const record: { level: AutonomyLevel; basis: string[] } = { level: 'A3', basis: ['POLICY_RULE'] };
  const once = stopAdjustedLevel(active, record);
  assert.deepEqual(once, { level: 'A1', basis: ['POLICY_RULE', 'GLOBAL_STOP'] });
  assert.deepEqual(stopAdjustedLevel(active, once), { level: 'A1', basis: ['POLICY_RULE', 'GLOBAL_STOP'] });
  assert.deepEqual(stopAdjustedLevel(active, { level: 'A2', basis: ['GLOBAL_STOP'] }), { level: 'A1', basis: ['GLOBAL_STOP'] });
  assert.deepEqual(record, { level: 'A3', basis: ['POLICY_RULE'] });
  assert.notEqual(once.basis, record.basis);
});

test('H: release checks the inactive state before the confirmation', () => {
  assert.throws(
    () => releaseGlobalStop(initialGlobalStop(), { actor: 'op1', at: at(12), confirmationBy: '' }),
    throwsStopCode('GLOBAL_STOP_NOT_ACTIVE'),
  );
});

test('H: the confirmation is trimmed and must differ from the releasing actor', () => {
  const triggered = triggerGlobalStop(initialGlobalStop(), { actor: 'op1', at: at(10) }).state;
  assert.throws(
    () => releaseGlobalStop(triggered, { actor: 'op1', at: at(12), confirmationBy: '   ' }),
    throwsStopCode('GLOBAL_STOP_RELEASE_UNCONFIRMED'),
  );
  assert.throws(
    () => releaseGlobalStop(triggered, { actor: 'op2', at: at(12), confirmationBy: '  op2  ' }),
    throwsStopCode('GLOBAL_STOP_RELEASE_UNCONFIRMED'),
  );
});

test('H: a confirmed release records the confirmation on state and event', () => {
  const triggered = triggerGlobalStop(initialGlobalStop(), { actor: 'op1', at: at(10) }).state;
  const { state, event } = releaseGlobalStop(triggered, { actor: 'op2', at: at(12), confirmationBy: '  op3 ' });
  assert.equal(state.confirmationBy, 'op3');
  assert.equal(state.active, false);
  assert.deepEqual(event, { type: 'GLOBAL_STOP_RELEASED', actor: 'op2', at: at(12), epoch: 2, confirmationBy: 'op3' });
});

test('G: the time helper normalizes ISO strings and millisecond numbers alike', () => {
  assert.equal(toEpochMs(T0), Date.parse(T0));
  assert.equal(toEpochMs(Date.parse(T0)), Date.parse(T0));
  assert.equal(toEpochMs(at(60)) - toEpochMs(at(0)), 60000);
  // 非法时间值不再返回 NaN（NaN 比较恒 false 会绕过有效期校验），改为失败关闭抛 VALIDITY_INVALID（R-07）。
  assert.throws(() => toEpochMs('not-a-time'), (error: unknown) =>
    (error as { code?: string }).code === 'VALIDITY_INVALID');
});
