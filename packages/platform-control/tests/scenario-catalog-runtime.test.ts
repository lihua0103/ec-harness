// 场景目录运行时接线（SCN-02/03/04/07）：store 初始化幂等 seed 内置目录与队形声明、
// 服务读取面（目录/匹配/声明 get-put）、五场景端到端 Run、同 Work 七个角色 Run。
// 全部合成数据与临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';
import {
  DVP_PRODUCE_COAUTHOR_DECLARATION,
  formationDeclarationGet,
  scenarioCatalogGet,
  scenarioCatalogListActive,
} from '../src/scenario-catalog.js';
import { SCENARIOS_V1 } from '../src/scenarios/scenarios.v1.js';
import { runScenarioOf } from '../src/scenarios/scenario-match.js';
import {
  createScenarioRegistry,
  loadBuiltinScenarios,
  type ScenarioRegistry,
} from '../src/scenarios/scenario-registry.js';
import type { Principal } from '../src/policy.js';
import { draft, withDescriptor } from './helpers.js';

const operator: Principal = { actorId: 'session:scenario-catalog-runtime', kind: 'operator' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const KNOWN_ROLES = [
  'clinical.dm-programmer', 'clinical.dm', 'clinical.dm-lead', 'clinical.dbd',
  'clinical.stats', 'clinical.medical', 'clinical.qc', 'clinical.pm',
];
const roleExists = (roleId: string) => KNOWN_ROLES.includes(roleId);

const scenarioRegistry = (): ScenarioRegistry => {
  const registry = createScenarioRegistry({ roleExists });
  loadBuiltinScenarios(registry);
  return registry;
};

class CaptureExecutor implements RunExecutor {
  readonly kind = 'capture';
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return { launchId: input.launchId ?? 'launch-catalog-runtime', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const probe = (s: PlatformControlService) => s as unknown as { store: PlatformStore };

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
}

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-scenario-catalog-runtime-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new CaptureExecutor(), undefined, {
    scenarios: scenarioRegistry(),
    requireArtifacts: false,
  });
  return { root, service, store: probe(service).store };
};

const teardown = async (ctx: Ctx) => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

const newWork = (service: PlatformControlService, appId: string, title: string) =>
  service.createWork({ projectId: 'SYN-001', appId, appVersion: '1.0.0', title }, operator);

test('store 初始化幂等 seed 内置目录与队形声明；重启不报错不重复不改变登记时间（SCN-02）', async () => {
  const ctx = await setup();
  try {
    const db = ctx.store.db;
    const active = scenarioCatalogListActive(db);
    assert.deepEqual(active.map((row) => row.scenarioId),
      ['dvp.produce', 'dvp.revise', 'listing.produce', 'listing.rerun-batch', 'participants.produce', 'edc.build', 'dvp.distill', 'edc.distill'].sort());
    const createdAtById = new Map(active.map((row) => [row.scenarioId, row.createdAt]));
    const declarationBefore = formationDeclarationGet(db, 'coauthor', 'dvp.produce')!;

    ctx.service.close();
    // 同一路径重开 store：seed 只补缺——登记时间不变、声明不变、行数不增。
    const root = ctx.root;
    const service = new PlatformControlService(join(root, 'control.sqlite'), new CaptureExecutor(), undefined, {
      scenarios: scenarioRegistry(),
      requireArtifacts: false,
    });
    try {
      const again = probe(service).store.db;
      const reloaded = scenarioCatalogListActive(again);
      assert.equal(reloaded.length, 8, '重复启动不得新增目录行');
      for (const row of reloaded) {
        assert.equal(row.createdAt, createdAtById.get(row.scenarioId), `${row.scenarioId} 登记时间应保持首次 seed 值`);
      }
      const declarationAfter = formationDeclarationGet(again, 'coauthor', 'dvp.produce')!;
      assert.equal(declarationAfter.createdAt, declarationBefore.createdAt);
      assert.deepEqual(declarationAfter.coauthorStructure, declarationBefore.coauthorStructure);
    } finally {
      service.close();
    }
  } finally {
    await teardown(ctx);
  }
});

test('dvp.produce 合著声明与架构 §4.6 表逐行一致（SCN-02）', async () => {
  const ctx = await setup();
  try {
    const row = formationDeclarationGet(ctx.store.db, 'coauthor', 'dvp.produce');
    assert.ok(row, 'dvp.produce 合著声明必须已 seed 落库');
    assert.deepEqual(row.coauthorStructure, DVP_PRODUCE_COAUTHOR_DECLARATION);
    const dvp = SCENARIOS_V1.find((scenario) => scenario.id === 'dvp.produce')!;
    assert.equal(row.coauthorStructure!.leadAuthor.roleId, 'clinical.dm-programmer');
    assert.equal(row.coauthorStructure!.leadAuthor.section, '文档结构、术语、编号、总则');
    assert.deepEqual(row.coauthorStructure!.contributions.map((item) => [item.section, item.contributorRoles, item.arbitrationRole]),
      dvp.coauthorStructure!.contributions.map((item) => [item.section, item.contributorRoles, item.arbitrationRole]));
    assert.deepEqual(row.coauthorStructure!.independentReview, { roleId: 'clinical.qc' });
    // 其余四场景各有一份默认队形声明。
    for (const [formationId, scenarioId] of [
      ['production-qc', 'dvp.revise'], ['production-qc', 'listing.produce'],
      ['single-direct', 'listing.rerun-batch'], ['production-qc', 'participants.produce'],
    ] as const) {
      assert.ok(formationDeclarationGet(ctx.store.db, formationId, scenarioId), `${scenarioId} 默认队形声明应已 seed`);
    }
  } finally {
    await teardown(ctx);
  }
});

test('五个场景各登记一条端到端 Run，Run 记录引用其场景 ID（SCN-02）', async () => {
  const ctx = await setup();
  try {
    for (const [appId, defaultScenario] of [
      ['ec.dvp', 'dvp.produce'], ['ec.listing', 'listing.produce'], ['ec.participants', 'participants.produce'],
    ] as const) {
      ctx.service.registerApp(withDescriptor(draft(appId), { defaultScenario }), operator);
      ctx.service.setDefaultRelease(appId, '1.0.0', { expectedRevision: null }, operator);
    }
    const cases = [
      ['ec.dvp', 'dvp.produce', 'coauthor'],
      ['ec.dvp', 'dvp.revise', 'production-qc'],
      ['ec.listing', 'listing.produce', 'production-qc'],
      ['ec.listing', 'listing.rerun-batch', 'single-direct'],
      ['ec.participants', 'participants.produce', 'production-qc'],
    ] as const;
    for (const [appId, scenarioId, formation] of cases) {
      assert.ok(scenarioCatalogGet(ctx.store.db, scenarioId), `${scenarioId} 目录行应已落库`);
      const work = newWork(ctx.service, appId, `端到端 ${scenarioId}`);
      const run = ctx.service.createWorkRun(work.workId, {}, operator, { scenario: scenarioId });
      const fact = runScenarioOf(ctx.service.getRun(run.runId, operator));
      assert.ok(fact, `${scenarioId} 的 Run 必须冻结场景事实`);
      assert.equal(fact.id, scenarioId);
      assert.equal(fact.match, 'declared');
      assert.equal(fact.formation, formation);
    }
  } finally {
    await teardown(ctx);
  }
});

test('库内目录匹配：声明优先、应用 × 工件次之、匹配不上落默认队形并标注（SCN-04）', async () => {
  const ctx = await setup();
  try {
    const declared = ctx.service.matchScenario(
      { appId: 'ec.dvp', inputArtifactTypes: [], declaredScenarioId: 'dvp.produce' }, operator);
    assert.equal(declared.match, 'declared');
    assert.equal(declared.scenario?.scenarioId, 'dvp.produce');
    assert.equal(declared.annotation, undefined);

    assert.throws(() => ctx.service.matchScenario(
      { appId: 'ec.dvp', inputArtifactTypes: ['dvp_check_sheet'] }, operator),
    isPlatformError('SCENARIO_CLARIFICATION_REQUIRED'), 'dvp_check_sheet 命中多个场景必须要求澄清，禁止猜测');

    const matched = ctx.service.matchScenario(
      { appId: 'ec.listing', inputArtifactTypes: ['als_form_visit_matrix'] }, operator);
    assert.equal(matched.match, 'matched');
    assert.equal(matched.scenario?.scenarioId, 'listing.produce');

    const fallbackDefault = ctx.service.matchScenario(
      { appId: 'ec.dvp', inputArtifactTypes: ['unrelated_sheet'], appDefaultScenarioId: 'dvp.produce' }, operator);
    assert.equal(fallbackDefault.match, 'default');
    assert.equal(fallbackDefault.scenario?.scenarioId, 'dvp.produce');
    assert.equal(fallbackDefault.formation, 'coauthor');
    assert.equal(fallbackDefault.annotation, 'SCENARIO_FALLBACK_DEFAULT');

    const fallbackApp = ctx.service.matchScenario(
      { appId: 'ec.unknown', inputArtifactTypes: [] }, operator);
    assert.equal(fallbackApp.match, 'default');
    assert.equal(fallbackApp.scenario, null);
    assert.equal(fallbackApp.formation, 'single-direct');
    assert.equal(fallbackApp.annotation, 'SCENARIO_FALLBACK_APP_DEFAULT');
  } finally {
    await teardown(ctx);
  }
});

test('队形声明服务读取面：put 走封闭校验并留审计，非法格式拒绝零写入（SCN-03）', async () => {
  const ctx = await setup();
  try {
    const written = ctx.service.putFormationDeclaration({
      formationId: 'review-board',
      scenarioId: 'dvp.revise',
      version: 1,
      declaration: { formationId: 'review-board', panelRoles: ['clinical.dm', 'clinical.stats'], subject: '修订影响' },
    }, operator);
    assert.equal(written.formationId, 'review-board');
    assert.equal(written.scenarioId, 'dvp.revise');
    assert.deepEqual(ctx.service.getFormationDeclaration('review-board', 'dvp.revise', operator)?.declaration,
      { formationId: 'review-board', panelRoles: ['clinical.dm', 'clinical.stats'], subject: '修订影响' });
    const audited = ctx.service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'FORMATION_DECLARATION_PUT' && entry.target === 'review-board:dvp.revise');
    assert.equal(audited.length, 1);

    assert.throws(() => ctx.service.putFormationDeclaration({
      formationId: 'coauthor',
      scenarioId: 'dvp.revise',
      version: 1,
      declaration: { formationId: 'coauthor', leadAuthor: { roleId: 'clinical.dm' } },
    }, operator), isPlatformError('FORMATION_DECLARATION_INVALID'), '合著声明缺非空 contributions 必须被拒');
    assert.throws(() => ctx.service.putFormationDeclaration({
      formationId: 'relay',
      scenarioId: 'dvp.revise',
      version: 1,
      declaration: { formationId: 'single-direct', roleId: 'clinical.dm', selfChecks: [] },
    }, operator), isPlatformError('FORMATION_DECLARATION_INVALID'), '队形 ID 与声明自洽性必须校验');
  } finally {
    await teardown(ctx);
  }
});

test('dvp.produce 同一 Work 登记起草、四个供稿、整合、复核七个 Run（SCN-07）', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(withDescriptor(draft('ec.dvp'), { defaultScenario: 'dvp.produce' }), operator);
    ctx.service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
    const work = newWork(ctx.service, 'ec.dvp', '合著七步');
    const now = new Date().toISOString();
    const stepBudget = { tokens: 1000, durationMs: 60_000 };
    const step = (stepId: string, roleId: string, dependsOn: string[], inputs: string[], outputs: string[]) => ({
      stepId, roleId, dependsOn, inputs, outputs, alternativeTools: [], evidenceRefs: [],
      doneWhen: { predicateIds: [`p-${stepId}`] }, budget: { ...stepBudget }, started: false,
    });
    const contributors = [
      { stepId: 'contribute-dm', roleId: 'clinical.dm' },
      { stepId: 'contribute-dbd', roleId: 'clinical.dbd' },
      { stepId: 'contribute-stats', roleId: 'clinical.stats' },
      { stepId: 'contribute-medical', roleId: 'clinical.medical' },
    ];
    const planDocument = {
      schema: 'dsh.orchestration-plan/1',
      planId: 'plan-coauthor-7',
      version: 1,
      scenarioId: 'dvp.produce',
      predicateRegistryRevision: 'pred-1',
      steps: [
        step('draft', 'clinical.dm-programmer', [], ['dvp_check_sheet'], ['lead-draft']),
        ...contributors.map(({ stepId, roleId }) => step(stepId, roleId, ['draft'], ['lead-draft'], [stepId])),
        step('integrate', 'clinical.dm-programmer',
          contributors.map(({ stepId }) => stepId), contributors.map(({ stepId }) => stepId), ['integrated-draft']),
        step('review', 'clinical.qc', ['integrate'], ['integrated-draft'], ['review-verdict']),
      ],
      budget: { maxSteps: 16, maxTokens: 100000, maxDurationMs: 600000, maxRetries: 1, maxConcurrency: 4 },
    };
    ctx.store.orchestrationPlanInsert({
      workId: work.workId,
      planId: 'plan-coauthor-7',
      version: 1,
      parentVersion: null,
      scenarioId: 'dvp.produce',
      triggerObservationRef: null,
      changeReason: null,
      status: 'ACTIVE',
      digest: 'c'.repeat(64),
      document: JSON.stringify(planDocument),
      createdAt: now,
    });
    ctx.store.formationInsert(
      {
        formationId: 'form-coauthor-7', workId: work.workId, runId: 'seed-run', scenarioId: 'dvp.produce',
        formationKind: 'pipeline', planRevision: 1, state: 'RUNNING', createdAt: now, updatedAt: now,
        planId: 'plan-coauthor-7', planVersion: 1, maxConcurrency: 4, degradable: '{}',
        degradations: '[]', resolutions: '[]', cancelRequested: 0,
      },
      planDocument.steps.map((item, position) => ({
        formationId: 'form-coauthor-7', stepId: item.stepId, roleId: item.roleId, kind: 'work' as const,
        dependsOn: item.dependsOn, position, state: 'PENDING' as const, attempts: 0, updatedAt: now,
      })),
    );
    const stepRequest = (stepId: string, roleId: string) => ({
      formationId: 'form-coauthor-7', workId: work.workId, planId: 'plan-coauthor-7', stepId, roleId, attempt: 1,
    });
    const runIds = planDocument.steps.map((item) =>
      ctx.service.createFormationStepRun(stepRequest(item.stepId, item.roleId), { initiator: operator, goal: '合成合著目标' }));
    assert.equal(runIds.length, 7, '起草 + 四个供稿 + 整合 + 复核 = 七个 Run');
    assert.equal(new Set(runIds).size, 7, '七个 Run 不得重复');
    for (const [index, item] of planDocument.steps.entries()) {
      const record = ctx.service.getRun(runIds[index], operator);
      assert.equal(record.snapshot.state, 'QUEUED', `${item.stepId} 应已登记为 QUEUED`);
      const inputs = ctx.store.inputs(runIds[index], 0, 100);
      assert.equal(inputs.total, 1, `${item.stepId} 应带一条输入交接件`);
      assert.ok(ctx.store.outboxForRun(runIds[index]), `${item.stepId} 应带 run.dispatch outbox 消息`);
    }
    assert.deepEqual(planDocument.steps.map((item) => item.roleId), [
      'clinical.dm-programmer', 'clinical.dm', 'clinical.dbd', 'clinical.stats', 'clinical.medical',
      'clinical.dm-programmer', 'clinical.qc',
    ], '角色步骤必须是主笔起草、四个供稿岗位、主笔整合、独立 QC 复核');
    assert.deepEqual(planDocument.steps[5].dependsOn, contributors.map(({ stepId }) => stepId), '整合依赖全部供稿');
    assert.deepEqual(planDocument.steps[6].dependsOn, ['integrate'], '复核依赖整合');
    const formation = ctx.store.formationGet('form-coauthor-7');
    assert.ok(formation, '队形版本应已落库');
    assert.equal(formation.formation.scenarioId, 'dvp.produce');
    assert.equal(formation.steps.length, 7);
    const created = ctx.service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'FORMATION_STEP_RUN_CREATED');
    assert.equal(created.length, 7);
  } finally {
    await teardown(ctx);
  }
});
