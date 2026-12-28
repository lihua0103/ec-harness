import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { roleLensRunBindingOf } from '@ec-clinical/platform-knowledge/role-cards';
import { PlatformControlService } from '../src/service.js';
import { executionRoleOf } from '../src/execution-role.js';
import { TrackRecordLedger } from '../src/autonomy/track-record-ledger.js';
import { formationStepRunId } from '../src/formation-executor/step-run-identity.js';
import { SCENARIOS_V1 } from '../src/scenarios/templates.v1.js';
import { planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import type { RunRecord } from '../src/store.js';

const scenarioId = 'dvp.produce';
const scenario = SCENARIOS_V1.find(s => s.id === scenarioId)!;
const plan = planFromScenario({ scenario, planId: 'sample', version: 1 });

test('自动岗位绑定固定到 Run 与基线版本，跨岗、错误版本摘要、镜头内容漂移均不返回', () => {
  const workId = 'study-roles';
  const projectionDigest = 'e'.repeat(64);
  const workBaselineRef = { workId, baselineVersion: 1, projectionDigest };
  const row = {
    work_id: workId, baseline_version: 1, source_run_id: 'source', projection_digest: projectionDigest,
    created_at: '2026-12-01T00:00:00.000Z', edc_declaration: null, baseline_extra: '{}',
  };
  for (const roleId of ['clinical.qc', 'clinical.dm-programmer', 'clinical.dbd']) {
    const binding = roleLensRunBindingOf(roleId, workId, scenarioId)!;
    const run = {
      workId, runId: 'run-' + roleId, createdAt: row.created_at,
      scenario: { id: scenarioId, formation: 'coauthor', match: 'declared' },
      context: { formation: { roleId }, workBaselineRef: { ...workBaselineRef } }, roleLensBinding: binding,
    };
    const service: PlatformControlService = Object.assign(Object.create(PlatformControlService.prototype), {
      runs: { get: () => structuredClone(run) },
      knowledgeConn: () => ({ exec() {}, prepare: () => ({ get: () => row, all: () => [] }) }),
    });
    assert.equal(service.runBaselineBinding(run.runId, roleId)?.bindingRef, binding.bindingDigest);
    assert.throws(() => service.runBaselineBinding(run.runId, 'other'), { code: 'ROLE_BINDING_CROSS_ROLE_DENIED' });
    run.context.workBaselineRef.projectionDigest = 'd'.repeat(64);
    assert.equal(service.runBaselineBinding(run.runId, roleId), undefined);
    run.context.workBaselineRef.projectionDigest = projectionDigest;
    run.roleLensBinding = { ...binding, lens: { ...binding.lens, topics: ['altered'] } };
    assert.equal(service.runBaselineBinding(run.runId, roleId), undefined);
  }
});

test('队形岗位归属和完成幂等。重启后重复回放只计一次，冲突不得换岗', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clinical-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'ledger.json');
  const roleId = 'clinical.dm';
  const run = { context: { formation: { roleId } } } as unknown as RunRecord;
  assert.deepEqual(executionRoleOf(run), { kind: 'bound', roleId });
  assert.deepEqual(executionRoleOf({ ...run, clinicalRoleSelection: { roles: [{ id: 'clinical.qc', version: '1' }] } }), { kind: 'conflict' });
  const fact = { roleId, scenarioId, kind: 'COMPLETED', source: 'CONTROL_PLANE' } as const;
  const first = new TrackRecordLedger(path);
  const next = new TrackRecordLedger(path);
  first.record(fact, 'completed:r1');
  next.record(fact, 'completed:r1');
  assert.equal(new TrackRecordLedger(path).viewOf(roleId, scenarioId)?.metrics.completed, 1);
  assert.throws(() => first.record({ ...fact, roleId: 'clinical.qc' }, 'completed:r1'), /eventConflict/);
  next.record(fact, 'completed:r2');
  assert.equal(first.viewOf(roleId, scenarioId)?.metrics.completed, 2);
});

test('编排建议核对真实尝试、角色、已封存摘要及触发观察，拒绝未完成或未来证据', () => {
  const formationId = 'f1', workId = 'w1';
  const snapshot = {
    formation: { planId: plan.planId, planVersion: plan.version, formationId, workId },
    steps: plan.steps.map(s => ({ ...s, formationId, attempts: 1,
      state: s.stepId === 'lead' ? 'DONE' : s.stepId === 'contribute-1' ? 'RUNNING' : 'PENDING' })),
  };
  const stepId = 'lead';
  const runId = formationStepRunId({ formationId, stepId, attempt: 1 });
  const attempt = { formationId, stepId, attempt: 1, runId, claimedAt: '2025-01-01', settledAt: '2025-01-02', outcome: 'DONE' };
  const asset = { sealedAt: '2025-01-02', digest: 'f'.repeat(64), sealedPath: 'sealed' };
  const service: PlatformControlService = Object.assign(Object.create(PlatformControlService.prototype), {
    policy: { authorize: () => undefined },
    getWork: () => ({ workId }), registeredScenario: () => scenario, usageReports: () => ({ workUsage: () => ({ totals: null }) }),
    store: {
      formationLatestByWork: () => snapshot, orchestrationPlanGet: () => ({ document: JSON.stringify(plan) }),
      formationAttemptByRun: () => attempt, runGet: () => ({ runId, workId, snapshot: { state: 'SUCCEEDED' } }),
      artifacts: () => [asset], audit() {},
    },
  });
  const propose = (overrides = {}) => service.submitOrchestratorProposal(workId, {
    kind: 'consult', stepRef: 'contribute-1', expectedPlanRevision: 1, triggerObservationRef: 'lead-draft',
    rationale: '核对字段', expectedObservation: '映射', evidenceRefs: [asset.digest], target: { consultRoleId: 'clinical.dbd' },
    ...overrides,
  }, { actorId: 'synthetic', kind: 'operator' });
  assert.equal(propose().accepted, true);
  for (const change of [{ stepRef: 'missing' }, { triggerObservationRef: 'future' }, { evidenceRefs: ['lead-draft', 'review-verdict'] }]) {
    assert.throws(() => propose(change), { code: 'PROPOSAL_EVIDENCE_MISSING' });
  }
  asset.sealedAt = '2999-01-01';
  assert.throws(() => propose(), { code: 'PROPOSAL_EVIDENCE_MISSING' });
  attempt.outcome = 'FAILED';
  assert.throws(() => propose({ evidenceRefs: ['lead-draft'] }), { code: 'PROPOSAL_EVIDENCE_MISSING' });
});
