import test from 'node:test';
import assert from 'node:assert/strict';
import {
  autonomyAuditCompleteness, selectAutonomyAuditEvents, validateAutonomyAuditEvent, OPS_02_ELEMENTS,
  type AutonomyAuditEvent,
} from '../src/decision/index.js';

const baseEvent: AutonomyAuditEvent = {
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
  at: '2026-01-01T00:00:00.000Z',
};

const event = (overrides: Partial<AutonomyAuditEvent>): AutonomyAuditEvent => ({ ...baseEvent, ...overrides });

/** 绕过类型面构造事件原文，专供校验负例使用。 */
const rawEvent = (overrides: object): unknown => ({ ...baseEvent, ...overrides });

const expectedEvent: AutonomyAuditEvent = {
  type: 'AUTO_ACTIVATION',
  tenantId: 'tenant-b',
  region: 'cn-north',
  actor: 'runtime-agent-2',
  assertionDigest: 'digest-2',
  role: 'triage-nurse',
  policyVersion: 3,
  basis: ['HUMAN_ACCOUNTABILITY_REQUIRED'],
  level: 'A1',
  action: 'medication.order',
  object: { kind: 'artifact', id: 'artifact-9', version: '2' },
  epoch: 7,
  outcome: 'ACTIVATED',
  evidenceRefs: ['knowledge:guideline-1@2'],
  traceId: 'trace-2',
  at: '2026-01-02T08:30:00.000Z',
};

test('a valid event passes validation and round-trips every field', () => {
  const result = validateAutonomyAuditEvent(rawEvent(expectedEvent));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.event, expectedEvent);
});

test('missing required fields land in missing', () => {
  for (const field of ['actor', 'basis', 'level', 'outcome']) {
    const result = validateAutonomyAuditEvent(rawEvent({ [field]: undefined }));
    assert.deepEqual(result, { ok: false, missing: [field], invalid: [] }, field);
  }
});

test('malformed fields land in invalid', () => {
  assert.deepEqual(validateAutonomyAuditEvent(rawEvent({ level: 'A9' })), { ok: false, missing: [], invalid: ['level'] });
  assert.deepEqual(validateAutonomyAuditEvent(rawEvent({ type: 'AUTO_FOO' })), { ok: false, missing: [], invalid: ['type'] });
  assert.deepEqual(validateAutonomyAuditEvent(rawEvent({ basis: [] })), { ok: false, missing: [], invalid: ['basis'] });
  assert.deepEqual(validateAutonomyAuditEvent(rawEvent({ epoch: -1 })), { ok: false, missing: [], invalid: ['epoch'] });
});

test('completeness counts only OPS-02 elements and reports per-trace gaps', () => {
  assert.deepEqual(OPS_02_ELEMENTS, ['actor', 'basis', 'level', 'outcome']);
  const events = [
    event({ traceId: 't-ok-1' }),
    event({ traceId: 't-gap-actor', actor: '', basis: [] }),
    event({ traceId: 't-ok-2' }),
  ];
  const stats = autonomyAuditCompleteness(events);
  assert.equal(stats.total, 3);
  assert.equal(stats.complete, 2);
  assert.equal(stats.ratio, 0.6667);
  assert.deepEqual(stats.incomplete, [{ traceId: 't-gap-actor', missing: ['actor', 'basis'] }]);
});

test('completeness of zero events keeps ratio at 1', () => {
  assert.deepEqual(autonomyAuditCompleteness([]), { total: 0, complete: 0, ratio: 1, incomplete: [] });
});

const auditTrail = (): AutonomyAuditEvent[] => [
  event({ type: 'AUTO_RELEASE', tenantId: 'tenant-a', object: { kind: 'run', id: 'run-1', version: '1' }, traceId: 't1', at: '2026-01-01T00:00:00.000Z' }),
  event({ type: 'AUTO_UPGRADE', tenantId: 'tenant-b', object: { kind: 'run', id: 'run-2', version: '1' }, traceId: 't2', at: '2026-01-01T00:02:00.000Z' }),
  event({ type: 'AUTO_RELEASE', tenantId: 'tenant-a', object: { kind: 'run', id: 'run-2', version: '1' }, traceId: 't3', at: '2026-01-01T00:01:00.000Z' }),
  event({ type: 'AUTO_RELEASE', tenantId: 'tenant-a', object: { kind: 'run', id: 'run-1', version: '1' }, traceId: 't0', at: '2026-01-01T00:00:00.000Z' }),
];

test('query filters by type and orders by at then traceId', () => {
  const matched = selectAutonomyAuditEvents(auditTrail(), { type: 'AUTO_RELEASE' });
  assert.deepEqual(matched.map((item) => item.traceId), ['t0', 't1', 't3']);
});

test('query filters by tenant, object id and traceId', () => {
  assert.deepEqual(selectAutonomyAuditEvents(auditTrail(), { tenantId: 'tenant-b' }).map((item) => item.traceId), ['t2']);
  assert.deepEqual(selectAutonomyAuditEvents(auditTrail(), { objectId: 'run-2' }).map((item) => item.traceId), ['t3', 't2']);
  assert.deepEqual(selectAutonomyAuditEvents(auditTrail(), { traceId: 't1' }).map((item) => item.traceId), ['t1']);
});

test('query time range is a closed interval on at', () => {
  const from = '2026-01-01T00:01:00.000Z';
  const to = '2026-01-01T00:02:00.000Z';
  assert.deepEqual(selectAutonomyAuditEvents(auditTrail(), { from, to }).map((item) => item.traceId), ['t3', 't2']);
  assert.deepEqual(selectAutonomyAuditEvents(auditTrail(), { from: from, to: from }).map((item) => item.traceId), ['t3']);
});

test('query combines conditions and does not mutate the input', () => {
  const trail = auditTrail();
  const matched = selectAutonomyAuditEvents(trail, { type: 'AUTO_RELEASE', tenantId: 'tenant-a', objectId: 'run-1' });
  assert.deepEqual(matched.map((item) => item.traceId), ['t0', 't1']);
  assert.equal(trail.length, 4);
});
