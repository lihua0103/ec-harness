/** 自主审计记录器的列映射与校验编排：真实内核 + 内存假端口。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AutonomyAuditEvent } from '@ec-clinical/platform-runtime';
import type { AutonomyAuditRecord, AutonomyAuditRow } from '../src/autonomy-audit-store.js';
import {
  autonomyAuditCompletenessOf,
  autonomyAuditEventOf,
  autonomyAuditRecordOf,
  queryAutonomyAudit,
  recordAutonomyAudit,
  type AutonomyAuditPorts,
} from '../src/autonomy/audit-recorder.js';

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

const event = (overrides: Partial<AutonomyAuditEvent> = {}): AutonomyAuditEvent => ({ ...baseEvent, ...overrides });

/** 内存假端口：按追加顺序分配 sequence。 */
const fakePorts = (): AutonomyAuditPorts & { records(): AutonomyAuditRecord[] } => {
  const records: AutonomyAuditRecord[] = [];
  return {
    append: (record) => { records.push(record); return records.length; },
    records: () => records,
  };
};

const rowOf = (input: AutonomyAuditEvent, sequence: number): AutonomyAuditRow => ({
  ...autonomyAuditRecordOf(input),
  sequence,
});

test('a valid event is appended with mapped columns and the sequence increases', () => {
  const ports = fakePorts();
  const first = recordAutonomyAudit(ports, baseEvent);
  const second = recordAutonomyAudit(ports, event({ traceId: 'trace-2' }));

  assert.equal(first, 1);
  assert.equal(second, 2);
  const stored = ports.records()[0];
  assert.equal(stored?.eventType, 'AUTO_RELEASE');
  assert.equal(stored?.autonomyLevel, 'A2');
  assert.equal(stored?.traceId, 'trace-1');
  assert.equal(stored?.tenantId, 'tenant-a');
  assert.equal(stored?.actor, 'runtime-agent-1');
  assert.equal(stored?.action, 'vital.signs.log');
  assert.equal(stored?.outcome, 'ALLOWED');
  assert.equal(stored?.at, baseEvent.at);
  assert.deepEqual(JSON.parse(stored?.document ?? ''), baseEvent);
  assert.match(stored?.eventId ?? '', /^[a-f0-9]{64}$/);
});

test('an invalid event throws AUTONOMY_AUDIT_EVENT_INVALID with the validation problems and writes nothing', () => {
  const ports = fakePorts();

  assert.throws(
    () => recordAutonomyAudit(ports, { type: 'AUTO_RELEASE', actor: 'runtime-agent-1' }),
    (error: unknown) => error instanceof Error
      && 'code' in error && error.code === 'AUTONOMY_AUDIT_EVENT_INVALID'
      && error.message.includes('missing=[')
      && error.message.includes('invalid=['),
  );
  assert.equal(ports.records().length, 0);
});

test('a stored row converts back to an identical event', () => {
  const roundTripped = autonomyAuditEventOf(rowOf(baseEvent, 7));
  assert.deepEqual(roundTripped, baseEvent);
});

test('a corrupted document yields null instead of an event', () => {
  assert.equal(autonomyAuditEventOf({ document: '{not-json' }), null);
  assert.equal(autonomyAuditEventOf({ document: '{"type":"AUTO_RELEASE"}' }), null);
});

test('querying by traceId returns only the matching events, restored from rows', () => {
  const rows = [
    rowOf(event({ traceId: 'trace-1', at: '2026-01-01T00:00:00.000Z' }), 1),
    rowOf(event({ traceId: 'trace-2', at: '2026-01-01T00:02:00.000Z' }), 2),
    rowOf(event({ traceId: 'trace-1', at: '2026-01-01T00:01:00.000Z', outcome: 'DENIED' }), 3),
    { ...rowOf(event({ traceId: 'trace-3' }), 4), document: 'broken' },
  ];

  assert.deepEqual(queryAutonomyAudit(rows, { traceId: 'trace-1' }).map((item) => item.at), [
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:01:00.000Z',
  ]);
  const completeness = autonomyAuditCompletenessOf(rows);
  assert.equal(completeness.total, 4);
  assert.equal(completeness.complete, 3);
  assert.equal(completeness.corrupted, 1);
});

test('corrupted rows count in total but never as complete, and are reported separately', () => {
  const rows = [
    rowOf(event({ traceId: 'trace-1' }), 1),
    { ...rowOf(event({ traceId: 'trace-2' }), 2), document: '{not-json' },
    { ...rowOf(event({ traceId: 'trace-3' }), 3), document: '{"type":"AUTO_RELEASE"}' },
    { ...rowOf(event({ traceId: 'trace-4' }), 4), document: '[]' },
  ];

  const completeness = autonomyAuditCompletenessOf(rows);
  assert.equal(completeness.total, 4);
  assert.equal(completeness.complete, 1);
  assert.equal(completeness.corrupted, 3);
  assert.equal(completeness.ratio, 0.25);
  assert.deepEqual(completeness.incomplete, []);
});

test('an empty row set reports zero counts, corrupted zero and ratio one', () => {
  assert.deepEqual(autonomyAuditCompletenessOf([]), {
    total: 0,
    complete: 0,
    ratio: 1,
    incomplete: [],
    corrupted: 0,
  });
});
