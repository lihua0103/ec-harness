/** 自治输入的六个部署配置键（岗位/项目/接力过渡文件、放行档位入参、用量来源清单、抽检策略）：
 *  合法配置经 validateConfig 往返不变；未知子键与坏值按 PLATFORM_CONFIG_INVALID 指明路径。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../src/config.js';

/** 六个键齐全的合法配置；releaseTier 只含部署侧五个字段。 */
const full = {
  postDirectory: { file: '/deploy/posts.json' },
  projectDirectory: { file: 'directories/projects.json' },
  relayDirectory: { file: '/deploy/relays.json' },
  releaseTier: {
    environment: 'production',
    dataClass: 'real',
    regulated: false,
    tenantCap: 'A2',
    signingRulesKnown: true,
  },
  usage: { expectedSources: ['gateway', 'worker:default', 'batch/a.b-c'] },
  spotCheck: { rateByLevel: { A2: 0.2, A3: 0.05 }, seed: 'tenant-a-seed' },
};

/** 断言 validateConfig 以 PLATFORM_CONFIG_INVALID 拒绝，且 detail 为给定路径。 */
const rejects = (config: unknown, path: string): Promise<void> =>
  assert.rejects(
    async () => validateConfig(config),
    (error: unknown) =>
      error instanceof Error
      && (error as { code?: string }).code === 'PLATFORM_CONFIG_INVALID'
      && error.message === path,
    `expected PLATFORM_CONFIG_INVALID at ${path}`,
  );

test('all six keys: a valid configuration round-trips unchanged', () => {
  const config = validateConfig(full);
  assert.deepEqual(config.postDirectory, full.postDirectory);
  assert.deepEqual(config.projectDirectory, full.projectDirectory);
  assert.deepEqual(config.relayDirectory, full.relayDirectory);
  assert.deepEqual(config.releaseTier, full.releaseTier);
  assert.deepEqual(config.usage, full.usage);
  assert.deepEqual(config.spotCheck, full.spotCheck);
});

test('all six keys: absent configuration yields none of them in the result', () => {
  const config = validateConfig({});
  for (const key of ['postDirectory', 'projectDirectory', 'relayDirectory', 'releaseTier', 'usage', 'spotCheck']) {
    assert.equal(Object.hasOwn(config, key), false, `${key} must be absent`);
  }
});

test('directories: an unknown subkey is rejected with the subkey path', async () => {
  await rejects({ postDirectory: { file: 'a.json', path: 'b' } }, 'postDirectory.path');
  await rejects({ projectDirectory: { file: 'a.json', url: 'b' } }, 'projectDirectory.url');
  await rejects({ relayDirectory: { file: 'a.json', entries: [] } }, 'relayDirectory.entries');
});

test('directories: a non-object or empty file is rejected at the key path', async () => {
  await rejects({ postDirectory: 'a.json' }, 'postDirectory');
  await rejects({ projectDirectory: { file: '' } }, 'projectDirectory.file');
  await rejects({ relayDirectory: { file: 7 } }, 'relayDirectory.file');
});

test('releaseTier: independence and trackRecordMet are runtime inputs, rejected as unknown keys', async () => {
  await rejects(
    { releaseTier: { ...full.releaseTier, independence: 'deterministic' } },
    'releaseTier.independence',
  );
  await rejects(
    { releaseTier: { ...full.releaseTier, trackRecordMet: true } },
    'releaseTier.trackRecordMet',
  );
});

test('releaseTier: an unknown subkey is rejected with the subkey path', async () => {
  await rejects({ releaseTier: { ...full.releaseTier, tenantId: 't1' } }, 'releaseTier.tenantId');
});

test('releaseTier: a missing or badly typed field is rejected at its path', async () => {
  const { signingRulesKnown: _dropped, ...withoutSigningRules } = full.releaseTier;
  await rejects({ releaseTier: withoutSigningRules }, 'releaseTier.signingRulesKnown');
  await rejects({ releaseTier: { ...full.releaseTier, environment: 'staging' } }, 'releaseTier.environment');
  await rejects({ releaseTier: { ...full.releaseTier, dataClass: 'mixed' } }, 'releaseTier.dataClass');
  await rejects({ releaseTier: { ...full.releaseTier, regulated: 'yes' } }, 'releaseTier.regulated');
  await rejects({ releaseTier: { ...full.releaseTier, tenantCap: 'A4' } }, 'releaseTier.tenantCap');
});

test('releaseTier: tenantCap is optional and stays absent when omitted', () => {
  const { tenantCap: _dropped, ...withoutCap } = full.releaseTier;
  const config = validateConfig({ releaseTier: withoutCap });
  assert.deepEqual(config.releaseTier, withoutCap);
});

test('usage: an unknown subkey is rejected with the subkey path', async () => {
  await rejects({ usage: { expectedSources: ['gateway'], window: 'day' } }, 'usage.window');
});

test('usage: empty, non-string, malformed or duplicated sources are rejected', async () => {
  await rejects({ usage: { expectedSources: [] } }, 'usage.expectedSources');
  await rejects({ usage: { expectedSources: 'gateway' } }, 'usage.expectedSources');
  await rejects({ usage: { expectedSources: ['gateway', 7] } }, 'usage.expectedSources');
  await rejects({ usage: { expectedSources: ['-gateway'] } }, 'usage.expectedSources');
  await rejects({ usage: { expectedSources: ['gateway', 'gateway'] } }, 'usage.expectedSources');
});

test('spotCheck: an unknown subkey is rejected with the subkey path', async () => {
  await rejects({ spotCheck: { ...full.spotCheck, window: 'day' } }, 'spotCheck.window');
});

test('spotCheck: a missing or empty seed and out-of-range rates are rejected at their path', async () => {
  await rejects({ spotCheck: { rateByLevel: { A2: 0.2 } } }, 'spotCheck.seed');
  await rejects({ spotCheck: { rateByLevel: { A2: 0.2 }, seed: '' } }, 'spotCheck.seed');
  await rejects({ spotCheck: 'tenant-a-seed' }, 'spotCheck');
  await rejects({ spotCheck: { rateByLevel: 0.5, seed: 's' } }, 'spotCheck.rateByLevel');
  await rejects({ spotCheck: { rateByLevel: { A2: 1.5 }, seed: 's' } }, 'spotCheck.rateByLevel');
  await rejects({ spotCheck: { rateByLevel: { A3: -0.1 }, seed: 's' } }, 'spotCheck.rateByLevel');
  await rejects({ spotCheck: { rateByLevel: { A2: '0.2' }, seed: 's' } }, 'spotCheck.rateByLevel');
});

test('spotCheck: rateByLevel is optional and stays absent when omitted', () => {
  const config = validateConfig({ spotCheck: { seed: 'tenant-a-seed' } });
  assert.deepEqual(config.spotCheck, { rateByLevel: {}, seed: 'tenant-a-seed' });
});

test('an unknown top-level key is still rejected', async () => {
  await rejects({ ...full, autonomyDirectory: { file: 'a.json' } }, 'autonomyDirectory');
});
