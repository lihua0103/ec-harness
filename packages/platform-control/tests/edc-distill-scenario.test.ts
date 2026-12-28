// EDC 构建经验学习场景登记（edc.distill）：场景声明过封闭解析、目录中文名、合著计划步骤与
// 临床任务预判命中 edc.distill。全部纯数据与合成输入，不连真实服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseOrchestrationPlan } from '@ec-clinical/platform-runtime';
import { SCENARIO_CATALOG_V1 } from '../src/scenario-catalog.js';
import { parseScenario } from '../src/scenarios/scenario-schema.js';
import { SCENARIOS_V1 } from '../src/scenarios/templates.v1.js';
import { formationScenarioInput, planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { createClinicalIntentService } from '../src/scenarios/clinical-intent.js';

const rawDistill = () => SCENARIOS_V1.find((scenario) => scenario.id === 'edc.distill');

test('edc.distill 场景过封闭解析且策略字段与 edc.build 对齐', () => {
  const raw = rawDistill();
  assert.ok(raw, '内置场景 edc.distill 必须存在');
  const parsed = parseScenario(raw);
  assert.equal(parsed.id, 'edc.distill');
  assert.deepEqual(parsed.apps, ['ec.build']);
  assert.deepEqual(parsed.inputArtifacts, ['generated_als_draft', 'delivered_als_workbook']);
  assert.deepEqual(parsed.deliverables, ['差异集与归因', '库设计经验候选', '候选清单与独立评审结论']);
  assert.equal(parsed.defaultFormation, 'coauthor');
  assert.deepEqual(parsed.requiredRoles, ['clinical.dbd', 'clinical.qc']);
  assert.deepEqual(parsed.allowedRoles, [
    'clinical.dm-programmer', 'clinical.dm', 'clinical.dm-lead', 'clinical.dbd',
    'clinical.stats', 'clinical.medical', 'clinical.qc',
  ]);
  assert.equal(parsed.riskLevel, 'standard');
  assert.equal(parsed.defaultAutonomy, 'A1');
  assert.equal(parsed.verification.status, 'pending');
  assert.match(parsed.notes ?? '', /evaluation/);
  assert.match(parsed.notes ?? '', /verification pending/);
  const build = parseScenario(SCENARIOS_V1.find((scenario) => scenario.id === 'edc.build'));
  assert.deepEqual(parsed.budget, build.budget);
  assert.deepEqual(parsed.independenceConstraints, build.independenceConstraints);
  assert.deepEqual(parsed.knowledgePolicy, build.knowledgePolicy);
  const structure = parsed.coauthorStructure;
  assert.ok(structure);
  assert.equal(structure.leadAuthor.roleId, 'clinical.dbd');
  assert.equal(structure.leadAuthor.section, '对照归因与库设计经验');
  assert.match(structure.leadAuthor.experience ?? '', /三分账/);
  assert.match(structure.leadAuthor.experience ?? '', /访视 \/ 表单 \/ 字段 \/ 码表 \/ 访视矩阵/);
  assert.deepEqual(structure.contributions.map((row) => [row.section, row.contributorRoles, row.degradable]), [
    ['访视与表单矩阵经验', ['clinical.dm'], true],
    ['命名与派生经验', ['clinical.stats'], true],
    ['医学表单字段经验', ['clinical.medical'], true],
  ]);
  assert.equal(structure.independentReview?.roleId, 'clinical.qc');
  assert.match(structure.independentReview?.experience ?? '', /照抄/);
});

test('场景目录包含 edc.distill 且中文名为 EDC 构建经验学习', () => {
  const entry = SCENARIO_CATALOG_V1.find((item) => item.scenarioId === 'edc.distill');
  assert.ok(entry, '场景目录必须包含 edc.distill');
  assert.equal(entry.name, 'EDC 构建经验学习');
  assert.equal(entry.defaultFormation, 'autonomous');
  assert.deepEqual(entry.matchCriteria.apps, ['ec.build']);
  assert.deepEqual(entry.matchCriteria.inputArtifacts, ['generated_als_draft', 'delivered_als_workbook']);
  assert.equal(entry.status, 'active');
});

test('edc.distill 合著计划步骤为 lead → 3 个 contribute → integrate → review', () => {
  const scenario = parseScenario(rawDistill());
  const plan = parseOrchestrationPlan(planFromScenario({ scenario, planId: 'plan.edc.distill', version: 1 }));
  assert.deepEqual(plan.steps.map((step) => [step.stepId, step.roleId]), [
    ['lead', 'clinical.dbd'],
    ['contribute-1', 'clinical.dm'],
    ['contribute-2', 'clinical.stats'],
    ['contribute-3', 'clinical.medical'],
    ['integrate', 'clinical.dbd'],
    ['review', 'clinical.qc'],
  ]);
  assert.deepEqual(plan.steps[0]?.dependsOn, []);
  for (const index of [1, 2, 3]) {
    assert.deepEqual(plan.steps[index]?.dependsOn, ['lead']);
  }
  assert.deepEqual(plan.steps[4]?.dependsOn, ['contribute-1', 'contribute-2', 'contribute-3']);
  assert.deepEqual(plan.steps[5]?.dependsOn, ['integrate']);
  const scenarioInput = formationScenarioInput(scenario, plan);
  assert.deepEqual(scenarioInput.degradable, {
    'contribute-1': 'clinical.dbd',
    'contribute-2': 'clinical.dbd',
    'contribute-3': 'clinical.dbd',
  });
});

test('clinical-intent 将库设计经验/ALS 对照/表单字段经验沉淀命中 edc.distill 且不抢走生成类任务词', async () => {
  const projectId = 'synthetic-project';
  const distillScope = {
    projectId,
    allowedAppIds: ['ec.build'],
    artifacts: [
      { projectId, type: 'generated_als_draft' },
      { projectId, type: 'delivered_als_workbook' },
    ],
  };
  for (const text of [
    '把 AI 库设计和人工 ALS 对照、沉淀库设计经验',
    'ALS 对照差异归因，沉淀库设计经验',
    '表单字段经验沉淀',
  ]) {
    const service = createClinicalIntentService({ authorize: () => distillScope });
    const out = await service.predict({ projectId, text });
    assert.equal(out.label, 'edc.distill', text);
    assert.equal(out.appId, 'ec.build', text);
    assert.equal(out.source, 'artifacts', text);
    assert.equal(out.reason, 'UNIQUE_MATERIAL', text);
    assert.equal(out.verification, 'pending', text);
    assert.deepEqual(out.roles, ['clinical.dbd', 'clinical.dm', 'clinical.dm-lead', 'clinical.dm-programmer', 'clinical.edc-builder', 'clinical.medical', 'clinical.pm', 'clinical.stats'], text);
    assert.deepEqual(out.independentReview, {
      roleId: 'clinical.qc', mustDifferFromAuthors: true, inScenario: true,
    }, text);
  }

  const generate = createClinicalIntentService({
    authorize: () => ({
      projectId,
      allowedAppIds: ['ec.build'],
      artifacts: [{ projectId, type: 'als_workbook' }, { projectId, type: 'crf_matrix' }],
    }),
  });
  const generated = await generate.predict({ projectId, text: '从零生成 EDC 库设计' });
  assert.equal(generated.label, 'edc.build');
  assert.equal(generated.appId, 'ec.build');
});
