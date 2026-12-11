/** 项目档案出口（PRJ）：档案对象与置信度判定、修订登记、人工更正与审计。 */
export {
  PROFILE_FIELD_KEYS,
  parseProjectProfile,
  parseProfileEvidence,
  confirmedFacts,
  pendingConfirmations,
  toEdcProjectContext,
  gateOnProfile,
  type ProfileConfidence,
  type ProfileEvidence,
  type ProfileField,
  type ProfileFieldKey,
  type ProjectProfile,
  type ProfileGateResult,
} from './project-profile.js';
export {
  registerProfileExtraction,
  profileRevision,
  type ProfileRevisionRecord,
  type ProfileRegistrationInput,
} from './register.js';
export {
  applyCorrection,
  profileAudit,
  type ProfileCorrectionInput,
  type ProfileCorrectionResult,
  type ProfileAuditRow,
} from './correction.js';
export {
  confirmProfile,
  resolveRetrievalProfile,
  type ProfileConfirmInput,
  type RetrievalProfile,
} from './confirm.js';
