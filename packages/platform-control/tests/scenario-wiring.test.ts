// 场景接线（SCN-02/03/04）：服务构造默认注入内置五场景注册表，Run 创建解析并冻结 run.scenario；
// 队形启动前按计划实际在场岗位校验允许角色上限与必备角色下限。全部合成数据与临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { InputCommit } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { runScenarioOf } from '../src/scenarios/scenario-match.js';
import { planFromScenario } from '../src/scenarios/plan-from-scenario.js';
import { SCENARIOS_V1, templateScenario } from '../src/scenarios/templates.v1.js';
import { createScenarioRegistry, type ScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import type { Scenario } from '../src/scenarios/scenario-schema.js';
import { draft, withDescriptor } from './helpers.js';

const operator: Principal = { actorId: 'session:scenario-wiring', kind: 'operator' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

class CaptureExecutor implements RunExecutor {
  readonly kind = 'capture';
  async dispatch(input: { inputs?: InputCommit[]; launchId?: string; fencingToken?: number }) {
    return { launchId: input.launchId ?? 'launch-scenario-wiring', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

/** 不注入 scenarios：验证服务构造时的默认接线（内置五场景注册表）。 */
const templateRegistry = (): ScenarioRegistry => {
  const registry = createScenarioRegistry({ roleExists: () => true });
  for (const id of ['dvp.produce', 'dvp.revise', 'listing.produce', 'listing.rerun-batch', 'participants.produce']) {
    const target = templateScenario(id);
    if (target === undefined) throw new Error(`template missing: ${id}`);
    registry.register(target, { purpose: 'evaluation' });
  }
  return registry;
};
const setup = async (options: { roleExists?: (roleId: string) => boolean; scenarios?: ScenarioRegistry } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-scenario-wiring-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new CaptureExecutor(), undefined, {
    requireArtifacts: false,
    ...(options.roleExists ? { roleExists: options.roleExists } : {}),
    ...(options.scenarios ? { scenarios: options.scenarios } : {}),
  });
  for (const [appId, defaultScenario] of [
    ['ec.dvp', 'dvp.produce'],
    ['ec.listing', 'listing.produce'],
    ['ec.participants', 'participants.produce'],
  ] as const) {
    service.registerApp(withDescriptor(draft(appId), { defaultScenario }), operator);
    service.setDefaultRelease(appId, '1.0.0', { expectedRevision: null }, operator);
  }
  return { root, service };
};

/** 建一个指定应用的 Work。 */
const newWork = (service: PlatformControlService, appId: string, title: string) =>
  service.createWork({ projectId: 'SYN-001', appId, appVersion: '1.0.0', title }, operator);

/** 按 ID 取内置场景声明；不存在直接断言失败（不猜）。 */
const builtinScenario = (id: string): Scenario => {
  const scenario = SCENARIOS_V1.find((item) => item.id === id);
  assert.ok(scenario, `builtin scenario ${id} must exist`);
  return scenario;
};

test('default wiring: builtin registry is present and every run records a scenario fact', async () => {
  const { root, service } = await setup();
  try {
    const run = service.createWorkRun(newWork(service, 'ec.dvp', '默认场景').workId, {}, operator);
    const fact = runScenarioOf(service.getRun(run.runId, operator));
    assert.ok(fact, '未注入 scenarios 时 run.scenario 也必须已冻结');
    assert.equal(fact.id, 'dvp.produce');
    assert.equal(fact.match, 'default');
    assert.equal(fact.formation, 'autonomous');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('all five builtin scenarios match by declaration (not fallback)', async () => {
  const { root, service } = await setup();
  try {
    const cases = [
      { appId: 'ec.dvp', scenario: 'dvp.produce', formation: 'autonomous' },
      { appId: 'ec.dvp', scenario: 'dvp.revise', formation: 'autonomous' },
      { appId: 'ec.listing', scenario: 'listing.produce', formation: 'autonomous' },
      { appId: 'ec.listing', scenario: 'listing.rerun-batch', formation: 'autonomous' },
      { appId: 'ec.participants', scenario: 'participants.produce', formation: 'autonomous' },
    ];
    for (const item of cases) {
      const work = newWork(service, item.appId, `场景 ${item.scenario}`);
      const run = service.createWorkRun(work.workId, {}, operator, { scenario: item.scenario });
      const fact = runScenarioOf(service.getRun(run.runId, operator));
      assert.ok(fact, `${item.scenario} 必须冻结 run.scenario`);
      assert.equal(fact.id, item.scenario, `${item.scenario} 必须按声明命中`);
      assert.equal(fact.match, 'declared');
      assert.equal(fact.formation, item.formation);
      assert.equal(fact.annotation, undefined, '声明命中不落降级标注');
    }
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('formation start refuses a role above the allowed ceiling (SCENARIO_ROLE_NOT_ALLOWED)', async () => {
  const { root, service } = await setup({ roleExists: () => true, scenarios: templateRegistry() });
  try {
    service.setFormationEnabled(true);
    const work = newWork(service, 'ec.dvp', '越界岗位');
    const base = planFromScenario({ scenario: builtinScenario('dvp.produce'), planId: 'plan-not-allowed', version: 1 });
    // 把主笔步骤换成不在 dvp.produce 允许角色内的岗位（clinical.pm 只属于参与者场景）。
    const plan = {
      ...base,
      steps: base.steps.map((step, index) => (index === 0 ? { ...step, roleId: 'clinical.pm' } : step)),
    };
    assert.throws(
      () => service.startWorkFormation(work.workId, { plan }, operator),
      isPlatformError('SCENARIO_ROLE_NOT_ALLOWED'),
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('formation start refuses a plan missing a required role (SCENARIO_REQUIRED_ROLE_MISSING)', async () => {
  const { root, service } = await setup({ roleExists: () => true, scenarios: templateRegistry() });
  try {
    service.setFormationEnabled(true);
    const work = newWork(service, 'ec.dvp', '缺必备岗位');
    const base = planFromScenario({
      scenario: builtinScenario('dvp.revise'),
      planId: 'plan-missing-required',
      version: 1,
      assignment: { producerRoleId: 'clinical.dm', reviewerRoleId: 'clinical.qc' },
    });
    // dvp.revise 必备 dm/dbd/stats：生产—QC 两步只带 dm 与 qc，dbd/stats 缺席。
    const plan = {
      ...base,
      steps: base.steps.map((step, index) => (index === 0 ? { ...step, roleId: 'clinical.dm' } : step)),
    };
    assert.throws(
      () => service.startWorkFormation(work.workId, { plan }, operator),
      isPlatformError('SCENARIO_REQUIRED_ROLE_MISSING'),
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('formation start passes when the plan roles are within bounds', async () => {
  const { root, service } = await setup({ roleExists: () => true });
  try {
    service.setFormationEnabled(true);
    const work = newWork(service, 'ec.dvp', '合规队形');
    const plan = planFromScenario({
      scenario: builtinScenario('dvp.produce'),
      planId: 'plan-compliant',
      version: 1,
    });
    const view = service.startWorkFormation(work.workId, { plan }, operator);
    assert.ok(view.steps.length > 0, '合规队形必须落库并返回步骤');
    assert.equal(view.planId, 'plan-compliant');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
