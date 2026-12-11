import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformStore } from '../src/store.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';
import type { FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import type { RunCommandRecord } from '../src/command-outbox-store.js';
import type { DecisionPackageRecord } from '../src/decision-package-store.js';
import type { AutonomyAuditRecord } from '../src/autonomy-audit-store.js';
import type { LaunchExitEvidenceRecord } from '../src/exit-evidence-store.js';
import type { ReleaseTierReceiptRecord } from '../src/release-receipt-store.js';

const at = (minute: number): string => `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;

const planRecord = (planId: string, version: number): OrchestrationPlanRecord => ({
  workId: 'work-1',
  planId,
  version,
  parentVersion: version === 1 ? null : version - 1,
  scenarioId: 'scenario.a',
  triggerObservationRef: null,
  changeReason: null,
  status: 'ACTIVE',
  digest: `digest-${version}`,
  document: '{"kind":"plan"}',
  createdAt: at(0),
});

const attemptRecord = (attempt: number): FormationStepAttemptRecord => ({
  formationId: 'formation-1',
  stepId: 'draft',
  attempt,
  runId: `run-${attempt}`,
  outcome: null,
  claimedAt: at(0),
  settledAt: null,
});

const commandRecord = (messageId: string, idempotencyKey: string, minute: number): RunCommandRecord => ({
  messageId,
  kind: 'run.start',
  runId: 'run-1',
  idempotencyKey,
  payloadVersion: 1,
  payloadDigest: 'payload-digest',
  payload: '{"kind":"run.start"}',
  expectedRevision: null,
  createdAt: at(minute),
});

const packageRecord = (packageId: string, status: DecisionPackageRecord['status']): DecisionPackageRecord => ({
  packageId,
  runId: 'run-1',
  workId: null,
  scenarioId: 'scenario.a',
  subject: '放行确认',
  status,
  level: 2,
  validUntil: status === 'DECIDED' ? at(5) : at(10),
  document: '{"kind":"decision"}',
  createdAt: at(0),
  updatedAt: at(0),
});

const auditRecord = (eventId: string, atMinute: number): AutonomyAuditRecord => ({
  eventId,
  traceId: 'trace-1',
  eventType: 'autonomy.decision',
  tenantId: null,
  actor: 'system',
  action: 'approve',
  autonomyLevel: 'A1',
  outcome: 'DONE',
  at: at(atMinute),
  document: '{"kind":"audit"}',
});

const exitRecord = (launchId: string): LaunchExitEvidenceRecord => ({
  launchId,
  runId: 'run-1',
  exitScope: 'process-tree',
  processTreeExited: true,
  evidenceRef: null,
  observedAt: at(0),
});

const receiptRecord = (receiptId: string): ReleaseTierReceiptRecord => ({
  receiptId,
  appId: 'app-1',
  appVersion: '1.0.0',
  releaseDigest: 'release-digest',
  tier: 'A1',
  autoReleasable: true,
  environment: 'staging',
  dataClass: 'public',
  independence: 'independent',
  decidedAt: at(0),
  actor: 'system',
  document: '{"kind":"receipt"}',
});

test('every schema v5 delegate round-trips a write through the PlatformStore', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-store-v5-delegates-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      // orchestration-plan-store
      store.orchestrationPlanInsert(planRecord('plan-1', 1));
      store.orchestrationPlanInsert(planRecord('plan-1', 2));
      assert.equal(store.orchestrationPlanGet('plan-1', 1)?.digest, 'digest-1');
      assert.equal(store.orchestrationPlanActive('work-1')?.version, 2);
      assert.deepEqual(store.orchestrationPlanList('work-1').map((plan) => plan.version), [1, 2]);
      assert.equal(store.orchestrationPlanStatusSet('plan-1', 1, 'SUPERSEDED', 'ACTIVE'), true);

      // formation-attempt-store
      store.formationAttemptInsert(attemptRecord(1));
      assert.equal(store.formationAttemptSettle('formation-1', 'draft', 1, 'DONE', at(1)), true);
      assert.equal(store.formationAttemptList('formation-1')[0]?.outcome, 'DONE');
      assert.equal(store.formationAttemptByRun('run-1')?.attempt, 1);

      // command-outbox-store
      assert.equal(store.runCommandEnqueue(commandRecord('msg-1', 'idem-1', 0)), 'ENQUEUED');
      assert.equal(store.runCommandDue(at(0), 10).length, 1);
      const claimed = store.runCommandClaim('msg-1', 'worker-1', at(1), 60_000);
      assert.equal(claimed?.attempts, 1);
      assert.equal(store.runCommandAck('msg-1', claimed?.claimEpoch ?? -1), true);
      assert.equal(store.runCommandEnqueue(commandRecord('msg-2', 'idem-2', 2)), 'ENQUEUED');
      const claimed2 = store.runCommandClaim('msg-2', 'worker-1', at(2), 60_000);
      assert.equal(
        store.runCommandRetry('msg-2', claimed2?.claimEpoch ?? -1, at(3), 'boom', 3),
        'PENDING',
      );
      assert.equal(store.runCommandClaim('msg-2', 'worker-2', at(3), 60_000) !== undefined, true);
      assert.equal(store.runCommandReclaimExpired(at(600)), 1);
      assert.equal(store.runCommandList('run-1').length, 2);

      // decision-package-store
      store.decisionPackageInsert(packageRecord('pkg-1', 'PENDING'));
      assert.equal(store.decisionPackageGet('pkg-1')?.status, 'PENDING');
      assert.equal(store.decisionPackageSave({ ...packageRecord('pkg-1', 'DECIDED') }), true);
      store.decisionPackageInsert(packageRecord('pkg-2', 'PENDING'));
      assert.deepEqual(store.decisionPackageDue(at(10), 10).map((pkg) => pkg.packageId), ['pkg-2']);
      assert.deepEqual(
        store.decisionPackageListByRun('run-1').map((pkg) => pkg.packageId),
        ['pkg-1', 'pkg-2'],
      );
      assert.deepEqual(store.decisionPackageListOpen().map((pkg) => pkg.packageId), ['pkg-2']);

      // global-stop-store
      assert.equal(store.globalStopGet().active, false);
      store.globalStopSet({
        active: true, epoch: 1, triggeredBy: 'operator', triggeredAt: at(0), releasedBy: null, releasedAt: null,
      });
      assert.equal(store.globalStopGet().epoch, 1);

      // autonomy-audit-store
      const sequence = store.autonomyAuditAppend(auditRecord('event-1', 0));
      store.autonomyAuditAppend(auditRecord('event-2', 1));
      assert.equal(store.autonomyAuditGet('event-1')?.sequence, sequence);
      assert.deepEqual(
        store.autonomyAuditList({ eventType: 'autonomy.decision', limit: 10 }).map((row) => row.eventId),
        ['event-2', 'event-1'],
      );

      // exit-evidence-store
      store.launchExitEvidencePut(exitRecord('launch-1'));
      assert.equal(store.launchExitEvidenceGet('launch-1')?.processTreeExited, true);
      assert.equal(store.launchExitEvidenceListByRun('run-1').length, 1);

      // release-receipt-store
      store.releaseReceiptInsert(receiptRecord('receipt-1'));
      assert.equal(store.releaseReceiptGet('receipt-1')?.tier, 'A1');
      assert.equal(store.releaseReceiptLatest('app-1', '1.0.0', 'release-digest')?.receiptId, 'receipt-1');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});