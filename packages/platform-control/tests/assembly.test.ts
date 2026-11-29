/** DP04: the worker profile is assembled from the resolved plan closure, deterministically and
 *  fail-closed. No install order, no "latest", no concrete plugin-id branch. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveExecutionPlan, type ApplicationRelease, type CapabilityProvider } from '@ec-clinical/platform-runtime';
import { resolveWorkerAssembly, type InstalledProvider } from '../src/assembly.js';
import { PlatformError } from '../src/registry.js';

const provider = (
  id: string,
  version: string,
  dependencies: Array<{ capabilityId: string; version: string }> = [],
): CapabilityProvider => ({
  capabilityId: id,
  version,
  pluginId: `plugin-${id}`,
  pluginVersion: version,
  artifactDigest: 'a'.repeat(64),
  protocolVersion: '1',
  inputSchemaVersion: `in-${version}`,
  outputSchemaVersion: `out-${version}`,
  dependencies,
});

const release = (providers: CapabilityProvider[]): ApplicationRelease => ({
  appId: 'app-listing',
  version: '1.0.0',
  runtimeBundleDigest: 'b'.repeat(64),
  requiredCapabilities: [{ capabilityId: 'listing', version: '1.0.0' }],
  providers,
});

const installed = (id: string, version: string, overrides: Partial<InstalledProvider> = {}): InstalledProvider => ({
  pluginId: `plugin-${id}`,
  pluginVersion: version,
  artifactDigest: 'a'.repeat(64),
  packageName: `@ec/${id}`,
  ...overrides,
});

const baseBundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'];
const plan = (providers = [provider('listing', '1.0.0', [{ capabilityId: 'workbook', version: '2.0.0' }]), provider('workbook', '2.0.0')]) =>
  resolveExecutionPlan(release(providers));

const error = (code: string) => (thrown: unknown) =>
  thrown instanceof PlatformError && thrown.code === code;

test('DP04: the closure determines the bundle set, independent of catalog order and install order', () => {
  const catalog = [installed('workbook', '2.0.0'), installed('listing', '1.0.0')];
  const first = resolveWorkerAssembly({ plan: plan(), installed: catalog, baseBundles });
  const second = resolveWorkerAssembly({ plan: plan(), installed: [...catalog].reverse(), baseBundles });
  assert.deepEqual(first.bundles, [
    '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', '@ec/listing', '@ec/workbook',
  ]);
  assert.equal(second.closureDigest, first.closureDigest);
  assert.deepEqual(second.plugins.map((plugin) => plugin.pluginId), ['plugin-listing', 'plugin-workbook']);
});

test('DP04: an unrelated installed plugin never enters the execution closure', () => {
  const withUnrelated = resolveWorkerAssembly({
    plan: plan(),
    installed: [installed('listing', '1.0.0'), installed('workbook', '2.0.0'), installed('unrelated', '9.9.9')],
    baseBundles,
  });
  const without = resolveWorkerAssembly({
    plan: plan(),
    installed: [installed('listing', '1.0.0'), installed('workbook', '2.0.0')],
    baseBundles,
  });
  assert.deepEqual(withUnrelated.bundles, without.bundles);
  assert.equal(withUnrelated.closureDigest, without.closureDigest);
  assert.ok(!withUnrelated.bundles.includes('@ec/unrelated'));
});

test('DP04: same input yields the same effective assembly; a different plan yields a different identity', () => {
  const first = resolveWorkerAssembly({ plan: plan(), installed: [installed('listing', '1.0.0'), installed('workbook', '2.0.0')], baseBundles });
  const again = resolveWorkerAssembly({ plan: plan(), installed: [installed('listing', '1.0.0'), installed('workbook', '2.0.0')], baseBundles });
  assert.equal(again.closureDigest, first.closureDigest);
  assert.deepEqual(again.bundles, first.bundles);
  const narrower = resolveWorkerAssembly({
    plan: resolveExecutionPlan(release([provider('listing', '1.0.0')])),
    installed: [installed('listing', '1.0.0'), installed('workbook', '2.0.0')],
    baseBundles,
  });
  assert.notEqual(narrower.closureDigest, first.closureDigest);
  assert.ok(!narrower.bundles.includes('@ec/workbook'));
});

test('DP04: missing providers, byte mismatches and duplicate catalog entries fail closed', () => {
  assert.throws(
    () => resolveWorkerAssembly({ plan: plan(), installed: [installed('listing', '1.0.0')], baseBundles }),
    error('ASSEMBLY_PROVIDER_MISSING'),
  );
  assert.throws(
    () => resolveWorkerAssembly({
      plan: plan(),
      installed: [installed('listing', '1.0.0', { artifactDigest: 'c'.repeat(64) }), installed('workbook', '2.0.0')],
      baseBundles,
    }),
    error('ASSEMBLY_ARTIFACT_MISMATCH'),
  );
  assert.throws(
    () => resolveWorkerAssembly({
      plan: plan(),
      installed: [installed('listing', '1.0.0'), installed('listing', '1.0.0')],
      baseBundles,
    }),
    error('ASSEMBLY_PROVIDER_CONFLICT'),
  );
});

test('DP04: malformed baseline, package or bundle facts fail before any profile is written', () => {
  const catalog = [installed('listing', '1.0.0'), installed('workbook', '2.0.0')];
  assert.throws(() => resolveWorkerAssembly({ plan: plan(), installed: catalog, baseBundles: [] }), error('ASSEMBLY_BASE_INVALID'));
  assert.throws(
    () => resolveWorkerAssembly({ plan: plan(), installed: catalog, baseBundles: ['@base/a', '@base/a'] }),
    error('ASSEMBLY_BUNDLE_CONFLICT'),
  );
  assert.throws(
    () => resolveWorkerAssembly({
      plan: plan(),
      installed: [installed('listing', '1.0.0', { packageName: '../escape' }), installed('workbook', '2.0.0')],
      baseBundles,
    }),
    error('ASSEMBLY_PACKAGE_INVALID'),
  );
  assert.throws(
    () => resolveWorkerAssembly({
      plan: plan(),
      installed: [installed('listing', '1.0.0', { bundles: ['@ec/shared'] }), installed('workbook', '2.0.0', { bundles: ['@ec/shared'] })],
      baseBundles,
    }),
    error('ASSEMBLY_BUNDLE_CONFLICT'),
  );
});

test('DP04: one plugin package serving two capabilities keeps a single bundle entry', () => {
  const shared = provider('listing', '1.0.0');
  const other = { ...provider('workbook', '2.0.0') };
  const sharedPlan = resolveExecutionPlan({
    appId: 'app-shared',
    version: '1.0.0',
    runtimeBundleDigest: 'b'.repeat(64),
    requiredCapabilities: [
      { capabilityId: 'listing', version: '1.0.0' },
      { capabilityId: 'workbook', version: '2.0.0' },
    ],
    providers: [shared, { ...other, pluginId: 'plugin-listing', pluginVersion: '1.0.0' }],
  });
  const assembly = resolveWorkerAssembly({
    plan: sharedPlan,
    installed: [installed('listing', '1.0.0')],
    baseBundles,
  });
  assert.deepEqual(assembly.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', '@ec/listing']);
  assert.equal(assembly.plugins.length, 1);
});