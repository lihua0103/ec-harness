// 旧签署失效：五类失效事件各追加一条失效行、重复调用幂等、最新一条已是拒绝行时不写、
// 读口四态、按事件列出失效行、入参校验。库用内存库，先建 decision_audit 表。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { applyDecisionSchema } from '../src/decision-schema.js';
import { decisionAuditAppend } from '../src/decision-store.js';
import { auditBasisCodes } from '../src/decision-gate.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  SIGNATURE_INVALIDATION_EVENTS,
  decisionBasisState,
  invalidateDecisionBasis,
  listInvalidatedByEvent,
  type DecisionInvalidationInput,
  type SignatureInvalidationEvent,
} from '../src/autonomy/signature-invalidation.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 建内存库并只建决策两张表；调用方负责 close。 */
const memoryDb = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  applyDecisionSchema(db);
  return db;
};

/** 追加一条未拒绝的决策审计（被失效的基线行），返回其 sequence。 */
const appendBasis = (db: PgConnection, patch: { runId?: string; action?: string } = {}): number =>
  decisionAuditAppend(db, {
    runId: patch.runId ?? 'run-1',
    workId: 'work-1',
    action: patch.action ?? 'run.dispatch',
    scenarioId: 'scenario.a',
    roleId: 'clinical.dm',
    autonomyLevel: 'confirm-first',
    rejected: false,
    basis: JSON.stringify(['HUMAN_APPROVED', 'INDEPENDENT_EVIDENCE_PRESENT']),
    policyVersion: 3,
    correlationId: 'corr-basis',
    createdAt: '2026-01-01T00:00:00.000Z',
  });

const invalidationInput = (patch: Partial<DecisionInvalidationInput> = {}): DecisionInvalidationInput => ({
  runId: 'run-1',
  action: 'run.dispatch',
  event: 'CANCELLED',
  actor: 'operator.a',
  at: '2026-01-02T00:00:00.000Z',
  ...patch,
});

const auditCount = (db: PgConnection): number =>
  Number((db.prepare('SELECT COUNT(*) AS n FROM decision_audit').get() ?? { n: 0 }).n);

const rowOf = (db: PgConnection, sequence: number): Record<string, unknown> =>
  db.prepare('SELECT * FROM decision_audit WHERE sequence=?').get(sequence) as Record<string, unknown>;

test('五类失效事件各写一行失效行，码、被取代行与复制列齐全', (t) => {
  for (const spec of SIGNATURE_INVALIDATION_EVENTS) {
    const db = memoryDb(t);
    try {
      const basisSequence = appendBasis(db);
      const sequence = invalidateDecisionBasis(
        db,
        invalidationInput({ event: spec.event, correlationId: 'corr-invalidate' }),
      );
      assert.equal(sequence, basisSequence + 1, `${spec.event} 应追加一行`);
      const row = rowOf(db, Number(sequence));
      assert.equal(row.rejected, 1);
      assert.equal(row.reason, spec.reason);
      assert.equal(row.run_id, 'run-1');
      assert.equal(row.action, 'run.dispatch');
      assert.equal(row.correlation_id, 'corr-invalidate');
      assert.equal(row.created_at, '2026-01-02T00:00:00.000Z');
      // 归属列复制自被取代行，不新造。
      assert.equal(row.work_id, 'work-1');
      assert.equal(row.scenario_id, 'scenario.a');
      assert.equal(row.role_id, 'clinical.dm');
      assert.equal(row.autonomy_level, 'confirm-first');
      assert.equal(row.policy_version, 3);
      const codes = auditBasisCodes(String(row.basis));
      assert.ok(codes.includes(`SUPERSEDES:${basisSequence}`));
      assert.ok(codes.includes(`EVENT:${spec.reason}`));
      assert.ok(codes.includes('ACTOR:operator.a'));
      assert.equal(auditCount(db), 2);
    } finally {
      closeFixtureDb(db);
    }
  }
});

test('可选事实按 KEY:value 落进 basis', (t) => {
  const db = memoryDb(t);
  try {
    appendBasis(db);
    const sequence = invalidateDecisionBasis(
      db,
      invalidationInput({
        event: 'SOURCE_NEW_VERSION',
        sourceRevision: 7,
        targetWorkId: 'work-2',
        generation: 2,
        effectiveSequence: 41,
      }),
    );
    const codes = auditBasisCodes(String(rowOf(db, Number(sequence)).basis));
    assert.ok(codes.includes('SOURCE_REVISION:7'));
    assert.ok(codes.includes('TARGET_WORK:work-2'));
    assert.ok(codes.includes('GENERATION:2'));
    assert.ok(codes.includes('EFFECTIVE_SEQUENCE:41'));
  } finally {
    closeFixtureDb(db);
  }
});

test('重复调用幂等：已失效后不再写行，返回 null', (t) => {
  const db = memoryDb(t);
  try {
    appendBasis(db);
    assert.notEqual(invalidateDecisionBasis(db, invalidationInput()), null);
    const second = invalidateDecisionBasis(db, invalidationInput({ event: 'FORCED' }));
    assert.equal(second, null);
    assert.equal(auditCount(db), 2);
  } finally {
    closeFixtureDb(db);
  }
});

test('最新一条已是拒绝行时不写失效行', (t) => {
  const db = memoryDb(t);
  try {
    appendBasis(db);
    decisionAuditAppend(db, {
      runId: 'run-1',
      action: 'run.dispatch',
      autonomyLevel: 'confirm-first',
      rejected: true,
      reason: '超出封闭清单',
      basis: JSON.stringify(['POLICY_FORBIDDEN']),
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    assert.equal(invalidateDecisionBasis(db, invalidationInput()), null);
    assert.equal(auditCount(db), 2);
  } finally {
    closeFixtureDb(db);
  }
});

test('没有基线行时抛 DECISION_BASIS_NOT_FOUND 且零写入', (t) => {
  const db = memoryDb(t);
  try {
    assert.throws(
      () => invalidateDecisionBasis(db, invalidationInput()),
      isPlatformError('DECISION_BASIS_NOT_FOUND'),
    );
    assert.equal(auditCount(db), 0);
  } finally {
    closeFixtureDb(db);
  }
});

test('读口四态：NONE / VALID / REJECTED / INVALIDATED', (t) => {
  const db = memoryDb(t);
  try {
    assert.deepEqual(decisionBasisState(db, 'run-1', 'run.dispatch'), { state: 'NONE' });

    const basisSequence = appendBasis(db);
    const valid = decisionBasisState(db, 'run-1', 'run.dispatch');
    assert.equal(valid.state, 'VALID');
    assert.equal(valid.sequence, basisSequence);
    assert.ok(valid.basisCodes?.includes('HUMAN_APPROVED'));

    decisionAuditAppend(db, {
      runId: 'run-2',
      action: 'run.dispatch',
      autonomyLevel: 'confirm-first',
      rejected: true,
      reason: '超出封闭清单',
      basis: JSON.stringify(['POLICY_FORBIDDEN']),
      createdAt: '2026-01-02T00:00:00.000Z',
    });
    const rejected = decisionBasisState(db, 'run-2', 'run.dispatch');
    assert.equal(rejected.state, 'REJECTED');
    assert.deepEqual(rejected.basisCodes, ['POLICY_FORBIDDEN']);
    assert.equal(rejected.invalidatedBy, undefined);

    const sequence = invalidateDecisionBasis(db, invalidationInput({ event: 'REASSIGNED' }));
    const invalidated = decisionBasisState(db, 'run-1', 'run.dispatch');
    assert.equal(invalidated.state, 'INVALIDATED');
    assert.equal(invalidated.sequence, sequence);
    assert.equal(invalidated.invalidatedBy, 'SIGNATURE_INVALIDATED_REASSIGNED');
    assert.equal(invalidated.invalidatedAt, '2026-01-02T00:00:00.000Z');
    assert.equal(invalidated.supersedes, basisSequence);
  } finally {
    closeFixtureDb(db);
  }
});

test('按事件列出失效行：只列该事件、按 sequence 倒序、受 limit 约束', (t) => {
  const db = memoryDb(t);
  try {
    appendBasis(db, { runId: 'run-a' });
    appendBasis(db, { runId: 'run-b' });
    appendBasis(db, { runId: 'run-c' });
    const first = invalidateDecisionBasis(db, invalidationInput({ runId: 'run-a', event: 'CANCELLED' }));
    const second = invalidateDecisionBasis(db, invalidationInput({ runId: 'run-b', event: 'CANCELLED' }));
    invalidateDecisionBasis(db, invalidationInput({ runId: 'run-c', event: 'FORCED' }));

    const cancelled = listInvalidatedByEvent(db, 'CANCELLED');
    assert.equal(cancelled.length, 2);
    assert.deepEqual(cancelled.map((row) => row.sequence), [Number(second), Number(first)]);
    assert.equal(cancelled[0].event, 'CANCELLED');
    assert.equal(cancelled[0].reason, 'SIGNATURE_INVALIDATED_CANCELLED');
    assert.equal(cancelled[0].runId, 'run-b');
    assert.equal(cancelled[0].actor, 'operator.a');
    assert.ok(cancelled[0].supersedes > 0);

    assert.equal(listInvalidatedByEvent(db, 'CANCELLED', 1).length, 1);
    assert.equal(listInvalidatedByEvent(db, 'REASSIGNED').length, 0);
    assert.throws(() => listInvalidatedByEvent(db, 'CANCELLED', 0), isPlatformError('DECISION_INVALIDATION_INPUT_INVALID'));
  } finally {
    closeFixtureDb(db);
  }
});

test('入参校验：必填缺失与清单外事件都抛 DECISION_INVALIDATION_INPUT_INVALID 且零写入', (t) => {
  const db = memoryDb(t);
  try {
    appendBasis(db);
    const missing: Array<Partial<DecisionInvalidationInput>> = [
      { runId: '' },
      { action: '' },
      { event: '' as SignatureInvalidationEvent },
      { actor: '' },
      { at: '' },
    ];
    for (const patch of missing) {
      assert.throws(
        () => invalidateDecisionBasis(db, invalidationInput(patch)),
        isPlatformError('DECISION_INVALIDATION_INPUT_INVALID'),
      );
    }
    assert.throws(
      () => invalidateDecisionBasis(db, invalidationInput({ event: 'UNKNOWN_EVENT' as SignatureInvalidationEvent })),
      isPlatformError('DECISION_INVALIDATION_INPUT_INVALID'),
    );
    assert.throws(
      () => invalidateDecisionBasis(db, invalidationInput({ sourceRevision: Number.NaN })),
      isPlatformError('DECISION_INVALIDATION_INPUT_INVALID'),
    );
    assert.equal(auditCount(db), 1);
    assert.equal(decisionBasisState(db, 'run-1', 'run.dispatch').state, 'VALID');
  } finally {
    closeFixtureDb(db);
  }
});

test('封闭清单固定为五类事件且 reason 码唯一', (t) => {
  assert.deepEqual(
    SIGNATURE_INVALIDATION_EVENTS.map((spec) => spec.event),
    ['CANCELLED', 'REASSIGNED', 'SOURCE_NEW_VERSION', 'EXPLICIT_REPLACEMENT', 'FORCED'],
  );
  const reasons = new Set(SIGNATURE_INVALIDATION_EVENTS.map((spec) => spec.reason));
  assert.equal(reasons.size, SIGNATURE_INVALIDATION_EVENTS.length);
  for (const spec of SIGNATURE_INVALIDATION_EVENTS) {
    assert.ok(spec.reason.startsWith('SIGNATURE_INVALIDATED_'));
    assert.ok(spec.description.length > 0);
  }
});
