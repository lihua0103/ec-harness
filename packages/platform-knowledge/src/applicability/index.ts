/** EDC 适用性子路径出口：族注册表与别名归一、适用收窄、去项目化证据标签。 */
export {
  EDC_FAMILIES_V1,
  EDC_WILDCARD,
  createEdcFamilyRegistry,
  type EdcFamilyDefinition,
  type EdcFamilyNames,
  type EdcFamilyRegistry,
  type EdcRegistryError,
} from './edc-families.js';
export {
  narrowByEdc,
  filterKnowledgeByEdc,
  type EdcApplicabilityCard,
  type EdcApplicabilityReason,
  type EdcApplicabilityResult,
  type EdcExclusion,
  type EdcFilterResult,
  type EdcProjectContext,
} from './edc-narrowing.js';
export {
  buildEvidenceTags,
  assertNoProjectIdentity,
  type EvidenceTagError,
  type EvidenceTagInput,
} from './evidence-tags.js';
export { narrowCandidateByProfile, type ProfileNarrowingExclusion } from './profile-narrowing.js';
