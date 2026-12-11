/** 自动处置审计记录器：封闭清单、异常子集与事件构造/校验编排；真实内核 + 内存假端口。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAutonomyAuditEvent } from '@ec-clinical/platform-runtime';
import type { AutonomyAuditRecord } from '../src/autonomy-audit-store.js';
import type { AutonomyAuditPorts } from '../src/autonomy/audit-recorder.js';
import {
  ABNORMAL_DISPOSITION_CODES,
  AUTO_DISPOSITION_CODES,
  buildAutoDispositionEvent,
  isAbnormalDisposition,
  recordAutoDisposition,
  type AutoDispositionCode,
  type AutoDispositionInput,
} from '../src/autonomy/auto-disposition-recorder.js';

const defaults = { tenantId: 'tenant-a', actor: 'harness-agent-1' };

const input = (overrides: Partial<AutoDispositionInput> = {}): AutoDispositionInput => ({
  code: 'RUN_ORPHAN_RECONCILED',
  outcome: 'APPLIED',
  object: { kind: 'run', id: 'run-1', version: '1' },
  basis: ['ORPHAN_DETECTED'],
  evidenceRefs: ['run:run-1/reconcile.json'],
  traceId: 'trace-1',
  at: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

/** 内存假端口：记录追加的审计事实。 */
const fakePorts = (): AutonomyAuditPorts & { records(): AutonomyAuditRecord[] } => {
  const records: AutonomyAuditRecord[] = [];
  return {
    append: (record) => { records.push(record); return records.length; },
    records: () => records,
  };
};

test('every disposition code builds an event that passes kernel validation', () => {
  for (const code of AUTO_DISPOSITION_CODES) {
    const event = buildAutoDispositionEvent(input({ code }), defaults);
    assert.equal(event.type, 'AUTO_DISPOSITION');
    assert.equal(event.action, code);
    assert.deepEqual(validateAutonomyAuditEvent(event), { ok: true, event });
  }
});

test('the code list is closed and free of duplicates', () => {
  assert.equal(new Set(AUTO_DISPOSITION_CODES).size, AUTO_DISPOSITION_CODES.length);
  assert.ok(AUTO_DISPOSITION_CODES.includes('FORMATION_STEP_AUTO_ADVANCED'));
});

test('the abnormal subset only holds codes carrying an abnormal outcome marker', () => {
  const markers = ['DEAD_LETTERED', 'FAILED', 'BLOCKED', 'REJECTED', 'EXPIRED', 'PARKED'];
  for (const code of ABNORMAL_DISPOSITION_CODES) {
    assert.ok(markers.some((marker) => code.includes(marker)), code);
    assert.equal(isAbnormalDisposition(code), true);
  }
  for (const code of AUTO_DISPOSITION_CODES) {
    const expected = markers.some((marker) => code.includes(marker));
    assert.equal(isAbnormalDisposition(code), expected, code);
  }
  assert.equal(isAbnormalDisposition('RUN_ORPHAN_RECONCILED'), false);
  assert.equal(isAbnormalDisposition('RUN_DISPATCH_DEAD_LETTERED'), true);
  assert.equal(isAbnormalDisposition('RUN_DECISION_PARKED'), true);
});

test('an empty basis is rejected before any event is built', () => {
  assert.throws(
    () => buildAutoDispositionEvent(input({ basis: [] }), defaults),
    (error: unknown) => (error as { code?: string }).code === 'AUTO_DISPOSITION_BASIS_REQUIRED',
  );
});

test('traceId is generated and non-empty when absent, and kept when given', () => {
  const generated = buildAutoDispositionEvent(input({ traceId: undefined }), defaults);
  assert.equal(typeof generated.traceId, 'string');
  assert.ok(generated.traceId.length > 0);
  assert.notEqual(generated.traceId, 'trace-1');
  assert.equal(buildAutoDispositionEvent(input(), defaults).traceId, 'trace-1');
});

test('tenantId and actor fall back to the defaults', () => {
  const event = buildAutoDispositionEvent(input({ tenantId: undefined }), defaults);
  assert.equal(event.tenantId, 'tenant-a');
  assert.equal(event.actor, 'harness-agent-1');
  assert.equal(event.role, 'harness');
  assert.equal(event.level, 'A3');
  assert.equal(event.epoch, 0);
  assert.equal(buildAutoDispositionEvent(input({ tenantId: 'tenant-b' }), defaults).tenantId, 'tenant-b');
});

test('the assertion digest is the sha256 of the canonical object json', () => {
  const first = buildAutoDispositionEvent(input(), defaults);
  const second = buildAutoDispositionEvent(
    input({ object: { version: '1', id: 'run-1', kind: 'run' } }),
    defaults,
  );
  assert.match(first.assertionDigest, /^[0-9a-f]{64}$/);
  assert.equal(first.assertionDigest, second.assertionDigest);
  assert.notEqual(
    first.assertionDigest,
    buildAutoDispositionEvent(input({ object: { kind: 'run', id: 'run-2', version: '1' } }), defaults).assertionDigest,
  );
});

test('recordAutoDisposition validates then appends exactly once', () => {
  const ports = fakePorts();
  const sequence = recordAutoDisposition(ports, input(), defaults);
  const records = ports.records();
  assert.equal(records.length, 1);
  assert.equal(sequence, 1);
  assert.equal(records[0]?.eventType, 'AUTO_DISPOSITION');
  assert.equal(records[0]?.action, 'RUN_ORPHAN_RECONCILED');
  assert.equal(records[0]?.outcome, 'APPLIED');
  assert.equal(records[0]?.tenantId, 'tenant-a');
  assert.equal(records[0]?.actor, 'harness-agent-1');
});

test('recordAutoDisposition writes nothing when the basis is empty', () => {
  const ports = fakePorts();
  assert.throws(() => recordAutoDisposition(ports, input({ basis: [] }), defaults));
  assert.equal(ports.records().length, 0);
});

test('recordAutoDisposition covers every code once', () => {
  const ports = fakePorts();
  for (const code of AUTO_DISPOSITION_CODES) {
    recordAutoDisposition(ports, input({ code, outcome: 'APPLIED' }), defaults);
  }
  assert.equal(ports.records().length, AUTO_DISPOSITION_CODES.length);
  assert.deepEqual(
    ports.records().map((record) => record.action),
    [...AUTO_DISPOSITION_CODES] as AutoDispositionCode[],
  );
});
