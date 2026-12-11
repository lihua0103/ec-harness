/** 问题台账的业务键策略适配（QCP-06 装配侧）：应用登记草稿里声明的业务键与类别映射，变成
 *  台账服务要的「按问题种类给出业务键字段名」策略。只做形状校验与转写，不读库、不写库。 */
import type { AppReleaseDraft } from '../store.js';
import { PlatformError } from '../registry.js';

/** 业务键字段名是否合法：非空字符串，且去空白后内部不含空白字符。 */
const isFieldName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && !/\s/.test(value.trim());

/** 从登记草稿取业务键策略：草稿声明的每个类别键（issueCategories 的键）作为一个问题种类，
 *  每个种类给同一份 issueBusinessKeys。没声明业务键、或没声明任何类别键时返回空对象。
 *  业务键声明非法抛 APP_ISSUE_BUSINESS_KEYS_INVALID；类别声明非法抛 APP_ISSUE_CATEGORIES_INVALID。 */
export function issueBusinessKeyPolicyOf(draft: AppReleaseDraft): Record<string, readonly string[]> {
  const descriptor = draft?.descriptor;
  const keys = descriptor?.issueBusinessKeys;
  if (keys === undefined || keys === null) return {};
  if (!Array.isArray(keys) || !keys.every(isFieldName)) {
    throw new PlatformError('APP_ISSUE_BUSINESS_KEYS_INVALID', 'issueBusinessKeys');
  }
  const fields = [...new Set(keys.map((key) => key.trim()))];
  if (fields.length === 0) return {};
  const categories = descriptor?.issueCategories;
  if (categories === undefined || categories === null) return {};
  if (typeof categories !== 'object' || Array.isArray(categories)) {
    throw new PlatformError('APP_ISSUE_CATEGORIES_INVALID', 'issueCategories');
  }
  const policy: Record<string, readonly string[]> = {};
  for (const kind of Object.keys(categories as Record<string, unknown>)) {
    if (!kind.trim()) throw new PlatformError('APP_ISSUE_CATEGORIES_INVALID', kind);
    policy[kind] = fields;
  }
  return policy;
}
