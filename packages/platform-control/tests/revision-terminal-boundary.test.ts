/** K10 终态边界测试（非 PG）：技术成功≠QC 批准、缺/错判词绝不签发、技术失败≠业务退回；
 *  异常扣留落可恢复 UNKNOWN（留 activeRunId 占槽、不重派），重放不多开。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { InMemoryRevisionAllocator } from '../src/delivery/revision-allocator.js';
import type { RunRecord } from '../src/store.js';
import type { FormationSnapshot, FormationStepPatch, FormationStepRecord } from '../src/formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../src/formation-attempt-store.js';
import {
  createProductionRevisionService, deserializeRevisionPlan, serializeRevisionPlan, type RevisionProductionStore,
} from '../src/collaboration/revision-production.js';
import type { RevisionPlanRepository } from '../src/collaboration/revision-service.js';
import type { ExecutionActorResolver } from '../src/collaboration/revision-actor.js';
import {
  createCollaborationRevisionWiring, type QcVerdictEvidence, type QcVerdictQuery,
} from '../src/collaboration/revision-wiring.js';
import {
  applyCollaborationContinuation, launchReadySteps, resolveStepUnknown, settleWithheldStepAsUnknown,
  type CollaborationContinuationPorts, type FormationExecutorPorts,
} from '../src/formation-executor/formation-executor.js';

const NOW = '2026-12-22T00:00:00.000Z';
const SHA = (c: string) => c.repeat(64);
const isCode = (code: string) => (error: unknown) => error instanceof PlatformError && error.code === code;
const LEAD = 'clinical.dm-programmer';
const DM = 'clinical.dm';
const INT = 'clinical.integrator';
const QC = 'clinical.qc';
const FID = 'formation-1';
const PLAN = 'collab-plan-formation-1';
const formation = {
  formation: {
    formationId: FID, workId: 'work-1', scenarioId: 'dvp.produce', planId: 'plan-1', planRevision: 1,
    formationKind: 'coauthor', state: 'RUNNING', initiatedBy: 'op-1', initiatorKind: 'operator',
  },
  steps: [
    { stepId: 'lead', roleId: LEAD, kind: 'lead', state: 'RUNNING' },
    { stepId: 'contribute-1', roleId: DM, kind: 'contribution', state: 'PENDING' },
    { stepId: 'integrate', roleId: INT, kind: 'integration', state: 'PENDING' },
    { stepId: 'review', roleId: QC, kind: 'review', state: 'PENDING' },
  ],
} as unknown as FormationSnapshot;
const artifact = {
  name: 'dvp.xlsx', sha256: SHA('1'), sizeBytes: 128,
  mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', relativePath: 'workspace/run/dvp.xlsx',
};
const runOf = (runId: string): RunRecord => ({
  runId, workId: 'work-1', appId: 'ec.dvp', appVersion: '1.0.0',
  releaseDigest: SHA('a'), planDigest: SHA('b'), inputDigest: SHA('c'),
  knowledge: { snapshotDigest: SHA('d'), total: 1, pluginId: 'ec.dvp', orgId: 'org-1', region: 'CN', boundAt: NOW },
  model: { provider: 'p', model: 'm-1' } as never, snapshot: { runId, state: 'SUCCEEDED' } as never,
} as unknown as RunRecord);
interface Fixed { actorId: string; roleId: string; stepId: string; attempt: number }
const records: Record<string, Fixed> = {
  'fs-lead': { actorId: 'user:lead-1', roleId: LEAD, stepId: 'lead', attempt: 1 },
  'fs-lead-2': { actorId: 'user:lead-1', roleId: LEAD, stepId: 'lead', attempt: 2 },
  'fs-c1': { actorId: 'user:dm-1', roleId: DM, stepId: 'contribute-1', attempt: 1 },
  'fs-int': { actorId: 'user:int-1', roleId: INT, stepId: 'integrate', attempt: 1 },
  'fs-review': { actorId: 'user:qc-1', roleId: QC, stepId: 'review', attempt: 1 },
};
type VerdictMode = 'approve' | 'request_revision' | 'missing' | 'wrong-target' | 'no-actor';
function boundary(mode: VerdictMode) {
  const snapshots = new Map<string, string>();
  const repo: RevisionPlanRepository = {
    createAttempt() {},
    load: (planId) => { const raw = snapshots.get(planId); return raw === undefined ? undefined : deserializeRevisionPlan(raw) ?? undefined; },
    save: (plan) => { snapshots.set(plan.planId, serializeRevisionPlan(plan)); },
    takeover(prev, next) { snapshots.set(prev.planId, serializeRevisionPlan(prev)); snapshots.set(next.planId, serializeRevisionPlan(next)); },
    listAttempts: () => [],
  };
  const allocator = new InMemoryRevisionAllocator({ now: () => NOW });
  let seq = 0;
  const service = createProductionRevisionService({
    store: {} as RevisionProductionStore, now: () => NOW, uuid: () => `b-${++seq}`, repository: repo, allocator,
  });
  const executionActorOf: ExecutionActorResolver = (query) => {
    const fixed = records[query.runId];
    if (fixed === undefined || fixed.roleId !== query.roleId || fixed.stepId !== query.stepId || fixed.attempt !== query.attempt) return null;
    return {
      actorId: fixed.actorId, kind: 'operator', roleId: fixed.roleId, formationId: query.formationId,
      stepId: fixed.stepId, attempt: fixed.attempt, runId: query.runId, tenantId: query.tenantId,
      projectId: query.projectId, regionId: query.regionId, source: 'test:fixed-execution-record',
      authorizationRef: 'exec-grant:grant-1',
    };
  };
  const qcVerdictOf = (query: QcVerdictQuery): QcVerdictEvidence | null => {
    if (mode === 'missing') return null;
    const base = {
      decision: (mode === 'request_revision' ? 'request_revision' : 'approve') as 'approve' | 'request_revision',
      targetRevision: mode === 'wrong-target' ? query.targetRevision + 1 : query.targetRevision,
      targetSha256: query.targetSha256,
      targetReceiptId: query.targetReceiptId,
    };
    // K11：缺 actor 的判词不得通过（actorId 必填且必须等于绑定执行主体）。
    return mode === 'no-actor' ? base as never : { ...base, actorId: query.actorId };
  };
  const wiring = createCollaborationRevisionWiring({
    store: {} as RevisionProductionStore, revisionService: service, executionActorOf, qcVerdictOf,
    env: { COLLAB_REVISION_FLOW: '1' } as NodeJS.ProcessEnv,
    artifactsOf: () => [{ name: artifact.name, digest: artifact.sha256, bytes: artifact.sizeBytes, mediaType: artifact.mediaType, createdAt: NOW }],
  });
  return { service, wiring };
}
const attemptOf = (stepId: string, attempt: number, runId: string, outcome: 'DONE' | 'FAILED' = 'DONE'): FormationStepAttemptRecord => ({
  formationId: FID, stepId, attempt, runId, outcome, claimedAt: NOW, settledAt: NOW,
});
function terminal(h: ReturnType<typeof boundary>, stepId: string, runId: string, attempt = 1, outcome: 'DONE' | 'FAILED' = 'DONE') {
  return h.wiring.onStepRunTerminal({
    formation, run: runOf(runId), attempt: attemptOf(stepId, attempt, runId, outcome), outcome,
    projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN', artifact,
  });
}
function toMaterialized(h: ReturnType<typeof boundary>) {
  h.wiring.ensurePlanForLeadRun({ formation, leadRun: runOf('fs-lead'), projectId: 'proj-1', tenantId: 'org-1', regionId: 'CN' });
  assert.equal(terminal(h, 'lead', 'fs-lead').action, 'DRAFTED');
  assert.equal(terminal(h, 'contribute-1', 'fs-c1').action, 'CONTRIBUTED');
  assert.equal(terminal(h, 'integrate', 'fs-int').action, 'INTEGRATED');
  assert.equal(terminal(h, 'lead', 'fs-lead-2', 2).action, 'MATERIALIZED');
  assert.equal(h.service.getPlan(PLAN).state, 'MATERIALIZED');
}

test('K10 QC 判词边界：DONE+显式退回判词必须退回，缺判词/错 target 拒不签发，技术失败不是业务退回', () => {
  const revise = boundary('request_revision');
  toMaterialized(revise);
  assert.equal(terminal(revise, 'review', 'fs-review').action, 'QC_DECIDED');
  assert.equal(revise.service.getPlan(PLAN).state, 'REVISE', 'SUCCEEDED+退回判词必须退回');
  assert.equal(revise.service.getPlan(PLAN).qcDecisions[0]?.decision, 'request_revision');
  assert.equal(terminal(revise, 'review', 'fs-review').action, 'IGNORED');

  const missing = boundary('missing');
  toMaterialized(missing);
  assert.throws(() => terminal(missing, 'review', 'fs-review'), isCode('COLLAB_QC_VERDICT_MISSING'));
  assert.equal(missing.service.getPlan(PLAN).state, 'MATERIALIZED');
  assert.equal(missing.service.getPlan(PLAN).qcDecisions.length, 0, '缺判词绝不批准/退回');

  const wrong = boundary('wrong-target');
  toMaterialized(wrong);
  assert.throws(() => terminal(wrong, 'review', 'fs-review'), isCode('COLLAB_QC_VERDICT_INVALID'));
  assert.equal(wrong.service.getPlan(PLAN).state, 'MATERIALIZED');
  assert.equal(wrong.service.getPlan(PLAN).qcDecisions.length, 0);

  const techFail = boundary('approve');
  toMaterialized(techFail);
  // K11/CR03：技术失败不算业务退回，也不得静默 IGNORED 后按步骤 FAILED 终结；显式抛出交服务层审计并可恢复重试。
  assert.throws(() => terminal(techFail, 'review', 'fs-review', 1, 'FAILED'), isCode('COLLAB_REVIEW_TECHNICAL_FAILURE'));
  assert.equal(techFail.service.getPlan(PLAN).state, 'MATERIALIZED');
  assert.equal(techFail.service.getPlan(PLAN).qcDecisions.length, 0);

  // K11/CR02：缺 actor 的判词绝不签发/批准/退回。
  const noActor = boundary('no-actor');
  toMaterialized(noActor);
  assert.throws(() => terminal(noActor, 'review', 'fs-review'), isCode('COLLAB_QC_VERDICT_INVALID'));
  assert.equal(noActor.service.getPlan(PLAN).state, 'MATERIALIZED');
  assert.equal(noActor.service.getPlan(PLAN).qcDecisions.length, 0);

  const approve = boundary('approve');
  toMaterialized(approve);
  assert.equal(terminal(approve, 'review', 'fs-review').action, 'QC_DECIDED');
  assert.equal(approve.service.getPlan(PLAN).state, 'APPROVED');
});

test('K12 扣留事务：attempt+step 同事务校验命中，step/attempt 未命中原样回滚；迟到非 RUNNING 不误扣', () => {
  const makePorts = (steps: FormationStepRecord[], attempts: FormationStepAttemptRecord[], opts: { stepMiss?: boolean; settleMiss?: boolean } = {}) => {
    let txCalls = 0;
    const snapshot: FormationSnapshot = {
      formation: {
        formationId: FID, workId: 'work-1', runId: FID, scenarioId: 'dvp.produce', formationKind: 'coauthor',
        planRevision: 1, state: 'ACTIVE', planId: 'plan-1', planVersion: 1, maxConcurrency: 2,
        degradable: '{}', degradations: '[]', resolutions: '[]', cancelRequested: 0, createdAt: NOW, updatedAt: NOW,
      },
      steps,
    };
    const ports = {
      formationGet: (id: string) => (id === FID ? snapshot : undefined),
      formationStepUpdate: (formationId: string, stepId: string, patch: FormationStepPatch) => {
        if (opts.stepMiss === true) return false;
        const step = steps.find((item) => item.stepId === stepId);
        if (step === undefined) return false;
        if (patch.state !== undefined) step.state = patch.state;
        if (patch.activeRunId !== undefined) step.activeRunId = patch.activeRunId ?? undefined;
        step.updatedAt = patch.updatedAt;
        return true;
      },
      formationStepCas: (formationId: string, stepId: string, patch: FormationStepPatch, expected: { state: string; activeRunId?: string; attempts: number }) => {
        const step = steps.find((item) => item.stepId === stepId);
        if (opts.stepMiss === true || step === undefined || step.state !== expected.state
          || step.attempts !== expected.attempts || step.activeRunId !== expected.activeRunId) return false;
        if (patch.state !== undefined) step.state = patch.state;
        if (patch.activeRunId !== undefined) step.activeRunId = patch.activeRunId ?? undefined;
        step.updatedAt = patch.updatedAt;
        return true;
      },
      formationAttemptByRun: (runId: string) => attempts.find((item) => item.runId === runId),
      formationAttemptSettle: (formationId: string, stepId: string, attempt: number, outcome: FormationAttemptOutcome, settledAt: string) => {
        if (opts.settleMiss === true) return false;
        const row = attempts.find((item) => item.stepId === stepId && item.attempt === attempt && item.outcome === null);
        if (row === undefined) return false;
        row.outcome = outcome; row.settledAt = settledAt;
        return true;
      },
      transaction: <T>(run: () => T): T => {
        txCalls += 1;
        const saved = steps.map((step) => ({ ...step }));
        try { return run(); } catch (error) { steps.splice(0, steps.length, ...saved); throw error; }
      },
    };
    return { ports, txCalls: () => txCalls };
  };
  const runningStep = (): FormationStepRecord => ({
    formationId: FID, stepId: 'lead', roleId: LEAD, kind: 'lead', dependsOn: [], position: 0,
    state: 'RUNNING', activeRunId: 'run-x', attempts: 1, updatedAt: NOW,
  });
  const unsettled = (): FormationStepAttemptRecord[] => [{
    formationId: FID, stepId: 'lead', attempt: 1, runId: 'run-x', outcome: null, claimedAt: NOW, settledAt: null,
  }];
  const a = makePorts([runningStep()], unsettled(), { stepMiss: true });
  assert.equal(settleWithheldStepAsUnknown(a.ports as never, 'run-x', NOW), 'ROLLED_BACK', 'CAS 未命中不结算 attempt（回滚）');
  assert.equal(a.ports.formationAttemptByRun('run-x')?.outcome, null, 'attempt 未变（回滚）');
  assert.equal(a.txCalls(), 1, '走注入事务');
  const b = makePorts([runningStep()], unsettled(), { settleMiss: true });
  assert.equal(settleWithheldStepAsUnknown(b.ports as never, 'run-x', NOW), 'ROLLED_BACK', 'attempt 未命中不落 step（回滚）');
  assert.equal(b.ports.formationGet(FID)?.steps[0]?.state, 'RUNNING', 'step 回滚为 RUNNING');
  const c = makePorts([{ ...runningStep(), state: 'FAILED' }], unsettled());
  assert.equal(settleWithheldStepAsUnknown(c.ports as never, 'run-x', NOW), 'LATE_OR_TERMINAL', '非 RUNNING 迟到不误扣');
  assert.equal(c.ports.formationAttemptByRun('run-x')?.outcome, null);
});

test('K10 异常扣留落可恢复 UNKNOWN：保留 activeRunId 占槽不重派；重放幂等，可凭证据解除', () => {
  const steps: FormationStepRecord[] = [{
    formationId: FID, stepId: 'lead', roleId: LEAD, kind: 'lead', dependsOn: [], position: 0,
    state: 'RUNNING', activeRunId: 'run-x', attempts: 1, updatedAt: NOW,
  }];
  const snapshot: FormationSnapshot = {
    formation: {
      formationId: FID, workId: 'work-1', runId: FID, scenarioId: 'dvp.produce', formationKind: 'coauthor',
      planRevision: 1, state: 'ACTIVE', planId: 'plan-1', planVersion: 1, maxConcurrency: 2,
      degradable: '{}', degradations: '[]', resolutions: '[]', cancelRequested: 0, createdAt: NOW, updatedAt: NOW,
    },
    steps,
  };
  const attempts: FormationStepAttemptRecord[] = [{
    formationId: FID, stepId: 'lead', attempt: 1, runId: 'run-x', outcome: null, claimedAt: NOW, settledAt: null,
  }];
  const results = new Map<string, { outcome: 'DONE' | 'FAILED' | 'UNKNOWN'; outputRevision?: number }>();
  const ports: FormationExecutorPorts & CollaborationContinuationPorts = {
    formationInsert: () => {},
    formationGet: (id) => (id === FID ? snapshot : undefined),
    formationStepUpdate: (formationId, stepId, patch: FormationStepPatch) => {
      const step = steps.find((item) => item.stepId === stepId);
      if (step === undefined) return false;
      if (patch.state !== undefined) step.state = patch.state;
      step.updatedAt = patch.updatedAt;
      return true;
    },
    formationStepCas: (formationId, stepId, patch, expected) => {
      const step = steps.find((item) => item.stepId === stepId);
      if (step === undefined || step.state !== expected.state || step.attempts !== expected.attempts
        || step.activeRunId !== expected.activeRunId) return false;
      if (patch.state !== undefined) step.state = patch.state;
      if (patch.activeRunId !== undefined) step.activeRunId = patch.activeRunId ?? undefined;
      step.updatedAt = patch.updatedAt;
      return true;
    },
    formationHandoffAppend: () => {},
    formationAttemptInsert: () => {},
    formationAttemptSettle: (formationId, stepId, attempt, outcome: FormationAttemptOutcome, settledAt) => {
      const row = attempts.find((item) => item.stepId === stepId && item.attempt === attempt && item.outcome === null);
      if (row === undefined) return false;
      row.outcome = outcome; row.settledAt = settledAt;
      return true;
    },
    formationAttemptByRun: (runId) => attempts.find((item) => item.runId === runId),
    scenarioOf: () => undefined,
    createStepRun: () => { throw new Error('不应重派'); },
    dispatchStepRun: async () => { throw new Error('不应重派'); },
    runResultOf: (runId) => results.get(runId),
    now: () => NOW,
  };
  assert.equal(settleWithheldStepAsUnknown(ports, 'run-x', NOW), 'SETTLED_UNKNOWN');
  assert.equal(steps[0]?.state, 'UNKNOWN', '可恢复 UNKNOWN 而非假 RUNNING');
  assert.equal(steps[0]?.activeRunId, 'run-x', '保留占槽');
  assert.equal(attempts[0]?.outcome, 'UNKNOWN');
  assert.equal(attempts[0]?.settledAt, NOW);
  assert.deepEqual(launchReadySteps(ports, FID), [], 'UNKNOWN 不重派');
  assert.equal(settleWithheldStepAsUnknown(ports, 'run-x', NOW), 'LATE_OR_TERMINAL', '重放幂等');
  results.set('run-x', { outcome: 'UNKNOWN' });
  assert.equal(resolveStepUnknown(ports, { runId: 'run-x', disposition: 'FAILED', evidenceRef: 'evidence:k10' }), 'RESOLVED');
  assert.equal(steps[0]?.state, 'FAILED');
});

test('K13 扣留 CAS/事务与受控恢复：CAS 未命中回滚不假报；UNKNOWN 复核只能凭证据 resolve 后恢复', () => {
  const steps: FormationStepRecord[] = [{
    formationId: FID, stepId: 'review', roleId: QC, kind: 'review', dependsOn: [], position: 0,
    state: 'RUNNING', activeRunId: 'run-r', attempts: 1, updatedAt: NOW,
  }];
  const snapshot: FormationSnapshot = {
    formation: {
      formationId: FID, workId: 'work-1', runId: FID, scenarioId: 'dvp.produce', formationKind: 'coauthor',
      planRevision: 1, state: 'ACTIVE', planId: 'plan-1', planVersion: 1, maxConcurrency: 2,
      degradable: '{}', degradations: '[]', resolutions: '[]', cancelRequested: 0, createdAt: NOW, updatedAt: NOW,
    },
    steps,
  };
  const attempts: FormationStepAttemptRecord[] = [{
    formationId: FID, stepId: 'review', attempt: 1, runId: 'run-r', outcome: null, claimedAt: NOW, settledAt: null,
  }];
  let casMiss = false;
  const results = new Map<string, { outcome: 'DONE' | 'FAILED' | 'UNKNOWN'; outputRevision?: number }>();
  const ports: FormationExecutorPorts & CollaborationContinuationPorts = {
    formationInsert: () => {},
    formationGet: (id) => (id === FID ? snapshot : undefined),
    formationStepUpdate: (formationId, stepId, patch) => {
      const step = steps.find((item) => item.stepId === stepId);
      if (step === undefined) return false;
      if (patch.state !== undefined) step.state = patch.state;
      if (patch.activeRunId !== undefined) step.activeRunId = patch.activeRunId ?? undefined;
      step.updatedAt = patch.updatedAt;
      return true;
    },
    formationStepCas: (formationId, stepId, patch, expected) => {
      const step = steps.find((item) => item.stepId === stepId);
      if (casMiss || step === undefined || step.state !== expected.state || step.attempts !== expected.attempts
        || step.activeRunId !== expected.activeRunId) return false;
      if (patch.state !== undefined) step.state = patch.state;
      if (patch.activeRunId !== undefined) step.activeRunId = patch.activeRunId ?? undefined;
      step.updatedAt = patch.updatedAt;
      return true;
    },
    formationHandoffAppend: () => {},
    formationAttemptInsert: () => {},
    formationAttemptSettle: (formationId, stepId, attempt, outcome, settledAt) => {
      const row = attempts.find((item) => item.stepId === stepId && item.attempt === attempt && item.outcome === null);
      if (row === undefined) return false;
      row.outcome = outcome; row.settledAt = settledAt;
      return true;
    },
    formationAttemptByRun: (runId) => attempts.find((item) => item.runId === runId),
    scenarioOf: () => undefined,
    createStepRun: () => { throw new Error('UNKNOWN 不应重派'); },
    dispatchStepRun: async () => { throw new Error('UNKNOWN 不应重派'); },
    runResultOf: (runId) => results.get(runId),
    now: () => NOW,
  };
  // CAS 未命中（并发已改）→ 明确 ROLLED_BACK，不落 attempt、step 保持 RUNNING，不与迟到混淆。
  casMiss = true;
  assert.equal(settleWithheldStepAsUnknown(ports, 'run-r', NOW), 'ROLLED_BACK');
  assert.equal(steps[0]?.state, 'RUNNING');
  assert.equal(attempts[0]?.outcome, null);
  casMiss = false;
  assert.equal(settleWithheldStepAsUnknown(ports, 'run-r', NOW), 'SETTLED_UNKNOWN');
  assert.equal(steps[0]?.state, 'UNKNOWN');
  assert.equal(attempts[0]?.outcome, 'UNKNOWN');
  // UNKNOWN 占槽不重派；不得自授重开，须显式证据 resolve 后才可按既有守卫恢复。
  assert.deepEqual(launchReadySteps(ports, FID), [], 'UNKNOWN 占槽不重派');
  assert.equal(applyCollaborationContinuation(ports, FID, 'review').reason, 'ALREADY_OPEN', 'UNKNOWN 不得自动重开');
  results.set('run-r', { outcome: 'UNKNOWN' });
  let selfResolved: string;
  try {
    selfResolved = resolveStepUnknown(ports, { runId: 'run-r', disposition: 'DONE', evidenceRef: '' });
  } catch {
    selfResolved = 'THREW';
  }
  assert.notEqual(selfResolved, 'RESOLVED', '无证据不得自授解除');
  assert.equal(steps[0]?.state, 'UNKNOWN');
  assert.equal(resolveStepUnknown(ports, { runId: 'run-r', disposition: 'FAILED', evidenceRef: 'evidence:k13' }), 'RESOLVED');
  assert.equal(steps[0]?.state, 'FAILED');
  assert.equal(applyCollaborationContinuation(ports, FID, 'review').reason, 'OPENED', '受控 resolve 后按既有守卫重开');
  assert.equal(steps[0]?.state, 'PENDING');
});

test('K14 非事务回滚 CAS 防并发覆盖：对刚更新快照 CAS 恢复；冲突不覆盖后继并拒绝；不改用无 CAS 更新', () => {
  const makePorts = (concurrentStep?: 'DONE' | 'CANCELLED') => {
    const steps: FormationStepRecord[] = [{
      formationId: FID, stepId: 'lead', roleId: LEAD, kind: 'lead', dependsOn: [], position: 0,
      state: 'RUNNING', activeRunId: 'run-x', attempts: 1, updatedAt: NOW,
    }];
    const snapshot: FormationSnapshot = {
      formation: {
        formationId: FID, workId: 'work-1', runId: FID, scenarioId: 'dvp.produce', formationKind: 'coauthor',
        planRevision: 1, state: 'ACTIVE', planId: 'plan-1', planVersion: 1, maxConcurrency: 2,
        degradable: '{}', degradations: '[]', resolutions: '[]', cancelRequested: 0, createdAt: NOW, updatedAt: NOW,
      },
      steps,
    };
    const attempts: FormationStepAttemptRecord[] = [{
      formationId: FID, stepId: 'lead', attempt: 1, runId: 'run-x', outcome: null, claimedAt: NOW, settledAt: null,
    }];
    let updateCalls = 0;
    const casExpectations: Array<{ state: string; activeRunId?: string; attempts: number }> = [];
    const ports = {
      formationGet: (id: string) => (id === FID ? snapshot : undefined),
      formationStepUpdate: () => { updateCalls += 1; return false; },
      formationStepCas: (formationId: string, stepId: string, patch: FormationStepPatch, expected: { state: string; activeRunId?: string; attempts: number }) => {
        casExpectations.push({ ...expected });
        const index = steps.findIndex((item) => item.stepId === stepId);
        const step = steps[index];
        if (step === undefined || step.state !== expected.state || step.attempts !== expected.attempts
          || step.activeRunId !== expected.activeRunId) return false;
        steps[index] = {
          ...step,
          ...(patch.state !== undefined ? { state: patch.state } : {}),
          ...(patch.activeRunId !== undefined ? { activeRunId: patch.activeRunId ?? undefined } : {}),
          ...(patch.updatedAt !== undefined ? { updatedAt: patch.updatedAt } : {}),
        };
        return true;
      },
      formationAttemptByRun: (runId: string) => attempts.find((item) => item.runId === runId),
      formationAttemptSettle: (formationId: string, stepId: string, attempt: number, outcome: FormationAttemptOutcome, settledAt: string) => {
        void formationId; void stepId; void attempt; void outcome; void settledAt;
        if (concurrentStep !== undefined) {
          // 并发反例：CAS 更新后、回滚前，后继执行者把同名步骤推进为终态。
          const step = steps[0];
          if (step !== undefined) {
            step.state = concurrentStep;
            step.activeRunId = undefined;
            step.updatedAt = '2026-12-22T00:01:00.000Z';
          }
        }
        return false;
      },
    };
    return { ports, steps, attempts, casExpectations, updateCalls: () => updateCalls };
  };

  const ok = makePorts();
  assert.equal(settleWithheldStepAsUnknown(ok.ports as never, 'run-x', NOW), 'ROLLED_BACK');
  assert.equal(ok.steps[0]?.state, 'RUNNING');
  assert.equal(ok.steps[0]?.activeRunId, 'run-x');
  assert.equal(ok.steps[0]?.attempts, 1);
  assert.equal(ok.steps[0]?.updatedAt, NOW);
  assert.equal(ok.attempts[0]?.outcome, null);
  assert.deepEqual(ok.casExpectations, [
    { state: 'RUNNING', activeRunId: 'run-x', attempts: 1 },
    { state: 'UNKNOWN', activeRunId: 'run-x', attempts: 1 },
  ], '回滚以刚更新的 UNKNOWN 快照为 CAS 期望');
  assert.equal(ok.updateCalls(), 0, '回滚必须走 CAS，不得无 CAS 覆盖');

  const race = makePorts('DONE');
  assert.throws(
    () => settleWithheldStepAsUnknown(race.ports as never, 'run-x', NOW),
    (error: unknown) => error instanceof PlatformError && error.code === 'WITHHELD_SETTLE_ROLLBACK_FAILED',
  );
  assert.equal(race.steps[0]?.state, 'DONE', '冲突时不覆盖后继状态');
  assert.equal(race.steps[0]?.activeRunId, undefined);
  assert.equal(race.attempts[0]?.outcome, null);
  assert.equal(race.updateCalls(), 0);
});
