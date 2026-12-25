/** Platform knowledge bundle entry: exports the core service, contracts and schema types. */
export * from './service.js';
export * from './schema.js';
export * from './claims/claim-digest.js';
export * from './claims/activation-evidence.js';
export * from './consumption/license.js';
export * from './consumption/activation.js';
export * from './triage/learning-triage.js';
export * from './usage/usage-facts.js';
export * from './retrieval/retrieval-call-ledger.js';
export * from './i18n/translation-freshness.js';
export * from './revocation/watermark.js';
export * from './lens/validation-lens.js';
export * from './safety.js';
export * from './hygiene.js';
export * from './knowledge-reasoning.js';
export * from './manifest.js';
export * from './clinicalRoles.js';
export * from './clinicalRoleJudgment.js';
export * from './scope.js';
export * from './identity-scope.js';
export * from './evidence.js';
export * from './preferences.js';
export * from './learning.js';
export * from './learning/clinical-patterns.js';
export * from './learning/learning-signal-dispatch.js';
export * from './feedback.js';
export { KnowledgeStore, searchText, AUDIT_GENESIS, auditEventHash, AUDIT_ANCHOR_INTERVAL } from './store.js';
export type {
  CitationRecord,
  ProjectionRecord,
  ProjectionOutcome,
  ReceiptRecord,
  ValidationRequestRow,
  ReceiptPermissionRow,
  ValidationOutcomeRow,
  ValidationOutcomeKind,
  // REG-07：审计链独立受控锚点（库外只增写入面）的合同类型。
  AuditAnchorSink,
  AuditAnchorRecord,
  ExternalAuditAnchorEntry,
  AuditChainExternalReport,
} from './store.js';
export { FileAuditAnchorSink } from './audit-anchor-file.js';
export * from './corpus.js';
export { verifySnapshotDigest } from './snapshot-readonly.js';
export type { KnowledgeSnapshot, ReadOnlySnapshot } from './snapshot-readonly.js';
export { computeSnapshotDigest, readSnapshot } from './pg/snapshot-readonly.js';
export * from './validation-protocol.js';
export * from './knowledge-seeds.js';
export * from './access.js';
export * from './binding.js';
export * from './retrieval.js';
export * from './context-assembly.js';
export * from './consume.js';
export {
  createKnowledgeServiceServer,
  headerIdentityAuthenticator,
  credentialAuthenticator,
  knowledgeServiceDecisionIdOf,
  servicePresentationDenial,
  SERVICE_ROUTES,
  knowledgeErrorStatus,
} from './http.js';
export type {
  KnowledgeAuthenticator,
  KnowledgeServiceDecisionRecord,
  KnowledgeServiceServerOptions,
  KnowledgeServiceCredential,
} from './http.js';
export { ACCEPTANCE_OPS, AcceptanceError, buildAcceptanceSuite, evaluateAcceptance, jsonPointer, loadAcceptanceEvidence } from './acceptance.js';
export type { AcceptanceCheck, AcceptanceEvidence, AcceptanceGuard, AcceptanceOp, AcceptanceSpec } from './acceptance.js';
