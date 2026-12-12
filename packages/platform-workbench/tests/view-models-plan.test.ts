import assert from 'node:assert/strict';
import test from 'node:test';
import type { CoverageMatrixFact } from '../src/view-models/coverage-matrix.js';
import { buildCoverageMatrix } from '../src/view-models/coverage-matrix.js';
import type { PlanActivityInput, PlanActivityViewer } from '../src/view-models/plan-activity.js';
import { buildPlanActivityView } from '../src/view-models/plan-activity.js';
import type { ComputeReassignInput, OrchestrationPlanSnapshot } from '../src/view-models/plan-reassign.js';
import { PLAN_REVISION_CONFLICT, STEP_ALREADY_STARTED, STEP_NOT_FOUND, computeReassign } from '../src/view-models/plan-reassign.js';
import type { ProfileFieldInput, SwitchProjectInput } from '../src/view-models/project-profile-panel.js';
import { buildPhaseView, buildProjectProfilePanel, switchProjectView } from '../src/view-models/project-profile-panel.js';
import { translateViewModelString } from '../src/view-models/view-model-strings.js';

test('WB-01: the plan activity view shows goals, plan versions with trigger evidence and separates the two evidence origins', () => {
  const input: PlanActivityInput = {
    workId: 'w-1',
    roleGoals: [
      { roleId: 'drafter', goal: '起草 DVP 第 3 版', projectId: 'p-1' }, { roleId: 'reviewer', goal: '独立复核第 3 版', projectId: 'p-1' },
    ],
    planVersions: [
      { revision: 2, triggerEvidence: 'ALS v3 缺失映射，见 p.12' }, { revision: 3, triggerEvidence: 'ALS v4 补齐映射，见 p.12' },
    ],
    decisionSummary: '映射缺失先保留已证实行，其余走待确认',
    evidence: [
      { name: 'ALS v4 单元格抽取', origin: 'executed-tool-result' }, { name: '建议追加数据库设计师会诊', origin: 'model-suggestion' },
    ],
    knowledgeGaps: ['访视窗口规则缺失'],
    observedResults: ['第 3 版校验通过'],
    changeOrStopReason: 'ALS 新版本触发定向返修',
    artifacts: [{ artifactId: 'dvp', revision: 3, reviewConclusion: '通过' }],
  };
  const view = buildPlanActivityView(input, { role: 'operator' });
  assert.equal(view.workId, 'w-1');
  assert.equal(view.roleGoals.length, 2);
  assert.deepEqual(view.planVersions.map((version) => version.revision), [2, 3]);
  assert.ok(view.planVersions.every((version) => typeof version.triggerEvidence === 'string'));
  assert.equal(view.decisionSummary, '映射缺失先保留已证实行，其余走待确认');
  assert.deepEqual(view.evidence.map((item) => [item.origin, item.key]), [
    ['executed-tool-result', 'plan.activity.origin.executedToolResult'],
    ['model-suggestion', 'plan.activity.origin.modelSuggestion'],
  ]);
  assert.equal(view.changeOrStopReason, 'ALS 新版本触发定向返修');
  assert.deepEqual(view.removedKeys, []);
});

test('WB-01: raw thinking, restricted baselines and other subjects credentials never enter the output', () => {
  const input: PlanActivityInput = {
    workId: 'w-2',
    decisionSummary: '可见摘要',
    rawThinking: ['内部草稿思路'],
    restrictedBaselines: ['基准件原文'],
    otherSubjectCredentials: ['他人凭据'],
  };
  const view = buildPlanActivityView(input, { role: 'producer' });
  assert.deepEqual(view.removedKeys, ['rawThinking', 'restrictedBaselines', 'otherSubjectCredentials']);
  const json = JSON.stringify(view);
  for (const secret of ['内部草稿思路', '基准件原文', '他人凭据']) {
    assert.ok(!json.includes(secret), `red-line content leaked: ${secret}`);
  }
});

test('WB-01: details are trimmed by viewer role and project permissions and listed in removedKeys', () => {
  const input: PlanActivityInput = {
    workId: 'w-3',
    roleGoals: [
      { roleId: 'drafter', goal: '目标一', projectId: 'p-1' }, { roleId: 'reviewer', goal: '目标二', projectId: 'p-2' },
    ],
    artifacts: [
      { artifactId: 'a-1', revision: 1, projectId: 'p-1' }, { artifactId: 'a-2', revision: 1, projectId: 'p-2' },
    ],
  };
  const viewer: PlanActivityViewer = { role: 'drafter', visibleRoles: ['drafter'], visibleProjectIds: ['p-1'] };
  const view = buildPlanActivityView(input, viewer);
  assert.deepEqual(view.roleGoals.map((goal) => goal.roleId), ['drafter']);
  assert.deepEqual(view.artifacts.map((artifact) => artifact.artifactId), ['a-1']);
  assert.deepEqual(view.removedKeys, ['roleGoals.reviewer', 'artifacts.a-2']);
  // 不下发：越权的目标正文不出现在视图报文里（只剩 removedKeys 里的定位键）。
  const json = JSON.stringify(view);
  assert.ok(!json.includes('目标二'), 'trimmed role goal must not be sent in the view payload');
  assert.ok(json.includes('drafter') && json.includes('目标一'), 'permitted goal stays visible');
});

test('WB-01: a targeted self-repair produces a new artifact version reachable from the old one', () => {
  const input: PlanActivityInput = {
    workId: 'w-4',
    artifacts: [
      { artifactId: 'dvp-v3', revision: 3, reviewConclusion: '未通过', supersededBy: 'dvp-v4' }, { artifactId: 'dvp-v4', revision: 4, reviewConclusion: '复核中' },
    ],
  };
  const view = buildPlanActivityView(input, { role: 'operator' });
  const previous = view.artifacts.find((artifact) => artifact.artifactId === 'dvp-v3');
  assert.ok(previous, 'old artifact must exist');
  assert.equal(previous.supersededBy, 'dvp-v4');
  assert.ok(view.artifacts.some((artifact) => artifact.artifactId === previous.supersededBy), 'new version reachable');
});

test('WB-03: coverage matrix shows active/candidate bases, validators and blank cells across the four dimensions', () => {
  const facts: CoverageMatrixFact[] = [
    { pluginId: 'dvp', scenarioFamily: 'form-design', pageSet: 'EC', edcFamily: 'rave', active: 3, candidate: 1, validators: ['form-validator'], denominator: 10 },
    { pluginId: 'dvp', scenarioFamily: 'form-design', pageSet: 'EC', edcFamily: 'any', active: 0, candidate: 0, denominator: 4 },
  ];
  const matrix = buildCoverageMatrix({
    pluginIds: ['dvp'], scenarioFamilies: ['form-design', 'visit-design'], pageSets: ['EC'], edcFamilies: ['rave', 'any'], facts,
  });
  assert.equal(matrix.length, 4);
  const filled = matrix.find((cell) => cell.scenarioFamily === 'form-design' && cell.edcFamily === 'rave');
  assert.ok(filled, 'the fact-backed cell must exist');
  assert.equal(filled.active, 3);
  assert.equal(filled.candidate, 1);
  assert.deepEqual(filled.validators, ['form-validator']);
  assert.equal(filled.blank, false);
  assert.equal(filled.status, 'counted');
  const blankButCounted = matrix.find((cell) => cell.scenarioFamily === 'form-design' && cell.edcFamily === 'any');
  assert.ok(blankButCounted, 'the zero-base cell must exist');
  assert.equal(blankButCounted.blank, true);
  assert.equal(blankButCounted.status, 'counted');
  const missing = matrix.find((cell) => cell.scenarioFamily === 'visit-design' && cell.edcFamily === 'rave');
  assert.ok(missing, 'the fact-less cell must exist');
  assert.equal(missing.blank, true);
  assert.equal(missing.active, 0);
});

test('WB-03: a zero-denominator cell is shown as not-estimable and never counted', () => {
  const facts: CoverageMatrixFact[] = [
    { pluginId: 'dvp', scenarioFamily: 'rule-design', pageSet: 'MR', edcFamily: 'rave', active: 2, candidate: 0, validators: ['rule-validator'], denominator: 0 },
  ];
  const matrix = buildCoverageMatrix({ pluginIds: ['dvp'], scenarioFamilies: ['rule-design'], pageSets: ['MR'], edcFamilies: ['rave'], facts });
  assert.equal(matrix.length, 1);
  assert.equal(matrix[0].denominator, 0);
  assert.equal(matrix[0].status, 'not-estimable');
  assert.equal(matrix[0].blank, false);
  assert.equal(translateViewModelString('zh', 'coverage.matrix.notEstimable').text, '不可估计');
  assert.equal(translateViewModelString('en', 'coverage.matrix.notEstimable').text, 'Not estimable');
});

test('WB-03: the profile panel shows fields with confidence and evidence location; low confidence displays pending confirmation', () => {
  const fields: ProfileFieldInput[] = [
    { kind: 'edc-family-version', value: 'Rave R4', confidence: 0.95, evidenceLocation: 'ALS v4 p.3 B2' },
    { kind: 'phase', value: 'III 期', confidence: 0.4, evidenceLocation: '方案 p.2' },
    { kind: 'study-type', value: '多中心', confidence: 0.9 },
    { kind: 'delivery-language' },
  ];
  const panel = buildProjectProfilePanel({ projectId: 'p-1', fields });
  assert.equal(panel.projectId, 'p-1');
  assert.deepEqual(panel.fields.map((field) => field.status), ['confirmed', 'pending-confirmation', 'confirmed', 'unknown']);
  assert.equal(panel.fields[0].key, 'profile.field.edcFamilyVersion');
  assert.equal(panel.fields[0].evidenceLocation, 'ALS v4 p.3 B2');
  assert.equal(panel.fields[1].statusCopyKey, 'profile.status.pendingConfirmation');
  assert.equal(translateViewModelString('zh', panel.fields[1].statusCopyKey).text, '待确认');
  assert.equal(panel.fields[3].value, null);
  assert.equal(panel.fields[3].statusCopyKey, 'common.unknown');
});

test('PRJ-07: the phase view carries source and location; a missing source stays unknown', () => {
  const known = buildPhaseView({ phase: 'III 期', source: '方案 v2', sourceLocation: 'p.2 §1.2' });
  assert.equal(known.key, 'profile.phase');
  assert.equal(known.phase, 'III 期');
  assert.equal(known.source, '方案 v2');
  assert.equal(known.sourceLocation, 'p.2 §1.2');
  assert.equal(known.known, true);
  const noSource = buildPhaseView({ phase: 'II 期' });
  assert.equal(noSource.known, false);
  assert.equal(noSource.source, null);
  assert.equal(translateViewModelString('en', noSource.key).text, 'Project phase');
});

test('PRJ-07: switching projects keeps every in-flight run bound to its original project', () => {
  const inFlightRuns: SwitchProjectInput['inFlightRuns'] = [
    { runId: 'r-1', projectId: 'p-1' }, { runId: 'r-2', projectId: 'p-2' }, { runId: 'r-3', projectId: 'p-9' },
  ];
  const switched = switchProjectView({ currentProjectId: 'p-1', targetProjectId: 'p-2', inFlightRuns });
  assert.equal(switched.switched, true);
  assert.equal(switched.reason, null);
  assert.equal(switched.reasonCopyKey, null);
  assert.deepEqual(switched.runsKept, inFlightRuns);
  const same = switchProjectView({ currentProjectId: 'p-1', targetProjectId: 'p-1', inFlightRuns });
  assert.equal(same.switched, false);
  assert.equal(same.reason, 'same-project');
  assert.equal(same.reasonCopyKey, 'profile.switch.reason.sameProject');
  assert.deepEqual(same.runsKept, inFlightRuns);
  const missing = switchProjectView({ currentProjectId: 'p-1', targetProjectId: '  ', inFlightRuns });
  assert.equal(missing.switched, false);
  assert.equal(missing.reason, 'target-missing');
  assert.equal(translateViewModelString('zh', 'profile.switch.reason.targetMissing').text, '未指定目标项目');
  assert.deepEqual(missing.runsKept, inFlightRuns);
});

test('WB-04/ORC-02: reassign applies only to not-started steps and reconciles with the audit summary', () => {
  const plan: OrchestrationPlanSnapshot = {
    planId: 'plan-1',
    revision: 4,
    steps: [
      { stepId: 's1', roleId: 'drafter' }, { stepId: 's2', roleId: 'qc' },
      { stepId: 's3', roleId: 'db-designer' }, { stepId: 's4', roleId: 'reviewer' },
    ],
  };
  const input: ComputeReassignInput = {
    plan,
    stepStates: { s3: 'queued', s4: 'running' },
    changes: [{ stepId: 's1', toRoleId: 'writer' }, { stepId: 's2', toRoleId: 'independent-reviewer' }],
    expectedPlanRevision: 4,
  };
  const result = computeReassign(input);
  if (!result.ok) {
    assert.fail(`expected ok:true, got ${result.code}`);
  }
  assert.deepEqual(result.affectedSteps, ['s1', 's2']);
  assert.deepEqual(result.untouchedSteps, ['s3', 's4']);
  assert.equal(result.newPlanRevision, 5);
  assert.equal(result.auditSummary.planId, 'plan-1');
  assert.equal(result.auditSummary.fromRevision, 4);
  assert.equal(result.auditSummary.toRevision, 5);
  assert.deepEqual(result.auditSummary.changes, [
    { stepId: 's1', fromRoleId: 'drafter', toRoleId: 'writer' }, { stepId: 's2', fromRoleId: 'qc', toRoleId: 'independent-reviewer' },
  ]);
  for (const [index, stepId] of result.affectedSteps.entries()) {
    assert.equal(result.auditSummary.changes[index]?.stepId, stepId, 'audit entries must align with affected steps');
  }
});

test('WB-04/ORC-02: a reassign touching a queued or running step is refused and those steps stay untouched', () => {
  const plan: OrchestrationPlanSnapshot = {
    planId: 'plan-2',
    revision: 2,
    steps: [
      { stepId: 's1', roleId: 'drafter' }, { stepId: 's2', roleId: 'qc' }, { stepId: 's3', roleId: 'reviewer' },
    ],
  };
  const queued = computeReassign({ plan, stepStates: { s2: 'queued' }, changes: [{ stepId: 's2', toRoleId: 'writer' }], expectedPlanRevision: 2 });
  assert.equal(queued.ok, false);
  if (!queued.ok) {
    assert.equal(queued.code, STEP_ALREADY_STARTED);
    assert.deepEqual(queued.untouchedSteps, ['s2']);
  }
  const running = computeReassign({
    plan,
    stepStates: { s3: 'running' },
    changes: [{ stepId: 's3', toRoleId: 'writer' }, { stepId: 's1', toRoleId: 'editor' }],
    expectedPlanRevision: 2,
  });
  assert.equal(running.ok, false);
  if (!running.ok) {
    assert.equal(running.code, STEP_ALREADY_STARTED);
    assert.deepEqual(running.untouchedSteps, ['s3']);
  }
});

test('WB-04/ORC-02: a stale expected plan revision conflicts and nothing changes', () => {
  const plan: OrchestrationPlanSnapshot = { planId: 'plan-3', revision: 7, steps: [{ stepId: 's1', roleId: 'drafter' }] };
  const result = computeReassign({ plan, stepStates: {}, changes: [{ stepId: 's1', toRoleId: 'writer' }], expectedPlanRevision: 6 });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, PLAN_REVISION_CONFLICT);
    assert.equal(result.untouchedSteps, undefined);
  }
});

test('WB-04: a change referencing an unknown step is refused as STEP_NOT_FOUND', () => {
  const plan: OrchestrationPlanSnapshot = { planId: 'plan-4', revision: 1, steps: [{ stepId: 's1', roleId: 'drafter' }] };
  const result = computeReassign({ plan, stepStates: {}, changes: [{ stepId: 'ghost', toRoleId: 'writer' }], expectedPlanRevision: 1 });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, STEP_NOT_FOUND);
  }
});

test('WB-04: duplicate changes for one step keep the last target with a single audit entry', () => {
  const plan: OrchestrationPlanSnapshot = {
    planId: 'plan-5',
    revision: 1,
    steps: [{ stepId: 's1', roleId: 'drafter' }, { stepId: 's2', roleId: 'qc' }],
  };
  const result = computeReassign({
    plan,
    stepStates: {},
    changes: [
      { stepId: 's1', toRoleId: 'writer' }, { stepId: 's1', toRoleId: 'editor' }, { stepId: 's2', toRoleId: 'auditor' },
    ],
    expectedPlanRevision: 1,
  });
  if (!result.ok) {
    assert.fail(`expected ok:true, got ${result.code}`);
  }
  assert.deepEqual(result.affectedSteps, ['s1', 's2']);
  assert.equal(result.newPlanRevision, 2);
  assert.deepEqual(result.auditSummary.changes, [
    { stepId: 's1', fromRoleId: 'drafter', toRoleId: 'editor' }, { stepId: 's2', fromRoleId: 'qc', toRoleId: 'auditor' },
  ]);
});

test('I18-01/NFR-10: every new plan/profile/coverage copy key exists in both zh and en', () => {
  const keys: readonly string[] = [
    'plan.activity.origin.modelSuggestion', 'plan.activity.origin.executedToolResult',
    'coverage.matrix.notEstimable', 'profile.status.confirmed', 'profile.status.pendingConfirmation',
    'profile.field.edcFamilyVersion', 'profile.field.studyType', 'profile.field.phase', 'profile.field.design',
    'profile.field.visitStructureSummary', 'profile.field.therapeuticArea', 'profile.field.deliveryLanguage',
    'profile.field.protocolVersion', 'profile.field.alsVersion', 'profile.phase',
    'profile.switch.reason.sameProject', 'profile.switch.reason.targetMissing',
  ];
  for (const key of keys) {
    assert.equal(translateViewModelString('zh', key).fallback, false, `missing zh copy: ${key}`);
    assert.equal(translateViewModelString('en', key).fallback, false, `missing en copy: ${key}`);
  }
});
