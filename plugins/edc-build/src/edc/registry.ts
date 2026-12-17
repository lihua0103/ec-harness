/** 适配器注册表：族 id 合法性经 @ec-clinical/platform-knowledge/applicability 校验
 *  （未知族 EDC_FAMILY_UNKNOWN），已注册族里只有 rave 有实现，其余族返回 fail-closed 占位。 */
import { EDC_FAMILIES_V1, createEdcFamilyRegistry } from '@ec-clinical/platform-knowledge/applicability';
import { EdcBuildError } from '../errors.js';
import type { EdcBuildAdapter } from './types.js';
import { raveAdapter } from './rave/adapter.js';

const families = createEdcFamilyRegistry(EDC_FAMILIES_V1);
const implemented = new Map<string, EdcBuildAdapter>([['rave', raveAdapter]]);

function notImplemented(familyId: string): EdcBuildAdapter {
  return {
    familyId,
    isImplemented: false,
    async parseTemplate(): Promise<never> {
      throw new EdcBuildError('EDC_ADAPTER_NOT_IMPLEMENTED', `EDC 族「${familyId}」的构建适配器尚未实现，拒绝猜测族格式`);
    },
    async emit(): Promise<never> {
      throw new EdcBuildError('EDC_ADAPTER_NOT_IMPLEMENTED', `EDC 族「${familyId}」的构建适配器尚未实现，拒绝猜测族格式`);
    },
    dimensions(): never {
      throw new EdcBuildError('EDC_ADAPTER_NOT_IMPLEMENTED', `EDC 族「${familyId}」的构建适配器尚未实现，拒绝猜测族格式`);
    },
  };
}

/** 按族 id/别名取适配器；未知族抛 EDC_FAMILY_UNKNOWN（fail-closed）。 */
export function edcBuildAdapterFor(familyId: string): EdcBuildAdapter {
  let normalized: string;
  try {
    normalized = families.normalize(familyId);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'EDC_FAMILY_UNKNOWN') {
      throw new EdcBuildError('EDC_FAMILY_UNKNOWN', `未知 EDC 族「${familyId}」：不在九族注册表内`);
    }
    throw error;
  }
  return implemented.get(normalized) ?? notImplemented(normalized);
}
