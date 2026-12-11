/** 权威元数据子路径出口（KNW-21）：解析校验、适用性求值、跨权威升级推导。 */
export {
  parseKnowledgeAuthority,
  AUTHORITY_CATEGORIES,
  AUTHORITY_CONDITION_FIELDS,
  type AuthorityCategory,
  type AuthorityCondition,
  type AuthorityConditionField,
  type KnowledgeAuthority,
} from './authority-meta.js';
export {
  evaluateAuthority,
  type AuthorityContext,
  type AuthorityExclusionReason,
  type AuthorityVerdict,
} from './evaluate.js';
export { deriveAuthorityEscalations, type AuthorityEscalation } from './escalation.js';
