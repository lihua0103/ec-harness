/** 权威适用性求值（KNW-21）：日期、法域、条件、现行性的纯函数判定。
 *  显性不符 → 排除并给原因；缺少必要事实 → 待补证；任何输出都不参与排序或加权。 */
import type { ProjectProfile } from '../profile/project-profile.js';
import type { AuthorityCondition, AuthorityConditionField, KnowledgeAuthority } from './authority-meta.js';

/** 权威求值上下文：now 为基准时间（按日比较，只取前 10 位）；jurisdiction 为业务法域
 *  （调用方声明，非驻留区域）；profile 为项目档案（可为 null）。 */
export interface AuthorityContext {
  now: string;
  jurisdiction?: string;
  projectId?: string;
  profile: ProjectProfile | null;
}

/** 权威排除原因：过期、尚未生效、法域不符、条件不符（显性不符，优先于待补证）。 */
export type AuthorityExclusionReason =
  | 'AUTHORITY_EXPIRED'
  | 'AUTHORITY_NOT_YET_EFFECTIVE'
  | 'JURISDICTION_MISMATCH'
  | 'CONDITION_MISMATCH';

/** 权威求值结论：适用（可带现行性未知标注）/ 显性不符排除 / 缺必要事实待补证（字段名列表）。 */
export type AuthorityVerdict =
  | { applicable: true; currencyUnknown?: boolean }
  | { applicable: false; reason: AuthorityExclusionReason }
  | { pending: true; missingFields: string[] };

/** 条件字段的当前值：法域/项目直取上下文，其余取档案字段值；confidenceUnknown = 档案置信度为 unknown。 */
function conditionValueOf(context: AuthorityContext, field: AuthorityConditionField): { value: string | null; confidenceUnknown: boolean } {
  if (field === 'jurisdiction') return { value: context.jurisdiction ?? null, confidenceUnknown: false };
  if (field === 'projectId') return { value: context.projectId ?? null, confidenceUnknown: false };
  const profileField = context.profile?.[field];
  return { value: profileField?.value ?? null, confidenceUnknown: profileField?.confidence === 'unknown' };
}

/** 单条条件判定：取值缺失或置信度 unknown → 'MISSING'（待补证）；eq/in 不中 → 'MISMATCH'；命中 → 'MATCH'。 */
function matchAuthorityCondition(condition: AuthorityCondition, context: AuthorityContext): 'MATCH' | 'MISMATCH' | 'MISSING' {
  const actual = conditionValueOf(context, condition.field);
  if (actual.value === null || actual.confidenceUnknown) return 'MISSING';
  if (condition.op === 'eq') return condition.value === actual.value ? 'MATCH' : 'MISMATCH';
  return condition.value.includes(actual.value) ? 'MATCH' : 'MISMATCH';
}

/** 求值单条权威元数据：无元数据 → 适用（存量条目不受影响）；判定顺序 = 日期 → 法域 → 条件，
 *  首个显性不符即排除（显性不符优先于待补证）；否则有待补证字段则 pending；
 *  全部通过且 regulation 类别现行性未知 → applicable 带 currencyUnknown: true。 */
export function evaluateAuthority(authority: KnowledgeAuthority | undefined, context: AuthorityContext): AuthorityVerdict {
  if (!authority) return { applicable: true };
  const today = context.now.slice(0, 10);
  if (authority.expiresAt !== undefined && authority.expiresAt < today) return { applicable: false, reason: 'AUTHORITY_EXPIRED' };
  if (authority.effectiveFrom !== undefined && authority.effectiveFrom > today)
    return { applicable: false, reason: 'AUTHORITY_NOT_YET_EFFECTIVE' };
  const missingFields: string[] = [];
  if (authority.jurisdiction?.length) {
    if (context.jurisdiction === undefined) missingFields.push('jurisdiction');
    else if (!authority.jurisdiction.includes(context.jurisdiction)) return { applicable: false, reason: 'JURISDICTION_MISMATCH' };
  }
  for (const condition of authority.conditions ?? []) {
    const outcome = matchAuthorityCondition(condition, context);
    if (outcome === 'MISMATCH') return { applicable: false, reason: 'CONDITION_MISMATCH' };
    if (outcome === 'MISSING' && !missingFields.includes(condition.field)) missingFields.push(condition.field);
  }
  if (missingFields.length) return { pending: true, missingFields };
  return authority.currency === 'unknown' && authority.category === 'regulation'
    ? { applicable: true, currencyUnknown: true }
    : { applicable: true };
}
