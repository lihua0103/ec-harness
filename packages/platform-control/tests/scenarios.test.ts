import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { InputCommit } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import { parseScenario, type Scenario } from '../src/scenarios/scenario-schema.js';
import { SCENARIOS_V1 } from '../src/scenarios/scenarios.v1.js';
import { templateScenario } from '../src/scenarios/templates.v1.js';
import { createScenarioRegistry, createBuiltinScenarioRegistry, loadBuiltinScenarios, type ScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { assertRoleBounds, formationForScenario, FORMATION_IDS } from '../src/scenarios/formations.js';
import { matchScenario, runScenarioOf } from '../src/scenarios/scenario-match.js';
import { runDecisionGate } from '../src/decision-gate.js';

const operator: Principal = { actorId: 'session:scenarios-test', kind: 'operator' };
const errorCode = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 岗位字典：架构 §4.6 合著结构表与四个插件 clinicalRoleRequirements 涉及的岗位 ID。 */
const KNOWN_ROLES = [
  'clinical.dm-programmer', 'clinical.dm', 'clinical.dm-lead', 'clinical.dbd',
  'clinical.stats', 'clinical.medical', 'clinical.qc', 'clinical.pm',
];
const roleExists = (roleId: string) => KNOWN_ROLES.includes(roleId);

const newRegistry = (): ScenarioRegistry => {
  const registry = createScenarioRegistry({ roleExists });
  loadBuiltinScenarios(registry);
  return registry;
};

class CaptureExecutor implements RunExecutor {
  readonly kind = 'capture';
  async dispatch(input: { inputs?: InputCommit[]; launchId?: string; fencingToken?: number }) {
    return { launchId: input.launchId ?? 'launch-scenarios', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-scenarios-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new CaptureExecutor(), undefined, {
    scenarios: newRegistry(),
    roleExists,
  });
  for (const appId of ['ec.dvp', 'ec.listing', 'ec.participants', 'ec.viz']) {
    service.registerApp(draft(appId), operator);
    service.setDefaultRelease(appId, '1.0.0', { expectedRevision: null }, operator);
  }
  return { root, service };
};

const minimalScenario = {
  id: 'unit.produce',
  apps: ['ec.unit'],
  inputArtifacts: ['unit_sheet'],
  deliverables: ['单元交付物'],
  defaultFormation: 'production-qc' as const,
  requiredRoles: ['clinical.dm'],
  allowedRoles: ['clinical.dm', 'clinical.stats'],
  riskLevel: 'standard',
  verification: { status: 'pending' as const },
};

/** 按 ID 取内置场景；不存在直接断言失败（不猜）。 */
const scenarioById = (id: string): Scenario => {
  const scenario = SCENARIOS_V1.find((item) => item.id === id);
  assert.ok(scenario, `builtin scenario ${id} must exist`);
  return scenario;
};

test('scenario parsing rejects missing fields, unknown keys and illegal enums', () => {
  assert.throws(() => parseScenario({ ...minimalScenario, apps: undefined }), errorCode('SCENARIO_INVALID'));
  assert.throws(() => parseScenario({ ...minimalScenario, verification: undefined }), errorCode('SCENARIO_INVALID'));
  assert.throws(() => parseScenario({ ...minimalScenario, surprise: 1 }), errorCode('SCENARIO_INVALID'));
  assert.throws(() => parseScenario({ ...minimalScenario, defaultFormation: 'Not A Formation' }), errorCode('SCENARIO_INVALID'));
  assert.throws(() => parseScenario({ ...minimalScenario, verification: { status: 'verified' } }), errorCode('SCENARIO_INVALID'));
  const parsed = parseScenario(minimalScenario);
  assert.equal(parsed.id, 'unit.produce');
  assert.equal(parsed.verification.status, 'pending');
});

test('formation catalogue is data-driven; policy scenarios use autonomous synthesis, explicit templates keep their shape', () => {
  assert.ok(FORMATION_IDS.length >= 7);
  assert.ok(FORMATION_IDS.some((item) => item.id === 'autonomous'));
  assert.equal(formationForScenario(scenarioById('dvp.produce')), 'autonomous');
  assert.equal(formationForScenario(templateScenario('dvp.produce')!), 'coauthor');
  assert.equal(formationForScenario(templateScenario('dvp.revise')!), 'production-qc');
  assert.equal(formationForScenario(templateScenario('listing.rerun-batch')!), 'single-direct');
});

test('role bounds: unknown, not-allowed, missing-required and degraded-to-lead-only are all refused', () => {
  const dvpProduce = templateScenario('dvp.produce')!;
  const present = ['clinical.dm-programmer', 'clinical.qc', 'clinical.dm'];
  assert.doesNotThrow(() => assertRoleBounds(dvpProduce, present, roleExists));
  assert.throws(() => assertRoleBounds(dvpProduce, ['clinical.ghost'], roleExists), errorCode('SCENARIO_ROLE_UNKNOWN'));
  assert.throws(
    () => assertRoleBounds(dvpProduce, ['clinical.pm'], roleExists),
    errorCode('SCENARIO_ROLE_NOT_ALLOWED'),
  );
  assert.throws(
    () => assertRoleBounds(dvpProduce, ['clinical.qc'], roleExists),
    errorCode('SCENARIO_REQUIRED_ROLE_MISSING'),
  );
  const coauthorOnlyLead: Scenario = {
    ...minimalScenario,
    id: 'unit.coauthor',
    defaultFormation: 'coauthor',
    requiredRoles: ['clinical.dm-programmer'],
    allowedRoles: ['clinical.dm-programmer', 'clinical.dm'],
    coauthorStructure: {
      leadAuthor: { roleId: 'clinical.dm-programmer', section: '总则' },
      contributions: [
        { section: '清理', contributorRoles: ['clinical.dm'], degradable: true },
      ],
    },
  };
  assert.throws(
    () => assertRoleBounds(coauthorOnlyLead, ['clinical.dm-programmer'], roleExists),
    errorCode('SCENARIO_COAUTHOR_DEGRADED'),
  );
  assert.doesNotThrow(() =>
    assertRoleBounds(coauthorOnlyLead, ['clinical.dm-programmer', 'clinical.dm'], roleExists));
});

test('registration: duplicate ids, unverified production and unknown dictionary roles are refused', () => {
  const registry = newRegistry();
  assert.equal(registry.list().length, 12);
  assert.ok(registry.has('dvp.produce'));
  assert.ok(registry.has('dvp.review-board'));
  assert.ok(registry.has('dvp.consult'));
  assert.ok(registry.has('dvp.sparring'));
  assert.doesNotThrow(() => registry.register(minimalScenario, { purpose: 'evaluation' }));
  assert.throws(
    () => registry.register(minimalScenario, { purpose: 'evaluation' }),
    errorCode('SCENARIO_DUPLICATE'),
  );
  assert.throws(
    () => registry.register(
      { ...minimalScenario, id: 'unit.pending' },
      { purpose: 'production' },
    ),
    errorCode('SCENARIO_UNVERIFIED'),
  );
  const verified = {
    ...minimalScenario,
    id: 'unit.verified',
    verification: { status: 'verified' as const, verifiedBy: 'qa-1', verifiedAt: '2026-12-09T00:00:00.000Z' },
  };
  assert.doesNotThrow(() => registry.register(verified, { purpose: 'production' }));
  assert.ok(registry.has('unit.verified'));
  const noQcDictionary = createScenarioRegistry({
    roleExists: (roleId) => roleId !== 'clinical.qc',
  });
  assert.throws(
    () => noQcDictionary.register(templateScenario('dvp.produce')!, { purpose: 'evaluation' }),
    errorCode('SCENARIO_ROLE_UNKNOWN'),
  );
});

test('builtin scenario registry: 首批 12 + knowledge-review + knowledge.curate（evaluation 用途）', () => {
  const builtin = createBuiltinScenarioRegistry();
  assert.equal(builtin.list().length, 14, '12 首批（含 viz.produce）+ knowledge-review + knowledge.curate');
  assert.ok(builtin.has('viz.produce'), 'dm-viz 独立场景 viz.produce 必须登记在默认注册表');
  assert.ok(builtin.has('knowledge-review'));
  assert.ok(builtin.has('knowledge.curate'), 'knowledge.curate 场景必须登记在默认注册表');
  const curation = builtin.get('knowledge.curate');
  assert.deepEqual(curation.apps, ['ec.platform.knowledge-curation']);
  assert.deepEqual(curation.inputArtifacts, []);
  assert.deepEqual(curation.deliverables, ['knowledge.curation.conclusion']);
  assert.equal(curation.defaultFormation, 'single-direct');
  assert.deepEqual(curation.requiredRoles, ['platform.knowledge-engineer']);
  assert.equal(curation.riskLevel, 'standard');
  assert.equal(curation.defaultAutonomy, 'A1');
  assert.equal(curation.verification.status, 'pending');
  assert.match(curation.notes ?? '', /知识库工程师/);
});

test('matching: declared wins, then app+artifact, then app default, then honest no-scenario', () => {
  const registry = newRegistry();
  const declared = matchScenario(registry, {
    appId: 'ec.listing',
    inputArtifactTypes: ['listing_output'],
    declaredScenarioId: 'listing.rerun-batch',
  });
  assert.equal(declared.scenario?.id, 'listing.rerun-batch');
  assert.equal(declared.match, 'declared');
  assert.throws(() => matchScenario(registry, { appId: 'ec.listing', inputArtifactTypes: ['listing_output'] }),
    errorCode('SCENARIO_CLARIFICATION_REQUIRED'));
  const matched = matchScenario(registry, { appId: 'ec.listing', inputArtifactTypes: ['protocol_schedule_table'] });
  assert.equal(matched.scenario?.id, 'listing.produce');
  assert.equal(matched.match, 'matched');
  assert.equal(matched.formation, 'autonomous');
  const fallbackDefault = matchScenario(registry, {
    appId: 'ec.dvp',
    inputArtifactTypes: ['summary_report'],
    appDefaultScenarioId: 'dvp.produce',
  });
  assert.equal(fallbackDefault.scenario?.id, 'dvp.produce');
  assert.equal(fallbackDefault.match, 'default');
  assert.equal(fallbackDefault.annotation, 'SCENARIO_FALLBACK_DEFAULT');
  const noScenario = matchScenario(registry, { appId: 'ec.viz', inputArtifactTypes: [] });
  assert.equal(noScenario.scenario, null);
  assert.equal(noScenario.formation, 'single-direct');
  assert.equal(noScenario.annotation, 'SCENARIO_FALLBACK_APP_DEFAULT');
});

test('every builtin scenario can be referenced by a Run record via createWorkRun', async () => {
  const { root, service } = await setup();
  try {
    const declaredCases: Array<{ appId: string; scenario: string; formation: string }> = [
      { appId: 'ec.dvp', scenario: 'dvp.produce', formation: 'autonomous' },
      { appId: 'ec.dvp', scenario: 'dvp.revise', formation: 'autonomous' },
      { appId: 'ec.listing', scenario: 'listing.produce', formation: 'autonomous' },
      { appId: 'ec.listing', scenario: 'listing.rerun-batch', formation: 'autonomous' },
      { appId: 'ec.participants', scenario: 'participants.produce', formation: 'autonomous' },
    ];
    for (const item of declaredCases) {
      const work = service.createWork(
        { projectId: 'SYN-001', appId: item.appId, appVersion: '1.0.0', title: `场景 ${item.scenario}` },
        operator,
      );
      const run = service.createWorkRun(work.workId, {}, operator, { scenario: item.scenario });
      const fact = runScenarioOf(service.getRun(run.runId, operator));
      assert.ok(fact, `run.scenario must be recorded for ${item.scenario}`);
      assert.equal(fact.id, item.scenario);
      assert.equal(fact.match, 'declared');
      assert.equal(fact.formation, item.formation);
    }
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('AUT-07: the decision gate passes the scenario declared default autonomy to the kernel', () => {
  const audits: number[] = [];
  const ports = {
    policyFor: () => undefined,
    appendAudit: () => audits.push(1),
  };
  const base = {
    action: 'run.create' as const,
    appId: 'ec.listing',
    principal: operator,
    humanApproved: true,
    independentEvidence: true,
    now: '2026-12-12T00:00:00.000Z',
  };
  const declared = runDecisionGate({ ...base, scenarioId: 'listing.rerun-batch' }, ports);
  assert.equal(declared.level, 'A2', '场景声明的 A2 传入内核');
  assert.equal(declared.conservativeDefault, true);
  const conservative = runDecisionGate({ ...base, scenarioId: 'default' }, ports);
  assert.equal(conservative.level, 'A1', '查无场景时回退保守默认 A1');
  assert.equal(audits.length, 2);
});

test('runs fall back to the app default scenario or an honest no-scenario record with annotations', async () => {
  const { root, service } = await setup();
  try {
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'ec.listing', appVersion: '1.0.0', title: '按工件类型匹配' },
      operator,
    );
    assert.throws(() => service.createWorkRun(work.workId, {}, operator, { inputArtifacts: ['listing_output'] }),
      errorCode('SCENARIO_CLARIFICATION_REQUIRED'));
    const run = service.createWorkRun(work.workId, {}, operator, { inputArtifacts: ['protocol_schedule_table'] });
    const fact = runScenarioOf(service.getRun(run.runId, operator));
    assert.ok(fact);
    assert.equal(fact.id, 'listing.produce');
    assert.equal(fact.match, 'matched');
    const fallbackWork = service.createWork(
      { projectId: 'SYN-001', appId: 'ec.viz', appVersion: '1.0.0', title: '无场景应用' },
      operator,
    );
    const fallbackRun = service.createWorkRun(fallbackWork.workId, {}, operator);
    const fallbackFact = runScenarioOf(service.getRun(fallbackRun.runId, operator));
    assert.ok(fallbackFact);
    assert.equal(fallbackFact.id, null);
    assert.equal(fallbackFact.formation, 'single-direct');
    assert.equal(fallbackFact.annotation, 'SCENARIO_FALLBACK_APP_DEFAULT');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('the explicit dvp.produce template still matches the architecture table row by row (template mode only)', () => {
  assert.equal(scenarioById('dvp.produce').planningMode, 'autonomous');
  assert.equal(scenarioById('dvp.produce').coauthorStructure, undefined);
  const structure = templateScenario('dvp.produce')!.coauthorStructure;
  assert.ok(structure);
  assert.equal(structure.leadAuthor.roleId, 'clinical.dm-programmer');
  assert.equal(structure.leadAuthor.section, '文档结构、术语、编号、总则');
  assert.equal(structure.leadAuthor.experience, '核查写法、正例/反例/边界用例');
  const rows = structure.contributions.map((row) => ({
    section: row.section, roles: row.contributorRoles, arbitration: row.arbitrationRole, degradable: row.degradable,
  }));
  assert.deepEqual(rows, [
    { section: '质疑规则、清理流程、外部数据核对', roles: ['clinical.dm'], arbitration: 'clinical.dm-lead', degradable: true },
    { section: '访视与表单结构、字段与单位', roles: ['clinical.dbd'], arbitration: undefined, degradable: true },
    { section: 'EDC 实现写法', roles: ['clinical.dbd'], arbitration: undefined, degradable: true },
    { section: '派生变量与分析相关核查', roles: ['clinical.stats'], arbitration: undefined, degradable: true },
    { section: '医学编码、医学审阅、安全范围', roles: ['clinical.medical'], arbitration: undefined, degradable: true },
  ]);
  assert.equal(structure.independentReview?.roleId, 'clinical.qc');
  assert.equal(structure.independentReview?.experience, 'QC 清单、历史缺陷模式');
});
