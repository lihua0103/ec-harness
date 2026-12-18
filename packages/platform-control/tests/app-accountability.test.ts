import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlatformControlService, type RunExecutor, type ServiceOptions } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { readClinicalRoleManifests } from '../src/release-manifest.js';
import type { InputCommit } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { createClinicalRoleSnapshot } from '@ec-clinical/platform-knowledge';
import { createScenarioRegistry, loadBuiltinScenarios, type ScenarioRegistry } from '../src/scenarios/scenario-registry.js';
import { draft, withDescriptor, type TestDraft } from './helpers.js';

const operator: Principal = { actorId: 'session:app-accountability-test', kind: 'operator' };
const errorCode = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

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
    return { launchId: input.launchId ?? 'launch-accountability', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const setup = async (options: ServiceOptions = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-app-accountability-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), new CaptureExecutor(), undefined, options);
  return { root, service };
};

/** dm-listing 的角色快照来自真实知识清单，requirements 含 dbd/dm/medical/stats。 */
const dmListingSnapshot = () =>
  createClinicalRoleSnapshot(
    readClinicalRoleManifests([fileURLToPath(new URL('../../../plugins/dm-listing', import.meta.url))]),
  );

const completeAccountability = {
  businessOwner: 'clinical.dm',
  capabilityLimits: ['能力限制：合成应用，不访问真实项目数据'],
  acceptanceSamples: ['tests/app-accountability.test.ts'],
};

test('defaultScenario must be registered before the application may be declared', async () => {
  const { root, service } = await setup({ scenarios: newRegistry() });
  try {
    assert.throws(
      () => service.registerApp(withDescriptor(draft('app-scenario-unknown'), { defaultScenario: 'dvp.missing' }), operator),
      errorCode('APP_SCENARIO_UNKNOWN'),
    );
    assert.throws(
      () => service.registerApp(withDescriptor(draft('app-scenario-known'), { defaultScenario: 'dvp.produce' }), operator),
      errorCode('APP_SCENARIO_UNKNOWN'),
    );
    const record = service.registerApp(
      withDescriptor(draft('ec.dvp'), { defaultScenario: 'dvp.produce' }),
      operator,
    );
    assert.equal(record.state, 'ACTIVE');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('required clinical roles must exist in the injected role dictionary', async () => {
  const { root, service } = await setup({ roleExists: () => false });
  try {
    const withRoles: TestDraft = { ...draft('app-role-unknown'), clinicalRoles: dmListingSnapshot() };
    assert.throws(() => service.registerApp(withRoles, operator), errorCode('APP_ROLE_UNKNOWN'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
  const { root: root2, service: service2 } = await setup({ roleExists });
  try {
    const withRoles: TestDraft = { ...draft('app-role-known'), clinicalRoles: dmListingSnapshot() };
    const record = service2.registerApp(withRoles, operator);
    assert.equal(record.state, 'ACTIVE');
  } finally {
    service2.close();
    await rm(root2, { recursive: true, force: true });
  }
});

test('ACTIVE requires the accountability triple; missing any item is refused at registration', async () => {
  const { root, service } = await setup();
  try {
    const noAccountability: TestDraft = {
      ...draft('app-no-accountability'),
      descriptor: { ...draft('app-no-accountability').descriptor, accountability: undefined },
    };
    assert.throws(() => service.registerApp(noAccountability, operator), errorCode('APP_ACCOUNTABILITY_INCOMPLETE'));
    assert.throws(
      () => service.registerApp(
        withDescriptor(draft('app-owner-only'), { accountability: { businessOwner: 'clinical.dm' } }),
        operator,
      ),
      errorCode('APP_ACCOUNTABILITY_INCOMPLETE'),
    );
    assert.throws(
      () => service.registerApp(
        withDescriptor(draft('app-no-samples'), {
          accountability: {
            businessOwner: 'clinical.dm',
            capabilityLimits: ['能力限制：合成应用'],
            acceptanceSamples: [],
          },
        }),
        operator,
      ),
      errorCode('APP_ACCOUNTABILITY_INCOMPLETE'),
    );
    const record = service.registerApp(
      withDescriptor(draft('app-complete'), { accountability: completeAccountability }),
      operator,
    );
    assert.equal(record.state, 'ACTIVE');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
