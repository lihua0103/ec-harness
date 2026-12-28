import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONTRIBUTION_EVIDENCE_MISMATCH,
  CONTRIBUTION_EVIDENCE_UNAVAILABLE,
  MEDSTAT_PLANNED_FEED_DEGRADED,
  MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID,
  guardPlannedFeedDegradation,
  judgeFormationContributionEvidence,
} from './contribution-guard.mjs';

const step = (overrides = {}) => ({
  stepId: 'contribute-1',
  roleId: 'clinical.stats',
  kind: 'contribution',
  state: 'DONE',
  degradedTo: null,
  ...overrides,
});

const lead = { stepId: 'lead', roleId: 'clinical.dm-programmer', kind: 'lead', state: 'DONE' };
const review = { stepId: 'review', roleId: 'clinical.qc', kind: 'review', state: 'DONE' };

test('PASS：已计划医学/统计贡献步骤全部 DONE 且无降级记录', () => {
  const view = {
    scenarioId: 'dvp.distill',
    steps: [lead, review, step(), step({ stepId: 'contribute-2', roleId: 'clinical.medical' })],
    degradations: [],
  };
  const verdict = guardPlannedFeedDegradation(view);
  assert.equal(verdict.verdict, 'PASS');
  assert.equal(verdict.code, null);
  assert.deepEqual(verdict.blockedRoles, []);
  assert.deepEqual(verdict.reasons, []);
});

test('PASS：未计划角色不强制——视图无医学/统计步骤行也无降级记录（旧夹具同形状）', () => {
  const view = { scenarioId: 'dvp.distill', steps: [lead, review] };
  const verdict = guardPlannedFeedDegradation(view);
  assert.equal(verdict.verdict, 'PASS');
  assert.deepEqual(verdict.blockedRoles, []);
});

test('BLOCKED：医学贡献步骤 DEGRADED 且补位 degradedTo 指向其他角色不认作原岗完成', () => {
  const view = {
    steps: [lead, review, step({ roleId: 'clinical.medical', state: 'DEGRADED', degradedTo: 'clinical.dm-programmer' })],
    degradations: [],
  };
  const verdict = guardPlannedFeedDegradation(view);
  assert.equal(verdict.verdict, 'BLOCKED');
  assert.equal(verdict.code, MEDSTAT_PLANNED_FEED_DEGRADED);
  assert.deepEqual(verdict.blockedRoles, ['clinical.medical']);
  assert.match(verdict.reasons[0], /clinical\.medical 贡献步骤未完成/);
  assert.match(verdict.reasons[0], /degradedTo=clinical\.dm-programmer/);
  assert.match(verdict.reasons[0], /补位不认作原岗完成/);
});

test('BLOCKED：统计贡献步骤 SKIPPED 同样阻断', () => {
  const view = {
    steps: [lead, review, step({ state: 'SKIPPED' })],
    degradations: [],
  };
  const verdict = guardPlannedFeedDegradation(view);
  assert.equal(verdict.verdict, 'BLOCKED');
  assert.deepEqual(verdict.blockedRoles, ['clinical.stats']);
  assert.equal(verdict.code, MEDSTAT_PLANNED_FEED_DEGRADED);
});

test('BLOCKED：kind 缺失的非 DONE 医学步骤按保守可能是贡献阻断', () => {
  const view = {
    steps: [lead, review, { stepId: 'contribute-3', roleId: 'clinical.medical', state: 'FAILED' }],
    degradations: [],
  };
  const verdict = guardPlannedFeedDegradation(view);
  assert.equal(verdict.verdict, 'BLOCKED');
  assert.deepEqual(verdict.blockedRoles, ['clinical.medical']);
});

test('PASS：显式非 contribution kind 的医学步骤未完成不算贡献', () => {
  const view = {
    steps: [lead, review, step({ roleId: 'clinical.medical', kind: 'consult', state: 'FAILED' })],
    degradations: [],
  };
  const verdict = guardPlannedFeedDegradation(view);
  assert.equal(verdict.verdict, 'PASS');
  assert.deepEqual(verdict.blockedRoles, []);
});

test('BLOCKED：降级记录命中且存在非 DONE 步骤行（双向核一致，步骤方向先行阻断）', () => {
  const view = {
    steps: [lead, review, step({ state: 'DEGRADED', degradedTo: 'escalation:no_contribution' })],
    degradations: [{ stepId: 'contribute-1', fromRoleId: 'clinical.stats', degradedTo: 'escalation:no_contribution', vacancyNoted: true }],
  };
  const verdict = guardPlannedFeedDegradation(view);
  assert.equal(verdict.verdict, 'BLOCKED');
  assert.deepEqual(verdict.blockedRoles, ['clinical.stats']);
  assert.match(verdict.reasons[0], /贡献步骤未完成/);
});

test('INDETERMINATE：降级记录命中但视图无该角色步骤行（行映射断裂）', () => {
  const view = {
    steps: [lead, review],
    degradations: [{ stepId: 'contribute-9', fromRoleId: 'clinical.stats', degradedTo: 'escalation:timeout', vacancyNoted: false }],
  };
  const verdict = guardPlannedFeedDegradation(view);
  assert.equal(verdict.verdict, 'INDETERMINATE');
  assert.equal(verdict.code, MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID);
  assert.deepEqual(verdict.blockedRoles, ['clinical.stats']);
  assert.match(verdict.reasons[0], /行映射断裂/);
});

test('INDETERMINATE：降级记录与全 DONE 步骤行矛盾，保守待裁', () => {
  const view = {
    steps: [lead, review, step()],
    degradations: [{ stepId: 'contribute-1', fromRoleId: 'clinical.stats', degradedTo: 'escalation:no_contribution', vacancyNoted: true }],
  };
  const verdict = guardPlannedFeedDegradation(view);
  assert.equal(verdict.verdict, 'INDETERMINATE');
  assert.equal(verdict.code, MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID);
  assert.match(verdict.reasons[0], /矛盾/);
});

test('INDETERMINATE：证据形状非法（view 非对象/steps 缺失/降级项缺 fromRoleId/步骤缺 state）', () => {
  assert.equal(guardPlannedFeedDegradation(null).code, MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID);
  assert.equal(guardPlannedFeedDegradation({ degradations: [] }).code, MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID);
  assert.equal(guardPlannedFeedDegradation({ steps: [lead], degradations: 'no' }).code, MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID);
  assert.equal(guardPlannedFeedDegradation({ steps: [lead], degradations: [{ degradedTo: 'x' }] }).code, MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID);
  assert.equal(guardPlannedFeedDegradation({ steps: [{ stepId: 's', roleId: 'clinical.stats', kind: 'contribution' }], degradations: [] }).code, MEDSTAT_PLANNED_FEED_EVIDENCE_INVALID);
});

test('BLOCKED：两角色同时未完成时 blockedRoles 齐全且逐角色给出原因', () => {
  const view = {
    steps: [lead, review,
      step({ stepId: 'contribute-m', roleId: 'clinical.medical', state: 'CANCELLED' }),
      step({ stepId: 'contribute-s', state: 'DEGRADED', degradedTo: 'clinical.dm' })],
    degradations: [],
  };
  const verdict = guardPlannedFeedDegradation(view);
  assert.equal(verdict.verdict, 'BLOCKED');
  assert.deepEqual(verdict.blockedRoles, ['clinical.medical', 'clinical.stats']);
  assert.equal(verdict.reasons.length, 2);
});

const evidenceView = () => ({ formationId: 'formation-1', scenarioId: 'dvp.distill', planId: 'plan-round', planVersion: 3, steps: [] });

const evidenceBody = (overrides = {}) => ({
  workId: 'work-1',
  formationId: 'formation-1',
  scenarioId: 'dvp.distill',
  planId: 'plan-round',
  planVersion: 3,
  ok: true,
  code: 'CONTRIBUTION_EVIDENCE_OK',
  roles: [
    { roleId: 'clinical.medical', verdict: 'CONTRIBUTED', code: null },
    { roleId: 'clinical.stats', verdict: 'UNPLANNED', code: null },
  ],
  ...overrides,
});

test('KENG-01 PASS：权威响应逐键一致且两角色恰一行 CONTRIBUTED/UNPLANNED', () => {
  const gate = judgeFormationContributionEvidence(
    { status: 200, json: evidenceBody() },
    { workId: 'work-1', view: evidenceView() },
  );
  assert.equal(gate.verdict, 'PASS');
  assert.equal(gate.code, null);
  assert.deepEqual(gate.blockedRoles, []);
});

test('KENG-01 INDETERMINATE：响应缺失/HTTP 500/非对象响应体不得当零差异', () => {
  for (const response of [null, { status: 500, json: null }, { status: 200, json: 'oops' }]) {
    const gate = judgeFormationContributionEvidence(response, { workId: 'work-1', view: evidenceView() });
    assert.equal(gate.verdict, 'INDETERMINATE');
    assert.equal(gate.code, CONTRIBUTION_EVIDENCE_UNAVAILABLE);
  }
});

test('KENG-01 BLOCKED：ok=false 透传服务端固定码并取 BLOCKED 行角色', () => {
  const gate = judgeFormationContributionEvidence(
    { status: 200, json: evidenceBody({
      ok: false,
      code: 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE',
      roles: [
        { roleId: 'clinical.medical', verdict: 'BLOCKED', code: 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE' },
        { roleId: 'clinical.stats', verdict: 'CONTRIBUTED', code: null },
      ],
    }) },
    { workId: 'work-1', view: evidenceView() },
  );
  assert.equal(gate.verdict, 'BLOCKED');
  assert.equal(gate.code, 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE');
  assert.deepEqual(gate.blockedRoles, ['clinical.medical']);
});

test('KENG-01 INDETERMINATE：planVersion 与视图不一致（错轮）即拒', () => {
  const gate = judgeFormationContributionEvidence(
    { status: 200, json: evidenceBody({ planVersion: 4 }) },
    { workId: 'work-1', view: evidenceView() },
  );
  assert.equal(gate.verdict, 'INDETERMINATE');
  assert.equal(gate.code, CONTRIBUTION_EVIDENCE_MISMATCH);
  assert.ok(gate.reasons[0].includes('planVersion'));
});

test('KENG-01 INDETERMINATE：未知角色/重复行/缺计划角色行即拒', () => {
  const base = evidenceBody();
  const unknown = judgeFormationContributionEvidence(
    { status: 200, json: evidenceBody({ roles: [...base.roles, { roleId: 'clinical.other', verdict: 'CONTRIBUTED', code: null }] }) },
    { workId: 'work-1', view: evidenceView() },
  );
  assert.equal(unknown.code, CONTRIBUTION_EVIDENCE_MISMATCH);
  const duplicate = judgeFormationContributionEvidence(
    { status: 200, json: evidenceBody({ roles: [base.roles[0], base.roles[0], base.roles[1]] }) },
    { workId: 'work-1', view: evidenceView() },
  );
  assert.equal(duplicate.code, CONTRIBUTION_EVIDENCE_MISMATCH);
  const missingRow = judgeFormationContributionEvidence(
    { status: 200, json: evidenceBody({ roles: [base.roles[0]] }) },
    { workId: 'work-1', view: evidenceView() },
  );
  assert.equal(missingRow.code, CONTRIBUTION_EVIDENCE_MISMATCH);
});

test('KENG-01 BLOCKED：verdict 非 CONTRIBUTED/UNPLANNED 不可放行，未计划不掩盖缺供', () => {
  const gate = judgeFormationContributionEvidence(
    { status: 200, json: evidenceBody({ roles: [
      { roleId: 'clinical.medical', verdict: 'BLOCKED', code: 'CONTRIBUTION_EVIDENCE_STEP_DEGRADED' },
      { roleId: 'clinical.stats', verdict: 'UNPLANNED', code: null },
    ] }) },
    { workId: 'work-1', view: evidenceView() },
  );
  assert.equal(gate.verdict, 'BLOCKED');
  assert.equal(gate.code, 'CONTRIBUTION_EVIDENCE_STEP_DEGRADED');
  assert.deepEqual(gate.blockedRoles, ['clinical.medical']);
});

test('KENG-01 INDETERMINATE：视图缺 planId/planVersion 键不可核即拒，不猜', () => {
  const gate = judgeFormationContributionEvidence(
    { status: 200, json: evidenceBody() },
    { workId: 'work-1', view: { scenarioId: 'dvp.distill', steps: [] } },
  );
  assert.equal(gate.verdict, 'INDETERMINATE');
  assert.equal(gate.code, CONTRIBUTION_EVIDENCE_MISMATCH);
});
