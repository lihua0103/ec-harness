/** 受信供稿证据判定器直测：纯内存假端口，不落真库、不连服务。
 *  覆盖：双供稿角色同 Run 有效候选（正）；他角色有候选本角色无；过期版本；同名计划错挂
 *  Work；缺权威计划；明确未计划；降级步/带降级记录不改写 DONE；DONE 缺真实 Run；受信
 *  反查故障不泄漏底层文本；跨 Run 回执不算候选；异步期间快照漂移；入参形状非法。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  judgeContributionEvidence, DEFAULT_PLANNED_FEED_ROLES,
  type ContributionEvidenceSnapshot, type ContributionEvidenceAcceptedPlan,
  type ContributionEvidenceReceiptsPort,
} from '../src/formation-executor/contribution-evidence.js';

const PLAN_ID = 'plan-formation.contribution-evidence';
const WORK_ID = 'work.contribution-evidence';
const SCENARIO_ID = 'scn.contribution-evidence';
const MEDICAL_RUN = 'run-medical-0001';
const STATS_RUN = 'run-stats-0001';

const proposedReceipt = (runId: string): unknown => ({
  caseId: `case-${runId}`, status: 'PROPOSED',
  sourceEvent: { eventId: `evt-${runId}`, contributor: 'svc-x', kind: 'run.succeeded', runId },
});

const baseSnapshot = (): ContributionEvidenceSnapshot => ({
  workId: WORK_ID,
  formationId: 'formation.contribution-evidence',
  scenarioId: SCENARIO_ID,
  planId: PLAN_ID,
  planVersion: 3,
  steps: [
    { stepId: 'st-med-feed', roleId: 'clinical.medical', kind: 'contribution', state: 'DONE', runId: MEDICAL_RUN, degradedTo: null },
    { stepId: 'st-stats-feed', roleId: 'clinical.stats', kind: 'contribution', state: 'DONE', runId: STATS_RUN, degradedTo: null },
  ],
});

const basePlan = (): ContributionEvidenceAcceptedPlan => ({
  workId: WORK_ID,
  planId: PLAN_ID,
  version: 3,
  scenarioId: SCENARIO_ID,
  status: 'ACTIVE',
  steps: [
    { stepId: 'st-med-feed', roleId: 'clinical.medical' },
    { stepId: 'st-stats-feed', roleId: 'clinical.stats' },
  ],
});

const okPort: ContributionEvidenceReceiptsPort = async (runId) => ({
  ok: true, receipts: [proposedReceipt(runId)],
});

const request = (overrides: {
  snapshot?: ContributionEvidenceSnapshot;
  acceptedPlan?: ContributionEvidenceAcceptedPlan | null;
  receiptsByRun?: ContributionEvidenceReceiptsPort;
  recheckSnapshot?: () => ContributionEvidenceSnapshot;
  plannedRoles?: readonly string[];
} = {}) => ({
  snapshot: overrides.snapshot ?? baseSnapshot(),
  recheckSnapshot: overrides.recheckSnapshot ?? (() => overrides.snapshot ?? baseSnapshot()),
  acceptedPlan: overrides.acceptedPlan === undefined ? basePlan() : overrides.acceptedPlan,
  plannedRoles: overrides.plannedRoles,
  receiptsByRun: overrides.receiptsByRun ?? okPort,
});

test('双供稿角色同 Run 有效候选：判有效供稿', async () => {
  const result = await judgeContributionEvidence(request());
  assert.equal(result.ok, true);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_OK');
  assert.equal(result.planId, PLAN_ID);
  assert.equal(result.planVersion, 3);
  for (const role of result.roles) {
    assert.equal(role.verdict, 'CONTRIBUTED');
    assert.equal(role.candidateReceipts, 1);
    assert.ok(role.stepIds.length >= 1);
  }
  assert.deepEqual(result.roles.map((role) => role.roleId), ['clinical.medical', 'clinical.stats']);
  assert.equal(DEFAULT_PLANNED_FEED_ROLES.length, 2);
});

test('他角色有候选本角色无：本角色拒且整体不通过', async () => {
  const port: ContributionEvidenceReceiptsPort = async (runId) =>
    runId === MEDICAL_RUN ? { ok: true, receipts: [proposedReceipt(runId)] } : { ok: true, receipts: [] };
  const result = await judgeContributionEvidence(request({ receiptsByRun: port }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE');
  const medical = result.roles.find((role) => role.roleId === 'clinical.medical');
  const stats = result.roles.find((role) => role.roleId === 'clinical.stats');
  assert.equal(medical?.verdict, 'CONTRIBUTED');
  assert.equal(stats?.verdict, 'BLOCKED');
  assert.equal(stats?.code, 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE');
});

test('过期计划版本：计划与快照绑定不一致即拒', async () => {
  const plan = { ...basePlan(), version: 1 };
  const result = await judgeContributionEvidence(request({ acceptedPlan: plan }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_PLAN_MISMATCH');
});

test('同名计划错挂 Work：拒绝且不得判未计划', async () => {
  const plan = { ...basePlan(), workId: 'work.other-same-plan-name' };
  const result = await judgeContributionEvidence(request({ acceptedPlan: plan }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_PLAN_MISMATCH');
});

test('缺权威计划：一律拒，不支持零差异例外', async () => {
  const result = await judgeContributionEvidence(request({ acceptedPlan: null }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_PLAN_MISSING');
  assert.ok(result.reasons.some((reason) => reason.includes('不得按未计划放行')));
});

test('明确未计划：接受计划与队形均无该角色步，不阻断', async () => {
  const snapshot = baseSnapshot();
  const plan = basePlan();
  const result = await judgeContributionEvidence(request({
    snapshot: { ...snapshot, steps: snapshot.steps.filter((step) => step.roleId !== 'clinical.stats') },
    acceptedPlan: { ...plan, steps: plan.steps.filter((step) => step.roleId !== 'clinical.stats') },
  }));
  assert.equal(result.ok, true);
  const stats = result.roles.find((role) => role.roleId === 'clinical.stats');
  const medical = result.roles.find((role) => role.roleId === 'clinical.medical');
  assert.equal(stats?.verdict, 'UNPLANNED');
  assert.equal(stats?.code, null);
  assert.equal(medical?.verdict, 'CONTRIBUTED');
});

test('降级供稿步：不改写 DONE，按降级拒', async () => {
  const snapshot = baseSnapshot();
  const result = await judgeContributionEvidence(request({
    snapshot: {
      ...snapshot,
      steps: snapshot.steps.map((step) =>
        step.roleId === 'clinical.stats' ? { ...step, state: 'DEGRADED', degradedTo: 'clinical.dm-lead' } : step),
    },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_STEP_DEGRADED');
  assert.equal(result.roles.find((role) => role.roleId === 'clinical.stats')?.verdict, 'BLOCKED');
});

test('DONE 但带 degradedTo：仍按降级拒', async () => {
  const snapshot = baseSnapshot();
  const result = await judgeContributionEvidence(request({
    snapshot: {
      ...snapshot,
      steps: snapshot.steps.map((step) =>
        step.roleId === 'clinical.stats' ? { ...step, degradedTo: 'clinical.dm-lead' } : step),
    },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_STEP_DEGRADED');
});

test('DONE 但缺真实 Run 绑定：拒', async () => {
  const snapshot = baseSnapshot();
  const result = await judgeContributionEvidence(request({
    snapshot: {
      ...snapshot,
      steps: snapshot.steps.map((step) =>
        step.roleId === 'clinical.stats' ? { ...step, runId: null } : step),
    },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_RUN_MISSING');
});

test('计划供稿步未落到权威执行步骤行：映射断裂拒', async () => {
  const plan = basePlan();
  const result = await judgeContributionEvidence(request({
    snapshot: { ...baseSnapshot(), steps: baseSnapshot().steps.filter((step) => step.stepId !== 'st-stats-feed') },
    acceptedPlan: plan,
  }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_STEP_MISSING');
});

test('受信反查故障：固定理由，不泄漏底层错误文本', async () => {
  const port: ContributionEvidenceReceiptsPort = async () => {
    throw new Error('secret-patient-x credential leak');
  };
  const result = await judgeContributionEvidence(request({ receiptsByRun: port }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_QUERY_FAILED');
  assert.equal(!JSON.stringify(result).includes('secret-patient-x'), true);
});

test('跨 Run 回执不算本步候选：同 Run 才有效', async () => {
  const port: ContributionEvidenceReceiptsPort = async () => ({
    ok: true, receipts: [proposedReceipt('run-of-another-step')],
  });
  const result = await judgeContributionEvidence(request({ receiptsByRun: port }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE');
});

test('异步期间快照漂移：整体拒（DRIFT）', async () => {
  const drifted = { ...baseSnapshot(), planVersion: 4 };
  const result = await judgeContributionEvidence(request({ recheckSnapshot: () => drifted }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_DRIFT');
});

test('入参形状非法：缺防漂移重读函数即拒', async () => {
  const base = request();
  const result = await judgeContributionEvidence({
    snapshot: base.snapshot,
    recheckSnapshot: undefined as unknown as () => ContributionEvidenceSnapshot,
    acceptedPlan: base.acceptedPlan,
    receiptsByRun: base.receiptsByRun,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_INVALID_SHAPE');
});

test('计划供稿角色无贡献类步骤行（kind 显式非贡献）：拒', async () => {
  const snapshot = baseSnapshot();
  const result = await judgeContributionEvidence(request({
    snapshot: {
      ...snapshot,
      steps: snapshot.steps.map((step) =>
        step.roleId === 'clinical.stats' ? { ...step, kind: 'review' } : step),
    },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_STEP_MISSING');
});

test('非 ACTIVE 计划不视为接受计划：拒', async () => {
  const result = await judgeContributionEvidence(request({
    acceptedPlan: { ...basePlan(), status: 'SUPERSEDED' },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_PLAN_MISMATCH');
});
