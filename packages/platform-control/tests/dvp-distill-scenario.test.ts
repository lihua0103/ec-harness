// DVP 经验学习场景登记（dvp.distill）：场景声明过封闭解析、目录中文名、合著计划步骤与
// 临床任务预判命中 dvp.distill。全部纯数据与合成输入，不连真实服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOrchestrationPlan } from '@ec-clinical/platform-runtime';
import { SCENARIO_CATALOG_V1 } from '../src/scenario-catalog.js';
import { parseScenario } from '../src/scenarios/scenario-schema.js';
import { SCENARIOS_V1 } from '../src/scenarios/templates.v1.js';
import { formationScenarioInput, planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { createClinicalIntentService } from '../src/scenarios/clinical-intent.js';

const rawDistill = () => SCENARIOS_V1.find((scenario) => scenario.id === 'dvp.distill');

test('dvp.distill 场景过封闭解析且字段与既有 dvp.produce 对齐', () => {
  const raw = rawDistill();
  assert.ok(raw, '内置场景 dvp.distill 必须存在');
  const parsed = parseScenario(raw);
  assert.equal(parsed.id, 'dvp.distill');
  assert.deepEqual(parsed.apps, ['ec.dvp']);
  assert.deepEqual(parsed.inputArtifacts, ['generated_dvp_workbook', 'delivered_dvp_baseline']);
  assert.deepEqual(parsed.deliverables, ['差异集与归因', '角色经验候选', '候选清单与独立评审结论']);
  assert.equal(parsed.defaultFormation, 'coauthor');
  assert.deepEqual(parsed.requiredRoles, ['clinical.dm-programmer', 'clinical.qc']);
  assert.deepEqual(parsed.allowedRoles, [
    'clinical.dm-programmer', 'clinical.dm', 'clinical.dm-lead', 'clinical.dbd',
    'clinical.stats', 'clinical.medical', 'clinical.qc',
  ]);
  assert.equal(parsed.riskLevel, 'standard');
  assert.equal(parsed.defaultAutonomy, 'A1');
  assert.equal(parsed.verification.status, 'pending');
  assert.match(parsed.notes ?? '', /evaluation/);
  const produce = parseScenario(SCENARIOS_V1.find((scenario) => scenario.id === 'dvp.produce'));
  assert.equal(parsed.budget?.maxTokensPerStep, 300000);
  assert.equal(produce.budget?.maxTokensPerStep, 600000);
  assert.deepEqual(parsed.independenceConstraints, produce.independenceConstraints);
  assert.deepEqual(parsed.knowledgePolicy, produce.knowledgePolicy);
  const structure = parsed.coauthorStructure;
  assert.ok(structure);
  assert.equal(structure.leadAuthor.roleId, 'clinical.dm-programmer');
  assert.equal(structure.leadAuthor.section, '对照归因与规则设计经验');
  assert.match(structure.leadAuthor.experience ?? '', /三分账/);
  assert.deepEqual(structure.contributions.map((row) => [row.section, row.contributorRoles, row.degradable]), [
    ['数据清理与质疑惯例经验', ['clinical.dm'], true],
    ['库结构与字段元数据经验', ['clinical.dbd'], true],
    ['派生规则与访视窗口经验', ['clinical.stats'], true],
    ['医学审查经验', ['clinical.medical'], true],
  ]);
  assert.equal(structure.independentReview?.roleId, 'clinical.qc');
  assert.match(structure.independentReview?.experience ?? '', /照抄/);
});

test('场景目录包含 dvp.distill 且中文名为 DVP 经验学习', () => {
  const entry = SCENARIO_CATALOG_V1.find((item) => item.scenarioId === 'dvp.distill');
  assert.ok(entry, '场景目录必须包含 dvp.distill');
  assert.equal(entry.name, 'DVP 经验学习');
  assert.equal(entry.defaultFormation, 'autonomous');
  assert.deepEqual(entry.matchCriteria.apps, ['ec.dvp']);
  assert.deepEqual(entry.matchCriteria.inputArtifacts, ['generated_dvp_workbook', 'delivered_dvp_baseline']);
  assert.equal(entry.status, 'active');
});

test('dvp.distill 合著计划步骤为 lead → 4 个 contribute → integrate → review', () => {
  const scenario = parseScenario(rawDistill());
  const plan = parseOrchestrationPlan(planFromScenario({ scenario, planId: 'plan.dvp.distill', version: 1 }));
  assert.deepEqual(plan.steps.map((step) => [step.stepId, step.roleId]), [
    ['lead', 'clinical.dm-programmer'],
    ['contribute-1', 'clinical.dm'],
    ['contribute-2', 'clinical.dbd'],
    ['contribute-3', 'clinical.stats'],
    ['contribute-4', 'clinical.medical'],
    ['integrate', 'clinical.dm-programmer'],
    ['review', 'clinical.qc'],
  ]);
  assert.deepEqual(plan.steps[0]?.dependsOn, []);
  for (const index of [1, 2, 3, 4]) {
    assert.deepEqual(plan.steps[index]?.dependsOn, ['lead']);
  }
  assert.deepEqual(plan.steps[5]?.dependsOn, ['contribute-1', 'contribute-2', 'contribute-3', 'contribute-4']);
  assert.deepEqual(plan.steps[6]?.dependsOn, ['integrate']);
  const scenarioInput = formationScenarioInput(scenario, plan);
  assert.deepEqual(scenarioInput.degradable, {
    'contribute-1': 'clinical.dm-programmer',
    'contribute-2': 'clinical.dm-programmer',
    'contribute-3': 'clinical.dm-programmer',
    'contribute-4': 'clinical.dm-programmer',
  });
});

test('clinical-intent 将对照沉淀类输入命中 dvp.distill 且不抢走生成类任务词', async () => {
  const projectId = 'synthetic-project';
  const distill = createClinicalIntentService({
    authorize: () => ({
      projectId,
      allowedAppIds: ['ec.dvp'],
      artifacts: [
        { projectId, type: 'generated_dvp_workbook' },
        { projectId, type: 'delivered_dvp_baseline' },
      ],
    }),
  });
  const out = await distill.predict({ projectId, text: '把这轮生成结果和人工 DVP 对比、沉淀经验' });
  assert.equal(out.label, 'dvp.distill');
  assert.equal(out.appId, 'ec.dvp');
  assert.equal(out.source, 'artifacts');
  assert.equal(out.reason, 'UNIQUE_MATERIAL');
  assert.equal(out.verification, 'pending');
  assert.deepEqual(out.roles, ['clinical.dbd', 'clinical.dm', 'clinical.dm-lead', 'clinical.dm-programmer', 'clinical.edc-builder', 'clinical.medical', 'clinical.pm', 'clinical.stats']);
  assert.deepEqual(out.independentReview, {
    roleId: 'clinical.qc', mustDifferFromAuthors: true, inScenario: true,
  });

  const generate = createClinicalIntentService({
    authorize: () => ({
      projectId,
      allowedAppIds: ['ec.dvp'],
      artifacts: [
        { projectId, type: 'dvp_check_sheet' },
        { projectId, type: 'check_rule_sheet' },
      ],
    }),
    model: async () => ({ label: 'dvp.produce' }),
  });
  const generated = await generate.predict({ projectId, text: '从零编制数据核查计划' });
  assert.equal(generated.label, 'dvp.produce');
  assert.equal(generated.appId, 'ec.dvp');
});
