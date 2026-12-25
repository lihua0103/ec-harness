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
  createEdcAdapterRegistry,
  type EdcAdapter,
  type EdcAdapterRegistry,
} from './edc-adapter.js';
export {
  EDC_CONCRETE_ADAPTER_SPECS,
  EdcFamilyAdapterError,
  createConcreteAdapterRegistry,
  createConcreteEdcAdapter,
  type ConcreteEdcAdapter,
  type ConcreteEdcAdapterRegistry,
  type EdcAdaptedFilterResult,
  type EdcAdaptedRecord,
  type EdcFamilyAdapterSpec,
  type EdcFamilyRecord,
  type EdcFieldMapping,
} from './edc-family-adapters.js';
export {
  narrowByEdc,
  filterKnowledgeByEdc,
  type EdcApplicabilityCard,
  type EdcApplicabilityReason,
  type EdcApplicabilityResult,
  type EdcApplicabilityStatus,
  type EdcExclusion,
  type EdcFilterResult,
  type EdcProjectContext,
  type EdcUnknownEntry,
  type EdcUnknownSide,
} from './edc-narrowing.js';
export {
  buildEvidenceTags,
  assertNoProjectIdentity,
  parseEvidenceAttributes,
  type EvidenceAttributes,
  type EvidenceTagError,
  type EvidenceTagInput,
  type ParsedEvidenceAttributes,
} from './evidence-tags.js';
export {
  narrowCandidateByProfile,
  type ApplicabilityUnknown,
  type ProfileNarrowingExclusion,
} from './profile-narrowing.js';
export {
  applicabilityBoundaryOf,
  applicabilityUpdateRoute,
  sameApplicabilityBoundary,
  type ApplicabilityBoundary,
  type ApplicabilityUpdateRoute,
} from './boundary.js';
