import type { AppReleaseDraft } from '../src/store.js';
import type { AppAccountability } from '../src/registry.js';

/** 登记即 ACTIVE，问责三要素是 ACTIVE 的前置条件；测试夹具的描述符带上场景/问责扩展字段，
 *  使既有用例在新规则下仍能走到 ACTIVE。问责允许以残缺形态出现——残缺正是登记边界要拒绝的。 */
export type TestDraft = AppReleaseDraft & {
  descriptor: AppReleaseDraft['descriptor'] & {
    defaultScenario?: string;
    accountability?: Partial<AppAccountability>;
  };
};

export const provider = (
  id: string,
  version: string,
  dependencies: Array<{ capabilityId: string; version: string }> = [],
) => ({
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

/** 在合成夹具的描述符上补场景/问责扩展字段（封闭校验在 validateDraft）。 */
export function withDescriptor(
  base: TestDraft,
  patch: { defaultScenario?: string; accountability?: Partial<AppAccountability> },
): TestDraft {
  return { ...base, descriptor: { ...base.descriptor, ...patch } };
}

export function draft(id = 'listing', version = '1.0.0'): TestDraft {
  return {
    descriptor: {
      appId: id,
      version,
      displayName: 'Listing',
      description: 'Synthetic application for control-plane tests.',
      listingTypes: ['Manual', 'Medical', 'PK', 'Report'],
      accountability: {
        businessOwner: 'clinical.dm',
        capabilityLimits: ['控制面测试合成应用：不访问真实项目数据'],
        acceptanceSamples: ['tests/registry.test.ts'],
      },
    },
    requiredCapabilities: [{ capabilityId: 'listing', version: '1.0.0' }],
    providers: [provider('listing', '1.0.0')],
    runtimeBundleDigest: 'b'.repeat(64),
  };
}

/** A synthetic DVP-family draft: same release contract, but the descriptor declares no Listing
 *  fields at all. The frozen-input tests use it to prove the platform faithfully carries an
 *  application's own input — never injecting Listing semantics the app did not declare. */
export function dvpDraft(id = 'dm-dvp', version = '1.0.0'): TestDraft {
  return {
    descriptor: {
      appId: id,
      version,
      displayName: 'DVP',
      description: 'Synthetic DVP application for control-plane tests.',
      accountability: {
        businessOwner: 'clinical.dm-lead',
        capabilityLimits: ['控制面测试合成应用：不访问真实项目数据'],
        acceptanceSamples: ['tests/registry.test.ts'],
      },
    },
    requiredCapabilities: [{ capabilityId: 'dvp', version: '1.0.0' }],
    providers: [provider('dvp', '1.0.0')],
    runtimeBundleDigest: 'c'.repeat(64),
  };
}
