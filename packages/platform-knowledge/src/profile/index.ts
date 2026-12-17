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
  type ProfileRegistrationResult,
  type ProfileImpactRecorder,
} from './register.js';
export type { ProfileCorrectionInput, ProfileCorrectionResult } from './correction.js';
export type { ProfileConfirmInput, RetrievalProfile } from './confirm.js';
