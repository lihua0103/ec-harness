/** 共享知识范围（KNW-16）：知识条目可声明共享范围，写入台账时随条目一并记录。
 *  范围三类：不共享（none，留在原 plugin/project）、项目内共享（project）、组织内共享（organization）。
 *  核心规则：跨 project/plugin 提升到 shared 是另建 ID 的独立路径，原地扩大范围一律拒绝；
 *  未声明范围按「不共享」归一。纯函数 + 类型：无存储、无外部副作用。 */
import { PlatformError } from '../registry.js';

/** 共享范围：由窄到宽为 none（不共享）、project（项目内共享）、organization（组织内共享）。 */
export type SharedScope = 'none' | 'project' | 'organization';

/** 合法范围的封闭清单，顺序即由窄到宽。 */
export const SHARED_SCOPES: readonly SharedScope[] = ['none', 'project', 'organization'];

/** 判断是否为合法范围。输入：任意值；返回：类型守卫，任何输入都不抛。 */
export function isValidSharedScope(value: unknown): value is SharedScope {
  return typeof value === 'string' && (SHARED_SCOPES as readonly string[]).includes(value);
}

/** 归一一个范围声明：缺省（undefined/null/空串）视为「不共享」，大小写与首尾空白归一后仍须落在清单内。
 *  输入：任意值；返回：合法 SharedScope；非法值抛 INTEGRATION_SHARED_SCOPE_INVALID，不静默回落。 */
export function normalizeSharedScope(value: unknown): SharedScope {
  if (value === undefined || value === null) return 'none';
  if (typeof value === 'string' && value.trim() === '') return 'none';
  const folded = typeof value === 'string' ? value.trim().toLowerCase() : value;
  if (isValidSharedScope(folded)) return folded;
  throw new PlatformError('INTEGRATION_SHARED_SCOPE_INVALID', String(value));
}

/** 台账写入可携带的范围字段：scope 必填，缺省已归一为「不共享」。 */
export interface LedgerWriteScopeField {
  scope: SharedScope;
}

/** 把范围校验后折叠成可直接并入台账写入记录的范围字段。输入：任意声明值；
 *  返回：新的 { scope } 对象；非法值抛 PlatformError；无副作用。 */
export function ledgerScopeField(scope: unknown): LedgerWriteScopeField {
  return { scope: normalizeSharedScope(scope) };
}

/** 判断一次范围变更是否原地扩大。输入：原范围与新范围（都按 normalizeSharedScope 归一）；
 *  返回：新范围否宽于原范围为 true。原地扩大在 KNW-16 下必须走另建 ID 的晋升路径。 */
export function isSharedScopeWidening(previous: unknown, next: unknown): boolean {
  const from = SHARED_SCOPES.indexOf(normalizeSharedScope(previous));
  const to = SHARED_SCOPES.indexOf(normalizeSharedScope(next));
  return to > from;
}

/** 同一条目上的范围变更护栏：不扩大则返回归一后的新范围，原地扩大抛
 *  INTEGRATION_SHARED_SCOPE_WIDENING。输入：原范围与新范围；返回：SharedScope；失败抛 PlatformError。 */
export function guardSharedScopeChange(previous: unknown, next: unknown): SharedScope {
  const scope = normalizeSharedScope(next);
  if (isSharedScopeWidening(previous, scope)) throw new PlatformError('INTEGRATION_SHARED_SCOPE_WIDENING');
  return scope;
}
