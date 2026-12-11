import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunState } from '../src/run.js';
import {
  ReconcileError,
  assertReconcilable,
  collectReconcileGaps,
  evidenceRefOf,
  reconcileUnknownRun,
} from '../src/failure/index.js';
import type { ReconcileEvidence } from '../src/failure/index.js';

const code = (fn: () => unknown, expected: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof ReconcileError && error.code === expected);
};

const fullEvidence = (overrides: Partial<ReconcileEvidence> = {}): ReconcileEvidence => ({
  runId: 'run-r1',
  launchId: 'launch-r1',
  exitEvidence: { kind: 'process-tree', reference: 'pid-tree:4212', observedAt: '2026-12-09T00:00:00Z' },
  processTreeExited: true,
  eventsPersisted: true,
  artifactManifest: { recomputable: true, artifactCount: 3, digest: 'sha256:manifest-digest' },
  inputsConsumed: true,
  subtasksSettled: true,
  cancelRequested: false,
  since: '2026-12-09T00:00:00Z',
  ...overrides,
});

test('each missing settlement fact maps to exactly its own gap', () => {
  const cases: readonly { readonly gap: string; readonly evidence: ReconcileEvidence }[] = [
    { gap: 'EXIT_EVIDENCE_MISSING', evidence: fullEvidence({ exitEvidence: null }) },
    { gap: 'PROCESS_TREE_NOT_EXITED', evidence: fullEvidence({ processTreeExited: null }) },
    { gap: 'EVENTS_NOT_PERSISTED', evidence: fullEvidence({ eventsPersisted: false }) },
    { gap: 'ARTIFACT_MANIFEST_NOT_RECOMPUTABLE', evidence: fullEvidence({ artifactManifest: null }) },
    { gap: 'INPUTS_NOT_CONSUMED', evidence: fullEvidence({ inputsConsumed: null }) },
    { gap: 'SUBTASKS_UNSETTLED', evidence: fullEvidence({ subtasksSettled: false }) },
  ];
  for (const { gap, evidence } of cases) {
    assert.deepEqual(collectReconcileGaps(evidence), [gap]);
  }
});

test('a present but non-recomputable artifact manifest is still a gap', () => {
  const evidence = fullEvidence({ artifactManifest: { recomputable: false, artifactCount: 3, digest: 'sha256:x' } });
  assert.deepEqual(collectReconcileGaps(evidence), ['ARTIFACT_MANIFEST_NOT_RECOMPUTABLE']);
});

test('complete evidence settles FAILED automatically with the reconciled audit code', () => {
  const verdict = reconcileUnknownRun(fullEvidence());
  assert.deepEqual(verdict, {
    settle: 'FAILED',
    automatic: true,
    auditCode: 'RUN_EXPIRED_LAUNCH_RECONCILED',
    redispatch: 'none',
    missing: [],
  });
});

test('cancelRequested settles CANCELLED with the same audit code', () => {
  const verdict = reconcileUnknownRun(fullEvidence({ cancelRequested: true }));
  assert.equal(verdict.settle, 'CANCELLED');
  assert.equal(verdict.automatic, true);
  assert.equal(verdict.auditCode, 'RUN_EXPIRED_LAUNCH_RECONCILED');
});

test('redispatch is always none, whether settling automatically or escalating', () => {
  assert.equal(reconcileUnknownRun(fullEvidence()).redispatch, 'none');
  assert.equal(reconcileUnknownRun(fullEvidence({ cancelRequested: true })).redispatch, 'none');
  assert.equal(reconcileUnknownRun(fullEvidence({ eventsPersisted: null })).redispatch, 'none');
});

test('insufficient evidence stays UNKNOWN with the full gap list', () => {
  const verdict = reconcileUnknownRun(fullEvidence({ exitEvidence: null, inputsConsumed: false }));
  if (verdict.automatic !== false) assert.fail('expected a non-automatic verdict');
  assert.equal(verdict.settle, 'UNKNOWN');
  assert.deepEqual(verdict.missing, ['EXIT_EVIDENCE_MISSING', 'INPUTS_NOT_CONSUMED']);
  assert.equal(verdict.auditCode, 'RUN_EXPIRED_LAUNCH_RECONCILED');
});

test('human decision cites exit reference and manifest digest with a gap-naming reason', () => {
  const verdict = reconcileUnknownRun(fullEvidence({ eventsPersisted: null, exitEvidence: null }));
  if (verdict.automatic !== false) assert.fail('expected a non-automatic verdict');
  const decision = verdict.humanDecision;
  assert.equal(decision.subject, 'run:run-r1/launch:launch-r1');
  assert.deepEqual(decision.evidenceRefs, ['sha256:manifest-digest']);
  assert.equal(decision.requiredOutcome, 'FAILED');
  assert.ok(decision.reason.includes('EVENTS_NOT_PERSISTED'));
  assert.ok(decision.reason.includes('EXIT_EVIDENCE_MISSING'));
  assert.ok(decision.reason.includes('恢复'));
});

test('with no evidence refs at all the human decision cites an empty list', () => {
  const evidence = fullEvidence({ exitEvidence: null, artifactManifest: null });
  assert.deepEqual(evidenceRefOf(evidence), []);
  const verdict = reconcileUnknownRun(evidence);
  if (verdict.automatic !== false) assert.fail('expected a non-automatic verdict');
  assert.deepEqual(verdict.humanDecision.evidenceRefs, []);
});

test('only UNKNOWN may be reconciled', () => {
  assert.doesNotThrow(() => assertReconcilable('UNKNOWN'));
  const states: readonly RunState[] = ['QUEUED', 'STARTING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED'];
  for (const state of states) {
    code(() => assertReconcilable(state), 'RECONCILE_NOT_UNKNOWN');
  }
});
