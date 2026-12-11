// UNKNOWN 对账：用真实 runtime 内核 + 内存假证据/动作端口，覆盖证据逐项取值、
// 六项齐全自动结清、缺口转 UNKNOWN、证据未知与端口读取失败降级，以及判定里永不重派。
import test from 'node:test';
import assert from 'node:assert/strict';
import type { ReconcileEvidence, ReconcileGap } from '@ec-clinical/platform-runtime';
import {
  collectReconcileEvidence,
  reconcileUnknownRun,
  SETTLE_REFUSED,
  type ReconcileActionPorts,
  type ReconcileEvidencePorts,
  type SettleOutcome,
  type UnknownRunForReconcile,
} from '../src/autonomy/unknown-reconcile.js';

const T0 = '2026-12-09T00:00:00.000Z';

const run = (overrides: Partial<UnknownRunForReconcile> = {}): UnknownRunForReconcile => ({
  runId: 'run-r1',
  launchId: 'launch-r1',
  cancelRequested: false,
  since: T0,
  expectedRevision: 7,
  ...overrides,
});

/** 六项齐全的证据端口；单项通过 overrides 置空或改成假值。 */
const evidencePorts = (overrides: Partial<ReconcileEvidencePorts> = {}): ReconcileEvidencePorts => ({
  exitEvidence: () => ({ kind: 'process-tree', reference: 'pid-tree:4212', observedAt: T0 }),
  processTreeExited: () => true,
  eventsPersisted: () => true,
  artifactManifest: () => ({ recomputable: true, artifactCount: 3, digest: 'sha256:manifest-digest' }),
  inputsConsumed: () => true,
  subtasksSettled: () => true,
  ...overrides,
});

/** 记录 settle / noteGaps / audit / currentRevision 调用的假动作端口；settle 成功时按真实端口的
 *  行为补一条结清审计。currentRevision 缺省等于 run() 的期望修订号，即默认不过期。 */
interface FakeActions extends ReconcileActionPorts {
  settled: { runId: string; settle: string; automatic: boolean; redispatch: string }[];
  gapCalls: { runId: string; gaps: readonly ReconcileGap[]; refusal?: string }[];
  audits: unknown[];
}

const fakeActions = (settleOutcome: SettleOutcome = 'SETTLED', currentRevision: number | null = 7): FakeActions => {
  const settled: FakeActions['settled'] = [];
  const gapCalls: FakeActions['gapCalls'] = [];
  const audits: unknown[] = [];
  return {
    settled,
    gapCalls,
    audits,
    settle(received, verdict) {
      settled.push({
        runId: received.runId, settle: verdict.settle, automatic: verdict.automatic, redispatch: verdict.redispatch,
      });
      if (settleOutcome === 'SETTLED') {
        audits.push({
          type: 'RUN_RECONCILED',
          runId: received.runId,
          launchId: received.launchId,
          settle: verdict.settle,
          automatic: verdict.automatic,
          auditCode: verdict.auditCode,
          missing: verdict.missing,
          redispatch: verdict.redispatch,
          since: received.since,
        });
      }
      return settleOutcome;
    },
    noteGaps(received, gaps, refusal) {
      gapCalls.push({ runId: received.runId, gaps, ...(refusal ? { refusal } : {}) });
      // 真实端口在记缺口时写一条 RUN_RECONCILE_UNKNOWN；假端口照此补审计，便于断言条数。
      audits.push({
        type: 'RUN_RECONCILE_UNKNOWN',
        runId: received.runId,
        launchId: received.launchId,
        settle: 'UNKNOWN',
        automatic: false,
        missing: gaps,
        redispatch: 'none',
        since: received.since,
        ...(refusal === undefined ? {} : { refusal }),
      });
    },
    currentRevision() { return currentRevision; },
    audit(event) { audits.push(event); },
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

test('collectReconcileEvidence reads all six facts from the ports', () => {
  const evidence = collectReconcileEvidence(evidencePorts(), run());
  assert.deepEqual(evidence, {
    runId: 'run-r1',
    launchId: 'launch-r1',
    exitEvidence: { kind: 'process-tree', reference: 'pid-tree:4212', observedAt: T0 },
    processTreeExited: true,
    eventsPersisted: true,
    artifactManifest: { recomputable: true, artifactCount: 3, digest: 'sha256:manifest-digest' },
    inputsConsumed: true,
    subtasksSettled: true,
    cancelRequested: false,
    since: T0,
  } satisfies ReconcileEvidence);
});

test('a throwing evidence port degrades that fact to null and leaves the rest intact', () => {
  const ports = evidencePorts({ eventsPersisted: () => { throw new Error('store offline'); } });
  const evidence = collectReconcileEvidence(ports, run());
  assert.equal(evidence.eventsPersisted, null);
  assert.equal(evidence.processTreeExited, true);
  assert.equal(evidence.inputsConsumed, true);
});

test('complete evidence with a cancel request settles CANCELLED automatically', () => {
  const actions = fakeActions();
  const result = reconcileUnknownRun({ ...evidencePorts(), ...actions }, run({ cancelRequested: true }));
  assert.deepEqual(result, { outcome: 'SETTLED' });
  assert.deepEqual(actions.settled, [{ runId: 'run-r1', settle: 'CANCELLED', automatic: true, redispatch: 'none' }]);
  assert.deepEqual(actions.gapCalls, []);
  assert.equal(actions.audits.length, 1);
  assert.ok(isRecord(actions.audits[0]));
  assert.equal(actions.audits[0].type, 'RUN_RECONCILED');
  assert.equal(actions.audits[0].settle, 'CANCELLED');
  assert.equal(actions.audits[0].redispatch, 'none');
});

test('complete evidence without a cancel request settles FAILED automatically', () => {
  const actions = fakeActions();
  assert.deepEqual(reconcileUnknownRun({ ...evidencePorts(), ...actions }, run()), { outcome: 'SETTLED' });
  assert.deepEqual(actions.settled.map((call) => call.settle), ['FAILED']);
  assert.deepEqual(actions.gapCalls, []);
});

test('a stale expectedRevision refuses the settle with zero writes', () => {
  const actions = fakeActions('SETTLED', 8);
  const result = reconcileUnknownRun({ ...evidencePorts(), ...actions }, run({ expectedRevision: 7 }));
  assert.deepEqual(result, { outcome: 'UNKNOWN', reason: SETTLE_REFUSED, staleRevision: true });
  assert.deepEqual(actions.settled, []);
  assert.deepEqual(actions.gapCalls, []);
  assert.deepEqual(actions.audits, []);
});

test('a matching expectedRevision settles normally', () => {
  const actions = fakeActions('SETTLED', 7);
  assert.deepEqual(reconcileUnknownRun({ ...evidencePorts(), ...actions }, run({ expectedRevision: 7 })), { outcome: 'SETTLED' });
  assert.equal(actions.settled.length, 1);
  assert.equal(actions.audits.length, 1);
});

test('a run without expectedRevision skips the revision comparison', () => {
  const actions = fakeActions('SETTLED', 99);
  assert.deepEqual(reconcileUnknownRun({ ...evidencePorts(), ...actions }, run({ expectedRevision: undefined })), { outcome: 'SETTLED' });
  assert.equal(actions.settled.length, 1);
});

test('a refused settle keeps the run UNKNOWN and writes no settled audit', () => {
  const actions = fakeActions('REFUSED');
  assert.deepEqual(reconcileUnknownRun({ ...evidencePorts(), ...actions }, run()), { outcome: 'UNKNOWN', reason: SETTLE_REFUSED });
  assert.deepEqual(actions.settled.map((call) => call.settle), ['FAILED']);
  // 结清被拒：缺口调用带上拒因，且没有任何 RUN_RECONCILED 审计（拒绝由 noteGaps 记缺口）。
  assert.deepEqual(actions.gapCalls, [{ runId: 'run-r1', gaps: [], refusal: SETTLE_REFUSED }]);
  assert.deepEqual(
    actions.audits.filter((event) => isRecord(event) && event.type === 'RUN_RECONCILED'),
    [],
  );
});

test('a missing process-tree exit fact keeps the run UNKNOWN with its gap', () => {
  const actions = fakeActions();
  const ports = evidencePorts({ processTreeExited: () => null });
  assert.deepEqual(reconcileUnknownRun({ ...ports, ...actions }, run()), { outcome: 'UNKNOWN' });
  assert.deepEqual(actions.settled, []);
  assert.deepEqual(actions.gapCalls, [{ runId: 'run-r1', gaps: ['PROCESS_TREE_NOT_EXITED'] }]);
  assert.ok(isRecord(actions.audits[0]));
  assert.equal(actions.audits[0].type, 'RUN_RECONCILE_UNKNOWN');
  assert.equal(actions.audits[0].settle, 'UNKNOWN');
  assert.equal(actions.audits[0].redispatch, 'none');
});

test('insufficient evidence writes exactly one RUN_RECONCILE_UNKNOWN audit', () => {
  const actions = fakeActions();
  const ports = evidencePorts({ processTreeExited: () => null, inputsConsumed: () => null });
  assert.deepEqual(reconcileUnknownRun({ ...ports, ...actions }, run()), { outcome: 'UNKNOWN' });
  assert.deepEqual(actions.gapCalls.map((call) => call.gaps), [['PROCESS_TREE_NOT_EXITED', 'INPUTS_NOT_CONSUMED']]);
  assert.deepEqual(
    actions.audits.filter((event) => isRecord(event) && event.type === 'RUN_RECONCILE_UNKNOWN').length,
    1,
  );
  assert.equal(actions.audits.length, 1);
});

test('null evidence for any fact is reported as UNKNOWN, never settled', () => {
  const cases: readonly { readonly gap: ReconcileGap; readonly ports: ReconcileEvidencePorts }[] = [
    { gap: 'EXIT_EVIDENCE_MISSING', ports: evidencePorts({ exitEvidence: () => null }) },
    { gap: 'PROCESS_TREE_NOT_EXITED', ports: evidencePorts({ processTreeExited: () => null }) },
    { gap: 'EVENTS_NOT_PERSISTED', ports: evidencePorts({ eventsPersisted: () => null }) },
    { gap: 'ARTIFACT_MANIFEST_NOT_RECOMPUTABLE', ports: evidencePorts({ artifactManifest: () => null }) },
    { gap: 'INPUTS_NOT_CONSUMED', ports: evidencePorts({ inputsConsumed: () => null }) },
    { gap: 'SUBTASKS_UNSETTLED', ports: evidencePorts({ subtasksSettled: () => null }) },
  ];
  for (const { gap, ports } of cases) {
    const actions = fakeActions();
    assert.deepEqual(reconcileUnknownRun({ ...ports, ...actions }, run()), { outcome: 'UNKNOWN' });
    assert.deepEqual(actions.settled, []);
    assert.deepEqual(actions.gapCalls.map((call) => call.gaps), [[gap]]);
    assert.equal(actions.audits.length, 1);
  }
});

test('the module exposes no redispatch path: every audit carries redispatch none', () => {
  const automatic = fakeActions();
  reconcileUnknownRun({ ...evidencePorts(), ...automatic }, run());
  const unknown = fakeActions();
  reconcileUnknownRun({ ...evidencePorts({ subtasksSettled: () => false }), ...unknown }, run());
  assert.equal(automatic.settled.every((call) => call.redispatch === 'none'), true);
  for (const event of [...automatic.audits, ...unknown.audits]) {
    assert.ok(isRecord(event));
    assert.equal(event.redispatch, 'none');
  }
});
