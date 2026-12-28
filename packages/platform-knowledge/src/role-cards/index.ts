/** 角色卡子路径出口：只做 re-export，不新增逻辑。 */
export { ROLE_DICTIONARY_V1 } from './role-dictionary.v1.js';
export { ROLE_CARDS_V2 } from './role-cards.v2.js';
export { ROLE_CARD_STAT_PROGRAMMER_V2 } from './role-card-stat-programmer.v2.js';
export { ROLE_CARD_EDC_BUILDER_V2 } from './role-card-edc-builder.v2.js';
export { ROLE_CARD_KNOWLEDGE_ENGINEER_V2 } from './role-card-knowledge-engineer.v2.js';
export {
  parseRoleDictionary,
  loadRoleDictionary,
  type RoleDictionaryV1,
  type RoleDictionaryEntryV1,
  type RolePhase,
} from './dictionary.js';
export {
  normalizeCardV2,
  parseRoleCardV2,
  type ClinicalRoleCardV2,
  type RoleCardProvider,
  type RoleCardKnowledgeLens,
  type RoleCardChecklist,
  type RoleCardHandoff,
  type RoleCardDecisionRights,
  type RoleCardIndependence,
  type RoleCardVerification,
} from './card-v2.js';
export {
  knowledgeLensForFamily,
  roleLensRunBindingOf,
  verifyRoleLensRunBinding,
  type RoleCard,
  type RoleLensRunBinding,
} from './knowledge-lens.js';
export {
  createClinicalRoleSnapshotV2,
  parseClinicalRoleSnapshotV2,
  type ClinicalRoleSnapshotV2,
} from './snapshot-v2.js';
export { assertRoleCardsUsable, assertVerified } from './enablement.js';

export {
  roleExperienceBundleOf,
  roleExperienceGuidance,
  roleKnowledgeTopics,
  roleHasTrait,
  isIndependentReviewRole,
  roleCatalogueHas,
  roleCatalogueForPlanner,
  ROLE_EXPERIENCE_STANDARD_IDS,
  type RoleExperienceBundle,
  type RoleCatalogueEntry,
  type RoleTrait,
} from './role-experience.js';
export { deriveRoleExperienceCard, traitsOfCard } from './role-card-derivation.js';
export {
  ROLE_CARD_VALIDATION_RECEIPT_SCHEMA,
  ROLE_CARD_VALIDATOR_ROLE,
  ROLE_CARD_VALIDATION_CHECKS,
  roleCardContentDigest,
  validateRoleCardExperience,
  createRoleCardValidationReceipt,
  parseRoleCardValidationReceipt,
  verifyRoleCardValidationReceipt,
  type RoleCardValidationCheck,
  type RoleCardValidationReceipt,
  type RoleCardValidationResult,
} from './role-card-validation.js';
export { ROLE_CARD_VALIDATION_RECEIPTS } from './receipts.v1.js';
