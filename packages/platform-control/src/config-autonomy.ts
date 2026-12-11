/** 部署级自治输入的配置契约：放行档位入参、用量来源清单与抽检策略。
 *  本模块只判定形状、键封闭与取值类型并返回归一化对象；所有拒绝统一为
 *  PLATFORM_CONFIG_INVALID，detail 精确到出错键的路径。 */
import type { AutonomyLevel, ReleaseTierInput, SpotCheckPolicy } from '@ec-clinical/platform-runtime';
import { parseSpotCheckPolicy, SpotCheckError } from '@ec-clinical/platform-runtime';
import { PlatformError } from './registry.js';

/** 放行档位判定中取自部署配置的字段：环境、数据类别、是否受监管、租户上限、签署规则是否已知。
 *  独立性与战绩不在配置里——独立性由场景有无独立复核推出、战绩由运行时履历计算，接
 *  线时补进完整的 ReleaseTierInput。 */
export type ReleaseTierConfig = Pick<
  ReleaseTierInput,
  'environment' | 'dataClass' | 'regulated' | 'tenantCap' | 'signingRulesKnown'
>;

/** 用量报告应到齐的来源清单：来源名不重复，缺省不校验齐全性。 */
export interface UsageConfig {
  expectedSources: string[];
}

const RELEASE_TIER_KEYS = ['environment', 'dataClass', 'regulated', 'tenantCap', 'signingRulesKnown'];

const ENVIRONMENTS: ReadonlySet<string> = new Set(['development', 'production']);
const DATA_CLASSES: ReadonlySet<string> = new Set(['synthetic', 'real']);
const AUTONOMY_LEVELS: ReadonlySet<string> = new Set(['A0', 'A1', 'A2', 'A3']);

/** 放行档位入参校验：键封闭为部署侧的五个字段，除 `tenantCap` 外必填；`independence` 与
 *  `trackRecordMet` 属于运行时计算项，出现在配置里按未知键拒绝。`tenantCap` 缺省表示不设上限。 */
export const validateReleaseTierConfig = (value: unknown): ReleaseTierConfig => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'releaseTier');
  }
  const tier = value as Record<string, unknown>;
  for (const key of Object.keys(tier)) {
    if (!RELEASE_TIER_KEYS.includes(key)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `releaseTier.${key}`);
    }
  }
  const environment = tier.environment;
  if (typeof environment !== 'string' || !ENVIRONMENTS.has(environment)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'releaseTier.environment');
  }
  const dataClass = tier.dataClass;
  if (typeof dataClass !== 'string' || !DATA_CLASSES.has(dataClass)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'releaseTier.dataClass');
  }
  for (const key of ['regulated', 'signingRulesKnown'] as const) {
    if (typeof tier[key] !== 'boolean') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `releaseTier.${key}`);
    }
  }
  const tenantCap = tier.tenantCap;
  if (tenantCap !== undefined && (typeof tenantCap !== 'string' || !AUTONOMY_LEVELS.has(tenantCap))) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'releaseTier.tenantCap');
  }
  return {
    environment: environment as ReleaseTierConfig['environment'],
    dataClass: dataClass as ReleaseTierConfig['dataClass'],
    regulated: tier.regulated as boolean,
    ...(tenantCap !== undefined ? { tenantCap: tenantCap as AutonomyLevel } : {}),
    signingRulesKnown: tier.signingRulesKnown as boolean,
  };
};

/** 用量来源标识：首字符为字母或数字，其后允许 `.` `_` `:` `/` `-`，总长不超过 160。 */
const USAGE_SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

/** 用量配置校验：只允许 `expectedSources` 一个键，清单非空、逐项匹配来源标识且不重复。 */
export const validateUsageConfig = (value: unknown): UsageConfig => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'usage');
  }
  const usage = value as Record<string, unknown>;
  for (const key of Object.keys(usage)) {
    if (key !== 'expectedSources') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `usage.${key}`);
    }
  }
  const raw = usage.expectedSources;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'usage.expectedSources');
  }
  const expectedSources: string[] = [];
  for (const source of raw) {
    if (typeof source !== 'string' || !USAGE_SOURCE_PATTERN.test(source) || expectedSources.includes(source)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'usage.expectedSources');
    }
    expectedSources.push(source);
  }
  return { expectedSources };
};

const SPOT_CHECK_KEYS = ['rateByLevel', 'seed'];

/** 抽检策略校验：键封闭为 `rateByLevel` 与 `seed`，取值口径交给内核 parseSpotCheckPolicy；
 *  内核错误码按出错键折算成 PLATFORM_CONFIG_INVALID 的路径（缺 seed → spotCheck.seed，
 *  比例越界或形状不符 → spotCheck.rateByLevel）。 */
export const validateSpotCheckConfig = (value: unknown): SpotCheckPolicy => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'spotCheck');
  }
  const spotCheck = value as Record<string, unknown>;
  for (const key of Object.keys(spotCheck)) {
    if (!SPOT_CHECK_KEYS.includes(key)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `spotCheck.${key}`);
    }
  }
  try {
    return parseSpotCheckPolicy(spotCheck);
  } catch (error) {
    if (error instanceof SpotCheckError) {
      const key = error.code === 'SPOT_CHECK_SEED_MISSING' ? 'seed' : 'rateByLevel';
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `spotCheck.${key}`);
    }
    throw error;
  }
};
