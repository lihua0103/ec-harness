/** 受信供稿证据控制面投影链路直测：纯内存假主机，不落真库、不连服务。
 *  覆盖（PROD02/03，F1→F2 裁决）：同轮完整链路（正）与投影契约白名单字段；真实
 *  formationId 绑定——同 work/plan 换队形 F2 即 DRIFT、合法新轮同队形不误判、缺队形
 *  id 保守拒；供稿角色白名单（默认两岗位）；计划明确未含；跨项目域/缺项目域候选；
 *  主机项目域缺失；计划供稿步映射断裂；跨 Run 回执；异步后授权丢失；计划失效；
 *  受信反查故障不泄漏底层文本；缺权威计划；未启动队形；非 ACTIVE 计划与版本不符。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectWorkContributionEvidence,
  type WorkContributionEvidenceHost, type WorkContributionEvidenceProjection,
  type WorkContributionEvidenceView,
} from '../src/formation-executor/work-contribution-evidence.js';
import type { Formation } from '@ec-clinical/platform-runtime';
import type { FormationSnapshot } from '../src/formation-store.js';
import { toFormationView, formationViewChanges } from '../src/formation-executor/formation-view.js';
import {
  formationStepView,
  type FormationExecutorPorts,
} from '../src/formation-executor/formation-executor.js';

const WORK = 'work.wce-chain';
const PLAN = 'plan.wce-chain';
const SCN = 'scn.wce-chain';
const FORMATION_F1 = 'formation.wce-f1';
const PROJECT = 'proj-wce-01';
const MED_RUN = 'run-wce-med-0001';
const STATS_RUN = 'run-wce-stats-0001';

/** 受信反查回执：PROPOSED、项目域与 sourceEvent.runId 齐全（主机侧按 Run 冻结绑定查出）。 */
const receipt = (runId: string): Record<string, unknown> => ({
  caseId: `case-${runId}`, status: 'PROPOSED', projectId: PROJECT,
  sourceEvent: { eventId: `evt-${runId}`, runId },
});

const step = (stepId: string, roleId: string, overrides: Record<string, unknown> = {}) => ({
  stepId, roleId, kind: 'contribution', state: 'DONE', runId: null, degradedTo: null, ...overrides,
});

const baseView = (formationId: string = FORMATION_F1): WorkContributionEvidenceView => ({
  formationId,
  scenarioId: SCN, planId: PLAN, planVersion: 3,
  steps: [
    step('st-med-feed', 'clinical.medical', { runId: MED_RUN }),
    step('st-stats-feed', 'clinical.stats', { runId: STATS_RUN }),
  ],
});

const basePlan = () => ({
  workId: WORK, planId: PLAN, version: 3, scenarioId: SCN, status: 'ACTIVE',
  steps: [
    { stepId: 'st-med-feed', roleId: 'clinical.medical' },
    { stepId: 'st-stats-feed', roleId: 'clinical.stats' },
  ],
});

const baseHost = (overrides: Partial<WorkContributionEvidenceHost> = {}): WorkContributionEvidenceHost => {
  // readView 与 view 同源：覆盖 view 时重读返回同一视图，异步重核才不误报漂移。
  const view = overrides.view ?? baseView();
  return {
    workId: WORK,
    projectId: PROJECT,
    view,
    planRecord: basePlan(),
    receiptsByRun: async (runId) => ({ ok: true, receipts: [receipt(runId)] }),
    readView: () => view,
    reauthorize: () => {},
    planStillActive: () => true,
    ...overrides,
  };
};

const roleCodes = (result: WorkContributionEvidenceProjection) =>
  result.roles.map((role) => `${role.roleId}=${role.verdict}:${role.code ?? '-'}`);

test('同轮完整链路：双供稿角色有效候选，绑定真实 formationId，投影仅必要状态字段', async () => {
  const result = await projectWorkContributionEvidence(baseHost());
  assert.equal(result.ok, true);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_OK');
  assert.equal(result.workId, WORK);
  assert.equal(result.formationId, FORMATION_F1);
  assert.equal(result.scenarioId, SCN);
  assert.equal(result.planId, PLAN);
  assert.equal(result.planVersion, 3);
  assert.deepEqual(
    Object.keys(result).sort(),
    ['code', 'formationId', 'ok', 'planId', 'planVersion', 'roles', 'scenarioId', 'workId'],
  );
  assert.deepEqual(result.roles.map((role) => Object.keys(role).sort()), [
    ['code', 'roleId', 'verdict'], ['code', 'roleId', 'verdict'],
  ]);
  assert.deepEqual(roleCodes(result), [
    'clinical.medical=CONTRIBUTED:-', 'clinical.stats=CONTRIBUTED:-',
  ]);
  const text = JSON.stringify(result);
  assert.equal(text.includes('candidateReceipts'), false);
  assert.equal(text.includes('stepIds'), false);
  assert.equal(text.includes('reasons'), false);
});

test('合法新轮：重读同一队形的新快照对象不误判漂移', async () => {
  const host = baseHost({ readView: () => baseView() });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, true);
  assert.equal(result.formationId, FORMATION_F1);
});

test('同 work/plan 换队形 F2：身份漂移整体拒（DRIFT），不得以旧 id 掩盖', async () => {
  const host = baseHost({ readView: () => baseView('formation.wce-f2') });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_DRIFT');
});

test('缺队形 id：形状非法保守拒，不得返回成功', async () => {
  const result = await projectWorkContributionEvidence(baseHost({ view: baseView('') }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_INVALID_SHAPE');
});

test('供稿角色白名单：默认两岗位之外的角色不进入输出', async () => {
  const host = baseHost({
    view: {
      ...baseView(),
      steps: [...baseView().steps, step('st-dm-feed', 'clinical.dm', { runId: 'run-wce-dm-0001' })],
    },
    planRecord: {
      ...basePlan(),
      steps: [...basePlan().steps, { stepId: 'st-dm-feed', roleId: 'clinical.dm' }],
    },
    receiptsByRun: async (runId) => ({ ok: true, receipts: [receipt(runId)] }),
  });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, true);
  assert.deepEqual(result.roles.map((role) => role.roleId), ['clinical.medical', 'clinical.stats']);
  assert.equal(JSON.stringify(result).includes('clinical.dm'), false);
});

test('计划明确未含该角色：判未计划不阻断，其余角色照常判定', async () => {
  const host = baseHost({
    view: { ...baseView(), steps: baseView().steps.filter((row) => row.roleId !== 'clinical.stats') },
    planRecord: {
      ...basePlan(),
      steps: basePlan().steps.filter((row) => row.roleId !== 'clinical.stats'),
    },
  });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, true);
  assert.deepEqual(roleCodes(result), [
    'clinical.medical=CONTRIBUTED:-', 'clinical.stats=UNPLANNED:-',
  ]);
});

test('错域候选：projectId 非本项目不算有效候选，保守拒', async () => {
  const host = baseHost({
    receiptsByRun: async (runId) => ({
      ok: true, receipts: [{ ...receipt(runId), projectId: 'proj-wce-other' }],
    }),
  });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE');
});

test('候选缺项目域：无法核对本项目归属一律排除，保守拒', async () => {
  const host = baseHost({
    receiptsByRun: async (runId) => {
      const row = receipt(runId);
      delete row.projectId;
      return { ok: true, receipts: [row] };
    },
  });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE');
});

test('主机项目域缺失（未知 Work→项目绑定）：全部候选排除，不得返回成功', async () => {
  const host = baseHost({ projectId: undefined });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE');
});

test('计划供稿步未落到权威执行步骤行：映射断裂拒', async () => {
  const host = baseHost({
    planRecord: {
      ...basePlan(),
      steps: [...basePlan().steps, { stepId: 'st-ghost', roleId: 'clinical.stats' }],
    },
  });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_STEP_MISSING');
});

test('跨 Run 回执不算本步候选：sourceEvent.runId 不一致即拒', async () => {
  const host = baseHost({
    receiptsByRun: async () => ({ ok: true, receipts: [receipt('run-wce-another-0001')] }),
  });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE');
});

test('异步期间快照漂移：重读不一致整体拒（DRIFT）', async () => {
  const host = baseHost({
    readView: () => ({ ...baseView(), planVersion: 4 }),
  });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_DRIFT');
});

test('异步后工作授权丢失：整体降级保守失败并清空 roles', async () => {
  const host = baseHost({
    reauthorize: () => { throw new Error('principal lost access'); },
  });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_DRIFT');
  assert.deepEqual(result.roles, []);
  assert.equal(JSON.stringify(result).includes('principal lost access'), false);
});

test('异步后计划失效（非 ACTIVE）：整体降级保守失败', async () => {
  const host = baseHost({ planStillActive: () => false });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_DRIFT');
  assert.deepEqual(result.roles, []);
});

test('受信反查故障：固定理由 QUERY_FAILED，不泄漏底层错误文本', async () => {
  const host = baseHost({
    receiptsByRun: async () => { throw new Error('secret-credential-x leaked'); },
  });
  const result = await projectWorkContributionEvidence(host);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_QUERY_FAILED');
  assert.equal(JSON.stringify(result).includes('secret-credential-x'), false);
});

test('缺权威计划：一律拒，不支持零差异例外', async () => {
  const result = await projectWorkContributionEvidence(baseHost({ planRecord: null }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_PLAN_MISSING');
});

test('未启动队形：保守按缺计划拒，绑定键留空、无 roles', async () => {
  const result = await projectWorkContributionEvidence(baseHost({ view: null }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTRIBUTION_EVIDENCE_PLAN_MISSING');
  assert.deepEqual(result.roles, []);
  assert.equal(result.planId, '');
  assert.equal(result.scenarioId, '');
  assert.equal(result.formationId, '');
});

test('非 ACTIVE 计划与版本不符：计划与快照绑定不一致即拒', async () => {
  const superseded = await projectWorkContributionEvidence(
    baseHost({ planRecord: { ...basePlan(), status: 'SUPERSEDED' } }),
  );
  assert.equal(superseded.ok, false);
  assert.equal(superseded.code, 'CONTRIBUTION_EVIDENCE_PLAN_MISMATCH');
  const stale = await projectWorkContributionEvidence(
    baseHost({ planRecord: { ...basePlan(), version: 1 } }),
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'CONTRIBUTION_EVIDENCE_PLAN_MISMATCH');
});

const F1 = 'formation.wce-f1';
const F2 = 'formation.wce-f2';

/** 纯 runtime 队形夹具（仅 toFormationView/toStepView 所需字段）。 */
const runtimeFormation = (): Formation => ({
  scenarioId: SCN, planId: PLAN, planVersion: 3, maxConcurrency: 2,
  degradable: {}, cancelRequested: false,
  steps: [{
    stepId: 'st-med-feed', roleId: 'clinical.medical', kind: 'contribution',
    dependsOn: [], state: 'DONE', attempts: 1,
  }],
  degradations: [], resolutions: [],
} as unknown as Formation);

/** store 快照夹具（toFormation 所读 FormationRecord/FormationStepRecord 字段）。 */
const snapshotOf = (formationId: string): FormationSnapshot => ({
  formation: {
    formationId, workId: WORK, runId: 'run-wce-seed-0001', scenarioId: SCN,
    formationKind: 'primary', planRevision: 3, state: 'ACTIVE',
    planId: PLAN, planVersion: 3, maxConcurrency: 2,
    degradable: '{}', degradations: '[]', resolutions: '[]', cancelRequested: 1,
  },
  steps: [{
    formationId, stepId: 'st-med-feed', roleId: 'clinical.medical', kind: 'contribution',
    dependsOn: [], position: 0, state: 'DONE', attempts: 1,
  }],
} as unknown as FormationSnapshot);

test('POST创建投影与GET按id投影：同一快照透传真实 formationId', () => {
  const created = toFormationView(runtimeFormation(), F1);
  assert.equal(created.formationId, F1);
  const ports: FormationExecutorPorts = {
    formationGet: (id: string) => (id === F1 ? snapshotOf(F1) : undefined),
  } as unknown as FormationExecutorPorts;
  const viewed = formationStepView(ports, F1);
  assert.notEqual(viewed, undefined);
  assert.equal(viewed?.formationId, F1);
  assert.equal(viewed?.scenarioId, SCN);
  assert.equal(viewed?.steps[0]?.stepId, 'st-med-feed');
});

test('切换队形无串拼：按 id 点查各归各快照', () => {
  const ports: FormationExecutorPorts = {
    formationGet: (id: string) => (id === F1 ? snapshotOf(F1) : id === F2 ? snapshotOf(F2) : undefined),
  } as unknown as FormationExecutorPorts;
  const v1 = formationStepView(ports, F1);
  const v2 = formationStepView(ports, F2);
  assert.notEqual(v1, undefined);
  assert.notEqual(v2, undefined);
  assert.equal(v1?.formationId, F1);
  assert.equal(v2?.formationId, F2);
  assert.notEqual(v1?.formationId, v2?.formationId);
});

test('兼容纯 runtime：转换缺省不带 id，不伪造', () => {
  const pure = toFormationView(runtimeFormation());
  assert.equal(pure.formationId, undefined);
});

test('变更字段合同保持：仅 formationId 不同不算队形级变更字段', () => {
  const left = toFormationView(runtimeFormation(), F1);
  const right = toFormationView(runtimeFormation(), F2);
  assert.deepEqual(formationViewChanges(left, right).fields, []);
});
