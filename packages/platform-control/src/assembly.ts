/** DP04: deterministic worker-profile assembly from an already-resolved execution plan.
 *
 *  The execution plan is the single closure authority: required capabilities and each provider's
 *  transitive dependencies have already been resolved to exactly one provider (`plan.ts`), or the
 *  plan was rejected. This module turns that closure into the profile bundle set an installed
 *  provider catalog can actually satisfy. It never consults install order, a "latest" pointer or
 *  a concrete plugin id — callers declare the package that provides each capability, and an
 *  unrelated installed plugin never enters the result.
 *
 *  The same plan + catalog + baseline always produces the same bundle order and closure digest;
 *  a missing provider, a mismatched artifact byte digest, a duplicate provider entry or a bundle
 *  collision fails closed instead of being repaired by ordering.
 */
import { createHash } from 'node:crypto';
import { PlatformError } from './registry.js';
import type { ExecutionPlan } from '@ec-clinical/platform-runtime';

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const PACKAGE_NAME = /^[A-Za-z0-9@][A-Za-z0-9._@/-]{0,199}$/;
const DIGEST = /^[a-f0-9]{64}$/;

const canonical = (value: unknown): string => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  throw new PlatformError('ASSEMBLY_NON_JSON_VALUE');
};
const digestOf = (value: unknown): string => createHash('sha256').update(canonical(value), 'utf8').digest('hex');
const keyOf = (pluginId: string, pluginVersion: string): string => `${pluginId}@${pluginVersion}`;
const packageNameOf = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !PACKAGE_NAME.test(value) || value.includes('..')) {
    throw new PlatformError('ASSEMBLY_PACKAGE_INVALID', field);
  }
  return value;
};
const bundleOf = (value: unknown): string => {
  if (typeof value !== 'string' || !PACKAGE_NAME.test(value) || value.includes('..')) {
    throw new PlatformError('ASSEMBLY_BUNDLE_INVALID', String(value));
  }
  return value;
};

/** One installed provider the deployment can put into the worker profile. The catalog is an
 *  install-time fact: package name, package version and the byte digest of the shipped bundle. */
export interface InstalledProvider {
  pluginId: string;
  pluginVersion: string;
  artifactDigest: string;
  /** npm package that ships the bundle; declared, never inferred from the plugin id. */
  packageName: string;
  /** Bundles the package contributes; defaults to the package name. */
  bundles?: readonly string[];
}

export interface WorkerAssemblyInput {
  plan: ExecutionPlan;
  installed: readonly InstalledProvider[];
  /** Engine-owned baseline bundles, preserved in this exact order (base + sdk-app …). */
  baseBundles: readonly string[];
}

export interface AssembledPlugin {
  pluginId: string;
  pluginVersion: string;
  artifactDigest: string;
  packageName: string;
  bundles: string[];
}

export interface WorkerAssembly {
  /** Baseline bundles followed by exactly the closure's package bundles, no duplicates. */
  bundles: string[];
  plugins: AssembledPlugin[];
  /** Stable identity of this effective assembly; unrelated catalog entries do not move it. */
  closureDigest: string;
}

export function resolveWorkerAssembly(input: WorkerAssemblyInput): WorkerAssembly {
  if (!input || typeof input !== 'object' || !input.plan) {
    throw new PlatformError('ASSEMBLY_INPUT_INVALID', 'plan');
  }
  if (!Array.isArray(input.baseBundles) || input.baseBundles.length === 0) {
    throw new PlatformError('ASSEMBLY_BASE_INVALID');
  }
  const bundles: string[] = [];
  const seenBundles = new Map<string, string>();
  for (const [index, value] of input.baseBundles.entries()) {
    const bundle = bundleOf(value);
    const previous = seenBundles.get(bundle);
    if (previous !== undefined) {
      throw new PlatformError('ASSEMBLY_BUNDLE_CONFLICT', `${previous} vs baseBundles[${index}] (${bundle})`);
    }
    seenBundles.set(bundle, `baseBundles[${index}]`);
    bundles.push(bundle);
  }

  if (!Array.isArray(input.installed)) throw new PlatformError('ASSEMBLY_INPUT_INVALID', 'installed');
  const catalog = new Map<string, InstalledProvider & { bundles: string[] }>();
  for (const [index, provider] of input.installed.entries()) {
    if (!provider || typeof provider !== 'object') throw new PlatformError('ASSEMBLY_PROVIDER_INVALID', `installed[${index}]`);
    if (!IDENTIFIER.test(provider.pluginId) || !IDENTIFIER.test(provider.pluginVersion)) {
      throw new PlatformError('ASSEMBLY_PROVIDER_INVALID', `installed[${index}]`);
    }
    if (!DIGEST.test(provider.artifactDigest)) {
      throw new PlatformError('ASSEMBLY_PROVIDER_INVALID', `${provider.pluginId}: artifactDigest`);
    }
    const packageName = packageNameOf(provider.packageName, `${provider.pluginId}: packageName`);
    const declaredBundles = provider.bundles === undefined ? [packageName] : [...provider.bundles];
    if (declaredBundles.length === 0) throw new PlatformError('ASSEMBLY_BUNDLE_INVALID', provider.pluginId);
    const key = keyOf(provider.pluginId, provider.pluginVersion);
    if (catalog.has(key)) {
      throw new PlatformError('ASSEMBLY_PROVIDER_CONFLICT', key);
    }
    catalog.set(key, { ...provider, packageName, bundles: declaredBundles.map(bundleOf) });
  }

  const selected: AssembledPlugin[] = [];
  const byPlugin = new Map<string, AssembledPlugin>();
  for (const capability of input.plan.capabilities) {
    const key = keyOf(capability.pluginId, capability.pluginVersion);
    const provider = catalog.get(key);
    if (!provider) throw new PlatformError('ASSEMBLY_PROVIDER_MISSING', key);
    if (provider.artifactDigest !== capability.artifactDigest) {
      throw new PlatformError(
        'ASSEMBLY_ARTIFACT_MISMATCH',
        `${key}: plan=${capability.artifactDigest} installed=${provider.artifactDigest}`,
      );
    }
    const previous = byPlugin.get(capability.pluginId);
    if (previous) {
      // The plan already rejects two versions/artifacts for one plugin; a different package for
      // the same plugin would put two copies of one bundle in a single profile.
      if (previous.packageName !== provider.packageName ||
          previous.bundles.join('\u0000') !== provider.bundles.join('\u0000')) {
        throw new PlatformError('ASSEMBLY_PACKAGE_CONFLICT', capability.pluginId);
      }
      continue;
    }
    const plugin: AssembledPlugin = {
      pluginId: capability.pluginId,
      pluginVersion: capability.pluginVersion,
      artifactDigest: capability.artifactDigest,
      packageName: provider.packageName,
      bundles: [...provider.bundles],
    };
    byPlugin.set(plugin.pluginId, plugin);
    selected.push(plugin);
  }
  selected.sort((a, b) => a.pluginId.localeCompare(b.pluginId));

  for (const plugin of selected) {
    for (const bundle of plugin.bundles) {
      const previous = seenBundles.get(bundle);
      if (previous !== undefined) {
        throw new PlatformError('ASSEMBLY_BUNDLE_CONFLICT', `${previous} vs ${plugin.pluginId} (${bundle})`);
      }
      seenBundles.set(bundle, plugin.pluginId);
      bundles.push(bundle);
    }
  }

  const closureDigest = digestOf({
    planDigest: input.plan.planDigest,
    baseBundles: bundles.slice(0, input.baseBundles.length),
    plugins: selected,
  });
  return {
    bundles,
    plugins: selected.map((plugin) => ({ ...plugin, bundles: [...plugin.bundles] })),
    closureDigest,
  };
}