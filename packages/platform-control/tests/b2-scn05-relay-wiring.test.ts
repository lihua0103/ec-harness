/** 批次 2 SCN-05：跨应用接力在服务/派发点按部署登记逐个开放。
 *  未登记 → 启动被拒并留拒绝审计；已登记 → 队形启动并落一条交接留痕；应用内接力不设卡。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { parseScenario, type Scenario } from '../src/scenarios/scenario-schema.js';
import { createScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import type { RelayRegistration } from '../src/scenarios/relay-open.js';
import { relayHandoffsOf } from '../src/scenarios/relay-wiring.js';
import { draft, withDescriptor } from './helpers.js';

const operator: Principal = { actorId: 'session:scn05', kind: 'operator' };

const recordingExecutor: RunExecutor = {
  kind: 'recording-scn05',
  async dispatch(input) {
    return { launchId: input.launchId ?? 'launch', fencingToken: input.fencingToken ?? 1 };
  },
  async cancel() {
    return true;
  },
};

const scenarioOf = (id: string, apps: string[]): Scenario => parseScenario({
  id,
  apps,
  inputArtifacts: ['case'],
  deliverables: ['report'],
  defaultFormation: 'relay',
  requiredRoles: ['clinical.dm'],
  riskLevel: 'D20',
  verification: { status: 'pending' },
});

const codeOf = (action: () => unknown): string => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof PlatformError);
    return error.code;
  }
  throw new Error('expected PlatformError');
};

const setup = async (options: { relayRegistrations?: readonly RelayRegistration[]; apps: string[] }) => {
  const root = await mkdtemp(join(tmpdir(), 'b2-scn05-'));
  const registry = createScenarioRegistry({ roleExists: () => true });
  const scenario = scenarioOf('scenario.scn05.relay', options.apps);
  registry.register(scenario, { purpose: 'evaluation' });
  const service = new PlatformControlService(join(root, 'control.sqlite'), recordingExecutor, undefined, {
    scenarios: registry,
    requireArtifacts: false,
    ...(options.relayRegistrations === undefined ? {} : { relayRegistrations: options.relayRegistrations }),
  });
  service.registerApp(withDescriptor(draft('ec.a'), { defaultScenario: scenario.id }), operator);
  service.setDefaultRelease('ec.a', '1.0.0', { expectedRevision: null }, operator);
  service.setFormationEnabled(true);
  const work = service.createWork(
    { projectId: 'SYN-B2', appId: 'ec.a', appVersion: '1.0.0', title: '接力' },
    operator,
  );
  return { root, service, scenario, work };
};

test('SCN-05: 未登记的跨应用接力在启动点被拒并留拒绝审计', async () => {
  const { root, service, scenario, work } = await setup({ apps: ['ec.a', 'ec.b'] });
  try {
    assert.equal(codeOf(() => service.startWorkFormation(work.workId, { scenarioId: scenario.id }, operator)), 'RELAY_NOT_REGISTERED');
    const denied = service.audit(0, 100, operator).items.find((item) => item.action === 'FORMATION_RELAY_DENIED');
    assert.ok(denied !== undefined);
    assert.equal((denied!.details as { code: string }).code, 'RELAY_NOT_REGISTERED');
    assert.deepEqual(relayHandoffsOf(service.database), []);
    assert.throws(() => service.getWorkFormation(work.workId, operator));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('SCN-05: 已登记的三元组放行并落一条交接留痕', async () => {
  const registration: RelayRegistration = {
    scenarioId: 'scenario.scn05.relay',
    fromAppId: 'ec.a',
    toAppId: 'ec.b',
    openedBy: 'ops.relay',
    openedAt: '2026-12-01T00:00:00.000Z',
  };
  const { root, service, scenario, work } = await setup({
    apps: ['ec.a', 'ec.b'],
    relayRegistrations: [registration],
  });
  try {
    const view = service.startWorkFormation(work.workId, { scenarioId: scenario.id }, operator);
    assert.equal(view.steps.length, 1, '两个应用各一步的接力场景在登记后正常启动');
    const actions = service.audit(0, 100, operator).items.map((item) => item.action);
    assert.ok(actions.includes('FORMATION_RELAY_HANDOFF_RECORDED'));
    const handoffs = service.relayHandoffs(undefined, operator);
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0]?.registrationKey, 'scenario.scn05.relay|ec.a|ec.b');
    assert.equal(handoffs[0]?.accepted, true);
    assert.equal(handoffs[0]?.fromAppId, 'ec.a');
    assert.equal(handoffs[0]?.toAppId, 'ec.b');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('SCN-05: 应用内接力不设卡，不产生跨应用交接留痕', async () => {
  const { root, service, scenario, work } = await setup({ apps: ['ec.a'] });
  try {
    const view = service.startWorkFormation(work.workId, { scenarioId: scenario.id }, operator);
    assert.equal(view.steps.length, 1);
    assert.deepEqual(relayHandoffsOf(service.database), []);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
