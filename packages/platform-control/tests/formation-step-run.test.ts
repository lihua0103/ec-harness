/** 队形步骤 Run 的独立创建路径：同一 Work 允许不同步骤的 Run 并行（不查两道活动 Run 约束），
 *  输入与派发 outbox 照常落库，审计带步骤身份，幂等键按 formation:formation:step:attempt 判重，
 *  普通创建路径的活动 Run 快速失败不受影响，队形身份冻结进 Run 的可信上下文。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import { PlatformError } from '../src/registry.js';
import { createClinicalRoleSnapshot, type ClinicalRoleManifestInput } from '@ec-clinical/platform-knowledge';
import {
  createScenarioRegistry,
  loadBuiltinScenarios,
  type ScenarioRegistry,
} from '../src/scenarios/scenario-registry.js';
import type { Principal } from '../src/policy.js';
import { draft, withDescriptor } from './helpers.js';

const operator: Principal = { actorId: 'session:formation-step', kind: 'operator' };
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

class NoopExecutor implements RunExecutor {
  readonly kind = 'noop';
  async dispatch(input: { launchId?: string; fencingToken?: number }) {
    return { launchId: input.launchId ?? 'launch-1', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

/** 两步骤编排计划夹具：步骤各有声明的输入/输出工件名，供步骤目标文本与身份断言使用。 */
const planDocument = {
  schema: 'dsh.orchestration-plan/1',
  planId: 'plan-f1',
  version: 1,
  scenarioId: 'dvp.produce',
  predicateRegistryRevision: 'pred-1',
  steps: [
    {
      stepId: 'step-a', roleId: 'role-a', dependsOn: [], inputs: ['artifact-in-a'], outputs: ['artifact-out-a'],
      alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: ['pred-1'] },
      budget: { tokens: 1000, durationMs: 60_000 }, started: false,
    },
    {
      stepId: 'step-b', roleId: 'role-b', dependsOn: ['step-a'], inputs: ['artifact-out-a'], outputs: ['artifact-out-b'],
      alternativeTools: [], evidenceRefs: [], doneWhen: { predicateIds: ['pred-1'] },
      budget: { tokens: 1000, durationMs: 60_000 }, started: false,
    },
  ],
  budget: { maxSteps: 4, maxTokens: 8000, maxDurationMs: 600_000, maxRetries: 1, maxConcurrency: 2 },
};

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
  workId: string;
}

const probe = (s: PlatformControlService) => s as unknown as { store: PlatformStore };

/** ROL-05 夹具：应用 release 自带一份只含 role-a@2.0.0 的临床角色快照（快照经 createClinicalRoleSnapshot
 *  产出，登记边界照常摘要复算）；role-b 不在快照里，用来断言「解析不到就不注入」。 */
const clinicalRolesSnapshot = () => createClinicalRoleSnapshot([{
  pluginVersion: '1.0.0',
  manifest: {
    pluginId: 'ec.dvp-knowledge',
    agent: { version: '1' },
    clinicalRoles: [{
      id: 'role-a', version: '2.0.0', topics: ['review'], capabilities: [], priority: 100,
      guidance: 'Review the step inputs and record findings with locations and evidence.',
    }],
  } as unknown as ClinicalRoleManifestInput['manifest'],
}]);

const setup = async (options: { withClinicalRoles?: boolean } = {}): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-formation-step-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new NoopExecutor(), undefined, {
    scenarios: scenarioRegistry(),
    requireArtifacts: false,
  });
  const baseDraft = options.withClinicalRoles
    ? { ...draft('ec.dvp'), clinicalRoles: clinicalRolesSnapshot() }
    : draft('ec.dvp');
  service.registerApp(withDescriptor(baseDraft, { defaultScenario: 'dvp.produce' }), operator);
  service.setDefaultRelease('ec.dvp', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork({ projectId: 'SYN-001', appId: 'ec.dvp', appVersion: '1.0.0', title: '队形步骤' }, operator);
  const store = probe(service).store;
  const now = new Date().toISOString();
  store.orchestrationPlanInsert({
    workId: work.workId,
    planId: 'plan-f1',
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
  store.formationInsert(
    {
      formationId: 'form-1', workId: work.workId, runId: 'seed-run', scenarioId: 'dvp.produce',
      formationKind: 'pipeline', planRevision: 1, state: 'RUNNING', createdAt: now, updatedAt: now,
      planId: 'plan-f1', planVersion: 1, maxConcurrency: 2, degradable: '{}',
      degradations: '[]', resolutions: '[]', cancelRequested: 0,
    },
    [
      { formationId: 'form-1', stepId: 'step-a', roleId: 'role-a', kind: 'work', dependsOn: [], position: 0, state: 'PENDING', attempts: 0, updatedAt: now },
      { formationId: 'form-1', stepId: 'step-b', roleId: 'role-b', kind: 'work', dependsOn: ['step-a'], position: 1, state: 'PENDING', attempts: 0, updatedAt: now },
    ],
  );
  return { root, service, store, workId: work.workId };
};

const teardown = async (ctx: Ctx) => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

test('队形步骤 Run：不同步骤并行创建、输入/outbox/审计齐全、幂等判重、普通路径不受影响', async () => {
  const ctx = await setup();
  const stepRequest = (stepId: string, roleId: string, attempt = 1) => ({
    formationId: 'form-1',
    workId: ctx.workId,
    planId: 'plan-f1',
    stepId,
    roleId,
    attempt,
  });
  const stepOptions = { initiator: operator, goal: '合成工作的总目标' };
  try {
    // (a) 同一 Work 上两个不同步骤的 Run 都成功，都是 QUEUED，不报 WORK_ACTIVE_RUN_EXISTS。
    const runA = ctx.service.createFormationStepRun(stepRequest('step-a', 'role-a'), stepOptions);
    const runB = ctx.service.createFormationStepRun(stepRequest('step-b', 'role-b'), stepOptions);
    assert.notEqual(runA, runB);
    assert.equal(ctx.service.getRun(runA, operator).snapshot.state, 'QUEUED');
    assert.equal(ctx.service.getRun(runB, operator).snapshot.state, 'QUEUED');

    // (f) 队形身份冻结进 Run 的可信上下文，步骤目标文本带上步骤号/岗位/输入/输出工件名。
    const contextA = ctx.service.getRun(runA, operator).context!;
    const formationA = (contextA as typeof contextA & {
      formation?: { formationId: string; planId: string; stepId: string; roleId: string; attempt: number };
    }).formation;
    assert.deepEqual(formationA, { formationId: 'form-1', planId: 'plan-f1', stepId: 'step-a', roleId: 'role-a', attempt: 1 });
    assert.match(contextA.goal, /步骤 step-a/);
    assert.match(contextA.goal, /role-a/);
    assert.match(contextA.goal, /artifact-in-a/);
    assert.match(contextA.goal, /artifact-out-a/);

    // (b) 每个 Run 恰有一条 PENDING 输入与一条 run.dispatch outbox 消息。
    for (const runId of [runA, runB]) {
      const inputs = ctx.store.inputs(runId, 0, 100);
      assert.equal(inputs.total, 1);
      assert.equal(inputs.items[0].state, 'PENDING');
      assert.equal(inputs.items[0].sequence, 1);
      const message = ctx.store.outboxForRun(runId);
      assert.ok(message, 'run.dispatch outbox message must exist');
      assert.equal(message.kind, 'run.dispatch');
      assert.equal(message.state, 'PENDING');
    }

    // (c) 审计里有 FORMATION_STEP_RUN_CREATED 且带步骤身份。
    const created = ctx.service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'FORMATION_STEP_RUN_CREATED');
    assert.equal(created.length, 2);
    const detailsByRun = new Map(created.map((entry) => [entry.target, entry.details as Record<string, unknown>]));
    assert.deepEqual(detailsByRun.get(runA)?.formationId, 'form-1');
    assert.deepEqual(detailsByRun.get(runA)?.stepId, 'step-a');
    assert.deepEqual(detailsByRun.get(runA)?.roleId, 'role-a');
    assert.deepEqual(detailsByRun.get(runA)?.attempt, 1);
    assert.deepEqual(detailsByRun.get(runB)?.stepId, 'step-b');
    assert.deepEqual(detailsByRun.get(runB)?.roleId, 'role-b');

    // (d) 同一步骤同尝试号重复创建按幂等键判重，与普通创建同一错误码。
    assert.throws(
      () => ctx.service.createFormationStepRun(stepRequest('step-a', 'role-a'), stepOptions),
      isPlatformError('RUN_IDEMPOTENCY_CONFLICT'),
    );
    assert.equal(
      ctx.service.audit(0, 100, operator).items.filter((entry) => entry.action === 'FORMATION_STEP_RUN_CREATED').length,
      2,
      '重复创建不得再落一条创建审计',
    );

    // (e) 普通创建路径不受影响：已有活动 Run 的 Work 再走 createWorkRun 仍报 WORK_ACTIVE_RUN_EXISTS。
    assert.throws(
      () => ctx.service.createWorkRun(ctx.workId, {}, operator),
      isPlatformError('WORK_ACTIVE_RUN_EXISTS'),
    );
  } finally {
    await teardown(ctx);
  }
});

test('队形步骤 Run 自带本岗选角：快照有该岗位时冻结 id@version，没有时不注入', async () => {
  const ctx = await setup({ withClinicalRoles: true });
  const stepRequest = (stepId: string, roleId: string) => ({
    formationId: 'form-1', workId: ctx.workId, planId: 'plan-f1', stepId, roleId, attempt: 1,
  });
  const stepOptions = { initiator: operator, goal: '合成工作的总目标' };
  try {
    const runA = ctx.service.createFormationStepRun(stepRequest('step-a', 'role-a'), stepOptions);
    const runB = ctx.service.createFormationStepRun(stepRequest('step-b', 'role-b'), stepOptions);
    // 快照里有 role-a@2.0.0：clinicalRoleSelection 精确携带该岗位的声明版本。
    assert.deepEqual(ctx.service.getRun(runA, operator).clinicalRoleSelection, {
      roles: [{ id: 'role-a', version: '2.0.0' }],
    });
    // role-b 不在快照里：不注入，保留既有缺省行为。
    assert.equal(ctx.service.getRun(runB, operator).clinicalRoleSelection, undefined);
    // 选角声明审计照常落库（sources 为空——不是调用方主题式声明）。
    const declared = ctx.service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'RUN_CLINICAL_ROLE_SELECTION_DECLARED');
    assert.equal(declared.length, 1);
    assert.deepEqual(declared[0].target, runA);
  } finally {
    await teardown(ctx);
  }
});
