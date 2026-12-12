/** WP-07 出口条件用例：合成 DVP 1+4+1+1 合著队形跑通。
 *  1 名主笔/整合（clinical.dm-programmer）+ 4 名供稿 + 1 名独立复核（clinical.qc）共七步；
 *  覆盖：七步依赖与队形步骤种类、整合门禁（四供稿齐备或获准降级）、平级复核 Run 与只读可见输入、
 *  QC 发现绑定候选修订、全程审计事件。队形经真实控制面服务与台账驱动，步骤 Run 用可控执行器结算。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_STEP_ATTEMPTS, canIntegrate, claimStep, createFormation, degradeStep, markStep,
  type Formation,
} from '@ec-clinical/platform-runtime';
import {
  PlatformControlService,
  type RunExecutor,
  type RunFinding,
  type RunLaunch,
  type RunOutcome,
} from '../src/service.js';
import type { RunRecord } from '../src/store.js';
import { PlatformStore } from '../src/store.js';
import { openCandidateProvenanceStore } from '../src/delivery/candidate-provenance-store.js';
import type { ProvenanceRecord } from '../src/delivery/candidate-provenance-model.js';
import { createScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { formationScenarioInput, planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { parseScenario } from '../src/scenarios/scenario-schema.js';
import { PEER_REVIEW_TOOL_FACE } from '../src/review/peer-review-run.js';
import type { Principal } from '../src/policy.js';
import { draft, withDescriptor } from './helpers.js';

const operator: Principal = { actorId: 'session:wp-07', kind: 'operator' };
const scheduler: Principal = { actorId: 'service:scheduler', kind: 'service' };
const AT = '2026-12-12T00:00:00.000Z';

const KNOWN_ROLES = [
  'clinical.dm-programmer', 'clinical.dm', 'clinical.dm-lead', 'clinical.dbd',
  'clinical.stats', 'clinical.medical', 'clinical.qc',
];
const roleExists = (roleId: string) => KNOWN_ROLES.includes(roleId);

const CONTRIBUTION_STEPS = ['contribute-1', 'contribute-2', 'contribute-3', 'contribute-4'] as const;
const CONTRIBUTION_ROLES = ['clinical.dm', 'clinical.dbd', 'clinical.stats', 'clinical.medical'] as const;
const WRITING_ROLES = ['clinical.dm-programmer', ...CONTRIBUTION_ROLES];

/** 合成 DVP 1+4+1+1 场景：主笔/整合、四名供稿、一名独立复核；与内置 dvp.produce 同构但恰好四行供稿。 */
const SYNTHETIC_SCENARIO = {
  id: 'dvp.synthetic.1411',
  apps: ['ec.dvp'],
  inputArtifacts: ['dvp_check_sheet'],
  deliverables: ['DVP 候选工作簿'],
  coauthorStructure: {
    leadAuthor: { roleId: 'clinical.dm-programmer', section: '文档结构、术语与总则' },
    contributions: [
      { section: '质疑规则与清理流程', contributorRoles: ['clinical.dm'], degradable: true },
      { section: '访视与表单结构', contributorRoles: ['clinical.dbd'], degradable: true },
      { section: '派生变量与核查', contributorRoles: ['clinical.stats'], degradable: true },
      { section: '医学编码与安全范围', contributorRoles: ['clinical.medical'], degradable: true },
    ],
    independentReview: { roleId: 'clinical.qc' },
  },
  defaultFormation: 'coauthor',
  requiredRoles: ['clinical.dm-programmer', 'clinical.qc'],
  allowedRoles: [...KNOWN_ROLES],
  riskLevel: 'standard',
  defaultAutonomy: 'A1',
  verification: { status: 'pending' },
} as const;

const scenario = () => parseScenario(SYNTHETIC_SCENARIO);

/** 可控执行器：dispatch 记下每个 Run 的结局回调，由用例显式放行；可附带 QC 发现。 */
class ControlledExecutor implements RunExecutor {
  readonly kind = 'controlled';
  private readonly pending = new Map<string, (outcome: RunOutcome) => void>();

  async dispatch(input: { run: RunRecord; launchId?: string }): Promise<RunLaunch> {
    return {
      launchId: input.launchId ?? input.run.runId,
      fencingToken: 1,
      outcome: new Promise<RunOutcome>((resolve) => {
        this.pending.set(input.run.runId, resolve);
      }),
    };
  }

  /** 放行一个 Run 的成功结局；patch 用于追加发现等事实。 */
  succeed(runId: string, patch: Partial<RunOutcome> = {}): void {
    const resolve = this.pending.get(runId);
    assert.ok(resolve !== undefined, `没有待结算的 Run：${runId}`);
    this.pending.delete(runId);
    resolve({ ...succeededOutcome(), ...patch });
  }

  async cancel(): Promise<boolean> {
    return true;
  }
}

const succeededOutcome = (): RunOutcome => ({
  status: 'succeeded', exitProven: true, cleanedUp: true, finishReason: 'completed',
  descendantsDone: true, consumedThrough: 1, artifacts: [],
} as RunOutcome);

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
  executor: ControlledExecutor;
  workId: string;
  scenarioId: string;
}

const probe = (service: PlatformControlService) =>
  (service as unknown as { store: PlatformStore }).store;

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-wp-07-'));
  const executor = new ControlledExecutor();
  const registry = createScenarioRegistry({ roleExists });
  const registered = registry.register(SYNTHETIC_SCENARIO, { purpose: 'evaluation' });
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, undefined, {
    scenarios: registry,
    requireArtifacts: false,
  });
  service.registerApp(withDescriptor(draft('ec.dvp'), { defaultScenario: registered.id }), operator);
  service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork({
    projectId: 'SYN-WP-07', appId: 'ec.dvp', appVersion: '1.0.0',
    title: '合成 DVP 1+4+1+1', goal: '合成 DVP 合著队形总目标',
  }, operator);
  service.setFormationEnabled(true);
  return { root, service, store: probe(service), executor, workId: work.workId, scenarioId: registered.id };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

/** 轮询等待异步结算落库；超时按断言失败处理。 */
const waitFor = async (predicate: () => boolean, what: string): Promise<void> => {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), `等待超时：${what}`);
};

const snapshotOf = (ctx: Ctx) => {
  const snapshot = ctx.store.formationLatestByWork(ctx.workId);
  assert.ok(snapshot !== undefined, '队形必须已落库');
  return snapshot;
};

const stepOf = (ctx: Ctx, stepId: string) => {
  const step = snapshotOf(ctx).steps.find((item) => item.stepId === stepId);
  assert.ok(step !== undefined, `步骤 ${stepId} 必须存在`);
  return step;
};

const runningRunId = (ctx: Ctx, stepId: string): string => {
  const step = stepOf(ctx, stepId);
  assert.equal(step.state, 'RUNNING', `步骤 ${stepId} 应处于 RUNNING`);
  assert.ok(typeof step.activeRunId === 'string' && step.activeRunId.length > 0, `步骤 ${stepId} 应有活动 Run`);
  return step.activeRunId;
};

test('① 合成 DVP 1+4+1+1 计划为七步，依赖与岗位正确', () => {
  const plan = planFromScenario({ scenario: scenario(), planId: 'plan-wp-07', version: 1 });
  assert.deepEqual(plan.steps.map((step) => step.stepId), [
    'lead', ...CONTRIBUTION_STEPS, 'integrate', 'review',
  ]);
  const byId = new Map(plan.steps.map((step) => [step.stepId, step]));
  assert.deepEqual([...byId.get('lead')!.dependsOn], []);
  for (const stepId of CONTRIBUTION_STEPS) {
    assert.deepEqual([...byId.get(stepId)!.dependsOn], ['lead']);
  }
  assert.deepEqual([...byId.get('integrate')!.dependsOn].sort(), [...CONTRIBUTION_STEPS].sort());
  assert.deepEqual([...byId.get('review')!.dependsOn], ['integrate']);
  assert.equal(byId.get('lead')!.roleId, 'clinical.dm-programmer');
  assert.equal(byId.get('integrate')!.roleId, 'clinical.dm-programmer');
  assert.equal(byId.get('review')!.roleId, 'clinical.qc');
  assert.deepEqual(CONTRIBUTION_STEPS.map((stepId) => byId.get(stepId)!.roleId), [...CONTRIBUTION_ROLES]);
});

test('④ 整合门禁：四供稿未齐备保持等待，全部 DONE 或获准降级后放行', () => {
  const plan = planFromScenario({ scenario: scenario(), planId: 'plan-wp-07-kernel', version: 1 });
  const base = createFormation(plan, formationScenarioInput(scenario(), plan));
  const done = (formation: Formation, stepId: string, runId: string, revisions: {
    outputRevision?: string; inputRevision?: string;
  }): Formation => {
    const claimed = claimStep(formation, { stepId, runId });
    assert.ok(claimed.ok, `认领 ${stepId} 失败`);
    const marked = markStep(claimed.formation, { stepId, runId, outcome: 'DONE', ...revisions });
    assert.ok(marked.ok, `结算 ${stepId} 失败`);
    return marked.formation;
  };

  let partial = done(base, 'lead', 'run-lead', { outputRevision: 'rev-1' });
  for (const stepId of CONTRIBUTION_STEPS.slice(0, 3)) {
    partial = done(partial, stepId, `run-${stepId}`, { inputRevision: 'rev-1' });
  }
  const pending = canIntegrate(partial, 'integrate');
  assert.equal(pending.ok, false);
  assert.equal(!pending.ok ? pending.code : undefined, 'INTEGRATION_INPUTS_PENDING');

  const complete = done(partial, 'contribute-4', 'run-contribute-4', { inputRevision: 'rev-1' });
  assert.deepEqual(canIntegrate(complete, 'integrate'), { ok: true });

  // 获准降级：第四份供稿两次尝试失败后按场景可降级表接管，整合门禁放行并留下缺岗标注。
  let degradedBase = done(base, 'lead', 'run-lead-2', { outputRevision: 'rev-1' });
  for (const stepId of CONTRIBUTION_STEPS.slice(0, 3)) {
    degradedBase = done(degradedBase, stepId, `run-2-${stepId}`, { inputRevision: 'rev-1' });
  }
  let attempt = degradedBase;
  for (const runId of ['run-c4-1', 'run-c4-2']) {
    const claimed = claimStep(attempt, { stepId: 'contribute-4', runId });
    assert.ok(claimed.ok, `认领 contribute-4 失败`);
    const failed = markStep(claimed.formation, { stepId: 'contribute-4', runId, outcome: 'FAILED' });
    assert.ok(failed.ok, '结算 contribute-4 失败');
    attempt = failed.formation;
  }
  assert.equal(attempt.steps.find((item) => item.stepId === 'contribute-4')?.attempts, MAX_STEP_ATTEMPTS);
  assert.equal(degradeStep(attempt, { stepId: 'contribute-4', approved: false }).ok, false);
  const degraded = degradeStep(attempt, { stepId: 'contribute-4', approved: true });
  assert.ok(degraded.ok, '获准降级应成功');
  assert.equal(degraded.formation.steps.find((item) => item.stepId === 'contribute-4')?.state, 'DEGRADED');
  assert.equal(degraded.formation.degradations[0]?.vacancyNoted, true);
  assert.deepEqual(canIntegrate(degraded.formation, 'integrate'), { ok: true });
});

test('②③④⑤ 1+4+1+1 经服务泵跑通：整合待四供稿齐备，平级复核只读可见输入，QC 发现绑候选修订，审计齐全', async () => {
  const ctx = await setup();
  try {
    const view = ctx.service.startWorkFormation(ctx.workId, { scenarioId: ctx.scenarioId }, operator);
    assert.equal(view.steps.length, 7);
    assert.deepEqual(Object.fromEntries(view.steps.map((step) => [step.stepId, step.kind])), {
      lead: 'lead',
      'contribute-1': 'contribution',
      'contribute-2': 'contribution',
      'contribute-3': 'contribution',
      'contribute-4': 'contribution',
      integrate: 'integration',
      review: 'review',
    });

    // 主笔起草 → 四供稿并行 → 主笔整合 → 独立复核，逐步结算。
    await ctx.service.pumpFormations(scheduler);
    const stepRunIds = new Map<string, string>();
    stepRunIds.set('lead', runningRunId(ctx, 'lead'));
    ctx.executor.succeed(stepRunIds.get('lead')!);
    await waitFor(() => stepOf(ctx, 'lead').state === 'DONE', '主笔步骤完成');

    const contributionsPump = await ctx.service.pumpFormations(scheduler);
    assert.equal(contributionsPump.launched, 4);
    for (const stepId of CONTRIBUTION_STEPS) stepRunIds.set(stepId, runningRunId(ctx, stepId));
    // 整合在四供稿仍 RUNNING 时保持 PENDING，不提前派发。
    assert.equal(stepOf(ctx, 'integrate').state, 'PENDING');
    assert.equal(stepOf(ctx, 'integrate').activeRunId, undefined);

    for (const stepId of CONTRIBUTION_STEPS.slice(0, 3)) ctx.executor.succeed(stepRunIds.get(stepId)!);
    await waitFor(
      () => CONTRIBUTION_STEPS.slice(0, 3).every((stepId) => stepOf(ctx, stepId).state === 'DONE'),
      '前三份供稿完成',
    );
    // 三份齐备仍不够：第四次泵不得放行整合。
    assert.equal((await ctx.service.pumpFormations(scheduler)).launched, 0);
    assert.equal(stepOf(ctx, 'integrate').state, 'PENDING');

    ctx.executor.succeed(stepRunIds.get('contribute-4')!);
    await waitFor(() => stepOf(ctx, 'contribute-4').state === 'DONE', '第四份供稿完成');
    await ctx.service.pumpFormations(scheduler);
    stepRunIds.set('integrate', runningRunId(ctx, 'integrate'));
    ctx.executor.succeed(stepRunIds.get('integrate')!);
    await waitFor(() => stepOf(ctx, 'integrate').state === 'DONE', '整合步骤完成');

    await ctx.service.pumpFormations(scheduler);
    stepRunIds.set('review', runningRunId(ctx, 'review'));
    ctx.executor.succeed(stepRunIds.get('review')!);
    await waitFor(() => stepOf(ctx, 'review').state === 'DONE', '复核步骤完成');
    assert.equal(snapshotOf(ctx).steps.every((step) => step.state === 'DONE'), true);

    // ② 平级复核 Run：同一 Work 内与生产 Run（整合步骤 Run）平级，复核岗位独立，只读可见输入。
    const sourceRunId = stepRunIds.get('integrate')!;
    const spec = await ctx.service.createPeerReviewRun(ctx.workId, {
      sourceRunId,
      reviewerRoleId: 'clinical.qc',
      writingRoleIds: WRITING_ROLES,
      visibleInputs: ['integrated-draft'],
    }, operator);
    assert.equal(spec.kind, 'peer-review');
    assert.equal(Object.isFrozen(spec), true);
    assert.equal(spec.route.executionDomain, 'independent-review');
    assert.equal(spec.route.sourceRunId, sourceRunId);
    assert.equal(spec.roleBinding.roleId, 'clinical.qc');
    assert.deepEqual([...spec.visibleInputs], ['integrated-draft']);
    for (const tool of spec.toolFace) assert.equal(PEER_REVIEW_TOOL_FACE.includes(tool), true);
    assert.equal(
      spec.toolFace.some((tool) => /reason|thinking|transcript|conversation|message|trace/i.test(tool)),
      false,
      '复核工具面不得含读取生产者推理的工具',
    );

    const reviewRun = ctx.service.getRun(spec.runId, operator);
    assert.equal(reviewRun.workId, ctx.workId);
    assert.notEqual(reviewRun.runId, sourceRunId);
    assert.equal(reviewRun.clinicalRoleSelection?.roles?.[0]?.id, 'clinical.qc');
    assert.notEqual(reviewRun.snapshot.state, 'QUEUED');
    const reviewInput = reviewRun.input as Record<string, unknown>;
    assert.deepEqual(reviewInput.visibleInputs, ['integrated-draft']);
    assert.equal('reasoning' in reviewInput, false);
    assert.equal('transcript' in reviewInput, false);

    // ③ QC 发现绑定候选修订：复核 Run 已知候选修订 '1'，发现声明同一修订即落库。
    const provenance = openCandidateProvenanceStore(ctx.service.database);
    ctx.service.setCandidateProvenanceStore(provenance);
    provenance.register(spec.runId, 'candidate.json', {
      runId: spec.runId, artifactName: 'candidate.json', segments: {},
      completeness: { present: 0, total: 8, missing: [] },
    } as unknown as ProvenanceRecord, 'system', AT);
    const finding: RunFinding = {
      key: 'QC.S01', kind: 'issue', severity: 'warning',
      summary: '合成 QC 发现', boundCandidateRevision: '1',
    };
    ctx.executor.succeed(spec.runId, { findings: [finding] });
    await waitFor(
      () => ctx.service.getRun(spec.runId, operator).snapshot.state === 'SUCCEEDED',
      '复核 Run 完成',
    );
    const findings = ctx.service.findings(spec.runId, operator);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.boundCandidateRevision, '1');

    // ⑤ 全程审计：队形启动、七个步骤 Run 创建、平级复核 Run 创建均有事件且对象可追。
    const audit = ctx.store.auditList(0, 10_000).items;
    const started = audit.filter((entry) => entry.action === 'FORMATION_STARTED');
    assert.equal(started.length, 1);
    const startedDetails = started[0]?.details as Record<string, unknown>;
    assert.equal(startedDetails.scenarioId, ctx.scenarioId);
    assert.equal(startedDetails.formationKind, 'coauthor');
    assert.equal(startedDetails.workId, ctx.workId);

    const stepCreatedTargets = new Set(
      audit.filter((entry) => entry.action === 'FORMATION_STEP_RUN_CREATED').map((entry) => entry.target),
    );
    for (const runId of stepRunIds.values()) assert.equal(stepCreatedTargets.has(runId), true);
    assert.equal(stepCreatedTargets.has(spec.runId), true);

    const peerCreated = audit.filter((entry) => entry.action === 'PEER_REVIEW_RUN_CREATED');
    assert.equal(peerCreated.length, 1);
    assert.equal(peerCreated[0]?.target, spec.runId);
    assert.equal((peerCreated[0]?.details as Record<string, unknown>).sourceRunId, sourceRunId);
  } finally {
    await teardown(ctx);
  }
});
