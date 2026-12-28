// EDC 构建场景登记（edc.build）：真实 application.json 经平台解析与场景注册表登记、
// 场景目录中文名、合著计划步骤与临床任务预判命中 ec.build。全部合成数据与临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseOrchestrationPlan } from '@ec-clinical/platform-runtime';
import { ApplicationRegistry, type ScenarioAwareDescriptor } from '../src/registry.js';
import type { AppRecord, PlatformStorePort } from '../src/store.js';
import {
  buildAppReleaseDraft,
  directoryDigest,
  pluginIdFrom,
  verificationBundleDigest,
} from '../src/release-manifest.js';
import { SCENARIO_CATALOG_V1, matchScenarioInCatalog } from '../src/scenario-catalog.js';
import { parseScenario } from '../src/scenarios/scenario-schema.js';
import { SCENARIOS_V1 } from '../src/scenarios/templates.v1.js';
import { createBuiltinScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { edcBuildRolesFrom, formationScenarioInput, planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { EDC_ROLE_MIXED, edcStableDigest, resolveEdcBuildRoles } from '../src/scenarios/edc-build-roles.js';
import { reassignPlan, type ReassignPorts } from '../src/formation-executor/plan-reassign.js';
import type { OrchestrationPlanRecord } from '../src/orchestration-plan-store.js';
import { createClinicalIntentService } from '../src/scenarios/clinical-intent.js';
import { frozenRoleContextOf } from '../src/scenarios/frozen-role-runtime.js';

const pluginRoot = fileURLToPath(new URL('../../../plugins/edc-build/', import.meta.url));

/** 只实现 ApplicationRegistry.register 用到的落库端口的合成存储（不连 PG）。 */
const stubStore = (): PlatformStorePort => {
  const apps = new Map<string, AppRecord>();
  return {
    transaction: <T>(action: () => T): T => action(),
    appGet: (appId: string, appVersion?: string) => appVersion === undefined
      ? undefined
      : apps.get(`${appId}@${appVersion}`),
    appInsert: (record: AppRecord) => {
      apps.set(`${record.appId}@${record.appVersion}`, record);
    },
    audit: () => undefined,
  } as unknown as PlatformStorePort;
};

test('application.json 的 defaultScenario 经 ApplicationRegistry 登记并通过场景目录解析', () => {
  const application = JSON.parse(readFileSync(join(pluginRoot, 'application.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));
  const pluginId = pluginIdFrom(manifest, readFileSync(join(pluginRoot, 'cordis.patch.yml'), 'utf8'));
  const artifactDigest = directoryDigest(join(pluginRoot, 'lib'));
  const { draft, versions } = buildAppReleaseDraft({
    application,
    manifest,
    pluginId,
    artifactDigest,
    runtimeBundleDigest: verificationBundleDigest({ appId: application.appId, version: manifest.version, artifactDigest }),
  });
  assert.equal(versions.appId, 'ec.build');
  assert.equal((draft.descriptor as ScenarioAwareDescriptor).defaultScenario, 'edc.build');

  const registry = new ApplicationRegistry(stubStore(), { scenarios: createBuiltinScenarioRegistry() });
  const record = registry.register(draft, 'operator:test');
  assert.equal(record.state, 'ACTIVE');
  assert.equal(record.appId, 'ec.build');
  assert.equal((record.draft.descriptor as ScenarioAwareDescriptor).defaultScenario, 'edc.build');

  const matched = matchScenarioInCatalog(SCENARIO_CATALOG_V1, {
    appId: 'ec.build',
    inputArtifactTypes: [],
    appDefaultScenarioId: 'edc.build',
  });
  assert.equal(matched.match, 'default');
  assert.equal(matched.scenario?.scenarioId, 'edc.build');
  assert.equal(matched.formation, 'autonomous');
});

test('edc.build 场景过封闭解析，目录名称为 EDC 构建', () => {
  const raw = SCENARIOS_V1.find((scenario) => scenario.id === 'edc.build');
  assert.ok(raw, '内置场景 edc.build 必须存在');
  const parsed = parseScenario(raw);
  assert.equal(parsed.id, 'edc.build');
  assert.deepEqual(parsed.apps, ['ec.build']);
  assert.deepEqual(parsed.inputArtifacts, ['protocol_document', 'crf_pdf', 'crf_matrix', 'als_workbook']);
  assert.deepEqual(parsed.deliverables, ['EDC 构建草稿（ALS）', '库设计对照差异', '命名与规范诊断']);
  assert.equal(parsed.defaultFormation, 'coauthor');
  assert.deepEqual(parsed.requiredRoles, ['clinical.dbd', 'clinical.qc']);
  assert.equal(parsed.verification.status, 'pending');
  assert.equal(parsed.coauthorStructure?.leadAuthor.roleId, 'clinical.dbd');
  assert.equal(parsed.coauthorStructure?.contributions.length, 3);
  assert.equal(parsed.coauthorStructure?.independentReview?.roleId, 'clinical.qc');

  const entry = SCENARIO_CATALOG_V1.find((item) => item.scenarioId === 'edc.build');
  assert.ok(entry, '场景目录必须包含 edc.build');
  assert.equal(entry.name, 'EDC 构建');
  assert.equal(entry.defaultFormation, 'autonomous');
  assert.deepEqual(entry.matchCriteria.apps, ['ec.build']);
});

test('edc.build 合著计划步骤为 lead → 3 个 contribute → integrate → review', () => {
  const scenario = parseScenario(SCENARIOS_V1.find((item) => item.id === 'edc.build'));
  const plan = parseOrchestrationPlan(planFromScenario({ scenario, planId: 'plan.edc.build', version: 1 }));
  assert.deepEqual(plan.steps.map((step) => [step.stepId, step.roleId]), [
    ['lead', 'clinical.dbd'],
    ['contribute-1', 'clinical.dm'],
    ['contribute-2', 'clinical.medical'],
    ['contribute-3', 'clinical.stats'],
    ['integrate', 'clinical.dbd'],
    ['review', 'clinical.qc'],
  ]);
  assert.deepEqual(plan.steps[0]?.dependsOn, []);
  assert.deepEqual(plan.steps[1]?.dependsOn, ['lead']);
  assert.deepEqual(plan.steps[2]?.dependsOn, ['lead']);
  assert.deepEqual(plan.steps[3]?.dependsOn, ['lead']);
  assert.deepEqual(plan.steps[4]?.dependsOn, ['contribute-1', 'contribute-2', 'contribute-3']);
  assert.deepEqual(plan.steps[5]?.dependsOn, ['integrate']);
  const scenarioInput = formationScenarioInput(scenario, plan);
  assert.deepEqual(scenarioInput.degradable, {
    'contribute-1': 'clinical.dbd',
    'contribute-2': 'clinical.dbd',
    'contribute-3': 'clinical.dbd',
  });
});

test('clinical-intent 将 ALS、库设计、EDC 构建、CRF Matrix、edc build 命中 ec.build', async () => {
  const projectId = 'synthetic-project';
  for (const [text, artifact] of [
    ['帮我把这个方案建成 Rave 库设计 / ALS', 'als_workbook'],
    ['EDC 构建', 'crf_matrix'],
    ['CRF Matrix', 'crf_pdf'],
    ['edc build', 'protocol_document'],
  ] as const) {
    const service = createClinicalIntentService({
      authorize: () => ({
        projectId,
        allowedAppIds: ['ec.build'],
        artifacts: [{ projectId, type: artifact }],
      }),
    });
    const out = await service.predict({ projectId, text });
    assert.equal(out.label, 'edc.build', text);
    assert.equal(out.appId, 'ec.build', text);
    assert.equal(out.source, 'artifacts', text);
    assert.equal(out.reason, 'UNIQUE_MATERIAL', text);
    assert.equal(out.verification, 'pending', text);
    assert.deepEqual(out.roles, ['clinical.dbd', 'clinical.dm', 'clinical.dm-lead', 'clinical.dm-programmer', 'clinical.edc-builder', 'clinical.medical', 'clinical.pm', 'clinical.stats'], text);
    assert.deepEqual(out.independentReview, {
      roleId: 'clinical.qc', mustDifferFromAuthors: true, inScenario: true,
    });
  }
});

/** 公开入口抛错必须是稳定错误码（PlatformError.code 或消息含码）。 */
const throwsCode = (action: () => unknown, code: string): void => {
  assert.throws(action, (error: unknown) => {
    const candidate = error as { code?: unknown; message?: unknown };
    return candidate.code === code || String(candidate.message ?? '').includes(code);
  });
};

const edcBuildRaw = (): Record<string, unknown> =>
  JSON.parse(JSON.stringify(SCENARIOS_V1.find((item) => item.id === 'edc.build')));

/** 真实 parse + JSON 往返，证明纯重建不依赖缓存/内存身份。 */
const roundTripPlan = (plan: ReturnType<typeof planFromScenario>) =>
  parseOrchestrationPlan(JSON.parse(JSON.stringify(plan)));

test('edc.build 计划生成后可用冻结场景+真实计划纯重建伴随件，结果可序列化且深冻结', () => {
  const scenario = parseScenario(SCENARIOS_V1.find((item) => item.id === 'edc.build'));
  const plan = planFromScenario({ scenario, planId: 'plan.edc.build.roles', version: 1 });
  const parsed = roundTripPlan(plan);
  assert.deepEqual(parsed.steps, plan.steps);
  assert.equal('supplyRoles' in plan, false);
  assert.equal('supplyRoles' in parsed, false);
  const frozen = frozenRoleContextOf(plan);
  assert.ok(frozen, '声明供材的计划必须随计划冻结角色上下文');
  assert.equal(frozenRoleContextOf(parsed)?.scenarioId, 'edc.build');
  assert.equal(frozenRoleContextOf(parsed)?.scenarioDigest, edcStableDigest(JSON.parse(JSON.stringify(scenario))));
  assert.deepEqual(frozenRoleContextOf(parsed)?.executionRoles, [
    'clinical.dbd', 'clinical.dm', 'clinical.medical', 'clinical.stats', 'clinical.qc',
  ]);
  assert.deepEqual(plan.steps.map((step) => step.roleId), [
    'clinical.dbd', 'clinical.dm', 'clinical.medical', 'clinical.stats', 'clinical.dbd', 'clinical.qc',
  ]);
  assert.deepEqual(formationScenarioInput(scenario, plan).degradable, {
    'contribute-1': 'clinical.dbd',
    'contribute-2': 'clinical.dbd',
    'contribute-3': 'clinical.dbd',
  });
  const roles = edcBuildRolesFrom(scenario, plan);
  assert.ok(roles, 'edc.build 冻结场景+计划必须可重建伴随件');
  assert.equal(roles.source, 'frozen-plan');
  assert.equal(roles.scenarioId, 'edc.build');
  assert.deepEqual(roles.supplierRoles, ['edc-builder']);
  assert.deepEqual(roles.executionRoles, [
    'clinical.dbd', 'clinical.dm', 'clinical.medical', 'clinical.stats', 'clinical.qc',
  ]);
  assert.ok(!roles.executionRoles.includes('edc-builder'));
  assert.deepEqual(roles.roleBindings, [
    { roleId: 'edc-builder', purpose: 'supply' },
    { roleId: 'clinical.dbd', purpose: 'execute' },
    { roleId: 'clinical.dm', purpose: 'execute' },
    { roleId: 'clinical.medical', purpose: 'execute' },
    { roleId: 'clinical.stats', purpose: 'execute' },
    { roleId: 'clinical.qc', purpose: 'execute' },
  ]);
  assert.equal(roles.planKey.length, 64);
  assert.ok(!(scenario.allowedRoles ?? []).includes('edc-builder'));
  // 深冻结：顶层、数组与绑定行都不可改。
  assert.ok(Object.isFrozen(roles));
  assert.ok(Object.isFrozen(roles.supplierRoles));
  assert.ok(Object.isFrozen(roles.executionRoles));
  assert.ok(Object.isFrozen(roles.roleBindings));
  assert.ok(Object.isFrozen(roles.roleBindings[0]));
  // JSON 往返可完整还原（无 WeakMap/内存身份依赖）。
  assert.deepEqual(JSON.parse(JSON.stringify(roles)), roles);
  // 冻结场景与计划各自 parse + JSON 往返后重建结果逐项一致（同一性键稳定）。
  const frozenScenario = parseScenario(JSON.parse(JSON.stringify(scenario)));
  const rebuilt = edcBuildRolesFrom(frozenScenario, parsed);
  assert.deepEqual(rebuilt, roles);
  // 另一次生成 planKey 不同，不共享缓存。
  const other = planFromScenario({ scenario, planId: 'plan.edc.build.roles', version: 2 });
  assert.notEqual(edcBuildRolesFrom(scenario, other)?.planKey, roles.planKey);
});

test('旧无供材字段场景与历史冻结场景兼容：不重建伴随件、不拿最新场景替历史', () => {
  const { supplyRoles: _omitted, ...withoutSupply } = edcBuildRaw();
  const legacyEdc = parseScenario(withoutSupply);
  assert.equal(legacyEdc.supplyRoles, undefined);
  const legacyEdcPlan = planFromScenario({ scenario: legacyEdc, planId: 'plan.edc.build.legacy', version: 1 });
  // 历史冻结场景（无供材字段）配同一计划仍为 undefined，即使现行 SCENARIOS_V1 已声明供材。
  assert.equal(edcBuildRolesFrom(legacyEdc, legacyEdcPlan), undefined);
  assert.equal(edcBuildRolesFrom(legacyEdc, roundTripPlan(legacyEdcPlan)), undefined);
  assert.equal(roundTripPlan(legacyEdcPlan).steps.length, 6);
  const current = parseScenario(SCENARIOS_V1.find((item) => item.id === 'edc.build'));
  // 历史计划无冻结件：不可用现行场景替历史重建，必须 fail-closed。
  throwsCode(() => edcBuildRolesFrom(current, roundTripPlan(legacyEdcPlan)), EDC_ROLE_MIXED);
  const distill = parseScenario(SCENARIOS_V1.find((item) => item.id === 'dvp.distill'));
  assert.equal(distill.supplyRoles, undefined);
  const distillPlan = planFromScenario({ scenario: distill, planId: 'plan.dvp.distill', version: 1 });
  assert.equal(edcBuildRolesFrom(distill, distillPlan), undefined);
  assert.equal(distillPlan.steps.map((step) => step.roleId).includes('edc-builder'), false);
});

test('冻结件与场景同版才可消费：场景版本指纹变化即 EDC_ROLE_MIXED，篡改计划/冻结件被解析拒绝', () => {
  const scenario = parseScenario(SCENARIOS_V1.find((item) => item.id === 'edc.build'));
  const plan = planFromScenario({ scenario, planId: 'plan.edc.build.frozen', version: 1 });
  const planContext = frozenRoleContextOf(plan);
  assert.ok(planContext);
  assert.equal(planContext.scenarioDigest, edcStableDigest(JSON.parse(JSON.stringify(scenario))));
  const parsed = roundTripPlan(plan);
  assert.deepEqual(frozenRoleContextOf(parsed), planContext);
  assert.ok(edcBuildRolesFrom(scenario, parsed));
  // 场景任何字段变化（含预算）即异版：不允许拿新版场景替历史冻结。
  const drifted = parseScenario({ ...edcBuildRaw(), notes: 'drift' });
  throwsCode(() => edcBuildRolesFrom(drifted, parsed), EDC_ROLE_MIXED);
  const budgetDrifted = parseScenario({
    ...edcBuildRaw(),
    budget: { maxTokensPerStep: 10, maxTotalTokens: 20, maxWallMs: 30 },
  });
  throwsCode(() => edcBuildRolesFrom(budgetDrifted, parsed), EDC_ROLE_MIXED);
  // 篡改计划 budget 或冻结摘要：封闭解析拒绝，不静默。
  const tamperedBudget = JSON.parse(JSON.stringify(parsed));
  tamperedBudget.budget.maxTokens = 1;
  throwsCode(() => parseOrchestrationPlan(tamperedBudget), 'ORCHESTRATION_PLAN_INVALID');
  const tamperedContext = JSON.parse(JSON.stringify(parsed));
  tamperedContext.frozenRoleContext.bindingDigest = '0'.repeat(64);
  throwsCode(() => parseOrchestrationPlan(tamperedContext), 'ORCHESTRATION_PLAN_INVALID');
  // 历史冻结件不可用现行场景重建：剥离冻结件后即使其它字段全同也拒。
  const stripped = JSON.parse(JSON.stringify(parsed));
  delete stripped.frozenRoleContext;
  throwsCode(() => edcBuildRolesFrom(scenario, parseOrchestrationPlan(stripped)), EDC_ROLE_MIXED);
});

test('edc.build 供材别名 clinical.edc-builder 可声明并分列，仍不进执行角色', () => {
  const scenario = parseScenario({ ...edcBuildRaw(), supplyRoles: ['clinical.edc-builder'] });
  const plan = planFromScenario({ scenario, planId: 'plan.edc.build.alias', version: 1 });
  const roles = edcBuildRolesFrom(scenario, plan);
  assert.ok(roles);
  assert.deepEqual(roles.supplierRoles, ['clinical.edc-builder']);
  assert.ok(!roles.executionRoles.includes('clinical.edc-builder'));
  assert.ok(!roles.executionRoles.includes('edc-builder'));
});

test('登记拒绝非供材别名、空、重复、非法与跨场景（schema 仅 edc.build 且仅别名白名单）', () => {
  const raw = edcBuildRaw();
  throwsCode(() => parseScenario({ ...raw, id: 'dvp.distill', supplyRoles: ['edc-builder'] }), 'SCENARIO_INVALID');
  throwsCode(() => parseScenario({ ...raw, supplyRoles: [] }), 'SCENARIO_INVALID');
  throwsCode(() => parseScenario({ ...raw, supplyRoles: ['edc-builder', 'edc-builder'] }), 'SCENARIO_INVALID');
  throwsCode(() => parseScenario({ ...raw, supplyRoles: ['clinical.qa'] }), 'SCENARIO_INVALID');
  throwsCode(() => parseScenario({ ...raw, supplyRoles: ['edc-builder', 'clinical.qa'] }), 'SCENARIO_INVALID');
  throwsCode(() => parseScenario({ ...raw, supplyRoles: ['edc-builder', 'clinical.dbd'] }), 'SCENARIO_INVALID');
  throwsCode(() => parseScenario({ ...raw, supplyRoles: ['bad role'] }), 'SCENARIO_INVALID');
  throwsCode(() => parseScenario({ ...raw, supplyRoles: [''] }), 'SCENARIO_INVALID');
  throwsCode(() => parseScenario({ ...raw, supplyRoles: ['edc-builder', 42] }), 'SCENARIO_INVALID');
  throwsCode(() => parseScenario({ ...raw, supplyRoles: 'edc-builder' }), 'SCENARIO_INVALID');
});

test('纯重建拒绝场景错配、执行角色混入供材（含别名）与历史外场景声明', () => {
  const scenario = parseScenario(SCENARIOS_V1.find((item) => item.id === 'edc.build'));
  const plan = planFromScenario({ scenario, planId: 'plan.edc.build', version: 1 });
  // 场景错配：edc.build 冻结场景不能校验别的场景计划。
  const distill = parseScenario(SCENARIOS_V1.find((item) => item.id === 'dvp.distill'));
  const distillPlan = planFromScenario({ scenario: distill, planId: 'plan.dvp.distill', version: 1 });
  throwsCode(() => edcBuildRolesFrom(scenario, distillPlan), EDC_ROLE_MIXED);
  throwsCode(() => edcBuildRolesFrom({ ...distill, supplyRoles: ['edc-builder'] }, distillPlan), EDC_ROLE_MIXED);
  // 计划步骤被塞入供材角色（规范 id 或别名）都拒绝。
  const tampered = JSON.parse(JSON.stringify(plan));
  tampered.steps[0].roleId = 'clinical.edc-builder';
  throwsCode(() => parseOrchestrationPlan(tampered), 'ORCHESTRATION_PLAN_INVALID');
  throwsCode(() => edcBuildRolesFrom(scenario, tampered), EDC_ROLE_MIXED);
  const tamperedCanonical = JSON.parse(JSON.stringify(plan));
  tamperedCanonical.steps[0].roleId = 'edc-builder';
  throwsCode(() => parseOrchestrationPlan(tamperedCanonical), 'ORCHESTRATION_PLAN_INVALID');
  throwsCode(() => edcBuildRolesFrom(scenario, tamperedCanonical), EDC_ROLE_MIXED);
  // 冻结声明被绕过登记直塞执行角色也必须被 resolve 拒绝。
  throwsCode(() => edcBuildRolesFrom({ ...scenario, supplyRoles: ['edc-builder', 'clinical.dbd'] }, plan), EDC_ROLE_MIXED);
  throwsCode(() => edcBuildRolesFrom({ ...scenario, supplyRoles: ['clinical.edc-builder', 'clinical.qa'] }, plan), EDC_ROLE_MIXED);
  // 生产 planFromScenario 同函数校验：执行步骤混入供材别名直接失败，不产出计划。
  const coauthor = edcBuildRaw().coauthorStructure as { contributions: Record<string, unknown>[] } & Record<string, unknown>;
  const mixedExecutor = parseScenario({
    ...edcBuildRaw(),
    supplyRoles: ['edc-builder'],
    coauthorStructure: {
      ...coauthor,
      contributions: [
        { ...coauthor.contributions[0], contributorRoles: ['clinical.edc-builder'] },
        ...coauthor.contributions.slice(1),
      ],
    },
  });
  throwsCode(() => planFromScenario({ scenario: mixedExecutor, planId: 'plan.edc.build.mixed', version: 1 }), EDC_ROLE_MIXED);
});

const RESERVED_VARIANTS = [
  'EDC-Builder', 'EDC-BUILDER', 'eDc-BuIlDeR', 'Clinical.Edc-Builder', 'CLINICAL.EDC-BUILDER',
  'edc-builder', 'clinical.edc-builder', ' edc-builder ', 'clinical.edc-builder ',
] as const;

test('resolveEdcBuildRoles：保留名变体按 trim+lowercase 禁入执行，供材仅规范，其他 ID 精确', () => {
  const base = { scenarioId: 'edc.build', supplierRoles: ['edc-builder'], executionRoles: ['clinical.dbd'] };
  assert.ok(resolveEdcBuildRoles({ frozenPlan: base }));
  for (const variant of RESERVED_VARIANTS) {
    throwsCode(() => resolveEdcBuildRoles({
      frozenPlan: { ...base, executionRoles: ['clinical.dbd', variant] },
    }), EDC_ROLE_MIXED);
  }
  const nonCanonicalSupply = RESERVED_VARIANTS.filter((roleId) => roleId !== 'edc-builder' && roleId !== 'clinical.edc-builder');
  for (const variant of nonCanonicalSupply) {
    throwsCode(() => resolveEdcBuildRoles({
      frozenPlan: { ...base, supplierRoles: [variant], executionRoles: ['clinical.dbd'] },
    }), EDC_ROLE_MIXED);
  }
  for (const canonical of ['edc-builder', 'clinical.edc-builder']) {
    assert.deepEqual(resolveEdcBuildRoles({ frozenPlan: { ...base, supplierRoles: [canonical] } }).supplierRoles, [canonical]);
  }
  // 其他 ID 精确：大小写不同不改写、不归一，不当保留名拒绝。
  const exact = resolveEdcBuildRoles({ frozenPlan: { ...base, executionRoles: ['Clinical.DBD', 'clinical.dbd'] } });
  assert.deepEqual(exact.executionRoles, ['Clinical.DBD', 'clinical.dbd']);
});

test('resolveEdcBuildRoles：显式 roleBindings 完全覆盖、无重复无多余且 purpose 正确', () => {
  const base = { scenarioId: 'edc.build', supplierRoles: ['edc-builder'], executionRoles: ['clinical.dbd', 'clinical.qc'] };
  const full = [
    { roleId: 'edc-builder', purpose: 'supply' as const },
    { roleId: 'clinical.dbd', purpose: 'execute' as const },
    { roleId: 'clinical.qc', purpose: 'execute' as const },
  ];
  assert.deepEqual(resolveEdcBuildRoles({ frozenPlan: { ...base, roleBindings: full } }).roleBindings, full);
  // 漏供材 / 漏执行角色
  throwsCode(() => resolveEdcBuildRoles({ frozenPlan: { ...base, roleBindings: full.slice(1) } }), EDC_ROLE_MIXED);
  throwsCode(() => resolveEdcBuildRoles({ frozenPlan: { ...base, roleBindings: full.slice(0, 2) } }), EDC_ROLE_MIXED);
  // 重复绑定
  throwsCode(() => resolveEdcBuildRoles({
    frozenPlan: { ...base, roleBindings: [...full, { roleId: 'clinical.qc', purpose: 'execute' as const }] },
  }), 'EDC_ROLE_PLAN_INVALID');
  // 多余绑定（不在两清单内）
  throwsCode(() => resolveEdcBuildRoles({
    frozenPlan: { ...base, roleBindings: [...full, { roleId: 'clinical.dm', purpose: 'execute' as const }] },
  }), EDC_ROLE_MIXED);
  // purpose 与分列不符
  throwsCode(() => resolveEdcBuildRoles({
    frozenPlan: { ...base, roleBindings: [{ roleId: 'edc-builder', purpose: 'execute' as const }, ...full.slice(1)] },
  }), EDC_ROLE_MIXED);
});

test('schema 供材声明只认规范名：保留名大小写/空白变体 SCENARIO_INVALID', () => {
  const raw = edcBuildRaw();
  for (const variant of RESERVED_VARIANTS) {
    if (variant === 'edc-builder' || variant === 'clinical.edc-builder') continue;
    throwsCode(() => parseScenario({ ...raw, supplyRoles: [variant] }), 'SCENARIO_INVALID');
  }
  for (const canonical of ['edc-builder', 'clinical.edc-builder']) {
    assert.deepEqual(parseScenario({ ...raw, supplyRoles: [canonical] }).supplyRoles, [canonical]);
  }
});

test('冻结计划步骤与改派重绑禁入保留名变体，历史无冻结计划不追溯', () => {
  const scenario = parseScenario(SCENARIOS_V1.find((item) => item.id === 'edc.build'));
  const plan = planFromScenario({ scenario, planId: 'plan.edc.build.rebind', version: 1 });
  for (const variant of RESERVED_VARIANTS) {
    // 计划步骤被塞入变体：封闭解析与冻结校验都拒。
    const tampered = JSON.parse(JSON.stringify(plan));
    tampered.steps[0].roleId = variant;
    throwsCode(() => parseOrchestrationPlan(tampered), 'ORCHESTRATION_PLAN_INVALID');
    throwsCode(() => edcBuildRolesFrom(scenario, tampered), EDC_ROLE_MIXED);
    // 场景贡献者混入变体：schema 先拒的按 SCENARIO_INVALID，过 schema 的不产出冻结计划（EDC_ROLE_MIXED）。
    const coauthor = edcBuildRaw().coauthorStructure as { contributions: Record<string, unknown>[] } & Record<string, unknown>;
    let mixed: ReturnType<typeof parseScenario> | undefined;
    try {
      mixed = parseScenario({
        ...edcBuildRaw(),
        supplyRoles: ['edc-builder'],
        coauthorStructure: {
          ...coauthor,
          contributions: [
            { ...coauthor.contributions[0], contributorRoles: [variant] },
            ...coauthor.contributions.slice(1),
          ],
        },
      });
    } catch (error) {
      assert.equal((error as { code?: unknown }).code, 'SCENARIO_INVALID', variant);
    }
    if (mixed !== undefined) {
      throwsCode(() => planFromScenario({ scenario: mixed, planId: 'plan.edc.build.mixed', version: 1 }), EDC_ROLE_MIXED);
    }
  }
  // 含冻结重绑：改派到保留名变体拒（REASSIGN_INPUT_INVALID），合法改派重绑成功。
  const saved: OrchestrationPlanRecord[] = [];
  const record = {
    workId: 'work-synthetic',
    planId: plan.planId,
    version: plan.version,
    parentVersion: null,
    scenarioId: plan.scenarioId,
    triggerObservationRef: null,
    changeReason: 'test',
    status: 'ACTIVE',
    digest: edcStableDigest(plan),
    document: JSON.stringify(plan),
    createdAt: '2026-01-01T00:00:00.000Z',
  } as unknown as OrchestrationPlanRecord;
  const ports: ReassignPorts = {
    activePlanOf: () => record,
    stepStartedOf: () => false,
    digestOf: (next) => edcStableDigest(JSON.parse(JSON.stringify(next))),
    now: () => '2026-01-01T00:00:00.000Z',
    supersedePlan: () => true,
    saveNewPlan: (next) => { saved.push(next); },
  };
  for (const variant of RESERVED_VARIANTS) {
    const rejected = reassignPlan(ports, {
      workId: 'work-synthetic',
      expectedPlanRevision: 1,
      changes: [{ stepId: 'lead', toRoleId: variant }],
    });
    assert.equal(rejected.ok, false, variant);
    if (!rejected.ok) assert.equal(rejected.code, 'REASSIGN_INPUT_INVALID', variant);
  }
  assert.equal(saved.length, 0);
  const accepted = reassignPlan(ports, {
    workId: 'work-synthetic',
    expectedPlanRevision: 1,
    changes: [{ stepId: 'lead', toRoleId: 'clinical.dm' }],
  });
  assert.equal(accepted.ok, true);
  assert.equal(saved.length, 1);
  const nextPlan = parseOrchestrationPlan(JSON.parse(saved[0].document));
  assert.deepEqual(
    [...new Set(nextPlan.steps.map((step) => step.roleId))].sort(),
    ['clinical.dbd', 'clinical.dm', 'clinical.medical', 'clinical.qc', 'clinical.stats'],
  );
  // 历史无冻结计划不追溯：旧文档无 frozenRoleContext 时不按新规则拒绝重绑。
  const legacy = JSON.parse(JSON.stringify(plan));
  delete legacy.frozenRoleContext;
  const legacyRecord = { ...record, document: JSON.stringify(legacy) } as unknown as OrchestrationPlanRecord;
  const legacyPorts: ReassignPorts = { ...ports, activePlanOf: () => legacyRecord };
  const legacyOutcome = reassignPlan(legacyPorts, {
    workId: 'work-synthetic',
    expectedPlanRevision: 1,
    changes: [{ stepId: 'lead', toRoleId: 'EDC-Builder' }],
  });
  assert.equal(legacyOutcome.ok, true);
});
