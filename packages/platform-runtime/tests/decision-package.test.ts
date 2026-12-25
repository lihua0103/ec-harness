import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EVIDENCE_REF_PATTERN, ESCALATION_POSTS, buildDecisionPackage, decidePackage, withdrawPackage,
  expiryDisposition, resolveRoute, escalatePackage, advancePackage, reassignManual,
  initialGlobalStop, triggerGlobalStop, releaseGlobalStop, stopAdjustedLevel, assertDispatchAllowed,
  DecisionPackageError, GlobalStopError,
  type AutonomyLevel, type BuildDecisionPackageInput, type DecisionPackage, type PostHolderDirectory,
} from '../src/decision/index.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

const baseInput = (): BuildDecisionPackageInput => ({
  packageId: 'pkg-1',
  subject: '是否按对齐口径放量',
  scenarioId: 'triage',
  evidence: [{ ref: 'knowledge:kb-1@2', label: '口径说明' }, { ref: 'artifact:deadbeef01' }],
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

const withoutPostHolder = (): PostHolderDirectory[] =>
  baseDirectory().map((entry) => (entry.postId === 'post-x' ? { ...entry, holders: [] } : entry));

const throwsPackageCode = (code: string) => (error: unknown): boolean =>
  error instanceof DecisionPackageError && error.code === code;
const throwsStopCode = (code: string) => (error: unknown): boolean =>
  error instanceof GlobalStopError && error.code === code;

test('ESCALATION_POSTS declares the three escalation levels', () => {
  assert.deepEqual(ESCALATION_POSTS, ['post', 'project-owner', 'platform-owner']);
});

test('a valid package is built as PENDING at level 0 with copied arrays', () => {
  const source = baseInput();
  const pkg = buildDecisionPackage(source);
  assert.equal(pkg.status, 'PENDING');
  assert.equal(pkg.routing.level, 0);
  assert.deepEqual(pkg.routing.escalatedAt, [T0]);
  assert.equal(pkg.routing.postId, 'post-x');
  assert.deepEqual(pkg.routing.assignees, ['u1']);
  assert.equal(pkg.defaultAction, 'view-evidence');
  assert.deepEqual(pkg.evidence, source.evidence);
  assert.notEqual(pkg.evidence, source.evidence);
  assert.deepEqual(pkg.options, source.options);
  assert.notEqual(pkg.options, source.options);
  assert.equal(pkg.decision, undefined);
});

test('each build violation raises its own error code', () => {
  assert.throws(() => buildDecisionPackage({ ...baseInput(), options: [] }), throwsPackageCode('OPTIONS_EMPTY'));
  assert.throws(() => buildDecisionPackage({ ...baseInput(), counterEvidence: [] }), throwsPackageCode('COUNTER_EVIDENCE_REQUIRED'));
  assert.throws(() => buildDecisionPackage({ ...baseInput(), evidence: [{ ref: 'note://local/x' }] }), throwsPackageCode('EVIDENCE_REF_INVALID'));
  assert.throws(() => buildDecisionPackage({ ...baseInput(), counterEvidence: [{ ref: 'knowledge:kb-1@0' }] }), throwsPackageCode('EVIDENCE_REF_INVALID'));
  assert.throws(() => buildDecisionPackage({ ...baseInput(), recommendation: 'opt-x' }), throwsPackageCode('RECOMMENDATION_NOT_OPTION'));
  assert.throws(() => buildDecisionPackage({ ...baseInput(), rejectedOptions: ['opt-x'] }), throwsPackageCode('REJECTED_OPTION_UNKNOWN'));
  assert.throws(() => buildDecisionPackage({ ...baseInput(), validUntil: T0 }), throwsPackageCode('VALIDITY_INVALID'));
});

test('EVIDENCE_REF_PATTERN accepts the three locatable formats only', () => {
  assert.ok(EVIDENCE_REF_PATTERN.test('knowledge:kb-1@12'));
  assert.ok(EVIDENCE_REF_PATTERN.test('artifact:DEADBEEF01'));
  assert.ok(EVIDENCE_REF_PATTERN.test('run:run-9/steps/1.json'));
  assert.equal(EVIDENCE_REF_PATTERN.test('knowledge:kb-1@0'), false);
  assert.equal(EVIDENCE_REF_PATTERN.test('http://example/x'), false);
  assert.equal(EVIDENCE_REF_PATTERN.test('artifact:dead-beef'), false);
});

test('decide records the outcome with the deciding actor, note and level', () => {
  const decided = decidePackage(build(), { outcome: 'approve', actor: 'u1', note: '同意放量', at: at(30) });
  assert.equal(decided.status, 'DECIDED');
  assert.deepEqual(decided.decision, { outcome: 'approve', actor: 'u1', note: '同意放量', at: at(30), level: 0 });
});

test('deciding by an actor outside the current route is rejected', () => {
  assert.throws(
    () => decidePackage(build(), { outcome: 'approve', actor: 'po1', note: '', at: at(1) }),
    throwsPackageCode('DECISION_ACTOR_NOT_ROUTED'),
  );
});

test('withdrawn and decided packages are closed for further decisions and withdrawal', () => {
  const pkg = build();
  const withdrawn = withdrawPackage(pkg, { actor: 'u1', at: at(10) });
  assert.equal(withdrawn.status, 'WITHDRAWN');
  assert.throws(
    () => decidePackage(withdrawn, { outcome: 'reject', actor: 'u1', note: '', at: at(11) }),
    throwsPackageCode('DECISION_PACKAGE_CLOSED'),
  );
  assert.throws(() => withdrawPackage(withdrawn, { actor: 'u1', at: at(12) }), throwsPackageCode('DECISION_PACKAGE_CLOSED'));
  const decided = decidePackage(pkg, { outcome: 'approve', actor: 'u1', note: '', at: at(13) });
  assert.throws(() => withdrawPackage(decided, { actor: 'u1', at: at(14) }), throwsPackageCode('DECISION_PACKAGE_CLOSED'));
});

test('expiry disposition follows waitPolicy only for expired packages', () => {
  const held = advancePackage(build(), routing(baseDirectory(), at(7200)));
  assert.equal(held.status, 'EXPIRED');
  assert.deepEqual(held.routing.assignees, []);
  assert.equal(expiryDisposition(held), 'HELD_NOT_RELEASED');
  const rejecting = build({ waitPolicy: { levelTimeoutSeconds: [60, 600, 3600], onExpiry: 'reject' } });
  const rejected = advancePackage(rejecting, routing(baseDirectory(), at(7200)));
  assert.equal(expiryDisposition(rejected), 'REJECTED');
  assert.equal(expiryDisposition(build()), undefined);
});

test('deciding an expired package never passes', () => {
  const expired = advancePackage(build(), routing(baseDirectory(), at(7200)));
  assert.throws(
    () => decidePackage(expired, { outcome: 'approve', actor: 'u1', note: '', at: at(7201) }),
    throwsPackageCode('DECISION_PACKAGE_EXPIRED'),
  );
});

test('resolveRoute returns the intersection of post holders and project members', () => {
  const resolution = resolveRoute(build(), routing(baseDirectory()));
  assert.deepEqual(resolution, { ok: true, level: 0, postId: 'post-x', assignees: ['u1'] });
  const withOutsider = baseDirectory().map((entry) => (entry.postId === 'post-x' ? { ...entry, holders: ['u1', 'outsider'] } : entry));
  const filtered = resolveRoute(build(), { directory: withOutsider, projectMembers: ['u1'], now: at(0) });
  assert.deepEqual(filtered, { ok: true, level: 0, postId: 'post-x', assignees: ['u1'] });
});

test('a level without any qualified member reports NO_QUALIFIED_ROUTE with its level', () => {
  const empty = baseDirectory().map((entry) => ({ ...entry, holders: [] }));
  const resolution = resolveRoute(build(), { directory: empty, projectMembers: [], now: at(0) });
  assert.deepEqual(resolution, { ok: false, code: 'NO_QUALIFIED_ROUTE', level: 0 });
});

test('an expired transitional mapping hands over to manual dispatch', () => {
  const transitional = baseDirectory().map((entry) =>
    (entry.postId === 'post-x' ? { ...entry, holders: ['u1'], transitional: true, expiresAt: at(100) } : entry));
  assert.deepEqual(resolveRoute(build(), routing(transitional, at(50))), { ok: true, level: 0, postId: 'post-x', assignees: ['u1'] });
  assert.deepEqual(resolveRoute(build(), routing(transitional, at(100))), {
    ok: false, code: 'ROUTE_MANUAL_DISPATCH', reason: 'TRANSITIONAL_MAPPING_EXPIRED',
  });
});

test('escalation moves an unroutable package up to the project owner', () => {
  const escalated = escalatePackage(build(), routing(withoutPostHolder(), at(61)));
  assert.equal(escalated.status, 'ESCALATED');
  assert.equal(escalated.routing.level, 1);
  assert.deepEqual(escalated.routing.assignees, ['po1']);
  assert.deepEqual(escalated.routing.escalatedAt, [T0, at(61)]);
});

test('escalation skips an empty level and lands on the platform owner', () => {
  const onlyPlatform = baseDirectory().map((entry) =>
    (entry.postId === 'platform-owner' ? entry : { ...entry, holders: [] }));
  const escalated = escalatePackage(build(), routing(onlyPlatform, at(61)));
  assert.equal(escalated.status, 'ESCALATED');
  assert.equal(escalated.routing.level, 2);
  assert.deepEqual(escalated.routing.assignees, ['plat1']);
  assert.deepEqual(escalated.routing.escalatedAt, [T0, at(61)]);
});

test('escalation expires only when no level has any qualified member', () => {
  const allEmpty = baseDirectory().map((entry) => ({ ...entry, holders: [] }));
  const expired = escalatePackage(build(), { directory: allEmpty, projectMembers: [], now: at(61) });
  assert.equal(expired.status, 'EXPIRED');
  assert.deepEqual(expired.routing.assignees, []);
});

test('an escalation chain without qualified members anywhere expires', () => {
  const afterFirst = escalatePackage(build(), routing(withoutPostHolder(), at(61)));
  assert.equal(afterFirst.status, 'ESCALATED');
  const allEmpty = baseDirectory().map((entry) => ({ ...entry, holders: [] }));
  const expired = escalatePackage(afterFirst, { directory: allEmpty, projectMembers: ['u1', 'po1'], now: at(62) });
  assert.equal(expired.status, 'EXPIRED');
  assert.deepEqual(expired.routing.assignees, []);
});

test('advance escalates when the level wait times out and otherwise returns an equal copy', () => {
  const pkg = build();
  const unchanged = advancePackage(pkg, routing(baseDirectory(), at(30)));
  assert.deepEqual(unchanged, pkg);
  assert.notEqual(unchanged, pkg);
  const escalated = advancePackage(pkg, routing(baseDirectory(), at(61)));
  assert.equal(escalated.status, 'ESCALATED');
  assert.equal(escalated.routing.level, 1);
  assert.deepEqual(escalated.routing.assignees, ['po1']);
});

test('advance keeps escalating on each level timeout and reuses the last timeout beyond the table', () => {
  const pkg = build({ waitPolicy: { levelTimeoutSeconds: [60, 600], onExpiry: 'hold' } });
  const atLevel1 = advancePackage(pkg, routing(baseDirectory(), at(61)));
  assert.equal(atLevel1.routing.level, 1);
  const atLevel2 = advancePackage(atLevel1, routing(baseDirectory(), at(700)));
  assert.equal(atLevel2.routing.level, 2);
  assert.deepEqual(atLevel2.routing.assignees, ['plat1']);
});

test('manual reassignment pins one assignee, returns the package to PENDING and is closed for terminal states', () => {
  const escalated = escalatePackage(build(), routing(withoutPostHolder(), at(61)));
  const reassigned = reassignManual(escalated, { actor: 'boss', at: at(70), assignee: 'po2' });
  assert.equal(reassigned.status, 'PENDING');
  assert.equal(reassigned.routing.level, 1);
  assert.deepEqual(reassigned.routing.assignees, ['po2']);
  assert.deepEqual(reassigned.routing.manualDispatch, { actor: 'boss', at: at(70), reason: 'MANUAL_DISPATCH' });
  const closed = decidePackage(escalated, { outcome: 'approve', actor: 'po1', note: '', at: at(65) });
  assert.throws(
    () => reassignManual(closed, { actor: 'boss', at: at(71), assignee: 'po2' }),
    throwsPackageCode('DECISION_PACKAGE_CLOSED'),
  );
});

test('global stop triggers once with a new epoch and an audit event', () => {
  const { state, event } = triggerGlobalStop(initialGlobalStop(), { actor: 'op1', at: at(10) });
  assert.equal(state.active, true);
  assert.equal(state.epoch, 1);
  assert.equal(state.triggeredBy, 'op1');
  assert.equal(state.triggeredAt, at(10));
  assert.deepEqual(event, { type: 'GLOBAL_STOP_TRIGGERED', actor: 'op1', at: at(10), epoch: 1 });
  assert.throws(() => triggerGlobalStop(state, { actor: 'op2', at: at(11) }), throwsStopCode('GLOBAL_STOP_ALREADY_ACTIVE'));
});

test('releasing requires a second-person confirmation and keeps the trigger record', () => {
  const triggered = triggerGlobalStop(initialGlobalStop(), { actor: 'op1', at: at(10) }).state;
  assert.throws(
    () => releaseGlobalStop(triggered, { actor: 'op1', at: at(12), confirmationBy: 'op1' }),
    throwsStopCode('GLOBAL_STOP_RELEASE_UNCONFIRMED'),
  );
  assert.throws(
    () => releaseGlobalStop(triggered, { actor: 'op1', at: at(12), confirmationBy: '' }),
    throwsStopCode('GLOBAL_STOP_RELEASE_UNCONFIRMED'),
  );
  const { state, event } = releaseGlobalStop(triggered, { actor: 'op2', at: at(12), confirmationBy: 'op3' });
  assert.equal(state.active, false);
  assert.equal(state.epoch, 2);
  assert.equal(state.triggeredBy, 'op1');
  assert.equal(state.triggeredAt, at(10));
  assert.equal(state.releasedBy, 'op2');
  assert.equal(state.releasedAt, at(12));
  assert.deepEqual(event, { type: 'GLOBAL_STOP_RELEASED', actor: 'op2', at: at(12), epoch: 2, confirmationBy: 'op3' });
  assert.throws(
    () => releaseGlobalStop(state, { actor: 'op2', at: at(13), confirmationBy: 'op3' }),
    throwsStopCode('GLOBAL_STOP_NOT_ACTIVE'),
  );
});

test('an active stop caps records at A1 with GLOBAL_STOP basis and blocks new dispatches', () => {
  const active = triggerGlobalStop(initialGlobalStop(), { actor: 'op1', at: at(10) }).state;
  const record: { level: AutonomyLevel; basis: string[] } = { level: 'A3', basis: ['POLICY_RULE'] };
  assert.deepEqual(stopAdjustedLevel(active, record), { level: 'A1', basis: ['POLICY_RULE', 'GLOBAL_STOP'] });
  assert.deepEqual(record, { level: 'A3', basis: ['POLICY_RULE'] });
  assert.deepEqual(stopAdjustedLevel(initialGlobalStop(), record), { level: 'A3', basis: ['POLICY_RULE'] });
  assert.throws(() => assertDispatchAllowed(active), throwsStopCode('GLOBAL_STOP_DISPATCH_BLOCKED'));
  assert.doesNotThrow(() => assertDispatchAllowed(initialGlobalStop()));
});

test('决定包时间值非法时失败关闭，不再因 NaN 绕过有效期（R-07）', () => {
  const common = {
    packageId: 'pkg-invalid-time',
    subject: '非法时间值校验',
    scenarioId: 'scn-validity',
    evidence: [{ ref: 'knowledge:kb-1@1' }],
    options: [{ id: 'opt-a', summary: '方案A' }, { id: 'opt-b', summary: '方案B' }],
    recommendation: 'opt-a',
    counterEvidence: [{ ref: 'artifact:abc123' }],
    rejectedOptions: [] as string[],
    waitPolicy: { levelTimeoutSeconds: [60], onExpiry: 'hold' as const },
    routing: { postId: 'post-dm-lead', assignees: ['dm-1'] },
  };
  const throwsValidity = (error: unknown): boolean =>
    error instanceof DecisionPackageError && error.code === 'VALIDITY_INVALID';
  assert.throws(
    () => buildDecisionPackage({ ...common, validUntil: 'not-a-date', createdAt: '2026-01-01T00:00:00Z' }),
    throwsValidity,
  );
  assert.throws(
    () => buildDecisionPackage({ ...common, validUntil: '2026-02-01T00:00:00Z', createdAt: 'not-a-date' }),
    throwsValidity,
  );
  const pkg = buildDecisionPackage({ ...common, validUntil: '2026-02-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z' });
  assert.throws(
    () => decidePackage(pkg, { outcome: 'approve', actor: 'dm-1', note: 'r1', at: 'not-a-date' }),
    throwsValidity,
  );
  assert.throws(() => withdrawPackage(pkg, { actor: 'dm-1', at: 'not-a-date' }), throwsValidity);
  // 包本身 validUntil 被污染为非法值时同样失败关闭（旧行为 NaN 比较恒 false 会放行决定）。
  const stale = { ...pkg, validUntil: 'not-a-date' };
  assert.throws(
    () => decidePackage(stale, { outcome: 'approve', actor: 'dm-1', note: 'r2', at: '2026-01-15T00:00:00Z' }),
    throwsValidity,
  );
});
