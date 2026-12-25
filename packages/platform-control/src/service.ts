/** Control-plane service: application registry + persistent runs + supervisor-facing transitions.
 *  It never imports or executes application code; a worker executor is an external dependency. */
import type { ExecutionPlan, OrchestrationPlan, PlanStep } from '@ec-clinical/platform-runtime';
import type { OutcomeFact, RunEvent, RunSnapshot } from '@ec-clinical/platform-runtime';
import type { GlobalStopState, RoutingInput } from '@ec-clinical/platform-runtime';
import { RunError, SUBJECT_ID_PATTERNS, detectSubjectLevelData, parseDecisionPolicy, parseOrchestrationPlan, classifyModelFinish, failureHandoffContent, readableFailureMessage, nextGatewayAction, assertModelSwitchAuthorized, GatewayFailureError, redactThresholdRewrites } from '@ec-clinical/platform-runtime';
import { randomUUID, createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import {
  AuthorizationError,
  LocalOperatorPolicy,
  type KnowledgeDeploymentScope,
  type KnowledgeTenantScope,
  type PlatformAction,
  type PlatformPolicy,
  type Principal,
} from './policy.js';
import type { RunAuthorizationVerdict } from './runs.js';
import { ApplicationRegistry, PlatformError, identifier, isWorkerNotStarted } from './registry.js';
import { assertTrustedCaseMatchesWork, withInternalTrustedCaseBinding } from './learning/trusted-case-binding.js';
import type { ScenarioAwareDescriptor } from './registry.js';
import { PgConnection } from './pg/pg-connection.js';
import type { AuditListQuery } from './autonomy/audit-routes.js';
import { lockWithdrawal, pendingWithdrawalRows, projectAuditRows, uncertainWithdrawalCount } from './pg/store/misc-crud.js';
import type { RunCommandMessage } from './command-outbox-store.js';
import { RUN_COMMAND_DUE_FILTER_SQL, ensureRunCommandIntentColumns } from './command-outbox-store.js';
import { assetCatalogAdmit } from './enterprise/asset-catalog.js';
import {
  assetCatalogApprove,
  assetCatalogList,
  assetCatalogRegister,
  assetCatalogRetire,
  type AssetCatalogInput,
  type AssetCatalogRecord,
  type AssetStatus,
  type AssetType,
} from './enterprise/asset-catalog.js';
import {
  assetImpactActionsOf,
  parseAssetImpact,
  planAssetImpact,
  recordAssetImpactAction,
  type AssetImpactAction,
  type AssetImpactStatus,
} from './enterprise/asset-impact.js';
import { clearProcessCaches } from './cache-registry.js';
import { ClinicalReviewGate, lockReviewRun } from './review/clinical-review.js';
import { EmergencyBanRegistry, type BannedStepSettle, type EmergencyBanRecord } from './release/emergency-ban.js';
import { applyDefaultPointer, promoteDefaultPointer, readDefaultPointer } from './release/default-pointer.js';
import { admitRelease, releaseTierInputOf, type ReleaseAdmission } from './delivery/release-admission.js';
import { releaseReceiptInsert } from './release-receipt-store.js';
import { assertSignerNotProxy, classifySignoffTickets, type SignoffTicket } from './release/signoff-classification.js';
import type { ReleaseTierConfig } from './config-autonomy.js';
import { planSeal, downloadVerdict } from './delivery/versioned-delivery-adapter.js';
import { createServerFinalReceiptSources } from './delivery/final-receipt-sources.js';
import type { FinalReceiptEvidenceSources } from './delivery/final-receipt-evidence.js';
import { alertThresholds, evaluateAlerts, type AlertSignal, type AlertThresholds } from './ops/alerts.js';
import { assertWebhookUrl, deliverAlerts, type AlertDeliveryRecord } from './ops/alert-delivery.js';
import { activateProject, currentProjectPreference, type ProjectPreference } from './project/activation.js';
import { ProjectProfileStore } from './project/profile.js';
import { executionEnvironmentFacts, runEnvironmentFactsOf, type ExecutionEnvironmentFacts, type RunEnvironmentFacts } from './project/execution-environment.js';
import { resumableRuns, type ExecutionPosition } from './recovery/run-resume.js';
import { isolationEvidenceList } from './isolation/isolation-evidence.js';
import { inspectRunScenario, matchScenario, runScenarioOf, toRunScenarioFact, type RunScenarioFact } from './scenarios/scenario-match.js';
import {
  formationDeclarationGet,
  formationDeclarationPut,
  formationFormatOf,
  matchScenarioInCatalog,
  scenarioCatalogListActive,
  type CoauthorDeclaration,
  type FormationDeclarationRow,
  type ScenarioCatalogMatch,
  type ScenarioCatalogRow,
} from './scenario-catalog.js';
import type { FormationId } from './scenarios/formations.js';
import { auditBasisCodes, runDecisionGate } from './decision-gate.js';
import { DEFAULT_DECISION_SWITCHES, type DecisionSwitches } from './config.js';
import type { DecisionAuditRecord, DecisionPolicyRecord, DecisionPolicyScope } from './decision-store.js';
import type { DecisionPackageQuery, DecisionPackageRecord } from './decision-package-store.js';
import { assertDispatchAllowed, toGlobalStopState } from './autonomy/global-stop-guard.js';
import { deriveDispatchCredentialInput, issueDispatchCredential } from './identity/role-credential-wiring.js';
import { assertMembershipActive, isMembershipActive, type MembershipChannelPort } from './identity/tenant-channel.js';
import { configureRunAuthorization } from './identity/run-authorization-wiring.js';
import { formationStateUpdate, formationStepCas, formationStepRelease, runStateCancel } from './formation-store.js';
import {
  OutboxSettlementError,
  classifyDispatchRedelivery,
  outboxBackoffMs,
  settleOutboxComplete,
  settleOutboxDead,
  settleOutboxDuplicateSuppressed,
  settleOutboxPark,
  settleOutboxRetry,
} from './scheduling/dispatch-outbox-settlement.js';
import {
  autonomyOverrideOf,
  spotCheckHoldFindActive,
  spotCheckHoldReleaseBySample,
} from './autonomy/spot-check-store.js';
import { scenarioInterventionQuality } from './autonomy/intervention-quality-query.js';
import {
  evaluateRetention,
  listRetentionPolicies,
  seedRetentionPolicies,
  updateRetentionPolicy as writeRetentionPolicy,
  type RetentionEvaluation,
  type RetentionPolicy,
  type RetentionPolicyUpdate,
} from './ops/retention-policy.js';
import {
  defectOf,
  listDefects,
  recordDefect,
  type DefectLedgerEntry,
  type DefectRecordInput,
} from './ops/defect-ledger.js';
import { listOperationAudit } from './autonomy/operation-audit-query.js';
import {
  recordAutoDisposition,
  type AutoDispositionCode,
  type AutoDispositionOutcome,
} from './autonomy/auto-disposition-recorder.js';
import { TrackRecordLedger, trackScopeOf, sameTrackScope, type TrackScope, type TrackQuality, type RoleScenarioTrackView } from './autonomy/track-record-ledger.js';
import { terminalClosurePlanOf, type TerminalRunState } from './autonomy/terminal-closure.js';
import {
  BUDGET_EXTENSION_FIELDS,
  mergeBudgetExtension,
  workBudgetExtensionInsert,
  workBudgetExtensionOf,
  type BudgetExtensionField,
  type WorkBudgetExtensionRecord,
} from './autonomy/budget-extension.js';
import {
  relaxationDecide,
  relaxationOf,
  relaxationOpen,
  relaxationPackageOf,
} from './autonomy/relax-confirmation.js';
import {
  workCancellationOf,
  workCancellationPut,
  workCancellationUpdateRuns,
} from './autonomy/work-cancel.js';
import {
  decisionPolicyRulePut,
  assertAutonomyPolicyAdmin,
  resolvePolicyAdjustment,
  resolvePolicyRule,
  type DecisionPolicyRule,
} from './autonomy/decision-policy.js';
import type {
  AutonomyLevel,
  AutonomyThresholds,
  ExperienceLevel,
  ScenarioInterventionQuality,
  TrackAction,
} from '@ec-clinical/platform-runtime';
import { loadStorageSnapshot, unknownStorage, type StorageSnapshot } from './backup-coverage.js';
import { ACTION_RANGES, EXPERIENCE_THRESHOLDS, experienceLevelOf } from '@ec-clinical/platform-runtime';
import {
  settleBannedStep,
  buildReviewerView,
  buildProducerView,
  checkCitations,
  citationVerdict,
  CitationError,
  type BannedStepEvidence,
  type BannedStepVerdict,
  type CitationCheckResult,
  type CitationRef,
  type KnowledgeBindingEntry,
  type ProducerView,
  type ReviewInputEntry,
  type DefectRef,
} from '@ec-clinical/platform-runtime';
import { guardContextSummary, type ContextSummarySections } from './orchestration/summary-guard.js';
import { createReconcileActionPorts, createReconcileEvidencePorts, readAllInputs } from './autonomy/evidence-ports.js';
import { reconcileUnknownRun, type UnknownReconcileAuditEvent } from './autonomy/unknown-reconcile.js';
import {
  DECISION_PARK_MS,
  DECISION_PACKAGE_PENDING,
  RUN_DECISION_PENDING,
  SPOT_CHECK_HOLD_REASON,
  codeOfError,
  openPackageForRejection,
  pendingDecisionError,
  releaseDecisionRunId,
  GLOBAL_STOP_DISPATCH_BLOCKED,
  type DecisionOpenRequest,
} from './autonomy/decision-wait.js';
import { onPackageDecided, onPackageExpired, onBasisInvalidated, BASIS_INVALIDATION_AUDIT, type DecisionOutcomePorts, type BasisInvalidationEvent } from './autonomy/decision-outcome.js';
import { invalidateDecisionBasis } from './autonomy/signature-invalidation.js';
import { scanAndQuarantine } from './autonomy/injection-scan-wiring.js';
import {
  createDecisionPackageService,
  type DecideRequest,
  type DecisionPackageService,
  type OpenDecisionPackageInput,
  type ReassignRequest,
  type WithdrawRequest,
} from './autonomy/decision-package-service.js';
import {
  createGlobalStopService,
  type GlobalStopReleaseRequest,
  type GlobalStopService,
  type GlobalStopTriggerRequest,
} from './autonomy/global-stop-service.js';
import { createAutonomyAuditPorts, createDecisionPackagePorts, createGlobalStopPorts } from './autonomy/control-ports.js';
import {
  createRunProgressTracker,
  defaultNoProgressLimits,
  type RunProgressTracker,
} from './autonomy/no-progress-wiring.js';
import { createWorkCollabService, type WorkCollabService } from './collaboration/work-collab-service.js';
import {
  collaborationPlanIdOf, createCollaborationRevisionWiring, createPgQcVerdictResolver,
  requiresCollaborationPlan, reviewReadyDecisionOf, type CollaborationRevisionWiring,
} from './collaboration/revision-wiring.js';
import { collabRevisionFlowEnabled } from './collaboration/revision-service.js';
import { createWorkShareStore } from './collaboration/work-share-store.js';
import { answersForRun, appendAnswer } from './api-data/issue-answer-store.js';
import { classifyFindingKind, issueTierOf, isTodoEligible } from './api-data/issue-classification.js';
import type { IssueRouteDeps } from './api-data/issue-answer-routes.js';
import type { RoutingSourceContext } from './autonomy/routing-source.js';
import { createBuiltinScenarioRegistry, type ScenarioRegistry } from './scenarios/scenario-registry.js';
import { loadRelayDirectorySource } from './scenarios/relay-directory.js';
import type { RelayRegistration } from './scenarios/relay-open.js';
import { relayHandoffInsert, relayHandoffsOf, type RelayHandoffRecord } from './scenarios/relay-wiring.js';
import {
  defectPatternDecide,
  defectPatternOf,
  defectPatternPropose,
  defectPrecheckForRole,
  type DefectPatternRow,
} from './review/defect-pattern-store.js';
import type { PrecheckItem } from './review/defect-pattern.js';
import { arbitrateOneFinding, type DeadlockArbitrationResult } from './review/arbitration-scope.js';
import {
  bindRevisionReceipt,
  verifyRevisionScope,
  type RevisionFindingChange,
} from './review/revision-scope.js';
import {
  deadlockArbitrationInsert,
  deadlockArbitrationsOf,
  revisionVerificationInsert,
  type DeadlockArbitrationRecord,
} from './review/review-records.js';
import { assertRoleBounds } from './scenarios/formations.js';
// KT-0h / 架构 §15：读取边界=部署层受控文件清单；插件工具零判定，控制面只声明可读面并留审计。
import {
  evaluateReadEvidence,
  parseReadReceipt,
  resolveRunReadScope as resolveScope,
  type ControlledFileManifest,
  type ReadEvidence,
  type ReadReceipt,
  type RunReadScope,
} from './controlled-files.js';
import type { KnowledgeCaseEventSemantics } from './knowledge-case-payload.js';
import { knowledgeOfBinding, runRefreshKnowledgeBinding } from './run-knowledge-apply-store.js';
import { createKnowledgeCapture, type KnowledgeCapture } from './learning/knowledge-capture.js';
import {
  assertDomainDispatch,
  domainOfRun,
  readDomainEvidenceSync,
  requestDomainTerminate,
  RUN_EXECUTION_DOMAIN_VIOLATION,
  type DomainEvidence,
  type ExecutionDomain,
} from './execution-domain.js';
import { resolveWorkerAssembly, type InstalledProvider, type WorkerAssembly } from './assembly.js';
import { RunRepository, runInputDigest } from './runs.js';
import { recoveryPermitVerdict } from './recovery/epoch-fence.js';
import { createRunDataService, type RunDataService } from './api-data/run-data-service.js';
import { createPlanDataService, type PlanReassignRequest } from './api-data/plan-data-service.js';
import { diagnoseRuns, type DiagnosisRun, type RunDiagnosis } from './api-data/usage-diagnosis.js';
import { createUsageReportService, type UsageSummary } from './integration/usage-report-service.js';
import { normalizeUsageReportInput, toReconciliationReports } from './integration/usage-report-adapter.js';
import { reconcileWorkUsage, type UsageReconciliation } from './integration/usage-reconciliation.js';
import { planDigestOf } from './orchestration-plan-digest.js';
import { bindIntentOf } from './run-command/bind-intent.js';
import {
  BIND_KNOWLEDGE_KIND,
  createBindKnowledgeHandler,
  encodeBindCommand,
  failClosedDeadBindCommands,
  type BindAttempt,
} from './run-command/bind-knowledge-handler.js';
import {
  createBindKnowledgeHandlerPorts,
  createBindSweepPorts,
  type BindApplyOutcome,
  type ServiceIdentityConfig,
} from './run-command/bind-knowledge-wiring.js';
import { withCommandEffect } from './pg/store/command-effect.js';
import { createRunCommandProcessor, type RunCommandTick } from './run-command/run-command-processor.js';
import { createRunCommandProcessorPorts } from './run-command/run-command-ports.js';
import { bindAttemptOf } from './run-command/bind-attempt.js';
import {
  applyCollaborationContinuation, hasIncompleteLeadUpstream, settleWithheldStepAsUnknown,
  type StepRunRequest,
} from './formation-executor/formation-executor.js';
import {
  createFormationService,
  type FormationControlService,
  type FormationStartInput,
} from './formation-executor/formation-service.js';
import { formationStepRunId, stepRunResultOf } from './formation-executor/step-run-identity.js';
import type { FormationView } from './formation-executor/formation-view.js';
import { ruleOf, type FindingLevel } from './formation-executor/escalation-ladder.js';
import { applyStepFailureDisposition, type StepFailureTarget } from './fault/step-failure-wiring.js';
import { subjectDataDpoAlertOf } from './fault/subject-data-alert.js';
import { formationScenarioInput, DEFAULT_PLAN_BUDGET } from './scenarios/plan-from-scenario.js';
import {
  CONSULT_CONCLUSION_FIELD,
  consultConclusionOf,
  consultConclusionPut,
  parseConsultConclusion,
  type ConsultConclusion,
  type ConsultConclusionRecord,
} from './scenarios/consult-conclusion.js';
import { parseProposal, OrchestratorProposalError, type OrchestratorProposal } from '@ec-clinical/platform-runtime';
import { validateProposal, type ProposalUsage } from '@ec-clinical/platform-runtime';
import { createPeerReviewRunSpec, type PeerReviewRunSpec } from './review/peer-review-run.js';
import {
  roleModelRoutingList,
  roleModelRoutingUpsert,
  routeForReviewer,
  type RoleModelCatalogue,
} from './model/role-model-routing.js';
import type { Scenario } from './scenarios/scenario-schema.js';
import { WorkRepository, type WorkDraft } from './works.js';
import { ProjectRepository, type ProjectDraft, type WorkspaceDraft } from './projects.js';
import type { IdempotencyContext } from './api-data/idempotency-store.js';
import {
  ExecutionDomainRepository,
  WorkSessionBindingRepository,
  type BindWorkSessionDraft,
  type ExecutionDomainDraft,
} from './session-bindings.js';
import { SubmissionRepository, type SubmissionDraft } from './submissions.js';
import { SessionGovernanceRepository } from './session-governance.js';
import type { GovernedSessionSubjectRecord } from './store.js';
import { InputBaselineRepository, type InputBaselineDraft } from './input-baselines.js';
import { DeliveryPackageRepository, deliveryPackageDigest } from './delivery.js';
import { checkCandidateRevisions, type KnownCandidateRevisions } from './delivery/candidate-revision-check.js';
import { checkReferences } from './delivery/reference-existence-check.js';
import { recallFactsFromPackages, type RecallDispatchContext, type RecallServiceResult } from './delivery/recall-service.js';
import { createRecallWiring, type RecallScope, type RecallWiring } from './wiring/recall-wiring.js';
import { approvalForUse, healthyForUse, productionHealthWindow, workerModelSnapshot } from './model-use-policy.js';
import { runInTenantTransaction } from './tenant-transaction.js';
import { canonical, workRevisionOf } from './canonical.js';
import {
  createClinicalCorrectionRoute,
  type ClinicalCorrectionRoute as ClinicalCorrectionRouteApi,
} from './learning/correction-route.js';
import { createCorrectionPgLedger, createCorrectionPgIntake, type ClinicalCorrectionPgStorePort } from './learning/correction-pg.js';
import { drainClinicalCorrectionDecisionOutbox, type CorrectionDecisionOutboxPort } from './learning/correction-outbox.js';
import type { DeliveryPackageRecord, DeterministicCheck, EvaluationCheckResult, EvaluationRunRecord, EvaluationSetRecord } from './store.js';
import type { ExecutionDomainRecord, ExecutionDomainState, InputBaselineRecord, WorkSessionBindingRecord } from './store.js';
// 学习平台 L1/L2/L3：知识权威服务访问面（进程内或 HTTP 实现共用同一合同）与数据合同类型。
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
/** KG5 r1 AC1：脱敏清点事实——与权威服务 read-facts/inventory-facts 的 InventoryFacts 逐字段同形。
 *  该共享类型暂未进入旧 lib 出站面（源码已导出、lib 未重建），控制面先按结构等价局部声明，
 *  统一重建 lib 后应替换为 `import type { InventoryFacts } from '@ec-clinical/platform-knowledge/access'`。 */
interface KnowledgeInventoryFacts {
  totalRevisions: number;
  distinctItems: number;
  latestRevisions: number;
  historyRevisions: number;
  byState: { ACTIVE: number; CANDIDATE: number; REVOKED: number; SUPERSEDED: number; CONFLICT: number };
  nonCardRevisions: number;
  heldCandidates: number;
  incompleteCardRevisions: number;
  unparseableRevisions: number;
}
import { parseSafeCapture, type SafeCaptureInput, type SafeCaptureResult } from '@ec-clinical/platform-knowledge/safety';
import { buildRunInputManifest, parseRunInputManifest } from '@ec-clinical/platform-knowledge/retrieval';
import { decideModelRouteResidency, regionResidencyEvidence, type RegionResidencyEvidenceItem, type RegionResidencyPlan } from '@ec-clinical/platform-knowledge/residency';
import { proposalObservations } from './orchestration-observations.js';
import { ClinicalReviewBridge, reviewerGrant } from './learning/clinical-review-authority.js';
import { executionRoleOf } from './execution-role.js';
import {
  evaluateKnowledgeRetrievalGate,
  isKnowledgeRetrievalGateApplicable,
  knowledgeRetrievalGateAuditDetails,
  knowledgeRetrievalSubjectOf,
  type KnowledgeRetrievalAccess,
  type KnowledgeRetrievalGateMode,
  type KnowledgeRetrievalQueryResult,
} from './knowledge-retrieval-gate.js';
import {
  evaluateKnowledgeCaptureGate,
  isKnowledgeCaptureGateApplicable,
  knowledgeCaptureGateAuditDetails,
  knowledgeCaptureSubjectOf,
  type KnowledgeCaptureGateMode,
  type KnowledgeCaptureQueryResult,
} from './knowledge-capture-gate.js';
import { digest as knowledgeDigest } from '@ec-clinical/platform-knowledge/schema';
import { roleLensRunBindingOf, verifyRoleLensRunBinding, type RoleLensRunBinding } from '@ec-clinical/platform-knowledge/role-cards';
import { parseClinicalRoleJudgments } from '@ec-clinical/platform-knowledge/clinical-role-judgment';
import type { KnowledgePrincipal } from '@ec-clinical/platform-knowledge/identity-scope';
import type { KnowledgeContext } from '@ec-clinical/platform-knowledge/schema';
import type { KnowledgeReleaseRecord, LearningCaseSourceEvent, LearningCaseStatus } from '@ec-clinical/platform-knowledge/learning';
import type { PersonalDraftRecord, PersonalSettingRecord } from '@ec-clinical/platform-knowledge/preferences';
// KNW-03/KNW-12：Work 基线登记与投影校验、bindId→runId 持久化权威登记（连接由本服务注入）。
// KNW-03/KNW-12：Work 基线登记与投影校验、bindId→runId 持久化权威登记（连接由本服务注入）。
// SQLite 口（knowledge 的 work-baseline / authoritative-binding-store）已随 SQLite 删除，PG 移植
// 落在本包 pg/store/knowledge-work-baseline.ts 与 knowledge-authoritative-binding.ts；字段类型随
// SQLite 口退役迁入本地 pg/store/knowledge-work-baseline.ts（类型与实现同处，单一出处）。
import {
  getWorkBaseline as readWorkBaseline,
  listWorkBaselineBindings,
  projectionDigestOf,
  projectionOfWorkBaseline,
  recordWorkBaseline,
  verifyProjectionIntegrity,
  type ProjectionIntegrityResult,
  type WorkBaseline,
  type WorkBaselineBinding,
  type WorkBaselineInput,
  type WorkBaselineProjection,
} from './pg/store/knowledge-work-baseline.js';
import { createPgAuthoritativeBindingRegistry, type PgAuthoritativeBindingRegistry } from './pg/store/knowledge-authoritative-binding.js';
import type {
  KnowledgeBindingRecord,
  RegisterKnowledgeBindingInput,
} from '@ec-clinical/platform-knowledge/binding';
import {
  findCatalogEntry,
  modelCatalogDigest,
  normalizeSelectionOptions,
  requireAvailableEntry,
  retrySnapshot,
  snapshotSelection,
  validateModelCatalog,
  type ModelCatalogRecord,
  type ModelCatalogEntry,
  type ModelConfigSnapshot,
  type ModelPreferenceView,
  type ModelSelectionSource,
} from './models.js';
import {
  decodeCursor,
  encodeCursor,
  PlatformStore,
  type PlatformStorePort,
  type AppDefaultReleaseRecord,
  type AppRecord,
  type AppState,
  type AppReleaseDraft,
  type ArtifactRecord,
  type AuditEntry,
  type InputCommit,
  type InteractionRecord,
  type InteractionState,
  type KnowledgeExcerpt,
  type LaunchAttempt,
  type ModelApprovalRecord,
  type ModelHealthRecord,
  type ModelHealthState,
  type OutboxMessage,
  type ReleaseApprovalRecord,
  type ReviewRecord,
  reviewDeliverableDigest,
  type RunRecord,
  type ProjectLedgerRecord,
  type ProjectLedgerEntry,
  type ProjectLedgerState,
  type LearningEpisodeRecord,
  type LearningEpisodeState,
  type LearningEpisodeBudget,
  type SpawnPermit,
  type WorkRecord,
  type WorkFacets,
  type WorkState,
} from './store.js';
import { createLogger, logger, metrics, type Logger } from './observability.js';
import { buildKnowledgeExcerpts } from './knowledge-binding.js';
import {
  redactForAudit,
  redactForExport,
  resolveDataSecurityConfig,
  type DataSecurityConfig,
} from './security/data-security.js';
import {
  buildCandidateFreezeManifest,
  type CandidateFreezeApp,
  type CandidateFreezeManifest,
  type CandidateFreezeModelEntry,
  type CandidateFreezeKnowledgePointer,
} from './workbench-deploy.js';

const MAX_SEALED_BYTES = 64 * 1024 * 1024;
const MAX_SEALED_TOTAL_BYTES = 256 * 1024 * 1024;
/** One path segment: no empty, `.`/`..`, trailing-dot or device-name aliases. The recorded name
 *  must already be the exact relative path the seal writes — `a/b`, `a/./b` and `a//b` are not
 *  interchangeable spellings of one target, they are three names for one file and only one may
 *  exist in the registry. */
const ARTIFACT_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
/** Case/Unicode-folding filesystems map spellings to one target. Compare what the seal target
 *  would actually be on this deployment rather than the recorded string alone. */
const sealTargetKey = (name: string): string =>
  process.platform === 'win32' || process.platform === 'darwin'
    ? name.normalize('NFC').toLowerCase()
    : name.normalize('NFC');
/** 全局停止收口的单轮扫描上限：每轮最多收口这么多在途 Run，循环扫描直到扫空。 */
const GLOBAL_STOP_SETTLE_LIMIT = 500;
/** 收口扫描的轮次硬上限：单次触发最多 20 轮（10000 个），防并发写入下无限循环。 */
const GLOBAL_STOP_SETTLE_MAX_ROUNDS = 20;
/** 停止收口写进 Run 的原因码：与派发守卫的阻塞码同字面，便于按同一码检索。 */
const GLOBAL_STOP_SETTLE_REASON = 'GLOBAL_STOP';
/** 达到轮次硬上限仍有剩余时写的截断审计动作码：不静默截断。 */
const GLOBAL_STOP_SETTLE_TRUNCATED = 'GLOBAL_STOP_SETTLE_TRUNCATED';
const OUTBOX_MAX_ATTEMPTS = 5;
const OUTBOX_CLAIM_TTL_MS = 5 * 60 * 1000;
const OUTBOX_RETRY_BASE_MS = 15 * 1000;
const OUTBOX_RETRY_MAX_MS = 10 * 60 * 1000;
/** 绑定命令的认领租约：不短于调度器 leaseTtlMs 的下限（scheduler.ts 以 60s 兜底），取同一值
 *  60 秒——认领未确认的命令要等租约过期才能被回收再派，租约远短于调度间隔只会空耗 attempts。 */
const RUN_COMMAND_LEASE_MS = 60_000;
/** 绑定命令的退避曲线：与派发 outbox 同一组常量，指数退避封顶 10 分钟。 */
const commandBackoffMs = (attempts: number): number =>
  Math.min(OUTBOX_RETRY_MAX_MS, OUTBOX_RETRY_BASE_MS * 2 ** (attempts - 1));
const LAUNCH_LEASE_TTL_MS = 2 * 60 * 1000;
/** Covers the slowest accepted spawn/initialization before the dispatch binding is persisted. */
const DISPATCH_CLAIM_TTL_MS = 5 * 60 * 1000;

/** FAL-04：输入文档只作数据不作指令——递归隔离字符串里的注入写法，返回隔离后的值与命中规则。
 *  非字符串键原样保留；命中片段替换为带规则名的标记（不丢结构，绝不把原文当指令执行）。 */
const quarantineInputValue = (value: unknown): {
  value: unknown;
  hits: number;
  rules: readonly string[];
} => {
  if (typeof value === 'string') {
    const outcome = scanAndQuarantine('input-document', value);
    return { value: outcome.quarantinedText, hits: outcome.hitCount, rules: outcome.hitRules };
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => quarantineInputValue(item));
    return {
      value: items.map((item) => item.value),
      hits: items.reduce((sum, item) => sum + item.hits, 0),
      rules: items.flatMap((item) => item.rules),
    };
  }
  if (typeof value === 'object' && value !== null) {
    const output: Record<string, unknown> = {};
    let hits = 0;
    const rules: string[] = [];
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const scanned = quarantineInputValue(item);
      output[key] = scanned.value;
      hits += scanned.hits;
      rules.push(...scanned.rules);
    }
    return { value: output, hits, rules };
  }
  return { value, hits: 0, rules: [] };
};

/** 网关失败的退避策略：最多重派 2 次（1s → 2s，封顶 30s），次数用完才记 FAILED（可重试，走新 Run）。 */
const GATEWAY_RETRY_POLICY = { maxRetries: 2, baseDelayMs: 1_000, maxDelayMs: 30_000 } as const;

/** 模型网关错误类别识别：只认 worker 结构化失败码（WORKER_FINISH_ERROR 白名单诊断字段、WORKER_TIMEOUT），
 *  不扫描任意自由文本——worker manifest 失败的 summary 即使含 unavailable/503 等字样也不触发网关重试。 */
const gatewayErrorKindOf = (error: string | undefined): string | undefined => {
  const text = (error ?? '').trim();
  if (!text) return undefined;
  // 任务/业务失败（manifest.status=failed）直接如实失败，绝不误判为网关错误。
  if (text.startsWith('WORKER_MANIFEST_FAILED')) return undefined;
  if (/^WORKER_TIMEOUT(?::|$)/.test(text)) return 'timeout';
  const finish = /^WORKER_FINISH_ERROR(?::(.*))?$/s.exec(text);
  if (!finish) return undefined;
  const fields = new Map<string, string>();
  for (const part of (finish[1] ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) fields.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  const status = Number(fields.get('status'));
  if (Number.isFinite(status) && status > 0) {
    if (status === 429) return 'rate-limit';
    if (status >= 500 && status <= 599) return 'server-error';
  }
  const code = (fields.get('code') ?? '').toLowerCase();
  if (!code) return undefined;
  if (/timeout|timed.?out/.test(code)) return 'timeout';
  if (/rate.?limit|too.?many.?requests|(?:^|[^0-9])429(?:[^0-9]|$)/.test(code)) return 'rate-limit';
  if (/server.?error|provider.?unavailable|overloaded|unavailable|(?:^|[^0-9])50[234](?:[^0-9]|$)/.test(code)) return 'server-error';
  if (/network|econnreset|econnrefused|socket/.test(code)) return 'network';
  if (/gateway/.test(code)) return 'gateway';
  return undefined;
};

/** 决策策略写入草稿：policyId/status/createdBy/createdAt 由服务端补齐，其余由调用方给出。 */
export interface DecisionPolicyDraft {
  scope: DecisionPolicyScope;
  /** scope='scenario' 时的目标场景 ID；scope='global' 不带。 */
  scenarioId?: string;
  version: number;
  /** 策略正文 JSON，必须能被 runtime 的 parseDecisionPolicy 解析。 */
  document: string;
}

/** 控制面服务的存储接缝类型（BASE-02）：纯接口，只列服务实际调用的成员；SQLite PlatformStore
 *  与 PgPlatformStore 都按结构满足。别名保留以兼容既有导出。 */
export type PlatformStoreLike = PlatformStorePort;

export interface ServiceOptions {
  /** Bound on supervisor cancellation acknowledgement; expiry is UNKNOWN, not exit proof. */
  cancelTimeoutMs?: number;
  requireArtifacts?: boolean;
  /** Every run's release must have an ACTIVE deployment approval matching its release digest. */
  requireReleaseApproval?: boolean;
  /** A catalog entry whose last recorded health is `unavailable` cannot start a run. */
  requireModelHealth?: boolean;
  /** Every run's model selection must carry an ACTIVE model approval (E2-4). Default off: the
   *  mechanism ships, each deployment decides. */
  requireModelApproval?: boolean;
  /** REL-01：应用登记必须声明 requiredRoles（部署开启后缺项即拒）。缺省关闭以兼容既有夹具。 */
  requireAppRequiredRoles?: boolean;
  /** ENT-04：模型路由的资产准入（部署级）。声明 region 后，解析出的模型路由必须是
   *  asset_catalog 中 APPROVED、同区域、供应方在 allowedProviders 内的资产，否则拒绝派发；
   *  缺省不启用，既有部署行为不变。 */
  assetAdmission?: { region?: string; allowedProviders?: readonly string[]; allowedModelRegions?: readonly string[] };
  /** Per-project run quotas (E2-3). 0/undefined disables that cap. Runs not bound to a Work
   *  carry no project and are deliberately NOT counted — that fact is surfaced, never hidden. */
  quotas?: {
    maxConcurrentRunsPerProject?: number;
    maxRunsPerDayPerProject?: number;
  };
  /** Global cap on concurrently open launches; 0/undefined means no cap. */
  maxConcurrentRuns?: number;
  /** H01-04：训练 OFF 臂先验授权（部署级，员工请求体不参与）。未配置时按 required
   *  语义处理：任何显式 OFF 均拒绝。 */
  experimentPolicy?: { mode?: 'required'; trainingArmIds?: readonly string[] };
  /** H01-04：训练臂只读查询（armId → { knowledgeMode, state }）。由部署注入训练台账；
   *  缺省时仅按允许清单校验，arm 存在/状态由训练票另行保证。 */
  trainingArmLookup?: (armId: string) => { knowledgeMode: 'OFF' | 'ON'; state: string } | undefined;
  /** H01-05：OS 执行域策略（部署级）。required 时退出证明必须是 OS 域级（exitScope='domain'），
   *  仅 runtime-process 证明 → UNKNOWN（EXIT_SCOPE_INSUFFICIENT）。缺省 development-double。 */
  osDomainPolicy?: 'required' | 'development-double';
  /** 场景注册表（架构 §4.6）：注入后 Run 创建解析场景并把事实记到 run.scenario，应用登记校验
   *  defaultScenario 与必备角色；未注入时这两处行为与未接线完全一致。 */
  scenarios?: ScenarioRegistry;
  /** SCN-05：跨应用接力登记（部署配置）。给出 relayRegistrations 时直接使用；
   *  只给 relayDirectory 时按 DSH_HOME 口径加载该文件；都没给时视为零登记（跨应用接力拒绝）。 */
  relayRegistrations?: readonly RelayRegistration[];
  relayDirectory?: { file: string };
  /** 岗位字典查询（场景侧配套）：应用登记校验必备角色是否在字典内。 */
  roleExists?: (roleId: string) => boolean;
  /** BASE-02 存储注入点：装配方给出已打开的 store 时直接使用（path 仅用于 artifacts 目录）；
   *  未给出时按 path 新建 SQLite store，既有调用方行为不变。 */
  store?: PlatformStoreLike;
  /** 封印产物根（可选）：缺省为 `join(dirname(path),'artifacts')`，既有行为不变；PG 装配方
   *  用它把产物目录与控制库连接解耦。 */
  artifactRoot?: string;
  /** ENG-04 / REG-15：出口侧脱敏开关（日志、审计、导出）。缺省读 `PLATFORM_DATA_SECURITY_
   *  DESENSITIZE`，再缺省关闭；只作用于出口，业务数据本身不脱敏。 */
  dataSecurity?: DataSecurityConfig;
  /** 生成类 Run 完成前的知识检索门禁：off 关闭 / observe 只记审计 / enforce 不满足即失败收口；
   *  缺省 observe。 */
  knowledgeRetrievalGate?: KnowledgeRetrievalGateMode;
  /** 学习类供稿 Run 完成前的知识沉淀回执门禁：off 关闭 / observe 只记审计 / enforce 无沉淀即失败收口；
   *  缺省 off。 */
  knowledgeCaptureGate?: KnowledgeCaptureGateMode;
  /** ROL-06 战绩账 JSON 台账路径；缺省为控制库同目录的 track-records.json。
   *  独立文件、不升 PlatformStore schema 版本。 */
  trackRecordLedgerPath?: string;
  /** ROL-08：角色卡核验读口。给出时队形启动逐角色校验，未核验角色卡以 ROLE_CARD_UNVERIFIED 拒绝；
   *  缺省不启用（合成夹具与评测路径行为不变），生产装配由部署注入岗位字典的核验读口。 */
  roleCardVerified?: (roleId: string) => boolean;
  /** DLV-02：部署级放行档位入参（环境/数据类别/监管/租户上限/签署规则）。给出时批准发布先过
   *  admitRelease 档位准入并把回执落库；缺省不判档位（既有部署行为不变）。 */
  releaseTier?: ReleaseTierConfig;
  /** DLV-02：该应用在自身场景下的战绩是否达标（读口由部署注入）。给出且为真、租户上限允许 A2、
   *  独立性满足时真实项目可到 A2；缺省 false，保持 A1 保守档。 */
  releaseTrackRecordMet?: (app: { appId: string; appVersion: string }) => boolean;
  /** REL-02：组织发布策略。autoPromote 为真且应用受众落在 approvedScopes 内时，批准发布成功后
   *  自动置默认发布指针（A2）；范围外保持人工设置（A1）；置指针失败写告警审计，不阻断批准。
   *  缺省不自动置指针（A1 人工）。 */
  releasePointerPolicy?: {
    autoPromote: boolean;
    approvedScopes: readonly string[];
    scopeOf?: (app: { appId: string; appVersion: string }) => string;
  };
  /** AUT-05：自治规则与阈值修改的具名管理员名单（部署配置/显式名单参数）。给出且非空时，
   *  决策策略规则修改按 actorId 点名放行（名单外的 admin 角色同样拒绝）；未配置时按平台
   *  角色口径放行（operator 缺省角色或 admin 角色）。 */
  autonomyAdminActors?: readonly string[];
}

export interface RunArtifact {
  name: string;
  digest: string;
  bytes: number;
  mediaType?: string;
  /** Worker-workspace path the executor validated; the control plane seals the bytes itself. */
  sourcePath?: string;
}
/** One app-contributed result fact with a stable business key (E1-4). Cross-run alignment is by
 *  `key` within a `kind` — never by row order or line number. `fields` feeds declarative result
 *  views (E1-5); the platform renders whatever the descriptor declares and knows no app by name. */
export interface RunFinding {
  key: string;
  kind: string;
  severity?: 'info' | 'warning' | 'error';
  summary?: string;
  fields?: Record<string, string | number | boolean>;
  /** Where the finding points at (file / section / field path); trimmed, at most 512 chars. */
  location?: string;
  /** Evidence references; each trimmed non-empty and at most 512 chars, deduplicated in order. */
  evidenceRefs?: string[];
  /** Suggested next action; trimmed, at most 2000 chars. */
  recommendation?: string;
  /** Revision of the candidate this finding binds to; trimmed, at most 128 chars. */
  boundCandidateRevision?: string;
  /** 发现级别，五级之一；未定级不写键。 */
  escalationLevel?: FindingLevel;
  /** QCP-07：本发现声明的外部引用（输入工件/知识文档）；声明了就在收口时按内核确定性复查。 */
  citations?: CitationRef[];
}

/** W6/W5 可观测性：Run 失败原因码按前缀映射发现 kind。WORKER_TIMEOUT 归环境故障（工作台
 *  四类之一，可直接分类）；其余保留前缀语义（worker-exit / worker-finish / run-failed），
 *  分类兜底走 clarification，原始错误码随 fields.code 落库不丢。 */
export function failureFindingKindOf(reason: string): string {
  if (reason.startsWith('WORKER_TIMEOUT')) return 'environment-failure';
  if (reason.startsWith('WORKER_EXIT_')) return 'worker-exit';
  if (reason.startsWith('WORKER_FINISH_')) return 'worker-finish';
  return 'run-failed';
}

const MAX_FINDINGS = 2000;
const FINDING_FIELD_VALUES = new Set(['string', 'number', 'boolean']);
const MAX_FINDING_EVIDENCE_REFS = 32;
/** Strict shape check for app-contributed findings (E1-4). A malformed contribution fails the run
 *  instead of being silently trimmed: declared facts must survive validation or not land at all. */
export function validateFindings(value: unknown): RunFinding[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_FINDINGS) {
    throw new PlatformError('RUN_FINDING_INVALID', 'findings');
  }
  const seen = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new PlatformError('RUN_FINDING_INVALID', 'entry');
    }
    const finding = entry as Record<string, unknown>;
    if (typeof finding.key !== 'string' || !finding.key.trim() || finding.key.length > 256) {
      throw new PlatformError('RUN_FINDING_INVALID', 'key');
    }
    const key = finding.key.trim();
    if (seen.has(key)) throw new PlatformError('RUN_FINDING_INVALID', `duplicate key ${key}`);
    seen.add(key);
    if (typeof finding.kind !== 'string' || !finding.kind.trim() || finding.kind.length > 64) {
      throw new PlatformError('RUN_FINDING_INVALID', 'kind');
    }
    if (finding.severity !== undefined && finding.severity !== 'info' && finding.severity !== 'warning' && finding.severity !== 'error') {
      throw new PlatformError('RUN_FINDING_INVALID', 'severity');
    }
    if (finding.summary !== undefined && (typeof finding.summary !== 'string' || finding.summary.length > 2000)) {
      throw new PlatformError('RUN_FINDING_INVALID', 'summary');
    }
    let fields: RunFinding['fields'];
    if (finding.fields !== undefined) {
      if (!finding.fields || typeof finding.fields !== 'object' || Array.isArray(finding.fields)) {
        throw new PlatformError('RUN_FINDING_INVALID', 'fields');
      }
      const entries = Object.entries(finding.fields as Record<string, unknown>);
      if (entries.length > 32) throw new PlatformError('RUN_FINDING_INVALID', 'fields size');
      fields = {};
      for (const [field, fieldValue] of entries) {
        if (!field.trim() || field.length > 100 || !FINDING_FIELD_VALUES.has(typeof fieldValue)) {
          throw new PlatformError('RUN_FINDING_INVALID', `field ${field}`);
        }
        if (typeof fieldValue === 'number' && !Number.isFinite(fieldValue)) {
          throw new PlatformError('RUN_FINDING_INVALID', `field ${field}`);
        }
        fields[field] = fieldValue as string | number | boolean;
      }
    }
    let location: string | undefined;
    if (finding.location !== undefined) {
      if (typeof finding.location !== 'string' || finding.location.trim().length > 512) {
        throw new PlatformError('RUN_FINDING_INVALID', 'location');
      }
      if (finding.location.trim()) location = finding.location.trim();
    }
    let evidenceRefs: string[] | undefined;
    if (finding.evidenceRefs !== undefined) {
      if (!Array.isArray(finding.evidenceRefs) || finding.evidenceRefs.length > MAX_FINDING_EVIDENCE_REFS) {
        throw new PlatformError('RUN_FINDING_INVALID', 'evidenceRefs');
      }
      const refs: string[] = [];
      for (const ref of finding.evidenceRefs as unknown[]) {
        if (typeof ref !== 'string') throw new PlatformError('RUN_FINDING_INVALID', 'evidenceRefs');
        const trimmed = ref.trim();
        if (!trimmed || trimmed.length > 512) throw new PlatformError('RUN_FINDING_INVALID', 'evidenceRefs');
        if (!refs.includes(trimmed)) refs.push(trimmed);
      }
      if (refs.length) evidenceRefs = refs;
    }
    let citations: CitationRef[] | undefined;
    if (finding.citations !== undefined) {
      if (!Array.isArray(finding.citations) || finding.citations.length > MAX_FINDING_EVIDENCE_REFS) {
        throw new PlatformError('RUN_FINDING_INVALID', 'citations');
      }
      const parsed: CitationRef[] = [];
      for (const raw of finding.citations as unknown[]) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new PlatformError('RUN_FINDING_INVALID', 'citations');
        }
        const item = raw as Record<string, unknown>;
        if (item.kind !== 'input' && item.kind !== 'knowledge') {
          throw new PlatformError('RUN_FINDING_INVALID', 'citations');
        }
        if (typeof item.refId !== 'string' || !item.refId.trim() || item.refId.trim().length > 512) {
          throw new PlatformError('RUN_FINDING_INVALID', 'citations');
        }
        if (typeof item.digest !== 'string' || !item.digest.trim() || item.digest.trim().length > 512) {
          throw new PlatformError('RUN_FINDING_INVALID', 'citations');
        }
        if (item.revision !== undefined && (typeof item.revision !== 'number' || !Number.isSafeInteger(item.revision))) {
          throw new PlatformError('RUN_FINDING_INVALID', 'citations');
        }
        if (item.role !== undefined && (typeof item.role !== 'string' || !item.role.trim() || item.role.trim().length > 512)) {
          throw new PlatformError('RUN_FINDING_INVALID', 'citations');
        }
        if (item.claim !== undefined && (typeof item.claim !== 'string' || !item.claim.trim() || item.claim.trim().length > 512)) {
          throw new PlatformError('RUN_FINDING_INVALID', 'citations');
        }
        if (item.use !== undefined && item.use !== 'evidence' && item.use !== 'method' && item.use !== 'ruling') {
          throw new PlatformError('RUN_FINDING_INVALID', 'citations');
        }
        let premiseRefs: string[] | undefined;
        if (item.premiseRefs !== undefined) {
          if (!Array.isArray(item.premiseRefs) || item.premiseRefs.length > MAX_FINDING_EVIDENCE_REFS) {
            throw new PlatformError('RUN_FINDING_INVALID', 'citations');
          }
          const premises: string[] = [];
          for (const premise of item.premiseRefs as unknown[]) {
            if (typeof premise !== 'string') throw new PlatformError('RUN_FINDING_INVALID', 'citations');
            const trimmedPremise = premise.trim();
            if (!trimmedPremise || trimmedPremise.length > 512) {
              throw new PlatformError('RUN_FINDING_INVALID', 'citations');
            }
            if (!premises.includes(trimmedPremise)) premises.push(trimmedPremise);
          }
          if (premises.length) premiseRefs = premises;
        }
        parsed.push({
          kind: item.kind,
          refId: item.refId.trim(),
          digest: item.digest.trim(),
          ...(item.revision !== undefined ? { revision: item.revision } : {}),
          ...(item.role !== undefined ? { role: item.role.trim() } : {}),
          ...(item.claim !== undefined ? { claim: item.claim.trim() } : {}),
          ...(item.use !== undefined ? { use: item.use } : {}),
          ...(premiseRefs !== undefined ? { premiseRefs } : {}),
        });
      }
      if (parsed.length) citations = parsed;
    }
    let recommendation: string | undefined;
    if (finding.recommendation !== undefined) {
      if (typeof finding.recommendation !== 'string' || finding.recommendation.trim().length > 2000) {
        throw new PlatformError('RUN_FINDING_INVALID', 'recommendation');
      }
      if (finding.recommendation.trim()) recommendation = finding.recommendation.trim();
    }
    let boundCandidateRevision: string | undefined;
    if (finding.boundCandidateRevision !== undefined) {
      if (typeof finding.boundCandidateRevision !== 'string' || finding.boundCandidateRevision.trim().length > 128) {
        throw new PlatformError('RUN_FINDING_INVALID', 'boundCandidateRevision');
      }
      if (finding.boundCandidateRevision.trim()) boundCandidateRevision = finding.boundCandidateRevision.trim();
    }
    let escalationLevel: FindingLevel | undefined;
    if (finding.escalationLevel !== undefined) {
      if (typeof finding.escalationLevel !== 'string') {
        throw new PlatformError('RUN_FINDING_INVALID', 'escalationLevel');
      }
      const trimmedLevel = finding.escalationLevel.trim();
      if (trimmedLevel && ruleOf(trimmedLevel) === undefined) {
        throw new PlatformError('RUN_FINDING_INVALID', 'escalationLevel');
      }
      if (trimmedLevel) escalationLevel = trimmedLevel as FindingLevel;
    }
    return {
      key,
      kind: finding.kind.trim(),
      ...(finding.severity !== undefined ? { severity: finding.severity } : {}),
      ...(finding.summary !== undefined && finding.summary.trim() ? { summary: finding.summary.trim() } : {}),
      ...(fields !== undefined ? { fields } : {}),
      ...(location !== undefined ? { location } : {}),
      ...(evidenceRefs !== undefined ? { evidenceRefs } : {}),
      ...(citations !== undefined ? { citations } : {}),
      ...(recommendation !== undefined ? { recommendation } : {}),
      ...(boundCandidateRevision !== undefined ? { boundCandidateRevision } : {}),
      ...(escalationLevel !== undefined ? { escalationLevel } : {}),
    };
  });
}

/** QCP-07 输入侧引用校验的已知集合：输入标识符、输入清单工件类型（退化口径）与知识标识符。
 *  输入清单只含工件类型 token、不含标识符，因此没有标识符时按类型匹配并把口径如实标为
 *  TYPE_ONLY，不把类型匹配伪装成标识符命中。 */
export interface FindingReferenceInput {
  inputManifest?: { artifacts: readonly string[] };
  inputArtifactNames?: readonly string[];
  knowledgeIds?: readonly string[];
}

/** QCP-07 输入侧引用校验的结论：是否真的校验、输入侧口径与未命中的引用。 */
export interface FindingReferenceValidation {
  checked: boolean;
  inputRefMode?: 'ID' | 'TYPE_ONLY';
  violations: Array<{ key: string; ref: string; reason: string }>;
}

/** 同时校验发现的输入侧引用与知识修订引用（QCP-07）。纯函数，不改入参、不抛异常。
 *  输入侧优先用工件标识符（inputArtifactNames）；没有标识符时退化为输入清单工件类型匹配并
 *  记 inputRefMode='TYPE_ONLY'。两侧都无从校验时 checked=false，不伪装成通过。 */
export function validateFindingReferences(
  findings: readonly { key: string; evidenceRefs?: readonly string[] }[],
  known: FindingReferenceInput | undefined,
): FindingReferenceValidation {
  const names = known?.inputArtifactNames;
  const inputIds = names !== undefined && names.length > 0 ? names : undefined;
  const types = known?.inputManifest?.artifacts;
  const typeIds = types !== undefined && types.length > 0 ? types : undefined;
  const inputRefMode: 'ID' | 'TYPE_ONLY' | undefined = inputIds !== undefined
    ? 'ID'
    : typeIds !== undefined
      ? 'TYPE_ONLY'
      : undefined;
  const referenceIds = inputIds ?? typeIds;
  const result = checkReferences(findings, {
    ...(referenceIds === undefined ? {} : { inputIds: referenceIds }),
    ...(known?.knowledgeIds === undefined ? {} : { knowledgeIds: known.knowledgeIds }),
  });
  return {
    checked: result.checked,
    ...(inputRefMode === undefined ? {} : { inputRefMode }),
    violations: result.violations.map((violation) => ({
      key: violation.key,
      ref: violation.ref,
      reason: violation.reason,
    })),
  };
}

/** One piece of live model activity, projected from public session events. */
export interface RunActivity {
  kind: 'text' | 'reasoning' | 'tool-call' | 'tool-result' | 'status';
  text: string;
  detail?: string;
  sessionId: string;
  /** Source session-event sequence, used to dedupe live and final projections. */
  seq?: number;
  createdAt: string;
}
export interface RunOutcome {
  status: 'succeeded' | 'failed' | 'cancelled';
  finalResponse?: string;
  error?: string;
  sessionId?: string;
  /** Digests reported by the executor; the control plane records them as run artifacts. */
  artifacts?: RunArtifact[];
  /** App-contributed result facts with stable business keys; recorded once for a succeeded run. */
  findings?: RunFinding[];
  /** 目标 §6：结构化临床角色输出契约（clinical-role-judgments/1）。worker 侧从 LLM 输出提取后
   *  随结果上报；收口按 parseClinicalRoleJudgments 封闭校验，畸形声明让 Run 失败而非静默裁剪。 */
  clinicalRoleJudgments?: unknown;
  /** SDK turn finish reason; success requires `completed`, not merely a returned run. */
  finishReason?: string | null;
  /** Latest assistant response and durable activity projection for the employee conversation view. */
  activities?: RunActivity[];
  /** True only when no unobserved descendant activity remains (worker-observed notifications). */
  descendantsDone?: boolean;
  /** Exact dispatched input prefix whose inbox admission and claim were observed. */
  consumedThrough?: number;
  /** Public root-session model/selection facts, not proof of adapter network traffic. */
  modelSelections?: Array<{ provider: string; model: string; reasoningEffort?: string }>;
  /** Explicit teardown settlement; never inferred from an assistant response. */
  cleanedUp?: boolean;
  /** Only true proves worker exit; absent evidence fails closed to UNKNOWN. */
  exitProven?: boolean;
  /** (DVP-06) What the proven exit covers: `domain` = a declared OS execution domain actually
   *  drained (child-process + executionDomain); `runtime-process` = the worker runtime/entry
   *  exited but no OS-confined domain proof exists (in-process entrance, or deployment opted into
   *  osDomainPolicy=development-double). The platform never claims domain proof it does not have. */
  exitScope?: 'domain' | 'runtime-process';
  /** Present when the close did not settle (timeout/failure) or the declared execution domain was
   *  not proven; carries a diagnostic code so the terminal reason is never a bare UNKNOWN. */
  closeError?: string;
}
export interface UserQuestionItem {
  id: string;
  question: string;
  header?: string;
  detail?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}
export interface UserQuestionRequest {
  requestId: string;
  sessionId: string;
  questions: UserQuestionItem[];
}
export type UserQuestionResult =
  | { answers: Array<{ id: string; selected: string[]; custom?: string }> }
  | { cancelled: true };
export interface RunLaunch {
  launchId: string;
  fencingToken: number;
  /** Present when the executor can report the worker's eventual outcome. */
  outcome?: Promise<RunOutcome>;
  /** Host process that runs the launch, when the executor knows it. */
  process?: {
    pid?: number;
    identity?: string;
    mode?: 'in-process' | 'child-process';
    /** A2: supervisor control file for child domains; persisted on the attempt for restart reads. */
    domainControlPath?: string;
  };
}
export interface RunExecutor {
  readonly kind: string;
  /** 调用模型的受管执行器必须显式声明。纯计算任务保持无模型路径。 */
  readonly requiresModelSnapshot?: boolean;
  dispatch(input: {
    run: RunRecord;
    plan: ExecutionPlan;
    inputs?: InputCommit[];
    /** Frozen model route for this run; null means the run predates the model catalog. */
    model?: ModelConfigSnapshot | null;
    launchId?: string;
    fencingToken?: number;
    /** SDK-native user questions are persisted and answered through the platform inbox. */
    onUserQuestion?: (request: UserQuestionRequest, context: { signal: AbortSignal }) => Promise<UserQuestionResult>;
    /** Called once the worker runtime is actually starting, so the run leaves STARTING early. */
    onStarted?: () => void;
    /** Live assistant/tool activity from public SDK notifications, before the run settles. */
    onActivity?: (activity: RunActivity) => void;
  }): Promise<RunLaunch>;
  cancel(launchId: string): Promise<boolean>;
}
export interface ControlStatus {
  apps: { active: number; revoked: number };
  runs: { total: number; queued: number; running: number; terminal: number };
  artifacts: number;
  executor: string;
  auditEntries: number;
  outbox?: Record<string, number>;
  approvals?: { active: number; revoked: number };
}
export interface CancelResult {
  record: RunRecord;
  cancelSettled: boolean;
}

/** ADR-0005 D2：学习个案事件的受限形状——只有标识与摘要，绝无正文、路径、工具输出或错误消息。
 *  幂等键 (kind, eventId)；eventId = `${runId}:terminal` 或 `review:${reviewId}`。 */
export interface KnowledgeCaptureEvent {
  eventId: string;
  contributor: 'platform-control';
  projectionVersion: 'l01-case/1';
  kind: 'run.failed' | 'run.unknown' | 'qc.completed'
    | 'decision.approved' | 'revision.manual_edited' | 'review.commented' | 'run.succeeded';
  runId: string;
  /** 该 Run 绑定的知识域（插件 identity）；未绑定时不入队，sink 不得猜测。 */
  pluginId: string;
  projectId?: string;
  /** 运行输入的规范摘要（只在运行记录已有摘要时带入）。 */
  inputDigest?: string;
  /** 已登记制品的摘要（单个；只在已有制品摘要时带入）。 */
  artifactDigest?: string;
  /** WP-B：payload 契约版本；v2 起允许携带 semantics 段。缺省视为 v1 旧形状（兼容存量事件）。 */
  payloadVersion?: 2;
  /** WP-B：correction / review.commented 的受控语义段（有界 note + 不可变证据引用）；
   *  仅这两类信号携带，终态 run 与 qc.completed 事件体保持旧形状。 */
  semantics?: KnowledgeCaseEventSemantics;
}

/** D14: the deployment-declared installation facts worker assembly may consult. `installed` is
 *  what this host actually has; `baseBundles` is the engine-owned baseline in its fixed order.
 *  The control plane never derives either from a plan or a plugin id. */
export interface WorkerAssemblyCatalog {
  installed: readonly InstalledProvider[];
  baseBundles: readonly string[];
}
export type WorkerAssemblyCatalogSource = (app: AppRecord) => WorkerAssemblyCatalog | null;

/** D14: current project-membership / data-authorization recheck performed immediately before a
 *  launch. The deployment supplies a directory-backed implementation (tests inject a synthetic
 *  double); any throw refuses dispatch. It is additive to policy.authorize, never a substitute. */
export interface DispatchAuthorizationContext {
  runId: string;
  appId: string;
  appVersion: string;
  workId: string | null;
  projectId?: string;
}
export type DispatchAuthorizationRecheck = (
  principal: Principal,
  context: DispatchAuthorizationContext,
) => void;

/** D20: 场景准入的服务端判定输入。五个维度全部由控制面解析：插件版本取自已登记发布，
 *  项目=Work 的服务端归属（请求参数永远不算），角色=身份源给出的主体类别，场景与风险等级
 *  由服务端调用方在创建时声明（不接受输入正文里的自述）。策略表由部署注入，判定本身永远在
 *  控制面执行，插件/UI 只能看到结论与原因。 */
export interface ScenarioAdmissionRequest {
  appId: string;
  appVersion: string;
  /** 发布描述符声明的插件制品身份（pluginId@pluginVersion），去重后按 pluginId 排序。 */
  plugins: Array<{ pluginId: string; pluginVersion: string }>;
  scenario: string;
  projectId?: string;
  workId?: string;
  /** 身份源给出的主体类别（Principal.kind）；更细的角色由部署策略自行解析。 */
  role: Principal['kind'];
  riskLevel: string;
  actorId: string;
}
export interface ScenarioAdmissionDecision {
  allowed: boolean;
  /** 拒绝原因（写入审计，供工作台如实展示）。 */
  reason?: string;
}
export type ScenarioAdmissionPolicy = (request: ScenarioAdmissionRequest) => ScenarioAdmissionDecision;
/** D20：一次准入判定的完整事实。`denied` 有值即拒绝；request 原样写入审计。 */
export interface ScenarioAdmissionJudgment {
  request: ScenarioAdmissionRequest;
  denied?: string;
}
/** D26: retry options. A retry is a NEW Run, so it accepts the same D20 admission declarations
 *  and idempotency key a fresh creation accepts — plus the optional model choice it always had. */
export interface RetryRunOptions {
  modelSelectionId?: string;
  modelOptions?: unknown;
  scenario?: string;
  riskLevel?: string;
  idempotencyKey?: string;
  /** KT-2：重试沿用同一份冻结输入，缺省继承原 Run 的输入工件清单；显式给出则以新声明为准。 */
  inputArtifacts?: string[];
}

/** D26: one dispatch-outbox row as the reconciliation view sees it (latest message per Run). */
export interface OutboxBacklogItem {
  runId: string;
  workId: string | null;
  appId: string;
  appVersion: string;
  runState: string;
  messageId: string;
  kind: string;
  state: 'PENDING' | 'CLAIMED' | 'DONE' | 'DEAD';
  attempts: number;
  nextAttemptAt: string;
  claimExpiresAt: string | null;
  claimedBy: string | null;
  lastError: string | null;
  updatedAt: string;
  /** PENDING and due — stuck instead of dispatched. */
  overdue: boolean;
  /** CLAIMED with an expired claim lease — the claimer may have died mid-turn. */
  staleClaim: boolean;
  /** PENDING after a failed attempt, backing off. */
  retrying: boolean;
}
/** D26: the bounded reconciliation report. Facts it cannot see are named in `verdict.limits`. */
export interface OutboxReconciliation {
  generatedAt: string;
  window: {
    scannedRuns: number;
    totalRuns: number;
    truncated: boolean;
    limit: number;
    messagesPerRun: 'latest-only';
    note: string;
  };
  dispatch: {
    counts: Record<string, number> | null;
    countsScope: string;
    items: OutboxBacklogItem[];
    deadLetters: OutboxBacklogItem[];
    overdue: number;
    staleClaims: number;
    retrying: number;
    runsWithoutMessage: number;
  };
  knowledgeCapture: {
    counts: Record<string, number> | null;
    countsScope: string;
    note: string;
  };
  duplicates: {
    idempotencyKeys: Array<{ appId: string; idempotencyKey: string; runIds: string[] }>;
    knowledgeRedeliveries: Array<{ eventId: string; at: string; kind: string }>;
    note: string;
  };
  verdict: { clean: boolean; findings: string[]; limits: string[] };
}

/** D14: how a knowledge-declaring app must obtain its fixed binding at Run creation.
 *  - `service`: a synchronous D11 binder is required; absence refuses creation (no file fallback).
 *  - `development-double`: the read-only file source (KA11) is the explicit development path and
 *    is audited as such; a missing snapshot stays honestly unbounded.
 *  - `unconfigured`: no binding source at all — knowledge-declaring apps are refused.
 *  A service constructed directly (unit tests, embedding) defaults to `development-double`; the
 *  deployment entrance (bootstrap) is the policy authority and always sets it explicitly. */
export type KnowledgeBindingPolicy = 'service' | 'development-double' | 'unconfigured';

/** D11 B-01 input, minus the identity fields the control plane derives itself (principal). */
export interface RunKnowledgeBindingRequest {
  idempotencyKey: string;
  appId: string;
  appVersion: string;
  releaseDigest: string;
  pluginId: string;
  projectId: string;
  scenario?: string;
  scope: KnowledgeTenantScope;
  actorId: string;
}
/** D11 B-01 result projected onto the fields a Run must freeze. Any field the binding service
 *  omitted stays absent here — the control plane never fills a gap with a guess. */
export interface RunKnowledgeBindingResult {
  bindId: string;
  bindDigest: string;
  bindingEpoch: number;
  snapshotDigest: string;
  total: number;
  issuedAt: string;
  validUntil: string;
  pluginId: string;
  projectId?: string;
  appId?: string;
  appVersion?: string;
  releaseDigest?: string;
  /** The binding's own declared scope (D05: missing org/region means not bound). */
  scope?: { orgId?: string; region?: string; projectId?: string; pluginId?: string; scenario?: string; edc?: string; locale?: string };
  records?: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
  release?: { releaseId: string; version: number; manifestDigest: string };
  excluded?: Array<{ knowledgeId: string; revision: number; reason: string }>;
  audience?: string;
  declaration?: 'consumes' | 'declared-none';
}
/** D11 B-03 result (the control plane only needs the verdict fields). */
export interface RunKnowledgeRevalidation {
  valid: boolean;
  bindingEpoch?: number;
  currentReleaseVersion?: number;
  reason?: 'EXPIRED' | 'RELEASE_MOVED' | 'WITHDRAWN_ENTRIES' | 'AUTH_REVOKED';
  affected?: Array<{ knowledgeId: string; revision: number }>;
}
/** D14 seam over D11: acquire a fixed binding at Run creation and (optionally) revalidate the
 *  same reference before dispatch. `bind` is synchronous because Run creation is synchronous and
 *  D05 P-01 forbids doing the binding inside the write transaction; an asynchronous
 *  (HTTP) binding channel therefore cannot satisfy this seam — the deployment must provide a
 *  synchronous binder or run in `development-double` explicitly. */
export interface RunKnowledgeBinder {
  bind(request: RunKnowledgeBindingRequest): RunKnowledgeBindingResult;
  revalidate?(
    binding: { bindId: string; bindDigest: string },
    request: { actorId: string; pluginId: string; projectId?: string; scope: KnowledgeTenantScope },
  ): RunKnowledgeRevalidation;
}
/** Additive binding fields persisted inside RunRecord.knowledge (JSON body, no schema change). */
export interface RunKnowledgeBindingFields {
  bindId?: string;
  bindDigest?: string;
  bindingEpoch?: number;
  declaration?: 'consumes' | 'declared-none';
  bindingMode?: 'service' | 'file' | 'legacy';
  validUntil?: string;
  excluded?: Array<{ knowledgeId: string; revision: number; reason: string }>;
  audience?: string;
  /** 派发前预取的已激活临床经验摘要（workerPrompt 自动注入；失败降级时缺席，不进绑定摘要）。 */
  excerpts?: KnowledgeExcerpt[];
}
export type RunKnowledgeRecord = NonNullable<RunRecord['knowledge']> & RunKnowledgeBindingFields;
/** Read a Run's knowledge binding with its D14 fields (the stored body may carry more than the
 *  base RunRecord type declares; nothing is added when absent). */
export const runKnowledgeOf = (run: RunRecord): RunKnowledgeRecord | undefined =>
  run.knowledge as RunKnowledgeRecord | undefined;

const BIND_DIGEST = /^[a-f0-9]{64}$/;
const BIND_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
/** 绑定有效期判断（创建校验与派发重绑共用）：缺省或非法 validUntil 按已过期处理。 */
const knowledgeBindingExpired = (validUntil: unknown, nowMs: number = Date.now()): boolean => {
  const until = typeof validUntil === 'string' ? Date.parse(validUntil) : Number.NaN;
  return !Number.isFinite(until) || until <= nowMs;
};
/** 派发前重绑的最小剩余有效期：距过期不超过该值即视为需要重绑（与 assertDispatchKnowledge 同一字段）。 */
const KNOWLEDGE_BINDING_REFRESH_MARGIN_MS = 60_000;
const knowledgeBindingNeedsRefresh = (validUntil: unknown, nowMs: number = Date.now()): boolean =>
  knowledgeBindingExpired(validUntil, nowMs + KNOWLEDGE_BINDING_REFRESH_MARGIN_MS);
/** 派发期重绑写回的绑定记录：附加 refreshKey 幂等标记（同一派发尝试序号只绑一次）。 */
type RefreshedRunKnowledge = RunKnowledgeRecord & { refreshKey?: string };
/** D20：场景/风险等级是部署元数据里的短标签，不是自由文本。 */
// 保持知识层清单校验单源，同时让 HTTP 与 Cordis 返回同一封闭错误码。
function checkedInputManifest(value: unknown) {
  try {
    return buildRunInputManifest(value);
  } catch (error) {
    if (error instanceof Error && error.message === 'RUN_INPUT_MANIFEST_INVALID') {
      throw new PlatformError('RUN_INPUT_MANIFEST_INVALID');
    }
    throw error;
  }
}

const ADMISSION_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
/** D20/D26: the documented default semantics of an admission declaration. Exported so entry
 *  points can project the *effective* labels they asked for in their response without inventing
 *  a second rule; the authoritative judgment (and its validation) stays in the service. */
export const effectiveAdmissionLabels = (options: { scenario?: string; riskLevel?: string }): {
  scenario: string;
  riskLevel: string;
} => ({
  scenario: options.scenario ?? 'default',
  riskLevel: options.riskLevel ?? 'standard',
});
/** D20：创建方幂等键；同一 app 内唯一，重复提交按既有 Run 拒绝。 */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/** KT-3：规则级采用账的封闭形态（进入 usage outbox 前校验）。只允许标识与摘要：
 *  `{runId, matrixDigest, rules[{ruleId, artifactRef?, knowledgeRefs[]}]}`；规则内键集合封闭，
 *  knowledgeRefs 只含 `{knowledgeId, revision, contentDigest}`。任何多余键、非 hex64 摘要、
 *  空规则集一律 `KNOWLEDGE_RUN_RULE_USAGE_INVALID`（不裁剪放行）。 */
const RULE_USAGE_KEYS = ['runId', 'matrixDigest', 'rules'] as const;
const RULE_KEYS = ['ruleId', 'artifactRef', 'knowledgeRefs'] as const;
const RULE_REF_KEYS = ['knowledgeId', 'revision', 'contentDigest'] as const;
const RULE_ARTIFACT_KEYS = ['sha256', 'page', 'rowKey'] as const;
const RULE_USAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const HEX64 = /^[a-f0-9]{64}$/;

export interface RuleUsagePayload {
  runId: string;
  matrixDigest: string;
  rules: Array<{
    ruleId: string;
    artifactRef?: { sha256: string; page: string; rowKey: string } | null;
    knowledgeRefs: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
  }>;
}

function closedKeys(value: unknown, allowed: readonly string[], required: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value as Record<string, unknown>);
  return keys.every((key) => allowed.includes(key)) && required.every((key) => key in (value as Record<string, unknown>));
}

export function parseRuleUsagePayload(input: unknown): RuleUsagePayload {
  const invalid = new Error('KNOWLEDGE_RUN_RULE_USAGE_INVALID');
  if (!closedKeys(input, RULE_USAGE_KEYS, RULE_USAGE_KEYS)) throw invalid;
  const raw = input as Record<string, unknown>;
  if (typeof raw.runId !== 'string' || !RULE_USAGE_ID.test(raw.runId)) throw invalid;
  if (typeof raw.matrixDigest !== 'string' || !HEX64.test(raw.matrixDigest)) throw invalid;
  if (!Array.isArray(raw.rules) || raw.rules.length === 0 || raw.rules.length > 512) throw invalid;
  const seenRules = new Set<string>();
  const rules = raw.rules.map((rule) => {
    if (!closedKeys(rule, RULE_KEYS, ['ruleId', 'knowledgeRefs'])) throw invalid;
    const value = rule as Record<string, unknown>;
    if (typeof value.ruleId !== 'string' || !RULE_USAGE_ID.test(value.ruleId)) throw invalid;
    if (seenRules.has(value.ruleId)) throw invalid;
    seenRules.add(value.ruleId);
    let artifactRef: { sha256: string; page: string; rowKey: string } | null = null;
    if (value.artifactRef !== undefined && value.artifactRef !== null) {
      if (!closedKeys(value.artifactRef, RULE_ARTIFACT_KEYS, RULE_ARTIFACT_KEYS)) throw invalid;
      const artifact = value.artifactRef as Record<string, unknown>;
      if (typeof artifact.sha256 !== 'string' || !HEX64.test(artifact.sha256)) throw invalid;
      if (typeof artifact.page !== 'string' || !artifact.page) throw invalid;
      if (typeof artifact.rowKey !== 'string' || !artifact.rowKey) throw invalid;
      artifactRef = { sha256: artifact.sha256, page: artifact.page, rowKey: artifact.rowKey };
    }
    if (!Array.isArray(value.knowledgeRefs) || value.knowledgeRefs.length > 64) throw invalid;
    const knowledgeRefs = value.knowledgeRefs.map((ref) => {
      if (!closedKeys(ref, RULE_REF_KEYS, RULE_REF_KEYS)) throw invalid;
      const item = ref as Record<string, unknown>;
      if (typeof item.knowledgeId !== 'string' || !RULE_USAGE_ID.test(item.knowledgeId)) throw invalid;
      if (!Number.isSafeInteger(item.revision) || (item.revision as number) < 1) throw invalid;
      if (typeof item.contentDigest !== 'string' || !HEX64.test(item.contentDigest)) throw invalid;
      return {
        knowledgeId: item.knowledgeId,
        revision: item.revision as number,
        contentDigest: item.contentDigest,
      };
    });
    return { ruleId: value.ruleId, artifactRef, knowledgeRefs };
  });
  return { runId: raw.runId, matrixDigest: raw.matrixDigest, rules };
}

/** Work 级 Run 创建（普通创建与队形步骤创建共用）的创建方选项；语义见各字段注释。 */
export interface WorkRunCreationOptions {
  /** EL-06 M11：服务端专用受信个案绑定（仅 createWorkRun 内部选项注入，不经 HTTP/公开入参）。 */
  trustedCaseBinding?: import('./learning/trusted-case-binding.js').TrustedCaseBinding;
  modelSelectionId?: string;
  modelOptions?: unknown;
  sourceRef?: string;
  /** D20：服务端调用方声明的场景与风险等级（读取自权威元数据，不接受输入正文自述）；
   *  缺省 default/standard。是否准入由部署注入的策略表在控制面判定。 */
  scenario?: string;
  riskLevel?: string;
  /** D20：创建方幂等键（同一 app 内唯一）。同一键的重复提交按既有 Run 拒绝，不产生第二次执行。 */
  idempotencyKey?: string;
  /** KT-2 / 架构 §13 D-GAP1：本次 Run 实际输入包含的**工件类型**（如 als_form_visit_matrix /
   *  visit_activation_config / protocol_schedule_table）。由服务端调用方按权威元数据声明，
   *  绝不从输入正文推断；只影响知识检索的槽位可满足性排序，不扩权、不阻断任何读取。 */
  inputArtifacts?: string[];
  /** H01-04：训练 OFF 臂先验引用（部署级已批准 armId，员工请求体不参与授权）。仅在
   *  knowledgeMode='OFF' 时校验；缺省即未授权，403。 */
  trainingArmId?: string;
  /** FR-004 双臂对照：knowledge OFF 臂结构化禁用知识消费（不绑定任何知识快照）。
   *  OFF 臂 Run 的 `knowledge.declaration` 为 `'declared-none'`，`records` 为空，
   *  且 `knowledgeAnnotation` 为 `'disabled-by-arm'`——如实标注，不伪装零命中。
   *  ON 臂（缺省）正常绑定发布后快照。 */
  knowledgeMode?: 'OFF' | 'ON';
  /** 目标 §1：创建方声明的任务临床主题（权威元数据，不从输入正文推断，D20）。
   *  与应用声明的 clinicalRoleTopicHints × inputArtifacts 合并冻结进 Run，
   *  workerPrompt 据此在声明需求之外动态叠加相关专家角色。 */
  clinicalRoleTopics?: string[];
  /** 发起来源（服务端调用方声明，绝不从请求体/输入正文读取）：缺省 page；会话工具发起时
   *  声明 chat；队形步骤入口一律记为 formation（override.formation 优先）。 */
  source?: 'page' | 'chat';
}

/** 只读运行会话投影条目（由 Run 记录/事件/成果即时派生，不落第二权威表）。 */
export interface RunConversationItem {
  seq: number;
  kind: 'input' | 'status' | 'step' | 'activity' | 'result' | 'failure' | 'artifact';
  roleId?: string;
  stepId?: string;
  status?: string;
  text?: string;
  errorCode?: string;
  artifact?: { name: string; digest: string; bytes: number; mediaType?: string; createdAt?: string };
}

/** 队形步骤创建入口的改写项：goal/idempotencyKey 由入口给定；formation 随 Run 的可信上下文冻结，
 *  并使创建流程走 runs.createStep（不查两道活动 Run 约束、审计换队形动作名）。
 *  peerReview 为 QCP-01 平级复核 Run：同 Work 新建一条与源 Run 平级、不互斥的 Run，并把复核岗位
 *  冻结进 Run 的临床角色选角。 */
interface FormationRunOverride {
  /** A01-W1c：批次事务创建（launchTransaction）注入的局部回调队列——非全局/实例可变状态。
   *  afterCommit 在外层事务提交成功后执行（lead 物化等），afterRollback 在外层回滚后补写
   *  （拒绝审计等）；未注入即非批次路径，行为与既有完全一致。回调必须纯同步，绝不跨 await。 */
  defer?: { afterCommit: Array<() => void>; afterRollback: Array<() => void> };
  goal?: string;
  idempotencyKey?: string;
  runId?: string;
  formation?: { formationId: string; planId: string; stepId: string; roleId: string; attempt: number };
  /** ROL-05：队形步骤按岗位注入的临床角色选角——roles 精确指定该岗位 id@version（快照解析
   *  不到就不注入）；创建流程把它冻结进 Run 的 clinicalRoleSelection，worker 按 id@version 取角。 */
  clinicalRoleSelection?: { roles: Array<{ id: string; version: string }> };
  peerReview?: { sourceRunId: string; reviewerRoleId: string; visibleInputs: readonly string[] };
}

/** 步骤目标文本：由工作原目标、步骤号、岗位、输入/输出工件名拼出一段给执行方的中文说明，
 *  只含编排事实，不写任何具体业务内容。 */
const formationStepGoal = (workGoal: string, step: PlanStep): string => {
  const inputs = step.inputs.length > 0 ? step.inputs.join('、') : '（无声明输入）';
  const outputs = step.outputs.length > 0 ? step.outputs.join('、') : '（无声明输出）';
  return `本次执行是工作「${workGoal}」编排计划中的步骤 ${step.stepId}，岗位为 ${step.roleId}：` +
    `应基于输入工件 ${inputs} 开展工作，完成后产出输出工件 ${outputs}。`;
};

/** 命中规则的稳定代号：只记规则名与条数，绝不记被命中的原文片段。 */
const subjectDataRuleName = (rule: string): string => {
  const idIndex = SUBJECT_ID_PATTERNS.indexOf(rule);
  return idIndex >= 0 ? `SUBJECT_ID_${idIndex + 1}` : rule;
};

/** 受试者级数据（FAL-11）的待检文本：当前只覆盖 worker 最终回复。
 *  这是控制面侧降低误报的收敛，内核规则本身未改（detectSubjectLevelData 与 SUBJECT_ID_PATTERNS
 *  原样调用）。工件元数据串（name/sourcePath/mediaType/digest）不再参与探测：这些是系统内部
 *  标识，含临时目录名与 UUID 片段，会被「中心号-受试者号」规则误命中（如 UUID 里的 `60-47`），
 *  而它们并不代表产物里出现受试者级数据；产物正文的探测属执行器职责。 */
const subjectDataProbeTexts = (outcome: RunOutcome): string[] => {
  const texts: string[] = [];
  if (typeof outcome.finalResponse === 'string' && outcome.finalResponse) texts.push(outcome.finalResponse);
  return texts;
};

/** 从 Run 冻结的 context.formation 取步骤失败处置所需的身份；普通 Run 或无队形身份返回 undefined。 */
const stepFailureTargetOf = (record: RunRecord): StepFailureTarget | undefined => {
  const context = record.context as (RunRecord['context'] & {
    formation?: { formationId?: unknown; stepId?: unknown; roleId?: unknown; attempt?: unknown };
  }) | undefined;
  const identity = context?.formation;
  if (identity === undefined || typeof identity !== 'object') return undefined;
  const { formationId, stepId, roleId, attempt } = identity;
  if (typeof formationId !== 'string' || typeof stepId !== 'string' || typeof attempt !== 'number') {
    return undefined;
  }
  return { formationId, stepId, roleId: typeof roleId === 'string' ? roleId : '', attempt, reason: record.snapshot.reason };
};

/** R03：本次 Run 是否为授权整合岗——队形步骤身份指向的步骤 kind 为 integration。
 *  普通 Run、无队形身份或队形已不可读时一律按未授权处理（失败关闭）。 */
const isIntegrationStepRun = (
  record: RunRecord,
  formationGet: (formationId: string) => { steps: readonly { stepId: string; kind: string }[] } | undefined,
): boolean => {
  const context = record.context as (RunRecord['context'] & {
    formation?: { formationId?: unknown; stepId?: unknown };
  }) | undefined;
  const identity = context?.formation;
  if (identity === undefined || identity === null || typeof identity !== 'object') return false;
  if (typeof identity.formationId !== 'string' || typeof identity.stepId !== 'string') return false;
  const snapshot = formationGet(identity.formationId);
  if (snapshot === undefined) return false;
  return snapshot.steps.some((step) => step.stepId === identity.stepId && step.kind === 'integration');
};

/** MDL-02：角色级模型路由的一行（管理面写一行、派发面只读；事实来源是 role_model_routing 表）。 */
export interface RoleModelRoutingRecord {
  roleId: string;
  modelId: string;
  family: string;
  updatedAt: string;
}

/** MDL-02：复核派发时的模型路由事实。写作角色未配模型时 routed=false——无法确认异族就如实记
 *  未路由，不拿别的角色的模型顶替，也不把「无法确认」伪装成异族。 */
type ReviewModelRouting =
  | {
      routed: true;
      writerRoleId: string;
      writerModelId: string;
      writerFamily: string;
      reviewerModelId: string;
      reviewerFamily: string;
      sameFamilyReview: boolean;
    }
  | { routed: false; writerRoleId: string; reason: 'WRITER_MODEL_UNCONFIGURED' };

/** PLT-11：Run 创建时冻结的 Work 基线引用（没有基线就不伪造，读回 undefined）。 */
export interface RunWorkBaselineRef {
  workId: string;
  baselineVersion: number;
  projectionDigest: string;
}

/** PLT-11：从 Run 记录里取基线引用（形状不符按没有处理，不推定）。 */
export function runWorkBaselineRefOf(run: RunRecord): RunWorkBaselineRef | undefined {
  const raw = (run.context as Record<string, unknown> | undefined)?.workBaselineRef as
    | { workId?: unknown; baselineVersion?: unknown; projectionDigest?: unknown }
    | undefined;
  if (raw === undefined) return undefined;
  if (typeof raw.workId !== 'string' || raw.workId === '') return undefined;
  if (!Number.isSafeInteger(raw.baselineVersion) || (raw.baselineVersion as number) < 1) return undefined;
  if (typeof raw.projectionDigest !== 'string' || raw.projectionDigest === '') return undefined;
  return {
    workId: raw.workId,
    baselineVersion: raw.baselineVersion as number,
    projectionDigest: raw.projectionDigest,
  };
}

/** W3 围栏结果收窄（纯函数）：withCommandEffect 返回字符串，只有原写回联合的取值原样放行；
 *  'FENCED'（围栏不符、效果不明）与任何未知串都折算 CONFLICT（接线层折算 STALE 留审计），
 *  绝不误报 APPLIED。 */
function bindApplyOutcomeOfEffect(effect: string): BindApplyOutcome {
  return effect === 'APPLIED' || effect === 'SAME' || effect === 'CONFLICT'
    || effect === 'RUN_NOT_FOUND' || effect === 'RUN_NOT_QUEUED'
    ? effect
    : 'CONFLICT';
}

/** 知识服务访问面上沉淀回执门禁所需的方法（合同新增可选能力，旧实现可缺省）。 */
interface KnowledgeCaptureAccess {
  learningCasesByRun?(
    principal: KnowledgePrincipal,
    context: KnowledgeContext,
    runId: string,
    options?: { status?: LearningCaseStatus },
  ): Promise<readonly unknown[]>;
}

export class PlatformControlService {
  private readonly store: PlatformStorePort;
  private readonly registry: ApplicationRegistry;
  private readonly runs: RunRepository;
  private readonly works: WorkRepository;
  private readonly projects: ProjectRepository;
  private readonly domains: ExecutionDomainRepository;
  private readonly bindings: WorkSessionBindingRepository;
  private readonly submissions: SubmissionRepository;
  private readonly governance: SessionGovernanceRepository;
  private readonly inputBaselines: InputBaselineRepository;
  private readonly deliveryPackages: DeliveryPackageRepository;
  /** REL-05：紧急封禁登记（内存态；重启后由发布台账重建）。 */
  private readonly emergencyBans: EmergencyBanRegistry;
  /** REL-05：在途封禁步骤收口结论（内存态封存；UNKNOWN 即禁止重派的事实）。 */
  private readonly bannedStepSettles = new Map<string, BannedStepSettle>();
  /** DLV-05：缺陷召回接线（查询 + 专用撤回通道）；首次使用时装配，通道与服务只构造一次。 */
  private recallWiringInstance: RecallWiring | undefined;
  /** I18-02：部署声明的区域驻留计划（五类处理面 + 获准副本区域）；运行期由平台负责人写入。 */
  private residencyPlanState: RegionResidencyPlan | null = null;
  /** KNW-12：bindId→runId 的服务端权威登记（落在控制面 PG 的 knowledge_bindings 表）。 */
  private authoritativeBindingsStore?: PgAuthoritativeBindingRegistry;
  private policy: PlatformPolicy;
  private readonly requireArtifacts: boolean;
  private readonly requireReleaseApproval: boolean;
  private readonly productionHealthMaxAgeMs = productionHealthWindow(process.env);
  private readonly requireModelHealth: boolean;
  private readonly requireModelApproval: boolean;
  /** ENT-04：资产准入配置；undefined 表示未启用（默认放行，既有部署行为不变）。 */
  private readonly assetAdmission?: { region: string; allowedProviders: readonly string[]; allowedModelRegions: readonly string[] };
  private readonly quotaMaxConcurrentRunsPerProject: number;
  private readonly quotaMaxRunsPerDayPerProject: number;
  private readonly maxConcurrentRuns: number;
  private readonly cancelTimeoutMs: number;
  /** H01-04：训练 OFF 臂先验授权表（部署级）。 */
  private readonly experimentPolicy: { mode?: 'required'; trainingArmIds?: readonly string[] } | undefined;
  /** H01-04：训练臂只读查询（部署注入训练台账，缺省 undefined）。 */
  private readonly trainingArmLookup?: (armId: string) => { knowledgeMode: 'OFF' | 'ON'; state: string } | undefined;
  /** H01-05：OS 执行域策略（部署级，缺省 development-double）。 */
  private readonly osDomainPolicy: 'required' | 'development-double';
  /** W6：开发替身豁免（configureControlService 装配点注入，缺省 false）。development-double
   *  替身架构上只能报 runtime-process 退出证明（绝不冒称域证明），required 部署下无豁免则替身
   *  run 必落 EXIT_SCOPE_INSUFFICIENT；豁免生效时留 warn 痕迹，不静默。 */
  private developmentDouble = false;
  /** ENG-04 / REG-15：出口侧脱敏开关（装配一次）。关闭时出口原样返回，既有行为不变。 */
  private readonly dataSecurity: DataSecurityConfig;
  /** ENG-04：本服务的日志出口；用装配后的开关构造，关闭时输出与全局 logger 完全一致。 */
  private readonly log: Logger;
  /** 队形执行（首批、显式入口、默认关闭）：start/get/pump/终态结算都经 formation-service 装配层。 */
  private readonly formations: FormationControlService;
  /** 队形执行开关（配置 formation.enabled 装配一次；配置层默认开启）。关闭时旧路径零改动。 */
  private formationEnabled = true;
  /** EL-04/13 运行时协作修订接线：开关开启且存储具备 PG 能力时懒装配；缺存储返回 null。 */
  private collaborationWiring: CollaborationRevisionWiring | null | undefined;
  /** WP-03 决策开关（部署装配一次性设置）：四个决策门调用点都传它；缺省全 off，与配置缺省一致。 */
  private decisionSwitches: DecisionSwitches = DEFAULT_DECISION_SWITCHES;
  /** Only launches admitted by this live service may receive automatic lease renewal. */
  private readonly supervisedLaunches = new Map<string, { owner: string; executor: RunExecutor }>();
  private executor: RunExecutor | null;
  /** W3/R6: executors registered for one exact runtime bundle digest. Dispatch resolves the
   *  worker by the RUN's frozen bundle — never by the app's default release — so two different
   *  artifacts drain under their original locks and a run whose artifact is missing never
   *  starts, never falls back to another version's worker. */
  private readonly executorsByDigest = new Map<string, RunExecutor>();
  private knowledgeSource?: (
    app: AppRecord,
    projectId: string,
    scope: KnowledgeTenantScope,
    options?: { actorId?: string },
  ) => RunRecord['knowledge'] | undefined;
  private knowledgeScope?: KnowledgeDeploymentScope;
  /** D14: fixed-binding acquisition policy and the synchronous D11 binder (or a test double). */
  private knowledgeBindingPolicy: KnowledgeBindingPolicy = process.env.NODE_ENV === 'production' ? 'unconfigured' : 'development-double';
  private knowledgeBinder?: RunKnowledgeBinder;
  private knowledgeCommandBinder?: (request: RunKnowledgeBindingRequest) => Promise<RunKnowledgeBindingResult>;
  /** 绑定命令的本方服务身份（部署经 config.serviceIdentity 注入）；未配置时命令按服务不可用
   *  重试，不触碰绑定服务。 */
  private serviceIdentity?: ServiceIdentityConfig;
  /** KT-0h：部署声明的受控文件清单；null=未声明（每个 Run 标注 BOUNDARY_NOT_ENFORCED）。 */
  private readBoundary: ControlledFileManifest | null = null;
  /** D14: installed catalog assembly may consult; absent keeps the legacy single-bundle dispatch. */
  private workerCatalog?: WorkerAssemblyCatalogSource;
  private dispatchRecheck?: DispatchAuthorizationRecheck;
  /** IDN-03：项目成员/撤权事件通道（部署注入）；未装配时撤权判定不参与派发前复核。 */
  private membershipChannel?: MembershipChannelPort;
  /** 可选注入：返回本次 Run 已知的候选修订集合；未注入时返回 undefined（跳过校验）。 */
  candidateRevisionsForRun?: (runId: string) => KnownCandidateRevisions;
  /** D20: 场景准入策略表（部署注入）；未装配=该部署不做场景准入，不伪造结论。 */
  private scenarioAdmission?: ScenarioAdmissionPolicy;
  /** 场景注册表（部署注入；缺省为内置五场景）；Run 创建据此解析场景并冻结 run.scenario。 */
  private readonly scenarioRegistry: ScenarioRegistry;
  /** 岗位字典查询（部署注入）；未注入时角色上下限校验跳过字典核对。 */
  private readonly roleExists?: (roleId: string) => boolean;
  /** WP-13 决定包与全局停止服务：装配一次，包装方法只做「带主体转发 + 转视图」。
   *  路由来源默认不配置（内核按 NO_QUALIFIED_ROUTE 如实拒绝），由部署经 setDecisionRouting 注入。 */
  private readonly decisionPackages: DecisionPackageService;
  private readonly globalStops: GlobalStopService;
  private decisionRouting: ((context: RoutingSourceContext) => RoutingInput) | undefined;
  /** L1/L2/L3 知识权威服务访问面（进程内或 HTTP）；未装配时交互端点 503 降级（§5 故障语义）。 */
  private knowledgeAccess?: KnowledgeAccess;
  /** 生成类 Run 完成前知识检索门禁的模式；缺省 observe。 */
  private knowledgeRetrievalGate: KnowledgeRetrievalGateMode = 'observe';
  /** 学习类供稿 Run 完成前知识沉淀回执门禁的模式；缺省 off。 */
  private knowledgeCaptureGate: KnowledgeCaptureGateMode = 'off';
  /** ADR-0005 D2：学习个案投递 sink（部署装配）；接收标识/摘要事件与按其派生的知识上下文，
   *  只能记录个案结局，不能改写运行事实或激活知识。 */
  private knowledgeCaptureSink?: (input: {
    event: KnowledgeCaptureEvent;
    context: { pluginId: string; projectId?: string; orgId?: string; region?: string };
  }) => { outcome?: string } | void | Promise<{ outcome?: string } | void>;
  /** O1：知识捕获/学习连续区段实现（learning/knowledge-capture.ts），构造时装配；
   *  本类只保留同签名转发入口（外部调用点与测试探针不受迁移影响）。 */
  private readonly knowledgeCapture: KnowledgeCapture;
  private closed = false;
  private readonly conversationActivities = new Map<string, NonNullable<RunOutcome['activities']>>();
  /** Live activity feed (E4-7): cursor-tagged entries so SSE can resume without re-reading the run. */
  private readonly activityLog = new Map<string, Array<{ cursor: number; activity: RunActivity }>>();
  private readonly activityCursor = new Map<string, number>();
  private readonly activityWaiters = new Map<string, Set<(entry: { cursor: number; activity: RunActivity }) => void>>();
  private readonly conversationInputs = new Map<string, Array<{ role: 'user'; text: string; createdAt: string }>>();
  /** Live waiters for SDK user questions; persistence is the durable inbox the UI reads. */
  private readonly interactionWaiters = new Map<string, (result: UserQuestionResult) => void>();
  /** FAL-03：每个 Run 一个无进展跟踪器，随 Run 终态删除。 */
  private readonly progressTrackers = new Map<string, RunProgressTracker>();
  private defaultExecutorInstanceId: string;
  private readonly sealRoot: string;
  /** ROL-06 战绩账：独立 JSON 台账（不升 schema 版本），终态事实与读口共用同一实例。 */
  private readonly trackRecords: TrackRecordLedger;
  /** DLV-02：部署级放行档位入参；未配置时不判档位（既有部署行为不变）。 */
  private readonly releaseTier?: ReleaseTierConfig;
  /** DLV-02：战绩达标读口；缺省 false。 */
  private readonly releaseTrackRecordMet?: (app: { appId: string; appVersion: string }) => boolean;
  /** REL-02：组织发布策略；未配置时不自动置默认指针（A1 人工）。 */
  private readonly releasePointerPolicy?: NonNullable<ServiceOptions['releasePointerPolicy']>;
  /** SCN-05：部署配置里的跨应用接力登记（只读，运行期不加通道）。 */
  private readonly relayRegistrations: readonly RelayRegistration[];
  /** AUT-05：自治规则与阈值修改的具名管理员名单；未配置时按平台角色口径判定。 */
  private readonly autonomyAdminActors?: readonly string[];
  constructor(
    path: string,
    executor: RunExecutor | null = null,
    policy: PlatformPolicy = new LocalOperatorPolicy(),
    options: ServiceOptions = {},
  ) {
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.cancelTimeoutMs) || this.cancelTimeoutMs < 1 || this.cancelTimeoutMs > 300_000) {
      throw new PlatformError('CANCEL_TIMEOUT_INVALID');
    }
    this.store = options.store ?? new PlatformStore(path);
    this.sealRoot = options.artifactRoot ?? join(dirname(path), 'artifacts');
    this.trackRecords = new TrackRecordLedger(
      options.trackRecordLedgerPath ?? join(dirname(path), 'track-records.json'), undefined,
      commit => this.store.transaction(() => {
        // 多个控制进程对同一台账串行执行读、判重和原子替换，进程退出自动释放事务锁。
        this.store.db.prepare("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':track-record-ledger', 0)) AS locked").get();
        return commit();
      }),
    );
    this.releaseTier = options.releaseTier;
    this.releaseTrackRecordMet = options.releaseTrackRecordMet;
    this.releasePointerPolicy = options.releasePointerPolicy;
    // SCN-05：接力登记只来自部署配置——直接注入优先，其次按 DSH_HOME 口径加载指定文件；
    // 加载失败即启动失败（不静默退化成零登记）。
    this.relayRegistrations = options.relayRegistrations
      ?? (options.relayDirectory === undefined
        ? []
        : loadRelayDirectorySource(options.relayDirectory).registrations);
    this.autonomyAdminActors = options.autonomyAdminActors;
    // 场景注册表缺省为内置五场景（SCN-02）：部署不注入时 Run 创建仍能解析场景并冻结事实。
    // 内置声明登记时不查部署岗位字典（字典只用于部署侧应用的必备角色核对）。
    this.roleExists = options.roleExists;
    this.scenarioRegistry = options.scenarios ?? createBuiltinScenarioRegistry();
    this.registry = new ApplicationRegistry(this.store, {
      scenarios: this.scenarioRegistry,
      ...(options.roleExists ? { roleExists: options.roleExists } : {}),
      ...(options.requireAppRequiredRoles ? { requireRequiredRoles: true } : {}),
    });
    this.runs = new RunRepository(this.store);
    // L01-C：终态运行把“run→知识版本 + 结局枚举”聚合并推给知识服务（无业务内容）；K9：协作
    // 修订链先于队形结算（协作写/续作重开失败则本次不结算）；其余同 C-37：结算与 Run 终态同一
    // 事务原子提交，回写失败带审计原样外抛并整体回滚。
    this.runs.onTerminalRun = (record) => {
      this.pushKnowledgeUsage(record);
      // K9/CR01：协作链先于队形结算执行（协作写或续作重开失败即不结算：防提前 settle、步骤保持
      // RUNNING 不被泵重派/不放行复核）；开关关闭或无协作计划时与旧顺序一致，其他链路不变。
      let withholdSettle = false;
      try {
        withholdSettle = this.handleCollaborationRunTerminal(record);
      } catch (error) {
        withholdSettle = true;
        const code = (error as { code?: unknown }).code ?? (error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN');
        this.auditWithRedaction(
          'system:collaboration-wiring',
          code === 'COLLAB_REVISION_CONTINUATION_REFUSED'
            ? 'COLLAB_REVISION_CONTINUATION_FAILED'
            : 'COLLAB_REVISION_WIRING_FAILED',
          record.runId,
          { runId: record.runId, code },
        );
      }
      if (!withholdSettle) {
        this.formations.onRunTerminal(record);
      } else {
        // K10/CR01：异常扣留不再留假 RUNNING——落既有可恢复 UNKNOWN（保留 activeRunId 占槽，防重派），
        // 只可按证据 resolveUnknownStep；失败本身也留审计。
        const unknownAt = new Date().toISOString();
        const settleOutcome = settleWithheldStepAsUnknown({
          formationGet: (formationId) => this.store.formationGet(formationId),
          formationStepUpdate: (formationId, stepId, patch) => this.store.formationStepUpdate(formationId, stepId, patch),
          formationStepCas: (formationId, stepId, patch, expected) =>
            formationStepCas(this.store.db, formationId, stepId, patch, expected),
          formationAttemptByRun: (runId) => this.store.formationAttemptByRun(runId),
          formationAttemptSettle: (formationId, stepId, attempt, outcome, settledAt) =>
            this.store.formationAttemptSettle(formationId, stepId, attempt, outcome, settledAt),
          // K13：事务内读+CAS+attempt 结算；PgConnection.transaction 嵌套走保存点 sp_<depth>（外层事务安全）。
          transaction: <T>(run: () => T): T =>
            (this.store as unknown as { transaction: <U>(fn: () => U) => U }).transaction(run),
        }, record.runId, unknownAt);
        this.auditWithRedaction('system:collaboration-wiring', 'COLLAB_REVISION_STEP_WITHHELD_UNKNOWN', record.runId, {
          runId: record.runId,
          settledUnknown: settleOutcome === 'SETTLED_UNKNOWN',
          result: settleOutcome,
          at: unknownAt,
        });
      }
      // AUT-06：终态学习闭环计划（开个案 / 套件激活建议 / 独立验证回执 / UNKNOWN 对账）与战绩账
      // 事实只做记录；异常绝不影响 Run 终态落库。
      try {
        this.captureTerminalLearning(record);
      } catch (error) {
        this.log.warn('run.terminal_learning_closure_failed', {
          runId: record.runId,
          code: error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN',
        });
      }
      // SCN-09：会诊队形的终态产出必须是结构化结论与证据引用；缺项或引用为空即拒绝登记并留审计，
      // 异常不得影响 Run 终态落库。
      try {
        this.captureConsultConclusion(record);
      } catch (error) {
        this.log.warn('consult.conclusion_capture_failed', {
          runId: record.runId,
          code: error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN',
        });
      }
      // ORC-05：发现级别回流——本 Run 带 escalationLevel 的发现写回队形步骤，下一次泵按五级
      // 阶梯（轮次上限）决定继续重试还是转兜底降级；异常不得影响 Run 终态落库。
      try {
        const attempt = this.store.formationAttemptByRun(record.runId);
        const level = this.store.findings(record.runId)
          .map((finding) => finding.escalationLevel)
          .find((item) => item !== undefined);
        if (attempt !== undefined && level !== undefined) {
          this.store.formationStepUpdate(attempt.formationId, attempt.stepId, {
            escalationLevel: level,
            updatedAt: new Date().toISOString(),
          });
        }
      } catch (error) {
        this.log.warn('formation.escalation_level_reflow_failed', {
          runId: record.runId,
          code: error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN',
        });
      }
      // FAL-05：步骤 Run 终态失败后按 decideStepFailure 处置（重试一次 / 按可降级角色表补位 /
      // 标记未过 QC），只落步骤补丁与审计；异常不得影响 Run 终态落库。
      const target = stepFailureTargetOf(record);
      if (target !== undefined) {
        try {
          applyStepFailureDisposition({
            formationGet: (formationId) => this.store.formationGet(formationId),
            formationStepUpdate: (formationId, stepId, patch) =>
              this.store.formationStepUpdate(formationId, stepId, patch),
            audit: (actorId, action, auditTarget, details) =>
              this.store.audit(actorId, action, auditTarget, details),
            now: () => new Date().toISOString(),
          }, target);
        } catch (error) {
          this.log.warn('formation.step_failure_disposition_failed', {
            runId: record.runId,
            code: error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN',
          });
        }
      }
    };
    this.works = new WorkRepository(this.store);
    this.projects = new ProjectRepository(this.store);
    this.domains = new ExecutionDomainRepository(this.store);
    this.bindings = new WorkSessionBindingRepository(this.store);
    this.submissions = new SubmissionRepository(this.store);
    this.governance = new SessionGovernanceRepository(this.store);
    this.inputBaselines = new InputBaselineRepository(this.store);
    this.deliveryPackages = new DeliveryPackageRepository(this.store);
    this.emergencyBans = new EmergencyBanRegistry((record) => {
      this.store.audit(record.actor, 'RELEASE_EMERGENCY_BANNED', `${record.appId}@${record.appVersion}`, {
        level: record.level,
        reason: record.reason,
        blocked: [...record.blocked],
        safetyCancellation: record.safetyCancellation,
      });
    });
    this.policy = policy;
    // O1：知识捕获/学习域装配（learning/knowledge-capture.ts）；可变依赖面（policy/closed/
    // knowledgeAccess/knowledgeCaptureSink）用访问器注入，保持与原字段读取同一时点语义。
    this.knowledgeCapture = createKnowledgeCapture({
      store: this.store,
      runs: this.runs,
      policy: () => this.policy,
      isClosed: () => this.closed,
      knowledgeAccess: () => this.knowledgeAccess,
      knowledgeCaptureSink: () => this.knowledgeCaptureSink,
      knowledgeScope: () => this.knowledgeScope,
      membershipChannel: () => this.membershipChannel,
      toKnowledgePrincipal: (principal) => this.toKnowledgePrincipal(principal),
      auditWithRedaction: (actor, action, target, details) => this.auditWithRedaction(actor, action, target, details),
      runProjectId: (run) => this.runProjectId(run),
      authorizeCorrection: (principal, run) => this.authorizeRunScope(principal, 'work.edit', run),
    });
    this.executor = executor;
    this.defaultExecutorInstanceId = randomUUID();
    this.requireArtifacts = options.requireArtifacts ?? true;
    this.requireReleaseApproval = options.requireReleaseApproval ?? false;
    this.requireModelHealth = options.requireModelHealth ?? false;
    this.requireModelApproval = this.productionHealthMaxAgeMs !== undefined || options.requireModelApproval === true;
    this.assetAdmission = options.assetAdmission?.region
      ? {
          region: options.assetAdmission.region,
          allowedProviders: options.assetAdmission.allowedProviders ?? [],
          allowedModelRegions: options.assetAdmission.allowedModelRegions ?? [],
        }
      : undefined;
    this.quotaMaxConcurrentRunsPerProject = options.quotas?.maxConcurrentRunsPerProject ?? 0;
    this.quotaMaxRunsPerDayPerProject = options.quotas?.maxRunsPerDayPerProject ?? 0;
    this.maxConcurrentRuns = options.maxConcurrentRuns ?? 0;
    this.experimentPolicy = options.experimentPolicy;
    this.trainingArmLookup = options.trainingArmLookup;
    this.osDomainPolicy = options.osDomainPolicy ?? 'development-double';
    // ENG-04：未显式配置时按环境变量判定，再缺省关闭；服务只持有一个明确布尔。
    this.dataSecurity = resolveDataSecurityConfig(options.dataSecurity);
    this.knowledgeRetrievalGate = options.knowledgeRetrievalGate ?? 'observe';
    this.knowledgeCaptureGate = options.knowledgeCaptureGate ?? 'off';
    this.log = createLogger(undefined, this.dataSecurity);
    this.formations = createFormationService({
      formationInsert: (formation, steps) => this.store.formationInsert(formation, steps),
      formationGet: (formationId) => this.store.formationGet(formationId),
      formationStepUpdate: (formationId, stepId, patch) => this.store.formationStepUpdate(formationId, stepId, patch),
      formationHandoffAppend: (handoff) => this.store.formationHandoffAppend(handoff),
      formationAttemptInsert: (record) => this.store.formationAttemptInsert(record),
      formationAttemptSettle: (formationId, stepId, attempt, outcome, settledAt) =>
        this.store.formationAttemptSettle(formationId, stepId, attempt, outcome, settledAt),
      formationAttemptByRun: (runId) => this.store.formationAttemptByRun(runId),
      // A01-W2 r3：预算停单同步事务端口接 store.transaction（同库同连接；action 必须纯同步，
      // 绝不跨 await）。注入后步骤落库、QUEUED 同步取消及其审计、预算停单审计同事务。
      budgetTransaction: (action) => this.store.transaction(action),
      // A01-W1c：建 Run+认领同事务提交边界（QA01 根因：泵先建 Run 后认领失败/同幂等键冲突
      // 留下无 attempt 孤儿 QUEUED 活锁）。固定序先取同队形独占行锁（lockSteps:'update'，与
      // 预算停单审计同序，防两并发读锁升级写死锁），再在同一事务内用同一 createStepRun 原工厂
      // 批量建 Run+认领，任一失败抛出整体回滚、零 Run 遗留；afterCommit/afterRollback 为本次
      // 调用局部队列，非全局/实例可变状态。绝不跨 await。消费端在队形执行器 launchReadySteps。
      launchTransaction: (formationId, launch) => {
        const afterCommit: Array<() => void> = [];
        const afterRollback: Array<() => void> = [];
        let runIds: string[];
        try {
          runIds = this.store.transaction(() => {
            this.store.formationGet(formationId, { lockSteps: 'update' });
            return launch((request, initiator) => {
              const work = this.works.get(request.workId);
              return this.createFormationStepRun(request, {
                initiator,
                goal: work.goal ?? work.title,
                defer: { afterCommit, afterRollback },
              });
            });
          });
        } catch (error) {
          // 外层已回滚；补写拒绝审计等收尾，写失败原样上抛不吞（与就地写失败即抛语义一致）。
          for (const flush of afterRollback) flush();
          throw error;
        }
        // 提交成功后执行；异常不走回滚分支，原样上抛。
        for (const done of afterCommit) done();
        return runIds;
      },
      // K13：修订计划复核派发门禁——有计划须当前最新物化与目标，无计划返回 undefined 保持兼容。
      reviewReadyOf: (formationId, stepId) => this.reviewReadyFor(formationId, stepId),
      // 绑定未决（run.bind-knowledge 命令仍 PENDING/CLAIMED）的步骤 Run 先不派发，由泵推迟。
      runBindingPending: (runId) => this.runBindingPending(runId),
      scenarioOf: (scenarioId, plan) => {
        const scenario = this.registeredScenario(scenarioId);
        if (scenario === undefined) return undefined;
        // SCN-03：启动前按计划实际在场岗位校验允许角色上限与必备角色下限（不合法即拒，
        // 不建队形；编排计划行可能已按不可变版本落库）。
        assertRoleBounds(
          scenario,
          [...new Set(plan.steps.map((step) => step.roleId))],
          this.roleExists ?? (() => true),
        );
        return formationScenarioInput(scenario, plan);
      },
      scenarioById: (scenarioId) => this.registeredScenario(scenarioId),
      // ORC-01：本 Work 已封存输入即证据可解析集合；无 Run 时为空集，计划只能引用场景输入工件
      // 与计划内步骤号/产出。
      workEvidenceRefs: (workId) => this.workEvidenceRefsOf(workId),
      ...(options.roleCardVerified === undefined ? {} : { roleCardVerified: options.roleCardVerified }),
      defaultScenarioIdOf: (workId) => {
        const work = this.works.get(workId);
        const descriptor: ScenarioAwareDescriptor = this.registry.active(work.appId, work.appVersion).draft.descriptor;
        return descriptor.defaultScenario;
      },
      activeRunForWork: (workId) => this.store.activeRunForWork(workId),
      // 步骤 Run 以队形发起人作创建主体（服务主体过不了创建决策门）；目标文本取 Work 的目标。
      createStepRun: (request, initiator) => {
        const work = this.works.get(request.workId);
        return this.createFormationStepRun(request, { initiator, goal: work.goal ?? work.title });
      },
      dispatchStepRun: async (runId, principal) => {
        await this.dispatchFormationStepRun(runId, principal);
      },
      runResultOf: (runId) => {
        const run = this.store.runGet(runId);
        return run === undefined ? undefined : stepRunResultOf(run);
      },
      formationLatestByWork: (workId) => this.store.formationLatestByWork(workId),
      formationListActive: () => this.store.formationListActive(),
      // IDN-03：发起人撤权判定与停编排例程所需的落库端口（formationStateUpdate / runStateCancel
      // 走 formation-store 的独立入口，不新增 PlatformStore 方法）。
      membershipRevokedOf: (workId, initiatedBy) => {
        if (!initiatedBy || this.membershipChannel === undefined) return false;
        const work = this.works.get(workId);
        if (work?.projectId === undefined) return false;
        return !isMembershipActive(this.membershipChannel, {
          projectId: work.projectId,
          subjectId: initiatedBy,
          now: Date.now(),
        });
      },
      formationStateUpdate: (formationId, state) => formationStateUpdate(this.store.db, formationId, state),
      formationStepRelease: (formationId, stepId, runId) =>
        this.store.transaction(() => formationStepRelease(this.store.db, formationId, stepId, runId)),
      runStateOf: (runId) => this.store.runGet(runId)?.snapshot.state,
      runStateCancel: (runId, actorId) => runStateCancel(this.store.db, runId, actorId),
      // C-38：预算降级把 RUNNING 步骤置 SKIPPED 后，对其已派发（非 QUEUED、非终态）的步骤 Run
      // 走完整取消流程；主体用服务主体（泵无操作者上下文），取消失败落审计后按未取消处理。
      runCancel: async (runId, actorId) => {
        const run = this.store.runGet(runId);
        if (run === undefined || ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(run.snapshot.state)) {
          return false;
        }
        try {
          await this.cancelRun(runId, run.snapshot.revision, { actorId, kind: 'service' });
          return true;
        } catch (error) {
          this.auditWithRedaction(actorId, 'FORMATION_STEP_RUN_CANCEL_FAILED', runId, {
            runId,
            code: (error as { code?: unknown }).code ?? (error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN'),
          });
          return false;
        }
      },
      // ORC-01：派发前计划校验的岗位字典查询；未注入时按“岗位存在”放行。
      roleExists: this.roleExists ?? (() => true),
      orchestrationPlanGet: (planId, version) => this.store.orchestrationPlanGet(planId, version),
      orchestrationPlanInsert: (record) => this.store.orchestrationPlanInsert(record),
      audit: (actorId, action, target, details) => this.auditWithRedaction(actorId, action, target, details),
      // NFR-13 token 账本：取该 Work 用量报告的 input+output 合计；非全 COMPLETE 时如实返回 undefined。
      usageTokensForWork: (workId) => {
        const totals = this.usageReports().workUsage(workId).totals;
        return totals === null ? undefined : totals.inputTokens + totals.outputTokens;
      },
      // SCN-08：按角色聚合 token（input+output）；某角色用量未知时不写该键，不以 0 冒充。
      usageTokensByRoleForWork: (workId) => {
        const byRole: Record<string, number> = {};
        for (const row of this.usageReports().workCostByRole(workId)) {
          if (row.tokens !== null) byRole[row.roleId] = row.tokens.input + row.tokens.output;
        }
        return Object.keys(byRole).length === 0 ? undefined : byRole;
      },
      // ORC-12：评估结果变化时按现有版本生成新修订（CAS 旧版 SUPERSEDED）。
      orchestrationPlanActive: (workId) => this.store.orchestrationPlanActive(workId),
      orchestrationPlanList: (workId) => this.store.orchestrationPlanList(workId),
      orchestrationPlanStatusSet: (planId, version, status, expected) =>
        this.store.orchestrationPlanStatusSet(planId, version, status, expected),
      // ORC-06：预算扩限只读登记；判定端与审计取同一份合并结果。
      budgetExtensionForWork: (workId) => workBudgetExtensionOf(this.store.db, workId),
      // ORC-11 / KNW-23：片段来源固定在本 Work 最新的冻结输入基线（文档标识 + 修订 + 摘要）。
      contextSourceForWork: (workId) => {
        const latest = this.inputBaselines.latest(workId);
        return latest === undefined
          ? undefined
          : { documentId: latest.sourceRef, revision: latest.revision, digest: latest.digest };
      },
      // SCN-05：跨应用接力按部署登记逐对开放；交接留痕落库供「跑通一次交接」核对。
      relayRegistrations: () => this.relayRegistrations,      workAppOf: (workId) => this.works.get(workId).appId,
      relayHandoff: (handoff) => relayHandoffInsert(this.store.db, {
        handoffId: `handoff-${randomUUID()}`,
        formationId: handoff.formationId,
        scenarioId: handoff.scenarioId,
        fromAppId: handoff.fromAppId,
        toAppId: handoff.toAppId,
        stepId: handoff.stepId,
        registrationKey: handoff.registrationKey,
        accepted: true,
        at: handoff.at,
      }),
      // ORC-07：责任岗位的预检清单只含已验证缺陷模式。
      defectPrecheckFor: (roleId) => defectPrecheckForRole(this.store.db, roleId),
      enabled: () => this.formationEnabled,
      now: () => new Date().toISOString(),
    });
    // WP-13：决定包与全局停止服务的装配。端口走 control-ports 的工厂与 store 委托；
    // 路由来源先留空，部署经 setDecisionRouting 注入（未注入时内核如实给 NO_QUALIFIED_ROUTE）。
    this.decisionPackages = createDecisionPackageService({
      ports: () => createDecisionPackagePorts({
        store: this.store,
        // 未注入路由来源时给空目录：内核按目录求解不到合格处理人，如实给 NO_QUALIFIED_ROUTE。
        routingOf: (context) => this.decisionRouting !== undefined
          ? this.decisionRouting(context)
          : { directory: [], projectMembers: [], now: new Date().toISOString() },
      }),
      authorize: (principal, action, resource) => this.policy.authorize(principal, action, resource),
      query: (query) => this.store.decisionPackageQuery(query),
      listForAssignee: (assignee, limit, offset) => this.store.decisionPackageListForAssignee(assignee, limit, offset),
      listByRun: (runId) => this.store.decisionPackageListByRun(runId),
      now: () => new Date().toISOString(),
      // PLT-10：撤回影响面取同 Run 的交付包事实（与 FAL-10 交付撤回同口径），随撤回写一条操作审计落库。
      deliveryPackagesForRun: (runId) => this.store.packagesForRuns([runId]).map((item) => ({
        packageId: item.packageId,
        state: item.state,
        ...(item.recipients !== undefined ? { recipients: item.recipients } : {}),
      })),
      onWithdrawn: (packageId, impact, principal) =>
        this.store.audit(principal.actorId, 'DECISION_PACKAGE_WITHDRAWN_IMPACT', packageId, impact),
      // 裁决 / 到期回写：钩子只拿到内核包，runId/workId/level 从决定包记录补上再交回写内核。
      // 回写失败不许让裁决接口失败：记一条操作审计后继续。
      onDecided: (pkg, outcome, principal) => {
        // AUT-05：首次放宽的确认回写——approve → CONFIRMED、reject → REJECTED；失败只记审计，
        // 不推翻已落库的裁决。
        try {
          if (relaxationPackageOf(this.store.db, pkg.packageId) !== undefined) {
            const state = outcome === 'approve' ? 'CONFIRMED' : 'REJECTED';
            if (relaxationDecide(this.store.db, pkg.packageId, state, principal.actorId, new Date().toISOString())) {
              this.store.audit(
                principal.actorId,
                state === 'CONFIRMED' ? 'AUTONOMY_RELAX_CONFIRMED' : 'AUTONOMY_RELAX_REJECTED',
                pkg.packageId,
                { packageId: pkg.packageId },
              );
            }
          }
        } catch (error) {
          this.store.audit(principal.actorId, 'AUTONOMY_RELAX_DECIDE_FAILED', pkg.packageId, {
            code: codeOfError(error) ?? (error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN'),
          });
        }
        this.writeBackDecision(pkg.packageId, principal, (record) => onPackageDecided(this.decisionOutcomePorts(), {
          package: {
            packageId: record.packageId,
            runId: record.runId,
            workId: record.workId,
            scenarioId: pkg.scenarioId,
            level: record.level,
            decision: {
              outcome,
              actor: pkg.decision?.actor ?? principal.actorId,
              at: pkg.decision?.at ?? new Date().toISOString(),
            },
          },
          tenantId: principal.orgId ?? 'default',
        }));
        // ORC-08：A1 包裁决通过即学习个案信号（决定包流转恒为 A1）；结论不进事件正文。
        if (outcome === 'approve') {
          const decided = this.store.decisionPackageGet(pkg.packageId);
          const decidedRun = decided ? this.store.runGet(decided.runId) : undefined;
          if (decidedRun) this.captureKnowledgeSignal(decidedRun, 'decision.approved', `decision:${pkg.packageId}`);
        }
        // A1 包裁决落库后，按该包关联的抽检样本解除挂起（只动该样本的 ACTIVE 挂起）。
        this.releaseSpotCheckHoldsForDecision(pkg.packageId, principal);
      },
      onExpired: (pkg, principal) => {
        this.writeBackDecision(pkg.packageId, principal, (record) => onPackageExpired(this.decisionOutcomePorts(), {
          package: {
            packageId: record.packageId,
            runId: record.runId,
            workId: record.workId,
            scenarioId: pkg.scenarioId,
            level: record.level,
          },
          waitPolicy: pkg.waitPolicy,
          tenantId: principal.orgId ?? 'default',
        }));
      },
    });
    this.globalStops = createGlobalStopService({
      ports: () => createGlobalStopPorts(this.store),
      authorize: (principal, action, resource) => this.policy.authorize(principal, action, resource),
      rearm: (lastError, limit) => this.store.outboxRearmByLastError(lastError, limit),
      now: () => new Date().toISOString(),
    });
  }
  /** BASE-02：装配侧（bootstrap）读取存储端口的只读访问器；用于取 db/audit 等既有能力，
   *  不暴露任何写入口。 */
  getStorePort(): PlatformStorePort {
    return this.store;
  }
  /** ENT-05：服务内部创建 Run 入队后的台账端口（默认 no-op）；启动层在 PG 控制存储下注入，
   *  只记录「已到达 outbox」，不推断外部业务写入成功。 */
  setRunQueuedHook(hook: (record: RunRecord) => void): void {
    this.runs.onRunQueued = hook;
  }
  /** W6：开发替身豁免装配点（与 child-worker/artifact-verify 的 developmentDouble 同语义）。
   *  仅部署装配显式传 true 时生效；缺省 false，既有调用不传即行为不变。 */
  setDevelopmentDouble(developmentDouble: boolean): void {
    this.developmentDouble = developmentDouble === true;
  }
  setExecutor(executor: RunExecutor): void {
    this.executor = executor;
    // A new physical executor gets a new durable identity. Old default-key launches can
    // no longer resolve to this instance, so cancel/monitor stay honest across restarts.
    this.defaultExecutorInstanceId = randomUUID();
  }
  /** Register an executor for one exact runtime bundle digest (W3/R6). The digest must be a
   *  real bundle digest: a typo or placeholder would strand every run queued without an
   *  honest reason. */
  registerExecutor(runtimeBundleDigest: string, executor: RunExecutor): void {
    if (typeof runtimeBundleDigest !== 'string' || !/^[a-f0-9]{64}$/.test(runtimeBundleDigest)) {
      throw new PlatformError('WORKER_CONFIG_INVALID', 'runtimeBundleDigest 必须是 64 位十六进制摘要');
    }
    this.executorsByDigest.set(runtimeBundleDigest, executor);
  }
  /** The executor registered for this exact bundle; a deployment configured with a single
   *  worker (constructor/setExecutor) keeps its prior behavior — that executor's own dispatch
   *  re-checks digest equality (WORKER_RUNTIME_MISMATCH) as the second exactness gate. */
  private resolveExecutor(app: AppRecord): { executor: RunExecutor | null; executorKey: string; assembly: WorkerAssembly | null } {
    const assembly = this.assembleWorker(app);
    const closure = assembly && this.executorsByDigest.get(assembly.closureDigest);
    if (closure) return { executor: closure, executorKey: `digest:${assembly!.closureDigest}`, assembly };
    const runtime = this.executorsByDigest.get(app.plan.runtimeBundleDigest);
    if (runtime) return { executor: runtime, executorKey: `digest:${app.plan.runtimeBundleDigest}`, assembly };
    return { executor: this.executor, executorKey: `default:${this.executor?.kind ?? 'unavailable'}:${this.defaultExecutorInstanceId}`, assembly };
  }
  /** Never fall back when the recorded owner is absent. Registry keys must retain their
   * deployment identity across restarts; an executor must refuse launches it does not own. */
  private executorForLaunch(launchId: string): RunExecutor | null {
    const key = this.store.attemptGet(launchId)?.executorKey;
    if (key?.startsWith('digest:')) return this.executorsByDigest.get(key.slice(7)) ?? null;
    if (this.executor && key === `default:${this.executor.kind}:${this.defaultExecutorInstanceId}`) return this.executor;
    return null;
  }
  /** Deployment seam: an enterprise identity/project-authorization plugin replaces the local policy. */
  setPolicy(policy: PlatformPolicy): void {
    this.policy = policy;
  }
  /** Deployment seam (KA11): knowledge snapshot source, read-only against the knowledge store.
   *  Bound at run creation so in-flight runs do not drift when knowledge changes; the control
   *  plane never writes the knowledge store (single-writer stays with KnowledgeService). */
  setKnowledgeSnapshotSource(
    source:
      | ((
          app: AppRecord,
          projectId: string,
          scope: KnowledgeTenantScope,
          options?: { actorId?: string },
        ) => RunRecord['knowledge'] | undefined)
      | null,
  ): void {
    this.knowledgeSource = source ?? undefined;
  }
  /** Deployment seam (WP2): the trusted knowledge tenant scope from the assembly/identity channel.
   *  Business callers can only narrow it; the scope is never accepted from run input. */
  setKnowledgeScope(scope: KnowledgeDeploymentScope | undefined): void {
    this.knowledgeScope = scope;
  }
  /** D14: choose how knowledge-declaring apps obtain their fixed binding. Set by the deployment
   *  entrance; the read-only file source is only usable in `development-double`. */
  setKnowledgeBindingPolicy(policy: KnowledgeBindingPolicy): void {
    if (policy !== 'service' && policy !== 'development-double' && policy !== 'unconfigured') {
      throw new PlatformError('KNOWLEDGE_BINDING_POLICY_INVALID', String(policy));
    }
    if (policy === 'development-double' && process.env.NODE_ENV === 'production') {
      throw new PlatformError('KNOWLEDGE_BINDING_POLICY_INVALID', policy);
    }
    this.knowledgeBindingPolicy = policy;
  }
  /** KT-0e：当前绑定策略的只读投影，供部署装配判断是否已被显式选择（装配器不覆盖显式选择）。 */
  knowledgeBindingPolicyOf(): KnowledgeBindingPolicy {
    return this.knowledgeBindingPolicy;
  }
  /** ENG-04：出口脱敏开关的只读投影（装配一次，缺省按环境变量判定后固化）。 */
  dataSecurityConfigOf(): DataSecurityConfig {
    return this.dataSecurity;
  }
  /** NFR-09：场景级人工介入质量（一次裁决通过率 / 审阅中位时长 / 抽检误判率）。只读事实聚合，
   *  无样本的指标为 null，不补零、不打「人工介入越少越好」的总分。 */
  interventionQualityReport(principal: Principal, limit?: number): ScenarioInterventionQuality[] {
    this.policy.authorize(principal, 'spot-check.read');
    return scenarioInterventionQuality(this.store.db, limit === undefined ? {} : { limit });
  }
  /** OPS-05：五类对象的保留期限与恢复路径（首次读取时 seed 默认值，此后不覆盖人工调整）。 */
  retentionPolicies(principal: Principal): RetentionPolicy[] {
    this.policy.authorize(principal, 'retention.read');
    this.ensureRetentionSeeded();
    return listRetentionPolicies(this.store.db);
  }
  /** OPS-05：按类统计到期数量（只计数，不删除任何对象）。 */
  retentionEvaluations(principal: Principal, now?: string): RetentionEvaluation[] {
    this.policy.authorize(principal, 'retention.read');
    this.ensureRetentionSeeded();
    return evaluateRetention(this.store.db, now ?? new Date().toISOString());
  }
  /** OPS-05：只在策略表为空时写入默认值——已有的人工调整不得被下次读取抹掉。 */
  private ensureRetentionSeeded(): void {
    if (listRetentionPolicies(this.store.db).length === 0) seedRetentionPolicies(this.store.db);
  }
  /** OPS-05：按类调整保留策略（期限/恢复路径/监管依据），写后留审计。 */
  updateRetentionPolicy(input: RetentionPolicyUpdate, principal: Principal): RetentionPolicy {
    this.policy.authorize(principal, 'retention.manage');
    const policy = writeRetentionPolicy(this.store.db, input);
    this.store.audit(principal.actorId, 'RETENTION_POLICY_UPDATED', policy.objectClass, {
      retentionDays: policy.retentionDays,
      restorePath: policy.restorePath,
      legalBasis: policy.legalBasis,
      updatedAt: policy.updatedAt,
    });
    return policy;
  }
  /** OPS-04 / REG-08：缺陷台账登记（缺陷编号、根因结论、复现用例引用、状态）。登记是运维
   *  治理动作（run.reconcile：admin/ops），同编号幂等（首次登记为准，重复登记读回不覆盖），
   *  新登记写审计。 */
  recordDefect(input: DefectRecordInput, principal: Principal): { entry: DefectLedgerEntry; created: boolean } {
    this.policy.authorize(principal, 'run.reconcile');
    const result = recordDefect(this.store.db, input, principal.actorId);
    if (result.created) {
      this.store.audit(principal.actorId, 'DEFECT_RECORDED', result.entry.defectId, {
        status: result.entry.status,
        reproRefs: result.entry.reproRefs,
      });
    }
    return result;
  }
  /** OPS-04：按编号查缺陷；未登记返回 undefined（如实为空，不伪造）。 */
  defect(defectId: string, principal: Principal): DefectLedgerEntry | undefined {
    this.policy.authorize(principal, 'audit.read');
    return defectOf(this.store.db, defectId);
  }
  /** OPS-04：缺陷台账全量（按编号稳定排序）。 */
  defects(principal: Principal): { items: DefectLedgerEntry[] } {
    this.policy.authorize(principal, 'audit.read');
    return { items: listDefects(this.store.db) };
  }
  /** KNW-03：控制面登记一条 Work 基线（摘要由内核按投影现算，不接受调用方自报摘要）。 */
  recordWorkBaseline(input: WorkBaselineInput): WorkBaseline {
    return recordWorkBaseline(this.knowledgeConn(), input);
  }
  /** KNW-03：用库内基线逐字段校验作业目录携带的不可变投影；不符返回 PROJECTION_MISMATCH。 */
  verifyWorkBaselineProjection(projection: WorkBaselineProjection): ProjectionIntegrityResult {
    return verifyProjectionIntegrity(this.knowledgeConn(), projection);
  }
  /** KNW-03：读回基线（缺省最新版本）与各角色上下文登记。 */
  workBaseline(workId: string, version?: number): { baseline?: WorkBaseline; bindings: WorkBaselineBinding[] } {
    const baseline = readWorkBaseline(this.knowledgeConn(), workId, version);
    return {
      ...(baseline !== undefined ? { baseline } : {}),
      bindings: listWorkBaselineBindings(this.knowledgeConn(), workId, version),
    };
  }
  /** PLT-11：读某 Run 冻结的基线引用；不带基线创建的 Run 返回 undefined（不按 Work 最新值回填）。 */
  runWorkBaselineRef(runId: string): RunWorkBaselineRef | undefined {
    return runWorkBaselineRefOf(this.runs.get(runId));
  }
  /** PLT-11：读本岗基线绑定——只有 Run 自己冻结的岗位能读该 Run 的绑定；他岗/无岗位一律拒绝，
   *  生产者因此读不到 QC 基准件或同事绑定。绑定缺失返回 undefined（不伪造）。 */
  runBaselineBinding(runId: string, roleId: string): WorkBaselineBinding | undefined {
    const run = this.runs.get(runId);
    const bound = executionRoleOf(run);
    if (bound.kind !== 'bound' || bound.roleId !== roleId) {
      throw new PlatformError('ROLE_BINDING_CROSS_ROLE_DENIED', `${runId}:${roleId}`);
    }
    const ref = runWorkBaselineRefOf(run);
    if (ref === undefined || ref.workId !== run.workId) return undefined;
    const conn = this.knowledgeConn();
    const baseline = readWorkBaseline(conn, ref.workId, ref.baselineVersion);
    if (!baseline || baseline.projectionDigest !== ref.projectionDigest) return undefined;
    // 预先登记的基准件仍属于公共投影。自动选角则使用每个 Run 入库时独立冻结的岗位镜头。
    const explicit = listWorkBaselineBindings(conn, ref.workId, ref.baselineVersion)
      .find((item) => item.roleId === roleId);
    if (explicit !== undefined) return explicit;
    const binding = (run as RunRecord & { roleLensBinding?: RoleLensRunBinding }).roleLensBinding;
    if (!binding || binding.workId !== ref.workId || binding.roleId !== roleId
        || binding.scenarioId !== (runScenarioOf(run)?.id ?? 'default') || !verifyRoleLensRunBinding(binding)) {
      return undefined;
    }
    return {
      workId: ref.workId, baselineVersion: ref.baselineVersion, roleId,
      bindingRef: binding.bindingDigest,
      contextDigest: knowledgeDigest({ lens: binding.lens, scenarioId: binding.scenarioId }),
      createdAt: run.createdAt,
    };
  }
  /** PLT-01：为一个新 Run 封存 Work 基线；同一 Work 已有基线时直接沿用（不重复封存、不改旧版本）。
   *  只登记调用方已解析出的事实——应用发布、运行包摘要、知识快照摘要、档案版本、模型路由；
   *  缺哪段就不写哪段，不编造默认值。须在冻结事务内调用（失败随创建一起回滚）。 */
  private sealWorkBaselineForRun(input: {
    workId: string;
    runId: string;
    app: AppRecord;
    model: ModelConfigSnapshot | null;
    knowledgeSnapshotDigest?: string;
    profileRevision?: number;
  }): WorkBaseline {
    const existing = readWorkBaseline(this.knowledgeConn(), input.workId);
    if (existing !== undefined) return existing;
    const runtimeBundleDigest = input.app.plan.runtimeBundleDigest;
    return recordWorkBaseline(this.knowledgeConn(), {
      workId: input.workId,
      sourceRunId: input.runId,
      bindings: [], // 每个 Run 的岗位镜头随该 Run 追加，公共投影不依赖最先完成创建的岗位。
      createdAt: new Date().toISOString(),
      ...(HEX64.test(input.app.releaseDigest)
        ? {
            release: {
              releaseId: `${input.app.appId}:${input.app.appVersion}`,
              version: 1,
              manifestDigest: input.app.releaseDigest,
            },
          }
        : {}),
      ...(HEX64.test(runtimeBundleDigest) ? { runPackageDigest: runtimeBundleDigest } : {}),
      ...(input.knowledgeSnapshotDigest !== undefined && HEX64.test(input.knowledgeSnapshotDigest)
        ? { knowledgeSnapshotDigest: input.knowledgeSnapshotDigest }
        : {}),
      ...(input.profileRevision !== undefined ? { profileRevision: input.profileRevision } : {}),
      ...(input.model !== null
        ? {
            routing: {
              selectionId: input.model.selectionId,
              provider: input.model.provider,
              model: input.model.model,
              adapter: input.model.adapter,
              catalogDigest: input.model.catalogDigest,
              selectionSource: input.model.selectionSource,
            },
          }
        : {}),
    });
  }
  /** PLT-01：派发前复核 Run 冻结的基线投影：按冻结的 workId+baselineVersion 从库内重建投影，
   *  摘要与冻结引用不符、或投影自校验不通过即拒绝派发（审计 + PROJECTION_MISMATCH）。
   *  没有基线引用的 Run 直接放行——不替它编造一条基线。 */
  private assertWorkBaselineDispatchable(record: RunRecord, principal: Principal): void {
    const ref = runWorkBaselineRefOf(record);
    if (ref === undefined) return;
    const rejected = (detail: string): never => {
      this.store.audit(principal.actorId, 'RUN_DISPATCH_BASELINE_MISMATCH', record.runId, {
        workId: ref.workId,
        baselineVersion: ref.baselineVersion,
        frozenProjectionDigest: ref.projectionDigest,
        detail,
      });
      throw new PlatformError('PROJECTION_MISMATCH', detail);
    };
    const projection = projectionOfWorkBaseline(this.knowledgeConn(), ref.workId, ref.baselineVersion);
    if (projection === undefined) {
      rejected(`baseline missing: ${ref.workId}#${ref.baselineVersion}`);
    } else if (projectionDigestOf(projection) !== ref.projectionDigest) {
      rejected('frozen projection digest differs');
    } else {
      const verdict = verifyProjectionIntegrity(this.knowledgeConn(), projection);
      if (!verdict.ok) rejected(verdict.detail);
    }
  }
  /** KNW-12：登记 bindId→runId（服务端权威台账；重复 bindId/同 run 双 active 拒绝）。 */
  registerRunKnowledgeBinding(input: RegisterKnowledgeBindingInput): KnowledgeBindingRecord {
    return this.authoritativeBindings().registerBinding(input);
  }
  /** KNW-12：派发前按 runId 取 active 绑定；取不到抛 KNOWLEDGE_RUN_BINDING_UNAVAILABLE。 */
  resolveRunKnowledgeBinding(runId: string): KnowledgeBindingRecord {
    return this.authoritativeBindings().resolveBindingForRun(runId);
  }
  /** KNW-12：持久化台账懒构造——首次登记/解析时才在控制面连接上执行既有 DDL。 */
  private authoritativeBindings(): PgAuthoritativeBindingRegistry {
    return (this.authoritativeBindingsStore ??= createPgAuthoritativeBindingRegistry(this.knowledgeConn()));
  }
  /** KNW-03/KNW-12 的 PG 连接：store.db 的兼容视图直用（与 bootstrap 注入、pg/store 模块同口径）。 */
  private knowledgeConn(): PgConnection {
    return this.store.db as unknown as PgConnection;
  }
  /** KNW-12：绑定写回后把 bindId→runId 落到持久化台账；缺企业范围/绑定号时不伪造登记。 */
  private registerBindingForRun(runId: string, binding: RunKnowledgeBindingResult): void {
    const orgId = binding.scope?.orgId;
    const region = binding.scope?.region;
    if (!binding.bindId || !orgId || !region) return;
    const existing = this.authoritativeBindings().getBinding(binding.bindId);
    if (existing?.runId === runId) return;
    this.authoritativeBindings().registerBinding({
      bindId: binding.bindId,
      runId,
      pluginId: binding.pluginId,
      orgId,
      region,
      digest: binding.bindDigest,
      registeredAt: binding.issuedAt,
    });
  }
  /** ENG-04：审计写入的统一出口。开关关闭时与 `this.store.audit` 完全一致——details 原引用
   *  直传，不遍历、不拷贝、不改写；只有开关打开时才按审计出口规则对受保护字段做等长原位
   *  替换。仅用于 details 形状不固定、可能夹带受试者标识的通用/透传审计点；固定字段的
   *  业务审计仍直连 store，避免为接线改写大量调用点。 */
  private auditWithRedaction(actor: string, action: string, target: string, details: unknown): void {
    this.store.audit(actor, action, target, redactForAudit(details, this.dataSecurity));
  }
  /** D14: the synchronous D11 binder (service-backed or explicit development double). */
  setKnowledgeBinder(binder: RunKnowledgeBinder | null): void {
    this.knowledgeBinder = binder ?? undefined;
  }
  /** 只在命令处理器通过服务身份校验之后调用。与仅用作个案投递的访问面隔离。 */
  setKnowledgeCommandBinder(binder: ((request: RunKnowledgeBindingRequest) => Promise<RunKnowledgeBindingResult>) | null): void {
    this.knowledgeCommandBinder = binder ?? undefined;
  }
  /** 绑定命令的本方服务身份：部署配置 serviceIdentity 时注入；传 undefined 即撤下。 */
  setServiceIdentity(identity: ServiceIdentityConfig | undefined): void {
    this.serviceIdentity = identity;
  }
  /** DEC1C3RB3C：Run 授权受控装配——组合根在服务配置早期无参调用；仅把内部 store 与 policy 转交
   *  装配模块，不公开 policy、不接受请求注入；首绑幂等（重复调用不替换），非真 PG 走原路径零变化。 */
  configureRunAuthorizationWiring(): void {
    configureRunAuthorization(this.store, this.policy);
  }
  /** KT-0h / 架构 §15：部署层受控文件清单（IT/执行环境资产，不是插件配置、不进知识库）。
   *  清单缺失不阻断生成，只让每个 Run 如实记录 `BOUNDARY_NOT_ENFORCED`；插件侧零判定。 */
  setReadBoundary(manifest: ControlledFileManifest | null): void {
    this.readBoundary = manifest;
  }
  /** 某 Run 的读取面声明（可见/不可见逻辑名 + 清单摘要）。Run 不存在即 RUN_NOT_FOUND。 */
  resolveRunReadScope(runId: string): RunReadScope {
    this.runs.get(runId);
    return resolveScope(this.readBoundary, runId);
  }
  /** KT-0h / 架构 §15 审计层：读取事实登记入口（部署/宿主/工具通道调用）。
   *  只留证——不判定、不拦截、不改写读取结果；Run 不存在即拒绝（事实必须挂到既有 Run）。
   *  runId 由调用方给出，控制面不猜；重复事实幂等忽略，不覆盖首次时刻。 */
  recordReadReceipt(input: unknown): { recorded: true; duplicate: boolean } {
    const receipt: ReadReceipt = parseReadReceipt(input);
    this.runs.get(receipt.runId);
    const inserted = this.store.insertReadReceipt(receipt);
    if (inserted) {
      this.auditWithRedaction(`tool:${receipt.tool}`, 'RUN_READ_RECEIPT_RECORDED', receipt.runId, {
        tool: receipt.tool,
        logicalName: receipt.logicalName,
        contentDigest: receipt.contentDigest,
        at: receipt.at,
      });
    }
    return { recorded: true, duplicate: !inserted };
  }
  /** 读取取证：按内容摘要把回执归入可见读/排除读/清单外读，供验收判断"生成期间是否触及母本"。
   *  清单缺失时如实返回 BOUNDARY_NOT_ENFORCED（全部记清单外），不声称边界已生效。 */
  readReceiptEvidence(runId: string): ReadEvidence {
    this.runs.get(runId);
    return evaluateReadEvidence(this.readBoundary, runId, this.store.readReceipts(runId));
  }
  /** 每个 Run 创建即登记读取面事实：清单存在=DECLARED（可见/排除计数），缺失=能力未生效。 */
  private auditReadBoundary(principal: Principal, runId: string): void {
    const scope = resolveScope(this.readBoundary, runId);
    this.store.audit(
      principal.actorId,
      scope.status === 'DECLARED' ? 'RUN_READ_BOUNDARY_DECLARED' : 'RUN_READ_BOUNDARY_NOT_ENFORCED',
      runId,
      {
        manifestDigest: scope.manifestDigest,
        visible: scope.visible.length,
        excluded: scope.excluded.length,
      },
    );
  }
  /** D14: deployment catalog for closure assembly (installed providers + baseline bundles).
   *  Absent means this deployment runs one verified runtime bundle; dispatch then selects the
   *  executor by that bundle as before and records that assembly was not configured. */
  setWorkerAssemblyCatalog(source: WorkerAssemblyCatalogSource | null): void {
    this.workerCatalog = source ?? undefined;
  }
  /** D14: additive current membership / data-authorization recheck before every launch. */
  setDispatchAuthorizationRecheck(recheck: DispatchAuthorizationRecheck | null): void {
    this.dispatchRecheck = recheck ?? undefined;
  }
  /** IDN-03：注入项目成员/撤权事件通道；派发前复核按事件时序判定撤权，未注入时保持既有行为。 */
  setMembershipChannel(channel: MembershipChannelPort | null): void {
    this.membershipChannel = channel ?? undefined;
  }
  /** D20: 场景准入策略表。部署注入后，每次 Run 创建先由控制面判定（插件版本×场景×项目×角色×
   *  风险等级），未命中或拒绝一律不落库并审计；未注入的部署保持既有行为，绝不伪造已判定。 */
  setScenarioAdmissionPolicy(policy: ScenarioAdmissionPolicy | null): void {
    this.scenarioAdmission = policy ?? undefined;
  }
  /** D26: whether this deployment judges scenario admission at all. Entries project this fact
   *  so a response never implies a judgment that this deployment does not make. */
  scenarioAdmissionConfigured(): boolean {
    return this.scenarioAdmission !== undefined;
  }
  /** D14: resolve the fixed knowledge binding a new Run must freeze. Called BEFORE the creation
   *  transaction (D05 P-01): the binder may touch the knowledge store/service, and a failure here
   *  must leave no local write behind. A knowledge-declaring app is never created with a silently
   *  missing binding unless the deployment explicitly chose the development file path. */
  private planRunKnowledge(
    app: AppRecord,
    projectId: string | undefined,
    principal: Principal,
    idempotencyKey: string,
    scenario?: string,
  ): { kind: 'notApplicable' } | { kind: 'absent' } | { kind: 'bound'; knowledge: RunKnowledgeRecord } {
    const pluginId = app.draft.descriptor.knowledgePluginId;
    if (!pluginId) return { kind: 'notApplicable' };
    const policy = this.knowledgeBindingPolicy;
    if (policy === 'unconfigured') {
      throw new PlatformError(
        'RUN_KNOWLEDGE_BINDING_MISSING',
        `${app.appId}@${app.appVersion}: 未装配知识绑定服务，也未显式启用开发文件绑定`,
      );
    }
    if (projectId === undefined) {
      if (policy === 'development-double') return { kind: 'absent' };
      throw new PlatformError(
        'RUN_KNOWLEDGE_BINDING_MISSING',
        `${app.appId}@${app.appVersion}: 缺项目作用域，无法取得固定知识绑定`,
      );
    }
    const scope = this.effectiveKnowledgeScope(principal);
    if (policy === 'service') {
      const request = this.bindRequestOf(app, projectId, principal, idempotencyKey, scenario);
      return { kind: 'bound', knowledge: this.acquireKnowledgeBinding(request, app, projectId, scope).knowledge };
    }
    // development-double: the explicit read-only file source; absent stays honestly unbounded.
    const knowledge = this.knowledgeSource
      ? this.knowledgeSource(app, projectId, scope, { actorId: principal.actorId })
      : undefined;
    if (!knowledge) return { kind: 'absent' };
    const record: RunKnowledgeRecord = {
      ...knowledge,
      declaration: 'consumes',
      bindingMode: 'file',
    };
    return { kind: 'bound', knowledge: record };
  }
  /** D14：绑定请求构造（同步路径与命令载荷共用同一字段来源）；projectId 缺省冻结为空串，由
   *  命令端口按「缺项目作用域」失败关闭，不猜项目。租户范围在冻结时取得，缺失即创建期诊断拒绝。
   *  D20：scenario 只收显式声明且登记在册的权威场景（与 run.scenario 冻结同一事实）；未声明
   *  保持缺省，不把内部默认值伪装成声明。 */
  private bindRequestOf(
    app: AppRecord,
    projectId: string | undefined,
    principal: Principal,
    idempotencyKey: string,
    scenario?: string,
  ): RunKnowledgeBindingRequest {
    return {
      idempotencyKey,
      appId: app.appId,
      appVersion: app.appVersion,
      releaseDigest: app.releaseDigest,
      pluginId: app.draft.descriptor.knowledgePluginId ?? '',
      projectId: projectId ?? '',
      ...(scenario !== undefined ? { scenario } : {}),
      scope: this.effectiveKnowledgeScope(principal),
      actorId: principal.actorId,
    };
  }
  /** D14 绑定核心（planRunKnowledge 与命令端口共用）：没有绑定器抛 SERVICE_UNAVAILABLE，
   *  有则取得固定绑定并做冻结校验；返回原始绑定与可冻结记录两个投影。 */
  private acquireKnowledgeBinding(
    request: RunKnowledgeBindingRequest,
    app: AppRecord,
    projectId: string,
    scope: KnowledgeTenantScope,
  ): { binding: RunKnowledgeBindingResult; knowledge: RunKnowledgeRecord } {
    if (!this.knowledgeBinder) {
      // Fail closed: an asynchronous (HTTP) binding channel cannot run inside synchronous Run
      // creation; the deployment must inject a synchronous binder. Never fall back to the file.
      throw new PlatformError(
        'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE',
        '已配置知识权威服务，但未装配同步绑定器（异步服务不能退回本地文件口）',
      );
    }
    const binding = this.knowledgeBinder.bind(request);
    return {
      binding,
      knowledge: this.validateRunKnowledgeBinding(binding, app, request.pluginId, projectId, scope, request.scenario),
    };
  }
  /** D14: a returned binding must describe THIS app/scope, still be valid, and carry a
   *  recomputable identity — otherwise it is not a usable fixed binding. */
  private validateRunKnowledgeBinding(
    binding: RunKnowledgeBindingResult,
    app: AppRecord,
    pluginId: string,
    projectId: string,
    scope: KnowledgeTenantScope,
    scenario?: string,
  ): RunKnowledgeRecord {
    if (!binding || typeof binding !== 'object') {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', `${app.appId}@${app.appVersion}: 绑定器未返回绑定`);
    }
    if (typeof binding.bindId !== 'string' || !BIND_ID.test(binding.bindId)) {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', `bindId=${String(binding.bindId)}`);
    }
    if (typeof binding.bindDigest !== 'string' || !BIND_DIGEST.test(binding.bindDigest)) {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', `${binding.bindId}: bindDigest`);
    }
    if (!Number.isSafeInteger(binding.bindingEpoch) || binding.bindingEpoch < 0) {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', `${binding.bindId}: bindingEpoch`);
    }
    if (
      binding.pluginId !== pluginId ||
      binding.projectId !== projectId ||
      (binding.appId !== undefined && binding.appId !== app.appId) ||
      (binding.appVersion !== undefined && binding.appVersion !== app.appVersion) ||
      (binding.releaseDigest !== undefined && binding.releaseDigest !== app.releaseDigest)
    ) {
      throw new PlatformError(
        'RUN_KNOWLEDGE_BINDING_INVALID',
        `${binding.bindId}: 绑定作用域与本 Run 不一致（plugin/project/app/release）`,
      );
    }
    if (
      (scope.orgId !== undefined && binding.scope?.orgId !== scope.orgId) ||
      (scope.region !== undefined && binding.scope?.region !== scope.region)
    ) {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', `${binding.bindId}: 租户作用域不一致`);
    }
    // 只认绑定服务为本次请求冻结的场景；不从 Run 的推断场景或输入正文补值。
    const frozen = binding.scope?.scenario;
    if (frozen !== scenario || (frozen !== undefined && (typeof frozen !== 'string' || !ADMISSION_LABEL.test(frozen)))) {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', `${binding.bindId}: 场景作用域不一致`);
    }
    if (knowledgeBindingExpired(binding.validUntil)) {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_EXPIRED', `${binding.bindId}: validUntil=${String(binding.validUntil)}`);
    }
    if (typeof binding.snapshotDigest !== 'string' || !BIND_DIGEST.test(binding.snapshotDigest)) {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', `${binding.bindId}: snapshotDigest`);
    }
    if (!Number.isSafeInteger(binding.total) || binding.total < 0) {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', `${binding.bindId}: total`);
    }
    return knowledgeOfBinding(binding);
  }
  /** WP2: derive the trusted tenant scope for a run creator. Enterprise deployments may only
   *  narrow the configured ceiling — a principal claiming a different org/region is refused as
   *  an escalation. When neither the deployment nor the identity supplies an org/region, run
   *  creation for a knowledge-declaring app fails with a diagnosable state instead of binding
   *  records across tenants. Local mode binds the explicit standalone (unscoped) snapshot.
   *  不涉知识域的 Run 以 requireScope=false 调用——缺范围时返回空范围、不挡创建，越权守卫照常生效。 */
  private effectiveKnowledgeScope(principal: Principal, requireScope = true): KnowledgeTenantScope {
    const scope = this.knowledgeScope;
    if (!scope || scope.mode === 'local') return {};
    if (scope.orgId !== undefined && principal.orgId !== undefined && principal.orgId !== scope.orgId) {
      throw new PlatformError('KNOWLEDGE_SCOPE_ESCALATION', principal.orgId);
    }
    if (scope.region !== undefined && principal.region !== undefined && principal.region !== scope.region) {
      throw new PlatformError('KNOWLEDGE_SCOPE_ESCALATION', principal.region);
    }
    const orgId = scope.orgId ?? principal.orgId;
    const region = scope.region ?? principal.region;
    if (orgId === undefined && region === undefined) {
      if (!requireScope) return {};
      throw new PlatformError('KNOWLEDGE_SCOPE_UNAVAILABLE', '无可信组织/区域：部署与身份均未提供企业范围');
    }
    return {
      ...(orgId !== undefined ? { orgId } : {}),
      ...(region !== undefined ? { region } : {}),
    };
  }
  /** Deployment seam (ADR-0005 D2): the sink records learning-case outcomes from trusted terminal
   *  run facts. It receives identifiers and digests only — never run input text, reasons, tool
   *  output, or review notes — and it can never activate knowledge or rewrite run state. */
  setKnowledgeCaptureSink(
    sink: ((input: {
      event: KnowledgeCaptureEvent;
      context: { pluginId: string; projectId?: string; orgId?: string; region?: string };
    }) => { outcome?: string } | void | Promise<{ outcome?: string } | void>) | null,
  ): void {
    this.knowledgeCaptureSink = sink ?? undefined;
  }
  /** L1/L2/L3：装配知识权威服务访问面（InProcessKnowledgeAccess 或 HttpKnowledgeAccess）。
   *  未装配时偏好/学习/发布交互端点 503 降级——工作台可按标准呈现继续工作（§5）。 */
  private readonly clinicalReviews = new ClinicalReviewBridge();
  private managedReview(): boolean {
    return !!this.policy.clinicalGrant || process.env.NODE_ENV === 'production' || this.knowledgeScope?.mode === 'enterprise';
  }
  setKnowledgeAccess(access: KnowledgeAccess | null): void {
    if (access) this.clinicalReviews.attach(access, this.store, this.policy, this.sealRoot);
    this.knowledgeAccess = access ?? undefined;
  }
  /** 生成类 Run 完成前知识检索门禁的模式装配（部署或测试注入）；缺省 observe。 */
  setKnowledgeRetrievalGate(mode: KnowledgeRetrievalGateMode): void {
    this.knowledgeRetrievalGate = mode;
  }
  /** 学习类供稿 Run 完成前知识沉淀回执门禁的模式装配（部署或测试注入）；缺省 off。 */
  setKnowledgeCaptureGate(mode: KnowledgeCaptureGateMode): void {
    this.knowledgeCaptureGate = mode;
  }
  /** 学习个案投递面（ADR-0005 D2/T04）：capture sink 在无进程内 knowledge bundle 的部署
   *  （api-cli 独立进程）用它经认证 HTTP 把个案开到权威服务。只读访问，不暴露内部字段。 */
  getKnowledgeAccess(): KnowledgeAccess | undefined {
    return this.knowledgeAccess;
  }
  /** Persist worker process-exit evidence so cancels remain settleable across control restarts. */
  recordExitEvidence(launchId: string, proven: boolean): void {
    this.store.attemptSetExitProven(launchId, proven);
    this.store.attemptClearLease(launchId);
  }
  readExitEvidence(launchId: string): boolean | null {
    return this.store.attemptExitProven(launchId);
  }

  // ── L1/L2/L3 知识权威服务交互面（开发设计 §5 行为合同） ──────────────────────────
  /** owner/租户一律从已验证身份派生；未装配访问面时 503 降级（偏好服务不可用→按标准呈现继续工作）。 */
  private requireKnowledgeAccess(): KnowledgeAccess {
    if (!this.knowledgeAccess) throw new PlatformError('KNOWLEDGE_SERVICE_UNAVAILABLE', '知识权威服务未装配');
    return this.knowledgeAccess;
  }
  /** 工作台运行数据服务（E5–E9）：按需构造，读口全部接现有 store 与知识访问面；
   *  知识访问面未装配时由 requireKnowledgeAccess 以 KNOWLEDGE_SERVICE_UNAVAILABLE 降级。 */
  private runData(): RunDataService {
    return createRunDataService({
      authorize: (principal, action) => this.policy.authorize(principal, action),
      getRun: (runId, principal) => this.getRun(runId, principal),
      getWork: (workId, principal) => this.getWork(workId, principal),
      knowledgeAccess: () => this.requireKnowledgeAccess(),
      toKnowledgePrincipal: (principal) => this.toKnowledgePrincipal(principal),
      findings: (runId) => this.store.findings(runId),
      runsForWork: (workId) => {
        const items: RunRecord[] = [];
        for (let offset = 0; ; offset += 100) {
          const page = this.store.runsForWork(workId, offset, 100);
          items.push(...page.items);
          if (page.items.length === 0 || items.length >= page.total) break;
        }
        return { items };
      },
      modelCatalogGet: () => this.store.modelCatalogGet(),
      modelHealthGet: (selectionId) => this.store.modelHealthGet(selectionId),
    });
  }
  /** E5 GET /api/coverage-matrix：覆盖矩阵输入事实。 */
  coverageMatrix(principal: Principal) {
    return this.runData().coverageMatrix(principal);
  }
  /** E6 GET /api/projects/:id/profile：项目档案面板输入事实。 */
  projectProfile(principal: Principal, projectId: string) {
    return this.runData().projectProfile(principal, projectId);
  }
  /** E7 GET /api/issues?workId=&runId=&roleId=&scenarioId=：按工作/运行/角色/场景过滤的问题清单。 */
  issues(principal: Principal, filter: { workId?: string; runId?: string; roleId?: string; scenarioId?: string }) {
    return this.runData().issues(principal, filter);
  }
  /** E8 GET /api/runs/:id/knowledge-citations：运行的知识引用输入列表。 */
  runKnowledgeCitations(principal: Principal, runId: string) {
    return this.runData().knowledgeCitations(principal, runId);
  }
  /** E9 GET /api/runs/:id/model-route：运行的模型路由事实。 */
  runModelRoute(principal: Principal, runId: string) {
    return this.runData().modelRoute(principal, runId);
  }
  /** 工作台计划数据服务（E2–E4）：读口接现有 store 与队形快照，写口经计划状态 CAS 落库。
   *  stepStartedOf 由队形快照派生：该步状态不再是初始的 PENDING，或已有活动 Run 认领。 */
  private planData() {
    return createPlanDataService({
      activePlanOf: (workId) => this.store.orchestrationPlanActive(workId),
      plansOf: (workId) => this.store.orchestrationPlanList(workId),
      formationOf: (workId) => this.store.formationLatestByWork(workId),
      runsOf: (workId) => {
        const items: RunRecord[] = [];
        for (let offset = 0; ; offset += 100) {
          const page = this.store.runsForWork(workId, offset, 100);
          items.push(...page.items);
          if (page.items.length === 0 || items.length >= page.total) break;
        }
        return items;
      },
      artifactsOf: (runId) => this.store.artifacts(runId).map((artifact) => ({
        name: artifact.name,
        digest: artifact.digest,
      })),
      stepStartedOf: (workId, stepId) => {
        const step = this.store.formationLatestByWork(workId)?.steps.find((item) => item.stepId === stepId);
        if (step === undefined) return false;
        return step.state !== 'PENDING' || step.activeRunId !== undefined;
      },
      digestOf: (plan) => planDigestOf(plan),
      supersedePlan: (planId, version) => this.store.orchestrationPlanStatusSet(planId, version, 'SUPERSEDED', 'ACTIVE'),
      saveNewPlan: (record) => this.store.orchestrationPlanInsert(record),
      now: () => new Date().toISOString(),
    });
  }
  /** E2 GET /api/works/:id/plan-activity：计划版本 × 队形 × Run 工件 → 计划活动入参。 */
  workPlanActivity(workId: string, principal: Principal) {
    this.getWork(workId, principal);
    return this.planData().planActivity(workId);
  }
  /** E3 GET /api/works/:id/plan：活动计划快照；没有活动计划按 ORCHESTRATION_PLAN_NOT_FOUND 拒绝。 */
  workPlan(workId: string, principal: Principal) {
    this.getWork(workId, principal);
    return this.planData().planSnapshot(workId);
  }
  /** E4 POST /api/works/:id/plan/reassign：改派未开始步骤。旧版本 CAS 与新版本落库包在同一事务里，
   *  任何一次写入失败都整体回滚，不会留下半改派的计划。 */
  reassignWorkPlan(workId: string, input: PlanReassignRequest, principal: Principal) {
    this.getWork(workId, principal);
    this.policy.authorize(principal, 'formation.start', { workId });
    return this.store.transaction(() => this.planData().reassign(workId, input));
  }
  /** WB-07 用量报告服务：写入与两个汇总读口都委托给 store 的用量报告表。 */
  private usageReports() {
    return createUsageReportService({
      insert: (record) => this.store.usageReportInsert(record),
      forWork: (workId) => this.store.usageReportsForWork(workId),
      // Project reads page by offset; the page width must match the one the service uses to decide
      // whether the walk is finished, so it is stated here once.
      forProject: (projectId, offset) => this.store.usageReportsForProject(projectId, 500, offset ?? 0),
      now: () => new Date().toISOString(),
    });
  }
  /** GET /api/usage/works/:id：某 Work 的用量汇总；零报告如实 UNKNOWN、totals 为 null。 */
  workUsage(workId: string, principal: Principal): UsageSummary {
    this.getWork(workId, principal);
    return this.usageReports().workUsage(workId);
  }
  /** GET /api/usage/diagnosis：按状态、临床角色、项目计数并列最近失败原因。Run 清单按 keyset
   *  游标分页读全；workId 为空的 Run 不属于任何工作，跳过。角色先取队形步骤身份
   *  （run.context.formation.roleId），没有再取 Run 冻结的临床角色选角里最具体的一项。 */
  runDiagnosis(principal: Principal): RunDiagnosis {
    this.policy.authorize(principal, 'metrics.read');
    const permitted = this.visibleProjectIds(principal);
    const runs: DiagnosisRun[] = [];
    const roleByRunId = new Map<string, string>();
    const projectByWork = new Map<string, string | undefined>();
    let cursor: string | null = null;
    for (;;) {
      const page = this.store.runQuery({}, cursor, 100);
      for (const run of page.items) {
        if (run.workId === null) continue;
        // The same Work may own many Runs; resolve its project once.
        if (!projectByWork.has(run.workId)) projectByWork.set(run.workId, this.store.workGet(run.workId)?.projectId);
        const project = projectByWork.get(run.workId);
        if (permitted !== null && (!project || !permitted.includes(project))) continue;
        const binding = executionRoleOf(run);
        const roleId = binding.kind === 'bound' ? binding.roleId : undefined;
        if (roleId !== undefined) roleByRunId.set(run.runId, roleId);
        runs.push({
          runId: run.runId,
          workId: run.workId,
          state: run.snapshot.state,
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
          // The fail event records its reason on the snapshot; that is the only failure code the
          // control plane keeps, so it is reported verbatim instead of being inferred.
          failureCode: run.snapshot.reason ?? null,
        });
      }
      if (page.nextCursor === null || page.nextCursor === cursor) break;
      cursor = page.nextCursor;
    }
    return diagnoseRuns({
      runs,
      projectOf: (workId) => projectByWork.get(workId),
      roleOf: (run) => roleByRunId.get(run.runId),
    });
  }
  /** ENT-07 POST /api/usage/works/:id/reports：一条外部用量上报入库。规范化失败抛
   *  USAGE_REPORT_INVALID；同号同内容幂等回 SAME，同号不同内容抛 USAGE_REPORT_CONFLICT。
   *  project_id 取 Work 行；Work 行没有租户列，tenant_id 按主体组织缺省（全库同一口径）。 */
  submitUsageReport(workId: string, input: unknown, principal: Principal, idempotencyKey?: string): { outcome: 'INSERTED' | 'SAME'; reportId: string } {
    this.policy.authorize(principal, 'run.reconcile');
    const work = this.getWork(workId, principal);
    const normalized = normalizeUsageReportInput(input);
    if (!normalized.ok) throw new PlatformError('USAGE_REPORT_INVALID', normalized.codes.join(','));
    const reportId = normalized.value.reportId ?? idempotencyKey ?? `usage-${randomUUID()}`;
    let outcome: 'INSERTED' | 'SAME';
    try {
      outcome = this.usageReports().report({
        reportId,
        tenantId: principal.orgId ?? 'default',
        projectId: work.projectId,
        workId,
        runId: normalized.value.runId ?? null,
        source: normalized.value.source,
        roleId: normalized.value.roleId,
        model: { id: normalized.value.modelId, version: normalized.value.modelVersion ?? null },
        completeness: normalized.value.completeness,
        payload: normalized.value.payload,
        reportedAt: new Date().toISOString(),
      });
    } catch (error) {
      // 库侧幂等冲突（同号不同内容）按上报冲突码对表面呈现，内部码不外泄。
      if (error instanceof PlatformError && error.code === 'USAGE_REPORT_IDEMPOTENCY_CONFLICT') {
        throw new PlatformError('USAGE_REPORT_CONFLICT', reportId);
      }
      throw error;
    }
    this.store.audit(principal.actorId, 'USAGE_REPORT_SUBMITTED', workId, {
      source: normalized.value.source,
      reportId,
      outcome,
    });
    return { outcome, reportId };
  }
  /** ENT-07 POST /api/usage/works/:id/reconcile：按期望来源清单对本 Work 已入库的用量报告
   *  对账。expectedSources 必须是非空、无重复、每项 1..64 字符、最多 32 项的字符串数组。 */
  reconcileUsage(workId: string, input: unknown, principal: Principal): UsageReconciliation {
    this.policy.authorize(principal, 'run.reconcile');
    this.getWork(workId, principal);
    const expectedSources = input !== null && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>).expectedSources
      : undefined;
    const valid = Array.isArray(expectedSources)
      && expectedSources.length >= 1 && expectedSources.length <= 32
      && expectedSources.every((source) => typeof source === 'string' && source.length >= 1 && source.length <= 64)
      && new Set(expectedSources).size === expectedSources.length;
    if (!valid) throw new PlatformError('USAGE_RECONCILE_INVALID', 'expectedSources');
    const result = reconcileWorkUsage({
      workId,
      expectedSources: expectedSources as string[],
      reports: toReconciliationReports(this.store.usageReportsForWork(workId)),
    });
    this.store.audit(principal.actorId, 'USAGE_RECONCILED', workId, {
      status: result.status,
      missingSources: result.missingSources.length,
      discrepancies: result.discrepancies.length,
    });
    return result;
  }
  /** L01: no incident/project content is persisted by the control plane. The authority
   * checks the restricted abstraction independently before storage. Retry uses the same UUID. */
  async captureSafeAbstract(principal: Principal, pluginId: string, input: SafeCaptureInput): Promise<SafeCaptureResult> {
    this.policy.authorize(principal, 'learning.case.propose');
    // FAL-04：知识正文（安全摘要）进入知识库前先做注入扫描；命中即拒收并留审计，
    // 审计只记规则名与命中数量，不落被命中的原文片段。
    const bodyScan = scanAndQuarantine('knowledge-body', JSON.stringify(input?.abstraction ?? ''));
    if (!bodyScan.clean) {
      this.store.audit(principal.actorId, 'KNOWLEDGE_BODY_INJECTION_BLOCKED', pluginId, {
        hitCount: bodyScan.hitCount,
        rules: bodyScan.hitRules,
      });
      return { status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFETY_REJECTED' };
    }
    const parsed = parseSafeCapture(input);
    if (!parsed) return { status: 'NO_OUTPUT', code: 'KNOWLEDGE_SAFE_SHAPE_INVALID' };
    if (!this.knowledgeAccess) return { status: 'UNAVAILABLE', code: 'KNOWLEDGE_SAFETY_UNAVAILABLE' };
    try {
      return await this.knowledgeAccess.captureSafeAbstract(this.toKnowledgePrincipal(principal),
        { pluginId, ...this.effectiveKnowledgeScope(principal) }, parsed);
    } catch (error) {
      // D1/P0-P1: learning-disabled is an honest terminal receipt (NO_OUTPUT), never a retry
      // instruction. Both transports deliver the authority's code verbatim (in-process rethrow;
      // HTTP serializes error.message into the error field).
      if (error instanceof Error && error.message === 'LEARNING_DISABLED') {
        return { status: 'NO_OUTPUT', code: 'LEARNING_DISABLED' };
      }
      // Never persist/echo transport diagnostics, which may contain submitted fragments.
      return { status: 'RETRY', code: 'KNOWLEDGE_CAPTURE_RETRY' };
    }
  }
  private toKnowledgePrincipal(principal: Principal): KnowledgePrincipal {
    return {
      actorId: principal.actorId,
      kind: principal.kind,
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
      ...(principal.region !== undefined ? { region: principal.region } : {}),
    };
  }
  /** 学习个案的检索上下文：插件/项目来自调用参数，租户来自可信部署范围（企业模式缺失可诊断失败）。 */
  private learningContext(principal: Principal, input: { pluginId: string; projectId?: string }): KnowledgeContext {
    // Project membership must be checked before invoking either knowledge transport.
    // The knowledge service separately checks each case against this exact scope.
    if (input.projectId !== undefined) {
      this.policy.authorize(principal, 'project.read', { projectId: input.projectId });
    }
    const scope = this.effectiveKnowledgeScope(principal);
    return {
      pluginId: input.pluginId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...scope,
    };
  }
  preferencesGetMine(principal: Principal, options: { pluginId?: string } = {}): Promise<PersonalSettingRecord[]> {
    this.policy.authorize(principal, 'preference.read');
    return this.requireKnowledgeAccess().preferencesGetMine(this.toKnowledgePrincipal(principal), options);
  }
  preferencesSetMine(
    principal: Principal,
    input: { key: string; value: unknown; pluginId?: string; expectedRevision: number },
  ): Promise<PersonalSettingRecord> {
    this.policy.authorize(principal, 'preference.write');
    return this.requireKnowledgeAccess().preferencesSetMine(this.toKnowledgePrincipal(principal), input);
  }
  preferencesPauseMine(principal: Principal, key: string, pluginId?: string): Promise<PersonalSettingRecord> {
    this.policy.authorize(principal, 'preference.write');
    return this.requireKnowledgeAccess().preferencesPauseMine(this.toKnowledgePrincipal(principal), key, pluginId);
  }
  preferencesDeleteMine(principal: Principal, key: string, pluginId?: string): Promise<PersonalSettingRecord> {
    this.policy.authorize(principal, 'preference.write');
    return this.requireKnowledgeAccess().preferencesDeleteMine(this.toKnowledgePrincipal(principal), key, pluginId);
  }
  personalDraftCreate(
    principal: Principal,
    input: { pluginId?: string; title: string; body: string },
  ): Promise<PersonalDraftRecord> {
    this.policy.authorize(principal, 'preference.write');
    return this.requireKnowledgeAccess().personalDraftCreate(this.toKnowledgePrincipal(principal), input);
  }
  personalDraftListMine(principal: Principal): Promise<PersonalDraftRecord[]> {
    this.policy.authorize(principal, 'preference.read');
    return this.requireKnowledgeAccess().personalDraftListMine(this.toKnowledgePrincipal(principal));
  }
  personalDraftUpdateMine(
    principal: Principal,
    draftId: string,
    expectedRevision: number,
    patch: { title?: string; body?: string },
  ): Promise<PersonalDraftRecord> {
    this.policy.authorize(principal, 'preference.write');
    return this.requireKnowledgeAccess().personalDraftUpdateMine(this.toKnowledgePrincipal(principal), draftId, expectedRevision, patch);
  }
  personalDraftDeleteMine(principal: Principal, draftId: string): Promise<PersonalDraftRecord> {
    this.policy.authorize(principal, 'preference.write');
    return this.requireKnowledgeAccess().personalDraftDeleteMine(this.toKnowledgePrincipal(principal), draftId);
  }
  learningCasesList(
    principal: Principal,
    input: { pluginId: string; projectId?: string; status?: LearningCaseStatus; limit?: number },
  ) {
    this.policy.authorize(principal, 'learning.case.read');
    return this.requireKnowledgeAccess().learningCases(this.toKnowledgePrincipal(principal), this.learningContext(principal, input), {
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
  }
  learningCaseOpen(
    principal: Principal,
    input: { pluginId: string; projectId?: string; sourceEvent: LearningCaseSourceEvent; hypothesisKey: string; category?: string },
  ) {
    this.policy.authorize(principal, 'learning.case.propose');
    return this.requireKnowledgeAccess().learningCaseOpen(this.toKnowledgePrincipal(principal), this.learningContext(principal, input), {
      sourceEvent: input.sourceEvent,
      hypothesisKey: input.hypothesisKey,
      ...(input.category !== undefined ? { category: input.category } : {}),
    });
  }
  learningCaseDispose(
    principal: Principal,
    input: { pluginId: string; projectId?: string; caseId: string; disposition: 'NO_REUSABLE' | 'PENDING' | 'CONFLICT'; reason?: string; expectedUpdatedAt?: string },
  ) {
    this.policy.authorize(principal, 'learning.case.propose');
    return this.requireKnowledgeAccess().learningCaseDispose(
      this.toKnowledgePrincipal(principal),
      this.learningContext(principal, input),
      input.caseId,
      input.disposition,
      input.reason,
      input.expectedUpdatedAt,
    );
  }
  learningProposeFromCase(
    principal: Principal,
    input: {
      pluginId: string;
      projectId?: string;
      caseId: string;
      contributionConfirmed: boolean;
      idempotencyKey: string;
      draft: Record<string, unknown>;
    },
  ) {
    this.policy.authorize(principal, 'learning.case.propose');
    return this.requireKnowledgeAccess().proposeFromCase(this.learningContext(principal, input), this.toKnowledgePrincipal(principal), {
      caseId: input.caseId,
      contributionConfirmed: input.contributionConfirmed,
      idempotencyKey: input.idempotencyKey,
      draft: input.draft,
    });
  }
  releasesList(principal: Principal, input: { pluginId: string; state?: KnowledgeReleaseRecord['state']; limit?: number }) {
    this.policy.authorize(principal, 'knowledge.release.read');
    return this.requireKnowledgeAccess().releasesList(this.toKnowledgePrincipal(principal), input);
  }
  knowledgeReleasePublish(
    principal: Principal,
    input: {
      pluginId: string;
      audience: string;
      entries: Array<{ knowledgeId: string; revision: number }>;
      evalReportRef?: string;
      expectedVersion: number;
    },
  ) {
    this.policy.authorize(principal, 'knowledge.release.publish');
    return this.requireKnowledgeAccess().publishRelease(this.toKnowledgePrincipal(principal), input);
  }
  /** 撤回发布：权威知识服务落撤回事实后，控制面在同一调用内落一条撤回水位（FAL-10）；
   *  交付出口据此拒绝绑定该发布的交付包。重复撤回覆盖时刻与原因，不产生第二行。
   *  R2 一致性：权威返回成功或 RELEASE_ALREADY_WITHDRAWN（权威幂等，已是撤回态）都视为
   *  「已撤回」；本地水位落库失败时内联退避重试，仍败不向调用方谎报失败——权威已撤回的
   *  事实优先，记审计（含 org/region）入持久待对账队列，由 reconcileReleaseWithdrawals 兜底补记。 */
  async knowledgeReleaseWithdraw(principal: Principal, releaseId: string, reason: string) {
    this.policy.authorize(principal, 'knowledge.release.withdraw');
    this.effectiveKnowledgeScope(principal, false);
    const access = this.requireKnowledgeAccess();
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 2000 || /\d{12,}/.test(reason)) {
      throw new PlatformError('RELEASE_REASON_INVALID');
    }
    const intentId = randomUUID();
    // 先持久阻断，再跨库撤回。结果未知（含断连、进程重启）只能补齐事实或重试，超时不得自动解锁。
    this.store.transaction(() => {
      lockWithdrawal(this.knowledgeConn(), principal.orgId, principal.region, releaseId);
      this.store.audit(principal.actorId, 'RELEASE_WITHDRAWAL_INTENT', releaseId, {
        intentId, orgId: principal.orgId ?? null, region: principal.region ?? null,
      });
    });
    let result: Awaited<ReturnType<KnowledgeAccess['withdrawRelease']>>;
    try {
      result = await access.withdrawRelease(
        this.toKnowledgePrincipal(principal), releaseId, reason,
      );
    } catch (error) {
      // 权威幂等：in-process 与 HTTP access 都把该拒绝码原样带出（Error.message）。
      // 已是撤回态时对调用方与交付出口的事实与成功撤回相同，按「已撤回」继续补本地水位。
      if (!(error instanceof Error) || error.message !== 'RELEASE_ALREADY_WITHDRAWN') {
        if (error instanceof Error && ['RELEASE_NOT_FOUND', 'RELEASE_REASON_INVALID', 'RELEASE_AUTHORITY_REQUIRED:withdraw'].includes(error.message)) {
          this.store.audit(principal.actorId, 'RELEASE_WITHDRAWAL_REJECTED', releaseId, { intentId, code: error.message });
        }
        throw error;
      }
      result = { releaseId, entries: [], affectedReleases: [] };
    }
    // 权威按撤回主体的租户范围出事实（成功即证明该发布属此租户）：水位与审计 payload 都按
    // 同一 (orgId, region) 落，跨 org 同 releaseId 各占一行不串。
    await this.recordReleaseWithdrawalWatermark(principal.orgId, principal.region, releaseId, reason);
    return result;
  }
  /** R2：撤回水位落库（按租户范围），内联退避重试 50/200/800ms。全败时记审计+计数后返回，
   *  不抛错——权威已撤回的事实不能因本地水位失败而向调用方谎报撤回失败。
   *  RELEASE_WITHDRAWAL_WATERMARK_PENDING 的 payload 带 orgId/region/withdrawnAt/reason：
   *  它就是持久待对账队列（进程重启不丢、幂等可重放），补记成功由 reconcile 追写已补记标记。 */
  private async recordReleaseWithdrawalWatermark(
    orgId: string | undefined,
    region: string | undefined,
    releaseId: string,
    reason: string,
  ): Promise<void> {
    const backoffs = [50, 200, 800];
    const withdrawnAt = new Date().toISOString();
    for (let attempt = 0; ; attempt += 1) {
      try {
        this.store.transaction(() =>
          this.store.releaseWithdrawalUpsert(orgId, region, releaseId, withdrawnAt, reason),
        );
        return;
      } catch (error) {
        if (attempt >= backoffs.length) {
          metrics.counter('platform_release_withdrawal_watermark_deferred');
          this.auditWithRedaction('service:platform-control', 'RELEASE_WITHDRAWAL_WATERMARK_PENDING', releaseId, {
            orgId: orgId ?? null,
            region: region ?? null,
            reason,
            withdrawnAt,
            error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
          });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, backoffs[attempt]));
      }
    }
  }
  /** R2 对账兜底：补写「权威已撤回但本地缺水位」的发布撤回水位，幂等（可重复调用、可重放）。
   *  候选两个来源：① 审计 RELEASE_WITHDRAWAL_WATERMARK_PENDING 行——落库全败留下的持久
   *  待对账队列，按 payload 的 orgId/region 精确取候选，用撤回当时留痕的 withdrawnAt（精确）
   *  补记，缺行才 upsert，跨 org 同 releaseId 不串；补记成功追写
   *  RELEASE_WITHDRAWAL_WATERMARK_BACKFILLED（pendingSequence 关联到具体待对账行），重放
   *  按标记跳过；② 调用方点名插件或调度器枚举已登记插件时，按稳定游标拉权威 WITHDRAWN
   *  清单，逐条核实插件、状态和可信租户范围后对照本地
   *  水位逐条补记（只读清单不带撤回时刻：以对账时刻落水位，原因留空不编造）。
   *  维护面不 authorize：调度拍与运维兜底用服务主体（serviceActions 不含撤回权限），
   *  写范围仅限撤回水位这一张表与对应审计。 */
  async reconcileReleaseWithdrawals(
    principal: Principal,
    options: { plugins?: string[] } = {},
  ): Promise<{ reconciled: number; backfilled: number; pending: number }> {
    const backfillAudit = (releaseId: string, orgId: string | undefined, region: string | undefined,
      withdrawnAt: string, reason: string | undefined, pendingSequence: number | null): void => {
      this.auditWithRedaction('service:platform-control', 'RELEASE_WITHDRAWAL_WATERMARK_BACKFILLED', releaseId, {
        orgId: orgId ?? null,
        region: region ?? null,
        reason: reason ?? null,
        withdrawnAt,
        pendingSequence,
      });
    };
    let reconciled = 0;
    const marked = new Set<number>();
    const pendingRows = pendingWithdrawalRows(this.knowledgeConn());
    for (const row of pendingRows) {
      const payload = (row.details ?? {}) as Record<string, unknown>;
      const orgId = typeof payload.orgId === 'string' ? payload.orgId : undefined;
      const region = typeof payload.region === 'string' ? payload.region : undefined;
      const reason = typeof payload.reason === 'string' ? payload.reason : undefined;
      // payload 的 withdrawnAt 是撤回当时留痕的权威时刻；缺了才退回对账时刻，不编造更早时刻。
      const withdrawnAt = typeof payload.withdrawnAt === 'string' ? payload.withdrawnAt : new Date().toISOString();
      try {
        if (this.store.releaseWithdrawalGet(orgId, region, row.target) === undefined) {
          this.store.transaction(() => {
            this.store.releaseWithdrawalUpsert(orgId, region, row.target, withdrawnAt, reason);
            backfillAudit(row.target, orgId, region, withdrawnAt, reason, row.sequence);
          });
          reconciled += 1;
        } else {
          // 他处已补记：只补标记，出队口径一致。
          backfillAudit(row.target, orgId, region, withdrawnAt, reason, row.sequence);
        }
        marked.add(row.sequence); // 已补记（含他处补记）：pending 不再计这一行。
      } catch (error) {
        metrics.counter('platform_release_withdrawal_reconcile_failed');
        this.log.warn('release_withdrawal_reconcile_failed', {
          releaseId: row.target,
          error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
        });
      }
    }
    let backfilled = 0;
    let incomplete = 0;
    const plugins = options.plugins ?? (principal.kind === 'service' && this.knowledgeAccess
      ? this.registry.list().map(app => app.draft.descriptor.knowledgePluginId).filter((id): id is string => !!id)
      : []);
    const scope = this.effectiveKnowledgeScope(principal, false);
    const authority = { ...this.toKnowledgePrincipal(principal), ...scope };
    const tenants = plugins.length && principal.kind === 'service' && this.knowledgeScope?.mode === 'enterprise' && !authority.orgId
      ? this.store.db.prepare("SELECT tenant_id,region FROM tenant_directory WHERE status='ACTIVE' AND (?::text IS NULL OR region=?)")
        .all(authority.region ?? null, authority.region ?? null)
        .map(row => ({ ...authority, orgId: String(row.tenant_id), region: String(row.region) }))
      : [authority];
    for (const tenant of tenants) for (const pluginId of new Set(plugins)) {
      const limit = 100;
      let after: { createdAt: string; releaseId: string } | undefined;
      const cursors = new Set<string>();
      for (;;) {
        const withdrawn: KnowledgeReleaseRecord[] = await this.requireKnowledgeAccess().releasesList(tenant, {
          pluginId, state: 'WITHDRAWN', limit, ...(after ? { after } : {}),
        });
        for (const release of withdrawn) {
          if (release.pluginId !== pluginId || release.state !== 'WITHDRAWN'
            || release.orgId !== (tenant.orgId ?? '') || release.region !== (tenant.region ?? '')) {
            throw new PlatformError('RELEASE_RECONCILIATION_SCOPE_INVALID');
          }
          if (this.store.releaseWithdrawalGet(tenant.orgId, tenant.region, release.releaseId) !== undefined) continue;
          try {
            this.store.transaction(() => {
              const at = new Date().toISOString();
              this.store.releaseWithdrawalUpsert(tenant.orgId, tenant.region, release.releaseId, at);
              backfillAudit(release.releaseId, tenant.orgId, tenant.region, at, undefined, null);
            });
            backfilled += 1;
          } catch (error) {
            incomplete += 1;
            metrics.counter('platform_release_withdrawal_reconcile_failed');
            this.log.warn('release_withdrawal_backfill_failed', {
              releaseId: release.releaseId, error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
            });
          }
        }
        if (withdrawn.length < limit) break;
        const last = withdrawn[withdrawn.length - 1]!;
        if (!last.releaseId || !last.createdAt || cursors.has(last.releaseId)) throw new PlatformError('RELEASE_CURSOR_STALLED');
        cursors.add(last.releaseId);
        after = { createdAt: last.createdAt, releaseId: last.releaseId };
      }
    }
    return {
      reconciled, backfilled,
      pending: incomplete + uncertainWithdrawalCount(this.knowledgeConn()) + pendingRows.filter((row) => !marked.has(row.sequence)).length,
    };
  }
  knowledgeReleaseRollback(
    principal: Principal,
    input: { pluginId: string; expectedVersion: number; toReleaseId?: string; reason: string },
  ) {
    this.policy.authorize(principal, 'knowledge.release.rollback');
    return this.requireKnowledgeAccess().rollbackRelease(this.toKnowledgePrincipal(principal), input);
  }
  knowledgeReleasePointer(principal: Principal, pluginId: string) {
    this.policy.authorize(principal, 'knowledge.release.read');
    return this.requireKnowledgeAccess().releasePointerInfo(this.toKnowledgePrincipal(principal), pluginId);
  }
  /** H03-04 审核面：候选只读清单（knowledge.review.read；仅 operator 可达）。
   *  审核面是租户级跨插件视图：context.pluginId 用固定哨兵 'review'（非真实插件，
   *  权威服务按租户可见性列候选，不按插件收窄）。 */
  knowledgeReviewCandidates(principal: Principal) {
    this.policy.authorize(principal, 'knowledge.review.read');
    const scope = this.effectiveKnowledgeScope(principal);
    const access = this.requireKnowledgeAccess();
    if (this.managedReview()) return this.clinicalReviews.candidates(this.policy, principal, access);
    return access.reviewCandidates(this.toKnowledgePrincipal(principal), this.reviewContext(principal, scope));
  }
  /** H03-04 审核面 context 的租户口径：企业范围按 effectiveKnowledgeScope 收窄；local 部署
   *  scope 为空时回退主体自身 org/region（与 effectiveKnowledgeScope 企业分支的
   *  `scope.orgId ?? principal.orgId` 同一口径）——权威服务要求主体 org/region 与 context
   *  逐字一致，缺回退则 local 审核面恒 KNOWLEDGE_REVIEW_NOT_ALLOWED。 */
  private reviewContext(principal: Principal, scope: KnowledgeTenantScope, projectId?: string) {
    const orgId = scope.orgId ?? principal.orgId;
    const region = scope.region ?? principal.region;
    return {
      pluginId: 'review' as const,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(orgId !== undefined ? { orgId } : {}),
      ...(region !== undefined ? { region } : {}),
    };
  }
  /** 验证镜头读取：控制面代理工作台的具名证据验收入口（knowledge.review.read；仅 operator 可达）。
   *  权威服务给出的拒绝码原样抛出，不包装——越权/不存在/非候选等语义必须对工作台如实可见。 */
  knowledgeLensRead(principal: Principal, knowledgeId: string, revision?: number) {
    this.policy.authorize(principal, 'knowledge.review.read');
    if (!knowledgeId) throw new PlatformError('KNOWLEDGE_LENS_REQUEST_INVALID', 'knowledgeId');
    const access = this.requireKnowledgeAccess();
    if (!access.readCandidate) throw new PlatformError('KNOWLEDGE_SERVICE_UNAVAILABLE', '验证镜头读取未装配');
    if (this.managedReview()) {
      this.effectiveKnowledgeScope(principal);
      return this.clinicalReviews.selected(this.policy, principal, access, knowledgeId, revision)
        .then(async selected => {
          reviewerGrant(this.policy, principal, selected.projectId);
          const result = await this.clinicalReviews.withReviewer(principal, () => access.readCandidate!(
            this.toKnowledgePrincipal(principal), { knowledgeId, revision: selected.revision, projectId: selected.projectId }));
          reviewerGrant(this.policy, principal, selected.projectId);
          return result;
        });
    }
    return access.readCandidate(this.toKnowledgePrincipal(principal), {
      knowledgeId,
      ...(revision !== undefined ? { revision } : {}),
    });
  }
  /** H03-04 审核面：操作者验收命令（knowledge.review.accept；证据闸与激活事务在权威服务内）。 */
  acceptKnowledgeCandidate(principal: Principal, candidateId: string, expectedRevision: number) {
    this.policy.authorize(principal, 'knowledge.review.accept');
    const scope = this.effectiveKnowledgeScope(principal);
    const access = this.requireKnowledgeAccess();
    if (this.managedReview()) {
      return this.clinicalReviews.selected(this.policy, principal, access, candidateId, expectedRevision)
        .then(({ projectId }) => {
          reviewerGrant(this.policy, principal, projectId);
          return this.clinicalReviews.withReviewer(principal, () => access.acceptReviewCandidate(
            this.toKnowledgePrincipal(principal), this.reviewContext(principal, scope, projectId),
            { candidateId, expectedRevision }));
        });
    }
    return access.acceptReviewCandidate(this.toKnowledgePrincipal(principal),
      this.reviewContext(principal, scope), { candidateId, expectedRevision });
  }
  /** 审核面状态处置（撤回/替代/冲突标记）：knowledge.review.accept 同口径的 operator 写命令。
   *  命令转发权威服务 /review/candidates/state——状态迁移、reason 校验与审计事件都在权威服务内，
   *  拒绝码原样抛出不包装。可选能力：旧访问实现缺席时显式 KNOWLEDGE_SERVICE_UNAVAILABLE，不静默。 */
  setKnowledgeReviewCandidateState(
    principal: Principal,
    input: { candidateId: string; expectedRevision: number; state: string; reason: string; code?: string },
  ) {
    this.policy.authorize(principal, 'knowledge.review.accept');
    const scope = this.effectiveKnowledgeScope(principal);
    const access = this.requireKnowledgeAccess() as KnowledgeAccess & {
      setReviewCandidateState?: (
        principal: KnowledgePrincipal,
        context: KnowledgeContext,
        input: { candidateId: string; expectedRevision: number; state: string; reason: string; code?: string },
      ) => Promise<unknown>;
    };
    if (!access.setReviewCandidateState) throw new PlatformError('KNOWLEDGE_SERVICE_UNAVAILABLE', '候选状态处置未装配');
    const command = {
      candidateId: input.candidateId,
      expectedRevision: input.expectedRevision,
      state: input.state,
      reason: input.reason,
      ...(input.code !== undefined ? { code: input.code } : {}),
    };
    if (this.managedReview()) {
      return this.clinicalReviews.selected(this.policy, principal, access, input.candidateId, input.expectedRevision)
        .then(({ projectId }) => {
          reviewerGrant(this.policy, principal, projectId);
          return this.clinicalReviews.withReviewer(principal, () => access.setReviewCandidateState!(
            this.toKnowledgePrincipal(principal), this.reviewContext(principal, scope, projectId), command));
        });
    }
    return access.setReviewCandidateState(this.toKnowledgePrincipal(principal),
      this.reviewContext(principal, scope), command);
  }
  /** KG5 r1 AC1：审核面只读清点（knowledge.review.read；仅脱敏计数聚合，无 knowledgeId/正文）。
   *  租户只来自已授权主体并经 effectiveKnowledgeScope 校验，请求体不参与选租户；转发权威服务
   *  /inventory-facts 走与 /knowledge/read 同 CONTROL_READ_ROUTES 可信服务读通道（body 恒空，
   *  服务端路由闸拒绝任何主体/租户字段）。可选能力：缺席显式 KNOWLEDGE_SERVICE_UNAVAILABLE，不静默。 */
  knowledgeReviewInventory(principal: Principal): Promise<KnowledgeInventoryFacts> {
    this.policy.authorize(principal, 'knowledge.review.read');
    this.effectiveKnowledgeScope(principal);
    const access = this.requireKnowledgeAccess() as KnowledgeAccess & {
      inventoryFacts?: (principal: KnowledgePrincipal) => Promise<KnowledgeInventoryFacts>;
    };
    if (!access.inventoryFacts) throw new PlatformError('KNOWLEDGE_SERVICE_UNAVAILABLE', '审核清点未装配');
    return access.inventoryFacts(this.toKnowledgePrincipal(principal));
  }
  /** KG5 r1 AC3：审核面候选隔离/恢复（knowledge.review.accept 同口径的 operator 写命令）。
   *  命令转发权威服务 /review/candidates/hold——REVIEW_PURPOSES 显式登记 purpose=knowledge.review.state
   *  （与候选状态处置同映射，不扩大用途）；服务凭据委托通道，普通员工 token 不可达。
   *  managedReview 时必须经临床审核桥绑定候选（selected）后 withReviewer 执行，无对应绑定即
   *  AuthorizationError 显式拒绝，禁止绕过桥直连；可选能力缺席显式 KNOWLEDGE_SERVICE_UNAVAILABLE。 */
  setKnowledgeReviewCandidateHold(
    principal: Principal,
    input: { knowledgeId: string; revision: number; expectedVersion: number; held: boolean; reasonCode: string; evidenceRef: string },
  ): Promise<{ held: boolean; version: number; changed: boolean }> {
    this.policy.authorize(principal, 'knowledge.review.accept');
    const scope = this.effectiveKnowledgeScope(principal);
    const access = this.requireKnowledgeAccess() as KnowledgeAccess & {
      setReviewCandidateHold?: (
        principal: KnowledgePrincipal,
        context: KnowledgeContext,
        input: { knowledgeId: string; revision: number; expectedVersion: number; held: boolean; reasonCode: string; evidenceRef: string },
      ) => Promise<{ held: boolean; version: number; changed: boolean }>;
    };
    if (!access.setReviewCandidateHold) throw new PlatformError('KNOWLEDGE_SERVICE_UNAVAILABLE', '候选隔离处置未装配');
    const command = {
      knowledgeId: input.knowledgeId,
      revision: input.revision,
      expectedVersion: input.expectedVersion,
      held: input.held,
      reasonCode: input.reasonCode,
      // KG5-SVC r3：evidenceRef 写命令合同必填，无条件转发（缺失由权威服务按封闭格式失败关闭）。
      evidenceRef: input.evidenceRef,
    };
    if (this.managedReview()) {
      return this.clinicalReviews.selected(this.policy, principal, access, input.knowledgeId, input.revision)
        .then(({ projectId }) => {
          reviewerGrant(this.policy, principal, projectId);
          return this.clinicalReviews.withReviewer(principal, () => access.setReviewCandidateHold!(
            this.toKnowledgePrincipal(principal), this.reviewContext(principal, scope, projectId), command));
        });
    }
    return access.setReviewCandidateHold(this.toKnowledgePrincipal(principal),
      this.reviewContext(principal, scope), command);
  }
  /** H01-02/REG-03①：模板注册表代理（控制面是唯一写入入口；租户只来自可信主体）。
   *  读、写使用同一租户键（effectiveKnowledgeScope），避免「写 acme/eu、读 ''/''」必然 EMPTY。 */
  knowledgeTemplateRegister(
    principal: Principal,
    input: { pluginId: string; assetBase64: string; sha256?: string; sourceProject?: string; note?: string },
  ) {
    this.policy.authorize(principal, 'knowledge.release.publish');
    return this.requireKnowledgeAccess().templateRegister(this.toKnowledgePrincipal(principal), input);
  }
  knowledgeTemplateLatest(principal: Principal, pluginId: string) {
    this.policy.authorize(principal, 'knowledge.release.read');
    // 读租户必须与写（templateRegister 用 toKnowledgePrincipal）逐字同键，否则写入 acme/eu、
    // 读查 ''/'' → 注册成功却永远 EMPTY（REG-03②）。
    return this.requireKnowledgeAccess().templateLatest(this.toKnowledgePrincipal(principal), {
      pluginId,
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
      ...(principal.region !== undefined ? { region: principal.region } : {}),
    });
  }
  knowledgeTemplateList(principal: Principal, pluginId: string) {
    this.policy.authorize(principal, 'knowledge.release.read');
    return this.requireKnowledgeAccess().templateList(this.toKnowledgePrincipal(principal), {
      pluginId,
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
      ...(principal.region !== undefined ? { region: principal.region } : {}),
    });
  }
  knowledgeTemplatePin(principal: Principal, input: { pluginId: string; version: number | null }) {
    this.policy.authorize(principal, 'knowledge.release.rollback');
    return this.requireKnowledgeAccess().templatePin(this.toKnowledgePrincipal(principal), input);
  }
  /** 发布撤回影响面（T06/FAL-10）：受影响 Run、由这些 Run 封存的交付包与接收者清单；不重写任何事实。
   *  C-26：只回报当前主体可见范围内的 Run 与交付包——按 visibleProjectIds 过滤，且 Run 的知识租户
   *  orgId 与主体 orgId 都存在并不同时排除；范围外的绑定事实一律不外发。 */
  knowledgeReleaseImpact(
    principal: Principal,
    releaseId: string,
  ): { runs: string[]; deliveryPackages: Array<{ packageId: string; state: string; recipients: string[] }>; recipients: string[] } {
    this.policy.authorize(principal, 'knowledge.release.read');
    const scope = this.visibleProjectIds(principal);
    const runs = this.store.runsBoundToRelease(releaseId).filter((runId) => {
      const run = this.store.runGet(runId);
      if (run === undefined) return false;
      const projectId = this.runProjectId(run);
      if (scope !== null && (projectId === undefined || !scope.includes(projectId))) return false;
      const runOrgId = run.knowledge?.orgId;
      if (principal.orgId !== undefined && runOrgId !== undefined && principal.orgId !== runOrgId) return false;
      return true;
    });
    // 交付包按 Run 关联（包随可见 Run 一起被范围过滤）；接收者复用召回服务的既有宽容解析
    // （记录级字段优先，清单旧口径兜底）。
    const facts = recallFactsFromPackages(this.store.packagesForRuns(runs));
    const deliveryPackages = facts.map((fact) => ({
      packageId: fact.packageId,
      state: fact.state,
      recipients: [...fact.recipients],
    }));
    const recipients = [...new Set(facts.flatMap((fact) => fact.recipients))].sort();
    return { runs, deliveryPackages, recipients };
  }

  // ── Release approvals ──────────────────────────────────────────────────────
  /** Record a deployment approval bound to the exact current release digest. An approval for a
   *  different digest is refused: approving "version 1.0.0" after the package changed would
   *  silently approve different bytes. */
  approveRelease(
    draft: {
      appId: string;
      appVersion: string;
      releaseDigest: string;
      evidence?: string;
      rollbackTarget?: string;
      expiresAt?: string;
      /** DLV-02：受监管发布的签署程序——签核票。受监管时至少一张签署类票的具名签署人必须是
       *  当前主体（QA 确认由具名签署承担），机器类票不接受人工签署。 */
      signoffTickets?: readonly SignoffTicket[];
      /** QCP-05：确定性验证回执的制品修订与测试集摘要，以及当前工件事实；两者一致才按
       *  deterministic 独立性判定。 */
      verification?: {
        artifactRevision: number;
        testSetDigest: string;
        expectedArtifactRevision: number;
        expectedTestSetDigest: string;
      };
      /** QCP-05：签署意图。给出时必须是 release.approve 且指向当前发布摘要（与确定性回执时
       *  还须指向同一制品修订）；不符即拒，避免「签的不是这次发布」。 */
      signedIntent?: { action: string; releaseDigest: string; artifactRevision?: number };
    },
    principal: Principal,
  ): ReleaseApprovalRecord {
    this.policy.authorize(principal, 'app.approve', { appId: draft?.appId });
    const app = this.registry.get(draft?.appId, draft?.appVersion);
    if (app.state !== 'ACTIVE') throw new PlatformError('APP_RELEASE_NOT_ACTIVE', `${app.appId}@${app.appVersion}`);
    if (typeof draft.releaseDigest !== 'string' || draft.releaseDigest !== app.releaseDigest) {
      throw new PlatformError('APP_APPROVAL_DIGEST_MISMATCH', `${draft.releaseDigest} != ${app.releaseDigest}`);
    }
    // P0-1：审批人强制取自已验证 Principal，请求体/模型参数不能覆盖；审批记录可追溯到真实主体。
    const approvedBy = principal.actorId;
    if (!approvedBy || approvedBy.length > 200) throw new PlatformError('APP_APPROVAL_INVALID', 'approvedBy');
    // 职责分离（SEC-01）：同一主体不得自己批准自己登记的发布——register→approve 一条龙被拒。
    if (app.registeredBy !== undefined && app.registeredBy === principal.actorId) {
      throw new PlatformError('APP_APPROVAL_SEPARATION_OF_DUTIES', '审批人与登记人不得为同一主体');
    }
    for (const key of ['evidence', 'rollbackTarget'] as const) {
      const value = draft[key];
      if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 2000)) {
        throw new PlatformError('APP_APPROVAL_INVALID', key);
      }
    }
    if (draft.expiresAt !== undefined && Number.isNaN(Date.parse(draft.expiresAt))) {
      throw new PlatformError('APP_APPROVAL_INVALID', 'expiresAt');
    }
    // QCP-05：签署意图必须指向本次发布；带确定性回执时还必须指向同一制品修订。
    if (draft.signedIntent !== undefined) {
      const intent = draft.signedIntent;
      const intentValid = intent !== null && typeof intent === 'object'
        && intent.action === 'release.approve'
        && intent.releaseDigest === app.releaseDigest
        && (intent.artifactRevision === undefined
          || (draft.verification !== undefined && intent.artifactRevision === draft.verification.artifactRevision));
      if (!intentValid) {
        throw new PlatformError('APP_APPROVAL_SIGNATURE_INTENT_INVALID', `${intent?.action ?? 'missing'}:${intent?.releaseDigest ?? ''}`);
      }
    }
    // DLV-02：受监管发布的签署程序——具名签署人必须是当前主体，且分类无问题。
    if (this.releaseTier?.regulated === true) {
      const tickets = draft.signoffTickets ?? [];
      const classification = classifySignoffTickets(tickets);
      if (classification.problems.length > 0) {
        throw new PlatformError('APP_APPROVAL_SIGNOFF_INVALID', classification.problems[0].code);
      }
      const named = classification.signer.find((ticket) => ticket.namedSigner === principal.actorId);
      if (named === undefined) {
        throw new PlatformError('APP_APPROVAL_SIGNOFF_REQUIRED', '受监管发布须由具名签署人签署');
      }
      assertSignerNotProxy(named, principal.actorId);
    }
    const existing = this.store.approvalGet(app.appId, app.appVersion);
    const now = new Date().toISOString();
    const record: ReleaseApprovalRecord = {
      approvalId: existing?.approvalId ?? `approval-${randomUUID()}`,
      appId: app.appId,
      appVersion: app.appVersion,
      releaseDigest: app.releaseDigest,
      state: 'ACTIVE',
      approvedBy,
      approvedAt: now,
      ...(draft.evidence !== undefined ? { evidence: draft.evidence } : {}),
      ...(draft.rollbackTarget !== undefined ? { rollbackTarget: draft.rollbackTarget } : {}),
      ...(draft.expiresAt !== undefined ? { expiresAt: draft.expiresAt } : {}),
      revision: (existing?.revision ?? 0) + 1,
    };
    const admission = this.releaseAdmissionOf(app, draft, principal, now);
    try {
      this.store.transaction(() => {
        // 自治档位决策门：批准发布是需签署的不可逆动作（目录上限 A1）；决策审计与审批同事务。
        runDecisionGate({
          action: 'release.approve',
          appId: app.appId,
          scenarioId: 'default',
          principal,
          humanApproved: principal.kind === 'operator',
          independentEvidence: true,
          switches: this.decisionSwitches,
          now: new Date().toISOString(),
        }, this.decisionGatePorts());
        this.store.approvalPut(record);
        this.store.audit(principal.actorId, 'APP_RELEASE_APPROVED', `${app.appId}@${app.appVersion}`, {
          approvalId: record.approvalId,
          releaseDigest: record.releaseDigest,
          approvedBy,
          ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
          ...(admission !== undefined
            ? { releaseTier: admission.receipt.tier, autoReleasable: admission.receipt.autoReleasable, tierBasis: admission.receipt.basis }
            : {}),
        });
        if (admission !== undefined) {
          releaseReceiptInsert(this.store.db, {
            receiptId: `tier-${randomUUID()}`,
            appId: app.appId,
            appVersion: app.appVersion,
            releaseDigest: app.releaseDigest,
            tier: admission.receipt.tier,
            autoReleasable: admission.receipt.autoReleasable,
            environment: admission.receipt.environment,
            dataClass: admission.receipt.dataClass,
            independence: admission.receipt.independence,
            decidedAt: admission.receipt.decidedAt,
            actor: admission.receipt.actor,
            document: JSON.stringify(admission.receipt),
          });
          this.store.audit(principal.actorId, 'APP_RELEASE_TIER_ADMITTED', `${app.appId}@${app.appVersion}`, {
            tier: admission.receipt.tier,
            autoReleasable: admission.receipt.autoReleasable,
            basis: admission.receipt.basis,
            independence: admission.receipt.independence,
            ...(admission.receipt.artifactRevision !== undefined
              ? { artifactRevision: admission.receipt.artifactRevision, testSetDigest: admission.receipt.testSetDigest }
              : {}),
          });
        }
      });
    } catch (error) {
      // 缺人工批准：本次批准不生效（事务已回滚），开一个 A1 决定包等裁决后重试。
      this.throwPendingForRelease(error, {
        runId: releaseDecisionRunId(app.appId, app.appVersion),
        scenarioId: 'default',
        action: 'release.approve',
        subject: `批准发布需人工批准：${app.appId}@${app.appVersion}`,
      }, principal);
    }
    // REL-02：ACTIVE 且门禁通过后，在已批准受众范围内自动置默认指针；失败只告警，不回滚批准。
    // C-04：是否可自动置指针由本次放行准入的档位判定说了算，不再无条件调用。
    this.autoPromoteDefaultRelease(app, admission, record, principal, now);
    return record;
  }
  /** DLV-02：按部署配置做放行档位准入；未配置 releaseTier 时返回 undefined（既有部署行为不变）。
   *  场景取应用声明的默认场景（含合著结构与独立性约束）；战绩未计算按 false，不假设已达标。 */
  private releaseAdmissionOf(
    app: AppRecord,
    draft: { verification?: { artifactRevision: number; testSetDigest: string; expectedArtifactRevision: number; expectedTestSetDigest: string } },
    principal: Principal,
    now: string,
  ) {
    if (this.releaseTier === undefined) return undefined;
    const scenarioId = (app.draft.descriptor as ScenarioAwareDescriptor).defaultScenario;
    const scenario = scenarioId !== undefined && this.scenarioRegistry.has(scenarioId)
      ? this.scenarioRegistry.get(scenarioId)
      : undefined;
    if (scenarioId !== undefined && !scenario?.apps.includes(app.appId)) {
      throw new PlatformError('APP_SCENARIO_UNKNOWN', scenarioId);
    }
    const input = releaseTierInputOf({
      config: this.releaseTier,
      scenario: scenario ?? {},
      trackRecordMet: this.releaseTrackRecordMet?.({ appId: app.appId, appVersion: app.appVersion }) ?? false,
      ...(draft.verification !== undefined ? { deterministicReceipt: draft.verification } : {}),
    });
    return admitRelease(
      input,
      { decidedAt: now, actor: principal.actorId },
      undefined,
      draft.verification !== undefined
        ? { artifactRevision: draft.verification.artifactRevision, testSetDigest: draft.verification.testSetDigest }
        : undefined,
    );
  }
  /** REL-02：按组织发布策略在批准成功后自动置默认发布指针（A2）。已指向同一版本即无操作；
   *  范围外或门禁未过记一条 BLOCKED 审计（告警用）；写库失败记 FAILED 审计，绝不抛错。
   *  C-04：只有本次放行准入判定为可自动放行（A2 档）才置指针——A1 档、监管环境、无独立 QC
   *  或未配置放行准入的版本一律保持人工；门禁结论按本次批准的真实状态判定，不硬编码 ok:true。 */
  private autoPromoteDefaultRelease(
    app: AppRecord,
    admission: ReleaseAdmission | undefined,
    approval: ReleaseApprovalRecord,
    principal: Principal,
    now: string,
  ): void {
    const policy = this.releasePointerPolicy;
    if (policy === undefined || !policy.autoPromote) return;
    const scopeId = policy.scopeOf?.({ appId: app.appId, appVersion: app.appVersion }) ?? 'default';
    if (admission?.verdict.autoReleasable !== true) {
      this.store.audit(principal.actorId, 'APP_DEFAULT_RELEASE_AUTO_PROMOTE_BLOCKED', `${app.appId}@${app.appVersion}`, {
        scopeId,
        refusal: 'RELEASE_ADMISSION_NOT_AUTO_RELEASABLE',
        ...(admission === undefined ? {} : { tier: admission.receipt.tier, tierBasis: admission.receipt.basis }),
      });
      return;
    }
    const pointer = this.store.defaultReleaseGet(app.appId);
    if (pointer?.appVersion === app.appVersion) return;
    const scopeApproved = policy.approvedScopes.includes(scopeId) || policy.approvedScopes.includes('*');
    // 门禁结论按真实状态判定：应用仍 ACTIVE、批准摘要与当前摘要一致、审批人与登记人分离；
    // 任一不过由 promoteDefaultPointer 拒绝并写 BLOCKED 审计，不硬编码通过。
    const gateResults = [
      { gateId: 'release-active', ok: app.state === 'ACTIVE' },
      { gateId: 'release-digest-matched', ok: approval.releaseDigest === app.releaseDigest },
      { gateId: 'approval-separation', ok: approval.approvedBy !== app.registeredBy },
    ];
    try {
      const outcome = promoteDefaultPointer({
        gateResults,
        releaseId: `${app.appId}@${app.appVersion}`,
        currentPointer: readDefaultPointer(this.store.db, scopeId)?.releaseId ?? null,
        scopeId,
        scopeApproved,
        promotedAt: now,
      });
      if (!outcome.promoted) {
        this.store.audit(principal.actorId, 'APP_DEFAULT_RELEASE_AUTO_PROMOTE_BLOCKED', `${app.appId}@${app.appVersion}`, {
          scopeId,
          mode: outcome.mode,
          refusal: outcome.refusal ?? null,
          refusedGates: outcome.refusedGates,
        });
        return;
      }
      const next = this.store.transaction(() => {
        applyDefaultPointer(this.store.db, outcome);
        const written = this.store.defaultReleaseSet(
          app.appId,
          app.appVersion,
          app.releaseDigest,
          'platform-control',
          now,
          pointer?.revision ?? null,
        );
        if (!written) throw new PlatformError('APP_DEFAULT_REVISION_STALE', `${app.appId} 默认指向已被并发切换`);
        this.store.audit(principal.actorId, 'APP_DEFAULT_RELEASE_AUTO_PROMOTED', `${app.appId}@${app.appVersion}`, {
          scopeId,
          mode: outcome.mode,
          gateDigest: outcome.pointer?.gateDigest ?? null,
          revision: written.revision,
        });
        return written;
      });
      void next;
    } catch (error) {
      this.store.audit(principal.actorId, 'APP_DEFAULT_RELEASE_AUTO_PROMOTE_FAILED', `${app.appId}@${app.appVersion}`, {
        scopeId,
        error: error instanceof Error ? error.message.slice(0, 300) : 'UNKNOWN',
      });
    }
  }
  revokeReleaseApproval(appId: string, appVersion: string, reason: string, principal: Principal): ReleaseApprovalRecord {
    this.policy.authorize(principal, 'app.approve', { appId });
    const record = this.store.approvalGet(appId, appVersion);
    if (!record) throw new PlatformError('APP_APPROVAL_NOT_FOUND', `${appId}@${appVersion}`);
    if (record.state === 'REVOKED') return record;
    const trimmed = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmed) throw new PlatformError('APP_APPROVAL_INVALID', 'reason');
    const now = new Date().toISOString();
    const next: ReleaseApprovalRecord = {
      ...record,
      state: 'REVOKED',
      revokedAt: now,
      revokeReason: trimmed,
      revision: record.revision + 1,
    };
    this.store.transaction(() => {
      this.store.approvalPut(next);
      this.store.audit(principal.actorId, 'APP_RELEASE_APPROVAL_REVOKED', `${appId}@${appVersion}`, {
        approvalId: record.approvalId,
        reason: trimmed,
      });
    });
    return next;
  }
  releaseApproval(appId: string, appVersion: string, principal: Principal): ReleaseApprovalRecord | null {
    this.policy.authorize(principal, 'app.read', { appId });
    return this.store.approvalGet(appId, appVersion) ?? null;
  }
  listReleaseApprovals(principal: Principal): ReleaseApprovalRecord[] {
    this.policy.authorize(principal, 'app.read');
    return this.store.approvalList();
  }
  /** 决策门端口：策略按场景加载（scenario→global 回退）、审计走 store 追加；调用方在各自
   *  事务内取用，保证决策审计与业务写入同成同败。全局停止状态经 store 如实读取，激活时
   *  决策门据此把档位压到 A1。 */
  private decisionGatePorts() {
    return {
      policyFor: (scenarioId: string) => this.store.decisionPolicyForScenario(scenarioId),
      appendAudit: (record: DecisionAuditRecord) => this.store.decisionAuditAppend(record),
      stopStateOf: (): GlobalStopState => toGlobalStopState(this.store.globalStopGet()),
      autonomyOverrideOf: (roleId: string, scenarioId: string) =>
        autonomyOverrideOf(this.store.db, roleId, scenarioId),
      // AUT-07：场景默认档位取部署注入的场景清单（含自定义场景）；内置清单由决策门兜底。
      scenarioDefaultAutonomy: (scenarioId: string) =>
        this.scenarioRegistry.has(scenarioId) ? this.scenarioRegistry.get(scenarioId).defaultAutonomy : undefined,
    };
  }
  /** 三条创建路径（createWorkRun / createRun / createRetry）共用的创建门：调用方在各自事务内、
   *  建 Run 之后调用，拒绝即整个事务回滚、不留半截 Run。人工批准=主体是操作者；独立证据=场景
   *  准入给出显式允许（未装配判定时如实为 false，与 createWorkRun 既有缺省同式）。被拒审计经
   *  deferRejectedAudit 缓冲进 buffer（事务回滚会吞掉事务内写入），调用方在回滚后经
   *  flushRejectedDecisionAudits 落库；allow 审计仍在事务内写。 */
  private gateRunCreation(
    subject: {
      appId: string;
      scenarioId: string;
      principal: Principal;
      runId: string;
      workId?: string;
      admissionJudgment: ScenarioAdmissionJudgment | null;
    },
    buffer: DecisionAuditRecord[],
  ): void {
    try {
      runDecisionGate({
        action: 'run.create',
        appId: subject.appId,
        scenarioId: subject.scenarioId,
        principal: subject.principal,
        humanApproved: subject.principal.kind === 'operator',
        independentEvidence: subject.admissionJudgment !== null && subject.admissionJudgment.denied === undefined,
        runId: subject.runId,
        ...(subject.workId !== undefined ? { workId: subject.workId } : {}),
        switches: this.decisionSwitches,
        now: new Date().toISOString(),
      }, {
        ...this.decisionGatePorts(),
        deferRejectedAudit: (record) => buffer.push(record),
      });
    } catch (error) {
      // 缺人工批准不再让创建失败：Run 照常建成（QUEUED），幂等开一个 A1 决定包等裁决。
      // 其他拒绝码照旧向上抛（事务回滚、不留半截 Run）。
      const packageId = this.openPackageOnRejection(error, {
        runId: subject.runId,
        workId: subject.workId ?? null,
        scenarioId: subject.scenarioId,
        action: 'run.create',
        subject: `创建 Run 需人工批准：${subject.appId}`,
      }, subject.principal);
      if (packageId === null) throw error;
      // 事务不再回滚：缓冲的被拒审计在事务内补写（缓冲保留，事务若因别的原因回滚，
      // 调用方的 catch 会在回滚后按原样再补一次，不重复）。
      this.flushRejectedDecisionAudits(buffer);
    }
  }
  /** 创建门被拒审计的落库：创建路径的 catch 在事务回滚后调用，把缓冲的 rejected 行按原样补写。 */
  private flushRejectedDecisionAudits(buffer: readonly DecisionAuditRecord[]): void {
    for (const record of buffer) this.store.decisionAuditAppend(record);
  }
  /** 决定包回写端口：Run 读口、决策审计写口、按包号查重、取消与操作审计都走 store；
   *  transaction 让放行依据与操作审计同成同败。 */
  private decisionOutcomePorts(): DecisionOutcomePorts {
    return {
      runOf: (runId) => {
        const run = this.store.runGet(runId);
        return run === undefined
          ? undefined
          : { state: run.snapshot.state, workId: run.workId, revision: run.snapshot.revision };
      },
      appendDecisionAudit: (record) => this.store.decisionAuditAppend(record),
      // 查重只认未拒绝的放行依据：被拒行不是「已写过的放行依据」。store 没有按包号读的口，
      // 经只读句柄取一行（不写库、不自带事务）。
      findApproval: (packageId) => {
        const row = this.store.db
          .prepare(
            "SELECT sequence FROM decision_audit WHERE correlation_id=? AND action='run.create'"
            + ' AND rejected=0 ORDER BY sequence ASC LIMIT 1',
          )
          .get(packageId) as { sequence?: unknown } | undefined;
        return row === undefined ? undefined : { sequence: Number(row.sequence) };
      },
      cancelRun: (input) => {
        const run = this.store.runGet(input.runId);
        if (run === undefined || run.snapshot.state !== 'QUEUED') return false;
        try {
          this.runs.apply(input.runId, { type: 'cancel' }, input.expectedRevision, input.actor);
        } catch {
          // 并发流转抢先（修订号已变或已终态）：回写内核按「没取消」处理，由调用方如实返回。
          return false;
        }
        return true;
      },
      audit: (actor, action, target, details) => this.auditWithRedaction(actor, action, target, details),
      transaction: (action) => this.store.transaction(action),
      now: () => new Date().toISOString(),
    };
  }
  /** 决定包回写：按包号取记录，没有 runId 的包直接跳过；回写异常只记操作审计
   *  （错误码固定 DECISION_WRITEBACK_FAILED，不写底层原文或不可信 code；审计失败上抛，不吞），
   *  绝不让裁决 / 到期推进接口失败（裁决本身已落库）。 */
  private writeBackDecision(
    packageId: string,
    principal: Principal,
    write: (record: DecisionPackageRecord) => void,
  ): void {
    const record = this.store.decisionPackageGet(packageId);
    if (record === undefined) return;
    try {
      write(record);
    } catch {
      // 固定合法错误码：不把底层错误原文或不可信 code 写进审计；审计失败照常上抛，不吞。
      this.store.audit(principal.actorId, 'DECISION_WRITEBACK_FAILED', record.runId, {
        packageId,
        code: 'DECISION_WRITEBACK_FAILED',
      });
    }
  }
  /** A1 包裁决后按包号找回关联的抽检样本（source_kind=DECISION_PACKAGE），只解除该样本的
   *  ACTIVE 挂起并写一条操作审计；没有关联样本时不做任何事。解除失败不推翻已落库的裁决：
   *  记固定码 SPOT_CHECK_HOLDS_RELEASE_FAILED 审计（不写底层原文或不可信 code；审计失败上抛，不吞）。
   *  成功审计在解锁 try 之外：失败原样上抛，不误报业务失败、不重试解锁。 */
  private releaseSpotCheckHoldsForDecision(packageId: string, principal: Principal): void {
    const row = this.store.db.prepare(
      "SELECT sample_id FROM spot_checks WHERE source_kind='DECISION_PACKAGE' AND source_ref=?",
    ).get(packageId) as Record<string, unknown> | undefined;
    if (row === undefined) return;
    const sampleId = String(row.sample_id);
    let releasedAt = '';
    let released = 0;
    try {
      releasedAt = new Date().toISOString();
      released = spotCheckHoldReleaseBySample(this.store.db, sampleId, releasedAt);
    } catch {
      // 固定合法错误码：不把底层错误原文或不可信 code 写进审计；审计失败照常上抛，不吞。
      this.store.audit(principal.actorId, 'SPOT_CHECK_HOLDS_RELEASE_FAILED', sampleId, {
        packageId,
        code: 'SPOT_CHECK_HOLDS_RELEASE_FAILED',
      });
      return;
    }
    if (released === 0) return;
    // 成功审计移出 try：审计失败原样上抛，不落失败审计、不误报业务失败、不重试解锁。
    this.store.audit(principal.actorId, 'SPOT_CHECK_HOLDS_RELEASED', sampleId, {
      packageId,
      released,
      releasedAt,
    });
  }
  /** 门因缺人工批准被拒时开一个 A1 决定包（同一 Run 幂等），返回包号；其他拒绝码返回 null。
   *  系统入口不预检查 decision.open：开包权限、底层约束与审计由决定包服务统一判定；下层鉴权
   *  拒绝时不开包（不伪造处理人），原拒绝照旧向上抛；其他开包失败（如 NO_QUALIFIED_ROUTE）
   *  原样向上抛，不吞。 */
  private openPackageOnRejection(
    error: unknown,
    request: DecisionOpenRequest,
    principal: Principal,
  ): string | null {
    try {
      return openPackageForRejection(error, request, (command) => this.decisionPackages.openForDecision({
        runId: command.runId,
        workId: command.workId ?? null,
        scenarioId: command.scenarioId,
        subject: command.subject,
        action: command.action,
        reason: command.reason,
        basis: command.basis,
      }, principal));
    } catch (openError) {
      // 下层鉴权拒绝：不开包，原拒绝照旧向上抛；其他开包失败（如 NO_QUALIFIED_ROUTE）原样上抛。
      if (openError instanceof AuthorizationError) return null;
      throw openError;
    }
  }
  /** 业务复核动作（回答 A1 业务复核发现项）后自动开决定包：只对 isTodoEligible 为真的发现项，
   *  走既有 openForDecision（开包鉴权、路由与幂等由它统一判定，同一 Run 已有未决包即复用）。
   *  回答已落库，开包失败不回滚回答：鉴权拒绝与开包失败都只记一条审计（错误码固定
   *  DECISION_PACKAGE_OPEN_FAILED，不写底层原文或不可信 code；审计失败上抛，不吞）。 */
  private openPackageOnBusinessReview(runId: string, findingKey: string, principal: Principal): void {
    const run = this.store.runGet(runId);
    if (run === undefined) return;
    const finding = this.store.findings(runId).find((item) => item.key === findingKey);
    if (finding === undefined) return;
    const declared = this.store.appGet(run.appId)?.draft.descriptor.issueCategories ?? {};
    const { category } = classifyFindingKind(finding.kind, declared);
    if (!isTodoEligible(category, issueTierOf(finding.severity))) return;
    try {
      this.decisionPackages.openForDecision({
        runId,
        workId: run.workId,
        scenarioId: runScenarioOf(run)?.id ?? 'default',
        subject: `业务复核需人工决定：${finding.kind}`,
        action: `run.findings.${findingKey}`,
        reason: finding.summary ?? finding.kind,
        basis: `finding:${runId}:${findingKey}`,
      }, principal);
    } catch {
      // 固定合法错误码：不把底层错误原文或不可信 code 写进审计；审计失败照常上抛，不吞。
      this.store.audit(principal.actorId, 'DECISION_PACKAGE_OPEN_FAILED', runId, {
        findingKey,
        code: 'DECISION_PACKAGE_OPEN_FAILED',
      });
    }
  }
  /** 发布类入口（批准发布 / 设默认发布）的拒绝处理：缺人工批准 → 开包并抛 DECISION_PACKAGE_PENDING
   *  （带包号），本次操作不生效；其他错误原样重抛。永不返回。 */
  private throwPendingForRelease(
    error: unknown,
    request: DecisionOpenRequest,
    principal: Principal,
  ): never {
    const packageId = this.openPackageOnRejection(error, request, principal);
    if (packageId === null) throw error;
    throw pendingDecisionError(DECISION_PACKAGE_PENDING, packageId);
  }
  /** EL-06 M8b：恢复/派发共用的待决决定包只读查询（PENDING/ESCALATED）；无则 null。 */
  pendingDecisionPackageOf(runId: string): string | null {
    return this.pendingPackageOf(runId);
  }
  /** 该 Run 的未决决定包号（PENDING / ESCALATED）；没有返回 null。 */
  private pendingPackageOf(runId: string): string | null {
    const open = this.store
      .decisionPackageListByRun(runId)
      .find((record) => record.status === 'PENDING' || record.status === 'ESCALATED');
    return open === undefined ? null : open.packageId;
  }
  /** 全局停止是否已激活：读存储里的开关，未落库按未激活。 */
  private globalStopActive(): boolean {
    return toGlobalStopState(this.store.globalStopGet()).active;
  }
  /** 把一条已认领的消息挂回队列：认领扣过一次 attempt，先释放退还它，再按原因码后移下次尝试时间。 */
  private parkOutbox(messageId: string, reason: string, now: Date): void {
    this.store.outboxRelease(messageId, reason);
    this.store.outboxPark(messageId, reason, new Date(now.getTime() + DECISION_PARK_MS).toISOString());
  }
  /** 全局停止挡下派发：该 Run 的 outbox 消息记 DEAD（last_error 逐字为原因码，解除时按它重新武装），
   *  写一条死信审计；没有排队消息时只审计。停止触发时已 QUEUED 的 Run 不走到这里：它们收口为
   *  UNKNOWN 并记 reason=GLOBAL_STOP；已启动的 RUNNING 只标记不终止。 */
  private deadLetterForGlobalStop(record: RunRecord, principal: Principal): void {
    const message = this.store.outboxForRun(record.runId);
    if (message !== undefined && message.state !== 'DEAD') {
      this.store.outboxDeadLetter(message.messageId, GLOBAL_STOP_DISPATCH_BLOCKED);
    }
    this.store.audit(principal.actorId, 'RUN_DISPATCH_DEAD_LETTERED', record.runId, {
      messageId: message?.messageId ?? null,
      code: GLOBAL_STOP_DISPATCH_BLOCKED,
      attempts: message?.attempts ?? 0,
    });
    metrics.counter('platform_outbox_dead', { code: GLOBAL_STOP_DISPATCH_BLOCKED });
    this.recordAutoDispositionFor(principal, {
      code: 'RUN_DISPATCH_BLOCKED_BY_GLOBAL_STOP',
      outcome: 'BLOCKED',
      objectId: record.runId,
      basis: [GLOBAL_STOP_DISPATCH_BLOCKED, `RUN:${record.runId}`],
      evidenceRefs: [`run:${record.runId}/dispatch`],
    });
  }
  /** 全局停止生效后收口在途 Run（AUT-09）：尚未开始的（QUEUED）按证据落 UNKNOWN + reason=GLOBAL_STOP，
   *  不伪造不存在的 CANCELLED 终态；已启动的（STARTING/RUNNING）只留一条停止请求审计，不静默改终态、
   *  不终止进程。逐条留审计，单条并发冲突不影响其余 Run。 */
  private settleInFlightRunsForGlobalStop(principal: Principal, epoch: number): { settled: number; marked: number } {
    let settled = 0;
    let rounds = 0;
    let drained = false;
    while (!drained && rounds < GLOBAL_STOP_SETTLE_MAX_ROUNDS) {
      const queued = this.store.runQuery({ state: 'QUEUED' }, null, GLOBAL_STOP_SETTLE_LIMIT).items;
      rounds++;
      for (const run of queued) {
        try {
          this.runs.apply(
            run.runId,
            { type: 'unknown', reason: GLOBAL_STOP_SETTLE_REASON },
            run.snapshot.revision,
            whichService(principal),
          );
        } catch {
          // 并发转移已归属他人：本条不收口，留给其监督者。
          continue;
        }
        this.store.audit(principal.actorId, 'RUN_SETTLED_BY_GLOBAL_STOP', run.runId, {
          previousState: run.snapshot.state,
          state: 'UNKNOWN',
          reason: GLOBAL_STOP_SETTLE_REASON,
          epoch,
        });
        settled++;
      }
      // 本轮取到的不足一页，说明队列已扫空；整页则可能还有，继续下一轮。
      drained = queued.length < GLOBAL_STOP_SETTLE_LIMIT;
    }
    if (!drained) {
      // 达轮次硬上限仍未扫空：留一条截断审计，不静默丢弃剩余 Run。
      this.store.audit(principal.actorId, GLOBAL_STOP_SETTLE_TRUNCATED, `epoch:${epoch}`, {
        settled,
        rounds,
        limit: GLOBAL_STOP_SETTLE_LIMIT,
        epoch,
      });
    }
    const started = [
      ...this.store.runQuery({ state: 'STARTING' }, null, GLOBAL_STOP_SETTLE_LIMIT).items,
      ...this.store.runQuery({ state: 'RUNNING' }, null, GLOBAL_STOP_SETTLE_LIMIT).items,
    ];
    let marked = 0;
    for (const run of started) {
      this.store.audit(principal.actorId, 'RUN_GLOBAL_STOP_MARKED', run.runId, {
        state: run.snapshot.state,
        launchId: run.snapshot.launchId ?? null,
        cancelRequested: run.snapshot.cancelRequested,
        epoch,
      });
      marked++;
    }
    return { settled, marked };
  }
  /** 自动处置点统一留痕：把一次系统自行决定的处置写成 AUTO_DISPOSITION 自治审计。
   *  只记录、不改变处置判定；默认记录失败记一条操作审计后继续（error 固定为合法码
   *  AUTO_DISPOSITION_RECORD_FAILED，保留业务 code，不写底层错误原文或不可信 code；审计本身
   *  失败仍向上抛，不吞）。
   *  strict 仅供 AC 已提交后的批次路径：失败抛固定稳定码（不泄露底层错误，也不在此重复审计），
   *  由调用方累计脱敏计数并在批尾统一抛出。 */
  private recordAutoDispositionFor(
    principal: Principal,
    input: {
      code: AutoDispositionCode;
      outcome: AutoDispositionOutcome;
      objectId: string;
      objectVersion?: string;
      basis: string[];
      evidenceRefs?: string[];
    },
    strict = false,
  ): void {
    try {
      recordAutoDisposition(
        createAutonomyAuditPorts(this.store),
        {
          code: input.code,
          outcome: input.outcome,
          object: { kind: 'run', id: input.objectId, version: input.objectVersion ?? '1' },
          basis: input.basis,
          ...(input.evidenceRefs !== undefined ? { evidenceRefs: input.evidenceRefs } : {}),
        },
        { tenantId: principal.orgId ?? 'default', actor: principal.actorId },
      );
    } catch {
      if (strict) throw new PlatformError('AUTO_DISPOSITION_RECORD_FAILED', 'AUTO_DISPOSITION_RECORD_FAILED');
      // 固定合法错误码：保留业务 code；审计失败照常上抛，不吞。
      this.store.audit(principal.actorId, 'AUTO_DISPOSITION_RECORD_FAILED', input.objectId, {
        code: input.code,
        error: 'AUTO_DISPOSITION_RECORD_FAILED',
      });
    }
  }
  /** 写入一份决策策略：document 必须能被 runtime 的 parseDecisionPolicy 解析（否则
   *  DECISION_POLICY_INVALID）；同 scope（scenario 范围还要同 scenarioId）已有 active 且其
   *  version ≥ 新 version 时抛 DECISION_POLICY_VERSION_STALE。policyId/status/createdBy/createdAt
   *  由服务端补齐，不接受请求体指派。 */
  putDecisionPolicy(draft: DecisionPolicyDraft, principal: Principal): DecisionPolicyRecord {
    this.policy.authorize(principal, 'app.approve');
    try {
      parseDecisionPolicy(JSON.parse(draft.document));
    } catch (error) {
      throw new PlatformError('DECISION_POLICY_INVALID', error instanceof Error ? error.message : 'document');
    }
    const active = this.store.decisionPolicyGetActive(draft.scope, draft.scenarioId);
    if (active && active.version >= draft.version) {
      throw new PlatformError('DECISION_POLICY_VERSION_STALE', `${active.policyId} v${active.version}>=v${draft.version}`);
    }
    const record: DecisionPolicyRecord = {
      policyId: `policy-${randomUUID()}`,
      scope: draft.scope,
      version: draft.version,
      status: 'active',
      document: draft.document,
      createdBy: principal.actorId,
      createdAt: new Date().toISOString(),
      ...(draft.scenarioId !== undefined ? { scenarioId: draft.scenarioId } : {}),
    };
    this.store.decisionPolicyPut(record);
    // AUT-01：策略变更必须留审计（谁、改了哪个 scope/scenario、哪一版），与写入同一调用点。
    this.store.audit(principal.actorId, 'DECISION_POLICY_PUT', record.policyId, {
      scope: record.scope,
      scenarioId: record.scenarioId ?? null,
      version: record.version,
      status: record.status,
    });
    return record;
  }
  /** AUT-05：写一条决策策略规则（decision_policy 表，场景 × 角色 × 动作 → 档位）。规则与阈值
   *  只能由具名管理员修改：先过 assertAutonomyPolicyAdmin（名单/角色口径，拒绝零写入），再
   *  走 decisionPolicyRulePut 的封闭校验（DECISION_POLICY_INVALID）；写后留审计（谁改了
   *  哪条规则到哪一档哪一版）。 */
  putDecisionPolicyRule(record: DecisionPolicyRule, principal: Principal): DecisionPolicyRule {
    assertAutonomyPolicyAdmin(principal, this.autonomyAdminActors);
    decisionPolicyRulePut(this.store.db, record);
    this.store.audit(principal.actorId, 'DECISION_POLICY_RULE_PUT', record.policyId, {
      scenarioId: record.scenarioId,
      roleId: record.roleId,
      action: record.action,
      level: record.level,
      version: record.version,
      effectiveFrom: record.effectiveFrom,
    });
    return record;
  }
  /** 列出现行决策策略：global active 加场景注册表内各场景的 active；没有则 items 为空。 */
  listDecisionPolicies(principal: Principal): { items: DecisionPolicyRecord[] } {
    this.policy.authorize(principal, 'app.approve');
    const scenarioIds = this.scenarioRegistry.list().map((scenario) => scenario.id);
    return {
      items: [this.store.decisionPolicyGetActive('global'),
        ...scenarioIds.map((scenarioId) => this.store.decisionPolicyGetActive('scenario', scenarioId)),
      ].filter((item): item is DecisionPolicyRecord => item !== undefined),
    };
  }
  /** SCN-02/04：场景目录读取面——读库内现役目录（store 初始化已把内置五场景幂等 seed 落库）。 */
  listScenarioCatalog(principal: Principal): { items: ScenarioCatalogRow[] } {
    this.policy.authorize(principal, 'app.read');
    return { items: scenarioCatalogListActive(this.store.db) };
  }
  /** SCN-04：库内目录上的场景匹配——声明优先、应用 × 工件次之、都匹配不上落应用默认队形并带标注。 */
  matchScenario(
    criteria: { appId: string; inputArtifactTypes: readonly string[]; declaredScenarioId?: string; appDefaultScenarioId?: string },
    principal: Principal,
  ): ScenarioCatalogMatch {
    this.policy.authorize(principal, 'app.read');
    return matchScenarioInCatalog(scenarioCatalogListActive(this.store.db), criteria);
  }
  /** SCN-02/03：读一份队形声明（队形 × 场景取最高版本）；不存在返回 undefined。只读。 */
  getFormationDeclaration(
    formationId: FormationId,
    scenarioId: string,
    principal: Principal,
  ): FormationDeclarationRow | undefined {
    this.policy.authorize(principal, 'app.read');
    return formationDeclarationGet(this.store.db, formationId, scenarioId);
  }
  /** SCN-03：写一份队形声明——队形 ID 必须在七种队形内且与声明自洽，声明格式走封闭校验
   *  （FORMATION_DECLARATION_INVALID，拒绝零写入）；写后留审计（哪个队形哪个场景哪一版）。 */
  putFormationDeclaration(
    record: { formationId: FormationId; scenarioId: string; version: number; declaration: unknown; coauthorStructure?: CoauthorDeclaration },
    principal: Principal,
  ): FormationDeclarationRow {
    this.policy.authorize(principal, 'app.approve');
    const format = formationFormatOf(record.formationId);
    const declaredId = (record.declaration as { formationId?: unknown } | null)?.formationId;
    if (format === undefined || declaredId !== record.formationId) {
      throw new PlatformError('FORMATION_DECLARATION_INVALID', `formationId: ${String(record.formationId)}`);
    }
    const createdAt = new Date().toISOString();
    formationDeclarationPut(this.store.db, { ...record, createdAt });
    this.store.audit(principal.actorId, 'FORMATION_DECLARATION_PUT', `${record.formationId}:${record.scenarioId}`, {
      formationId: record.formationId,
      scenarioId: record.scenarioId,
      version: record.version,
    });
    return formationDeclarationGet(this.store.db, record.formationId, record.scenarioId)!;
  }
  /** WP-13 部署接缝：注入决定包路由来源（岗位目录 ∩ 项目成员）；未注入时路由为空，
   *  内核按 NO_QUALIFIED_ROUTE 如实拒绝开包，不伪造处理人。 */
  setDecisionRouting(routing: ((context: RoutingSourceContext) => RoutingInput) | null): void {
    this.decisionRouting = routing ?? undefined;
  }
  /** QCP-03 部署接缝：装配期一次性注入候选修订来源；未注入时收口跳过绑定修订校验。 */
  setCandidateProvenanceStore(
    store: { revisionsForRun(runId: string): Readonly<Record<string, string>> } | null,
  ): void {
    this.candidateRevisionsForRun = store ? (runId) => store.revisionsForRun(runId) : undefined;
  }
  /** 底层 SQLite 句柄（只读暴露）：供模块级 store 在此连接上挂接，不在服务之外写库。 */
  get database(): PgConnection {
    return this.store.db;
  }
  /** 决定包分页查询：鉴权、窗口校验与视图转换都在服务模块内。 */
  listDecisionPackages(query: DecisionPackageQuery, principal: Principal) {
    return this.decisionPackages.list(query, principal);
  }
  /** 我的待办：按主体 actorId 比对处理人。 */
  decisionTodo(principal: Principal, limit: number, offset: number) {
    return this.decisionPackages.todo(principal, limit, offset);
  }
  /** 单个决定包视图。 */
  getDecisionPackage(packageId: string, principal: Principal) {
    return this.decisionPackages.get(packageId, principal);
  }
  /** 开包：主体作决定人，处理人未指定时取开包主体。 */
  openDecisionPackage(input: OpenDecisionPackageInput, principal: Principal) {
    return this.decisionPackages.open(input, principal);
  }
  /** 裁决：成功后由服务模块的回写钩子接管后续动作。 */
  decideDecisionPackage(packageId: string, request: DecideRequest, principal: Principal) {
    return this.decisionPackages.decide(packageId, request, principal);
  }
  /** 撤回。 */
  withdrawDecisionPackage(packageId: string, request: WithdrawRequest, principal: Principal) {
    return this.decisionPackages.withdraw(packageId, request, principal);
  }
  /** 人工改派。FAL-08：改派后旧放行依据失效，按 REASSIGNED 写失效行与操作审计。 */
  reassignDecisionPackage(packageId: string, request: ReassignRequest, principal: Principal) {
    const before = this.store.decisionPackageGet(packageId);
    const result = this.decisionPackages.reassign(packageId, request, principal);
    if (before?.runId) {
      try {
        onBasisInvalidated(this.basisInvalidationPorts(), {
          runId: before.runId,
          action: 'run.create',
          event: 'REASSIGNED',
          actor: principal.actorId,
          at: new Date().toISOString(),
          correlationId: packageId,
          tenantId: principal.orgId ?? 'default',
        });
      } catch {
        // 没有可失效的放行依据（或写入失败）不推翻已发生的改派。
      }
    }
    return result;
  }
  /** FAL-08：来源新版 / 显式替换 / 改范围 / 强制失效落成放行依据失效行与操作审计；
   *  取消与改派分别由 cancelRun / reassignDecisionPackage 触发同一回写。 */
  invalidateRunBasis(
    runId: string,
    input: {
      event: BasisInvalidationEvent;
      action?: string;
      sourceRevision?: number;
      targetWorkId?: string;
      generation?: number;
      effectiveSequence?: number;
      correlationId?: string;
    },
    principal: Principal,
  ) {
    // C-32：失效写入是治理写动作——不再凭 run.read（读权限可写）放行；按对账写动作授权，
    // 并对 event/action 白名单校验（路由把 body 直接强转传入，运行时形状必须在此收口）。
    this.policy.authorize(principal, 'run.reconcile');
    if (typeof input.event !== 'string' || !(input.event in BASIS_INVALIDATION_AUDIT)) {
      throw new PlatformError('DECISION_INVALIDATION_EVENT_UNKNOWN', String(input.event));
    }
    const action = input.action ?? 'run.create';
    if (action !== 'run.create') {
      throw new PlatformError('REQUEST_JSON_INVALID', `action: ${String(action)}`);
    }
    this.getRun(runId, principal);
    return onBasisInvalidated(this.basisInvalidationPorts(), {
      runId,
      action,
      event: input.event,
      actor: principal.actorId,
      at: new Date().toISOString(),
      ...(input.sourceRevision !== undefined ? { sourceRevision: input.sourceRevision } : {}),
      ...(input.targetWorkId !== undefined ? { targetWorkId: input.targetWorkId } : {}),
      ...(input.generation !== undefined ? { generation: input.generation } : {}),
      ...(input.effectiveSequence !== undefined ? { effectiveSequence: input.effectiveSequence } : {}),
      ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
      tenantId: principal.orgId ?? 'default',
    });
  }
  /** FAL-08 端口：失效行仍写 decision_audit（经 signature-invalidation），操作审计走脱敏口。 */
  private basisInvalidationPorts() {
    const kernelEvent: Readonly<Record<BasisInvalidationEvent,
      'CANCELLED' | 'REASSIGNED' | 'SOURCE_NEW_VERSION' | 'EXPLICIT_REPLACEMENT' | 'FORCED'>> = {
      CANCELLED: 'CANCELLED',
      REASSIGNED: 'REASSIGNED',
      SOURCE_NEW_VERSION: 'SOURCE_NEW_VERSION',
      EXPLICIT_REPLACE: 'EXPLICIT_REPLACEMENT',
      SCOPE_CHANGE: 'EXPLICIT_REPLACEMENT',
      FORCE_INVALIDATE: 'FORCED',
    };
    return {
      invalidateBasis: (row: {
        runId: string;
        action: string;
        event: BasisInvalidationEvent;
        sourceRevision?: number;
        targetWorkId?: string;
        generation?: number;
        effectiveSequence?: number;
        actor: string;
        at: string;
        correlationId?: string;
      }) => invalidateDecisionBasis(this.store.db, { ...row, event: kernelEvent[row.event] }),
      audit: (actor: string, action: string, target: string, details: unknown) =>
        this.auditWithRedaction(actor, action, target, details),
    };
  }
  /** 到期推进：调度拍调用，按 now 推一批并回调到期包。 */
  advanceDecisionExpiry(principal: Principal) {
    return this.decisionPackages.advanceDue(principal);
  }
  /** 全局停止当前状态（只读）。 */
  globalStopView(principal: Principal) {
    return this.globalStops.view(principal);
  }
  /** 触发全局停止；已激活由内核抛 GLOBAL_STOP_ALREADY_ACTIVE。生效后收口在途 Run（AUT-09）。 */
  triggerGlobalStop(request: GlobalStopTriggerRequest, principal: Principal) {
    const result = this.globalStops.trigger(request, principal);
    // 只在本次真的从「未激活」变「激活」时收口：重复触发由内核拒绝，不会走到这里。
    this.settleInFlightRunsForGlobalStop(principal, result.state.epoch);
    return result;
  }
  /** 解除全局停止：第二确认人必填，成功后重启受阻派发。 */
  releaseGlobalStop(request: GlobalStopReleaseRequest, principal: Principal) {
    return this.globalStops.release(request, principal);
  }
  /** A run may only start on a release whose exact digest has an active, unexpired approval. */
  private requireApproval(app: AppRecord): void {
    if (!this.requireReleaseApproval) return;
    const approval = this.store.approvalGet(app.appId, app.appVersion);
    if (!approval || approval.state !== 'ACTIVE') {
      throw new PlatformError('APP_RELEASE_NOT_APPROVED', `${app.appId}@${app.appVersion}`);
    }
    if (approval.releaseDigest !== app.releaseDigest) {
      throw new PlatformError('APP_APPROVAL_DIGEST_MISMATCH', `${app.appId}@${app.appVersion}`);
    }
    if (approval.expiresAt && Date.parse(approval.expiresAt) <= Date.now()) {
      throw new PlatformError('APP_RELEASE_APPROVAL_EXPIRED', `${app.appId}@${app.appVersion}`);
    }
  }

  // ── Model approvals (E2-4) ─────────────────────────────────────────────────
  /** Grant a model approval bound to an exact catalog selection. A selectionId that is not in the
   *  registered catalog cannot be approved: approving "whatever resolves later" would silently
   *  approve a route nobody registered. Lifecycle mirrors release approvals. */
  approveModel(
    draft: { selectionId: string; evidence?: string; expiresAt?: string },
    principal: Principal,
  ): ModelApprovalRecord {
    this.policy.authorize(principal, 'model.approve', { modelSelectionId: draft?.selectionId });
    const selectionId = typeof draft?.selectionId === 'string' ? draft.selectionId.trim() : '';
    if (!selectionId || selectionId.length > 128) throw new PlatformError('MODEL_APPROVAL_INVALID', 'selectionId');
    // P0-1：模型审批人同样取自已验证 Principal，不接受请求体 approvedBy。
    const approvedBy = principal.actorId;
    if (!approvedBy || approvedBy.length > 200) throw new PlatformError('MODEL_APPROVAL_INVALID', 'approvedBy');
    for (const key of ['evidence'] as const) {
      const value = draft[key];
      if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 2000)) {
        throw new PlatformError('MODEL_APPROVAL_INVALID', key);
      }
    }
    if (draft.expiresAt !== undefined && (typeof draft.expiresAt !== 'string' || Number.isNaN(Date.parse(draft.expiresAt)))) {
      throw new PlatformError('MODEL_APPROVAL_INVALID', 'expiresAt');
    }
    const catalog = this.store.modelCatalogGet();
    if (!catalog) throw new PlatformError('MODEL_CATALOG_UNAVAILABLE', selectionId);
    const entry = catalog.entries.find((candidate) => candidate.selectionId === selectionId);
    if (!entry) throw new PlatformError('MODEL_APPROVAL_SELECTION_UNKNOWN', selectionId);
    const existing = this.store.modelApprovalGet(selectionId);
    const now = new Date().toISOString();
    const record: ModelApprovalRecord = {
      ...(this.productionHealthMaxAgeMs === undefined ? {} : { catalogDigest: catalog.catalogDigest }),
      approvalId: existing?.approvalId ?? `model-approval-${randomUUID()}`,
      selectionId,
      state: 'ACTIVE',
      approvedBy,
      approvedAt: now,
      ...(draft.evidence !== undefined ? { evidence: draft.evidence } : {}),
      ...(draft.expiresAt !== undefined ? { expiresAt: draft.expiresAt } : {}),
      revision: (existing?.revision ?? 0) + 1,
    };
    this.store.transaction(() => {
      this.store.modelApprovalPut(record);
      this.store.audit(principal.actorId, 'MODEL_APPROVAL_GRANTED', selectionId, {
        approvalId: record.approvalId,
        approvedBy,
        ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      });
    });
    return record;
  }
  revokeModelApproval(selectionId: string, reason: string, principal: Principal): ModelApprovalRecord {
    this.policy.authorize(principal, 'model.approve', { modelSelectionId: selectionId });
    const record = this.store.modelApprovalGet(selectionId);
    if (!record) throw new PlatformError('MODEL_APPROVAL_NOT_FOUND', selectionId);
    if (record.state === 'REVOKED') return record;
    const trimmed = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmed || trimmed.length > 2000) throw new PlatformError('MODEL_APPROVAL_INVALID', 'reason');
    const now = new Date().toISOString();
    const next: ModelApprovalRecord = {
      ...record,
      state: 'REVOKED',
      revokedAt: now,
      revokeReason: trimmed,
      revision: record.revision + 1,
    };
    this.store.transaction(() => {
      this.store.modelApprovalPut(next);
      this.store.audit(principal.actorId, 'MODEL_APPROVAL_REVOKED', selectionId, {
        approvalId: record.approvalId,
        reason: trimmed,
      });
    });
    return next;
  }
  modelApproval(selectionId: string, principal: Principal): ModelApprovalRecord | null {
    this.policy.authorize(principal, 'model.read', { modelSelectionId: selectionId });
    return this.store.modelApprovalGet(selectionId) ?? null;
  }
  listModelApprovals(principal: Principal): ModelApprovalRecord[] {
    this.policy.authorize(principal, 'model.read');
    return this.store.modelApprovalList();
  }
  /** 模型使用时核对现行审批。生产强制绑定当前目录，兼容模式由部署选用。 */
  private requireModelApprovalFor(selectionId: string, catalog: ModelCatalogRecord): void {
    if (!this.requireModelApproval) return;
    const state = approvalForUse(this.store.modelApprovalGet(selectionId), selectionId, catalog.catalogDigest,
      this.productionHealthMaxAgeMs !== undefined, Date.now());
    if (state === 'required') throw new PlatformError('MODEL_APPROVAL_REQUIRED', selectionId);
    if (state === 'expired') throw new PlatformError('MODEL_APPROVAL_EXPIRED', selectionId);
  }

  // ── Per-project run quotas (E2-3) ──────────────────────────────────────────
  /** Config-driven budget enforcement. A refused run is refused BEFORE any launch happens, and
   *  the error names the quota — the caller can budget from the message. Runs not bound to a
   *  Work have no project and are not counted; quotaFacts() states that openly. */
  private requireProjectQuota(projectId: string): void {
    if (this.quotaMaxConcurrentRunsPerProject > 0 &&
        this.store.activeRunCountForProject(projectId) >= this.quotaMaxConcurrentRunsPerProject) {
      throw new PlatformError(
        'RUN_QUOTA_CONCURRENCY_EXCEEDED',
        `project ${projectId} 已有 ${this.quotaMaxConcurrentRunsPerProject} 个进行中的运行`,
      );
    }
    if (this.quotaMaxRunsPerDayPerProject > 0) {
      const day = new Date().toISOString().slice(0, 10);
      const used = this.store.runCountForProjectDay(projectId, day);
      if (used >= this.quotaMaxRunsPerDayPerProject) {
        throw new PlatformError(
          'RUN_QUOTA_DAILY_EXCEEDED',
          `project ${projectId} 今日（${day} UTC）已创建 ${used}/${this.quotaMaxRunsPerDayPerProject} 个运行`,
        );
      }
    }
  }
  /** What the quota mechanism enforces right now — including the honest "runs without a Work
   *  are not counted" boundary and the fact that a failed run still consumed its day. */
  quotaFacts(principal: Principal) {
    this.policy.authorize(principal, 'metrics.read');
    return {
      maxConcurrentRunsPerProject: this.quotaMaxConcurrentRunsPerProject,
      maxRunsPerDayPerProject: this.quotaMaxRunsPerDayPerProject,
      scope: {
        counted: 'runs bound to a Work (by the Work project)',
        notCounted: ['runs without a Work', 'runs outside the UTC day window'],
      } as const,
      dayBoundary: 'UTC day of run creation',
    };
  }

  /**
   * Ordinary default rollback (W2/R6): switch the per-app default release pointer back to
   * another ACTIVE (and, when enforced, approved) release. Only the routing of new Work
   * changes — this never revokes the source version, never rewrites history and never touches
   * in-flight runs, and it deliberately does not share a write action with security
   * revocation ('app.default.set' here; 'app.revoke' stays with revokeApp alone). A revoked
   * version can therefore never re-enter the default route. The pointer carries a monotonic
   * revision; when the caller passes expectedRevision it must still match, so two concurrent
   * rollbacks cannot silently overwrite each other.
   */
  rollbackRelease(
    appId: string,
    fromVersion: string,
    toVersion: string,
    reason: string,
    principal: Principal,
    opts: { expectedRevision?: number | null } = {},
  ): { previous: AppDefaultReleaseRecord; current: AppDefaultReleaseRecord; target: AppRecord } {
    this.policy.authorize(principal, 'app.default.set', { appId });
    if (fromVersion === toVersion) throw new PlatformError('APP_ROLLBACK_INVALID', 'same version');
    const trimmed = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmed || trimmed.length > 2000) throw new PlatformError('APP_ROLLBACK_INVALID', 'reason');
    const target = this.registry.get(appId, toVersion);
    if (target.state !== 'ACTIVE') throw new PlatformError('APP_RELEASE_NOT_ACTIVE', `${appId}@${toVersion}`);
    this.requireApproval(target);
    return this.store.transaction(() => {
      const pointer = this.store.defaultReleaseGet(appId);
      if (!pointer) throw new PlatformError('APP_DEFAULT_RELEASE_MISSING', appId);
      const expected = opts.expectedRevision === undefined ? pointer.revision : opts.expectedRevision;
      if (pointer.appVersion !== fromVersion || pointer.revision !== expected) {
        throw new PlatformError('APP_DEFAULT_REVISION_STALE', `${appId} 当前默认指向 ${pointer.appVersion}@${pointer.revision}`);
      }
      const current = this.store.defaultReleaseSet(
        appId,
        target.appVersion,
        target.releaseDigest,
        principal.actorId,
        new Date().toISOString(),
        pointer.revision,
      );
      if (!current) throw new PlatformError('APP_DEFAULT_REVISION_STALE', appId);
      this.store.audit(principal.actorId, 'APP_DEFAULT_RELEASE_ROLLED_BACK', `${appId}@${fromVersion}`, {
        toVersion,
        fromDigest: pointer.releaseDigest,
        targetDigest: target.releaseDigest,
        reason: trimmed,
      });
      return { previous: pointer, current, target };
    });
  }

  // ── Delivery reviews ───────────────────────────────────────────────────────
  private get clinicalReview(): ClinicalReviewGate {
    return new ClinicalReviewGate(this.store, this.policy, this.knowledgeScope, this.sealRoot);
  }
  /** 在查询第一条业务记录之前绑定认证机构。远程查询前后各用一段短事务。 */
  private inReviewScope<T>(principal: Principal, action: () => T): T {
    if (!this.clinicalReview.managed) return action();
    if (principal.kind !== 'operator' || !principal.orgId?.trim() || !principal.region?.trim()) {
      throw new AuthorizationError('RUN_REVIEW_ACCESS_DENIED');
    }
    return runInTenantTransaction(this.store, principal.orgId, action);
  }
  /** 只记录从库里解析出的目标和错误码。拒绝审计在失败事务退出后写入，避免随业务变更回滚。 */
  private reviewOperation<T>(
    principal: Principal,
    operation: 'RUN_REVIEW_REQUEST' | 'RUN_REVIEW_DECISION' | 'DELIVERY_PACKAGE_SEAL' | 'DELIVERY_PACKAGE_SEND' | 'DELIVERY_PACKAGE_DOWNLOAD',
    command: (bind: (row: { runId: string }) => void) => T,
  ): T {
    let runId: string | undefined;
    try {
      return this.inReviewScope(principal, () => command(row => { runId = row.runId; }));
    } catch (error) {
      if (runId && (error instanceof AuthorizationError || error instanceof PlatformError)) {
        if (error.code === 'APP_RELEASE_BANNED') {
          this.store.audit(principal.actorId, 'RELEASE_EMERGENCY_BAN_BLOCKED', runId, {
            requestKind: operation === 'DELIVERY_PACKAGE_DOWNLOAD' ? 'download' : 'release',
          });
        } else if (this.clinicalReview.managed) {
          this.store.audit(principal.actorId, operation + '_DENIED', runId, { code: error.code });
        }
      }
      throw error;
    }
  }
  /** 只复核已成功且封存的产物。后续纠正改变了受管请求的依据时，保留旧记录并明确替代。 */
  requestReview(runId: string, principal: Principal, note?: string): ReviewRecord {
    if (note !== undefined && (typeof note !== 'string' || note.length > 4000)) {
      throw new PlatformError('RUN_REVIEW_INVALID', 'note');
    }
    return this.reviewOperation(principal, 'RUN_REVIEW_REQUEST', bind => this.store.transaction(() => {
      lockReviewRun(this.store, runId);
      const run = this.runs.get(runId);
      bind(run);
      this.authorizeRunScope(principal, 'run.review.request', run);
      const gate = this.clinicalReview;
      const now = new Date().toISOString();
      const target = gate.target(run, principal, now);
      const pending = this.store.openReviewForRun(runId);
      if (pending) {
        if (gate.blocksReplacement(pending, target)) throw new PlatformError('RUN_REVIEW_EXISTS', runId);
        if (!this.store.reviewUpdate({
          ...pending, state: 'SUPERSEDED', updatedAt: now, revision: pending.revision + 1,
        }, pending.revision)) throw new PlatformError('RUN_REVIEW_REVISION_STALE');
        this.store.audit(principal.actorId, 'RUN_REVIEW_SUPERSEDED', runId, { reviewId: pending.reviewId });
      }
      const trimmed = note?.trim() || undefined;
      const record: ReviewRecord = {
        reviewId: randomUUID(), runId, state: 'REQUESTED', requestedBy: principal.actorId, ...target,
        ...(trimmed ? { note: trimmed } : {}),
        revision: 1, createdAt: now, updatedAt: now,
      };
      this.store.reviewInsert(record);
      this.store.audit(principal.actorId, 'RUN_REVIEW_REQUESTED', runId, {
        reviewId: record.reviewId, manifestDigest: target.deliverable.manifestDigest,
        ...(target.clinical ? { clinical: target.clinical } : {}),
        artifacts: target.deliverable.manifest.artifacts.map(({ name, digest }) => ({ name, digest })),
        note: process.env.NODE_ENV === 'production' || gate.managed ? null : trimmed ?? null,
      });
      return record;
    }));
  }
  /** Approve or reject an open review. The decision binds the request's target manifest digest
   *  and the review revision (R5): the server re-checks current authorization, the exact target
   *  and the pending state, so a decision against a different manifest or a stale revision never
   *  takes effect, and only one concurrent decision ever wins. A decision never rewrites an
   *  earlier one. Legacy reviews bound only to the run keep deciding on revision alone — they
   *  bind no manifest and accept no digest. */
  recordReviewDecision(
    reviewId: string,
    decision: 'APPROVED' | 'REJECTED',
    note: string | undefined,
    expectedRevision: number,
    expectedManifestDigest: string | undefined,
    principal: Principal,
  ): ReviewRecord {
    if (decision !== 'APPROVED' && decision !== 'REJECTED') {
      throw new PlatformError('RUN_REVIEW_INVALID', 'decision');
    }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new PlatformError('RUN_REVIEW_INVALID', 'expectedRevision');
    }
    return this.reviewOperation(principal, 'RUN_REVIEW_DECISION', bind => this.store.transaction(() => {
      const original = this.store.reviewGet(reviewId);
      if (!original) throw new PlatformError('RUN_REVIEW_NOT_FOUND', reviewId);
      lockReviewRun(this.store, original.runId);
      const record = this.store.reviewGet(reviewId);
      if (!record || record.runId !== original.runId || record.reviewId !== reviewId) {
        throw new PlatformError('RUN_REVIEW_NOT_FOUND');
      }
      const run = this.runs.get(record.runId);
      bind(run);
      this.authorizeRunScope(principal, 'run.review', run);
      if (record.deliverable) {
        if (typeof expectedManifestDigest !== 'string' || !expectedManifestDigest) {
          throw new PlatformError('RUN_REVIEW_TARGET_REQUIRED');
        }
        if (expectedManifestDigest !== record.deliverable.manifestDigest) throw new PlatformError('RUN_REVIEW_TARGET_MISMATCH');
      } else if (expectedManifestDigest !== undefined) {
        throw new PlatformError('RUN_REVIEW_TARGET_INVALID', 'run-only review');
      }
      if (record.state !== 'REQUESTED') throw new PlatformError('RUN_REVIEW_NOT_OPEN', record.state);
      if (record.revision !== expectedRevision) throw new PlatformError('RUN_REVIEW_REVISION_STALE');
      const trimmed = typeof note === 'string' ? note.trim() : '';
      if (trimmed.length > 4000 || (note !== undefined && typeof note !== 'string')) {
        throw new PlatformError('RUN_REVIEW_INVALID', 'note');
      }
      if (decision === 'REJECTED' && !trimmed) throw new PlatformError('RUN_REVIEW_INVALID', 'rejection reason required');
      const gate = this.clinicalReview;
      const next: ReviewRecord = {
        ...record, ...gate.decide(run, record, principal),
        state: decision, reviewer: principal.actorId,
        ...(trimmed ? { note: trimmed } : {}),
        revision: record.revision + 1, updatedAt: new Date().toISOString(),
      };
      if (!this.store.reviewUpdate(next, expectedRevision)) throw new PlatformError('RUN_REVIEW_REVISION_STALE');
      this.store.audit(principal.actorId, `RUN_REVIEW_${decision}`, record.runId, {
        reviewId, manifestDigest: record.deliverable?.manifestDigest ?? null,
        ...(next.clinical ? { clinical: next.clinical } : {}),
        note: process.env.NODE_ENV === 'production' || gate.managed ? null : trimmed || null,
      });
      this.captureReviewDecision(run, next);
      return next;
    }));
  }
  reviewsForRun(runId: string, principal: Principal): ReviewRecord[] {
    return this.inReviewScope(principal, () => {
      this.getRun(runId, principal);
      return this.store.reviewsForRun(runId);
    });
  }

  // ── Delivery packages (E1-3) ───────────────────────────────────────────────
  /** Seal one SUCCEEDED run's deliverables into an immutable package. DVP sealing requires
   *  approval of the exact artifact manifest by an authorized operator. Other applications
   *  freeze the matching review state at seal time. */
  sealDeliveryPackage(
    workId: string,
    draft: { runId: string; note?: string },
    principal: Principal,
  ): DeliveryPackageRecord {
    return this.reviewOperation(principal, 'DELIVERY_PACKAGE_SEAL', bind => this.store.transaction(() =>
      this.sealReviewedPackage(workId, draft, principal, bind)));
  }
  private assertDeliveryMembership(work: WorkRecord): void {
    // IDN-03：交付封包按企业成员状态拦截——最新队形因发起人撤权被封存（STOPPED）且该发起人
    // 仍未重新授权、或 Work 创建人当前已撤权，都拒绝。重新授权后本方法放行，队形保持 STOPPED
    // 不自动恢复（恢复需显式重建队形）。
    const revokedNow = (subjectId: string | undefined): boolean =>
      !!subjectId && this.membershipChannel !== undefined
      && !isMembershipActive(this.membershipChannel, {
        projectId: work.projectId, subjectId, now: Date.now(),
      });
    const latestFormation = this.store.formationLatestByWork(work.workId);
    if (latestFormation !== undefined && latestFormation.formation.state === 'STOPPED'
      && revokedNow(latestFormation.formation.initiatedBy)) {
      throw new PlatformError('ACCESS_REVOKED', work.workId);
    }
    if (revokedNow(work.createdBy)) {
      throw new PlatformError('ACCESS_REVOKED', work.workId);
    }
  }
  private verifyPackageReview(pkg: DeliveryPackageRecord, run: RunRecord): void {
    this.assertDeliveryMembership(this.works.get(pkg.workId));
    this.clinicalReview.assertPackage(pkg, run);
  }
  private sealReviewedPackage(
    workId: string, draft: { runId: string; note?: string }, principal: Principal, bind: (run: RunRecord) => void,
  ): DeliveryPackageRecord {
    const work = this.works.get(workId);
    this.policy.authorize(principal, 'work.delivery', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    this.assertDeliveryMembership(work);
    if (work.state !== 'ACTIVE') throw new PlatformError('WORK_ARCHIVED', workId);
    if (!draft || typeof draft.runId !== 'string' || !draft.runId) {
      throw new PlatformError('DELIVERY_PACKAGE_INVALID', 'runId');
    }
    const note = typeof draft.note === 'string' ? draft.note.trim() : '';
    if (note.length > 4000) throw new PlatformError('DELIVERY_PACKAGE_INVALID', 'note');
    lockReviewRun(this.store, draft.runId);
    const run = this.runs.get(draft.runId);
    if ((run.workId ?? undefined) !== workId) throw new PlatformError('DELIVERY_PACKAGE_INVALID', 'run is not on this Work');
    bind(run);
    if (run.snapshot.state !== 'SUCCEEDED') throw new PlatformError('DELIVERY_PACKAGE_NOT_SUCCEEDED', run.snapshot.state);
    // REL-05：紧急封禁阻断放行（release）——命中即拒绝封存新交付包，冻结引用写审计。
    if (this.emergencyBans.blocked(run.appId, run.appVersion, 'release')) {
      throw new PlatformError('APP_RELEASE_BANNED', `${run.appId}@${run.appVersion}`);
    }
    const artifacts = this.store.artifacts(run.runId).map((artifact) => ({
      name: artifact.name, digest: artifact.digest, bytes: artifact.bytes,
    }));
    if (artifacts.length === 0) throw new PlatformError('DELIVERY_PACKAGE_INVALID', 'the run has no sealed artifacts to deliver');
    // R5: the package snapshots only reviews bound to these exact artifacts — a review of a
    // different manifest (another run, another batch) or a legacy run-only review never becomes
    // this package's fact. The digest excludes review state, so snapshot and decision cannot cycle.
    const deliverableDigest = reviewDeliverableDigest({ runId: run.runId, artifacts });
    const gate = this.clinicalReview;
    const newest = gate.required(run) ? gate.approval(run).review : this.store.reviewsForRun(run.runId)
      .filter(review => review.deliverable?.manifestDigest === deliverableDigest).at(-1);
    if (gate.required(run) && (!newest || newest.deliverable?.manifestDigest !== deliverableDigest)) {
      throw new PlatformError('DELIVERY_PACKAGE_APPROVAL_REQUIRED', '须由独立审核人批准当前版本');
    }
    const now = new Date().toISOString();
    const packageId = randomUUID();
    const manifest = {
      runId: run.runId,
      appId: run.appId,
      appVersion: run.appVersion,
      artifacts,
      review: newest ? { reviewId: newest.reviewId, state: newest.state, updatedAt: newest.updatedAt } : null,
    };
    // DLV-01：同名交付（工件名集合相同）再次封存即产生新版本并替代仍存活的旧包；
    // 旧包迁 SUPERSEDED 保留历史与下载能力，新包带 version 与 supersedes 记录。
    const sealPlan = planSeal(this.deliveryPackages.history(workId), manifest, {
      packageId,
      now,
      actor: principal.actorId,
    });
    const record: DeliveryPackageRecord = {
      packageId,
      workId,
      runId: run.runId,
      appId: run.appId,
      state: 'SEALED',
      manifest,
      packageDigest: '',
      version: sealPlan.version,
      ...(note ? { note } : {}),
      sealedBy: principal.actorId,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    record.packageDigest = deliveryPackageDigest(record);
    return this.deliveryPackages.appendVersioned(record, sealPlan, principal.actorId);
  }
  /** DLV-01：单个交付包的下载判定——独立下载授权（delivery.read）通过后，按内核规则拒绝已撤回
   *  或未被替代的非法下载，并标注该包是否为被替代的历史版本（历史版本仍可下载）。
   *  REL-05：紧急封禁先于下载判定——命中封禁（read/dispatch/release/download 同一阻断面）即拒绝
   *  下载，版本取封存清单的 appVersion，冻结引用写 RELEASE_EMERGENCY_BAN_BLOCKED 审计。 */
  deliveryPackageDownloadVerdict(packageId: string, principal: Principal): { packageId: string; historical: boolean } {
    return this.reviewOperation(principal, 'DELIVERY_PACKAGE_DOWNLOAD', bind => {
      const record = this.deliveryPackages.get(packageId);
      if (!record) throw new PlatformError('DELIVERY_PACKAGE_NOT_FOUND', packageId);
      bind(record);
      const work = this.works.get(record.workId);
      this.policy.authorize(principal, 'delivery.read', { appId: work.appId, projectId: work.projectId, workId: record.workId });
      if (this.emergencyBans.blocked(record.appId, record.manifest.appVersion, 'download')) {
        throw new PlatformError('APP_RELEASE_BANNED', `${record.appId}@${record.manifest.appVersion}`);
      }
      const verdict = downloadVerdict(record, true);
      this.verifyPackageReview(record, this.runs.get(record.runId));
      return { packageId, ...verdict };
    });
  }

  private deliveryPackageScope(packageId: string, principal: Principal): DeliveryPackageRecord {
    const record = this.deliveryPackages.get(packageId);
    if (!record) throw new PlatformError('DELIVERY_PACKAGE_NOT_FOUND', packageId);
    const work = this.works.get(record.workId);
    this.policy.authorize(principal, 'work.delivery', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    return record;
  }
  private deliveryAuthorityScope(principal: Principal, binding: NonNullable<RunRecord['knowledge']>): KnowledgePrincipal {
    const { orgId, region } = binding;
    const deployment = this.effectiveKnowledgeScope(principal, false);
    if ((orgId ?? '') !== (deployment.orgId ?? principal.orgId ?? '')
      || (region ?? '') !== (deployment.region ?? principal.region ?? '')) {
      throw new PlatformError('DELIVERY_RELEASE_UNVERIFIED');
    }
    return { ...this.toKnowledgePrincipal(principal), orgId, region };
  }
  private verifyDeliveryAuthority(binding: NonNullable<RunRecord['knowledge']>, authority: KnowledgeReleaseRecord | undefined): void {
    const { orgId, region, release, pluginId } = binding;
    if (!release || !authority || authority.releaseId !== release.releaseId || authority.pluginId !== pluginId
      || authority.orgId !== (orgId ?? '') || authority.region !== (region ?? '')
      || !release.manifestDigest || authority.manifestDigest !== release.manifestDigest) {
      throw new PlatformError('DELIVERY_RELEASE_UNVERIFIED');
    }
    if (authority.state !== 'CURRENT') throw new PlatformError('DELIVERY_RELEASE_WITHDRAWN');
    // 清单未撤回也可能与另一份已撤回清单共用修订。只按本 Run 的冻结集合判定，
    // 不把同一清单的其余修订、同知识的新版本或其他包误判为撤回。
    const withdrawn = authority.withdrawnEntries;
    if (!Array.isArray(withdrawn)) throw new PlatformError('DELIVERY_RELEASE_UNVERIFIED');
    if (!withdrawn.length) return;
    const valid = (item: { knowledgeId: string; revision: number }) =>
      item && typeof item.knowledgeId === 'string' && !!item.knowledgeId.trim() && Number.isSafeInteger(item.revision) && item.revision > 0;
    const refs = binding.records;
    if (!withdrawn.every(valid) || !Array.isArray(refs) || !refs.every(valid)
      || (binding.total !== undefined && binding.total !== refs.length)) throw new PlatformError('DELIVERY_RELEASE_UNVERIFIED');
    const invalid = new Set(withdrawn.map(ref => JSON.stringify([ref.knowledgeId, ref.revision])));
    if (refs.some(ref => invalid.has(JSON.stringify([ref.knowledgeId, ref.revision]))))
      throw new PlatformError('DELIVERY_RELEASE_WITHDRAWN');
  }
  /** 远程出口先向权威查询，再在交付事务里核对绑定、撤回意图及包修订。连接错误不能降级放行。 */
  async deliverVerifiedPackage(packageId: string, note: unknown, expectedRevision: number, principal: Principal): Promise<DeliveryPackageRecord> {
    const { record, binding } = this.inReviewScope(principal, () => {
      const record = this.deliveryPackageScope(packageId, principal);
      return { record, binding: this.store.runGet(record.runId)?.knowledge };
    });
    const authority = binding?.release ? await this.requireKnowledgeAccess().getRelease(
      this.deliveryAuthorityScope(principal, binding), binding.release.releaseId,
    ) : undefined;
    return this.reviewOperation(principal, 'DELIVERY_PACKAGE_SEND', bind => {
      bind(record);
      const current = this.deliveryPackageScope(packageId, principal);
      if (current.runId !== record.runId || (binding?.release && !this.store.runGet(current.runId)?.knowledge?.release)) {
        throw new PlatformError('DELIVERY_RELEASE_UNVERIFIED');
      }
      return this.deliveryPackages.deliver(packageId, note, expectedRevision, principal.actorId,
        frozen => this.verifyDeliveryAuthority(frozen, authority),
        (pkg, run) => this.verifyPackageReview(pkg, run));
    });
  }
  /** 同步接口只能依赖进程内权威。远程权威一律经异步复核，不能只凭本地缺水位登记交付。 */
  deliverDeliveryPackage(packageId: string, note: unknown, expectedRevision: number, principal: Principal): DeliveryPackageRecord {
    return this.reviewOperation(principal, 'DELIVERY_PACKAGE_SEND', bind => {
      bind(this.deliveryPackageScope(packageId, principal));
      return this.deliveryPackages.deliver(packageId, note, expectedRevision, principal.actorId, frozen => {
        const scope = this.deliveryAuthorityScope(principal, frozen);
        this.verifyDeliveryAuthority(frozen, this.knowledgeAccess?.getReleaseSync?.(scope, frozen.release!.releaseId));
      }, (pkg, run) => this.verifyPackageReview(pkg, run));
    });
  }
  /** Record a declared counterpart receipt; the platform cannot verify the counterpart received it. */
  acknowledgeDeliveryPackage(packageId: string, note: unknown, expectedRevision: number, principal: Principal): DeliveryPackageRecord {
    return this.inReviewScope(principal, () => {
      this.deliveryPackageScope(packageId, principal);
      return this.deliveryPackages.acknowledge(packageId, note, expectedRevision, principal.actorId);
    });
  }
  withdrawDeliveryPackage(packageId: string, reason: unknown, expectedRevision: number, principal: Principal): DeliveryPackageRecord {
    return this.inReviewScope(principal, () => {
      this.deliveryPackageScope(packageId, principal);
      return this.deliveryPackages.withdraw(packageId, reason, expectedRevision, principal.actorId);
    });
  }
  /** DLV-05：缺陷召回接线（懒装配）——按状态分页取全存活交付包，影响判定在
   *  recall-wiring / recall-service / 召回内核里，本层只装配、鉴权与审计。 */
  private get recallWiring(): RecallWiring {
    this.recallWiringInstance ??= createRecallWiring({
      packagesByStates: (states, offset, limit) => this.store.packagesByStates(states, offset, limit),
    });
    return this.recallWiringInstance;
  }
  /** W4：召回影响面的逐包可见性判定——复用 deliveryPackageScope 的授权口径，但越权不抛：
   *  返回 false 让接线层跳过并计入 excluded，不暴露包 id；工作记录缺失同样按不可见处理。 */
  private packageVisibleTo(record: DeliveryPackageRecord, principal: Principal): boolean {
    const work = this.works.get(record.workId);
    if (work === undefined) return false;
    try {
      this.policy.authorize(principal, 'work.delivery', {
        appId: work.appId, projectId: work.projectId, workId: work.workId,
      });
      return true;
    } catch (error) {
      if (error instanceof AuthorizationError) return false;
      throw error;
    }
  }
  /** DLV-05：缺陷召回影响查询——按程序/规则/环境版本三类引用追受影响交付、Run 与接收对象；
   *  证据不足的交付如实进 unknown，不猜测；影响面遍历逐包按 principal 过滤，越权包跳过计入
   *  excluded。只读：不派发撤回、不改交付状态。 */
  recallImpactQuery(principal: Principal, defect: DefectRef): RecallServiceResult {
    this.policy.authorize(principal, 'delivery.read');
    const result = this.recallWiring.recallImpact(defect, {
      authorizePackage: (record) => this.packageVisibleTo(record, principal),
    });
    this.store.audit(principal.actorId, 'RECALL_IMPACT_QUERIED', result.defectKey, {
      impactedCount: result.impacted.length,
      unknownCount: result.unknown.length,
      unaddressedCount: result.unaddressed.length,
      excludedCount: result.excluded,
    });
    return result;
  }
  /** DLV-05：缺陷召回派发（W4 持久化）——先算影响面（无效缺陷在落库前拒；逐包按 principal
   *  过滤，越权包跳过计入 excluded），再把请求与 RECALL_REQUESTED 审计同事务落 recall_requests
   *  （幂等键 org+region+sha256(缺陷引用)；同键同影响结论幂等返回，异结论拒绝）。
   *  发起租户必填；区域取 dispatch.region，缺省用身份供给的驻留区域，再缺省空串。 */
  recallRequest(principal: Principal, defect: DefectRef, dispatch: RecallDispatchContext): RecallServiceResult {
    this.policy.authorize(principal, 'work.delivery');
    if (typeof dispatch.tenantId !== 'string' || dispatch.tenantId.trim() === '') {
      throw new PlatformError('RECALL_TENANT_REQUIRED', '撤回派发必须给出发起租户');
    }
    const scope = this.effectiveKnowledgeScope(principal, false);
    if ((scope.orgId ?? principal.orgId ?? dispatch.tenantId) !== dispatch.tenantId
      || (dispatch.region && (scope.region ?? principal.region ?? dispatch.region) !== dispatch.region)) {
      throw new PlatformError('RECALL_TENANT_MISMATCH');
    }
    const result = this.recallWiring.recallImpact(defect, {
      authorizePackage: (record) => this.packageVisibleTo(record, principal),
    });
    const region = dispatch.region ?? scope.region ?? principal.region ?? '';
    const createdAt = new Date().toISOString();
    const impactJson = canonical({
      defectKey: result.defectKey,
      impacted: result.impacted,
      impactedRuns: result.impactedRuns,
      recipients: result.recipients,
      unknown: result.unknown,
      unaddressed: result.unaddressed,
    });
    const defectDigest = createHash('sha256').update(canonical(defect)).digest('hex');
    runInTenantTransaction(this.store, dispatch.tenantId, () => {
      const verdict = this.store.recallRequestInsert({
        orgId: dispatch.tenantId,
        region,
        defectDigest,
        impactJson,
        excludedCount: result.excluded,
        createdAt,
      });
      if (verdict === 'CONFLICT') {
        throw new PlatformError('RECALL_REQUEST_IMPACT_CONFLICT', '同一召回键已登记不同的影响结论');
      }
      this.store.audit(principal.actorId, 'RECALL_REQUESTED', result.defectKey, {
        tenantId: dispatch.tenantId,
        region,
        impactedCount: result.impacted.length,
        excludedCount: result.excluded,
        ...(verdict === 'DUPLICATE' ? { idempotent: true } : {}),
      });
    });
    return result;
  }
  /** 仅记录同一部署区域内最近获得处理机会的租户。下一拍重新取授权清单，游标不赋予任何权限。 */
  private recallCursors?: Map<string, string>;
  /** 调度身份只能在部署范围内轮询。未绑定时读全局机构目录和已授权入队的机构键，
   *  兼容尚未登记企业目录的存量部署。查询业务行之前必须再进入租户事务。 */
  private recallTenantIds(principal: Principal): string[] {
    const bound = this.store.db.prepare("SELECT NULLIF(current_setting('app.org_id', true),'') AS org").get()?.org;
    const scope = this.effectiveKnowledgeScope(principal, false);
    const org = scope.orgId ?? principal.orgId;
    if (bound && org && bound !== org) return [];
    if (bound || org) return [String(bound || org)];
    if (principal.kind !== 'service') return [];
    const region = scope.region ?? principal.region;
    return this.store.db.prepare(`WITH registered AS (
         SELECT tenant_id FROM tenant_directory
         UNION SELECT target FROM audit_events WHERE action='RECALL_TENANT_ENQUEUED' AND actor='service:platform-control'
         UNION SELECT details::jsonb->>'tenantId' FROM audit_events WHERE action='RECALL_REQUESTED'
       )
       SELECT r.tenant_id FROM registered r LEFT JOIN tenant_directory d ON d.tenant_id=r.tenant_id
       WHERE r.tenant_id<>'' AND (d.status='ACTIVE' OR d.tenant_id IS NULL)
       AND (?::text IS NULL OR d.tenant_id IS NULL OR d.region=?) ORDER BY r.tenant_id`)
      .all(region ?? null, region ?? null).map(row => String(row.tenant_id));
  }
  /** W4：召回请求消费拍（调度器调用）——领取 PENDING 的召回请求（attempts+1、claim_epoch+1，
   *  照 run_command_outbox 先例），把登记时冻结的影响结论发布出去：受影响 Run 上补
   *  business-review/A1 发现（经既有 run_findings → issuesOfRun 路径进人的待办，不新增端点
   *  不加权限），并写 RECALL_IMPACT_PUBLISHED 影响清单审计行（含 impacted/unknown/unaddressed
   *  计数），成功置 DONE；失败退回重试，attempts 超 3 落 DEAD。
   *  消费拍是系统内部重放：召回请求在 recallRequest 入队时已按用户 principal 完成
   *  work.delivery 授权并落 RECALL_REQUESTED 审计，这里不再做用户级授权（调度器 service 主体
   *  没有 work.delivery，逐秒重放会整拍拒绝）；principal 只用作审计 actor。
   *  STG-08 行级安全：recall_requests 已纳入租户 RLS，消费拍先取受信调度机构键，再逐
   *  租户进租户事务（runInTenantTransaction，见 W3 run-command 端口同款包装）执行原有步骤
   *  （认领 → 发布 → 审计 → ACK；失败走原有 retry/DEAD 路径且同在事务内）——受限角色
   *  （不绕 RLS）下事务内 recallRequestDue 只见本租户的行；租户清单再按 org_id 复核一次，
   *  与 run-command 端口的返回消息复核同口径。每拍最多 limit 个租户、每租户最多 limit 条。
   *  单租户事务级失败只记指标与告警，不影响其他租户。
   *  只发布证据与待办：不改交付状态、不触碰历史 Run 记录、不做任何临床处置。 */
  publishRecallRequests(principal: Principal, options: { limit?: number } = {}): {
    claimed: number; published: number; dead: number;
  } {
    const limit = Math.min(Math.max(options.limit ?? 1, 1), 100);
    const result = { claimed: 0, published: 0, dead: 0 };
    const region = this.effectiveKnowledgeScope(principal, false).region ?? principal.region;
    let activeTenants = 0;
    const tenants = this.recallTenantIds(principal);
    const cursorKey = region ?? '';
    const cursors = this.recallCursors ??= new Map<string, string>();
    const start = tenants.indexOf(cursors.get(cursorKey) ?? '') + 1;
    for (let offset = 0; offset < tenants.length; offset++) {
      if (activeTenants >= limit) break;
      const tenantId = tenants[(start + offset) % tenants.length]!;
      try {
        const counts = { claimed: 0, published: 0, dead: 0 };
        runInTenantTransaction(this.store, tenantId, () => {
          const due = this.store.recallRequestDue(limit, tenantId, region);
          if (due.length > 0) {
            activeTenants++;
            // 失败也要轮转，防止持续重试挤占整拍。单租户受限请求不影响全局调度顺序。
            if (tenants.length > 1) cursors.set(cursorKey, tenantId);
          }
          for (const request of due) {
            // 租户复核：BYPASSRLS 连接下 RLS 过滤失效，这里按行归属再拦一次（零写入跳过）。
            if (request.orgId !== tenantId || (region !== undefined && request.region !== region)) continue;
            const claimed = this.store.recallRequestClaim(request, new Date().toISOString());
            if (claimed === undefined) continue;
            counts.claimed += 1;
            try {
              this.store.transaction(() => {
                const impact = JSON.parse(claimed.impactJson) as RecallServiceResult;
                const findingKey = `recall.${claimed.defectDigest}`;
                for (const runId of impact.impactedRuns) {
                  const existing = this.store.findings(runId);
                  if (existing.some((item) => item.key === findingKey)) continue;
                  this.store.findingsReplace(runId, [
                    ...existing,
                    {
                      key: findingKey,
                      kind: 'business-review',
                      severity: 'error',
                      summary: `缺陷召回影响待复核（impacted ${impact.impacted.length} / unknown ${impact.unknown.length} / unaddressed ${impact.unaddressed.length}）`,
                      fields: {
                        impactedCount: impact.impacted.length,
                        unknownCount: impact.unknown.length,
                        unaddressedCount: impact.unaddressed.length,
                      },
                    },
                  ]);
                }
                this.store.audit(principal.actorId, 'RECALL_IMPACT_PUBLISHED', impact.defectKey, {
                  orgId: claimed.orgId,
                  region: claimed.region,
                  defectDigest: claimed.defectDigest,
                  impactedCount: impact.impacted.length,
                  unknownCount: impact.unknown.length,
                  unaddressedCount: impact.unaddressed.length,
                  excludedCount: claimed.excludedCount,
                });
                if (!this.store.recallRequestAck(claimed, claimed.claimEpoch, new Date().toISOString())) {
                  throw new Error('RECALL_REQUEST_ACK_FENCED');
                }
              });
              counts.published += 1;
            } catch (error) {
              const state = this.store.recallRequestRetry(claimed, claimed.claimEpoch, new Date().toISOString());
              if (state === 'DEAD') counts.dead += 1;
              metrics.counter('platform_recall_request_publish_failed', undefined, 1);
              logger.warn('service.recall_request_publish_failed', {
                defectDigest: claimed.defectDigest,
                state,
                error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
              });
            }
          }
        });
        result.claimed += counts.claimed;
        result.published += counts.published;
        result.dead += counts.dead;
      } catch (error) {
        // 单租户事务级失败不阻断其他租户：下一拍该租户仍在清单里。
        metrics.counter('platform_recall_request_publish_failed', undefined, 1);
        logger.warn('service.recall_request_tenant_failed', {
          tenantId,
          error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
        });
      }
    }
    return result;
  }
  /** I18-02：区域驻留计划写入（平台负责人）——五类处理面的允许落位区域 + KNW-25 获准副本
   *  区域；形状不合法（面缺失、区域空串）在写入前拒绝。 */
  residencyPlanPut(plan: RegionResidencyPlan, principal: Principal): RegionResidencyPlan {
    this.policy.authorize(principal, 'residency.manage');
    regionResidencyEvidence(plan, []);
    this.residencyPlanState = plan;
    this.store.audit(principal.actorId, 'RESIDENCY_PLAN_PUT', 'residency-plan', {
      approvedCopyRegions: plan.approvedCopyRegions.length,
    });
    return plan;
  }
  /** I18-02：区域驻留计划读取；未写入时如实为 null。 */
  residencyPlanOf(principal: Principal): RegionResidencyPlan | null {
    this.policy.authorize(principal, 'residency.read');
    return this.residencyPlanState;
  }
  /** I18-02：多区域 × 五面取证——每区域逐一给出落盘/备份/日志/索引/模型处理的允许落位
   *  集合与自洽性；未写入计划先拒绝（无计划即无驻留约束可取证）。 */
  residencyEvidence(regions: readonly string[], principal: Principal): RegionResidencyEvidenceItem[] {
    this.policy.authorize(principal, 'residency.read');
    const plan = this.residencyPlanState;
    if (plan === null) throw new PlatformError('RESIDENCY_PLAN_MISSING', 'residency');
    const items = regionResidencyEvidence(plan, regions);
    this.store.audit(principal.actorId, 'RESIDENCY_EVIDENCE_QUERIED', 'residency-plan', {
      regions: items.length > 0 ? [...new Set(items.map((item) => item.region))] : [],
    });
    return items;
  }
  /** REL-05：登记紧急封禁（normal/safety）。立即阻断该版本（或 `*` 全版本）的派发、读取、放行与
   *  下载（safety 另加新增输入与交互回答），并写 RELEASE_EMERGENCY_BANNED 审计；常规回滚不走这里。
   *  safety 封禁同时向该版本全部在途 Run 发取消请求（旧进程树核对经 settleBannedRunStep 受控收口）；
   *  单个取消失败只留 RELEASE_EMERGENCY_BAN_CANCEL_FAILED 审计，不回滚封禁本身。 */
  async emergencyBanRelease(
    appId: string,
    appVersion: string,
    reason: string,
    level: 'normal' | 'safety',
    principal: Principal,
  ): Promise<EmergencyBanRecord> {
    this.policy.authorize(principal, 'app.revoke', { appId });
    const record = this.emergencyBans.ban({
      appId, appVersion, level, reason, actor: principal.actorId, at: new Date().toISOString(),
    });
    if (record.safetyCancellation) {
      const servicePrincipal: Principal = { actorId: 'service:emergency-ban', kind: 'service' };
      for (const run of this.inFlightRunsOf(appId, appVersion)) {
        try {
          await this.cancelRun(run.runId, run.snapshot.revision, servicePrincipal);
        } catch (error) {
          this.store.audit(servicePrincipal.actorId, 'RELEASE_EMERGENCY_BAN_CANCEL_FAILED', run.runId, {
            appId, appVersion, reason: (error as Error).message,
          });
        }
      }
    }
    return record;
  }
  /** REL-05：某应用某版本（`*` 为全版本）的全部在途 Run（QUEUED/STARTING/RUNNING/UNKNOWN），分页枚举。 */
  private inFlightRunsOf(appId: string, appVersion: string): RunRecord[] {
    const inFlight: RunRecord[] = [];
    const states = ['QUEUED', 'STARTING', 'RUNNING', 'UNKNOWN'];
    for (let offset = 0; ; offset += 100) {
      const page = this.runs.list(appId, offset, 100);
      inFlight.push(...page.items.filter((run) => (appVersion === '*' || run.appVersion === appVersion)
        && states.includes(run.snapshot.state)));
      if (page.items.length === 0 || offset + page.items.length >= page.total) break;
    }
    return inFlight;
  }
  /** REL-05：在途封禁步骤受控收口。按收口证据裁定（内核 settleBannedStep）：证据缺失记 UNKNOWN、
   *  禁止重派（封禁仍在，派发入口继续阻断）；旧树已停、副作用有证据、依赖已核对全真才
   *  CONTROLLED_RETRY_ALLOWED（受控重试）。结论封存于内存登记并写 RELEASE_BANNED_STEP_SETTLED 审计。 */
  settleBannedRunStep(runId: string, evidence: BannedStepEvidence, principal: Principal): BannedStepSettle {
    this.policy.authorize(principal, 'app.revoke');
    const run = this.runs.get(runId);
    const verdict = settleBannedStep(evidence);
    const settle: BannedStepSettle = {
      runId, appId: run.appId, appVersion: run.appVersion, verdict, evidence,
      settledBy: principal.actorId, settledAt: new Date().toISOString(),
    };
    this.bannedStepSettles.set(runId, settle);
    this.store.audit(principal.actorId, 'RELEASE_BANNED_STEP_SETTLED', runId, {
      appId: run.appId,
      appVersion: run.appVersion,
      verdict,
      redispatchAllowed: verdict === 'CONTROLLED_RETRY_ALLOWED',
      evidence,
    });
    return settle;
  }
  /** REL-05：读某 Run 的封禁收口结论（未收口返回 undefined）。 */
  bannedStepSettleOf(runId: string): BannedStepSettle | undefined {
    return this.bannedStepSettles.get(runId);
  }
  emergencyBanList(principal: Principal): EmergencyBanRecord[] {
    this.policy.authorize(principal, 'app.read');
    return this.emergencyBans.list();
  }
  /** QCP-07：发现声明引用（citations）的确定性收口——内核 checkCitations/citationVerdict 接线。
   *  知识绑定取自 Run 冻结的知识绑定记录（id/修订/摘要是绑定即有的口径）；文档类型未随单，
   *  kind 如实记 reference（方法引为裁定的检查待知识类型随单，不伪造）；获准 claim 未登记，
   *  声明 claim 一律按 CITATION_NOT_IN_BINDING 拒（失败关闭）。轮次以审计台账为准：同一 Run
   *  已有一轮 RUN_CITATION_REJECTED 再不合格 → calibration-failed（标「未通过校验」、不交付），
   *  写 RUN_CITATION_CALIBRATION_FAILED，Run 终态失败——交付只认 SUCCEEDED。 */
  private closeOutCitations(runId: string, citations: readonly CitationRef[], current: RunRecord, actor: string): void {
    const knowledgeBinding: KnowledgeBindingEntry[] = (current.knowledge?.records ?? []).map((record) => ({
      refId: record.knowledgeId,
      kind: 'reference',
      revision: record.revision,
      digest: record.contentDigest,
      inWorkBaseline: true,
      visibleToRoles: [],
      approvedClaims: [],
      status: 'available',
    }));
    const bindingIds = new Set(knowledgeBinding.map((entry) => entry.refId));
    // 输入清单（RunInputManifest）只含工件类型 token，无标识符与摘要——输入侧引用无从逐项
    // 校验，如实按空清单进内核（与 evidenceRefs 的 TYPE_ONLY 口径一致）：输入侧引用与落在输入
    // 侧的前提计入 inputUnresolved 只记审计、不误杀；清单契约给出标识符+摘要后在此映射，
    // 逐项校验自动生效。
    const inputManifest: ReviewInputEntry[] = [];
    const inputUnresolved = inputManifest.length === 0
      ? citations.filter((citation) => citation.kind === 'input').length
        + citations.reduce((count, citation) => (
          count + (citation.premiseRefs?.filter((premise) => !bindingIds.has(premise)).length ?? 0)
        ), 0)
      : 0;
    const checkable = citations
      .filter((citation) => inputManifest.length > 0 || citation.kind === 'knowledge')
      .map((citation) => ({
        ...citation,
        premiseRefs: inputManifest.length > 0
          ? citation.premiseRefs
          : citation.premiseRefs?.filter((premise) => bindingIds.has(premise)),
      }));
    let result: CitationCheckResult;
    try {
      result = checkCitations({ citations: checkable, inputManifest, knowledgeBinding });
    } catch (error) {
      if (!(error instanceof CitationError)) throw error;
      this.store.audit(actor, 'RUN_CITATION_REJECTED', runId, { code: error.code, reason: error.message });
      throw new PlatformError('RUN_FINDING_INVALID', 'citations');
    }
    const previousRejects = listOperationAudit(this.store.db, {
      action: 'RUN_CITATION_REJECTED',
      target: runId,
      limit: 1,
    }).total;
    const history = [
      ...Array.from({ length: previousRejects }, (_, index) => ({ round: index + 1, status: 'reject' as const })),
      { round: previousRejects + 1, status: result.status },
    ];
    const verdict = citationVerdict(history);
    if (verdict === 'calibration-failed') {
      this.store.audit(actor, 'RUN_CITATION_CALIBRATION_FAILED', runId, {
        citationCount: citations.length,
        inputUnresolved,
        violations: result.violations.slice(0, 20),
        verdict,
      });
      throw new PlatformError('RUN_FINDING_INVALID', 'citations calibration-failed');
    }
    this.store.audit(actor, 'RUN_CITATIONS_CHECKED', runId, {
      citationCount: citations.length,
      checkableCount: checkable.length,
      inputUnresolved,
      knowledgeChecked: knowledgeBinding.length > 0,
      status: result.status,
    });
    if (result.status === 'reject') {
      this.store.audit(actor, 'RUN_CITATION_REJECTED', runId, {
        citationCount: citations.length,
        inputUnresolved,
        violations: result.violations.slice(0, 20),
      });
      throw new PlatformError('RUN_FINDING_INVALID', 'citations');
    }
  }
  /** QCP-02：生产者侧的源 Run 可见面——内核 buildProducerView 只给输入与候选（工件仅
   *  name/digest/sealedAt，无正文），生产者推理痕迹键与基准件键由内核剔除并记 removedKeys；
   *  本方法不返回基准件内容。发现回流只带缺陷描述与定位（位置/建议/级别/候选修订），证据
   *  引用一律剔除并按内核约定记 removedFindingKeys（evidenceRefs 可能携带基准件引用）。 */
  producerRunView(sourceRunId: string, principal: Principal): {
    sourceRunId: string;
    view: ProducerView;
    findings: Array<{
      key: string;
      location?: string;
      recommendation?: string;
      escalationLevel?: FindingLevel;
      boundCandidateRevision?: string;
    }>;
    removedFindingKeys: string[];
  } {
    this.getRun(sourceRunId, principal);
    const run = this.runs.get(sourceRunId);
    const view = buildProducerView({
      inputs: (run.inputManifest?.artifacts ?? []).map((name) => ({ name })),
      candidate: {
        runId: run.runId,
        appId: run.appId,
        appVersion: run.appVersion,
        artifacts: this.store.artifacts(run.runId).map((artifact) => ({
          name: artifact.name,
          digest: artifact.digest,
          ...(artifact.sealedAt === undefined ? {} : { sealedAt: artifact.sealedAt }),
        })),
      },
    });
    const sourceFindings = this.store.findings(run.runId);
    const findings = sourceFindings.map((finding) => ({
      key: finding.key,
      ...(finding.location === undefined ? {} : { location: finding.location }),
      ...(finding.recommendation === undefined ? {} : { recommendation: finding.recommendation }),
      ...(finding.escalationLevel === undefined ? {} : { escalationLevel: finding.escalationLevel }),
      ...(finding.boundCandidateRevision === undefined ? {} : { boundCandidateRevision: finding.boundCandidateRevision }),
    }));
    const removedFindingKeys = sourceFindings
      .filter((finding) => finding.evidenceRefs !== undefined)
      .map((finding) => `${finding.key}.evidenceRefs`);
    this.store.audit(principal.actorId, 'RUN_PRODUCER_VIEW_READ', run.runId, {
      viewRemovedKeys: view.removedKeys,
      removedFindingKeys,
    });
    return { sourceRunId: run.runId, view, findings, removedFindingKeys };
  }
  /** ENT-04：资产目录读面（未批准/已退役的资产原样给出状态，准入判定仍在派发点）。 */
  listAssets(principal: Principal, filter: { assetType?: AssetType; status?: AssetStatus } = {}): AssetCatalogRecord[] {
    this.policy.authorize(principal, 'app.read');
    return assetCatalogList(this.store.db as unknown as PgConnection, filter.assetType, filter.status);
  }
  /** ENT-04：登记资产（初始 DRAFT，不影响派发；批准后才可被准入）。 */
  registerAsset(input: AssetCatalogInput, principal: Principal): AssetCatalogRecord {
    this.policy.authorize(principal, 'app.register');
    return assetCatalogRegister(this.store.db as unknown as PgConnection, input, new Date().toISOString());
  }
  /** ENT-04：批准资产；已退役的资产拒绝重新批准。 */
  approveAsset(assetId: string, principal: Principal): AssetCatalogRecord {
    this.policy.authorize(principal, 'app.approve', { appId: assetId });
    return assetCatalogApprove(this.store.db as unknown as PgConnection, assetId, principal.actorId, new Date().toISOString());
  }
  /** ENT-04：退役资产并按影响清单逐项处置——在途 Run 发停止请求、进程内缓存清空、
   *  应用级影响记待重做；每个清单项一条动作行（成功/失败都留痕），整批一条 ASSET_RETIRED 审计。 */
  async retireAsset(assetId: string, principal: Principal): Promise<{ asset: AssetCatalogRecord; actions: AssetImpactAction[] }> {
    this.policy.authorize(principal, 'app.revoke', { appId: assetId });
    const now = new Date().toISOString();
    const asset = assetCatalogRetire(this.store.db as unknown as PgConnection, assetId, now);
    const planned = planAssetImpact(parseAssetImpact(asset.impact), {
      runState: (runId) => {
        try {
          return this.runs.get(runId).snapshot.state;
        } catch {
          return undefined;
        }
      },
      cacheAvailable: true,
    });
    const actions: AssetImpactAction[] = [];
    for (const { item, disposition, detail } of planned) {
      let status: AssetImpactStatus = 'APPLIED';
      let note = detail ?? null;
      if (item.kind === 'run' && disposition === 'STOP_REQUESTED') {
        try {
          await this.cancelRun(item.id, this.runs.get(item.id).snapshot.revision, {
            actorId: 'service:asset-retirement',
            kind: 'service',
          });
          note = `cancel requested from ${detail}`;
        } catch (error) {
          status = 'FAILED';
          note = `cancel: ${(error as Error).message}`;
        }
      }
      if (item.kind === 'cache' && disposition === 'CACHE_CLEARED') {
        note = `cleared ${clearProcessCaches()} cache(s)`;
      }
      const action: AssetImpactAction = {
        assetId, impactRef: item.raw, kind: item.kind, targetId: item.id,
        disposition, status, detail: note, actor: principal.actorId, createdAt: now,
      };
      recordAssetImpactAction(this.store.db, action);
      actions.push(action);
    }
    this.store.audit(principal.actorId, 'ASSET_RETIRED', assetId, {
      impact: actions.map((action) => ({
        ref: action.impactRef, disposition: action.disposition, status: action.status,
      })),
    });
    return { asset, actions };
  }
  /** ENT-04：读某资产的影响处置动作（逐项核对「挂起/清缓存/待重做」是否留痕）。 */
  assetImpactActions(assetId: string, principal: Principal): AssetImpactAction[] {
    this.policy.authorize(principal, 'app.read');
    return assetImpactActionsOf(this.store.db, assetId);
  }
  /** OPS-01：三类告警（错误率/延迟/队列积压）判定；阈值可配置，缺省读环境变量。 */
  alertsFacts(principal: Principal, overrides: Partial<AlertThresholds> = {}): {
    generatedAt: string;
    thresholds: AlertThresholds;
    queueBacklog: number;
    alerts: AlertSignal[];
  } {
    this.policy.authorize(principal, 'metrics.read');
    const queueBacklog = Number((this.store.db
      .prepare("SELECT count(*) AS n FROM run_command_outbox WHERE state='PENDING'")
      .get() as { n?: unknown } | undefined)?.n ?? 0);
    const thresholds = alertThresholds(overrides);
    const snapshot = metrics.snapshot();
    return {
      generatedAt: new Date().toISOString(),
      thresholds,
      queueBacklog,
      alerts: evaluateAlerts({ metrics: snapshot, queueBacklog, thresholds }),
    };
  }
  /** OPS-01：判定并向配置的告警通道投递；每条投递写一条 ALERT_NOTIFIED 审计（含通道与结果）。 */
  async notifyAlerts(principal: Principal, overrides: Partial<AlertThresholds> = {}): Promise<{
    generatedAt: string;
    alerts: AlertSignal[];
    deliveries: AlertDeliveryRecord[];
  }> {
    const facts = this.alertsFacts(principal, overrides);
    const webhookUrl = process.env.PLATFORM_ALERT_WEBHOOK;
    if (webhookUrl !== undefined && webhookUrl.trim() !== '') assertWebhookUrl(webhookUrl);
    const deliveries = await deliverAlerts(facts.alerts, {
      ...(process.env.PLATFORM_ALERT_LOG !== undefined ? { logPath: process.env.PLATFORM_ALERT_LOG } : {}),
      ...(webhookUrl !== undefined ? { webhookUrl } : {}),
      at: facts.generatedAt,
    });
    for (const delivery of deliveries) {
      this.store.audit(principal.actorId, 'ALERT_NOTIFIED', delivery.rule, {
        deliveryId: delivery.deliveryId,
        level: delivery.level,
        channel: delivery.channel,
        status: delivery.status,
        observed: delivery.observed,
        threshold: delivery.threshold,
        ...(delivery.detail !== undefined ? { detail: delivery.detail } : {}),
      });
    }
    return { generatedAt: facts.generatedAt, alerts: facts.alerts, deliveries };
  }
  /** PRJ-07：切换当前项目——只写用户偏好，不改项目/Work/Run 任何业务事实。 */
  activateProject(projectId: string, principal: Principal): ProjectPreference {
    this.policy.authorize(principal, 'project.read', { projectId });
    this.projects.get(projectId);
    return activateProject(this.store.db, {
      actorId: principal.actorId, projectId, at: new Date().toISOString(),
    });
  }
  currentProject(principal: Principal): ProjectPreference | undefined {
    this.policy.authorize(principal, 'project.read');
    return currentProjectPreference(this.store.db, principal.actorId);
  }
  /** WB-08：执行环境事实（执行目录 / 执行节点 / 隔离方式）。 */
  executionEnvironment(projectId: string | null, principal: Principal): ExecutionEnvironmentFacts {
    if (projectId !== null) {
      this.policy.authorize(principal, 'project.read', { projectId });
      this.projects.get(projectId);
    }
    const workspaces = projectId === null ? [] : this.projects.workspaces(projectId);
    return executionEnvironmentFacts({
      projectId,
      workspaces,
      evidence: isolationEvidenceList(this.store.db),
    });
  }
  /** WB-08：run 级执行环境事实（节点/位置/工作目录/资料引用/输出路径）。调用方先经 getRun
   *  完成可见性校验；本方法只做纯派生，客户端传入的路径不参与计算（承接 FR-03）。 */
  runEnvironmentOf(record: RunRecord): RunEnvironmentFacts {
    return runEnvironmentFactsOf(record);
  }
  /** STG-11：重启后的续跑位点（只含 RUNNING 且租约失效的 Run）。 */
  resumableRuns(now: string, limit = 50): ExecutionPosition[] {
    return resumableRuns(this.store.db, now, limit);
  }
  /** Explicitly replace a package with a live newer package of the same Work; history is kept. */
  supersedeDeliveryPackage(packageId: string, supersededBy: unknown, expectedRevision: number, principal: Principal): DeliveryPackageRecord {
    return this.inReviewScope(principal, () => {
      const record = this.deliveryPackageScope(packageId, principal);
      const replacementScope = typeof supersededBy === 'string' ? this.deliveryPackages.get(supersededBy) : undefined;
      if (!replacementScope) throw new PlatformError('DELIVERY_PACKAGE_SUPERSEDE_INVALID', String(supersededBy ?? ''));
      const work = this.works.get(replacementScope.workId);
      this.policy.authorize(principal, 'work.delivery', {
        appId: work.appId, projectId: work.projectId, workId: work.workId,
      });
      return this.deliveryPackages.supersede(packageId, supersededBy, expectedRevision, principal.actorId);
    });
  }
  deliveryPackagesForWork(workId: string, offset: number, limit: number, principal: Principal): { total: number; items: DeliveryPackageRecord[] } {
    return this.inReviewScope(principal, () => {
      const work = this.works.get(workId);
      this.policy.authorize(principal, 'work.read', {
        appId: work.appId, projectId: work.projectId, workId: work.workId,
      });
      const history = this.deliveryPackages.history(workId);
      return { total: history.length, items: history.slice(offset, offset + limit) };
    });
  }
  getDeliveryPackage(packageId: string, principal: Principal): DeliveryPackageRecord {
    return this.inReviewScope(principal, () => {
      const record = this.deliveryPackageScope(packageId, principal);
      this.policy.authorize(principal, 'delivery.read', { appId: record.appId, workId: record.workId });
      return record;
    });
  }

  // ── Deterministic evaluation harness (E2-1 fallback) ──────────────────────
  /** Expert gold sets are deferred (plan §13 fallback): quality assurance starts with checks
   *  that need no expert judgement — artifact presence, sealed digests, byte ceilings and
   *  goal-text anchors — all recomputable from the Run's own records. The harness never
   *  invents an expectation and never claims expert equivalence. */
  private validateDeterministicCheck(value: unknown): DeterministicCheck {
    if (!value || typeof value !== 'object') throw new PlatformError('EVALUATION_SET_INVALID', 'check');
    const check = value as Record<string, unknown>;
    const text = (field: string): string => {
      const v = check[field];
      if (typeof v !== 'string' || !v.trim() || v.length > 500) throw new PlatformError('EVALUATION_SET_INVALID', field);
      return v;
    };
    switch (check.kind) {
      case 'artifact-present':
        return { kind: 'artifact-present', artifactName: text('artifactName') };
      case 'artifact-digest': {
        const digest = text('digest');
        if (!/^[0-9a-f]{64}$/.test(digest)) throw new PlatformError('EVALUATION_SET_INVALID', 'digest');
        return { kind: 'artifact-digest', artifactName: text('artifactName'), digest };
      }
      case 'artifact-bytes-max': {
        const maxBytes = check.maxBytes;
        if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
          throw new PlatformError('EVALUATION_SET_INVALID', 'maxBytes');
        }
        return { kind: 'artifact-bytes-max', artifactName: text('artifactName'), maxBytes };
      }
      case 'goal-contains':
        return { kind: 'goal-contains', text: text('text') };
      default:
        throw new PlatformError('EVALUATION_SET_INVALID', String(check.kind ?? 'kind'));
    }
  }
  createEvaluationSet(
    draft: { appId: unknown; name: unknown; description?: unknown; entries: unknown },
    principal: Principal,
  ): EvaluationSetRecord {
    if (!draft || typeof draft.appId !== 'string' || !draft.appId) throw new PlatformError('EVALUATION_SET_INVALID', 'appId');
    this.policy.authorize(principal, 'evaluation.manage', { appId: draft.appId });
    // The set targets a registered app; version is left open so a set survives normal releases.
    if (!this.registry.list().some((app) => app.draft.descriptor?.appId === draft.appId)) {
      throw new PlatformError('APP_NOT_FOUND', draft.appId);
    }
    const name = typeof draft.name === 'string' ? draft.name.trim() : '';
    if (!name || name.length > 200) throw new PlatformError('EVALUATION_SET_INVALID', 'name');
    const description = typeof draft.description === 'string' ? draft.description.trim() : '';
    if (description.length > 2000) throw new PlatformError('EVALUATION_SET_INVALID', 'description');
    if (!Array.isArray(draft.entries) || draft.entries.length === 0 || draft.entries.length > 200) {
      throw new PlatformError('EVALUATION_SET_INVALID', 'entries');
    }
    const entries = draft.entries.map((raw) => {
      const entry = raw as { label?: unknown; checks?: unknown };
      const label = typeof entry?.label === 'string' ? entry.label.trim() : '';
      if (!label || label.length > 200) throw new PlatformError('EVALUATION_SET_INVALID', 'label');
      if (!Array.isArray(entry?.checks) || entry.checks.length === 0) {
        throw new PlatformError('EVALUATION_SET_INVALID', 'checks');
      }
      return {
        entryId: randomUUID(),
        label,
        checks: entry.checks.map((check) => this.validateDeterministicCheck(check)),
      };
    });
    const now = new Date().toISOString();
    const record: EvaluationSetRecord = {
      evaluationSetId: randomUUID(),
      appId: draft.appId,
      name,
      description,
      entries,
      state: 'ACTIVE',
      createdBy: principal.actorId,
      createdAt: now,
      updatedAt: now,
    };
    this.store.evaluationSetInsert(record);
    return record;
  }
  listEvaluationSets(appId: string | undefined, principal: Principal): EvaluationSetRecord[] {
    this.policy.authorize(principal, 'evaluation.read', appId !== undefined ? { appId } : undefined);
    return this.store.evaluationSetsByApp(appId);
  }
  private evaluationSetScope(evaluationSetId: string, principal: Principal): EvaluationSetRecord {
    const record = this.store.evaluationSetGet(evaluationSetId);
    if (!record) throw new PlatformError('EVALUATION_SET_NOT_FOUND', evaluationSetId);
    this.policy.authorize(principal, 'evaluation.read', { appId: record.appId });
    return record;
  }
  getEvaluationSet(evaluationSetId: string, principal: Principal): EvaluationSetRecord {
    return this.evaluationSetScope(evaluationSetId, principal);
  }
  archiveEvaluationSet(evaluationSetId: string, principal: Principal): EvaluationSetRecord {
    const record = this.store.evaluationSetGet(evaluationSetId);
    if (!record) throw new PlatformError('EVALUATION_SET_NOT_FOUND', evaluationSetId);
    this.policy.authorize(principal, 'evaluation.manage', { appId: record.appId });
    if (record.state === 'ARCHIVED') return record;
    const archived: EvaluationSetRecord = { ...record, state: 'ARCHIVED', updatedAt: new Date().toISOString() };
    this.store.evaluationSetUpdate(archived);
    return archived;
  }
  /** Run every deterministic check of one set against one Run. Pure recomputation over the
   *  run's own records — no model call, no fabricated expectation. */
  evaluateEvaluationSet(evaluationSetId: string, runId: string, principal: Principal): EvaluationRunRecord {
    const set = this.store.evaluationSetGet(evaluationSetId);
    if (!set) throw new PlatformError('EVALUATION_SET_NOT_FOUND', evaluationSetId);
    this.policy.authorize(principal, 'evaluation.manage', { appId: set.appId });
    if (set.state !== 'ACTIVE') throw new PlatformError('EVALUATION_SET_ARCHIVED', evaluationSetId);
    if (typeof runId !== 'string' || !runId) throw new PlatformError('EVALUATION_SET_INVALID', 'runId');
    const run = this.getRun(runId, principal);
    const artifacts = new Map(this.store.artifacts(run.runId).map((artifact) => [artifact.name, artifact]));
    const goal =
      run.input && typeof run.input === 'object' && typeof (run.input as { goal?: unknown }).goal === 'string'
        ? (run.input as { goal: string }).goal
        : '';
    const results: EvaluationCheckResult[] = [];
    for (const entry of set.entries) {
      for (const check of entry.checks) {
        const fail = (detail: string) => results.push({ entryId: entry.entryId, label: entry.label, check, pass: false, detail });
        const pass = (detail: string) => results.push({ entryId: entry.entryId, label: entry.label, check, pass: true, detail });
        switch (check.kind) {
          case 'artifact-present': {
            const artifact = artifacts.get(check.artifactName);
            if (artifact) pass(`产物 ${check.artifactName} 已封存（${artifact.bytes} 字节）`);
            else fail(`产物 ${check.artifactName} 未封存`);
            break;
          }
          case 'artifact-digest': {
            const artifact = artifacts.get(check.artifactName);
            if (!artifact) fail(`产物 ${check.artifactName} 未封存，无法核对摘要`);
            else if (artifact.digest === check.digest) pass(`产物 ${check.artifactName} 摘要与预期一致`);
            else fail(`产物 ${check.artifactName} 摘要不一致（实际 ${artifact.digest.slice(0, 12)}…）`);
            break;
          }
          case 'artifact-bytes-max': {
            const artifact = artifacts.get(check.artifactName);
            if (!artifact) fail(`产物 ${check.artifactName} 未封存，无法核对大小`);
            else if (artifact.bytes <= check.maxBytes) pass(`产物 ${check.artifactName} ${artifact.bytes} 字节 ≤ 上限 ${check.maxBytes}`);
            else fail(`产物 ${check.artifactName} ${artifact.bytes} 字节超过上限 ${check.maxBytes}`);
            break;
          }
          case 'goal-contains': {
            if (goal.includes(check.text)) pass(`运行目标包含「${check.text}」`);
            else fail(`运行目标未包含「${check.text}」`);
            break;
          }
        }
      }
    }
    const record: EvaluationRunRecord = {
      evaluationRunId: randomUUID(),
      evaluationSetId: set.evaluationSetId,
      runId: run.runId,
      appId: set.appId,
      state: 'COMPLETED',
      results,
      passed: results.filter((result) => result.pass).length,
      failed: results.filter((result) => !result.pass).length,
      createdBy: principal.actorId,
      createdAt: new Date().toISOString(),
    };
    this.store.evaluationRunInsert(record);
    return record;
  }
  listEvaluationRuns(evaluationSetId: string, principal: Principal): EvaluationRunRecord[] {
    this.evaluationSetScope(evaluationSetId, principal);
    return this.store.evaluationRunsBySet(evaluationSetId);
  }
  getEvaluationRun(evaluationRunId: string, principal: Principal): EvaluationRunRecord {
    const record = this.store.evaluationRunGet(evaluationRunId);
    if (!record) throw new PlatformError('EVALUATION_RUN_NOT_FOUND', evaluationRunId);
    this.policy.authorize(principal, 'evaluation.read', { appId: record.appId });
    return record;
  }

  // ── Launch leases ──────────────────────────────────────────────────────────
  /** Take the supervision lease for an open launch; without it the launch is not owned. */
  beginLaunchLease(launchId: string, owner: string, ttlMs = LAUNCH_LEASE_TTL_MS): boolean {
    return this.store.attemptSetLease(launchId, owner, new Date(Date.now() + ttlMs).toISOString());
  }
  /** Renew leases for open launches this owner supervises; returns the renewed launch ids. */
  heartbeatLaunches(owner: string, ttlMs = LAUNCH_LEASE_TTL_MS): string[] {
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const renewed: string[] = [];
    for (const attempt of this.store.openAttempts(200)) {
      if (attempt.leaseOwner !== owner) continue;
      if (this.store.attemptHeartbeat(attempt.launchId, owner, expiresAt)) renewed.push(attempt.launchId);
    }
    return renewed;
  }
  /**
   * Renew every open launch. The control plane is a single-process, single-writer deployment
   * (SQLite WAL), so the scheduler running inside it is the supervisor of all in-process workers.
   * A multi-process deployment must replace this with a real lease owner handshake.
   */
  renewOpenLaunchLeases(ttlMs = LAUNCH_LEASE_TTL_MS): string[] {
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const renewed: string[] = [];
    for (const attempt of this.store.openAttempts(500)) {
      if (this.store.attemptSetLease(attempt.launchId, attempt.leaseOwner ?? 'service:control', expiresAt)) {
        renewed.push(attempt.launchId);
      }
    }
    return renewed;
  }
  /** Expired leases are a reconciliation fact, never proof the process stopped. */
  expiredLaunches(now = new Date()): LaunchAttempt[] {
    return this.store.expiredAttempts(now.toISOString());
  }

  // ── Durable outbox dispatch ────────────────────────────────────────────────
  /**
   * One bounded outbox turn: stale claims return to the pool, due messages are claimed, and each
   * corresponding run is dispatched — by the executor registered for THAT run's exact runtime
   * bundle (W3/R6), never by the app's default release. A run whose bundle has no registered
   * executor is released without spending its attempt budget: it stays due, stays QUEUED, and
   * the outbox row records the missing bundle, so registering the artifact later resumes the
   * drain. A run already terminal is completed without dispatch; a transient failure backs off;
   * a permanent one is dead-lettered after the attempt budget.
   */
  /** 绑定命令入队（COMMAND 意图，创建事务内调用）：messageId 与幂等键按 runId 固定，重复
   *  入队按幂等键去重，不产生第二条命令。tenantId 从可信 principal.orgId 按本地租户规则
   *  （`principal.orgId ?? 'default'`）带入并持久化进命令正文；声明了企业 org 而与租户不符
   *  即拒绝入队（归属校验，失败关闭）。 */
  private enqueueBindCommand(runId: string, expectedRevision: number, request: RunKnowledgeBindingRequest, tenantId: string): void {
    const scopeOrgId = request.scope.orgId;
    if (scopeOrgId !== undefined && scopeOrgId !== tenantId) {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_SCOPE_MISMATCH', `bind command for run ${runId} declares org ${scopeOrgId} outside tenant ${tenantId}`);
    }
    const createdAt = new Date().toISOString();
    const encoded = encodeBindCommand({
      schema: 'dsh.run-command/1',
      kind: BIND_KNOWLEDGE_KIND,
      runId,
      expectedRevision,
      tenantId,
      // 同 Work 同场景的不同岗位不得重用同一 bindId。重放读取同一条持久化请求，不重算键。
      request: { ...request, idempotencyKey: 'bind:run:' + knowledgeDigest({ runId, key: request.idempotencyKey }) },
    });
    const messageId = `bind-${runId}`;
    // W3：租户随 record 交给 runCommandEnqueue，意图七列由队列层按同一 buildCommandIntent 落齐。
    this.store.runCommandEnqueue({
      messageId,
      kind: BIND_KNOWLEDGE_KIND,
      runId,
      idempotencyKey: `bind:${runId}`,
      payloadVersion: encoded.payloadVersion,
      payloadDigest: encoded.payloadDigest,
      payload: encoded.payload,
      expectedRevision,
      tenantId,
      createdAt,
    });
  }
  /** 命令端口的绑定尝试：复用同步绑定核心，策略与项目作用域先短路，抛错按三值 BindAttempt
   *  落定（unavailable 重试、invalid 失败关闭）。 */
  private bindKnowledgeAttempt(request: RunKnowledgeBindingRequest): BindAttempt | Promise<BindAttempt> {
    if (this.knowledgeBindingPolicy === 'unconfigured') {
      return { kind: 'invalid', code: 'RUN_KNOWLEDGE_BINDING_MISSING' };
    }
    if (request.projectId.trim().length === 0) {
      return { kind: 'invalid', code: 'RUN_KNOWLEDGE_BINDING_MISSING' };
    }
    try {
      const app = this.registry.get(request.appId, request.appVersion);
      if (this.knowledgeCommandBinder) {
        return this.knowledgeCommandBinder(request).then((binding): BindAttempt => {
          this.validateRunKnowledgeBinding(binding, app, request.pluginId, request.projectId, request.scope, request.scenario);
          return { kind: 'bound', binding };
        }).catch(bindAttemptOf);
      }
      const { binding } = this.acquireKnowledgeBinding(request, app, request.projectId, request.scope);
      return { kind: 'bound', binding };
    } catch (error) {
      return bindAttemptOf(error);
    }
  }
  /** W3 绑定命令租户（既有本地租户规则）：租户来自部署 knowledgeScope 与可信 principal.orgId
   *  的既有收敛（effectiveKnowledgeScope，自带越权 KNOWLEDGE_SCOPE_ESCALATION 与缺范围
   *  KNOWLEDGE_SCOPE_UNAVAILABLE 守卫）；只有明确本地模式（收敛后无 org）才落到 'default'。
   *  requireScope=false（不涉知识域的 Run）缺范围不挡创建，越权守卫照常生效，同样落 'default'。 */
  private bindCommandTenantId(principal: Principal, requireScope = true): string {
    return this.effectiveKnowledgeScope(principal, requireScope).orgId ?? 'default';
  }
  /** W3：取该 Run 唯一的绑定命令中仍被本拍认领（CLAIMED）的持久消息；取不到返回 undefined。
   *  写回围栏需要完整消息（claim_epoch/payload_digest 等锁内核对项），租户也只取这条持久
   *  消息行上的 tenantId（org_id 列），不取认领 worker 的身份。 */
  private claimedBindCommandMessage(runId: string): RunCommandMessage | undefined {
    return this.store
      .runCommandList(runId)
      .find((message) => message.kind === BIND_KNOWLEDGE_KIND && message.state === 'CLAIMED');
  }
  /** W3 围栏内的绑定写回：真实写回与 bindId→runId 登记（KNW-12）都包在
   *  withCommandEffect 的锁内核对之后、同一事务里；取绑定（远程）不在此事务。租户取持久
   *  消息行，锁内核对 expectedRevision 与绑定租户；无认领行或无租户零写回按 CONFLICT 留
   *  审计，绝不误报 APPLIED。 */
  private applyKnowledgeBindingFenced(runId: string, binding: RunKnowledgeBindingResult, now: string): BindApplyOutcome {
    const message = this.claimedBindCommandMessage(runId);
    if (message === undefined) return 'CONFLICT';
    const tenantId = message.tenantId;
    if (tenantId === undefined || tenantId.length === 0) return 'CONFLICT';
    const effect = this.store.transaction(() => {
      this.bindTenantContext(tenantId);
      return withCommandEffect(this.knowledgeConn(), message, tenantId, () => {
        const applied = this.runs.applyKnowledgeBinding(runId, binding, now);
        // KNW-12：绑定写回与 bindId→runId 登记同事务完成，派发前据此取绑定。
        if (applied === 'APPLIED' || applied === 'SAME') this.registerBindingForRun(runId, binding);
        return applied;
      });
    });
    // FENCED（围栏不符/效果不明，零写回）：不得折算 STALE 落 DONE 后 ACK——抛错交处理器
    // 按退避重试（重试预算耗尽才 DEAD），写回留待围栏恢复。
    if (effect === 'FENCED') {
      throw new PlatformError('RUN_COMMAND_EFFECT_FENCED', `bind write-back fenced for message ${message.messageId} (run ${runId}): claim/state/tenant/intent mismatch, nothing written`);
    }
    return bindApplyOutcomeOfEffect(effect);
  }
  /** W3：事务内绑定 RLS 租户上下文（参数化 set_config，is_local=true 随事务结束失效）。
   *  上下文已设置且与本次租户不同即拒绝（防串租户）；同租户或未设置才放行。 */
  private bindTenantContext(tenantId: string): void {
    const conn = this.knowledgeConn();
    const current = conn.prepare("SELECT current_setting('app.org_id', true) AS org_id").get() as
      | { org_id?: unknown }
      | undefined;
    const existing = current?.org_id === null || current?.org_id === undefined ? undefined : String(current.org_id);
    if (existing !== undefined && existing.length > 0 && existing !== tenantId) {
      throw new PlatformError('RUN_KNOWLEDGE_TENANT_CONTEXT_MISMATCH', `rls tenant context already ${existing}, refusing to bind ${tenantId}`);
    }
    conn.prepare("SELECT set_config('app.org_id', ?, true)").get(tenantId);
  }
  /** 把仍在排队的 Run 结为失败（绑定命令失败关闭）：只在当前状态仍是 QUEUED 时按当前修订号
   *  关闭，其余状态一律不动。 */
  private failQueuedRun(runId: string, code: string, owner: Principal): void {
    const run = this.store.runGet(runId);
    if (run === undefined || run.snapshot.state !== 'QUEUED') return;
    this.fail(runId, run.snapshot.revision, code, owner);
  }
  /** 命令处理器的审计端口：事件名做动作、runId 做对象、其余字段进详情。
   *  ENG-04：详情来自命令事件（形状不固定），统一走脱敏出口。 */
  private auditRunCommandEvent(owner: Principal, event: Record<string, unknown>): void {
    const { event: action, runId, ...details } = event;
    this.auditWithRedaction(owner.actorId, String(action), String(runId ?? ''), details);
  }
  /** W3 调度租户来源（按部署 knowledgeScope 授权派生，不新增端点不擅加权限）：store 层无
   *  租户注册表，租户与 bindCommandTenantId 同一收敛——local/未配置落 'default'；enterprise
   *  带 orgId 即部署 org；enterprise 无 orgId（区域顶）时从发件箱到期消息的活跃 org 去重
   *  查询派生（RUN_COMMAND_DUE_FILTER_SQL 同源过滤，含旧无归属 bind 禁令），租户行上自己
   *  带的 org_id 就是该租户被授权入队的凭据。 */
  private runCommandTenantIds(now: string): string[] {
    const scope = this.knowledgeScope;
    if (scope === undefined || scope.mode === 'local') return ['default'];
    if (scope.orgId !== undefined) return [scope.orgId];
    const conn = this.knowledgeConn();
    ensureRunCommandIntentColumns(conn);
    // C-19：跨租户发现走专用只读视图（视图属主具 BYPASSRLS，见 pg/rls-policies.sql），
    // 不再直接查 RLS 租户表——受限连接未绑租户时旧查询恒零行，区域顶部署永不消费。
    const rows = conn
      .prepare('SELECT DISTINCT org_id FROM run_command_due_orgs WHERE next_attempt_at<=?')
      .all(now) as Array<{ org_id?: unknown }>;
    return [...new Set(rows.map((row) => String(row.org_id ?? '')).filter((orgId) => orgId.length > 0))];
  }
  /** 单租户的命令拍：ports 按 W3 RLS 围栏带上 tenantId 构建，处理器与绑定命令处理器逐租户
   *  独立装配（BIND_KNOWLEDGE_KIND 登记挂在各自 processor 上，互不共享）。 */
  private async processRunCommandsForTenant(
    owner: Principal,
    tenantId: string,
    batchSize: number,
    now: () => string,
  ): Promise<RunCommandTick> {
    const ports = createRunCommandProcessorPorts(this.store, {
      workerId: owner.actorId,
      leaseMs: RUN_COMMAND_LEASE_MS,
      tenantId,
    });
    const processor = createRunCommandProcessor(ports, {
      workerId: owner.actorId,
      leaseMs: RUN_COMMAND_LEASE_MS,
      maxAttempts: OUTBOX_MAX_ATTEMPTS,
      batchSize,
      backoffMs: commandBackoffMs,
    });
    processor.register(
      BIND_KNOWLEDGE_KIND,
      createBindKnowledgeHandler(
        createBindKnowledgeHandlerPorts({
          bind: (request) => this.bindKnowledgeAttempt(request),
          apply: (runId, binding) => this.applyKnowledgeBindingFenced(runId, binding, now()),
          failRun: (runId, code) => this.failQueuedRun(runId, code, owner),
          audit: (event) => this.auditRunCommandEvent(owner, event),
          ...(this.serviceIdentity !== undefined ? { serviceIdentity: this.serviceIdentity } : {}),
          backoffMs: commandBackoffMs,
          now,
        }),
      ),
    );
    return processor.tick(now());
  }
  /** 绑定命令拍（调度器调用）：授权 run.dispatch 后按部署 knowledgeScope 授权来源逐租户
   *  处理到期的 run.bind-knowledge 命令——每租户各建 ports 串行处理；单租户失败记审计与
   *  计数后继续，不阻断其他租户。 */
  async processRunCommands(
    owner: Principal,
    options: { limit?: number; now?: () => string } = {},
  ): Promise<RunCommandTick> {
    this.policy.authorize(owner, 'run.dispatch');
    const now = options.now ?? (() => new Date().toISOString());
    const batchSize = Math.min(Math.max(options.limit ?? 1, 1), 100);
    const tick: RunCommandTick = { reclaimed: 0, claimed: 0, done: 0, retried: 0, dead: 0 };
    for (const tenantId of this.runCommandTenantIds(now())) {
      try {
        const one = await this.processRunCommandsForTenant(owner, tenantId, batchSize, now);
        tick.reclaimed += one.reclaimed;
        tick.claimed += one.claimed;
        tick.done += one.done;
        tick.retried += one.retried;
        tick.dead += one.dead;
      } catch (error) {
        metrics.counter('platform_run_command_tenant_tick_failed');
        this.auditWithRedaction(owner.actorId, 'run.command.tenant_tick_failed', tenantId, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return tick;
  }
  /** 绑定死信扫尾拍（调度器调用）：已转死信的绑定命令把仍在排队的 Run 关闭为服务不可用，
   *  返回实际关闭条数。 */
  async failClosedDeadBinds(owner: Principal, limit = 100): Promise<number> {
    const ports = createBindSweepPorts({
      deadBindCommands: (count) => this.store.runCommandDead(BIND_KNOWLEDGE_KIND, count),
      runStateAndRevision: (runId) => {
        const run = this.store.runGet(runId);
        return run === undefined ? undefined : { state: run.snapshot.state, revision: run.snapshot.revision };
      },
      failRun: (runId, code) => this.failQueuedRun(runId, code, owner),
      audit: (event) => this.auditRunCommandEvent(owner, event),
    });
    return failClosedDeadBindCommands(ports, limit);
  }
  /** 该 Run 的绑定命令是否仍未决（PENDING 或 CLAIMED）：队形泵据此推迟派发。 */
  runBindingPending(runId: string): boolean {
    return this.store
      .runCommandList(runId)
      .some(
        (message) =>
          message.kind === BIND_KNOWLEDGE_KIND && (message.state === 'PENDING' || message.state === 'CLAIMED'),
      );
  }
  async dispatchOutbox(
    owner: Principal,
    options: { limit?: number; now?: Date } = {},
  ): Promise<{ claimed: number; dispatched: number; retried: number; dead: number; skipped: number; noExecutor: number }> {
    this.policy.authorize(owner, 'run.dispatch');
    // Without any executor at all, claiming messages would only burn their attempt budget. Leave
    // them queued so configuring the worker later resumes dispatch instead of dead-lettering.
    if (!this.executor && this.executorsByDigest.size === 0) throw new PlatformError('EXECUTOR_NOT_CONFIGURED');
    // Capacity is checked before claiming: a capped control plane leaves messages PENDING with
    // their attempt budget intact, and resumes as soon as a launch settles.
    let capacity = Math.min(Math.max(options.limit ?? 1, 1), 100);
    if (this.maxConcurrentRuns > 0) {
      const open = this.store.openAttempts(this.maxConcurrentRuns + 1).length;
      if (open >= this.maxConcurrentRuns) {
        metrics.counter('platform_outbox_capacity_deferred');
        return { claimed: 0, dispatched: 0, retried: 0, dead: 0, skipped: 0, noExecutor: 0 };
      }
      capacity = Math.min(capacity, this.maxConcurrentRuns - open);
    }
    const limit = capacity;
    const now = options.now ?? new Date();
    // 全局停止激活期间不认领：认领会白扣 attempts 并把这些消息推向后来的死信。
    if (this.globalStopActive()) {
      metrics.counter('platform_outbox_global_stop_deferred');
      return { claimed: 0, dispatched: 0, retried: 0, dead: 0, skipped: 0, noExecutor: 0 };
    }
    // EL06J：每批认领用唯一随机 UUID 作为 claimed_by（非权限凭据，审计仍记 owner.actorId），
    // 所有结算分支统一走 outboxSettleFenced 的行锁围栏；旧持有者晚到只零写并留迟到审计。
    const claimToken = randomUUID();
    const claimed = this.store.outboxClaim(claimToken, now.toISOString(), limit, OUTBOX_CLAIM_TTL_MS);
    const result = { claimed: claimed.length, dispatched: 0, retried: 0, dead: 0, skipped: 0, noExecutor: 0 };
    const targetOf = (message: { messageId: string; runId: string; attempts: number }) => ({
      messageId: message.messageId,
      runId: message.runId,
      claimedBy: claimToken,
      actorId: owner.actorId,
      attempts: message.attempts,
    });
    const noteLate = () => { metrics.counter('platform_outbox_late_receipt'); };
    const settleRedelivery = (
      target: ReturnType<typeof targetOf>,
      verdict: ReturnType<typeof classifyDispatchRedelivery>,
      nextAttemptAt: string,
      activeReason?: string,
    ): 'duplicate' | 'completed' | 'parked' | 'late' => {
      // 共用结算分支（EL06K）：已终态→同事务 duplicate audit；取消→只 DONE；活跃→退避 park。
      if (verdict.outcome === 'terminal') {
        return settleOutboxDuplicateSuppressed(this.store, target, verdict.reason) ? 'duplicate' : 'late';
      }
      if (verdict.outcome === 'cancelled') {
        return settleOutboxComplete(this.store, target) ? 'completed' : 'late';
      }
      return settleOutboxPark(this.store, target, activeReason ?? verdict.reason, nextAttemptAt) ? 'parked' : 'late';
    };
    // EL06K：自动处置只在围栏成功持有并提交后执行；失败不二次结算、不中断批。
    // 处置失败与失败审计再失败均只累计脱敏计数，批尾统一抛固定脱敏错误。
    const dispositionFailures = { count: 0, auditFailed: 0 };
    const afterCommitDisposition = (
      input: { code: 'RUN_DECISION_PARKED' | 'RUN_DISPATCH_DEAD_LETTERED'; outcome: 'BLOCKED' | 'FAILED'; objectId: string; basis: string[]; evidenceRefs: string[] },
      messageId: string,
    ): void => {
      try {
        this.recordAutoDispositionFor(owner, input, true);
      } catch {
        dispositionFailures.count++;
        metrics.counter('platform_outbox_auto_disposition_failed');
        try {
          // 只记稳定字段，不记任意异常字段/底层错误，避免泄露与重复审计。
          this.store.audit(owner.actorId, 'OUTBOX_AUTO_DISPOSITION_FAILED', input.objectId, {
            messageId,
            code: input.code,
          });
        } catch {
          dispositionFailures.auditFailed++;
          metrics.counter('platform_outbox_auto_disposition_audit_failed');
        }
      }
    };
    const deadMissingRun = (message: { messageId: string; runId: string; attempts: number }, target: ReturnType<typeof targetOf>): void => {
      const settledMissing = settleOutboxDead(this.store, target, 'RUN_NOT_FOUND', (fence) => {
        fence.audit(owner.actorId, 'RUN_DISPATCH_DEAD_LETTERED', message.runId, {
          messageId: message.messageId, code: 'RUN_NOT_FOUND', attempts: message.attempts,
        });
      });
      if (!settledMissing) { noteLate(); return; }
      metrics.counter('platform_outbox_dead', { code: 'RUN_NOT_FOUND' });
      this.log.warn('outbox.dead_letter', { runId: message.runId, code: 'RUN_NOT_FOUND', attempts: message.attempts });
      result.dead++;
    };
    for (const message of claimed) {
      const target = targetOf(message);
      let run: RunRecord;
      try {
        run = this.runs.get(message.runId);
      } catch {
        deadMissingRun(message, target);
        continue;
      }
      if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(run.snapshot.state) || run.snapshot.cancelRequested) {
        const verdict = classifyDispatchRedelivery(run.snapshot);
        const delay = outboxBackoffMs(message.attempts, OUTBOX_RETRY_BASE_MS, OUTBOX_RETRY_MAX_MS);
        const outcome = settleRedelivery(target, verdict, new Date(now.getTime() + delay).toISOString(), `RUN_CANCEL_PENDING:${verdict.reason}`);
        if (outcome === 'late') noteLate();
        else {
          if (outcome === 'parked') metrics.counter('platform_outbox_cancel_parked', { reason: verdict.reason });
          result.skipped++;
        }
        continue;
      }
      try {
        // W3: resolve this run's own frozen bundle and its registered executor BEFORE any attempt
        // is spent. No registered executor for this exact bundle → atomically park the message:
        // the claimed attempt is refunded, last_error keeps the reason verbatim, and
        // next_attempt_at moves back so due, healthier messages go first. The run stays QUEUED.
        const app = this.registry.get(run.appId, run.appVersion);
        const bundle = app.plan.runtimeBundleDigest;
        if (!this.resolveExecutor(app).executor) {
          const delay = outboxBackoffMs(message.attempts, OUTBOX_RETRY_BASE_MS, OUTBOX_RETRY_MAX_MS);
          const parked = settleOutboxPark(this.store, target, `EXECUTOR_UNAVAILABLE: bundle ${bundle}`, new Date(now.getTime() + delay).toISOString());
          if (parked) {
            metrics.counter('platform_outbox_no_executor');
            result.noExecutor++;
          } else noteLate();
          continue;
        }
        await this.dispatchRun(run.runId, run.snapshot.revision, owner);
        // 全局停止挡下的派发已在 dispatchRun 内把消息记为 DEAD（原因码逐字保留，解除时按它重新
        // 武装）：不能再标 DONE，否则解除后无法重启这条受阻派发。
        if (this.store.outboxGet(message.messageId)?.state === 'DEAD') {
          result.dead++;
          continue;
        }
        const settledComplete = settleOutboxComplete(this.store, target);
        if (settledComplete) result.dispatched++; else noteLate();
      } catch (error) {
        // 围栏结算失败已整体回滚，绝不能在这里换别的分支二次结算（禁先记账/重复记账）。
        if (error instanceof OutboxSettlementError) throw error;
        const code = error instanceof PlatformError || error instanceof RunError ? error.code : 'DISPATCH_FAILED';
        const delay = outboxBackoffMs(message.attempts, OUTBOX_RETRY_BASE_MS, OUTBOX_RETRY_MAX_MS);
        // 等人工裁决与抽检挂起都不是失败：消息挂回 PENDING、下次尝试时间后移，不扣 attempts、不计死信。
        if (code === RUN_DECISION_PENDING || code === DECISION_PACKAGE_PENDING ||
            code === SPOT_CHECK_HOLD_REASON || code === 'RUN_FORMATION_LEAD_PENDING' ||
            PlatformControlService.isFormationClaimException(code)) {
          // A01-W1b r2：真正等待与异常认领共用 park 围栏（退款延期、不放行）；message.lastError
          // 变化才在围栏内补一条现有 RUN_DISPATCH_DEFERRED 审计（按 runId、只记稳定字段脱敏可见），
          // 同原因重复挂起不刷审计，避免重复噪声。
          const auditOnReasonChange = message.lastError !== code;
          const parked = settleOutboxPark(this.store, target, code, new Date(now.getTime() + delay).toISOString(), (fence) => {
            if (!auditOnReasonChange) return;
            fence.audit(owner.actorId, 'RUN_DISPATCH_DEFERRED', run.runId, {
              messageId: message.messageId, reason: code, attempts: message.attempts,
            });
          });
          if (parked) {
            // 围栏内仅同步结算；等人工裁决是系统自行决定的推迟（处置本身不变）；抽检挂起、主责未完成
            // 与队形认领异常没有对应处置码，只挂起不记录。自动处置须在围栏成功持有并提交后执行。
            if (code !== SPOT_CHECK_HOLD_REASON && code !== 'RUN_FORMATION_LEAD_PENDING' &&
                !PlatformControlService.isFormationClaimException(code)) {
              afterCommitDisposition({
                code: 'RUN_DECISION_PARKED',
                outcome: 'BLOCKED',
                objectId: run.runId,
                basis: [code, `ATTEMPTS:${message.attempts}`],
                evidenceRefs: [`run:${run.runId}/outbox/${message.messageId}`],
              }, message.messageId);
            }
            metrics.counter('platform_outbox_parked', { code });
            result.skipped++;
          } else noteLate();
          continue;
        }
        // EL06K：dispatchRun 可能已保守收口（UNKNOWN/FAILED/CANCELLED）或取消中仍活跃。
        // 共用结算分支：终态同事务 duplicate audit、取消只 DONE、活跃退避 park（重读缺失/异常与 stale 区分）。
        let current: RunRecord | undefined;
        let rereadFailure: unknown;
        try {
          current = this.runs.get(run.runId);
        } catch (rereadError) {
          rereadFailure = rereadError;
        }
        if (current === undefined) {
          if (rereadFailure instanceof PlatformError && rereadFailure.code === 'RUN_NOT_FOUND') {
            deadMissingRun(message, target);
          } else {
            const redeferred = settleOutboxPark(this.store, target, `${code}:RUN_REREAD_FAILED`, new Date(now.getTime() + delay).toISOString());
            if (redeferred) result.retried++; else noteLate();
          }
          continue;
        }
        const verdict = classifyDispatchRedelivery(current.snapshot);
        if (verdict.outcome !== 'active' || current.snapshot.cancelRequested) {
          const outcome = settleRedelivery(target, verdict, new Date(now.getTime() + delay).toISOString(), `RUN_CANCEL_PENDING:${verdict.reason}`);
          if (outcome === 'late') noteLate();
          else {
            if (outcome === 'parked') metrics.counter('platform_outbox_cancel_parked', { reason: verdict.reason });
            result.skipped++;
          }
          continue;
        }
        if (code === 'RUN_REVISION_STALE' || code === 'RUN_DISPATCH_STATE_INVALID') {
          const deferred = settleRedelivery(target, verdict, new Date(now.getTime() + delay).toISOString(), `${code}:${verdict.reason}`);
          if (deferred === 'parked') result.retried++; else noteLate();
          continue;
        }
        const permanent =
          code === 'APP_RELEASE_NOT_ACTIVE' ||
          code === 'APP_RELEASE_NOT_APPROVED' ||
          code === 'APP_RELEASE_APPROVAL_EXPIRED' ||
          code === 'APP_APPROVAL_DIGEST_MISMATCH' ||
          code === 'WORK_ARCHIVED' ||
          code === 'RUN_CANCEL_REQUESTED' ||
          code === 'RUN_TERMINAL' ||
          code === 'RUN_NOT_FOUND';
        if (permanent || message.attempts >= OUTBOX_MAX_ATTEMPTS) {
          const dead = settleOutboxDead(
            this.store,
            target,
            `${code}: ${error instanceof Error ? error.message : 'UNKNOWN'}`,
            (fence) => {
              // 围栏内仅同步审计；自动处置须在围栏成功持有并提交后执行。
              fence.audit(owner.actorId, 'RUN_DISPATCH_DEAD_LETTERED', run.runId, {
                messageId: message.messageId, code, attempts: message.attempts,
              });
            },
          );
          if (!dead) { noteLate(); continue; }
          afterCommitDisposition({
            code: 'RUN_DISPATCH_DEAD_LETTERED',
            outcome: 'FAILED',
            objectId: run.runId,
            basis: [code, `ATTEMPTS:${message.attempts}`],
            evidenceRefs: [`run:${run.runId}/outbox/${message.messageId}`],
          }, message.messageId);
          metrics.counter('platform_outbox_dead', { code });
          this.log.warn('outbox.dead_letter', { runId: run.runId, code, attempts: message.attempts });
          result.dead++;
          continue;
        }
        const retried = settleOutboxRetry(
          this.store,
          target,
          `${code}: ${error instanceof Error ? error.message : 'UNKNOWN'}`,
          new Date(now.getTime() + delay).toISOString(),
        );
        if (!retried) { noteLate(); continue; }
        metrics.counter('platform_outbox_retry', { code });
        this.log.warn('outbox.retry', { runId: run.runId, code, attempts: message.attempts, delayMs: delay });
        result.retried++;
      }
    }
    if (dispositionFailures.count > 0) {
      // AC 已提交、不重结不误记迟到；批内已全部继续处理，批尾只抛固定脱敏错误+计数。
      throw new PlatformError(
        'OUTBOX_AUTO_DISPOSITION_FAILED',
        `auto disposition failed: count=${dispositionFailures.count}, auditFailed=${dispositionFailures.auditFailed}`,
      );
    }
    return result;
  }
  outboxForRun(runId: string, principal: Principal): OutboxMessage | null {
    this.getRun(runId, principal);
    return this.store.outboxForRun(runId) ?? null;
  }
  outboxStatus(principal: Principal): Record<string, number> {
    this.policy.authorize(principal, 'run.read');
    return this.store.outboxCounts();
  }

  // ── D26: outbox 对账（滞留 / 重复投影）────────────────────────────────────────
  /**
   * Server-side reconciliation view over both durable outboxes. It is an HONEST, bounded view,
   * not a full dump:
   *  - dispatch outbox: every scanned run contributes its latest message row (the store's read
   *    surface is per-run), so overdue pending rows, stale claims, retrying rows and dead letters
   *    are listed with the run they belong to;
   *  - knowledge capture outbox: the store exposes state counts only — the report says so instead
   *    of implying a per-row listing it cannot see;
   *  - duplicate projections: runs sharing one (appId, idempotencyKey) are reported (a unique
   *    index makes this impossible — a non-empty result is a real integrity finding), and the
   *    deduplicated knowledge re-enqueue attempts recorded by the capture outbox are listed.
   * Project-scoped principals only see their own runs and only window-derived counts.
   */
  outboxReconciliation(
    principal: Principal,
    options: { limit?: number; now?: Date } = {},
  ): OutboxReconciliation {
    this.policy.authorize(principal, 'run.reconcile');
    const now = options.now ?? new Date();
    const nowIso = now.toISOString();
    const limit = Math.min(Math.max(options.limit ?? 500, 1), 2_000);
    const scope = this.visibleProjectIds(principal);
    const scanned = this.scanRunOutboxMessages(limit, scope ?? undefined);
    const items: OutboxBacklogItem[] = [];
    for (const entry of scanned.entries) {
      const { run, message } = entry;
      if (!message) continue;
      const overdue = message.state === 'PENDING' && message.nextAttemptAt <= nowIso;
      const staleClaim =
        message.state === 'CLAIMED' &&
        message.claimExpiresAt !== undefined &&
        message.claimExpiresAt <= nowIso;
      items.push({
        runId: run.runId,
        workId: run.workId ?? null,
        appId: run.appId,
        appVersion: run.appVersion,
        runState: run.snapshot.state,
        messageId: message.messageId,
        kind: message.kind,
        state: message.state,
        attempts: message.attempts,
        nextAttemptAt: message.nextAttemptAt,
        claimExpiresAt: message.claimExpiresAt ?? null,
        claimedBy: message.claimedBy ?? null,
        lastError: message.lastError ?? null,
        updatedAt: message.updatedAt,
        overdue,
        staleClaim,
        retrying: message.state === 'PENDING' && message.attempts > 0,
      });
    }
    const deadLetters = items.filter((item) => item.state === 'DEAD');
    const overdue = items.filter((item) => item.overdue);
    const staleClaims = items.filter((item) => item.staleClaim);
    const retrying = items.filter((item) => item.retrying);
    // Duplicate idempotency keys over the scanned window: the store's unique index makes this a
    // zero-length list; anything else means the ledger diverged and must be reported, not hidden.
    const byKey = new Map<string, { appId: string; idempotencyKey: string; runIds: string[] }>();
    for (const run of scanned.runs) {
      if (!run.idempotencyKey) continue;
      const key = `${run.appId}\u0000${run.idempotencyKey}`;
      const group = byKey.get(key) ?? { appId: run.appId, idempotencyKey: run.idempotencyKey, runIds: [] };
      group.runIds.push(run.runId);
      byKey.set(key, group);
    }
    const duplicateKeys = [...byKey.values()].filter((group) => group.runIds.length > 1);
    // Deduplicated knowledge projection attempts (same (kind,eventId) re-enqueued): recorded by
    // the capture outbox as an audit fact; the projection itself was delivered once.
    const scannedRunIds = new Set(scanned.runs.map((run) => run.runId));
    const knowledgeRedeliveries = this.store
      .auditList(0, 100)
      .items
      .filter((entry) => entry.action === 'KNOWLEDGE_CAPTURE_DUPLICATE_ENQUEUE')
      .filter((entry) => scope === null || scannedRunIds.has(entry.target))
      .map((entry) => ({
        eventId: entry.target,
        at: entry.createdAt,
        kind: String((entry.details as { kind?: unknown } | null)?.kind ?? 'unknown'),
      }));
    const knowledgeCounts = scope === null ? this.captureOutboxCounts() : null;
    const dispatchCounts = scope === null ? this.store.outboxCounts() : null;
    const findings: string[] = [];
    if (deadLetters.length) findings.push(`派发死信 ${deadLetters.length} 条待人工重放`);
    if (overdue.length) findings.push(`到期未派发（滞留）${overdue.length} 条`);
    if (staleClaims.length) findings.push(`认领租约过期（可能半途中断）${staleClaims.length} 条`);
    if (retrying.length) findings.push(`退避重试中 ${retrying.length} 条`);
    if (duplicateKeys.length) findings.push(`幂等键重复 ${duplicateKeys.length} 组（唯一索引本应阻止）`);
    if (knowledgeCounts && (knowledgeCounts.DEAD ?? 0) > 0) findings.push(`知识捕获死信 ${knowledgeCounts.DEAD} 条`);
    return {
      generatedAt: nowIso,
      window: {
        scannedRuns: scanned.runs.length,
        totalRuns: scanned.total,
        truncated: scanned.truncated,
        limit,
        messagesPerRun: 'latest-only',
        note: '派发 outbox 的读面按 Run 取最新一条消息；窗口外 Run 不在本视图内。',
      },
      dispatch: {
        counts: dispatchCounts,
        countsScope: dispatchCounts ? 'deployment' : 'window-only(项目受限身份)',
        items,
        deadLetters,
        overdue: overdue.length,
        staleClaims: staleClaims.length,
        retrying: retrying.length,
        runsWithoutMessage: scanned.entries.filter((entry) => !entry.message).length,
      },
      knowledgeCapture: {
        counts: knowledgeCounts,
        countsScope: knowledgeCounts ? 'deployment' : 'unavailable(项目受限身份)',
        note: '知识捕获 outbox 的持久层只开放状态计数；历史数据隔离保留；旧捕获与重放协议已禁用。',
      },
      duplicates: {
        idempotencyKeys: duplicateKeys,
        knowledgeRedeliveries,
        note: '重复投影=同一幂等键被去重记录的事实；去重本身不产生第二次执行或第二次交付。',
      },
      verdict: {
        clean: findings.length === 0,
        findings,
        limits: [
          '知识捕获 outbox 无逐行清单（持久层仅状态计数）',
          '派发 outbox 只列每个 Run 的最新消息',
          `窗口扫描上限 ${limit} 个 Run${scanned.truncated ? '（已截断）' : ''}`,
        ],
      },
    };
  }
  /**
   * Operator/service replay of dispatch dead letters. Only the identity allowed to dispatch
   * ('run.dispatch' — the supervisor/service role) may replay: a replay puts work back on the
   * dispatch queue, so it must not ride a read/operator authority. The attempt budget is reset to
   * zero and the replay itself is audited; the previous last_error stays as evidence until the
   * next attempt overwrites it.
   */
  replayDispatchDeadLetters(
    principal: Principal,
    options: { limit?: number; now?: Date } = {},
  ): { replayed: number; skipped: number; items: Array<{ runId: string; messageId: string; previousAttempts: number }> } {
    this.policy.authorize(principal, 'run.dispatch');
    const now = options.now ?? new Date();
    const limit = Math.min(Math.max(options.limit ?? 500, 1), 2_000);
    const scanned = this.scanRunOutboxMessages(limit, this.visibleProjectIds(principal) ?? undefined);
    const replayed: Array<{ runId: string; messageId: string; previousAttempts: number }> = [];
    let skipped = 0;
    for (const { run, message } of scanned.entries) {
      if (!message) continue;
      if (message.state !== 'DEAD') {
        skipped++;
        continue;
      }
      // outboxRelease decrements the attempt budget while returning the row to PENDING; call it
      // once per spent attempt so a replayed message gets the full budget back.
      for (let attempt = 0; attempt < Math.max(1, message.attempts); attempt++) {
        this.store.outboxRelease(message.messageId, `REPLAYED_BY_OPERATOR:${principal.actorId}`);
      }
      this.store.audit(principal.actorId, 'RUN_DISPATCH_REPLAYED', run.runId, {
        messageId: message.messageId,
        previousAttempts: message.attempts,
        previousError: message.lastError ?? null,
        at: now.toISOString(),
      });
      replayed.push({ runId: run.runId, messageId: message.messageId, previousAttempts: message.attempts });
      metrics.counter('platform_outbox_replayed');
    }
    return { replayed: replayed.length, skipped, items: replayed };
  }
  /** Bounded scan of runs (server-side project scope applied first) with each run's latest
   *  dispatch-outbox message. Shared by the reconciliation report and the replay verb so both
   *  see exactly the same rows. */
  private scanRunOutboxMessages(
    limit: number,
    projectIds: string[] | undefined,
  ): {
    runs: RunRecord[];
    entries: Array<{ run: RunRecord; message: OutboxMessage | undefined }>;
    total: number;
    truncated: boolean;
  } {
    const pageSize = 200;
    const runs: RunRecord[] = [];
    let total = 0;
    for (let offset = 0; offset < limit; offset += pageSize) {
      const page = this.store.runList(undefined, offset, Math.min(pageSize, limit - offset), projectIds);
      total = page.total;
      runs.push(...page.items);
      if (page.items.length < Math.min(pageSize, limit - offset)) break;
    }
    return {
      runs,
      entries: runs.map((run) => ({ run, message: this.store.outboxForRun(run.runId) })),
      total,
      truncated: total > runs.length,
    };
  }
  close(): void {
    this.closed = true;
    // Resolve every waiting SDK question before the store goes away.
    for (const record of [...this.interactionWaiters.keys()]) {
      this.interactionWaiters.get(record)?.({ cancelled: true });
    }
    this.store.close();
  }
  registerApp(draft: AppReleaseDraft, principal: Principal): AppRecord {
    this.policy.authorize(principal, 'app.register', { appId: draft?.descriptor?.appId });
    return this.registry.register(draft, principal.actorId);
  }
  getApp(appId: string, appVersion: string, principal: Principal): AppRecord {
    this.policy.authorize(principal, 'app.read', { appId });
    return this.registry.get(appId, appVersion);
  }
  listApps(state: AppState | undefined, principal: Principal): AppRecord[] {
    this.policy.authorize(principal, 'app.read');
    return this.latestReleasePerApp(this.registry.list(state));
  }
  /** 应用列表出口去重：同一 appId 只保留最新版本；同版本并存时 ACTIVE 优先于 REVOKED。
   *  `/api/apps` 与工作台 bootstrap（workbenchApps）都经此收口，旧版本行不再重复出现。 */
  private latestReleasePerApp(apps: readonly AppRecord[]): AppRecord[] {
    const latest = new Map<string, AppRecord>();
    for (const app of apps) {
      const current = latest.get(app.appId);
      if (current === undefined) {
        latest.set(app.appId, app);
        continue;
      }
      const byVersion = this.compareAppVersions(app.appVersion, current.appVersion);
      if (byVersion > 0 || (byVersion === 0 && current.state !== 'ACTIVE' && app.state === 'ACTIVE')) {
        latest.set(app.appId, app);
      }
    }
    return [...latest.values()];
  }
  /** 点分段版本比较：数字段按数值比（0.9 < 0.10），非数字段按字典序，缺段视为最小。 */
  private compareAppVersions(a: string, b: string): number {
    const rank = (segment: string | undefined): [number, string] => {
      if (segment === undefined || segment === '') return [0, ''];
      const numeric = Number(segment);
      return Number.isFinite(numeric) ? [numeric, ''] : [0, segment];
    };
    const sa = a.split('.');
    const sb = b.split('.');
    for (let i = 0; i < Math.max(sa.length, sb.length); i += 1) {
      const [na, ta] = rank(sa[i]);
      const [nb, tb] = rank(sb[i]);
      if (na !== nb) return na < nb ? -1 : 1;
      if (ta !== tb) return ta < tb ? -1 : 1;
    }
    return 0;
  }
  availableModels(appId: string, appVersion: string, principal: Principal) {
    const app = this.registry.active(appId, appVersion);
    this.policy.authorize(principal, 'app.read', { appId });
    const { catalog, entries } = this.availableForApp(app, principal);
    const preference = this.store.modelPreferenceGet(principal.actorId);
    const selectionId = preference?.selectionId ?? catalog?.defaultSelectionId ?? null;
    return {
      catalogId: catalog?.catalogId ?? null,
      catalogDigest: catalog?.catalogDigest ?? null,
      entries: entries.map((entry) => ({
        selectionId: entry.selectionId, provider: entry.provider, model: entry.model,
        displayName: entry.displayName, description: entry.description, enabled: entry.enabled,
        verification: entry.verification, capabilities: entry.capabilities,
        selected: entry.selectionId === selectionId,
      })),
      ready: entries.some((entry) => entry.selectionId === selectionId && entry.enabled),
    };
  }
  revokeApp(appId: string, appVersion: string, reason: string, principal: Principal): AppRecord {
    this.policy.authorize(principal, 'app.revoke', { appId });
    return this.registry.revoke(appId, appVersion, reason, principal.actorId);
  }

  // ── Default release pointer (W2/R6) ─────────────────────────────────────────
  /** Set the per-app default release new Works are created from. The target must be an ACTIVE
   *  registered release — a revoked version can never become default — and approved when
   *  approvals are enforced. `expectedRevision` is required: `null` initializes the pointer,
   *  a number CAS-switches it, so concurrent switches cannot silently overwrite each other.
   *  This never revokes anything; security revocation is revokeApp, a separate write action. */
  setDefaultRelease(
    appId: string,
    version: string,
    opts: { expectedRevision: number | null; reason?: string },
    principal: Principal,
  ): AppDefaultReleaseRecord {
    this.policy.authorize(principal, 'app.default.set', { appId });
    if (opts.expectedRevision !== null && !Number.isSafeInteger(opts.expectedRevision)) {
      throw new PlatformError('APP_DEFAULT_REVISION_INVALID', String(opts.expectedRevision));
    }
    const target = this.registry.get(appId, version);
    if (target.state !== 'ACTIVE') throw new PlatformError('APP_RELEASE_NOT_ACTIVE', `${appId}@${version}`);
    this.requireApproval(target);
    try {
      return this.store.transaction(() => {
        // 自治档位决策门：设默认发布是需签署的不可逆动作（目录上限 A1）；独立证据=现行批准的
        // 审批人不是当前主体（取不到审批记录为 false）。决策审计与指向写入同事务。
        const currentApproval = this.store.approvalGet(appId, target.appVersion);
        runDecisionGate({
          action: 'release.default.set',
          appId,
          scenarioId: 'default',
          principal,
          humanApproved: principal.kind === 'operator',
          independentEvidence: currentApproval !== undefined && currentApproval.approvedBy !== principal.actorId,
          switches: this.decisionSwitches,
          now: new Date().toISOString(),
        }, this.decisionGatePorts());
        const next = this.store.defaultReleaseSet(
          appId,
          target.appVersion,
          target.releaseDigest,
          principal.actorId,
          new Date().toISOString(),
          opts.expectedRevision,
        );
        if (!next) throw new PlatformError('APP_DEFAULT_REVISION_STALE', `${appId} 默认指向已被并发切换，请读取当前指向后重试`);
        this.store.audit(principal.actorId, 'APP_DEFAULT_RELEASE_SET', `${appId}@${target.appVersion}`, {
          releaseDigest: target.releaseDigest,
          revision: next.revision,
          ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
        });
        return next;
      });
    } catch (error) {
      // 缺人工批准：本次指向切换不生效（事务已回滚），开一个 A1 决定包等裁决后重试。
      this.throwPendingForRelease(error, {
        runId: releaseDecisionRunId(appId, target.appVersion),
        scenarioId: 'default',
        action: 'release.default.set',
        subject: `设默认发布需人工批准：${appId}@${target.appVersion}`,
      }, principal);
    }
  }
  /** Current default pointer of one app (null before the first selection). */
  defaultRelease(appId: string, principal: Principal): AppDefaultReleaseRecord | null {
    this.policy.authorize(principal, 'app.read', { appId });
    return this.store.defaultReleaseGet(appId) ?? null;
  }

  /**
   * D26: the candidate-freeze input list. It reads every component from its authoritative
   * server-side record — ACTIVE releases and their plans from the registry, default pointers and
   * release approvals from the store, the verified model catalog, and the knowledge release
   * pointers the apps bind — and hands them to the pure canonical builder. No credential is
   * read here at all (the builder additionally refuses credential-shaped keys), and no run input
   * or document body enters the artifact. Re-running against unchanged records recomputes the
   * same `manifestDigest`; `generatedAt` is outside the digest.
   */
  async candidateFreezeManifest(
    principal: Principal,
    options: { generatedAt?: string } = {},
  ): Promise<CandidateFreezeManifest> {
    this.policy.authorize(principal, 'app.read');
    this.policy.authorize(principal, 'model.read');
    const active = this.registry.list('ACTIVE');
    const revoked = this.registry.list('REVOKED');
    const apps: CandidateFreezeApp[] = active.map((app) => {
      const approval = this.store.approvalGet(app.appId, app.appVersion);
      const pluginId = app.draft.descriptor.knowledgePluginId;
      return {
        appId: app.appId,
        appVersion: app.appVersion,
        releaseDigest: app.releaseDigest,
        planDigest: app.plan.planDigest,
        runtimeBundleDigest: app.plan.runtimeBundleDigest,
        ...(app.plan.descriptorDigest !== undefined ? { descriptorDigest: app.plan.descriptorDigest } : {}),
        approval: approval
          ? {
              state: approval.state,
              revision: approval.revision,
              approvedBy: approval.approvedBy,
              approvedAt: approval.approvedAt,
              releaseDigest: approval.releaseDigest,
              ...(approval.expiresAt !== undefined ? { expiresAt: approval.expiresAt } : {}),
            }
          : null,
        knowledgePluginId: pluginId ?? null,
        capabilities: app.plan.capabilities.map((capability) => ({
          capabilityId: capability.capabilityId,
          version: capability.version,
          pluginId: capability.pluginId,
          pluginVersion: capability.pluginVersion,
          artifactDigest: capability.artifactDigest,
          protocolVersion: capability.protocolVersion,
          inputSchemaVersion: capability.inputSchemaVersion,
          outputSchemaVersion: capability.outputSchemaVersion,
        })),
      };
    });
    const defaults = this.store.defaultReleaseList().map((pointer) => ({
      appId: pointer.appId,
      appVersion: pointer.appVersion,
      revision: pointer.revision,
    }));
    const catalog = this.store.modelCatalogGet();
    const models = catalog
      ? {
          catalogId: catalog.catalogId,
          catalogDigest: catalog.catalogDigest,
          runtimeBundleDigest: catalog.runtimeBundleDigest,
          ...(catalog.defaultSelectionId !== undefined ? { defaultSelectionId: catalog.defaultSelectionId } : {}),
          entries: catalog.entries.map((entry): CandidateFreezeModelEntry => ({
            selectionId: entry.selectionId,
            provider: entry.provider,
            model: entry.model,
            adapter: entry.adapter,
            ...(entry.adapterVersion !== undefined ? { adapterVersion: entry.adapterVersion } : {}),
            enabled: entry.enabled,
            verification: entry.verification,
          })),
        }
      : null;
    // Knowledge pointers: queried only for plugins some ACTIVE app actually binds. An
    // unconfigured service and an unreachable one are both recorded honestly, never as "no pointer".
    const pluginIds = [...new Set(active
      .map((app) => app.draft.descriptor.knowledgePluginId)
      .filter((pluginId): pluginId is string => typeof pluginId === 'string' && pluginId.length > 0))].sort();
    const pointers: CandidateFreezeKnowledgePointer[] = [];
    const absent: string[] = [];
    const unavailable: string[] = [];
    let knowledgeNote: string | undefined;
    if (this.knowledgeAccess === undefined) {
      knowledgeNote = '知识权威服务未装配：本清单不声明任何知识发布指针';
    } else if (pluginIds.length > 0) {
      this.policy.authorize(principal, 'knowledge.release.read');
      for (const pluginId of pluginIds) {
        try {
          const pointer = await this.knowledgeAccess.releasePointerInfo(this.toKnowledgePrincipal(principal), pluginId);
          if (pointer) {
            pointers.push({
              pluginId,
              releaseId: pointer.releaseId,
              version: pointer.version,
              manifestDigest: pointer.manifestDigest,
            });
          } else {
            absent.push(pluginId);
          }
        } catch (error) {
          unavailable.push(pluginId);
          knowledgeNote = `知识发布指针查询失败：${error instanceof Error ? (error.message.split('\n')[0] ?? '').slice(0, 200) : 'UNKNOWN'}`;
        }
      }
    }
    return buildCandidateFreezeManifest({
      apps,
      defaults,
      models,
      knowledge: {
        configured: this.knowledgeAccess !== undefined,
        pointers,
        absent,
        unavailable,
        ...(knowledgeNote !== undefined ? { note: knowledgeNote } : {}),
      },
      excluded: {
        revokedReleases: revoked.length,
        note: '已撤权发布不进候选；记录数量以便 D30/D32 核对范围。',
      },
    }, options.generatedAt !== undefined ? { generatedAt: options.generatedAt } : {});
  }

  // ── Employee catalog (W2/R2) ────────────────────────────────────────────────
  /** Per-project catalog of what new Work may actually be created from: a release with the
   *  app's default pointer on it, ACTIVE, approved when enforcement is on, and allowed to this
   *  principal. Filtering happens before pagination; pages are keyset-keyed on appId and the
   *  items are bounded summaries — identity, display name, availability digests — never the
   *  full descriptor, result views or input schema. ACTIVE alone is not approval: entries the
   *  policy or the approval gate refuses are omitted, not errored. */
  catalogSummaries(
    projectId: string,
    cursor: string | null,
    limit: number,
    principal: Principal,
  ): {
    items: Array<{
      appId: string;
      appVersion: string;
      displayName: string;
      releaseDigest: string;
      planDigest: string;
      listingTypes?: string[];
      revision: number;
      updatedAt: string;
    }>;
    nextCursor: string | null;
  } {
    // Authorization precedes existence checks so an unknown project and a forbidden one are
    // indistinguishable in what they reveal.
    this.policy.authorize(principal, 'project.read', { projectId });
    if (!this.projects.get(projectId)) throw new PlatformError('PROJECT_NOT_FOUND', projectId);
    if (limit < 1 || limit > 100) throw new PlatformError('CATALOG_PAGE_INVALID', 'limit');
    const key = cursor ? decodeCursor(cursor) : null;
    if (cursor && (!key || key.t !== key.id)) throw new PlatformError('CATALOG_PAGE_INVALID', 'cursor');
    const pointers = new Map(this.store.defaultReleaseList().map((pointer) => [pointer.appId, pointer]));
    const entries: Array<{
      appId: string;
      appVersion: string;
      displayName: string;
      releaseDigest: string;
      planDigest: string;
      listingTypes?: string[];
      revision: number;
      updatedAt: string;
    }> = [];
    for (const app of this.registry.list('ACTIVE')) {
      const pointer = pointers.get(app.appId);
      // The pointer must name exactly this ACTIVE release; a pointer at a revoked or replaced
      // version is not creatable and is honestly omitted rather than silently re-routed.
      if (!pointer || pointer.appVersion !== app.appVersion) continue;
      if (key && app.appId <= key.t) continue;
      try {
        this.policy.authorize(principal, 'app.read', { appId: app.appId });
        this.requireApproval(app);
      } catch (error) {
        const code = error instanceof PlatformError ? error.code : '';
        if (error instanceof AuthorizationError || code === 'APP_RELEASE_NOT_APPROVED' || code === 'APP_RELEASE_APPROVAL_EXPIRED') {
          continue;
        }
        throw error;
      }
      entries.push({
        appId: app.appId,
        appVersion: app.appVersion,
        displayName: app.draft.descriptor.displayName,
        releaseDigest: app.releaseDigest,
        planDigest: app.plan.planDigest,
        ...(app.draft.descriptor.listingTypes !== undefined ? { listingTypes: app.draft.descriptor.listingTypes } : {}),
        revision: pointer.revision,
        updatedAt: pointer.updatedAt,
      });
    }
    const page = entries.slice(0, limit);
    const last = page.at(-1);
    return { items: page, nextCursor: entries.length > limit && last ? encodeCursor(last.appId, last.appId) : null };
  }
  /** Full descriptor of the selected catalog entry: chosen after the project and the expected
   *  release identity, resolved through the server-owned pointer — never from a browser-supplied
   *  version. Returns the pointer facts so the creation form can carry expectedRelease. */
  catalogRelease(appId: string, projectId: string, principal: Principal): { app: AppRecord; catalog: AppDefaultReleaseRecord } {
    this.policy.authorize(principal, 'project.read', { projectId });
    if (!this.projects.get(projectId)) throw new PlatformError('PROJECT_NOT_FOUND', projectId);
    this.policy.authorize(principal, 'app.read', { appId });
    const pointer = this.store.defaultReleaseGet(appId);
    if (!pointer) throw new PlatformError('APP_DEFAULT_RELEASE_MISSING', appId);
    const app = this.registry.active(appId, pointer.appVersion);
    this.requireApproval(app);
    return { app, catalog: pointer };
  }
  /** ACTIVE releases for the employee home surface, gated per app. The HTTP layer projects a
   *  bounded summary without the full descriptor — /api/workbench no longer ships it (W2). */
  workbenchApps(principal: Principal): AppRecord[] {
    this.policy.authorize(principal, 'app.read');
    return this.latestReleasePerApp(this.registry.list('ACTIVE').filter((app) => {
      try {
        this.policy.authorize(principal, 'app.read', { appId: app.appId });
        return true;
      } catch (error) {
        if (error instanceof AuthorizationError) return false;
        throw error;
      }
    }));
  }
  createProject(draft: ProjectDraft, principal: Principal, idempotencyKey?: string) {
    this.policy.authorize(principal, 'project.create');
    return this.projects.create(draft, principal.actorId, this.idempotencyContext(idempotencyKey, principal));
  }
  /** 创建命令的幂等上下文：租户取主体所属组织（无组织按 local），主体取 actorId。
   *  与工具面「同一键重复提交按既有 Run 拒绝」不同，命令面同键同体返回原引用、同键异体 409。 */
  private idempotencyContext(idempotencyKey: string | undefined, principal: Principal): IdempotencyContext | undefined {
    if (idempotencyKey === undefined) return undefined;
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0 || idempotencyKey.length > 200) {
      throw new PlatformError('REQUEST_JSON_INVALID', 'Idempotency-Key');
    }
    return { key: idempotencyKey, tenant: principal.orgId ?? 'local', subject: principal.actorId };
  }
  listProjects(principal: Principal) {
    this.policy.authorize(principal, 'project.read');
    return this.projects.list().filter((project) => {
      try {
        this.policy.authorize(principal, 'project.read', { projectId: project.projectId });
        return true;
      } catch (error) {
        if (error instanceof AuthorizationError) return false;
        throw error;
      }
    });
  }
  projectWorkspaces(projectId: string, principal: Principal) {
    this.policy.authorize(principal, 'workspace.read', { projectId });
    return this.projects.workspaces(projectId).filter((workspace) => {
      try {
        this.policy.authorize(principal, 'workspace.read', { projectId, workspaceId: workspace.workspaceId });
        return true;
      } catch (error) {
        if (error instanceof AuthorizationError) return false;
        throw error;
      }
    });
  }
  createWorkspace(draft: WorkspaceDraft, principal: Principal) {
    this.policy.authorize(principal, 'workspace.create', { projectId: draft?.projectId });
    return this.projects.createWorkspace(draft, principal.actorId);
  }

  // ── Project-scope authorization (W2/R2) ─────────────────────────────────────
  /** Server-resolved set of project ids this principal may see, or null when unrestricted.
   *  A deployment policy may answer directly (exact even for projects created later);
   *  otherwise the policy is probed per known project — the same filter listProjects applies.
   *  Scope comes from the policy and resource ownership, never from browser parameters. */
  private visibleProjectIds(principal: Principal): string[] | null {
    if (typeof this.policy.visibleProjects === 'function') {
      const visible = this.policy.visibleProjects(principal);
      return visible;
    }
    const all = this.projects.list();
    const visible = all.filter((project) => {
      try {
        this.policy.authorize(principal, 'project.read', { projectId: project.projectId });
        return true;
      } catch (error) {
        if (error instanceof AuthorizationError) return false;
        throw error;
      }
    });
    return visible.length === all.length ? null : visible.map((project) => project.projectId);
  }
  /** L01-C：跨服务评估的显式读取通道——只推 runId/知识目标/结局枚举的聚合账。
   *  HTTP 知识通道存在才推；文件口部署没有可写通道，跳过（评估指标留在控制面侧）。 */
  private pushKnowledgeUsage(record: RunRecord): void {
    const knowledge = runKnowledgeOf(record);
    const usages = (knowledge?.records ?? [])
      .filter((ref) =>
        typeof (ref as { knowledgeId?: unknown })?.knowledgeId === 'string' &&
        Number.isSafeInteger((ref as { revision?: unknown })?.revision))
      .map((ref) => ({
        knowledgeId: (ref as { knowledgeId: string }).knowledgeId,
        revision: (ref as { revision: number }).revision,
      }))
      .map((ref) => ({
        knowledgeId: (ref as { knowledgeId: string }).knowledgeId,
        revision: (ref as { revision: number }).revision,
        outcome: record.snapshot.state as 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN',
      }))
      .filter((usage) => usage.revision >= 1);
    if (usages.length === 0) return;
    const access = this.knowledgeAccess;
    if (!access?.recordRunUsage) return;
    // A2：入队而非 fire-and-forget。后台 replayKnowledgeUsage 周期重放；失败不丢、不阻塞终态。
    const now = new Date().toISOString();
    // KNW-13：范围维度随使用账一同入队——场景取 Run 冻结的场景事实，用途标为运行终态；
    // EDC 族在控制面没有可信观测，缺省不补值（知识侧读回按 UNKNOWN）。
    const scenarioId = runScenarioOf(record)?.id;
    const scope = {
      ...(typeof scenarioId === 'string' && scenarioId !== '' ? { scenarioId } : {}),
      purpose: 'RUN_FINAL_OUTCOME',
    };
    this.store.knowledgeUsageEnqueue({
      messageId: `ku-${record.runId}-${now}`,
      runId: record.runId,
      payload: { runId: record.runId, usages, scope },
      at: now,
    });
  }
  /** KT-3：规则级采用遥测入口（插件/宿主侧调用）。只接受标识与摘要的封闭形状
   *  （`{runId, matrixDigest, rules[]}`；规则内只有 ruleId / artifactRef / knowledgeRefs），
   *  入 usage outbox 由后台重放投递到知识权威服务；知识通道不支持规则级账时**不入队**并如实返回
   *  `queued:false`，不假装已记录。Run 不存在即 RUN_NOT_FOUND（事实必须挂到既有 Run）。 */
  recordRunRuleUsage(input: unknown): { queued: boolean; recorded: number; rules: number } {
    const parsed = parseRuleUsagePayload(input);
    this.runs.get(parsed.runId);
    const access = this.knowledgeAccess;
    if (!access?.recordRunRuleUsage) return { queued: false, recorded: 0, rules: parsed.rules.length };
    const now = new Date().toISOString();
    this.store.knowledgeUsageEnqueue({
      messageId: `kur-${parsed.runId}-${parsed.matrixDigest.slice(0, 16)}`,
      runId: parsed.runId,
      payload: { kind: 'rules', runId: parsed.runId, matrixDigest: parsed.matrixDigest, rules: parsed.rules },
      at: now,
    });
    this.store.audit('tool:dm_dvp_reconcile', 'RUN_RULE_USAGE_QUEUED', parsed.runId, {
      matrixDigest: parsed.matrixDigest,
      rules: parsed.rules.length,
      knowledgeRefs: parsed.rules.reduce((total, rule) => total + rule.knowledgeRefs.length, 0),
    });
    return { queued: true, recorded: parsed.rules.reduce((total, rule) => total + rule.knowledgeRefs.length, 0), rules: parsed.rules.length };
  }
  /** 读取某 Run 的规则级采用账（若知识通道提供只读面）；通道缺该方法时如实返回 undefined。 */
  async runRuleUsageReport(runId: string): Promise<unknown> {
    this.runs.get(runId);
    const access = this.knowledgeAccess as (KnowledgeAccess & { runRuleUsage?: (input: { runId: string }) => Promise<unknown> }) | undefined;
    if (!access?.runRuleUsage) return undefined;
    return access.runRuleUsage({ runId });
  }
  /** A2：重放知识 usage 推送队列。由 scheduler 周期调用；每次认领一批，成功 DONE、失败退避重试、超限死信；
   *  认领易主（过期 worker 持旧 claim token）如实计 lost。KT-3：队列同时承载 Run 级使用账（`usages`）
   *  与规则级采用账（`kind:'rules'`），按 payload 形态分流；规则级消息遇到通道不支持时退避重试，
   *  超限才死信（不吞、不假装投递成功）。 */
  async replayKnowledgeUsage(nowIso: string = new Date().toISOString()): Promise<{ claimed: number; done: number; retried: number; dead: number; lost: number }> {
    const access = this.knowledgeAccess;
    if (!access?.recordRunUsage) return { claimed: 0, done: 0, retried: 0, dead: 0, lost: 0 };
    const batch = this.store.knowledgeUsageClaim(nowIso, 32, 60_000);
    let done = 0, retried = 0, dead = 0, lost = 0;
    for (const msg of batch) {
      try {
        const payload = JSON.parse(msg.payload) as {
          kind?: string;
          runId: string;
          usages?: Array<{ knowledgeId: string; revision: number; outcome: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN' }>;
          /** KNW-13：场景/EDC 族/用途——缺观测即无此键，重放时不补值。 */
          scope?: { scenarioId?: string; edcFamily?: string; purpose?: string };
          matrixDigest?: string;
          rules?: Array<{
            ruleId: string;
            artifactRef?: { sha256: string; page: string; rowKey: string } | null;
            knowledgeRefs: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
          }>;
        };
        if (payload.kind === 'rules') {
          if (!access.recordRunRuleUsage) throw new Error('RULE_USAGE_CHANNEL_UNAVAILABLE');
          await access.recordRunRuleUsage({
            runId: payload.runId,
            matrixDigest: String(payload.matrixDigest ?? ''),
            rules: Array.isArray(payload.rules) ? payload.rules : [],
          });
        } else {
          await access.recordRunUsage({
            runId: payload.runId,
            usages: payload.usages ?? [],
            ...(payload.scope !== undefined ? { scope: payload.scope } : {}),
          });
        }
        this.store.knowledgeUsageComplete(msg.messageId, msg.claimToken, nowIso);
        done++;
      } catch (error) {
        // 认领已被回收/易主（C-17 围栏）：本拍如实计 lost，不重试也不误记失败。
        if (error instanceof PlatformError && error.code === 'KNOWLEDGE_USAGE_CLAIM_STALE') {
          lost++;
          continue;
        }
        const detail = error instanceof Error ? error.message : 'UNKNOWN';
        if (msg.attempts >= 5) {
          this.store.knowledgeUsageDeadLetter(msg.messageId, msg.claimToken, detail, nowIso);
          dead++;
        } else {
          const next = new Date(Date.parse(nowIso) + 60_000 * Math.pow(2, msg.attempts)).toISOString();
          this.store.knowledgeUsageRetry(msg.messageId, msg.claimToken, detail, next, nowIso);
          retried++;
        }
      }
    }
    return { claimed: batch.length, done, retried, dead, lost };
  }
  /** A run's project is resolved from server-side ownership: the bound workspace when present,
   *  otherwise the Work row. A workspace-less Work still carries its project; a work-less run
   *  has none and stays visible only to principals without a project restriction. */
  private runProjectId(run: Pick<RunRecord, 'workId' | 'workspace'>): string | undefined {
    if (run.workspace?.projectId !== undefined) return run.workspace.projectId;
    if (run.workId !== null) return this.works.get(run.workId)?.projectId;
    return undefined;
  }
  /** Shared authorization for run-scoped actions: policy authorize with the server-resolved
   *  project, then the project-scope gate. Denial carries no metadata beyond the denial. */
  private authorizeRunScope(principal: Principal, action: PlatformAction, run: RunRecord): void {
    const projectId = this.runProjectId(run);
    if (principal.kind === 'operator' && (this.policy.clinicalGrant || process.env.NODE_ENV === 'production')
        && ((run.knowledge?.orgId && principal.orgId !== run.knowledge.orgId)
          || (run.knowledge?.region && principal.region !== run.knowledge.region)
          || (run.knowledge?.projectId && projectId !== run.knowledge.projectId)
          || (run.workspace?.projectId && projectId !== run.workspace.projectId))) {
      throw new AuthorizationError('PLATFORM_ORG_ACCESS_DENIED');
    }
    this.policy.authorize(principal, action, {
      appId: run.appId,
      projectId,
      workspaceId: run.workspace?.workspaceId,
      workId: run.workId ?? undefined,
    });
    const scope = this.visibleProjectIds(principal);
    if (scope !== null && (projectId === undefined || !scope.includes(projectId))) {
      throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', projectId ?? '(no project)');
    }
  }
  workDraft(workId: string, principal: Principal) {
    const work = this.getWork(workId, principal);
    this.policy.authorize(principal, 'work.draft', { appId: work.appId, projectId: work.projectId, workId });
    return this.store.draftGet(workId, principal.actorId);
  }
  saveWorkDraft(workId: string, text: unknown, expectedRevision: unknown, principal: Principal) {
    const work = this.getWork(workId, principal);
    this.policy.authorize(principal, 'work.draft', { appId: work.appId, projectId: work.projectId, workId });
    if (typeof text !== 'string' || text.length > 100_000 ||
        typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new PlatformError('WORK_DRAFT_INVALID');
    }
    const saved = this.store.draftPut(workId, principal.actorId, text, expectedRevision);
    if (!saved) throw new PlatformError('WORK_DRAFT_REVISION_STALE', '草稿已在另一窗口更新，请先保留当前文字再重新加载。');
    return saved;
  }
  createWork(draft: WorkDraft, principal: Principal, idempotencyKey?: string): WorkRecord {
    this.policy.authorize(principal, 'work.create', { appId: draft?.appId, projectId: draft?.projectId });
    if (draft.workspaceId !== undefined) {
      this.policy.authorize(principal, 'workspace.read', { projectId: draft.projectId, workspaceId: draft.workspaceId });
    }
    // WB-10: the batch is an optional free-text grouping label; present means a non-blank string
    // of at most 200 characters after trimming.
    if (draft.batch !== undefined && typeof draft.batch !== 'string') {
      throw new PlatformError('WORK_BATCH_INVALID', 'batch');
    }
    const batch = draft.batch === undefined ? undefined : draft.batch.trim();
    if (batch !== undefined && (batch.length === 0 || batch.length > 200)) {
      throw new PlatformError('WORK_BATCH_INVALID', 'batch');
    }
    return this.store.transaction(() => {
      // W2/R3: the creation form carries the release identity it saw. The server compares it
      // against the current default pointer inside the write transaction, so a form loaded
      // before a default switch conflicts instead of writing a stale binding. An unregistered
      // app is APP_NOT_FOUND; an app without a pointer is not open for new Work — no version
      // is ever guessed; any other version than the pointer is a stale form (409, no write).
      this.registry.get(draft?.appId);
      const pointer = this.store.defaultReleaseGet(draft?.appId);
      if (!pointer) throw new PlatformError('APP_DEFAULT_RELEASE_MISSING', draft?.appId);
      if (draft?.appVersion !== pointer.appVersion) {
        throw new PlatformError(
          'APP_DEFAULT_RELEASE_CONFLICT',
          `表单所见 ${draft?.appId}@${draft?.appVersion}，当前默认 ${pointer.appVersion}；请刷新目录后重试`,
        );
      }
      const app = this.registry.active(pointer.appId, pointer.appVersion);
      this.requireApproval(app);
      // The stored record carries the trimmed batch, so the filter value and the facet key are
      // exactly what the employee sees.
      return this.works.create(
        { ...draft, ...(batch !== undefined ? { batch } : {}) },
        principal.actorId,
        this.idempotencyContext(idempotencyKey, principal),
      );
    });
  }
  getWork(workId: string, principal: Principal): WorkRecord {
    const work = this.works.get(workId);
    // R2: the Work row itself is the authoritative project — including workspace-less Works,
    // whose projectId is never inferred from request parameters.
    this.policy.authorize(principal, 'work.read', { appId: work.appId, projectId: work.projectId, workId });
    return work;
  }
  /** 工作协作服务（WB-09）：工作读/写与评论读写全部转调既有 store 与策略；工作读口用
   *  getWork，团队/项目范围与原读口一致。 */
  workCollab(principal: Principal): WorkCollabService {
    // 共享范围落 work_shares：只有 PG 控制面注入持久化端口；未注入时沿用内存缺省实现，
    // 既有 SQLite 测试与短生命周期进程行为不变。
    const db = this.store.db;
    const shareStore = db instanceof PgConnection
      ? createWorkShareStore(db, { principalId: principal.actorId })
      : undefined;
    return createWorkCollabService({
      getWork: (workId) => this.getWork(workId, principal),
      updateWork: (work, expectedRevision) => this.store.workUpdate(work, expectedRevision),
      insertComment: (record) => this.store.workCommentInsert(record),
      commentsForWork: (workId, limit, offset) => this.store.workCommentsForWork(workId, limit, offset),
      authorize: (which, action) => this.policy.authorize(which, action),
      now: () => new Date().toISOString(),
      ...(shareStore === undefined ? {} : { shareStore }),
    });
  }
  /** 发现项回答的路由端口：回答读写走 finding_answers 表，类别声明取应用登记，工作创建人取台账。
   *  run.review / run.answer 是对同一 Run 资源的择一，资源检查在 getRun 里做（runForAnswer），
   *  不做无资源的角色级放行。 */
  issueRouteDeps(principal: Principal): IssueRouteDeps {
    return {
      authorize: () => {
        // 资源检查需要 runId，统一在 getRun 里按同一 Run 择一判定；此处不做角色级旁路。
      },
      getRun: (runId, which) => this.runForAnswer(runId, which),
      findings: (runId) => this.store.findings(runId),
      answersOf: (runId) => answersForRun(this.store.db, runId),
      appendAnswer: (input) => {
        const sequence = appendAnswer(this.store.db, input);
        // 业务复核动作（回答 A1 发现项）后自动开决定包：走既有 openForDecision，鉴权与幂等都由
        // 决定包服务判定；开包失败不回滚回答，只记一条审计。
        this.openPackageOnBusinessReview(input.runId, input.findingKey, principal);
        return sequence;
      },
      declaredIssueCategoriesOf: (appId) => this.store.appGet(appId)?.draft.descriptor.issueCategories ?? {},
      workCreatedByOf: (workId) => this.store.workGet(workId)?.createdBy ?? null,
    };
  }
  /** 回答入口的 Run 读口：run.review 可用即放行；被拒时仅在 run.answer 也允许时放行；
   *  两者都无权时抛后一次的拒绝（403），不扩大其他 Run 能力。 */
  private runForAnswer(runId: string, principal: Principal): RunRecord {
    const record = this.runs.get(runId);
    try {
      this.authorizeRunScope(principal, 'run.review', record);
    } catch (error) {
      if (!(error instanceof AuthorizationError)) throw error;
      this.authorizeRunScope(principal, 'run.answer', record);
    }
    return { ...record, activities: this.conversationActivities.get(runId) ?? [] };
  }
  /** WB-10: listWorks accepts the same appId / batch / workspaceId filters as the query endpoint;
   *  the filter is a trailing parameter so existing callers keep their shape. */
  listWorks(
    state: WorkState | undefined,
    offset: number,
    limit: number,
    principal: Principal,
    filter: { appId?: string; batch?: string; workspaceId?: string } = {},
  ): {
    items: WorkRecord[];
    total: number;
  } {
    this.policy.authorize(principal, 'work.read');
    const projectIds = this.visibleProjectIds(principal) ?? undefined;
    return this.works.list(state, offset, limit, projectIds, filter);
  }
  /** E4-3: server-side filtered, cursor-paginated Works. The q filter matches titles only —
   *  stated here so no client assumes the goal body is searched. Project visibility is
   *  resolved server-side and applied before pagination; an explicit projectId outside the
   *  principal's scope is denied, not silently emptied. */
  queryWorks(
    filter: { projectId?: string; appId?: string; batch?: string; workspaceId?: string; state?: WorkState; q?: string },
    cursor: string | null,
    limit: number,
    principal: Principal,
  ): { items: WorkRecord[]; nextCursor: string | null } {
    this.policy.authorize(principal, 'work.read');
    if (filter.projectId !== undefined) this.policy.authorize(principal, 'project.read', { projectId: filter.projectId });
    if (limit < 1 || limit > 100) throw new PlatformError('WORK_PAGE_INVALID', 'limit');
    if (filter.state !== undefined && filter.state !== 'ACTIVE' && filter.state !== 'ARCHIVED') {
      throw new PlatformError('WORK_STATE_INVALID', String(filter.state));
    }
    if (filter.q !== undefined && (typeof filter.q !== 'string' || filter.q.length > 200)) {
      throw new PlatformError('WORK_PAGE_INVALID', 'q');
    }
    const projectIds = this.visibleProjectIds(principal) ?? undefined;
    return this.store.workQuery({ ...filter, projectIds }, cursor, limit);
  }
  /** WB-10 GET /api/works/facets: key/count buckets for the five work-index filter dimensions.
   *  Visibility is resolved server-side exactly like the list: a facet never names a project the
   *  principal cannot list. */
  workFacets(principal: Principal): WorkFacets {
    this.policy.authorize(principal, 'work.read');
    return this.store.workFacets(this.visibleProjectIds(principal));
  }
  /** E4-3: server-side filtered, cursor-paginated Runs. The q filter matches the run's input
   *  goal only — run ids and digests are not substring-searched. Project visibility applies
   *  before pagination, resolved from Work ownership (work-less runs have none and are only
   *  visible to unrestricted principals). */
  queryRuns(
    filter: { appId?: string; workId?: string; projectId?: string; state?: string; q?: string },
    cursor: string | null,
    limit: number,
    principal: Principal,
  ): { items: RunRecord[]; nextCursor: string | null } {
    this.policy.authorize(principal, 'run.read', filter.appId ? { appId: filter.appId } : undefined);
    if (filter.projectId !== undefined) this.policy.authorize(principal, 'project.read', { projectId: filter.projectId });
    if (limit < 1 || limit > 100) throw new PlatformError('RUN_PAGE_INVALID', 'limit');
    if (filter.q !== undefined && (typeof filter.q !== 'string' || filter.q.length > 200)) {
      throw new PlatformError('RUN_PAGE_INVALID', 'q');
    }
    const projectIds = this.visibleProjectIds(principal) ?? undefined;
    return this.store.runQuery({ ...filter, projectIds }, cursor, limit);
  }
  /**
   * E4-6 global search: one bounded query over the four catalogues the workbench navigates —
   * works (title), runs (goal), projects (name) and apps (display name). Every hit carries the
   * kind needed to open it; authorization matches the underlying list actions, so a hit list
   * never leaks something the principal cannot read.
   */
  globalSearch(q: string, principal: Principal): Array<{
    kind: 'work' | 'run' | 'project' | 'app';
    id: string;
    title: string;
    detail: string;
    workId?: string;
    runId?: string;
  }> {
    if (typeof q !== 'string') throw new PlatformError('SEARCH_QUERY_INVALID', 'q');
    const term = q.trim();
    if (!term || term.length > 200) throw new PlatformError('SEARCH_QUERY_INVALID', 'q');
    this.policy.authorize(principal, 'work.read');
    this.policy.authorize(principal, 'run.read');
    this.policy.authorize(principal, 'project.read');
    const hits: Array<{
      kind: 'work' | 'run' | 'project' | 'app';
      id: string;
      title: string;
      detail: string;
      workId?: string;
      runId?: string;
    }> = [];
    // R2: search is filtered by the server-resolved project scope before hits are collected —
    // pagination, search and direct access share the same authorization basis.
    const projectIds = this.visibleProjectIds(principal) ?? undefined;
    for (const work of this.store.workQuery({ q: term, projectIds }, null, 5).items) {
      hits.push({ kind: 'work', id: work.workId, title: work.title, detail: `${work.appId} @ ${work.appVersion}`, workId: work.workId });
    }
    for (const run of this.store.runQuery({ q: term, projectIds }, null, 5).items) {
      hits.push({
        kind: 'run',
        id: run.runId,
        title: `运行 ${run.runId.slice(0, 8)}（${run.snapshot.state}）`,
        detail: `${run.appId} @ ${run.appVersion}`,
        workId: run.workId ?? undefined,
        runId: run.runId,
      });
    }
    const needle = term.toLowerCase();
    for (const project of this.listProjects(principal)) {
      if (!project.name.toLowerCase().includes(needle)) continue;
      hits.push({ kind: 'project', id: project.projectId, title: project.name, detail: project.projectId });
      if (hits.filter((hit) => hit.kind === 'project').length >= 5) break;
    }
    for (const app of this.workbenchApps(principal)) {
      const label = app.draft.descriptor?.displayName ?? app.draft.descriptor?.appId ?? app.appId;
      if (!label.toLowerCase().includes(needle) && !app.appId.toLowerCase().includes(needle)) continue;
      hits.push({ kind: 'app', id: `${app.appId}@${app.appVersion}`, title: label, detail: `${app.appId} @ ${app.appVersion}` });
      if (hits.filter((hit) => hit.kind === 'app').length >= 5) break;
    }
    return hits;
  }
  bindWorkWorkspace(workId: string, workspaceId: string, principal: Principal): WorkRecord {
    const work = this.getWork(workId, principal);
    this.policy.authorize(principal, 'work.create', { appId: work.appId, projectId: work.projectId, workId });
    this.policy.authorize(principal, 'workspace.read', { projectId: work.projectId, workspaceId });
    const workspace = this.projects.workspace(workspaceId);
    if (workspace.projectId !== work.projectId) throw new PlatformError('WORKSPACE_PROJECT_MISMATCH');
    if (work.state !== 'ACTIVE') throw new PlatformError('WORK_ARCHIVED');
    return this.store.transaction(() => {
      this.works.requireNoActiveRun(workId);
      const next = { ...work, workspaceId, updatedAt: new Date().toISOString() };
      this.store.workUpdate(next);
      this.store.audit(principal.actorId, 'WORK_WORKSPACE_BOUND', workId, { workspaceId });
      return next;
    });
  }
  archiveWork(workId: string, principal: Principal): WorkRecord {
    const work = this.works.get(workId);
    this.policy.authorize(principal, 'work.archive', { appId: work.appId, projectId: work.projectId, workId });
    return this.works.archive(workId, principal.actorId);
  }
  runsForWork(workId: string, offset: number, limit: number, principal: Principal) {
    const work = this.works.get(workId);
    this.policy.authorize(principal, 'run.read', { appId: work.appId, projectId: work.projectId, workId });
    return this.runs.forWork(workId, offset, limit);
  }

  // ── Execution domains (T03/T05) ─────────────────────────────────────────────
  registerDomain(draft: ExecutionDomainDraft, principal: Principal): ExecutionDomainRecord {
    this.policy.authorize(principal, 'domain.register', { orgId: draft?.owner });
    return this.domains.register(draft, principal.actorId);
  }
  listDomains(principal: Principal): ExecutionDomainRecord[] {
    this.policy.authorize(principal, 'domain.read', { orgId: principal.orgId });
    // A principal without an organization sees only domains it owns.
    const owner = principal.orgId ?? ('owner:' + principal.actorId);
    return this.domains.list(owner);
  }
  setDomainState(
    domainId: string,
    state: ExecutionDomainState,
    expectedRevision: number,
    principal: Principal,
  ): ExecutionDomainRecord {
    const current = this.domains.get(domainId);
    this.policy.authorize(principal, 'domain.register', { orgId: current.owner });
    return this.domains.setState(domainId, state, expectedRevision, principal.actorId);
  }

  // ── Work ↔ native Session bindings (T03/T05) ────────────────────────────────
  bindWorkSession(draft: BindWorkSessionDraft, principal: Principal): WorkSessionBindingRecord {
    const work = this.works.get(draft?.workId);
    this.policy.authorize(principal, 'binding.bind', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    const domain = this.domains.get(draft.domainId);
    this.policy.authorize(principal, 'binding.bind', { orgId: domain.owner });
    // ADR-0014 §5 治理门：被平台撤权的主体不得建立新的 Work↔Session 绑定。
    this.governance.requireActive(principal.actorId, principal.actorId, 'binding.bind');
    return this.bindings.bind(draft, principal.actorId);
  }
  workBinding(workId: string, principal: Principal): WorkSessionBindingRecord | undefined {
    const work = this.works.get(workId);
    this.policy.authorize(principal, 'binding.read', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    return this.bindings.current(workId);
  }
  workBindingHistory(workId: string, principal: Principal): WorkSessionBindingRecord[] {
    const work = this.works.get(workId);
    this.policy.authorize(principal, 'binding.read', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    return this.bindings.history(workId);
  }
  bindingForSession(domainId: string, sessionId: string, principal: Principal): WorkSessionBindingRecord | undefined {
    const binding = this.bindings.forSession(domainId, sessionId);
    if (!binding) return undefined;
    const work = this.works.get(binding.workId);
    this.policy.authorize(principal, 'binding.read', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    return binding;
  }

  /**
   * T06: resolve the Work a native Session belongs to, searching registered execution domains.
   * The native shell knows only the sessionId, so this is the reverse lookup that lets "open work"
   * work from a session. A session with no association returns null, never a fabricated Work.
   */
  workForSession(sessionId: string, principal: Principal): {
    binding: WorkSessionBindingRecord;
    work: WorkRecord;
  } | null {
    // Domains visible to this principal; a service principal cannot enumerate them.
    const domains = this.domains.list(principal.orgId ?? ('owner:' + principal.actorId));
    for (const domain of domains) {
      const binding = this.bindings.forSession(domain.domainId, sessionId);
      if (!binding) continue;
      const work = this.works.get(binding.workId);
      try {
        this.policy.authorize(principal, 'binding.read', {
          appId: work.appId, projectId: work.projectId, workId: work.workId,
        });
      } catch (error) {
        if (error instanceof AuthorizationError) continue;
        throw error;
      }
      return { binding, work };
    }
    return null;
  }

  // ── Submission intents (T05) ────────────────────────────────────────────────
  recordSubmission(draft: SubmissionDraft, principal: Principal) {
    const work = this.works.get(draft?.workId);
    // The trusted submitter must be the calling principal; never a model/browser-supplied actor.
    if (draft.submittedBy !== principal.actorId) {
      throw new PlatformError('SUBMISSION_SUBMITTER_MISMATCH', draft.submittedBy);
    }
    this.policy.authorize(principal, 'submission.record', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
    });
    const domain = this.domains.get(draft.domainId);
    this.policy.authorize(principal, 'submission.record', { orgId: domain.owner });
    // The session must be this Work's current binding in that domain.
    const binding = this.bindings.current(work.workId);
    if (!binding || binding.domainId !== draft.domainId || binding.sessionId !== draft.sessionId) {
      throw new PlatformError('SUBMISSION_SESSION_NOT_BOUND', `${draft.domainId}:${draft.sessionId}`);
    }
    // ADR-0014 §5 治理门：被平台撤权的主体不得记录新的提交意图。
    this.governance.requireActive(principal.actorId, principal.actorId, 'submission.record');
    return this.submissions.record(draft, principal.actorId);
  }
  acknowledgeSubmission(submissionId: string, admission: string, principal: Principal) {
    const record = this.submissions.get(submissionId);
    if (!record) throw new PlatformError('SUBMISSION_NOT_FOUND', submissionId);
    const work = this.works.get(record.workId);
    this.policy.authorize(principal, 'submission.record', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    // ADR-0014 §5 治理门：被平台撤权的主体不得推进任何在途提交的准入证据。
    this.governance.requireActive(principal.actorId, principal.actorId, 'submission.acknowledge');
    return this.submissions.markAccepted(submissionId, admission, principal.actorId);
  }
  consumeSubmission(submissionId: string, principal: Principal) {
    const record = this.submissions.get(submissionId);
    if (!record) throw new PlatformError('SUBMISSION_NOT_FOUND', submissionId);
    const work = this.works.get(record.workId);
    this.policy.authorize(principal, 'submission.record', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    // ADR-0014 §5 治理门：被平台撤权的主体不得把提交推进为已消费。
    this.governance.requireActive(principal.actorId, principal.actorId, 'submission.consume');
    const consumed = this.submissions.markConsumed(submissionId, principal.actorId);
    // 普通用户消息消费成功即自动触发默认场景队形（best-effort）：队形失败不回滚提交状态。
    // 已有队形/活动 Run/缺场景/开关关闭都是幂等噪声，静默忽略；其余异常只留 warn 审计。
    try {
      this.startWorkFormation(record.workId, {}, principal);
    } catch (reason) {
      const code = reason instanceof PlatformError ? reason.code : 'UNKNOWN';
      if (!['FORMATION_ACTIVE_EXISTS', 'WORK_ACTIVE_RUN_EXISTS', 'FORMATION_SCENARIO_UNKNOWN', 'FORMATION_DISABLED'].includes(code)) {
        this.log.warn('submission.consume_formation_start_failed', {
          submissionId,
          workId: record.workId,
          code: reason instanceof Error ? reason.message.slice(0, 120) : code,
        });
      }
    }
    return consumed;
  }
  markSubmissionUnknown(submissionId: string, note: string, principal: Principal) {
    const record = this.submissions.get(submissionId);
    if (!record) throw new PlatformError('SUBMISSION_NOT_FOUND', submissionId);
    const work = this.works.get(record.workId);
    this.policy.authorize(principal, 'submission.record', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    return this.submissions.markUnknown(submissionId, note, principal.actorId);
  }
  submissionsForWork(workId: string, principal: Principal) {
    const work = this.works.get(workId);
    this.policy.authorize(principal, 'submission.read', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    return this.submissions.forWork(workId);
  }

  // ── Session governance（ADR-0014 §5 平台侧撤权登记）──────────────────────────
  revokeSessionSubject(subjectId: string, reason: string, expectedRevision: number | undefined, principal: Principal): GovernedSessionSubjectRecord {
    this.policy.authorize(principal, 'session.governance');
    return this.governance.revoke(subjectId, reason, expectedRevision, principal.actorId);
  }
  reinstateSessionSubject(subjectId: string, expectedRevision: number, principal: Principal): GovernedSessionSubjectRecord {
    this.policy.authorize(principal, 'session.governance');
    return this.governance.reinstate(subjectId, expectedRevision, principal.actorId);
  }
  sessionGovernanceSubjects(principal: Principal): GovernedSessionSubjectRecord[] {
    this.policy.authorize(principal, 'session.governance');
    return this.governance.list();
  }
  sessionGovernanceSubject(subjectId: string, principal: Principal): GovernedSessionSubjectRecord {
    this.policy.authorize(principal, 'session.governance');
    const record = this.governance.get(subjectId);
    if (!record) throw new PlatformError('GOVERNED_SUBJECT_NOT_FOUND', subjectId);
    return record;
  }

  /**
   * T07: Work-level input batches, newest first. A batch is append-only — a new baseline never
   * rewrites an old one — so an execution can always be traced to the exact inputs it ran on.
   * Paging happens here instead of in the UI so a long history is never loaded wholesale.
   */
  inputBaselinesForWork(
    workId: string,
    offset: number,
    limit: number,
    principal: Principal,
  ): { total: number; items: InputBaselineRecord[] } {
    const work = this.works.get(workId);
    this.policy.authorize(principal, 'work.read', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    const history = this.inputBaselines.history(workId).slice().reverse();
    return { total: history.length, items: history.slice(offset, offset + limit) };
  }

  /** Append one input batch to an active Work; the actor is the authenticated principal. */
  appendInputBaseline(
    workId: string,
    draft: Omit<InputBaselineDraft, 'workId'>,
    principal: Principal,
  ): InputBaselineRecord {
    const work = this.works.get(workId);
    this.policy.authorize(principal, 'work.input', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    if (work.state !== 'ACTIVE') throw new PlatformError('WORK_ARCHIVED', workId);
    return this.inputBaselines.append({ workId, ...draft }, principal.actorId);
  }

  /**
   * T06 resolveWorkContext: one authorization-checked view of everything the workbench needs to
   * open a Work into its native session — project, workspace, app release, domain and the current
   * binding. A caller-supplied sessionId/domainId is only echoed when it is actually bound to this
   * Work, so a deep link cannot address another Work's session (§2.2, T06).
   */
  resolveWorkContext(
    workId: string,
    principal: Principal,
    requested: { sessionId?: string; domainId?: string } = {},
  ): {
    work: WorkRecord;
    project: ReturnType<ProjectRepository['get']>;
    workspace: ReturnType<ProjectRepository['workspace']> | null;
    app: { appId: string; appVersion: string; releaseDigest: string; displayName: string };
    binding: WorkSessionBindingRecord | null;
    domain: ExecutionDomainRecord | null;
    sessionId: string | null;
  } {
    const work = this.works.get(workId);
    this.policy.authorize(principal, 'work.read', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    const project = this.projects.get(work.projectId);
    const workspace = work.workspaceId ? this.projects.workspace(work.workspaceId) : null;
    const appRecord = this.registry.get(work.appId, work.appVersion);
    if (appRecord.state !== 'ACTIVE') throw new PlatformError('APP_RELEASE_NOT_ACTIVE', `${work.appId}@${work.appVersion}`);
    const binding = this.bindings.current(work.workId) ?? null;
    const domain = binding ? this.domains.get(binding.domainId) : null;
    if (requested.sessionId !== undefined || requested.domainId !== undefined) {
      if (!binding || binding.sessionId !== requested.sessionId || binding.domainId !== requested.domainId) {
        // A requested session that is not this Work's binding is refused, not silently redirected.
        throw new PlatformError('WORK_CONTEXT_NOT_BOUND', `${requested.domainId ?? '?'}:${requested.sessionId ?? '?'}`);
      }
    }
    return {
      work,
      project,
      workspace,
      app: {
        appId: appRecord.appId, appVersion: appRecord.appVersion,
        releaseDigest: appRecord.releaseDigest, displayName: appRecord.draft.descriptor.displayName,
      },
      binding,
      domain,
      sessionId: binding?.sessionId ?? null,
    };
  }
  // ── D20: 场景准入与幂等创建 ────────────────────────────────────────────────
  /** 场景/风险等级只接受部署元数据里的短标签；非法值拒绝并审计，绝不静默改写成默认值。 */
  private admissionLabels(
    options: { scenario?: string; riskLevel?: string },
    principal: Principal,
    context: { target: string; appId: string; appVersion: string; projectId?: string; workId?: string },
  ): { scenario: string; riskLevel: string } {
    const checked = (value: unknown, field: string): string | undefined => {
      if (value === undefined) return undefined;
      if (typeof value !== 'string' || !ADMISSION_LABEL.test(value)) {
        this.store.audit(principal.actorId, 'RUN_SCENARIO_ADMISSION_INVALID', context.target, {
          appId: context.appId,
          appVersion: context.appVersion,
          projectId: context.projectId ?? null,
          workId: context.workId ?? null,
          field,
          reason: `${field} 必须是 1..80 位的字母数字/._:- 标签`,
        });
        throw new PlatformError('RUN_SCENARIO_ADMISSION_INVALID', field);
      }
      return value;
    };
    const scenario = checked(options.scenario, 'scenario');
    const riskLevel = checked(options.riskLevel, 'riskLevel');
    return effectiveAdmissionLabels({
      ...(scenario !== undefined ? { scenario } : {}),
      ...(riskLevel !== undefined ? { riskLevel } : {}),
    });
  }
  /** 幂等键形状校验；拒绝写审计（主体=创建者，对象=Work/发布）。 */
  private admissionIdempotencyKey(
    options: { idempotencyKey?: string },
    principal: Principal,
    context: { target: string; appId: string; appVersion: string; workId?: string },
  ): string | undefined {
    const value = options.idempotencyKey;
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !IDEMPOTENCY_KEY.test(value)) {
      this.store.audit(principal.actorId, 'RUN_IDEMPOTENCY_KEY_INVALID', context.target, {
        appId: context.appId,
        appVersion: context.appVersion,
        workId: context.workId ?? null,
        reason: 'idempotencyKey 必须是 1..200 位的字母数字/._:- 标签',
      });
      throw new PlatformError('RUN_IDEMPOTENCY_KEY_INVALID', 'idempotencyKey');
    }
    return value;
  }
  /** D20：控制面执行场景准入判定（插件版本×场景×项目×角色×风险等级）。未装配策略=该部署
   *  不做场景准入（返回 null，不伪造已判定）；策略缺失/不匹配/抛出均按拒绝处理。 */
  private judgeScenarioAdmission(
    app: AppRecord,
    principal: Principal,
    context: { scenario: string; riskLevel: string; projectId?: string; workId?: string },
  ): ScenarioAdmissionJudgment | null {
    if (!this.scenarioAdmission) return null;
    const plugins = new Map<string, { pluginId: string; pluginVersion: string }>();
    for (const provider of app.draft.providers) {
      const key = `${provider.pluginId}@${provider.pluginVersion}`;
      if (!plugins.has(key)) {
        plugins.set(key, { pluginId: provider.pluginId, pluginVersion: provider.pluginVersion });
      }
    }
    const request: ScenarioAdmissionRequest = {
      appId: app.appId,
      appVersion: app.appVersion,
      plugins: [...plugins.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value),
      scenario: context.scenario,
      ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
      ...(context.workId !== undefined ? { workId: context.workId } : {}),
      role: principal.kind,
      riskLevel: context.riskLevel,
      actorId: principal.actorId,
    };
    try {
      const decision = this.scenarioAdmission(request);
      if (decision && decision.allowed === true) return { request };
      return { request, denied: decision?.reason ?? 'SCENARIO_POLICY_MISSING' };
    } catch (error) {
      return {
        request,
        denied: `SCENARIO_POLICY_ERROR:${error instanceof Error ? error.message.slice(0, 300) : 'UNKNOWN'}`,
      };
    }
  }
  /** 并发竞态下唯一索引抛出的原始错误映射为可诊断的平台错误码（幂等键仍是硬约束）。 */
  private classifyCreateRejection(
    error: unknown,
    appId: string,
    idempotencyKey: string | undefined,
    conflictRunId: string | null,
  ): { error: unknown; conflictRunId: string | null } {
    if (error instanceof PlatformError) return { error, conflictRunId };
    if (idempotencyKey && error instanceof Error && /idempotency_key/i.test(error.message)) {
      const existing = this.store.runByIdempotencyKey(appId, idempotencyKey);
      return {
        error: new PlatformError('RUN_IDEMPOTENCY_CONFLICT', existing?.runId ?? 'unknown'),
        conflictRunId: conflictRunId ?? existing?.runId ?? null,
      };
    }
    return { error, conflictRunId };
  }
  /** 创建被拒绝时补审计。准入/幂等判定发生在冻结事务内，事务回滚会吞掉其中的审计行，
   *  所以拒绝事实在回滚之后独立落盘（主体、对象、原因齐全）。 */
  private auditCreateRejection(
    error: unknown,
    principal: Principal,
    context: {
      target: string;
      appId: string;
      appVersion: string;
      projectId?: string;
      workId?: string;
      scenario: string;
      riskLevel: string;
      admissionJudgment: ScenarioAdmissionJudgment | null;
      idempotencyKey?: string;
      conflictRunId: string | null;
    },
  ): void {
    if (!(error instanceof PlatformError)) return;
    if (error.code === 'RUN_SCENARIO_ADMISSION_DENIED') {
      this.store.audit(principal.actorId, 'RUN_SCENARIO_ADMISSION_DENIED', context.target, {
        ...(context.admissionJudgment?.request ?? {
          appId: context.appId,
          appVersion: context.appVersion,
          scenario: context.scenario,
          riskLevel: context.riskLevel,
          projectId: context.projectId ?? null,
          workId: context.workId ?? null,
          role: principal.kind,
          actorId: principal.actorId,
        }),
        reason: error.message,
      });
      return;
    }
    if (error.code === 'RUN_IDEMPOTENCY_CONFLICT') {
      this.store.audit(
        principal.actorId,
        'RUN_IDEMPOTENCY_DUPLICATE_REJECTED',
        context.conflictRunId ?? context.target,
        {
          appId: context.appId,
          appVersion: context.appVersion,
          idempotencyKey: context.idempotencyKey ?? null,
          workId: context.workId ?? null,
          existingRunId: context.conflictRunId,
          reason: '同幂等键已存在 Run；重复提交不产生第二次执行',
        },
      );
    }
  }
  /** 封禁/停用判定：安全紧急封禁先于一切（safety 阻断新增输入与交互回答）；已请求取消或已终态的
   *  Run 拒绝新的输入与答复；拒绝写审计而非只抛错。 */
  private assertRunAcceptsUserWrite(run: RunRecord, principal: Principal, kind: 'input' | 'answer'): void {
    if (this.emergencyBans.blocked(run.appId, run.appVersion, kind)) {
      this.store.audit(principal.actorId, 'RELEASE_EMERGENCY_BAN_BLOCKED', run.runId, {
        appId: run.appId, appVersion: run.appVersion, requestKind: kind,
      });
      throw new PlatformError('APP_RELEASE_BANNED', `${run.appId}@${run.appVersion}`);
    }
    const state = run.snapshot.state;
    const terminal = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state);
    if (!terminal && !run.snapshot.cancelRequested) return;
    const code = terminal
      ? kind === 'input' ? 'RUN_TERMINAL' : 'INTERACTION_RUN_TERMINAL'
      : kind === 'input' ? 'RUN_CANCEL_REQUESTED' : 'INTERACTION_RUN_CANCEL_REQUESTED';
    this.store.audit(principal.actorId, kind === 'input' ? 'RUN_INPUT_REJECTED' : 'RUN_ANSWER_REJECTED', run.runId, {
      state,
      cancelRequested: run.snapshot.cancelRequested,
      code,
      reason: terminal ? `运行已终态 ${state}` : '运行已请求取消（取消在途），拒绝新的输入/答复',
    });
    throw new PlatformError(code, terminal ? state : 'cancel-requested');
  }

  /**
   * H01-04：训练 OFF 臂先验授权（写事务之前，失败关闭）。
   *  普通 Run 显式 OFF 一律拒绝（TRAINING_ARM_AUTH_REQUIRED，403）；仅当
   *  experimentPolicy.mode='required' 且 trainingArmId 在 trainingArmIds 已批准清单内，
   *  且该 arm 在训练台账存在、为 OFF 臂、状态 PLANNED 时才放行，返回空知识记录。
   *  员工请求体不参与授权——trainingArmId 只作为已批准 arm 的引用，不是授权本身。
   */
  private authorizeOffArm(trainingArmId: string | undefined): { kind: 'bound'; knowledge: RunKnowledgeRecord } {
    const policy = this.experimentPolicy;
    const required = policy?.mode === 'required' || policy === undefined;
    if (!required) {
      // 部署未开启 required 语义（理论上 validateConfig 只允许 required/undefined）——保守拒绝。
      throw new PlatformError('TRAINING_ARM_AUTH_REQUIRED', '实验策略未启用 OFF 臂授权');
    }
    const allowed = policy?.trainingArmIds ?? [];
    if (!trainingArmId || !allowed.includes(trainingArmId)) {
      throw new PlatformError('TRAINING_ARM_AUTH_REQUIRED', '训练臂未在已批准清单内');
    }
    // 失败关闭：required 语义下必须能核对 arm 在训练台账存在/为 OFF/PLANNED；
    // 未装配查询 = 无法核对 → 拒绝，绝不凭清单单独放行。
    if (!this.trainingArmLookup) {
      throw new PlatformError('TRAINING_ARM_STATE_INVALID', '训练台账未装配，无法校验训练臂');
    }
    const arm = this.trainingArmLookup(trainingArmId);
    if (!arm) throw new PlatformError('TRAINING_ARM_STATE_INVALID', `训练臂不存在：${trainingArmId}`);
    if (arm.knowledgeMode !== 'OFF') throw new PlatformError('TRAINING_ARM_STATE_INVALID', `训练臂非 OFF 臂：${trainingArmId}`);
    if (arm.state !== 'PLANNED') throw new PlatformError('TRAINING_ARM_STATE_INVALID', `训练臂状态不可创建 Run：${arm.state}`);
    return {
      kind: 'bound',
      knowledge: {
        snapshotDigest: '',
        total: 0,
        pluginId: '',
        boundAt: new Date().toISOString(),
        records: [],
        declaration: 'declared-none',
        bindingMode: 'service',
      },
    };
  }

  /**
   * W3: the single server-side freeze operation. Every run-creation and rebatch entry converges
   * here: the input's immutable work-level revision (baseline), the Run row, and its durable
   * dispatch intent are committed in ONE transaction, and every mutable precondition (work
   * active, no other active run, release active+approved, project quota, model route) is checked
   * inside that same transaction — so a duplicate submission that races an admit is refused by
   * the transaction itself, a default switched after admission never reaches an already-frozen
   * run, and a crash never leaves a Run without its frozen revision or dispatch intent.
   */
  /** 目标 §1/§3：临床角色选角条件生产者。声明来源只有两个（D20：绝不从输入正文推断）：
   *  a) 创建方 clinicalRoleTopics（显式任务主题）；b) 应用 clinicalRoleTopicHints × inputArtifacts
   *  （文档类型 → 主题映射，登记期封闭校验）。合并去重后冻结进 Run；无声明如实缺省。 */
  private resolveClinicalRoleSelection(
    app: { draft: { descriptor: { clinicalRoleTopicHints?: Record<string, string[]> } } },
    options: { clinicalRoleTopics?: string[]; inputArtifacts?: string[] },
  ): { selection: { topics: string[] }; sources: { caller: string[]; hints: string[] } } | undefined {
    if (options.clinicalRoleTopics !== undefined && !Array.isArray(options.clinicalRoleTopics)) {
      throw new PlatformError('RUN_CLINICAL_ROLE_TOPICS_INVALID', 'clinicalRoleTopics');
    }
    const declared = options.clinicalRoleTopics !== undefined
      ? [...new Set(options.clinicalRoleTopics.map((topic) => identifier(topic)))]
      : [];
    if (declared.length > 16) throw new PlatformError('RUN_CLINICAL_ROLE_TOPICS_INVALID', 'clinicalRoleTopics size');
    const hints = app.draft.descriptor.clinicalRoleTopicHints;
    const hintTopics = options.inputArtifacts !== undefined && Array.isArray(options.inputArtifacts) && hints
      ? [...new Set(options.inputArtifacts.flatMap((artifact) => hints[artifact] ?? []))]
      : [];
    const topics = [...new Set([...declared, ...hintTopics])];
    if (!topics.length) return undefined;
    return {
      selection: { topics },
      sources: {
        caller: declared,
        hints: hintTopics,
      },
    };
  }

  /** 场景侧（架构 §4.6）：Run 创建时解析场景并把事实冻结进 Run 记录（run.scenario）。
   *  注册表缺省为内置五场景，故每次都解析并如实记录场景 ID、队形、匹配方式与降级标注。 */
  private scenarioFactFor(
    app: AppRecord,
    declared: string | undefined,
    artifacts: readonly string[] | undefined,
    principal: Principal,
    target: string,
    inherited = false,
  ): RunScenarioFact {
    const descriptor: ScenarioAwareDescriptor = app.draft.descriptor;
    // D20 的独立策略标签只送准入策略，绝不当作场景或知识绑定依据。已登记名称不可复用，
    // 临床应用、已声明知识或场景的应用及历史声明一律按当前应用的真实注册场景校验。
    const policyLabel = !inherited && declared !== undefined && this.scenarioAdmission !== undefined &&
      !app.appId.startsWith('ec.') && !app.draft.descriptor.knowledgePluginId && descriptor.defaultScenario === undefined &&
      !this.scenarioRegistry.has(declared) && !this.scenarioRegistry.list().some(item => item.apps.includes(app.appId));
    try {
      return toRunScenarioFact(matchScenario(this.scenarioRegistry, {
        appId: app.appId,
        inputArtifactTypes: artifacts ?? [],
        ...(!policyLabel && declared !== undefined ? { declaredScenarioId: declared } : {}),
        ...(descriptor.defaultScenario !== undefined ? { appDefaultScenarioId: descriptor.defaultScenario } : {}),
      }));
    } catch (error) {
      if (error instanceof PlatformError) {
        this.store.audit(principal.actorId, 'RUN_SCENARIO_ADMISSION_INVALID', target, {
          appId: app.appId, appVersion: app.appVersion, field: 'scenario', reason: error.code,
        });
      }
      throw error;
    }
  }

  /** Work 级 Run 创建的普通入口：全部准备与冻结流程见 createWorkRunShared。 */
  createWorkRun(
    workId: string,
    input: unknown,
    principal: Principal,
    options: WorkRunCreationOptions = {},
  ): RunRecord {
    return this.createWorkRunShared(workId, input, principal, options);
  }

  /** 两条 Work 级创建路径（createWorkRun / createFormationStepRun）共用的完整创建流程：
   *  事务前的鉴权、知识绑定与工件清单/选角解析，冻结事务内的准入判定、基线、Run 落库、
   *  创建门与全部创建审计。override 仅队形步骤入口使用：改写幂等键与目标文本、携带队形
   *  身份——此时跳过单 Work 活动 Run 的快速失败，并改走 runs.createStep（两道活动 Run
   *  约束由 createStep 与队形认领主键保证）；普通入口 override 缺省，行为逐字不变。 */
  private createWorkRunShared(
    workId: string,
    input: unknown,
    principal: Principal,
    options: WorkRunCreationOptions = {},
    override: FormationRunOverride = {},
  ): RunRecord {
    // Authorization resolves against the Work BEFORE any write: an identity that cannot run this
    // app, or cannot see the Work's project, is refused without opening a transaction or touching
    // the ledger. The Work row is the authoritative project (R2/R3) — never a request parameter.
    const work = this.works.get(workId);
    if (options.source !== undefined && options.source !== 'page' && options.source !== 'chat') {
      throw new PlatformError('RUN_ANCHOR_SOURCE_INVALID', String(options.source));
    }
    // ORC-02：Work 级持久取消后不再派发新活（普通 Run 与队形步骤 Run 都走这一处）；取消标记
    // 落库，重启后同样生效，不靠内存开关。
    if (workCancellationOf(this.store.db, work.workId) !== undefined) {
      throw new PlatformError('WORK_CANCELLED', work.workId);
    }
    this.policy.authorize(principal, 'run.create', {
      appId: work.appId, projectId: work.projectId, workId: work.workId,
    });
    const scope = this.visibleProjectIds(principal);
    if (scope !== null && (work.projectId === undefined || !scope.includes(work.projectId))) {
      throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', work.projectId ?? '(no project)');
    }
    // D20：场景/风险等级与幂等键的形状在写事务之前校验；拒绝也留审计（主体/对象/原因）。
    const labels = this.admissionLabels(options, principal, {
      target: workId, appId: work.appId, appVersion: work.appVersion, projectId: work.projectId, workId,
    });
    const idempotencyKey = override.idempotencyKey ?? this.admissionIdempotencyKey(options, principal, {
      target: workId, appId: work.appId, appVersion: work.appVersion, workId,
    });
    // D14 / D05 P-01：固定知识绑定必须在写事务之前取得（绑定服务可能读写知识库或走网络）；
    // 事务内只落引用。知识应用在无可用绑定时由本调用按部署策略拒绝，绝不静默建成无绑定 Run。
    // FR-004：OFF 臂结构化禁用知识消费——不取得绑定、不读取任何快照，直接构造空知识记录。
    // H01-04：普通 Run 显式 OFF 一律拒绝（TRAINING_ARM_AUTH_REQUIRED）；仅受权实验策略
    // （experimentPolicy.required + trainingArmIds 已批准清单）且 trainingArmId 在训练台账
    // 存在、为 OFF 臂、状态 PLANNED 时才构造空知识记录。员工请求体不能自行授权 OFF。
    const creationApp = this.registry.active(work.appId, work.appVersion);
    // D20/D14：绑定与 Run 冻结共用同一权威场景事实（一次解析，事务内复用同一结论）。只有
    // 显式声明且登记在册（match='declared'）才随绑定请求下发并进幂等键；推断命中/内部缺省
    // 一律省略，不让绑定面拿到猜测的场景，也避免跨场景重用同一绑定幂等键造成错绑。
    // KT-2：输入工件清单在写事务之前封闭校验（形状非法零写入）；它只描述"输入里有哪些工件类型"，
    // 不含文件名/路径/正文，也不改变读取语义。
    const inputManifest = options.inputArtifacts === undefined
      ? undefined
      : checkedInputManifest(options.inputArtifacts);
    const scenarioFact = this.scenarioFactFor(creationApp, options.scenario, inputManifest?.artifacts, principal, workId);
    const bindScenario =
      scenarioFact.match === 'declared' && scenarioFact.id !== null ? scenarioFact.id : undefined;
    const bindKey = bindScenario !== undefined ? `bind:work:${workId}:${bindScenario}` : `bind:work:${workId}`;
    // D14 异步绑定：service / unconfigured 策略下声明知识的应用按 COMMAND 意图只入队绑定命令，
    // 创建即返回（QUEUED），绑定写回与派发补齐由调度拍完成；LOCAL / NONE 意图保持同步现状。
    const bindIntent = bindIntentOf({
      policy: this.knowledgeBindingPolicy,
      knowledgeMode: options.knowledgeMode,
      pluginId: creationApp.draft.descriptor.knowledgePluginId,
    });
    const knowledgePlan:
      | { kind: 'notApplicable' }
      | { kind: 'absent' }
      | { kind: 'deferred'; request: RunKnowledgeBindingRequest }
      | { kind: 'bound'; knowledge: RunKnowledgeRecord } =
      bindIntent === 'COMMAND'
        ? {
            kind: 'deferred',
            request: this.bindRequestOf(creationApp, work.projectId, principal, bindKey, bindScenario),
          }
        : options.knowledgeMode === 'OFF'
          ? this.authorizeOffArm(options.trainingArmId)
          : this.planRunKnowledge(creationApp, work.projectId, principal, bindKey, bindScenario);
    // 目标 §1/§3：Harness 选角条件生产者。声明来源只有两个，绝不从输入正文推断（D20）：
    // a) 创建方声明的任务主题；b) 应用声明的 clinicalRoleTopicHints × inputArtifacts。
    // 无任何声明则如实缺省（workerPrompt 回落到声明的角色需求，不产生伪诊断）。
    const roleSelection = this.resolveClinicalRoleSelection(
      this.registry.active(work.appId, work.appVersion),
      options,
    );
    // ROL-05：队形步骤入口按岗位注入 roles（精确 id@version）；普通入口维持主题式选角不变。
    const clinicalRoleSelection: RunRecord['clinicalRoleSelection'] =
      override.clinicalRoleSelection ?? roleSelection?.selection;
    const clinicalRoleSelectionSources = roleSelection?.sources;
    // D20：准入判定与幂等检查在冻结事务内执行（拒绝时事务回滚，审计在 catch 中于回滚后落盘）。
    let admissionJudgment: ScenarioAdmissionJudgment | null = null;
    let conflictRunId: string | null = null;
    const deferredRejected: DecisionAuditRecord[] = [];
    try {
      return this.store.transaction(() => {
        // W3：创建事务开头绑定 RLS 租户上下文——部署 knowledgeScope 与可信 principal.orgId 收敛
        // 的同一租户，既有不同上下文即拒绝。该 Run 不涉知识域（notApplicable）时不需要企业范围：
        // 不要求企业范围（缺范围不挡创建），越权守卫照常生效。
        this.bindTenantContext(this.bindCommandTenantId(principal, knowledgePlan.kind !== 'notApplicable'));
        if (work.state !== 'ACTIVE') throw new PlatformError('WORK_ARCHIVED', workId);
        // Fast fail before the baseline append; runs.create re-checks single-Work admission inside
        // its own savepoint, so a submission that races an in-flight admit can never dispatch twice.
        // 队形步骤入口不走这道快速失败：每步至多一个活动 attempt 由认领主键保证（createStep
        // 同样不查两道活动 Run 约束），不同步骤的并行 Run 是队形语义的一部分。
        // QCP-01 平级复核 Run 与源 Run 同 Work 并行，同样跳过单活动 Run 快速失败。
        if (!override.formation && !override.peerReview) this.works.requireNoActiveRun(workId);
        const app = this.registry.active(work.appId, work.appVersion);
        this.requireApproval(app);
        // D20：场景准入（插件版本×场景×项目×角色×风险等级）先于任何写入；未命中或拒绝不落库。
        admissionJudgment = this.judgeScenarioAdmission(app, principal, {
          scenario: labels.scenario,
          riskLevel: labels.riskLevel,
          projectId: work.projectId,
          workId,
        });
        if (admissionJudgment?.denied !== undefined) {
          throw new PlatformError('RUN_SCENARIO_ADMISSION_DENIED', admissionJudgment.denied);
        }
        // D20：同一 app 内同幂等键已存在 Run 时拒绝重复创建；唯一索引是并发竞态的兜底。
        if (idempotencyKey) {
          const existing = this.store.runByIdempotencyKey(work.appId, idempotencyKey);
          if (existing) {
            conflictRunId = existing.runId;
            throw new PlatformError('RUN_IDEMPOTENCY_CONFLICT', `${existing.runId}:${existing.snapshot.state}`);
          }
        }
        // E2-3: per-project budget gate, checked before any model resolution or launch.
        this.requireProjectQuota(work.projectId);
        // Runs stay persistent when no executor is configured; the workbench must show that truth
        // and offer configuration, never imply execution has started.
        const model = this.resolveRunModel(this.modelRuntimeDigest(app), principal, options, app);
        const available = this.availableForApp(app, principal);
        if (available.entries.some((entry) => entry.enabled) && !model) {
          throw new PlatformError('MODEL_SELECTION_REQUIRED', '请选择一个可用模型后再开始运行。');
        }
        const workspace = work.workspaceId ? this.projects.workspace(work.workspaceId) : undefined;
        if (workspace) this.policy.authorize(principal, 'workspace.read', {
          projectId: work.projectId, workspaceId: workspace.workspaceId,
        });
        const history = this.runs.forWork(workId, 0, 20);
        // KA11/WP2：知识快照与可信租户范围在事务外取得（见上方 knowledgePlan）。企业范围缺失时
        // effectiveKnowledgeScope 已在取得绑定时以 KNOWLEDGE_SCOPE_UNAVAILABLE 可诊断拒绝。
        // Freeze the input revision and the Run in one transaction: the baseline digest IS the
        // canonical digest the Run records as inputDigest, so the work ledger and the execution
        // agree on exactly what was frozen, and a rebatch appends a new revision — it never
        // mutates the revision an already-admitted run points at.
        const inputDigest = runInputDigest(input);
        const baseline = this.inputBaselines.append({
          workId,
          sourceRef: options.sourceRef ?? `input:${inputDigest}`,
          digest: inputDigest,
        }, principal.actorId);
        // 场景侧：注册表缺省为内置五场景，故每次创建都解析并冻结 run.scenario；runs.create 的
        // context 体在记录体里携带该扩展键（登记与读回走 canonical 全体，读回经 runScenarioOf 校验形状）。
        // D20/D14：这里复用事务前为绑定解析的同一事实——绑定面与冻结体不产生第二个结论。
        const scenarioContext: { scenario: RunScenarioFact } = { scenario: scenarioFact };
        // ROL-05：队形步骤与平级复核是逐岗位独立的 Run，按该岗位的卡片镜头冻结绑定（写进记录体，
        // 不改表）；没有岗位身份的普通 Run 不做绑定，不猜一个默认镜头。
        const selectedRoleId = override.formation?.roleId ?? override.peerReview?.reviewerRoleId;
        const roleLensBinding = selectedRoleId !== undefined
          ? roleLensRunBindingOf(selectedRoleId, workId, scenarioFact.id ?? 'default')
          : undefined;
        // PLT-01：Run 落库前先封存（或沿用）Work 基线——本 Run 的 runId 记成基线的来源 Run，
        // 同一 Work 的后续 Run 共用同一个 workId+baselineVersion+投影摘要，引用随上下文冻结。
        const runId = override.runId ?? randomUUID();
        // 工作会话锚点：只读本 Work 当前绑定（不信任请求体/输入正文），与 Run 在同一事务冻结。
        // 无绑定的 Work 如实 anchor=null；页面发起同时登记 source=page 的 Submission（幂等键取
        // runId），把发起意图关联到本次 Run，不写原生会话日志、不共享会话。
        const anchorSource: 'page' | 'chat' | 'formation' = override.formation !== undefined
          ? 'formation'
          : options.source === 'chat' ? 'chat' : 'page';
        const binding = this.bindings.current(workId);
        const anchoredAt = new Date().toISOString();
        let anchor: NonNullable<RunRecord['anchor']> | null = null;
        if (binding) {
          const submission = anchorSource === 'page'
            ? this.submissions.record({
                workId,
                domainId: binding.domainId,
                sessionId: binding.sessionId,
                requestId: 'run:' + runId,
                submittedBy: principal.actorId,
                ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
                input,
                source: 'page',
                runId,
              }, principal.actorId)
            : undefined;
          anchor = {
            workId,
            bindingId: binding.bindingId,
            sessionId: binding.sessionId,
            source: anchorSource,
            ...(submission ? { submissionId: submission.submissionId } : {}),
            anchoredAt,
          };
        }
        const sealedWorkBaseline = this.sealWorkBaselineForRun({
          workId,
          runId,
          app,
          ...(knowledgePlan.kind === 'bound' ? { knowledgeSnapshotDigest: knowledgePlan.knowledge.snapshotDigest } : {}),
          ...(work.projectId === undefined
            ? {}
            : { profileRevision: new ProjectProfileStore(this.store.db).latest(work.projectId)?.version }),
          model,
        });
        // PLT-11：基线引用随 Run 上下文一起冻结（封存失败即整个创建事务回滚，不留半个基线）。
        const workBaselineContext: { workBaselineRef: RunWorkBaselineRef } = {
          workBaselineRef: {
            workId,
            baselineVersion: sealedWorkBaseline.baselineVersion,
            projectionDigest: sealedWorkBaseline.projectionDigest,
          },
        };
        const formationContext: { formation?: FormationRunOverride['formation'] } = override.formation
          ? { formation: override.formation }
          : {};
        // M11：受信个案绑定只由服务端内部选项写入持久内部字段（不进 input/公开投影），并核对 Work 真实项目。
        const trustedCaseBinding = options.trustedCaseBinding;
        if (trustedCaseBinding !== undefined) {
          assertTrustedCaseMatchesWork(trustedCaseBinding, { workId, projectId: work.projectId, appId: work.appId });
        }
        const baseRunContext = {
          ...scenarioContext,
          anchor,
          ...(roleLensBinding !== undefined ? { roleLensBinding } : {}),
          ...(workspace ? { workspace } : {}),
          ...(knowledgePlan.kind === 'bound' ? { knowledge: knowledgePlan.knowledge } : {}),
          ...(inputManifest ? { inputManifest } : {}),
          ...(clinicalRoleSelection ? { clinicalRoleSelection } : {}),
          // QCP-01：复核岗位冻结进 Run 的临床角色选角（平级复核不是源 Run 的角色）。
          ...(override.peerReview === undefined
            ? {}
            : {
                clinicalRoleSelection: {
                  topics: ['peer-review'],
                  roles: [{ id: override.peerReview.reviewerRoleId, version: '1' }],
                },
              }),
          // COMMAND 意图：派发意图延迟到绑定写回（runApplyKnowledge 同事务补入），创建不先入队。
          ...(knowledgePlan.kind === 'deferred' ? { deferDispatch: true as const } : {}),
          context: {
            ...formationContext,
            // PLT-11：Work 基线引用随 Run 上下文一起冻结（没有基线就不写）。
            ...workBaselineContext,
            goal: override.goal ?? work.goal ?? work.title,
            previousRuns: history.items.reverse().map((previous) => ({
              runId: previous.runId, input: previous.input, result: previous.result,
            })),
            truncated: history.total > history.items.length,
          },
        };
        // M12：内部受信绑定经服务端专用守卫写入（拒绝同名键含 context 嵌套注入）；runs 铺平到记录顶层。
        const runContext = trustedCaseBinding !== undefined
          ? withInternalTrustedCaseBinding(baseRunContext, trustedCaseBinding)
          : baseRunContext;
        // 队形步骤与平级复核入口换 runs.createStep：不查单活动 Run 约束；队形身份与复核身份
        // 由各自的审计/记录体补齐。
        // RB3B：三入口传真实已鉴权主体；岗位仅取服务端已核编排步骤岗或可信复核岗（与上方
        // selectedRoleId 同源），请求体没有对应入口；资格拒绝在冻结事务内分流（记拒学审计），
        // 不阻建单、不回滚外层。
        const authVerdict: RunAuthorizationVerdict = {};
        const authorization = {
          principal: { ...principal },
          formationRoleId: selectedRoleId,
          verdict: authVerdict,
        };
        let run = override.formation !== undefined || override.peerReview !== undefined
          ? this.runs.createStep(app, input, principal.actorId, model, workId, runContext, runId, authorization)
          : this.runs.create(app, input, principal.actorId, model, workId, runContext, runId, authorization);
        if (authVerdict.denial !== undefined) {
          this.store.audit(principal.actorId, 'RUN_AUTHORIZATION_DENIED', run.runId, {
            denial: authVerdict.denial.denial ?? null,
          });
        }
        if (run.inputDigest !== baseline.digest) {
          // Unreachable by construction (both derive from runInputDigest(input)); asserted so a
          // future refactor cannot silently split the ledger from the execution contract.
          throw new PlatformError('RUN_INPUT_FROZEN_MISMATCH', baseline.digest);
        }
        if (idempotencyKey) {
          this.store.runAttachIdempotencyKey(run.runId, idempotencyKey);
          run = this.runs.get(run.runId);
        }
        // 自治档位决策门：创建 Run 后的最后判定（这样有 runId 可归审计）；独立证据=场景准入
        // 给出了显式允许。拒绝即整个冻结事务回滚，被拒审计在回滚后补写，决策审计与 Run 行同成同败。
        this.gateRunCreation({
          appId: work.appId,
          scenarioId: labels.scenario,
          principal,
          runId: run.runId,
          workId,
          admissionJudgment,
        }, deferredRejected);
        // D20：准入结论与创建同事务落审计（主体=创建者，对象=Run，原因=策略表判定依据）。
        if (admissionJudgment) {
          this.store.audit(principal.actorId, 'RUN_SCENARIO_ADMISSION_GRANTED', run.runId, admissionJudgment.request);
        }
        // D14 例外/缺省记录：未声明知识域=显式「不适用」；开发态无快照=如实缺省，二者都不是绑定。
        if (knowledgePlan.kind === 'notApplicable') {
          this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_NOT_APPLICABLE', run.runId, {
            appId: app.appId,
            appVersion: app.appVersion,
            releaseDigest: app.releaseDigest,
            reason: 'descriptor 未声明 knowledgePluginId',
          });
        } else if (knowledgePlan.kind === 'absent') {
          this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_BINDING_ABSENT', run.runId, {
            appId: app.appId,
            appVersion: app.appVersion,
            pluginId: app.draft.descriptor.knowledgePluginId,
            bindingPolicy: this.knowledgeBindingPolicy,
            reason: 'development-double 下无可用快照源，如实缺省',
          });
        } else if (knowledgePlan.kind === 'deferred') {
          this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_BINDING_DEFERRED', run.runId, {
            appId: app.appId,
            appVersion: app.appVersion,
            pluginId: knowledgePlan.request.pluginId,
            bindingPolicy: this.knowledgeBindingPolicy,
            reason: 'service 策略异步绑定：绑定命令已入队，写回后补派发',
          });
        } else {
          const knowledge = knowledgePlan.knowledge;
          this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_BOUND', run.runId, {
            pluginId: knowledge.pluginId,
            projectId: knowledge.projectId ?? null,
            bindingMode: knowledge.bindingMode ?? 'legacy',
            bindId: knowledge.bindId ?? null,
            bindDigest: knowledge.bindDigest ?? null,
            bindingEpoch: knowledge.bindingEpoch ?? null,
            snapshotDigest: knowledge.snapshotDigest,
            total: knowledge.total,
            ...(options.knowledgeMode === 'OFF'
              ? { knowledgeMode: 'OFF' as const, knowledgeAnnotation: 'disabled-by-arm' as const }
              : {}),
          });
        }
        if (anchor) {
          this.store.audit(principal.actorId, 'RUN_CHAT_ANCHORED', run.runId, {
            workId,
            bindingId: anchor.bindingId,
            sessionId: anchor.sessionId,
            source: anchor.source,
            ...(anchor.submissionId !== undefined ? { submissionId: anchor.submissionId } : {}),
            anchoredAt: anchor.anchoredAt,
          });
        }
        this.auditReadBoundary(principal, run.runId);
        // KT-2：输入工件清单是与知识绑定同级的冻结事实——声明了哪些工件类型，或如实缺省。
        if (inputManifest) {
          this.store.audit(principal.actorId, 'RUN_INPUT_MANIFEST_DECLARED', run.runId, {
            digest: inputManifest.digest,
            count: inputManifest.artifacts.length,
            artifacts: [...inputManifest.artifacts],
          });
        } else {
          this.store.audit(principal.actorId, 'RUN_INPUT_MANIFEST_ABSENT', run.runId, {
            reason: '创建方未声明输入工件类型：知识槽位可满足性无法评估，检索降级为 scenario/topics 排序',
          });
        }
        // 目标 §1：选角条件与工件清单同级的冻结事实——声明了哪些任务主题（来源+值），或如实缺省。
        if (clinicalRoleSelection) {
          this.store.audit(principal.actorId, 'RUN_CLINICAL_ROLE_SELECTION_DECLARED', run.runId, {
            topics: [...clinicalRoleSelection.topics ?? []],
            sources: clinicalRoleSelectionSources,
          });
        } else {
          this.store.audit(principal.actorId, 'RUN_CLINICAL_ROLE_SELECTION_ABSENT', run.runId, {
            reason: '创建方未声明任务主题且应用未配置文档类型映射：按声明的角色需求选角',
          });
        }
        this.store.audit(principal.actorId, 'RUN_INPUT_FROZEN', run.runId, {
          workId,
          baselineId: baseline.baselineId,
          revision: baseline.revision,
          sourceRef: baseline.sourceRef,
          digest: baseline.digest,
          appId: app.appId,
          appVersion: app.appVersion,
          releaseDigest: app.releaseDigest,
          planDigest: app.plan.planDigest,
        });
        // COMMAND 意图：绑定命令与 Run 同事务入队（幂等键唯一，重复创建不会产生第二条命令）；
        // 租户只取可信 principal.orgId（本地租户规则 `?? 'default'`），不用别的身份替代。
        if (knowledgePlan.kind === 'deferred') {
          this.enqueueBindCommand(run.runId, run.snapshot.revision, knowledgePlan.request, this.bindCommandTenantId(principal));
        }
        return run;
      });
    } catch (error) {
      const rejection = this.classifyCreateRejection(error, work.appId, idempotencyKey, conflictRunId);
      const auditRejection = (): void => {
        this.flushRejectedDecisionAudits(deferredRejected);
        this.auditCreateRejection(rejection.error, principal, {
          target: workId,
          appId: work.appId,
          appVersion: work.appVersion,
          projectId: work.projectId,
          workId,
          scenario: labels.scenario,
          riskLevel: labels.riskLevel,
          admissionJudgment,
          idempotencyKey,
          conflictRunId: rejection.conflictRunId,
        });
      };
      // A01-W1c：批次外层事务未提交时，拒绝审计若就地写会随外层回滚一起丢失——推到外层回滚后
      // 补写并保持 rejection.error 上抛；非批次路径保持原行为（就地审计后抛 rejection.error）。
      if (override.defer !== undefined) override.defer.afterRollback.push(auditRejection);
      else auditRejection();
      throw rejection.error;
    }
  }
  /** 队形步骤 Run 创建入口（队形执行器 createStepRun 端口的落库侧）：按队形头行锁定的计划版本
   *  解析步骤身份与输入/输出工件名，主体用发起人（创建门按人工发起判定），幂等键为
   *  formation:<formationId>:<stepId>:<attempt>，目标文本由 formationStepGoal 组装；其余
   *  冻结、校验与创建审计同 createWorkRunShared。返回 runId。 */
  createFormationStepRun(
    request: StepRunRequest,
    options: {
      initiator: Principal;
      goal: string;
      /** A01-W1c：launchTransaction 批次事务注入的局部回调队列（afterCommit=外层提交后执行，
       *  afterRollback=外层回滚后补写）；未注入即非批次路径，行为与既有完全一致。纯同步，不跨 await。 */
      defer?: { afterCommit: Array<() => void>; afterRollback: Array<() => void> };
    },
  ): string {
    // 步骤的输入/输出工件名只存在于编排计划文档：先解析队形与计划，缺一或步骤/岗位不符即拒绝。
    const snapshot = this.store.formationGet(request.formationId);
    if (!snapshot) {
      throw new PlatformError('FORMATION_STEP_RUN_REQUEST_INVALID', `formation:${request.formationId}`);
    }
    const plan = this.store.orchestrationPlanGet(request.planId, snapshot.formation.planRevision);
    if (!plan) {
      throw new PlatformError(
        'FORMATION_STEP_RUN_REQUEST_INVALID',
        `plan:${request.planId}@${snapshot.formation.planRevision}`,
      );
    }
    let parsedPlan: OrchestrationPlan;
    try {
      parsedPlan = parseOrchestrationPlan(JSON.parse(plan.document));
    } catch (error) {
      throw new PlatformError(
        'FORMATION_STEP_RUN_REQUEST_INVALID',
        error instanceof Error ? error.message.slice(0, 300) : 'plan document',
      );
    }
    if (snapshot.formation.workId !== request.workId || snapshot.formation.planId !== request.planId ||
        plan.workId !== request.workId || plan.scenarioId !== snapshot.formation.scenarioId ||
        plan.planId !== request.planId || plan.version !== snapshot.formation.planRevision ||
        parsedPlan.planId !== request.planId || parsedPlan.version !== snapshot.formation.planRevision ||
        parsedPlan.scenarioId !== snapshot.formation.scenarioId) {
      throw new PlatformError('FORMATION_STEP_RUN_REQUEST_INVALID', '步骤与冻结的工作、计划或场景不一致');
    }
    const step = parsedPlan.steps.find((item) => item.stepId === request.stepId);
    if (!step || step.roleId !== request.roleId) {
      throw new PlatformError('FORMATION_STEP_RUN_REQUEST_INVALID', `step:${request.stepId}`);
    }
    const goal = formationStepGoal(options.goal, step);
    // ROL-05：步骤 Run 自带本岗选角——roles 取该岗位在本 release 临床角色快照里的声明版本；
    // 快照缺位或没有该岗位时不注入，保留既有缺省行为（不猜版本）。
    const stepWork = this.works.get(request.workId);
    const stepApp = this.registry.active(stepWork.appId, stepWork.appVersion);
    const stepRole = stepApp.plan.clinicalRoles?.roles.find((candidate) => candidate.id === request.roleId);
    const run = this.createWorkRunShared(
      request.workId,
      {
        formationId: request.formationId,
        planId: request.planId,
        stepId: request.stepId,
        roleId: request.roleId,
        attempt: request.attempt,
        goal,
        // ORC-11：泵算出的强制分段随 Run 输入冻结（contextSegments），不改表、不整篇装入。
        ...(request.contextSegments === undefined ? {} : { contextSegments: request.contextSegments }),
      },
      options.initiator,
      { scenario: snapshot.formation.scenarioId },
      {
        goal,
        idempotencyKey: `formation:${request.formationId}:${request.stepId}:${request.attempt}`,
        runId: formationStepRunId(request),
        formation: {
          formationId: request.formationId,
          planId: request.planId,
          stepId: request.stepId,
          roleId: request.roleId,
          attempt: request.attempt,
        },
        ...(stepRole
          ? { clinicalRoleSelection: { roles: [{ id: stepRole.id, version: stepRole.version }] } }
          : {}),
      },
    );
    // A01-W1c：批次事务内创建时 lead 物化（ensurePlanForLeadRun）推至外层提交成功后执行；
    // 非批次路径保持原行为立即执行。本块自带 catch 审计不吞错；提交后动作异常不走回滚分支。
    const materializeLeadPlan = (): void => {
      try {
        const wiring = this.collaborationWiringOf();
        if (wiring !== null && wiring.enabled()) {
          const leadStep = snapshot.steps.find((item) => item.stepId === request.stepId);
          if (leadStep?.kind === 'lead') {
            wiring.ensurePlanForLeadRun({
              formation: snapshot,
              leadRun: run,
              projectId: stepWork.projectId ?? 'default',
              tenantId: run.knowledge?.orgId ?? options.initiator.orgId ?? 'default',
              regionId: run.knowledge?.region ?? options.initiator.region ?? 'default',
            });
          }
        }
      } catch (error) {
        this.auditWithRedaction('system:collaboration-wiring', 'COLLAB_REVISION_WIRING_FAILED', run.runId, {
          runId: run.runId,
          stepId: request.stepId,
          code: (error as { code?: unknown }).code ?? (error instanceof Error ? error.message.slice(0, 120) : 'UNKNOWN'),
        });
      }
    };
    if (options.defer !== undefined) options.defer.afterCommit.push(materializeLeadPlan);
    else materializeLeadPlan();
    return run.runId;
  }
  /** 按开关懒装配协作修订接线（仅 PG 控制存储具备 db/transaction/EL-03 端口时）。 */
  private collaborationWiringOf(): CollaborationRevisionWiring | null {
    if (!collabRevisionFlowEnabled()) return null;
    if (this.collaborationWiring !== undefined) return this.collaborationWiring;
    const store = this.store as unknown as {
      db?: unknown; transaction?: unknown; audit?: unknown;
      deliveryFinalReceiptIssue?: unknown; artifacts?: unknown;
    };
    if (store.db === undefined || typeof store.transaction !== 'function' || typeof store.deliveryFinalReceiptIssue !== 'function') {
      this.collaborationWiring = null;
      return null;
    }
    this.collaborationWiring = createCollaborationRevisionWiring({
      store: store as never,
      // K11：QC 判词只认该复核 Run 的独立受保护执行判词审计；K10 的 Run findings 模型自报入口已移除。
      qcVerdictOf: createPgQcVerdictResolver(store.db as PgConnection),
    });
    return this.collaborationWiring;
  }
  /** K13/K14/K15/K16：修订计划复核物化门——复用建计划判据（requiresCollaborationPlan）：开关关/非复核/
   *  普通无计划队形返回 undefined（兼容放行）；开关开且协作形态 review 缺 wiring 或缺计划返回 false
   *  （不派发）并写 COLLAB_REVIEW_DISPATCH_BLOCKED 审计留痕；已有计划仍须 MATERIALIZED 且存在当前目标。
   *  K16：审计写失败等异常不吞，原样上抛由执行器预检整批中止且本批零创建。 */
  private reviewReadyFor(formationId: string, stepId: string): boolean | undefined {
    const wiring = this.collaborationWiringOf();
    const enabled = wiring === null ? collabRevisionFlowEnabled() : wiring.enabled();
    if (!enabled) return undefined;
    const snapshot = this.store.formationGet(formationId);
    const step = snapshot?.steps.find((item) => item.stepId === stepId);
    if (snapshot === undefined || step === undefined) return undefined;
    return reviewReadyDecisionOf({
      enabled,
      stepKindOf: () => step.kind,
      requiresPlan: requiresCollaborationPlan(snapshot),
      wiringAvailable: wiring !== null,
      getPlan: () => {
        if (wiring === null) throw new PlatformError('COLLAB_WIRING_UNAVAILABLE', formationId);
        return wiring.service.getPlan(collaborationPlanIdOf(formationId));
      },
      onBlocked: (reason) => {
        this.auditWithRedaction('system:collaboration-wiring', 'COLLAB_REVIEW_DISPATCH_BLOCKED', formationId, {
          formationId,
          stepId,
          reason,
        });
      },
    });
  }
  /** 步骤 Run 终态：真实推进协作修订链（草稿/贡献/整合/物化/独立 QC），异常审计后由调用方
   *  不结算该步骤（防提前 settle）；K9：协作写成功后按 wiring 给出的续作提示，在结算前经既有
   *  补丁守卫受控重开真实主笔/复核步骤，留 attempt 与审计。返回 true 表示不得结算。 */
  private handleCollaborationRunTerminal(record: RunRecord): boolean {
    const wiring = this.collaborationWiringOf();
    if (wiring === null || !wiring.enabled()) return false;
    const attempt = this.store.formationAttemptByRun(record.runId);
    if (attempt === undefined || attempt.outcome !== null) return false;
    const result = stepRunResultOf(record);
    if (result === undefined) return false;
    const snapshot = this.store.formationGet(attempt.formationId);
    if (snapshot === undefined) return false;
    const work = this.store.workGet(snapshot.formation.workId);
    const wiringResult = wiring.onStepRunTerminal({
      formation: snapshot,
      run: record,
      attempt,
      outcome: result.outcome,
      projectId: work?.projectId ?? 'default',
      tenantId: record.knowledge?.orgId ?? 'default',
      regionId: record.knowledge?.region ?? 'default',
      artifact: wiring.artifactOfRun(record.runId),
    });
    if (wiringResult.continuation === undefined) return false;
    const reopened = applyCollaborationContinuation(
      {
        formationGet: (formationId) => this.store.formationGet(formationId),
        formationStepCas: (formationId, stepId, patch, expected) =>
          formationStepCas(this.store.db, formationId, stepId, patch, expected),
      },
      attempt.formationId,
      wiringResult.continuation === 'LEAD' ? 'lead' : 'review',
    );
    if (reopened.opened) {
      this.auditWithRedaction('system:collaboration-wiring', 'COLLAB_REVISION_CONTINUATION_OPENED', attempt.formationId, {
        formationId: attempt.formationId,
        stepId: reopened.stepId ?? null,
        attempt: reopened.attempt ?? null,
        planId: wiringResult.planId,
        trigger: wiringResult.action,
        continuation: wiringResult.continuation,
      });
      return false;
    }
    if (reopened.reason === 'ALREADY_OPEN' || reopened.reason === 'FORMATION_INACTIVE') return false;
    throw new PlatformError('COLLAB_REVISION_CONTINUATION_REFUSED', `${wiringResult.continuation}:${reopened.reason}`);
  }
  /** 注册表里的场景；场景未登记返回 undefined，不抛（队形入口自行拒绝）。 */
  private registeredScenario(scenarioId: string): Scenario | undefined {
    return this.scenarioRegistry.has(scenarioId) ? this.scenarioRegistry.get(scenarioId) : undefined;
  }
  /** ORC-01：本 Work 已封存输入工件名的并集（取最近 100 个 Run 的 inputManifest）；没有即空数组，
   *  不臆造证据。只读，不写库。 */
  private workEvidenceRefsOf(workId: string): string[] {
    const artifacts = new Set<string>();
    const page = this.store.runsForWork(workId, 0, 100);
    for (const run of page.items) {
      for (const artifact of run.inputManifest?.artifacts ?? []) artifacts.add(artifact);
    }
    return [...artifacts];
  }
  /** 队形执行开关（部署装配一次性设置；运行期不翻动）。 */
  setFormationEnabled(enabled: boolean): void {
    this.formationEnabled = enabled;
  }
  /** WP-03 决策开关（部署装配一次性设置；运行期不翻动）。 */
  setDecisionSwitches(switches: DecisionSwitches): void {
    this.decisionSwitches = switches;
  }
  /** 启动队形（显式入口）：授权与 Work 可见性先于任何写入；计划与队形由 formation-service 落库。 */
  startWorkFormation(workId: string, input: FormationStartInput, principal: Principal): FormationView {
    this.policy.authorize(principal, 'formation.start');
    this.getWork(workId, principal);
    return this.formations.start(workId, input, principal);
  }
  /** 读 Work 的队形视图；没有队形按 FORMATION_NOT_FOUND 拒绝。步骤附带最近一次 Run 与失败原因。 */
  getWorkFormation(workId: string, principal: Principal): FormationView {
    this.getWork(workId, principal);
    const view = this.formations.get(workId);
    const snapshot = this.store.formationLatestByWork(workId);
    return snapshot === undefined ? view : this.formationViewWithStepRuns(workId, snapshot.formation.formationId, view);
  }
  /** (c) 取该队形各步骤最近一次 Run：按 createdAt 倒序，同刻再按步骤尝试号与 runId 打破平局。 */
  private latestStepRunsOf(workId: string, formationId: string, stepIds: readonly string[]): Map<string, RunRecord> {
    const wanted = new Set(stepIds);
    const found = new Map<string, RunRecord>();
    if (wanted.size === 0) return found;
    const pageSize = 100;
    const maxRuns = 2_000;
    for (let offset = 0; offset < maxRuns; offset += pageSize) {
      const page = this.store.runsForWork(workId, offset, pageSize);
      for (const run of page.items) {
        const identity = (run.context as { formation?: { formationId?: unknown; stepId?: unknown; attempt?: unknown } } | undefined)?.formation;
        if (!identity || identity.formationId !== formationId || typeof identity.stepId !== 'string') continue;
        if (!wanted.has(identity.stepId)) continue;
        const current = found.get(identity.stepId);
        if (current === undefined || this.isNewerStepRun(run, identity.attempt, current)) {
          found.set(identity.stepId, run);
        }
      }
      if (page.items.length < pageSize || offset + page.items.length >= page.total) break;
    }
    return found;
  }
  /** 步骤 Run 先后比较：createdAt 新者在前；同刻按冻结的尝试号、再按 runId 字典序打破平局。 */
  private isNewerStepRun(candidate: RunRecord, candidateAttempt: unknown, current: RunRecord): boolean {
    if (candidate.createdAt !== current.createdAt) return candidate.createdAt > current.createdAt;
    const currentAttempt = (current.context as { formation?: { attempt?: unknown } } | undefined)?.formation?.attempt;
    const left = typeof candidateAttempt === 'number' ? candidateAttempt : -1;
    const right = typeof currentAttempt === 'number' ? currentAttempt : -1;
    if (left !== right) return left > right;
    return candidate.runId > current.runId;
  }
  /** (c) 队形视图补齐每步 runId 与 lastReason（取该步最近一次 Run 的 snapshot.reason，缺失为 null）。 */
  private formationViewWithStepRuns(workId: string, formationId: string, view: FormationView): FormationView {
    const latest = this.latestStepRunsOf(workId, formationId, view.steps.map((step) => step.stepId));
    return Object.freeze({
      ...view,
      steps: Object.freeze(view.steps.map((step) => {
        const run = latest.get(step.stepId);
        return Object.freeze({
          ...step,
          runId: run?.runId ?? null,
          lastReason: run?.snapshot.reason ?? null,
        });
      })),
    });
  }
  /** SCN-05：读跨应用接力交接留痕（可按队形过滤）；只读，不新增任何接力通道。 */
  relayHandoffs(formationId: string | undefined, principal: Principal): RelayHandoffRecord[] {
    this.policy.authorize(principal, 'work.read');
    return relayHandoffsOf(this.store.db, formationId);
  }
  /** ORC-07：把某次 QC Run 的阻塞发现归为缺陷模式候选（同类候选累加发生次数）。
   *  责任岗位缺省取被复核步骤（QC 步骤的第一个依赖）的岗位，取不到退回本步骤岗位。
   *  只提名不验证——验证走 verifyDefectPattern，且必须由独立岗位做出。 */
  proposeDefectPatterns(
    runId: string,
    input: { ownerRoleId?: string; findingKeys?: readonly string[] },
    principal: Principal,
  ): { items: DefectPatternRow[] } {
    this.policy.authorize(principal, 'run.review');
    const run = this.getRun(runId, principal);
    const findings = this.store.findings(run.runId)
      .filter((finding) => (input.findingKeys === undefined
        ? finding.severity === 'error'
        : input.findingKeys.includes(finding.key)));
    if (findings.length === 0) return { items: [] };
    const attempt = this.store.formationAttemptByRun(run.runId);
    const snapshot = attempt === undefined ? undefined : this.store.formationGet(attempt.formationId);
    const step = snapshot?.steps.find((row) => row.stepId === attempt?.stepId);
    const reviewedStep = snapshot?.steps.find((row) => row.stepId === step?.dependsOn[0]);
    const ownerRoleId = input.ownerRoleId ?? reviewedStep?.roleId ?? step?.roleId ?? run.clinicalRoleSelection?.roles?.[0]?.id;
    if (ownerRoleId === undefined) throw new PlatformError('DEFECT_PATTERN_INVALID', 'ownerRoleId');
    const items = this.store.transaction(() => findings.map((finding) => defectPatternPropose(this.store.db, {
      findingKey: finding.key,
      kind: finding.kind,
      summary: finding.summary ?? finding.key,
      ownerRoleId,
      sourceRunId: run.runId,
      proposedBy: principal.actorId,
    })));
    this.auditWithRedaction(principal.actorId, 'DEFECT_PATTERN_PROPOSED', run.runId, {
      ownerRoleId,
      patterns: items.map((item) => ({ patternId: item.patternId, occurrences: item.occurrences })),
    });
    return { items };
  }
  /** ORC-07：独立验证一条缺陷模式候选。验证岗位不得与责任岗位相同；同类反复出现（发生次数达到
   *  阈值）才允许接受，否则按 DEFECT_PATTERN_NOT_RECURRING 拒绝；决定落的行与审计一并返回。 */
  verifyDefectPattern(
    patternId: string,
    input: { accepted: boolean; note: string },
    principal: Principal,
  ): DefectPatternRow {
    this.policy.authorize(principal, 'run.review');
    // C-43：验证岗位由服务端主体解析（开发角色账号取其角色，否则取操作者 ID），
    // 请求体不能再自填 verifierRoleId 绕开独立岗位验证；自证拒绝仍由内核兜底。
    const verifierRoleId = principal.role ?? principal.actorId;
    const record = defectPatternDecide(this.store.db, {
      patternId,
      verifierRoleId,
      accepted: input.accepted,
      note: input.note,
      at: new Date().toISOString(),
    });
    this.auditWithRedaction(
      principal.actorId,
      record.state === 'VERIFIED' ? 'DEFECT_PATTERN_VERIFIED' : 'DEFECT_PATTERN_REJECTED',
      patternId,
      {
        ownerRoleId: record.ownerRoleId,
        verifierRoleId: record.verifiedBy,
        occurrences: record.occurrences,
      },
    );
    return record;
  }
  /** ORC-07：某责任岗位的预检清单（只含已验证模式）。 */
  defectPrecheck(roleId: string, principal: Principal): PrecheckItem[] {
    this.policy.authorize(principal, 'work.read');
    return defectPrecheckForRole(this.store.db, roleId);
  }
  /** ORC-07：按编号读一条缺陷模式；没有返回 undefined。 */
  defectPattern(patternId: string, principal: Principal): DefectPatternRow | undefined {
    this.policy.authorize(principal, 'work.read');
    return defectPatternOf(this.store.db, patternId);
  }
  /** ORC-05：死锁仲裁一次只裁一条发现——被裁键必须在本 Run 的待裁死锁发现里，其余待裁原样保留。
   *  多裁、裁不在清单里的、无证据引用都由内核拒绝（ARBITRATION_*），决定落库并留审计。 */
  arbitrateDeadlockFinding(
    runId: string,
    input: { findingKey: string; verdict: 'producer' | 'reviewer'; evidenceRefs: readonly string[] },
    principal: Principal,
  ): DeadlockArbitrationRecord {
    this.policy.authorize(principal, 'run.review');
    const run = this.getRun(runId, principal);
    // 已裁过的发现不再进待裁清单：一条发现只能被裁一次，后续仲裁不能翻旧账。
    const ruledKeys = new Set(deadlockArbitrationsOf(this.store.db, run.runId).map((item) => item.ruledKey));
    const pending = this.store.findings(run.runId)
      .filter((finding) => finding.escalationLevel === 'producer-reviewer-deadlock')
      .filter((finding) => !ruledKeys.has(finding.key))
      .map((finding) => finding.key);
    const result: DeadlockArbitrationResult = arbitrateOneFinding({
      pending,
      arbitrated: [{ findingKey: input.findingKey, verdict: input.verdict, evidenceRefs: input.evidenceRefs }],
    });
    const record: DeadlockArbitrationRecord = {
      arbitrationId: `arb-${randomUUID()}`,
      runId: run.runId,
      ruledKey: result.ruledKey,
      verdict: result.verdict,
      evidenceRefs: result.evidenceRefs,
      remaining: result.remaining,
      ruledBy: principal.actorId,
      ruledAt: new Date().toISOString(),
    };
    this.store.transaction(() => deadlockArbitrationInsert(this.store.db, record));
    this.auditWithRedaction(principal.actorId, 'DEADLOCK_ARBITRATION_RULED', run.runId, {
      arbitrationId: record.arbitrationId,
      ruledKey: record.ruledKey,
      verdict: record.verdict,
      remaining: record.remaining,
    });
    return record;
  }
  /** ORC-05：候选修订的差异校验——只允许改发现指向的行区间，未涉部分必须与原版本逐行一致；
   *  独立复核回执必须通过且引用/摘要都绑定新修订。通过后落一条校验留痕并留审计。 */
  verifyRevision(
    runId: string,
    input: {
      findingKeys: readonly string[];
      original: { ref: string; digest: string; lines: readonly string[] };
      revised: { ref: string; digest: string; lines: readonly string[] };
      changes: readonly RevisionFindingChange[];
      changeNote: string;
      receipt: { artifactRef: string; artifactDigest: string; verdict: string };
    },
    principal: Principal,
  ): { verificationId: string; changedLines: number } {
    this.policy.authorize(principal, 'run.review');
    const run = this.getRun(runId, principal);
    const scope = verifyRevisionScope({
      originalLines: input.original.lines,
      revisedLines: input.revised.lines,
      changes: input.changes,
      changeNote: input.changeNote,
    });
    bindRevisionReceipt({
      revisedRef: input.revised.ref,
      revisedDigest: input.revised.digest,
      receipt: input.receipt,
    });
    if (input.findingKeys.length === 0) throw new PlatformError('REVISION_FINDINGS_REQUIRED');
    const verificationId = `rev-${randomUUID()}`;
    this.store.transaction(() => revisionVerificationInsert(this.store.db, {
      verificationId,
      workId: run.workId ?? '',
      runId: run.runId,
      findingKeys: [...input.findingKeys],
      originalRef: input.original.ref,
      originalDigest: input.original.digest,
      revisedRef: input.revised.ref,
      revisedDigest: input.revised.digest,
      changeNote: input.changeNote,
      changedLines: scope.changedLines,
      verifiedBy: principal.actorId,
      verifiedAt: new Date().toISOString(),
    }));
    this.auditWithRedaction(principal.actorId, 'REVISION_VERIFIED', run.runId, {
      verificationId,
      findingKeys: [...input.findingKeys],
      revisedRef: input.revised.ref,
      revisedDigest: input.revised.digest,
      changedLines: scope.changedLines,
    });
    return { verificationId, changedLines: scope.changedLines };
  }
  /** ORC-05：读某 Run 的死锁仲裁留痕。 */
  deadlockArbitrations(runId: string, principal: Principal): DeadlockArbitrationRecord[] {
    this.policy.authorize(principal, 'run.read');
    this.getRun(runId, principal);
    return deadlockArbitrationsOf(this.store.db, runId);
  }
  /** ORC-06：受审计的预算扩限入口。只允许上调（每维 next > 当前值），必须带原因；
   *  写入一条扩限登记并落审计，判定端（队形泵）只按登记值抬高上限，从不静默放宽。
   *  没有任何维度或原因为空即拒绝（BUDGET_EXTENSION_INVALID，零写入）。 */
  extendWorkBudget(
    workId: string,
    request: Partial<Record<BudgetExtensionField, number>>,
    reason: string,
    principal: Principal,
  ): { workId: string; extension: Partial<Record<BudgetExtensionField, number>>; records: WorkBudgetExtensionRecord[] } {
    this.policy.authorize(principal, 'formation.start');
    this.getWork(workId, principal);
    if (typeof reason !== 'string' || !reason.trim()) {
      throw new PlatformError('BUDGET_EXTENSION_INVALID', 'reason');
    }
    const fields = BUDGET_EXTENSION_FIELDS.filter((field) => request[field] !== undefined);
    if (fields.length === 0) throw new PlatformError('BUDGET_EXTENSION_INVALID', 'fields');
    const planRecord = this.store.orchestrationPlanActive(workId);
    const declared = planRecord === undefined
      ? DEFAULT_PLAN_BUDGET
      : parseOrchestrationPlan(JSON.parse(planRecord.document)).budget;
    const current = mergeBudgetExtension(declared, workBudgetExtensionOf(this.store.db, workId));
    const at = new Date().toISOString();
    const records = this.store.transaction(() => fields.map((field) => {
      const next = request[field] as number;
      const record: WorkBudgetExtensionRecord = {
        extensionId: `ext-${randomUUID()}`,
        workId,
        field,
        previous: current[field],
        next,
        reason: reason.trim(),
        grantedBy: principal.actorId,
        grantedAt: at,
      };
      workBudgetExtensionInsert(this.store.db, record);
      return record;
    }));
    this.auditWithRedaction(principal.actorId, 'WORK_BUDGET_EXTENDED', workId, {
      reason: reason.trim(),
      fields: records.map((record) => ({
        field: record.field, previous: record.previous, next: record.next,
      })),
    });
    return { workId, extension: workBudgetExtensionOf(this.store.db, workId), records };
  }
  /** ORC-11：记录预算压缩后的上下文摘要。五项强制内容（禁用条件、反例、许可、缺证动作、
   *  可续读定位）缺任一即拒绝并留审计——摘要不落库、不驱动判定；通过时按 Run 落一行并留审计。 */
  recordRunContextSummary(
    runId: string,
    sections: Partial<ContextSummarySections>,
    principal: Principal,
  ): { accepted: true; sections: ContextSummarySections } {
    this.policy.authorize(principal, 'run.input');
    this.getRun(runId, principal);
    const verdict = guardContextSummary(sections);
    if (!verdict.accepts) {
      this.auditWithRedaction(principal.actorId, 'RUN_CONTEXT_SUMMARY_REJECTED', runId, {
        missing: verdict.missing,
        display: verdict.display,
        drivesJudgement: verdict.drivesJudgement,
      });
      throw new PlatformError('CONTEXT_SUMMARY_INCOMPLETE', verdict.missing.join(','));
    }
    const at = new Date().toISOString();
    this.store.db.prepare(
      `INSERT INTO run_context_summaries(run_id,body,recorded_by,recorded_at) VALUES(?,?,?,?)
       ON CONFLICT(run_id) DO UPDATE SET body=excluded.body, recorded_by=excluded.recorded_by,
         recorded_at=excluded.recorded_at`,
    ).run(runId, JSON.stringify(verdict.sections), principal.actorId, at);
    this.auditWithRedaction(principal.actorId, 'RUN_CONTEXT_SUMMARY_ACCEPTED', runId, {
      resumeFrom: verdict.sections.resumeFrom,
    });
    return { accepted: true, sections: verdict.sections };
  }
  /** AUT-05：战绩驱动的首次放宽必须先经人确认。给定岗位×场景×动作与租户上限/阈值，按现有策略
   *  命中档算调整结论：只有 RELAXED 才开待确认决定包（同一对岗位×场景×动作幂等复用），
   *  已确认的返回 CONFIRMED；未命中策略、无战绩、非放宽方向都不开包。确认回写走
   *  onDecided 钩子（approve → CONFIRMED、reject → REJECTED），并留审计。 */
  requestAutonomyRelaxation(
    input: {
      roleId: string;
      scenarioId: string;
      action: TrackAction;
      tenantCap: AutonomyLevel;
      thresholds: AutonomyThresholds;
      environmentChanged?: boolean;
      tier?: ExperienceLevel | null;
    },
    principal: Principal,
  ): {
    state: 'NO_POLICY' | 'NO_TRACK_RECORD' | 'NOT_RELAXABLE' | 'PENDING' | 'CONFIRMED' | 'REJECTED';
    level?: AutonomyLevel;
    direction?: string;
    basis: readonly string[];
    packageId?: string;
  } {
    this.policy.authorize(principal, 'decision.open');
    const roleId = input?.roleId;
    const scenarioId = input?.scenarioId;
    if (typeof roleId !== 'string' || !roleId.trim()) throw new PlatformError('AUTONOMY_RELAX_INVALID', 'roleId');
    if (typeof scenarioId !== 'string' || !scenarioId.trim()) throw new PlatformError('AUTONOMY_RELAX_INVALID', 'scenarioId');
    if (input.action !== 'release' && input.action !== 'other') throw new PlatformError('AUTONOMY_RELAX_INVALID', 'action');
    if (!['A0', 'A1', 'A2', 'A3'].includes(input.tenantCap)) throw new PlatformError('AUTONOMY_RELAX_INVALID', 'tenantCap');
    for (const key of ['relaxCompleted', 'relaxCorrectedRate', 'tightenCorrectedRate'] as const) {
      const value = input.thresholds?.[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new PlatformError('AUTONOMY_RELAX_INVALID', `thresholds.${key}`);
      }
    }
    if (!Number.isSafeInteger(input.thresholds.relaxCompleted) || input.thresholds.relaxCompleted < 1
        || input.thresholds.relaxCorrectedRate > input.thresholds.tightenCorrectedRate
        || input.thresholds.tightenCorrectedRate > 1) throw new PlatformError('AUTONOMY_RELAX_INVALID', 'thresholds');
    // 调整阈值只能由租户具名管理员给出，外部请求不能提高部署上限，也不能自报更高经验档。
    assertAutonomyPolicyAdmin(principal, this.autonomyAdminActors);
    const scope = trackScopeOf(principal, this.knowledgeScope);
    const managed = this.knowledgeScope?.mode === 'enterprise' || scope.orgId !== undefined;
    const regulatedCap = input.action === 'release' && this.releaseTier?.regulated ? 'A1' : 'A3';
    const tenantCap = [input.tenantCap, this.releaseTier?.tenantCap ?? 'A3', regulatedCap].sort()[0] as AutonomyLevel;
    const view = this.trustedTrackView(roleId, scenarioId, scope, this.visibleProjectIds(principal), true);
    const adjustmentOf = (record: NonNullable<typeof view>['record']) => resolvePolicyAdjustment(
      this.store.db,
      scenarioId,
      roleId,
      input.action,
      undefined,
      {
        record, verifiedCompletions: view?.verifiedCompletions,
        action: input.action, tenantCap,
        thresholds: input.thresholds,
        environmentChanged: input.environmentChanged ?? false,
        tier: input.tier === 'junior' ? 'junior' : experienceLevelOf(record, EXPERIENCE_THRESHOLDS),
      },
    );
    if (view === null) {
      // 没有战绩就无从放宽：如实返回无数据，不开包也不补零；档位仍按策略命中值给出。
      const base = resolvePolicyRule(this.store.db, { scenarioId, roleId, action: input.action });
      if (base === undefined) return { state: 'NO_POLICY', basis: [] };
      const level = [base.level, tenantCap, ACTION_RANGES[input.action].max].sort()[0];
      return level === base.level
        ? { state: 'NO_TRACK_RECORD', level, direction: 'UNCHANGED', basis: [] }
        : { state: 'NO_TRACK_RECORD', level, direction: 'TIGHTENED', basis: ['POLICY_LIMIT'] };
    }
    const decision = adjustmentOf(view.record);
    if (decision === undefined) return { state: 'NO_POLICY', basis: [] };
    if (decision.direction !== 'RELAXED') {
      return { state: 'NOT_RELAXABLE', level: decision.level, direction: decision.direction, basis: decision.basis };
    }
    const policy = resolvePolicyRule(this.store.db, { scenarioId, roleId, action: input.action });
    if (!policy) return { state: 'NO_POLICY', basis: [] };
    if (!view.qualityDigest || (managed && (!this.autonomyAdminActors?.length || !this.releaseTier?.tenantCap))) {
      return { state: 'NOT_RELAXABLE', level: [policy.level, tenantCap].sort()[0], direction: 'UNCHANGED',
        basis: ['TRUSTED_AUTONOMY_POLICY_REQUIRED'] };
    }
    // 旧的无范围确认和不同版本策略、不同批回执的确认均不能复用。原审批记录保留不改。
    const keyDigest = createHash('sha256').update(canonical({
      scope, roleId, scenarioId, action: input.action, policy, tenantCap, thresholds: input.thresholds,
      level: decision.level, qualityDigest: view.qualityDigest,
    })).digest('hex');
    const approvalKey = input.action + '@' + keyDigest;
    const existing = relaxationOf(this.store.db, { roleId, scenarioId, action: approvalKey });
    if (existing?.state === 'CONFIRMED') {
      return { state: 'CONFIRMED', level: decision.level, direction: decision.direction, basis: decision.basis, packageId: existing.packageId };
    }
    if (existing?.state === 'PENDING') {
      return { state: 'PENDING', level: decision.level, direction: decision.direction, basis: decision.basis, packageId: existing.packageId };
    }
    if (existing?.state === 'REJECTED') {
      // 人已拒绝过放宽：不自动重开，如实返回已驳回。
      return { state: 'REJECTED', level: decision.level, direction: decision.direction, basis: decision.basis, packageId: existing.packageId };
    }
    const subjectId = `autonomy-relax-${keyDigest.slice(0, 24)}`;
    const opened = this.decisionPackages.openForDecision({
      runId: subjectId,
      scenarioId,
      subject: `自治档位首次放宽待确认：${roleId} × ${scenarioId}（${input.action}）`,
      action: 'autonomy.relax',
      reason: `战绩达到放宽阈值，档位将由策略档位放宽一档至 ${decision.level}`,
      basis: `${decision.basis.join(',')};tenantCap=${tenantCap};action=${input.action};proof=${keyDigest}`,
    }, principal);
    this.store.transaction(() => relaxationOpen(this.store.db, {
      packageId: opened.package.packageId,
      roleId,
      scenarioId,
      action: approvalKey,
      createdAt: new Date().toISOString(),
    }));
    this.auditWithRedaction(principal.actorId, 'AUTONOMY_RELAX_PACKAGE_OPENED', roleId, {
      packageId: opened.package.packageId, ...scope, keyDigest, verifiedCompletions: view.verifiedCompletions,
      scenarioId,
      action: input.action,
      level: decision.level,
      direction: decision.direction,
      basis: decision.basis,
    });
    return {
      state: 'PENDING',
      level: decision.level,
      direction: decision.direction,
      basis: decision.basis,
      packageId: opened.package.packageId,
    };
  }
  /** SCN-09：登记某次会诊 Run 的结构化结论。会诊队形的 Run 必须带「总述 + 议题结论 + 异议清单」，
   *  每条至少一条证据引用；缺项或引用为空整条拒绝（CONSULT_CONCLUSION_INVALID，不落库）。
   *  若该 Run 属于某个队形且队形不是会诊，按 CONSULT_CONCLUSION_NOT_CONSULT 拒绝。 */
  recordConsultConclusion(
    runId: string,
    payload: unknown,
    principal: Principal,
  ): { runId: string; conclusion: ConsultConclusion } {
    this.policy.authorize(principal, 'run.review');
    const record = this.getRun(runId, principal);
    const attempt = this.store.formationAttemptByRun(record.runId);
    const snapshot = attempt === undefined ? undefined : this.store.formationGet(attempt.formationId);
    if (snapshot !== undefined && snapshot.formation.formationKind !== 'consult') {
      throw new PlatformError('CONSULT_CONCLUSION_NOT_CONSULT', record.runId);
    }
    const conclusion = parseConsultConclusion(payload);
    consultConclusionPut(this.store.db, {
      runId: record.runId,
      ...(attempt === undefined ? {} : { formationId: attempt.formationId, stepId: attempt.stepId }),
      conclusion,
      recordedBy: principal.actorId,
      recordedAt: new Date().toISOString(),
    });
    this.auditWithRedaction(principal.actorId, 'CONSULT_CONCLUSION_RECORDED', record.runId, {
      ...(attempt === undefined ? {} : { formationId: attempt.formationId, stepId: attempt.stepId }),
      conclusions: conclusion.conclusions.length,
      dissents: conclusion.dissents.length,
    });
    return { runId: record.runId, conclusion };
  }
  /** SCN-09：读某次会诊 Run 的结构化结论；未登记返回 undefined。 */
  consultConclusion(runId: string, principal: Principal): ConsultConclusionRecord | undefined {
    this.policy.authorize(principal, 'run.read');
    this.getRun(runId, principal);
    return consultConclusionOf(this.store.db, runId);
  }
  /** SCN-09：会诊队形终态自动登记结论；产出缺结构或引用为空时留拒绝审计（不落库）。 */
  private captureConsultConclusion(record: RunRecord): void {
    if (record.snapshot.state !== 'SUCCEEDED') return;
    const attempt = this.store.formationAttemptByRun(record.runId);
    if (attempt === undefined) return;
    const snapshot = this.store.formationGet(attempt.formationId);
    if (snapshot === undefined || snapshot.formation.formationKind !== 'consult') return;
    const finalResponse = record.result?.finalResponse;
    const captureActor = 'system:consult-conclusion';
    if (typeof finalResponse !== 'string' || !finalResponse.trim()) {
      this.store.audit(captureActor, 'CONSULT_CONCLUSION_REJECTED', attempt.formationId, {
        runId: record.runId,
        stepId: attempt.stepId,
        reason: 'EMPTY_RESULT',
      });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(finalResponse);
    } catch {
      this.store.audit(captureActor, 'CONSULT_CONCLUSION_REJECTED', attempt.formationId, {
        runId: record.runId,
        stepId: attempt.stepId,
        reason: 'NOT_JSON',
      });
      return;
    }
    const body = parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)[CONSULT_CONCLUSION_FIELD]
      : undefined;
    if (body === undefined) {
      this.store.audit(captureActor, 'CONSULT_CONCLUSION_REJECTED', attempt.formationId, {
        runId: record.runId,
        stepId: attempt.stepId,
        reason: 'MISSING_FIELD',
      });
      return;
    }
    try {
      const conclusion = parseConsultConclusion(body);
      consultConclusionPut(this.store.db, {
        runId: record.runId,
        formationId: attempt.formationId,
        stepId: attempt.stepId,
        conclusion,
        recordedBy: record.runId,
        recordedAt: new Date().toISOString(),
      });
      this.store.audit(captureActor, 'CONSULT_CONCLUSION_RECORDED', attempt.formationId, {
        runId: record.runId,
        stepId: attempt.stepId,
        conclusions: conclusion.conclusions.length,
        dissents: conclusion.dissents.length,
      });
    } catch (error) {
      this.store.audit(captureActor, 'CONSULT_CONCLUSION_REJECTED', attempt.formationId, {
        runId: record.runId,
        stepId: attempt.stepId,
        code: codeOfError(error) ?? 'CONSULT_CONCLUSION_INVALID',
      });
    }
  }
  /** 队形泵（调度器每拍调用）：放行就绪步骤并派发；绑定未决的步骤推迟只计数。开关关闭返回全 0。
   *  全局停止激活期间不派新步（已有步骤不动）。 */
  pumpFormations(principal: Principal): Promise<{
    formations: number;
    launched: number;
    deferred: number;
    dispatched: number;
    failed: number;
  }> {
    if (this.globalStopActive()) {
      return Promise.resolve({ formations: 0, launched: 0, deferred: 0, dispatched: 0, failed: 0 });
    }
    return this.formations.pump(principal);
  }
  /** 派发一次队形步骤 Run：取 Run 当前修订号后走统一派发面。 */
  async dispatchFormationStepRun(runId: string, principal: Principal): Promise<RunRecord> {
    const run = this.runs.get(runId);
    if (this.runBindingPending(runId)) return run;
    return this.dispatchRun(runId, run.snapshot.revision, principal);
  }
  /** 编排者建议入口（ORC-03）：解析 → 控制面裁决（修订/证据/授权/次数/token）→ 审计。
   *  C-36：写审计是写动作，先按 formation.start 授权（与 startWorkFormation 同口径），
   *  再做 Work 可见性检查——不能仅凭 work.read 就写入编排审计。
   *  建议只是建议：拒绝时抛稳定 PROPOSAL_* 码，通过时返回 accepted，不替编排者执行任何操作。 */
  submitOrchestratorProposal(workId: string, value: unknown, principal: Principal): {
    accepted: true;
    proposal: OrchestratorProposal;
  } {
    this.policy.authorize(principal, 'formation.start');
    this.getWork(workId, principal);
    let proposal: OrchestratorProposal;
    try {
      proposal = parseProposal(value);
    } catch (error) {
      if (error instanceof OrchestratorProposalError) throw new PlatformError(error.code, error.message);
      throw error;
    }
    const snapshot = this.store.formationLatestByWork(workId);
    if (snapshot === undefined) throw new PlatformError('ORCHESTRATION_PLAN_NOT_FOUND', workId);
    const planRecord = this.store.orchestrationPlanGet(snapshot.formation.planId, snapshot.formation.planVersion);
    if (planRecord === undefined) throw new PlatformError('ORCHESTRATION_PLAN_NOT_FOUND', workId);
    const plan = parseOrchestrationPlan(JSON.parse(planRecord.document));
    const scenario = this.registeredScenario(plan.scenarioId);
    const allowedTools = [...(plan.steps.find(step => step.stepId === proposal.stepRef)?.alternativeTools ?? [])];
    const consultableRoles = scenario === undefined
      ? []
      : [...new Set([...(scenario.allowedRoles ?? []), ...scenario.requiredRoles])];
    const observations = proposalObservations(workId, plan, snapshot, proposal.stepRef, this.store);
    const cited = [...new Set([proposal.triggerObservationRef, ...proposal.evidenceRefs])];
    const totals = this.usageReports().workUsage(workId).totals;
    const usage: ProposalUsage = {
      toolCalls: 0,
      consults: 0,
      tokensUsed: totals === null ? 0 : totals.inputTokens + totals.outputTokens,
    };
    const verdict = validateProposal(proposal, {
      allowedTools,
      consultableRoles,
      evidenceExists: (ref) => observations.has(proposal.triggerObservationRef) && observations.has(ref),
      currentPlanRevision: plan.version,
      usage,
      caps: { maxToolCalls: 8, maxConsults: 2, maxTokens: plan.budget.maxTokens },
    });
    this.store.audit(principal.actorId, verdict.accepted ? 'ORCHESTRATOR_PROPOSAL_ACCEPTED' : 'ORCHESTRATOR_PROPOSAL_REJECTED', workId, {
      workId,
      planId: plan.planId,
      planVersion: plan.version,
      kind: proposal.kind,
      stepRef: proposal.stepRef,
      ...(verdict.accepted
        ? { observations: cited.map(ref => ({ ref, ...observations.get(ref) })) }
        : { code: verdict.code, detail: verdict.detail }),
    });
    if (!verdict.accepted) throw new PlatformError(verdict.code, verdict.detail);
    return { accepted: true, proposal };
  }
  /** MDL-02：写一行角色级模型路由（管理员配路由，model.default.set）；同一角色覆盖同一行。
   *  family 是复核异族校验的事实来源，缺它是「无法确认异族」，所以两个字段都不许空。 */
  setRoleModelRouting(
    draft: { roleId: string; modelId: string; family: string },
    principal: Principal,
  ): RoleModelRoutingRecord {
    this.policy.authorize(principal, 'model.default.set');
    for (const key of ['roleId', 'modelId', 'family'] as const) {
      const value = draft?.[key];
      if (typeof value !== 'string' || !value.trim() || value.length > 200) {
        throw new PlatformError('MODEL_ROUTE_INVALID', key);
      }
    }
    const record: RoleModelRoutingRecord = {
      roleId: draft.roleId.trim(),
      modelId: draft.modelId.trim(),
      family: draft.family.trim(),
      updatedAt: new Date().toISOString(),
    };
    this.store.transaction(() => {
      roleModelRoutingUpsert(this.store.db, record);
      this.store.audit(principal.actorId, 'MODEL_ROLE_ROUTING_SET', record.roleId, {
        modelId: record.modelId,
        family: record.family,
      });
    });
    return record;
  }
  /** MDL-02：读全部角色级模型路由（按 role_id 排序）；未配置的角色不出现，不以空串占位。 */
  listRoleModelRouting(principal: Principal): RoleModelRoutingRecord[] {
    this.policy.authorize(principal, 'model.read');
    return roleModelRoutingList(this.store.db);
  }
  /** MDL-02：复核派发的模型路由事实——写作角色取路由表第一候选，复核角色走 routeForReviewer
   *  （显式异族即断言，未配复核模型则退回写作族并标 sameFamilyReview=true）。写作角色未配模型时
   *  返回 routed=false，由调用方如实记「未路由」，不中断复核（异族是口径约束，不伪造证据）。 */
  private reviewModelRoutingOf(writerRoleIds: readonly string[], reviewerRoleId: string): ReviewModelRouting {
    const byRole: RoleModelCatalogue['byRole'] = Object.create(null);
    for (const row of roleModelRoutingList(this.store.db)) {
      (byRole[row.roleId] ??= []).push({ modelId: row.modelId, family: row.family });
    }
    const writerRoleId = writerRoleIds.at(0) ?? '';
    const writerEntry = byRole[writerRoleId]?.[0];
    if (writerEntry === undefined) {
      if (byRole[reviewerRoleId]?.length || this.productionHealthMaxAgeMs !== undefined) {
        throw new PlatformError('MODEL_ROUTE_UNCONFIGURED', writerRoleId);
      }
      return { routed: false, writerRoleId, reason: 'WRITER_MODEL_UNCONFIGURED' };
    }
    const route = routeForReviewer(
      reviewerRoleId,
      { modelId: writerEntry.modelId, family: writerEntry.family, explicit: true },
      { byRole },
    );
    return {
      routed: true,
      writerRoleId,
      writerModelId: writerEntry.modelId,
      writerFamily: writerEntry.family,
      reviewerModelId: route.modelId,
      reviewerFamily: route.family,
      sameFamilyReview: route.sameFamilyReview,
    };
  }
  /** 平级复核 Run 创建入口（QCP-01）：校验源 Run 归属 Work → 生成独立规格 → 台账 + Run 行
   *  同一事务落库 → 派发。复核岗位落回编写岗位即拒绝（禁止自提自批）。 */
  async createPeerReviewRun(
    workId: string,
    input: {
      sourceRunId: string;
      reviewerRoleId: string;
      writingRoleIds?: readonly string[];
      visibleInputs?: readonly string[];
    },
    principal: Principal,
  ): Promise<PeerReviewRunSpec> {
    this.getWork(workId, principal);
    const source = this.store.runGet(input.sourceRunId);
    if (source === undefined || source.workId !== workId) {
      throw new PlatformError('PEER_REVIEW_INPUT_INVALID', input.sourceRunId);
    }
    const snapshot = this.store.formationLatestByWork(workId);
    const sourceScenario = runScenarioOf(source)?.id;
    const writer = executionRoleOf(source);
    if (writer.kind === 'conflict') throw new PlatformError('PEER_REVIEW_INPUT_INVALID', input.sourceRunId);
    // 调用方只可补充作者，不能通过删减名单消除自审约束。待执行复核岗不承担写作责任。
    const writingRoleIds = [...new Set([
      ...(writer.kind === 'bound' ? [writer.roleId] : source.clinicalRoleSelection?.roles?.map(role => role.id) ?? []),
      ...(snapshot?.steps.filter(step => step.kind !== 'review'
        && (step.state === 'DONE' || step.state === 'RUNNING')).map(step => step.roleId) ?? []),
      ...(input.writingRoleIds ?? []),
    ])];
    const visibleInputs = input.visibleInputs ?? this.store.artifacts(input.sourceRunId).map((artifact) => artifact.name);
    const spec = createPeerReviewRunSpec({
      workId,
      sourceRunId: input.sourceRunId,
      reviewerRoleId: input.reviewerRoleId,
      writingRoleIds,
      visibleInputs,
    });
    // QCP-02：复核可见面创建时用内核 buildReviewerView 冻结——输入按名、候选按工件元数据
    // （name/digest/sealedAt，无正文），复核岗位的基准件绑定（引用与上下文摘要，非正文）进
    // 复核视图；生产者推理痕迹键由内核剔除并记 removedKeys。基准件只进复核 Run；生产者侧
    // 走 producerRunView 的 buildProducerView，永不携带基准件。
    const baselineBinding = listWorkBaselineBindings(this.store.db, workId)
      .find((binding) => binding.roleId === spec.roleBinding.roleId);
    const reviewerView = buildReviewerView({
      inputs: [...spec.visibleInputs].map((name) => ({ name })),
      candidate: {
        sourceRunId: input.sourceRunId,
        artifacts: this.store.artifacts(input.sourceRunId).map((artifact) => ({
          name: artifact.name,
          digest: artifact.digest,
          ...(artifact.sealedAt === undefined ? {} : { sealedAt: artifact.sealedAt }),
        })),
      },
      ...(baselineBinding === undefined ? {} : {
        baseline: {
          roleId: baselineBinding.roleId,
          bindingRef: baselineBinding.bindingRef,
          contextDigest: baselineBinding.contextDigest,
        },
      }),
    });
    // MDL-02：复核模型按「角色 → 模型」路由取，异族断言在屏障之前执行（同族即 MODEL_REVIEW_SAME_FAMILY，
    // 一条复核 Run 都不建）；写作角色未配模型时如实记未路由，不猜族、也不静默当异族。
    const reviewRouting = this.reviewModelRoutingOf(writingRoleIds, spec.roleBinding.roleId);
    if (reviewRouting.routed) {
      if (!source.model || source.model.selectionId !== reviewRouting.writerModelId) {
        throw new PlatformError('MODEL_WRITER_ROUTE_MISMATCH', input.sourceRunId);
      }
      if (reviewRouting.sameFamilyReview && this.productionHealthMaxAgeMs !== undefined) {
        throw new PlatformError('MODEL_REVIEW_SAME_FAMILY', spec.roleBinding.roleId);
      }
    }
    // QCP-01：台账、Run 行与创建审计同一事务；解析路由和执行快照一致才登记路由成功。
    const created = this.store.transaction(() => {
      this.store.db.prepare(
        `INSERT INTO peer_review_runs(
          run_id, work_id, source_run_id, reviewer_role_id, principal_id, session_id,
          tool_face, visible_inputs, created_at
        ) VALUES(?,?,?,?,?,?,?,?,?)`,
      ).run(
        spec.runId,
        spec.workId,
        input.sourceRunId,
        spec.roleBinding.roleId,
        spec.principal.actorId,
        spec.sessionId,
        JSON.stringify(spec.toolFace),
        JSON.stringify(spec.visibleInputs),
        new Date().toISOString(),
      );
      // 平级复核 Run：同 Work、与源 Run 并行、稳定 runId，复核岗位冻结进临床角色选角。
      const run = this.createWorkRunShared(
        workId,
        {
          sourceRunId: input.sourceRunId,
          reviewerRoleId: spec.roleBinding.roleId,
          visibleInputs: [...spec.visibleInputs],
          reviewerView,
          goal: `独立复核源 Run ${input.sourceRunId}`,
        },
        principal,
        {
          ...(reviewRouting.routed ? { modelSelectionId: reviewRouting.reviewerModelId } : {}),
          ...(sourceScenario ? { scenario: sourceScenario } : {}),
        },
        {
          goal: `独立复核源 Run ${input.sourceRunId}`,
          idempotencyKey: `peer-review:${input.sourceRunId}:${spec.roleBinding.roleId}`,
          runId: spec.runId,
          // 平级复核 Run 以「源 Run + 固定复核步骤」作准入身份：库侧部分唯一索引据此把它与源
          // Run 的活动槽区分开（普通 Run 仍每 Work 一个活动），不伪造队形实例。
          formation: {
            formationId: `peer-review:${input.sourceRunId}`,
            planId: 'peer-review',
            stepId: 'peer-review',
            roleId: spec.roleBinding.roleId,
            attempt: 1,
          },
          peerReview: {
            sourceRunId: input.sourceRunId,
            reviewerRoleId: spec.roleBinding.roleId,
            visibleInputs: [...spec.visibleInputs],
          },
        },
      );
      if (reviewRouting.routed) {
        if (run.model?.selectionId !== reviewRouting.reviewerModelId || run.model.selectionSource !== 'explicit') {
          throw new PlatformError('WORKER_MODEL_ROUTE_MISMATCH', run.runId);
        }
        if (!reviewRouting.sameFamilyReview && source.model && (
          run.model.selectionId === source.model.selectionId
          || (run.model.model === source.model.model && run.model.provider === source.model.provider))) {
          throw new PlatformError('MODEL_REVIEW_SAME_FAMILY', spec.roleBinding.roleId);
        }
        workerModelSnapshot(run.model, run.model, true);
      }
      this.store.audit(principal.actorId, 'PEER_REVIEW_ROUTED', spec.runId, {
        workId,
        sourceRunId: input.sourceRunId,
        reviewerRoleId: spec.roleBinding.roleId,
        ...reviewRouting,
        ...(run.model ? { selectionId: run.model.selectionId, catalogDigest: run.model.catalogDigest } : {}),
      });
      this.store.audit(principal.actorId, 'PEER_REVIEW_RUN_CREATED', spec.runId, {
        workId,
        sourceRunId: input.sourceRunId,
        reviewerRoleId: spec.roleBinding.roleId,
        executionDomain: spec.route.executionDomain,
        runId: run.runId,
        reviewerViewRemovedKeys: reviewerView.removedKeys,
        reviewBaselineBound: reviewerView.baseline !== undefined,
      });
      return run;
    });
    // 落库后真正派发；派发失败如实留审计并把 Run 留在 QUEUED，由 outbox 调度续派，不回滚已成立的
    // 复核事实。派发主体是服务主体（只有 service 具备 run.dispatch）。
    try {
      await this.dispatchFormationStepRun(created.runId, { actorId: 'service:peer-review', kind: 'service' });
    } catch (error) {
      this.store.audit(principal.actorId, 'PEER_REVIEW_DISPATCH_DEFERRED', created.runId, {
        workId,
        sourceRunId: input.sourceRunId,
        code: error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'UNKNOWN',
      });
    }
    return spec;
  }
  /** 启动时登记部署目录：以已存目录里的条目为基线合并，不覆盖运行时在设置页新增的条目。
   *  部署文件只补入「目录里还没有」的条目并沿用其摘要；显式登记接口仍走 registerModelCatalog 全量替换。 */
  seedModelCatalogFromDeployment(draft: unknown, principal: Principal): ModelCatalogRecord {
    this.policy.authorize(principal, 'model.register');
    const validated = validateModelCatalog(draft);
    const existing = this.store.modelCatalogGet();
    if (!existing) return this.registerModelCatalog(draft, principal);
    // 规范化 selectionId：旧版本用 `provider.model`，现行统一 `model.<id>`。启动时把存量条目
    // 归一到同一命名并去重（同一 provider+model 只留一条），否则下拉里同一模型出现两次。
    const canonical = (entry: ModelCatalogEntry): ModelCatalogEntry => ({
      ...entry,
      selectionId: `model.${entry.model}`,
    });
    const byId = new Map<string, ModelCatalogEntry>();
    for (const entry of existing.entries) {
      const next = canonical(entry);
      if (!byId.has(next.selectionId)) byId.set(next.selectionId, next);
    }
    for (const entry of validated.entries) {
      const next = canonical(entry);
      if (!byId.has(next.selectionId)) byId.set(next.selectionId, next);
    }
    const entries = [...byId.values()];
    const existingDefault = existing.defaultSelectionId === undefined
      ? undefined
      : `model.${existing.entries.find((e) => e.selectionId === existing.defaultSelectionId)?.model ?? ''}`;
    const keepDefault = existingDefault !== undefined
      && existingDefault !== 'model.'
      && entries.some((e) => e.selectionId === existingDefault);
    const merged = {
      ...validated,
      entries,
      ...(keepDefault ? { defaultSelectionId: existingDefault } : {}),
    };
    return this.registerModelCatalog(merged, principal);
  }

  /** Register/replace the deployment's verified model catalog snapshot (metadata only). */
  registerModelCatalog(draft: unknown, principal: Principal): ModelCatalogRecord {
    this.policy.authorize(principal, 'model.register');
    const validated = validateModelCatalog(draft);
    const catalogDigest = modelCatalogDigest(validated);
    const existing = this.store.modelCatalogGet();
    if (existing && existing.catalogId === validated.catalogId && existing.catalogDigest === catalogDigest) {
      return existing;
    }
    const now = new Date().toISOString();
    const record: ModelCatalogRecord = {
      ...validated,
      catalogDigest,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      // H01-03：代际由服务端保留，不接受请求体改写；管理员改默认走 setModelDefault。
      ...(existing?.defaultGeneration !== undefined ? { defaultGeneration: existing.defaultGeneration } : {}),
    };
    this.store.transaction(() => {
      this.store.modelCatalogPut(record);
      this.store.audit(
        principal.actorId,
        existing ? 'MODEL_CATALOG_UPDATED' : 'MODEL_CATALOG_REGISTERED',
        record.catalogId,
        {
          catalogDigest,
          previousDigest: existing?.catalogDigest ?? null,
          entries: record.entries.length,
          runtimeBundleDigest: record.runtimeBundleDigest,
        },
      );
    });
    return record;
  }
  /** H01-03：宿主写模型路由/默认前的授权预检（model.register 门禁）。
   *  无管理权主体 → 403（PLATFORM_AUTHORIZATION_DENIED）。 */
  authorizeModelRouteWrite(principal: Principal): void {
    this.policy.authorize(principal, 'model.register');
  }
  modelCatalog(principal: Principal): ModelCatalogRecord | null {
    this.policy.authorize(principal, 'model.read');
    const catalog = this.store.modelCatalogGet();
    if (!catalog) return null;
    const entries = catalog.entries.filter((entry) => this.modelVisible(principal, entry.selectionId));
    return {
      ...catalog,
      entries,
      defaultSelectionId: entries.some((entry) => entry.selectionId === catalog.defaultSelectionId)
        ? catalog.defaultSelectionId : undefined,
    };
  }
  private modelVisible(principal: Principal, selectionId: string): boolean {
    try {
      this.policy.authorize(principal, 'model.read', { modelSelectionId: selectionId });
      return true;
    } catch (error) {
      if (error instanceof AuthorizationError) return false;
      throw error;
    }
  }
  private requireModelVisible(principal: Principal, selectionId: string): void {
    if (!this.modelVisible(principal, selectionId)) throw new PlatformError('MODEL_SELECTION_UNKNOWN');
  }
  /** A saved preference is never silently replaced: an unavailable/unknown entry is reported. */
  modelPreference(principal: Principal): ModelPreferenceView {
    this.policy.authorize(principal, 'model.read');
    const saved = this.store.modelPreferenceGet(principal.actorId);
    if (!saved || !this.modelVisible(principal, saved.selectionId)) {
      return { selectionId: null, updatedAt: null, state: 'none', entry: null, reason: '尚未保存默认模型偏好。' };
    }
    const catalog = this.store.modelCatalogGet();
    if (!catalog) {
      return {
        selectionId: saved.selectionId,
        updatedAt: saved.updatedAt,
        state: 'unknown',
        entry: null,
        reason: '平台尚未登记模型目录；原选择不会被自动替换。',
      };
    }
    const entry = findCatalogEntry(catalog, saved.selectionId);
    if (!entry) {
      return {
        selectionId: saved.selectionId,
        updatedAt: saved.updatedAt,
        state: 'unknown',
        entry: null,
        reason: '原选择不在当前模型目录中；创建运行前需要重新选择。',
      };
    }
    if (!entry.enabled) {
      return {
        selectionId: saved.selectionId,
        updatedAt: saved.updatedAt,
        state: 'unavailable',
        entry,
        reason: entry.unavailableReason || '该模型当前不可用；创建运行前需要重新选择。',
      };
    }
    return { selectionId: saved.selectionId, updatedAt: saved.updatedAt, state: 'available', entry, reason: '' };
  }
  setModelPreference(selectionId: string, principal: Principal): ModelPreferenceView {
    this.policy.authorize(principal, 'model.preference');
    this.requireModelVisible(principal, selectionId);
    const catalog = this.store.modelCatalogGet();
    if (!catalog) throw new PlatformError('MODEL_CATALOG_UNAVAILABLE');
    const entry = requireAvailableEntry(catalog, selectionId);
    this.requireHealthy(entry);
    const updatedAt = new Date().toISOString();
    // H01-03：员工偏好只写本人记录——不改 catalog.defaultSelectionId、不改宿主有效配置。
    //  「设为默认」是管理员动作（setModelDefault，model.default.set + 代际 CAS + 审计）。
    this.store.modelPreferenceSet(principal.actorId, entry.selectionId, updatedAt);
    this.store.audit(principal.actorId, 'MODEL_PREFERENCE_SET', entry.selectionId, {
      provider: entry.provider,
      model: entry.model,
      catalogDigest: catalog.catalogDigest,
    });
    return { selectionId: entry.selectionId, updatedAt, state: 'available', entry, reason: '' };
  }
  /** H01-03：管理员按代际变更目录默认模型（model.default.set）。
   *  expectedGeneration 必须与当前代际一致（CAS）；代际 +1；审计 MODEL_DEFAULT_SET。
   *  员工/服务主体无此能力 → 403（PLATFORM_AUTHORIZATION_DENIED）。 */
  setModelDefault(
    selectionId: string,
    principal: Principal,
    expectedGeneration: number | undefined,
  ): ModelCatalogRecord {
    this.policy.authorize(principal, 'model.default.set');
    this.requireModelVisible(principal, selectionId);
    const catalog = this.store.modelCatalogGet();
    if (!catalog) throw new PlatformError('MODEL_CATALOG_UNAVAILABLE');
    const entry = requireAvailableEntry(catalog, selectionId);
    this.requireHealthy(entry);
    const currentGeneration = catalog.defaultGeneration ?? 0;
    if (expectedGeneration !== undefined && expectedGeneration !== currentGeneration) {
      throw new PlatformError('MODEL_DEFAULT_GENERATION_STALE', `${expectedGeneration}≠${currentGeneration}`);
    }
    const updatedAt = new Date().toISOString();
    const next: ModelCatalogRecord = {
      ...catalog,
      defaultSelectionId: entry.selectionId,
      defaultGeneration: currentGeneration + 1,
      updatedAt,
      catalogDigest: '',
    };
    next.catalogDigest = modelCatalogDigest(next as never);
    this.store.transaction(() => {
      this.store.modelCatalogPut(next);
      this.store.audit(principal.actorId, 'MODEL_DEFAULT_SET', entry.selectionId, {
        provider: entry.provider,
        model: entry.model,
        generation: next.defaultGeneration,
        previousGeneration: currentGeneration,
        catalogDigest: next.catalogDigest,
      });
    });
    return next;
  }

  // ── Model health facts ─────────────────────────────────────────────────────
  /** Record a deployment probe result for one catalog selection. The platform never probes a
   *  provider itself; a stale or missing health fact stays `unknown`, never a guessed `healthy`. */
  recordModelHealth(
    draft: { selectionId: string; state: ModelHealthState; reason?: string },
    principal: Principal,
  ): ModelHealthRecord {
    this.policy.authorize(principal, 'model.register');
    if (!draft || typeof draft.selectionId !== 'string' || !draft.selectionId) {
      throw new PlatformError('MODEL_HEALTH_INVALID', 'selectionId');
    }
    if (!['healthy', 'degraded', 'unavailable', 'unknown'].includes(draft.state)) {
      throw new PlatformError('MODEL_HEALTH_INVALID', 'state');
    }
    if (draft.reason !== undefined && (typeof draft.reason !== 'string' || draft.reason.length > 1000)) {
      throw new PlatformError('MODEL_HEALTH_INVALID', 'reason');
    }
    if (draft.state === 'unavailable' && !draft.reason?.trim()) {
      throw new PlatformError('MODEL_HEALTH_INVALID', 'reason required for unavailable');
    }
    const catalog = this.store.modelCatalogGet();
    if (!catalog) throw new PlatformError('MODEL_CATALOG_UNAVAILABLE');
    if (!findCatalogEntry(catalog, draft.selectionId)) {
      throw new PlatformError('MODEL_SELECTION_UNKNOWN', draft.selectionId);
    }
    const previous = this.store.modelHealthGet(draft.selectionId);
    const record: ModelHealthRecord = {
      selectionId: draft.selectionId,
      state: draft.state,
      ...(draft.reason !== undefined ? { reason: draft.reason } : {}),
      checkedAt: new Date().toISOString(),
      catalogDigest: catalog.catalogDigest,
      revision: (previous?.revision ?? 0) + 1,
    };
    this.store.transaction(() => {
      this.store.modelHealthPut(record);
      this.store.audit(principal.actorId, 'MODEL_HEALTH_RECORDED', draft.selectionId, {
        state: record.state,
        reason: record.reason ?? null,
        catalogDigest: record.catalogDigest,
      });
    });
    metrics.gauge('platform_model_health', record.state === 'healthy' ? 1 : 0, { selectionId: record.selectionId });
    return record;
  }
  modelHealth(principal: Principal): ModelHealthRecord[] {
    this.policy.authorize(principal, 'model.read');
    return this.store.modelHealthList().filter((record) => this.modelVisible(principal, record.selectionId));
  }
  private requireHealthy(entry: ModelCatalogEntry, catalog?: ModelCatalogRecord): void {
    // 配置偏好或默认值时不强制先有探测；实际解析、重试与派发必须有对应目录的新鲜健康记录。
    if (catalog && this.productionHealthMaxAgeMs !== undefined) {
      if (!healthyForUse(this.store.modelHealthGet(entry.selectionId), entry.selectionId, catalog.catalogDigest,
        this.productionHealthMaxAgeMs, Date.now())) throw new PlatformError('MODEL_HEALTH_UNAVAILABLE', entry.selectionId);
      return;
    }
    if (!this.requireModelHealth) return;
    const health = this.store.modelHealthGet(entry.selectionId);
    if (health?.state === 'unavailable') {
      throw new PlatformError('MODEL_HEALTH_UNAVAILABLE', health.reason || entry.selectionId);
    }
  }
  createRun(
    appId: string,
    appVersion: string,
    input: unknown,
    principal: Principal,
    options: {
      modelSelectionId?: string;
      modelOptions?: unknown;
      scenario?: string;
      riskLevel?: string;
      idempotencyKey?: string;
      /** KT-2：输入工件类型声明（见 createWorkRun 同名字段）。直接创建无项目作用域，只作事实记录。 */
      inputArtifacts?: string[];
    } = {},
  ): RunRecord {
    this.policy.authorize(principal, 'run.create', { appId });
    const app = this.registry.active(appId, appVersion);
    this.requireApproval(app);
    const target = `${appId}@${appVersion}`;
    const labels = this.admissionLabels(options, principal, { target, appId, appVersion });
    const idempotencyKey = this.admissionIdempotencyKey(options, principal, { target, appId, appVersion });
    const reject = (error: unknown, conflictRunId: string | null): never => {
      this.auditCreateRejection(error, principal, {
        target,
        appId,
        appVersion,
        scenario: labels.scenario,
        riskLevel: labels.riskLevel,
        admissionJudgment,
        idempotencyKey,
        conflictRunId,
      });
      throw error;
    };
    // D20：直接创建没有项目作用域；场景准入仍按插件版本×场景×角色×风险等级判定并留审计。
    const admissionJudgment = this.judgeScenarioAdmission(app, principal, {
      scenario: labels.scenario,
      riskLevel: labels.riskLevel,
    });
    if (admissionJudgment?.denied !== undefined) {
      reject(new PlatformError('RUN_SCENARIO_ADMISSION_DENIED', admissionJudgment.denied), null);
    }
    // D20：同幂等键的重复提交按既有 Run 拒绝，不产生第二次执行。
    if (idempotencyKey) {
      const existing = this.store.runByIdempotencyKey(appId, idempotencyKey);
      if (existing) {
        reject(
          new PlatformError('RUN_IDEMPOTENCY_CONFLICT', `${existing.runId}:${existing.snapshot.state}`),
          existing.runId,
        );
      }
    }
    const inputManifest = options.inputArtifacts === undefined
      ? undefined
      : checkedInputManifest(options.inputArtifacts);
    const scenario = this.scenarioFactFor(app, options.scenario, inputManifest?.artifacts, principal, target);
    const runContext = { scenario, ...(inputManifest ? { inputManifest } : {}) };
    // D14：直接创建没有项目工作作用域，无法取得 D11 固定绑定。严格策略下拒绝而不是静默无绑定；
    // development-double 保留既有本地语义并如实记录缺省。
    const knowledgePluginId = app.draft.descriptor.knowledgePluginId;
    if (knowledgePluginId && this.knowledgeBindingPolicy !== 'development-double') {
      throw new PlatformError(
        'RUN_KNOWLEDGE_BINDING_MISSING',
        `${appId}@${appVersion}: 直接创建无项目作用域，无法取得固定知识绑定`,
      );
    }
    const model = this.resolveRunModel(this.modelRuntimeDigest(app), principal, options, app);
    const deferredRejected: DecisionAuditRecord[] = [];
    // RB3B：直接创建也传真实已鉴权主体；无项目作用域时 projectIdOf 判不明，仅拒学习不阻建单。
    const authVerdict: RunAuthorizationVerdict = {};
    const authorization = { principal: { ...principal }, verdict: authVerdict };
    let run: RunRecord;
    try {
      run = this.store.transaction(() => {
        let created = this.runs.create(app, input, principal.actorId, model, null, runContext, undefined, authorization);
        if (idempotencyKey) {
          this.store.runAttachIdempotencyKey(created.runId, idempotencyKey);
          created = this.runs.get(created.runId);
        }
        // 自治档位决策门：建 Run 后、提交前的最后判定（有 runId 可归审计）。拒绝即本事务回滚、
        // 不留半截 Run，被拒审计在回滚后补写；与 createWorkRun 共用同一创建门。
        this.gateRunCreation({
          appId,
          scenarioId: labels.scenario,
          principal,
          runId: created.runId,
          admissionJudgment,
        }, deferredRejected);
        if (authVerdict.denial !== undefined) {
          this.store.audit(principal.actorId, 'RUN_AUTHORIZATION_DENIED', created.runId, {
            denial: authVerdict.denial.denial ?? null,
          });
        }
        return created;
      });
    } catch (error) {
      this.flushRejectedDecisionAudits(deferredRejected);
      const rejection = this.classifyCreateRejection(error, appId, idempotencyKey, null);
      this.auditCreateRejection(rejection.error, principal, {
        target,
        appId,
        appVersion,
        scenario: labels.scenario,
        riskLevel: labels.riskLevel,
        admissionJudgment,
        idempotencyKey,
        conflictRunId: rejection.conflictRunId,
      });
      throw rejection.error;
    }
    if (admissionJudgment) {
      this.store.audit(principal.actorId, 'RUN_SCENARIO_ADMISSION_GRANTED', run.runId, admissionJudgment.request);
    }
    if (!knowledgePluginId) {
      this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_NOT_APPLICABLE', run.runId, {
        appId: app.appId,
        appVersion: app.appVersion,
        reason: 'descriptor 未声明 knowledgePluginId',
      });
    } else {
      this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_BINDING_ABSENT', run.runId, {
        appId: app.appId,
        appVersion: app.appVersion,
        pluginId: knowledgePluginId,
        bindingPolicy: this.knowledgeBindingPolicy,
        reason: '直接创建无项目作用域；development-double 如实缺省',
      });
    }
    this.auditReadBoundary(principal, run.runId);
    if (inputManifest) {
      this.store.audit(principal.actorId, 'RUN_INPUT_MANIFEST_DECLARED', run.runId, {
        digest: inputManifest.digest,
        count: inputManifest.artifacts.length,
        artifacts: [...inputManifest.artifacts],
      });
    }
    return run;
  }
  /** Retry never reuses the old Run/session: it creates a new Run with a fresh home and input marker.
   *  Without an explicit new choice it keeps the original route and re-validates it. D26: the entry
   *  may declare the same D20 admission facts a fresh creation declares (scenario/riskLevel) and a
   *  creation idempotency key; the retried Run is judged like any new Run. */
  retryRun(runId: string, principal: Principal, options: RetryRunOptions = {}): RunRecord {
    return this.createRetry(runId, principal, options);
  }
  /** Retry with a user-selected model: the new Run records the new choice explicitly; the old
   *  Run keeps its snapshot. This prevents a UI model change from silently reusing the old route. */
  retryRunWithModel(runId: string, principal: Principal, options: RetryRunOptions = {}): RunRecord {
    return this.createRetry(runId, principal, options);
  }
  private createRetry(runId: string, principal: Principal, options: RetryRunOptions = {}): RunRecord {
    const previous = this.runs.get(runId);
    this.authorizeRunScope(principal, 'run.create', previous);
    if (previous.snapshot.state !== 'FAILED' && previous.snapshot.state !== 'CANCELLED') {
      throw new PlatformError('RUN_RETRY_NOT_TERMINAL_FAILURE', previous.snapshot.state);
    }
    this.policy.authorize(principal, 'run.create', { appId: previous.appId });
    const app = this.registry.active(previous.appId, previous.appVersion);
    this.requireApproval(app);
    const workId = previous.workId;
    let projectId: string | undefined;
    if (workId) {
      const work = this.works.get(workId);
      if (work.state !== 'ACTIVE') throw new PlatformError('WORK_ARCHIVED', workId);
      this.works.requireNoActiveRun(workId);
      projectId = work.projectId;
    }
    // D20/D26：重试是新 Run 的创建，场景准入与幂等键按与首次创建相同的语义判定并留审计。
    // KT-2：重试冻结的是与上次同一份输入（`previous.input`），故工件清单缺省继承原 Run；
    // 显式给出新声明时以新声明为准（覆盖写成事实，不猜）。
    const inputManifest = options.inputArtifacts !== undefined
      ? checkedInputManifest(options.inputArtifacts)
      : previous.inputManifest === undefined ? undefined : parseRunInputManifest(previous.inputManifest);
    // 只有历史显式声明才可继承，并按当前登记与准入策略重验。历史推断、缺省和缺失事实
    // 以本次实际冻结的清单重新解析，旧版本按顺序误选的共享工件不得直接进入新 Run。
    const previousFact = runScenarioOf(previous);
    const inherited = options.scenario === undefined && previousFact?.match === 'declared';
    if (inherited && !previousFact.id) throw new PlatformError('SCENARIO_INVALID', '历史声明场景缺失');
    const declared = inherited ? previousFact.id ?? undefined : options.scenario;
    const labels = this.admissionLabels({ ...options, scenario: declared }, principal, {
      target: previous.runId, appId: app.appId, appVersion: app.appVersion,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(typeof workId === 'string' ? { workId } : {}),
    });
    const retryScenarioFact = this.scenarioFactFor(app, declared, inputManifest?.artifacts, principal, previous.runId, inherited);
    const idempotencyKey = this.admissionIdempotencyKey(options, principal, {
      target: previous.runId, appId: app.appId, appVersion: app.appVersion,
      ...(typeof workId === 'string' ? { workId } : {}),
    });
    let admissionJudgment: ScenarioAdmissionJudgment | null = null;
    let conflictRunId: string | null = null;
    const deferredRejected: DecisionAuditRecord[] = [];
    // RB3B：重试是新建 run 的全新鉴权，不继承历史授权（不传旧快照/旧选岗）；无岗位事实仅拒学习。
    const authVerdict: RunAuthorizationVerdict = {};
    const authorization = { principal: { ...principal }, verdict: authVerdict };
    const reject = (error: unknown): never => {
      this.flushRejectedDecisionAudits(deferredRejected);
      const rejection = this.classifyCreateRejection(error, app.appId, idempotencyKey, conflictRunId);
      this.auditCreateRejection(rejection.error, principal, {
        target: previous.runId,
        appId: app.appId,
        appVersion: app.appVersion,
        ...(projectId !== undefined ? { projectId } : {}),
        ...(typeof workId === 'string' ? { workId } : {}),
        scenario: labels.scenario,
        riskLevel: labels.riskLevel,
        admissionJudgment,
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        conflictRunId: rejection.conflictRunId,
      });
      throw rejection.error;
    };
    admissionJudgment = this.judgeScenarioAdmission(app, principal, {
      scenario: labels.scenario,
      riskLevel: labels.riskLevel,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(typeof workId === 'string' ? { workId } : {}),
    });
    if (admissionJudgment?.denied !== undefined) {
      reject(new PlatformError('RUN_SCENARIO_ADMISSION_DENIED', admissionJudgment.denied));
    }
    if (idempotencyKey) {
      const existing = this.store.runByIdempotencyKey(app.appId, idempotencyKey);
      if (existing) {
        conflictRunId = existing.runId;
        reject(new PlatformError('RUN_IDEMPOTENCY_CONFLICT', `${existing.runId}:${existing.snapshot.state}`));
      }
    }
    // D14：重试同样是新 Run 的创建，固定绑定必须重新取得（可命中同一幂等键）。
    // FR-004：重试继承原 Run 的 knowledgeMode——OFF 臂重试仍为 OFF，不静默绑定知识。
    // service / unconfigured 策略按 COMMAND 意图只入队绑定命令，绑定写回后由调度拍补派发。
    const bindScenario =
      retryScenarioFact.match === 'declared' && retryScenarioFact.id !== null ? retryScenarioFact.id : undefined;
    const bindKey = bindScenario !== undefined
      ? `bind:retry:${previous.runId}:${bindScenario}`
      : `bind:retry:${previous.runId}`;
    const declaredNone = (previous.knowledge as RunKnowledgeRecord | undefined)?.declaration === 'declared-none';
    const bindIntent = bindIntentOf({
      policy: this.knowledgeBindingPolicy,
      knowledgeMode: declaredNone ? 'OFF' : undefined,
      pluginId: app.draft.descriptor.knowledgePluginId,
    });
    const knowledgePlan:
      | { kind: 'notApplicable' }
      | { kind: 'absent' }
      | { kind: 'deferred'; request: RunKnowledgeBindingRequest }
      | { kind: 'bound'; knowledge: RunKnowledgeRecord } =
      bindIntent === 'COMMAND'
        ? {
            kind: 'deferred',
            request: this.bindRequestOf(app, projectId, principal, bindKey, bindScenario),
          }
        : declaredNone
          ? {
              kind: 'bound',
              knowledge: {
                snapshotDigest: '',
                total: 0,
                pluginId: '',
                boundAt: new Date().toISOString(),
                records: [],
                declaration: 'declared-none',
                bindingMode: 'service',
              },
            }
          : this.planRunKnowledge(app, projectId, principal, bindKey, bindScenario);
    let model: ModelConfigSnapshot | null;
    if (options.modelSelectionId !== undefined || !previous.model) {
      model = this.resolveRunModel(this.modelRuntimeDigest(app), principal, options, app);
    } else {
      const catalog = this.store.modelCatalogGet();
      if (!catalog) throw new PlatformError('MODEL_CATALOG_UNAVAILABLE');
      if (catalog.runtimeBundleDigest !== this.modelRuntimeDigest(app)) {
        throw new PlatformError('MODEL_CATALOG_RUNTIME_MISMATCH');
      }
      this.requireModelVisible(principal, previous.model.selectionId);
      this.requireModelApprovalFor(previous.model.selectionId, catalog);
      if (this.productionHealthMaxAgeMs !== undefined) {
        this.requireHealthy(requireAvailableEntry(catalog, previous.model.selectionId), catalog);
      }
      model = retrySnapshot(catalog, previous.model);
    }
    // D26/D14：冻结与绑定请求同一场景事实（run.scenario 与绑定取值同源，不脱节）；上下文先
    // 组装再传入（与 createWorkRunShared 的 runContext 同一写法）。
    const retryContext = {
      scenario: retryScenarioFact,
      ...(knowledgePlan.kind === 'bound' ? { knowledge: knowledgePlan.knowledge } : {}),
      ...(inputManifest ? { inputManifest } : {}),
      // COMMAND 意图：派发意图延迟到绑定写回（runApplyKnowledge 同事务补入）。
      ...(knowledgePlan.kind === 'deferred' ? { deferDispatch: true as const } : {}),
    };
    const created = ((): RunRecord => {
      try {
        return this.store.transaction(() => {
          // W3：创建事务开头绑定 RLS 租户上下文（与重试创建同一收敛租户），既有不同上下文即拒绝。
          // 该 Run 不涉知识域（notApplicable）时不需要企业范围：不要求企业范围（缺范围不挡创建），越权守卫照常生效。
          this.bindTenantContext(this.bindCommandTenantId(principal, knowledgePlan.kind !== 'notApplicable'));
          let run = this.runs.create(
            app,
            { retryOf: previous.runId, input: previous.input, inputDigest: previous.inputDigest },
            principal.actorId,
            model,
            workId,
            retryContext,
            undefined,
            authorization,
          );
          if (idempotencyKey) {
            this.store.runAttachIdempotencyKey(run.runId, idempotencyKey);
            run = this.runs.get(run.runId);
          }
          // COMMAND 意图：绑定命令与新 Run 同事务入队（幂等键唯一，重复重试不会产生第二条命令）；
          // 租户只取可信 principal.orgId（本地租户规则 `?? 'default'`），不用别的身份替代。
          if (knowledgePlan.kind === 'deferred') {
            this.enqueueBindCommand(run.runId, run.snapshot.revision, knowledgePlan.request, this.bindCommandTenantId(principal));
          }
          // 自治档位决策门：重试也是新 Run 的创建——建 Run 后、提交前过与首次创建同一创建门。
          // 拒绝即本事务回滚、不留半截 Run，被拒审计在回滚后补写。
          this.gateRunCreation({
            appId: app.appId,
            scenarioId: labels.scenario,
            principal,
            runId: run.runId,
            ...(typeof workId === 'string' ? { workId } : {}),
            admissionJudgment,
          }, deferredRejected);
          if (authVerdict.denial !== undefined) {
            this.store.audit(principal.actorId, 'RUN_AUTHORIZATION_DENIED', run.runId, {
              denial: authVerdict.denial.denial ?? null,
            });
          }
          return run;
        });
      } catch (error) {
        return reject(error);
      }
    })();
    if (admissionJudgment) {
      this.store.audit(principal.actorId, 'RUN_SCENARIO_ADMISSION_GRANTED', created.runId, admissionJudgment.request);
    }
    this.store.audit(principal.actorId, 'RUN_RETRY_CREATED', created.runId, {
      retryOf: previous.runId,
      appId: created.appId,
      appVersion: created.appVersion,
      workId,
      modelSelectionId: model?.selectionId ?? null,
      modelSelectionSource: model?.selectionSource ?? null,
    });
    this.store.audit(
      principal.actorId,
      knowledgePlan.kind === 'notApplicable' ? 'RUN_KNOWLEDGE_NOT_APPLICABLE'
        : knowledgePlan.kind === 'absent' ? 'RUN_KNOWLEDGE_BINDING_ABSENT'
        : knowledgePlan.kind === 'deferred' ? 'RUN_KNOWLEDGE_BINDING_DEFERRED' : 'RUN_KNOWLEDGE_BOUND',
      created.runId,
      knowledgePlan.kind === 'bound'
        ? {
            pluginId: knowledgePlan.knowledge.pluginId,
            projectId: knowledgePlan.knowledge.projectId ?? null,
            bindingMode: knowledgePlan.knowledge.bindingMode ?? 'legacy',
            bindId: knowledgePlan.knowledge.bindId ?? null,
            bindDigest: knowledgePlan.knowledge.bindDigest ?? null,
            bindingEpoch: knowledgePlan.knowledge.bindingEpoch ?? null,
            snapshotDigest: knowledgePlan.knowledge.snapshotDigest,
            total: knowledgePlan.knowledge.total,
            retryOf: previous.runId,
            ...(knowledgePlan.knowledge.declaration === 'declared-none'
              ? { knowledgeMode: 'OFF' as const, knowledgeAnnotation: 'disabled-by-arm' as const }
              : {}),
          }
        : knowledgePlan.kind === 'deferred'
          ? {
              appId: created.appId,
              appVersion: created.appVersion,
              pluginId: knowledgePlan.request.pluginId,
              bindingPolicy: this.knowledgeBindingPolicy,
              retryOf: previous.runId,
            }
          : {
              appId: created.appId,
              appVersion: created.appVersion,
              pluginId: app.draft.descriptor.knowledgePluginId ?? null,
              bindingPolicy: this.knowledgeBindingPolicy,
              retryOf: previous.runId,
            },
    );
    this.auditReadBoundary(principal, created.runId);
    if (inputManifest) {
      this.store.audit(principal.actorId, 'RUN_INPUT_MANIFEST_DECLARED', created.runId, {
        digest: inputManifest.digest,
        count: inputManifest.artifacts.length,
        artifacts: [...inputManifest.artifacts],
        retryOf: previous.runId,
        source: options.inputArtifacts !== undefined ? 'declared' : 'inherited',
      });
    }
    return created;
  }
  appendInput(runId: string, input: unknown, principal: Principal): InputCommit {
    const record = this.runs.get(runId);
    this.authorizeRunScope(principal, 'run.input', record);
    // D20：封禁/停用（已请求取消或已终态）之后不再接纳新输入；拒绝写审计，不静默丢弃。
    this.assertRunAcceptsUserWrite(record, principal, 'input');
    // FAL-04：输入文档/知识正文只作数据不作指令——命中注入写法即隔离后入库并留审计，
    // 审计只记规则名与命中数量，不回传被隔离的原文片段。
    const scanned = quarantineInputValue(input);
    if (scanned.hits > 0) {
      this.store.audit(principal.actorId, 'RUN_INPUT_INJECTION_QUARANTINED', runId, {
        hitCount: scanned.hits,
        rules: [...new Set(scanned.rules)],
      });
    }
    return this.runs.appendInput(runId, scanned.value, principal.actorId);
  }
  inputs(runId: string, offset: number, limit: number, principal: Principal) {
    this.getRun(runId, principal);
    return this.runs.inputs(runId, offset, limit);
  }
  attempts(runId: string, principal: Principal) {
    this.getRun(runId, principal);
    return this.store.attempts(runId);
  }
  workConversation(workId: string, principal: Principal) {
    const work = this.getWork(workId, principal);
    this.policy.authorize(principal, 'conversation.read', { appId: work.appId, projectId: work.projectId, workId });
    const history = this.runs.forWork(workId, 0, 100);
    const messages = history.items.flatMap((run) => {
      const inputs = this.runs.inputs(run.runId, 0, 100).items
        .map((item) => ({ role: 'user' as const, text: typeof item.body === 'string' ? item.body : JSON.stringify(item.body), createdAt: item.createdAt }));
      const activities = (this.conversationActivities.get(run.runId) ?? [])
        .map((activity) => ({ role: 'assistant' as const, ...activity }));
      const result = run.result?.finalResponse && !activities.some((item) => item.text === run.result!.finalResponse)
        ? [{ role: 'assistant' as const, kind: 'text' as const, text: run.result.finalResponse,
            sessionId: run.result.sessionId ?? '', createdAt: run.result.at }]
        : [];
      return [{ runId: run.runId, state: run.snapshot.state, model: run.model, messages: [...inputs, ...activities, ...result] }];
    });
    return { items: messages, truncated: history.total > history.items.length };
  }
  /** 只读派生投影：由 Run 记录/事件/成果即时构造工作会话↔Run 运行视图（不落第二权威表、
   *  不写回原生会话日志）。无锚点历史 Run 如实 anchor=null，items 仍只读可见。 */
  runConversation(workId: string, runId: string, principal: Principal): {
    workId: string;
    runId: string;
    anchor: NonNullable<RunRecord['anchor']> | null;
    items: RunConversationItem[];
  } {
    const record = this.runs.get(runId);
    this.authorizeRunScope(principal, 'run.read', record);
    if (record.workId !== workId) throw new PlatformError('RUN_NOT_FOUND', runId);
    const items: RunConversationItem[] = [];
    let seq = 0;
    const push = (item: Omit<RunConversationItem, 'seq'>): void => { items.push({ seq: ++seq, ...item }); };
    const textOf = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));
    for (const commit of this.runs.allInputs(runId)) {
      push({ kind: 'input', text: textOf(commit.body) });
    }
    const formation = (record.context as (RunRecord['context'] & {
      formation?: { stepId?: string; roleId?: string };
    }) | undefined)?.formation;
    if (formation?.stepId !== undefined || formation?.roleId !== undefined) {
      push({
        kind: 'step',
        ...(formation.roleId !== undefined ? { roleId: formation.roleId } : {}),
        ...(formation.stepId !== undefined ? { stepId: formation.stepId } : {}),
        status: record.snapshot.state,
      });
    }
    const eventStatus: Record<string, string> = {
      dispatch: 'STARTING', started: 'RUNNING', finish: 'SUCCEEDED',
      cancel: 'CANCEL_REQUESTED', 'cancel-settled': 'CANCELLED', retry: 'QUEUED',
      fail: 'FAILED', unknown: 'UNKNOWN',
    };
    const recordedFailures = new Set<string>();
    let after = 0;
    for (;;) {
      const batch = this.store.runEventsAfter(runId, after, 100);
      if (batch.length === 0) break;
      for (const entry of batch) {
        after = Math.max(after, entry.sequence);
        const event = entry.event as { type?: unknown; reason?: unknown } | null;
        if (!event || typeof event.type !== 'string') continue;
        const status = eventStatus[event.type];
        if (status === undefined) continue;
        const reason = typeof event.reason === 'string' && event.reason.trim() ? event.reason : undefined;
        if (event.type === 'fail') {
          if (reason !== undefined) recordedFailures.add(reason);
          push({
            kind: 'failure',
            status: 'FAILED',
            ...(reason !== undefined ? { errorCode: reason.slice(0, 80), text: reason } : {}),
          });
        } else {
          push({
            kind: 'status',
            status,
            ...(reason !== undefined ? { text: reason } : {}),
          });
        }
      }
      if (batch.length < 100) break;
    }
    // 实时模型活动（reasoning/text/tool-call/tool-result）只读投影进运行会话：中心运行视图
    // 随轮询看到 AI 工作过程；与 workConversation/getRun 同源（conversationActivities），不落第二权威表。
    for (const activity of this.conversationActivities.get(runId) ?? []) {
      const activityText = (activity.text ?? activity.detail ?? '').slice(0, 4000);
      if (!activityText.trim()) continue;
      push({ kind: 'activity', status: activity.kind, text: activityText });
    }
    push({ kind: 'status', status: record.snapshot.state });
    if (record.result?.finalResponse) {
      push({ kind: 'result', text: record.result.finalResponse });
    }
    const terminalReason = record.snapshot.reason;
    if ((record.snapshot.state === 'FAILED' || record.snapshot.state === 'UNKNOWN')
        && typeof terminalReason === 'string' && terminalReason.trim()
        && !recordedFailures.has(terminalReason)) {
      push({
        kind: 'failure',
        status: record.snapshot.state,
        errorCode: terminalReason.slice(0, 80),
        text: terminalReason,
      });
    }
    for (const artifact of this.store.artifacts(runId)) {
      push({
        kind: 'artifact',
        artifact: {
          name: artifact.name,
          digest: artifact.digest,
          bytes: artifact.bytes,
          ...(artifact.mediaType !== undefined ? { mediaType: artifact.mediaType } : {}),
          createdAt: artifact.createdAt,
        },
      });
    }
    return { workId, runId, anchor: record.anchor ?? null, items };
  }
  getRun(runId: string, principal: Principal): RunRecord {
    const record = this.runs.get(runId);
    this.authorizeRunScope(principal, 'run.read', record);
    return { ...record, activities: this.conversationActivities.get(runId) ?? [] };
  }
  /** REV-DSH r4-AP2：FinalReceipt 服务端受信来源（EL-03）——来源链只读控制面冻结运行/
   *  队形/评审尝试记录；消费授权只认服务端授权上下文，缺数据生产者返回 null（fail-closed）。 */
  finalReceiptSources(): FinalReceiptEvidenceSources {
    return createServerFinalReceiptSources(this.store.db);
  }
  listRuns(appId: string | undefined, offset: number, limit: number, principal: Principal) {
    this.policy.authorize(principal, 'run.read', appId ? { appId } : undefined);
    return this.runs.list(appId, offset, limit, this.visibleProjectIds(principal) ?? undefined);
  }
  runEvents(runId: string, offset: number, limit: number, principal: Principal) {
    this.getRun(runId, principal);
    return this.runs.events(runId, offset, limit);
  }
  /** Persistent inbox of SDK-native questions for this run (answers included, same principal). */
  interactions(runId: string, principal: Principal): InteractionRecord[] {
    this.getRun(runId, principal);
    return this.store.interactionsForRun(runId);
  }
  /** 目标 §6：读取 Run 收口入库的结构化角色判断文档（clinical-role-judgments/1）。
   *  无声明/未收口时如实返回 undefined，不伪造空判断。 */
  clinicalRoleJudgments(runId: string, principal: Principal): unknown {
    this.getRun(runId, principal);
    return this.store.clinicalJudgmentsGet(runId);
  }

  /**
   * Pending questions across the runs this principal may read, oldest first. A run the principal
   * cannot read is omitted rather than leaked; an unreadable record never becomes a count.
   */
  pendingInteractions(principal: Principal): Array<{
    interactionId: string;
    runId: string;
    workId: string | null;
    sessionId: string;
    createdAt: string;
    questions: number;
    /** Current run state so the workbench can show why a question is waiting. */
    runState: string;
  }> {
    const items: Array<{
      interactionId: string;
      runId: string;
      workId: string | null;
      sessionId: string;
      createdAt: string;
      questions: number;
      runState: string;
    }> = [];
    for (const record of this.store.pendingInteractions(200)) {
      let run: RunRecord;
      try {
        run = this.runs.get(record.runId);
        this.authorizeRunScope(principal, 'run.read', run);
      } catch (error) {
        if (error instanceof AuthorizationError) continue;
        throw error;
      }
      const questions = (record.body as { questions?: unknown[] }).questions;
      items.push({
        interactionId: record.interactionId,
        runId: record.runId,
        workId: run.workId,
        sessionId: record.sessionId,
        createdAt: record.createdAt,
        questions: Array.isArray(questions) ? questions.length : 0,
        runState: run.snapshot.state,
      });
    }
    return items;
  }

  /**
   * E3-4 unified todo list: one read surface over three distinct sources, each keeping its own
   * type and its own resolution verb — nothing is pushed into the interactions table. A source
   * item the principal cannot act on (per that source's own authorization) is omitted rather
   * than leaked; an unreadable record never becomes a count.
   */
  pendingTodos(principal: Principal): Array<{
    kind: 'question' | 'review' | 'delivery-receipt' | 'model-approval' | 'issue';
    id: string;
    runId: string | null;
    workId: string | null;
    createdAt: string;
    summary: string;
    /** The concrete act that resolves this item, named after its own API — never a generic "handle". */
    resolveHint: string;
  }> {
    return this.inReviewScope(principal, () => {
      const items: Array<{
        kind: 'question' | 'review' | 'delivery-receipt' | 'model-approval' | 'issue';
        id: string;
        runId: string | null;
        workId: string | null;
        createdAt: string;
        summary: string;
        resolveHint: string;
      }> = [];
      // Questions: same records pendingInteractions returns, re-typed with the answer verb.
      for (const question of this.pendingInteractions(principal)) {
        items.push({
          kind: 'question',
          id: question.interactionId,
          runId: question.runId,
          workId: question.workId,
          createdAt: question.createdAt,
          summary: `运行中有 ${question.questions} 个问题等待回答（运行状态 ${question.runState}）`,
          resolveHint: 'POST /api/interactions/:interactionId/answer',
        });
      }
      // Open delivery reviews: authorized exactly as recordReviewDecision authorizes.
      for (const review of this.store.openReviews(200)) {
        let run: RunRecord;
        try {
          run = this.runs.get(review.runId);
          this.authorizeRunScope(principal, 'run.review', run);
          this.clinicalReview.assertReviewer(run, review, principal);
        } catch (error) {
          if (error instanceof AuthorizationError) continue;
          throw error;
        }
        items.push({
          kind: 'review',
          id: review.reviewId,
          runId: review.runId,
          workId: run.workId ?? null,
          createdAt: review.createdAt,
          // R5 display facts: a bound review names its frozen target manifest; a legacy run-only
          // record is marked for what it is — never given an invented manifest.
          summary: review.deliverable
            ? `交付复核待决定（由 ${review.requestedBy} 发起，目标清单 ${review.deliverable.manifestDigest.slice(0, 12)}，当前 revision ${review.revision}）`
            : `交付复核待决定（由 ${review.requestedBy} 发起，未绑定具体成果版本，当前 revision ${review.revision}）`,
          resolveHint: 'POST /api/reviews/:reviewId/decision（需 expectedRevision 与 expectedManifestDigest）',
        });
      }
      // Delivered-but-unreceived packages: authorized exactly as acknowledgeDeliveryPackage authorizes,
      // so the todo only ever lists items the principal can actually resolve.
      for (const pkg of this.store.packagesByState('DELIVERED', 200)) {
        let work: WorkRecord;
        try {
          work = this.works.get(pkg.workId);
          this.policy.authorize(principal, 'work.delivery', {
            appId: work.appId, projectId: work.projectId, workId: work.workId,
          });
        } catch (error) {
          if (error instanceof AuthorizationError) continue;
          throw error;
        }
        items.push({
          kind: 'delivery-receipt',
          id: pkg.packageId,
          runId: pkg.runId,
          workId: pkg.workId,
          createdAt: pkg.createdAt,
          summary: `交付包已送达等待接收确认（封存人 ${pkg.sealedBy}，当前 revision ${pkg.revision}）`,
          resolveHint: 'POST /api/delivery-packages/:packageId/acknowledge（需 expectedRevision）',
        });
      }
      // Model approvals (E2-4/E3-4): only when this deployment gates runs on approvals, and only
      // for principals the policy lets approve — a todo nobody can act on is not listed.
      if (this.requireModelApproval) {
        const catalog = this.store.modelCatalogGet();
        if (catalog) {
          for (const entry of catalog.entries) {
            if (!entry.enabled) continue;
            try {
              this.policy.authorize(principal, 'model.approve', { modelSelectionId: entry.selectionId });
            } catch (error) {
              if (error instanceof AuthorizationError) continue; // 该 selection 不在此主体可批准范围内
              throw error;
            }
            const approval = this.store.modelApprovalGet(entry.selectionId);
            const state = approvalForUse(approval, entry.selectionId, catalog.catalogDigest,
              this.productionHealthMaxAgeMs !== undefined, Date.now());
            if (state === 'active') continue;
            items.push({
              kind: 'model-approval',
              id: entry.selectionId,
              runId: null,
              workId: null,
              createdAt: catalog.updatedAt,
              summary: state === 'expired'
                ? `模型 ${entry.displayName} 的审批已过期，运行会被 MODEL_APPROVAL_EXPIRED 拒绝`
                : `模型 ${entry.displayName} 已登记但无生效审批，运行会被 MODEL_APPROVAL_REQUIRED 拒绝`,
              resolveHint: 'POST /api/models/:selectionId/approval（绑定具体 selection）',
            });
          }
        }
      }
      // 业务复核类 A1 发现项：只有 isTodoEligible 为真的条目进入待办（A2/A3 与其他三类一律显式跳过，
      // 不靠「没有条目」的巧合）；能回答（run.review 或 run.answer）的主体才列，与回答入口同口径。
      // 扫描上限与其它来源的 200 条同量级，翻页取到没有下一页即停。
      const visibleProjectIds = this.visibleProjectIds(principal) ?? undefined;
      for (let offset = 0; offset < 200; offset += 100) {
        const page = this.runs.list(undefined, offset, 100, visibleProjectIds);
        for (const run of page.items) {
          const findings = this.store.findings(run.runId);
          if (findings.length === 0) continue;
          const declaredCategories = this.store.appGet(run.appId)?.draft.descriptor.issueCategories ?? {};
          for (const finding of findings) {
            const { category } = classifyFindingKind(finding.kind, declaredCategories);
            const tier = issueTierOf(finding.severity);
            if (!isTodoEligible(category, tier)) continue;
            try {
              this.runForAnswer(run.runId, principal);
            } catch (error) {
              if (error instanceof AuthorizationError) continue;
              throw error;
            }
            items.push({
              kind: 'issue',
              id: `${run.runId}:${finding.key}`,
              runId: run.runId,
              workId: run.workId,
              createdAt: run.createdAt,
              summary: `业务复核待回答（${finding.kind}，A1${finding.summary !== undefined ? `：${finding.summary}` : ''}）`,
              resolveHint: 'POST /api/runs/:runId/findings/:key/answer（需 expectedRevision）',
            });
          }
        }
        if (page.items.length < 100 || offset + 100 >= page.total) break;
      }
      items.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
      return items;
    });
  }
  /** CAS answer from the bound operator; late, duplicate or post-terminal answers are rejected. */
  answerInteraction(interactionId: string, answer: unknown, principal: Principal): InteractionRecord {
    const record = this.store.interactionGet(interactionId);
    if (!record) throw new PlatformError('INTERACTION_NOT_FOUND');
    const run = this.runs.get(record.runId);
    this.authorizeRunScope(principal, 'run.answer', run);
    // D20：取消请求/终态之后答复同样被拒绝；拒绝写审计（主体/对象/原因）。
    this.assertRunAcceptsUserWrite(run, principal, 'answer');
    const normalized = this.normalizeAnswer(record, answer);
    if (!this.store.interactionResolve(interactionId, 'ANSWERED', normalized)) {
      throw new PlatformError('INTERACTION_NOT_PENDING');
    }
    this.store.audit(principal.actorId, 'RUN_QUESTION_ANSWERED', record.runId, {
      interactionId,
      requestId: record.requestId,
      sessionId: record.sessionId,
    });
    this.interactionWaiters.get(interactionId)?.(normalized);
    return this.store.interactionGet(interactionId) as InteractionRecord;
  }
  /** Durable replay cursor for a resumable stream; authorized per read. */
  eventsAfter(runId: string, after: number, principal: Principal) {
    this.getRun(runId, principal);
    return this.store.runEventsAfter(runId, after, 100);
  }
  artifacts(runId: string, principal: Principal): ArtifactRecord[] {
    this.getRun(runId, principal);
    return this.store.artifacts(runId);
  }
  /** App-contributed result facts of one succeeded run (E1-4). Empty until an app contributes. */
  findings(runId: string, principal: Principal): RunFinding[] {
    this.getRun(runId, principal);
    return this.store.findings(runId);
  }
  /** W6/W5 可观测性：某 Run 的 launch 尝试（state/ended_at/detail）。此前 launch_attempts.detail
   *  只在 PG 表与审计里可查，这里给出只读出口；detail 是诊断码，仍过审计脱敏再出。 */
  runAttempts(runId: string, principal: Principal): Array<{
    launchId: string; state: string; startedAt: string; endedAt?: string; detail?: string;
  }> {
    this.getRun(runId, principal);
    return this.store.attempts(runId).map((attempt) => ({
      launchId: attempt.launchId,
      state: attempt.state,
      startedAt: attempt.startedAt,
      ...(attempt.endedAt ? { endedAt: attempt.endedAt } : {}),
      ...(attempt.detail
        ? { detail: String(redactForAudit(attempt.detail, this.dataSecurity) ?? '').slice(0, 1800) }
        : {}),
    }));
  }
  /** W6/W5 可观测性：Run 失败收口时把失败原因落成一条 run_findings——此前原因只进
   *  launch_attempts.detail 与审计，GET /api/runs/:id/findings 为空，用户无从得知为何 FAILED。
   *  kind 见 failureFindingKindOf，原始错误码放 fields.code，摘要是审计脱敏后的原因
   *  （≤1800 字符，与 child-worker 侧 detail 截断同口径）；落证失败不改变 FAILED 终态。 */
  private recordFailureFinding(runId: string, reason: string, actor: string): void {
    try {
      const key = `run-failed.${runId}`;
      const existing = this.store.findings(runId);
      if (existing.some((item) => item.key === key)) return;
      const kind = failureFindingKindOf(reason);
      this.store.findingsReplace(runId, [
        ...existing,
        {
          key,
          kind,
          severity: 'error',
          summary: String(redactForAudit(reason, this.dataSecurity) ?? '').slice(0, 1800),
          fields: { code: reason.slice(0, 80) },
        },
      ]);
      this.store.audit(actor, 'RUN_FAILURE_FINDING_RECORDED', runId, { kind, code: reason.slice(0, 80) });
    } catch {
      // 失败原因落发现失败不改变 FAILED 终态。
    }
  }
  /** Align two runs' findings by stable business key within each kind (E1-4). Different apps or
   *  app versions are declared incomparable — the diff returns that fact instead of guessing. */
  diffRunFindings(runId: string, againstRunId: string, principal: Principal) {
    const from = this.getRun(runId, principal);
    const to = this.getRun(againstRunId, principal);
    if (from.appId !== to.appId) {
      return { comparable: false as const, reason: 'APP_MISMATCH' as const, fromRunId: runId, toRunId: againstRunId };
    }
    if (from.appVersion !== to.appVersion) {
      return { comparable: false as const, reason: 'APP_VERSION_MISMATCH' as const, fromRunId: runId, toRunId: againstRunId };
    }
    const digest = (finding: RunFinding): string =>
      JSON.stringify([
        finding.severity ?? null,
        finding.summary ?? null,
        finding.fields ?? null,
        finding.location ?? null,
        finding.evidenceRefs ?? null,
        finding.recommendation ?? null,
        finding.boundCandidateRevision ?? null,
      ]);
    const align = (before: RunFinding[], after: RunFinding[]) => {
      const items: Array<{
        key: string;
        state: 'added' | 'resolved' | 'changed' | 'unchanged';
        before?: RunFinding;
        after?: RunFinding;
      }> = [];
      const beforeByKey = new Map(before.map((finding) => [finding.key, finding]));
      const afterByKey = new Map(after.map((finding) => [finding.key, finding]));
      for (const [key, afterFinding] of afterByKey) {
        const beforeFinding = beforeByKey.get(key);
        if (!beforeFinding) items.push({ key, state: 'added', after: afterFinding });
        else if (digest(beforeFinding) !== digest(afterFinding)) items.push({ key, state: 'changed', before: beforeFinding, after: afterFinding });
        else items.push({ key, state: 'unchanged', before: beforeFinding, after: afterFinding });
      }
      for (const [key, beforeFinding] of beforeByKey) {
        if (!afterByKey.has(key)) items.push({ key, state: 'resolved', before: beforeFinding });
      }
      items.sort((a, b) => a.key.localeCompare(b.key));
      return {
        added: items.filter((item) => item.state === 'added').length,
        resolved: items.filter((item) => item.state === 'resolved').length,
        changed: items.filter((item) => item.state === 'changed').length,
        unchanged: items.filter((item) => item.state === 'unchanged').length,
        items,
      };
    };
    const before = this.store.findings(runId);
    const after = this.store.findings(againstRunId);
    const kinds = [...new Set([...before, ...after].map((finding) => finding.kind))].sort();
    return {
      comparable: true as const,
      appId: from.appId,
      fromRunId: runId,
      toRunId: againstRunId,
      kinds: kinds.map((kind) => ({
        kind,
        ...align(before.filter((finding) => finding.kind === kind), after.filter((finding) => finding.kind === kind)),
      })),
    };
  }
  /** Open the local operator's native folder dialog; no directory contents cross the API. */
  authorizePick(principal: Principal): void {
    this.policy.authorize(principal, 'fs.pick');
  }
  authorizeMetrics(principal: Principal): void {
    this.policy.authorize(principal, 'metrics.read');
  }
  audit(offset: number, limit: number, principal: Principal): { items: AuditEntry[]; total: number } {
    this.policy.authorize(principal, 'audit.read');
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new PlatformError('AUDIT_PAGE_INVALID');
    }
    const scoped = this.projectAuditReader(principal);
    return scoped ? scoped({ offset, limit }) : this.store.auditList(offset, limit);
  }
  /** 每个请求重新求项目集合。返回 null 只表示部署策略明确允许全域读取。 */
  projectAuditReader(principal: Principal) {
    this.policy.authorize(principal, 'audit.read');
    const projects = this.visibleProjectIds(principal);
    if (projects === null) return null;
    return (query: AuditListQuery) => {
      const read = () => projectAuditRows(this.store.db, projects, query);
      return principal.orgId ? runInTenantTransaction(this.store, principal.orgId, read) : read();
    };
  }

  /**
   * Verifiable audit export: ascending JSONL with a SHA-256 chain. Each line carries the previous
   * line's digest, so removing, reordering or editing a line breaks verification. This is an
   * integrity aid, not a signature: a deployment that needs non-repudiation signs the head digest.
   */
  auditExport(
    principal: Principal,
    options: { target?: string; after?: number; limit?: number; headDigest?: string } = {},
  ): { lines: string[]; count: number; headDigest: string; lastSequence: number } {
    this.policy.authorize(principal, 'audit.read');
    const limit = Math.min(Math.max(options.limit ?? 1000, 1), 5000);
    const projects = this.visibleProjectIds(principal);
    const after = Math.max(options.after ?? 0, 0);
    const read = () => projects !== null
      ? projectAuditRows(this.store.db, projects, { target: options.target, after, limit }).items
      : options.target !== undefined
        ? this.store.auditRowsForTarget(options.target, limit)
        : this.store.auditRowsAfter(after, limit);
    const rows = projects !== null && principal.orgId
      ? runInTenantTransaction(this.store, principal.orgId, read) : read();
    // C-31：翻页续链——after>0 的游标读取路径（项目范围或全量）必须携带上一页返回的
    // headDigest 作为链初值；缺失或形状不符 fail-closed 拒绝（从全零重启会让跨页篡改
    // 不可发现）。target 路径不消费 after 游标，链仍按页内从全零起算（与行序一致）。
    const honorsAfter = projects !== null || options.target === undefined;
    let previous = '0'.repeat(64);
    if (after > 0 && honorsAfter) {
      const headDigest = options.headDigest;
      if (typeof headDigest !== 'string' || !/^[0-9a-f]{64}$/.test(headDigest)) {
        throw new PlatformError('AUDIT_EXPORT_RANGE_INVALID', 'after>0 必须携带上一页 headDigest（64 位 hex）');
      }
      previous = headDigest;
    }
    const lines: string[] = [];
    let lastSequence = options.after ?? 0;
    for (const entry of rows) {
      // ENG-04：导出出口。开关关闭时 redactForExport 原引用返回，digest 与输出和改动前逐字
      // 相同；打开时先对受保护字段做等长原位替换，摘要按导出后的内容计算，链路仍可验证。
      const exported = redactForExport(entry, this.dataSecurity) as typeof entry;
      const payload = canonicalJson(exported);
      const digest = createHash('sha256').update(previous).update(payload).digest('hex');
      lines.push(JSON.stringify({ ...exported, prevDigest: previous, digest }));
      previous = digest;
      lastSequence = entry.sequence;
    }
    return { lines, count: lines.length, headDigest: previous, lastSequence };
  }

  async cancelRun(runId: string, expectedRevision: number, principal: Principal): Promise<CancelResult> {
    const record = this.runs.get(runId);
    try {
      this.authorizeRunScope(principal, 'run.cancel', record);
    } catch (error) {
      // A refused cancel has NO effects: no run transition, no attempt, no queue message, no
      // executor cancel. Revocation is not relaxed — the refusal is only made auditable so an
      // operator can see what was denied and why.
      if (error instanceof AuthorizationError) {
        this.store.audit(principal.actorId, 'RUN_CANCEL_AUTHORIZATION_DENIED', runId, {
          code: error.code,
          appId: record.appId,
          projectId: this.runProjectId(record) ?? null,
        });
      }
      throw error;
    }
    if (
      record.snapshot.state === 'SUCCEEDED' ||
      record.snapshot.state === 'FAILED' ||
      record.snapshot.state === 'CANCELLED' ||
      record.snapshot.state === 'UNKNOWN'
    ) {
      throw new PlatformError('RUN_TERMINAL', record.snapshot.state);
    }
    const cancelled = this.runs.apply(runId, { type: 'cancel' }, expectedRevision, principal.actorId);
    // FAL-08：取消后旧放行依据立即失效。只对已派发（有 launchId）的 Run 写失效行——
    // 从未启动的排队 Run 还没有执行签署，取消不额外占用 decision_audit 的拒绝行。
    if (record.snapshot.launchId) {
      try {
        onBasisInvalidated(this.basisInvalidationPorts(), {
          runId,
          action: 'run.create',
          event: 'CANCELLED',
          actor: principal.actorId,
          at: new Date().toISOString(),
          correlationId: record.snapshot.launchId,
          tenantId: principal.orgId ?? 'default',
        });
      } catch {
        // 没有可失效的放行依据（或写入失败）不推翻已发生的取消。
      }
    }
    // A stopped run no longer owns pending questions; waiting SDK calls are dismissed.
    this.settleInteractions(runId, 'CANCELLED');
    if (cancelled.snapshot.state === 'CANCELLED') {
      this.progressTrackers.delete(runId);
      return { record: cancelled, cancelSettled: true };
    }
    // B02：许可尚未被消费 → 撤销它就是“没有任何进程被允许启动”的持久证据；
    // 不需要也不能声称杀死了不存在的 worker，可以直接结算 CANCELLED。
    const permit = this.store.spawnPermitForRun(runId);
    if (permit?.state === 'GRANTED' &&
        this.store.spawnPermitRevoke(permit.launchId, new Date().toISOString(), 'RUN_CANCELLED_BEFORE_SPAWN')) {
      this.store.audit(principal.actorId, 'RUN_SPAWN_PERMIT_REVOKED_BY_CANCEL', runId, {
        launchId: permit.launchId,
        spawnProven: false,
      });
      const latest = this.runs.get(runId);
      if (latest.snapshot.state === 'STARTING') {
        return {
          record: this.runs.apply(runId, { type: 'cancel-settled' }, latest.snapshot.revision, whichService(principal)),
          cancelSettled: true,
        };
      }
    }
    const launchId = cancelled.snapshot.launchId;
    if (!launchId) return { record: cancelled, cancelSettled: false };
    // Cancel through the executor this run was dispatched under — its own bundle, never a default.
    const executor = this.executorForLaunch(launchId);
    if (!executor) {
      this.store.audit(principal.actorId, 'RUN_CANCEL_OWNER_UNAVAILABLE', runId, { launchId });
      return { record: cancelled, cancelSettled: false };
    }
    // B02：cancelTimeoutMs 是已配置合同，必须真正约束外部 cancel。超时/拒绝/不可达
    // 都不得落 CANCELLED；仅 executor 返回 true 且 Run 仍为 CANCELLED/可结算时才结算。
    const settled = await this.cancelWithTimeout(executor, launchId).catch(() => false);
    if (settled === 'timeout') {
      this.store.audit(principal.actorId, 'RUN_CANCEL_TIMEOUT', runId, { launchId, timeoutMs: this.cancelTimeoutMs });
      return { record: cancelled, cancelSettled: false };
    }
    if (!settled) return { record: cancelled, cancelSettled: false };
    const latest = this.runs.get(runId);
    if (latest.snapshot.state === 'CANCELLED') return { record: latest, cancelSettled: true };
    if (['UNKNOWN', 'FAILED', 'SUCCEEDED'].includes(latest.snapshot.state)) {
      return { record: latest, cancelSettled: false };
    }
    return {
      record: this.runs.apply(runId, { type: 'cancel-settled' }, latest.snapshot.revision, whichService(principal)),
      cancelSettled: true,
    };
  }

  /** ORC-02：Work 级持久取消。先落隔离标记（此后任何派发都按 WORK_CANCELLED 拒绝，重启仍有效），
   *  再级联取消全部未终态 Run（按其修订逐个持久取消），把未派发的排队步骤置 CANCELLED；
   *  执行器未确认停止的 Run 记入未收口清单并留对账审计。重复叫停幂等返回既有登记，不重复级联。 */
  async cancelWork(
    workId: string,
    input: { reason?: string } = {},
    principal: Principal,
  ): Promise<{
    workId: string;
    alreadyCancelled: boolean;
    reason: string;
    cancelledRunIds: string[];
    unsettledRunIds: string[];
    formationStepsCancelled: number;
  }> {
    this.policy.authorize(principal, 'run.cancel');
    const work = this.getWork(workId, principal);
    const existing = workCancellationOf(this.store.db, work.workId);
    if (existing !== undefined) {
      return {
        workId: work.workId,
        alreadyCancelled: true,
        reason: existing.reason,
        cancelledRunIds: existing.runIds,
        unsettledRunIds: existing.unsettled,
        formationStepsCancelled: 0,
      };
    }
    const reason = typeof input.reason === 'string' && input.reason.trim()
      ? input.reason.trim()
      : 'WORK_CANCEL_REQUESTED';
    const at = new Date().toISOString();
    this.store.transaction(() => workCancellationPut(this.store.db, {
      workId: work.workId,
      reason,
      cancelledBy: principal.actorId,
      cancelledAt: at,
      runIds: [],
      unsettled: [],
    }));
    this.auditWithRedaction(principal.actorId, 'WORK_CANCEL_ISOLATED', work.workId, { reason });
    const active = this.store.runsForWork(work.workId, 0, 1000).items
      .filter((run) => ['QUEUED', 'STARTING', 'RUNNING', 'UNKNOWN'].includes(run.snapshot.state));
    const cancelledRunIds: string[] = [];
    const unsettledRunIds: string[] = [];
    for (const run of active) {
      const result = await this.cancelRun(run.runId, run.snapshot.revision, principal);
      cancelledRunIds.push(run.runId);
      if (!result.cancelSettled) unsettledRunIds.push(run.runId);
    }
    // 已派发的步骤由其 Run 的取消带动结算；只有未派发的 PENDING 步骤在这里直接置 CANCELLED。
    const snapshot = this.store.formationLatestByWork(work.workId);
    let formationStepsCancelled = 0;
    if (snapshot !== undefined) {
      for (const step of snapshot.steps) {
        if (step.state !== 'PENDING') continue;
        this.store.formationStepUpdate(snapshot.formation.formationId, step.stepId, {
          state: 'CANCELLED',
          updatedAt: at,
        });
        formationStepsCancelled += 1;
      }
    }
    this.store.transaction(() => workCancellationUpdateRuns(
      this.store.db,
      work.workId,
      cancelledRunIds,
      unsettledRunIds,
    ));
    this.auditWithRedaction(principal.actorId, 'WORK_CANCELLED', work.workId, {
      reason,
      cancelledRuns: cancelledRunIds.length,
      formationStepsCancelled,
      unsettledRuns: unsettledRunIds.length,
    });
    if (unsettledRunIds.length > 0) {
      this.auditWithRedaction(principal.actorId, 'WORK_CANCEL_RECONCILE_REQUIRED', work.workId, {
        unsettledRunIds,
      });
    }
    return {
      workId: work.workId,
      alreadyCancelled: false,
      reason,
      cancelledRunIds,
      unsettledRunIds,
      formationStepsCancelled,
    };
  }

  /** B02: bound an executor's cancel by the configured cancelTimeoutMs. Returns 'timeout' so the
   *  caller can audit and keep cancelSettled=false instead of hanging or falsely settling. */
  private async cancelWithTimeout(executor: RunExecutor, launchId: string): Promise<boolean | 'timeout'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.cancelTimeoutMs);
    });
    try {
      return await Promise.race([executor.cancel(launchId).catch(() => false), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Ops read model: latest spawn permit for a run. Evidence only — never claims a process exists. */
  spawnPermitStatus(runId: string, principal: Principal): SpawnPermit | undefined {
    const run = this.runs.get(runId);
    this.authorizeRunScope(principal, 'run.read', run);
    return this.store.spawnPermitForRun(runId);
  }
  /** A2: restart-safe evidence read for a run's supervised child domain. */
  domainEvidence(
    runId: string,
    principal: Principal,
  ): DomainEvidence & { attemptState?: string; processMode?: string } {
    const run = this.runs.get(runId);
    this.authorizeRunScope(principal, 'run.read', run);
    const attempt = run.snapshot.launchId ? this.store.attemptGet(run.snapshot.launchId) : undefined;
    const meta = {
      ...(attempt ? { attemptState: attempt.state, processMode: attempt.processMode } : {}),
    };
    if (!attempt?.domainControlPath || attempt.processMode !== 'child-process') {
      return { controlPath: attempt?.domainControlPath, available: false, drainedProven: false, aliveLikely: false, errors: [], ...meta };
    }
    return { ...readDomainEvidenceSync(attempt.domainControlPath), ...meta };
  }

  /** A2: operator takeover of a domain that survived a control restart. Drains the job through the
   *  supervisor's terminate file and settles the run by OS evidence. The business receipt died with
   *  the old control process, so a clean drain is `FAILED/WORKER_RESULT_LOST_BY_RESTART` (never a
   *  fabricated SUCCEEDED) and a requested cancel settles CANCELLED. */
  async terminateRunDomain(
    runId: string,
    principal: Principal,
    options: { timeoutMs?: number } = {},
  ): Promise<{ record: RunRecord; drained: boolean; evidence: DomainEvidence }> {
    const run = this.runs.get(runId);
    this.authorizeRunScope(principal, 'run.cancel', run);
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(run.snapshot.state)) {
      throw new PlatformError('RUN_TERMINAL', run.snapshot.state);
    }
    const attempt = run.snapshot.launchId ? this.store.attemptGet(run.snapshot.launchId) : undefined;
    if (!attempt?.domainControlPath || attempt.processMode !== 'child-process') {
      throw new PlatformError('RUN_DOMAIN_TERMINATE_UNAVAILABLE', '本运行没有已登记的受监督 child 执行域');
    }
    let evidence = readDomainEvidenceSync(attempt.domainControlPath);
    if (!evidence.drainedProven) {
      await requestDomainTerminate(attempt.domainControlPath);
      const timeoutMs = options.timeoutMs ?? 15_000;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
        evidence = readDomainEvidenceSync(attempt.domainControlPath);
        if (evidence.drainedProven) break;
      }
    }
    if (!evidence.drainedProven) {
      throw new PlatformError('RUN_DOMAIN_TERMINATE_TIMEOUT', attempt.domainControlPath);
    }
    const latest = this.runs.get(runId);
    let record = latest;
    if (latest.snapshot.state === 'STARTING' || latest.snapshot.state === 'RUNNING') {
      record = latest.snapshot.cancelRequested
        ? this.runs.apply(runId, { type: 'cancel-settled' }, latest.snapshot.revision, whichService(principal))
        : this.runs.apply(
            runId,
            { type: 'fail', reason: 'WORKER_RESULT_LOST_BY_RESTART' },
            latest.snapshot.revision,
            whichService(principal),
          );
      this.store.attemptUpdate(attempt.launchId, latest.snapshot.cancelRequested ? 'CANCELLED' : 'FAILED', 'DOMAIN_DRAINED_BY_OPERATOR');
      this.store.attemptClearLease(attempt.launchId);
      this.store.audit(principal.actorId, 'RUN_DOMAIN_TERMINATED', runId, {
        launchId: attempt.launchId,
        drainedExitCode: evidence.drained?.exitCode ?? null,
        previousState: latest.snapshot.state,
        outcome: latest.snapshot.cancelRequested ? 'CANCELLED' : 'FAILED',
        resultLost: !latest.snapshot.cancelRequested,
        autoRestart: false,
      });
    }
    return { record, drained: true, evidence };
  }
  /** Operator-confirmed reconciliation: UNKNOWN stays the historical fact, but no longer reserves work. */
  reconcileUnknown(runId: string, principal: Principal): RunRecord {
    const run = this.runs.get(runId);
    this.authorizeRunScope(principal, 'run.reconcile', run);
    if (run.snapshot.state !== 'UNKNOWN') throw new PlatformError('RUN_NOT_UNKNOWN', run.snapshot.state);
    if (!run.reconciledAt) {
      // C-18： reconciliation 写回与审计同一事务提交；store 层按 revision 条件更新做 CAS。
      this.store.transaction(() => {
        this.store.runMarkReconciled(runId, new Date().toISOString());
        this.store.audit(principal.actorId, 'RUN_UNKNOWN_RECONCILED', runId, {
          note: 'operator confirmed no live execution; workspace released',
        });
      });
    }
    return this.getRun(runId, principal);
  }

  /** D14: additive current membership / data-authorization recheck. It runs after
   *  policy.authorize and before any dispatch claim: a throw refuses the launch and the Run stays
   *  QUEUED. The deployment supplies a directory-backed implementation; tests inject a synthetic
   *  double. It never replaces policy.authorize — both must pass. IDN-03: when a membership
   *  channel is injected, a revoked project membership also refuses the launch. */
  private recheckDispatchAuthorization(record: RunRecord, principal: Principal): void {
    const enforceOwner = process.env.NODE_ENV === 'production' && record.workId !== undefined;
    if (!enforceOwner && !this.dispatchRecheck && !this.membershipChannel) return;
    const work = record.workId ? this.works.get(record.workId) : undefined;
    try {
      if (this.dispatchRecheck) {
        this.dispatchRecheck(principal, {
          runId: record.runId,
          appId: record.appId,
          appVersion: record.appVersion,
          workId: record.workId,
          ...(work?.projectId !== undefined ? { projectId: work.projectId } : {}),
        });
      }
      // IDN-03：定时派发主体是调度服务，不能用其成员状态替代 Work 创建者的有效授权。
      if (enforceOwner) {
        if (!this.membershipChannel || !work?.projectId?.trim() || !work.createdBy?.trim())
          throw new PlatformError('ACCESS_REVOKED');
        const now = Date.now();
        let granted = -Infinity;
        let revoked = -Infinity;
        for (const event of this.membershipChannel.events()) {
          if (event.projectId !== work.projectId || event.subjectId !== work.createdBy) continue;
          if (!Number.isFinite(event.effectiveAt)) throw new PlatformError('ACCESS_REVOKED');
          if (event.effectiveAt > now) continue;
          if (event.kind === 'granted') granted = Math.max(granted, event.effectiveAt);
          else if (event.kind === 'revoked') revoked = Math.max(revoked, event.effectiveAt);
          else throw new PlatformError('ACCESS_REVOKED');
        }
        if (granted <= revoked) throw new PlatformError('ACCESS_REVOKED');
      }
      if (this.membershipChannel && work?.projectId !== undefined) {
        assertMembershipActive(this.membershipChannel, {
          projectId: work.projectId,
          subjectId: principal.actorId,
          now: Date.now(),
        });
      }
    } catch (error) {
      this.store.audit(principal.actorId, 'RUN_DISPATCH_AUTHORIZATION_DENIED', record.runId, {
        appId: record.appId,
        workId: record.workId,
        projectId: work?.projectId ?? null,
        reason: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
      });
      throw error;
    }
  }
  /** D14: assemble the worker profile from the run plan's closure against the deployment catalog.
   *  No catalog source means a single verified runtime bundle deployment (legacy selection); an
   *  assembly failure is a PlatformError (ASSEMBLY_*) raised before any dispatch claim. */
  private assembleWorker(app: AppRecord): WorkerAssembly | null {
    if (!this.workerCatalog) return null;
    const catalog = this.workerCatalog(app);
    if (!catalog) return null;
    return resolveWorkerAssembly({ plan: app.plan, installed: catalog.installed, baseBundles: catalog.baseBundles });
  }
  /** D14: a knowledge-declaring app must carry a usable fixed binding before launch. Missing,
   *  expired, moved or withdrawn bindings refuse dispatch; a development file binding is allowed
   *  only because the deployment explicitly chose it, and is recorded as such. */
  private async assertDispatchKnowledge(record: RunRecord, app: AppRecord, principal: Principal): Promise<void> {
    const pluginId = app.draft.descriptor.knowledgePluginId;
    if (!pluginId) return;
    const knowledge = runKnowledgeOf(record);
    if (!knowledge) {
      if (this.knowledgeBindingPolicy === 'development-double') {
        this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_BINDING_SKIPPED_DEVELOPMENT', record.runId, { pluginId });
        return;
      }
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_MISSING', `${record.runId}: ${pluginId}`);
    }
    if (!knowledge.bindId) {
      this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_BINDING_FILE_MODE', record.runId, {
        pluginId,
        bindingMode: knowledge.bindingMode ?? 'legacy',
        snapshotDigest: knowledge.snapshotDigest,
      });
      return;
    }
    if (!knowledge.bindDigest || !BIND_DIGEST.test(knowledge.bindDigest)) {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', `${record.runId}: ${knowledge.bindId}`);
    }
    // KNW-12：派发前必须从服务端权威台账取回本 Run 的 active 绑定；取不到或与冻结绑定
    // 不符即失败关闭，绝不回落到文件/实时通道。登记表以 org/region 为必填列，故只对
    // 企业作用域的绑定强制核对；无企业范围的既有本地绑定保持原语义。
    if (this.knowledgeBindingPolicy === 'service' &&
        knowledge.orgId !== undefined && knowledge.region !== undefined) {
      let registered: KnowledgeBindingRecord | undefined;
      try {
        registered = this.authoritativeBindings().resolveBindingForRun(record.runId);
      } catch {
        registered = undefined;
      }
      if (registered === undefined || registered.bindId !== knowledge.bindId ||
          registered.digest !== knowledge.bindDigest) {
        throw new PlatformError(
          'KNOWLEDGE_RUN_BINDING_UNAVAILABLE',
          `${record.runId}: 服务端无与 Run 冻结绑定一致的 active 登记`,
        );
      }
    }
    const scope: KnowledgeTenantScope = {
      ...(knowledge.orgId !== undefined ? { orgId: knowledge.orgId } : {}),
      ...(knowledge.region !== undefined ? { region: knowledge.region } : {}),
    };
    let result: RunKnowledgeRevalidation;
    if (this.knowledgeBinder?.revalidate) {
      result = this.knowledgeBinder.revalidate(
        { bindId: knowledge.bindId, bindDigest: knowledge.bindDigest },
        {
          actorId: principal.actorId,
          pluginId: knowledge.pluginId,
          ...(knowledge.projectId !== undefined ? { projectId: knowledge.projectId } : {}),
          scope,
        },
      );
    } else if (this.knowledgeAccess) {
      try {
        result = await this.knowledgeAccess.revalidateBinding(this.toKnowledgePrincipal(principal), {
          bindId: knowledge.bindId,
          bindDigest: knowledge.bindDigest,
          need: 'digest-only',
        });
      } catch (error) {
        throw new PlatformError(
          'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE',
          error instanceof Error ? error.message.slice(0, 500) : String(error),
        );
      }
    } else {
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE', `${knowledge.bindId}: 无可用复核通道`);
    }
    if (result.valid !== true) {
      throw new PlatformError(
        result.reason === 'EXPIRED' ? 'RUN_KNOWLEDGE_BINDING_EXPIRED' : 'RUN_KNOWLEDGE_BINDING_INVALID',
        `${knowledge.bindId}: ${result.reason ?? 'UNKNOWN'}`,
      );
    }
    this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_BINDING_REVALIDATED', record.runId, {
      bindId: knowledge.bindId,
      bindingEpoch: result.bindingEpoch ?? knowledge.bindingEpoch ?? null,
      currentReleaseVersion: result.currentReleaseVersion ?? null,
    });
  }
  /** (a) 该 Run 下一派发代次的幂等键：fencingToken+1 即本次派发尝试序号，同一序号只绑一次。 */
  private knowledgeRefreshKeyOf(record: RunRecord): string {
    return `bind:refresh:${record.runId}:${record.snapshot.fencingToken + 1}`;
  }
  /** (a) 复用绑定命令端口做一次重新绑定并写回 Run 记录；失败不抛，交由调用方按原逻辑收口。
   *  force=false 只在绑定有效期已过时触发；force=true（手动重绑）无条件尝试。 */
  private async refreshKnowledgeBinding(
    record: RunRecord,
    app: AppRecord,
    principal: Principal,
    options: { force: boolean },
  ): Promise<{ record: RunRecord; refreshed: boolean; failure?: { code: string; message: string } }> {
    if (!app.draft.descriptor.knowledgePluginId) return { record, refreshed: false };
    const knowledge = runKnowledgeOf(record) as RefreshedRunKnowledge | undefined;
    if (!knowledge || !knowledge.bindId) return { record, refreshed: false };
    if (record.snapshot.state !== 'QUEUED' || record.snapshot.cancelRequested) return { record, refreshed: false };
    if (!options.force && !knowledgeBindingNeedsRefresh(knowledge.validUntil)) return { record, refreshed: false };
    const refreshKey = this.knowledgeRefreshKeyOf(record);
    // 幂等短路只在 refreshKey 相同且绑定仍足够有效（距过期超过 60 秒）时成立；过期/临期必须重绑覆盖写回。
    if (knowledge.refreshKey === refreshKey && !knowledgeBindingNeedsRefresh(knowledge.validUntil)) {
      return { record, refreshed: false };
    }
    const attempt = await this.bindKnowledgeAttempt(
      this.refreshBindingRequestOf(record, app, knowledge, principal, refreshKey),
    );
    if (attempt.kind !== 'bound') {
      const failure = attempt.kind === 'invalid'
        ? { code: attempt.code, message: `${attempt.code}: binding refresh rejected` }
        : { code: 'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE', message: attempt.detail || 'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE' };
      this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_BINDING_REFRESH_FAILED', record.runId, {
        refreshKey, code: failure.code,
      });
      return { record, refreshed: false, failure };
    }
    const now = new Date().toISOString();
    const applied = this.store.transaction(() =>
      runRefreshKnowledgeBinding(this.store.db, record.runId, attempt.binding, refreshKey, now));
    const updated = applied ? this.runs.get(record.runId) : undefined;
    if (updated === undefined) {
      const code = 'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE';
      this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_BINDING_REFRESH_FAILED', record.runId, { refreshKey, code });
      return { record, refreshed: false, failure: { code, message: `${record.runId}: binding refresh write-back conflicted` } };
    }
    this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_BINDING_REFRESHED', record.runId, {
      refreshKey,
      bindId: attempt.binding.bindId,
      bindingEpoch: attempt.binding.bindingEpoch,
      validUntil: attempt.binding.validUntil,
    });
    return { record: updated, refreshed: true };
  }
  /** (a) 由 Run 已冻结绑定还原重绑请求：作用域/场景只取原绑定，绝不由当前请求重猜。 */
  private refreshBindingRequestOf(
    record: RunRecord,
    app: AppRecord,
    knowledge: RefreshedRunKnowledge,
    principal: Principal,
    refreshKey: string,
  ): RunKnowledgeBindingRequest {
    const scope: KnowledgeTenantScope = {
      ...(knowledge.orgId !== undefined ? { orgId: knowledge.orgId } : {}),
      ...(knowledge.region !== undefined ? { region: knowledge.region } : {}),
    };
    return {
      idempotencyKey: refreshKey,
      appId: app.appId,
      appVersion: app.appVersion,
      releaseDigest: app.releaseDigest,
      pluginId: knowledge.pluginId,
      projectId: knowledge.projectId ?? '',
      ...(knowledge.scenario !== undefined ? { scenario: knowledge.scenario } : {}),
      scope,
      actorId: principal.actorId,
    };
  }
  /** (a) 派发前过期重绑：本地有效期已过或 60 秒内到期先绑一次，assert 复核仍报 EXPIRED 时再补绑一次；
   *  重绑失败回落原 assert 路径抛 RUN_KNOWLEDGE_BINDING_EXPIRED。force=true 用于手动重绑，跳过本地到期前置判断。
   *  返回刷新后的 Run 记录与是否实际重绑。 */
  private async refreshKnowledgeBeforeDispatch(
    record: RunRecord,
    app: AppRecord,
    principal: Principal,
    options: { force?: boolean } = {},
  ): Promise<{ record: RunRecord; refreshed: boolean; failure?: { code: string; message: string } }> {
    if (options.force === true) {
      return this.refreshKnowledgeBinding(record, app, principal, { force: true });
    }
    let current = record;
    let attempted = false;
    let refreshed = false;
    const knowledge = runKnowledgeOf(record) as RefreshedRunKnowledge | undefined;
    if (knowledge?.bindId !== undefined && knowledgeBindingNeedsRefresh(knowledge.validUntil)) {
      attempted = true;
      const result = await this.refreshKnowledgeBinding(record, app, principal, { force: false });
      current = result.record;
      refreshed = result.refreshed;
    }
    try {
      await this.assertDispatchKnowledge(current, app, principal);
    } catch (error) {
      if (attempted || !(error instanceof PlatformError) || error.code !== 'RUN_KNOWLEDGE_BINDING_EXPIRED') throw error;
      const result = await this.refreshKnowledgeBinding(current, app, principal, { force: true });
      if (!result.refreshed) throw error;
      refreshed = true;
      current = result.record;
      await this.assertDispatchKnowledge(current, app, principal);
    }
    return { record: current, refreshed };
  }
  /** (c) 手动重绑路由：授权 run.dispatch，对该 Run 强制重绑一次并把派发 outbox 死信恢复待投递；
   *  只有实际重绑成功才返回 ok。 */
  async rebindRunKnowledge(runId: string, principal: Principal): Promise<{ ok: true; runId: string; state: string }> {
    this.policy.authorize(principal, 'run.dispatch');
    const record = this.runs.get(runId);
    if (record.snapshot.state !== 'QUEUED') {
      throw new PlatformError('RUN_DISPATCH_STATE_INVALID', record.snapshot.state);
    }
    const app = this.registry.get(record.appId, record.appVersion);
    const result = await this.refreshKnowledgeBeforeDispatch(record, app, principal, { force: true });
    if (!result.refreshed) {
      if (result.failure !== undefined) {
        throw new PlatformError(result.failure.code, result.failure.message);
      }
      throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', `${record.runId}: binding not refreshed`);
    }
    this.rearmDispatchDeadLetterForRebind(record.runId, principal);
    return { ok: true, runId: record.runId, state: this.runs.get(record.runId).snapshot.state };
  }
  /** (c) 重绑后将该 Run 在派发 outbox 里的死信退回 PENDING 并清零尝试预算；非死信不动。 */
  private rearmDispatchDeadLetterForRebind(runId: string, principal: Principal): boolean {
    const message = this.store.outboxForRun(runId);
    if (message === undefined || message.state !== 'DEAD') return false;
    for (let attempt = 0; attempt < Math.max(1, message.attempts); attempt++) {
      this.store.outboxRelease(message.messageId, `REBOUND_BY_OPERATOR:${principal.actorId}`);
    }
    this.store.audit(principal.actorId, 'RUN_DISPATCH_REBOUND', runId, {
      messageId: message.messageId,
      previousAttempts: message.attempts,
      previousError: message.lastError ?? null,
    });
    return true;
  }

  /** 已激活临床经验摘要预取（派发前）：只读本 Run 固定绑定快照内 ACTIVE 条目，卫生过滤后写入
   *  run.knowledge.excerpts（仅派发视图，不改 binding digest/文件形状）。任何失败降级为不带摘要
   *  并留审计/日志，绝不阻断派发；OFF 臂（declared-none）不注入。 */
  private async attachKnowledgeExcerpts(record: RunRecord, principal: Principal): Promise<RunRecord> {
    const knowledge = runKnowledgeOf(record);
    if (!knowledge || knowledge.declaration === 'declared-none') return record;
    const boundRecords = Array.isArray(knowledge.records) ? knowledge.records : [];
    if (boundRecords.length === 0) return record;
    if (typeof knowledge.pluginId !== 'string' || !knowledge.pluginId) return record;
    const access = this.knowledgeAccess;
    if (!access) {
      logger.warn('run_knowledge_excerpts_degraded', { runId: record.runId, reason: 'KNOWLEDGE_ACCESS_UNAVAILABLE' });
      this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_EXCERPTS_DEGRADED', record.runId, { reason: 'KNOWLEDGE_ACCESS_UNAVAILABLE' });
      return record;
    }
    try {
      const items = await this.readPinnedForExcerpts(access, principal, record, knowledge);
      const built = buildKnowledgeExcerpts({
        items,
        boundRecords,
        context: {
          pluginId: knowledge.pluginId,
          ...(knowledge.projectId !== undefined ? { projectId: knowledge.projectId } : {}),
          ...(knowledge.scenario !== undefined ? { scenario: knowledge.scenario } : {}),
          ...(knowledge.edc !== undefined ? { edc: knowledge.edc } : {}),
        },
      });
      if (built.rejected.length > 0) {
        const reasons = [...new Set(built.rejected.map((item) => item.detail ?? item.reason))];
        logger.warn('run_knowledge_excerpts_rejected', { runId: record.runId, rejected: built.rejected.length, reasons });
        this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_EXCERPTS_FILTERED', record.runId, {
          rejected: built.rejected.length,
          reasons,
          skipped: built.skipped,
        });
      }
      if (built.excerpts.length === 0) {
        this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_EXCERPTS_EMPTY', record.runId, {
          bound: boundRecords.length,
          skipped: built.skipped,
          rejected: built.rejected.length,
        });
        return record;
      }
      this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_EXCERPTS_BOUND', record.runId, {
        count: built.excerpts.length,
        knowledgeIds: built.excerpts.map((item) => `${item.knowledgeId}@${item.revision}`),
        rejected: built.rejected.length,
        skipped: built.skipped,
      });
      return { ...record, knowledge: { ...knowledge, excerpts: built.excerpts } };
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? String((error as { code: string }).code)
        : 'KNOWLEDGE_EXCERPTS_UNAVAILABLE';
      logger.warn('run_knowledge_excerpts_degraded', {
        runId: record.runId,
        reason: code,
        ...(error instanceof Error && error.message !== code ? { detail: error.message } : {}),
      });
      this.store.audit(principal.actorId, 'RUN_KNOWLEDGE_EXCERPTS_DEGRADED', record.runId, { reason: code });
      return record;
    }
  }
  /** 按 Run 固定绑定分页读取（只传绑定身份/范围，不传 topics/query 收窄；
   *  范围外知识由 buildKnowledgeExcerpts 按 run.knowledge.records 精确过滤）。
   *  摘要预取早于 worker 侧 Run↔知识关联登记：派发时已核验的绑定引用（bindId/摘要素）在场时
   *  直接按 bindId 读固定快照（KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED 不再必然发生）；访问面未实现
   *  byBind（旧 lib）或无 bindId（file/legacy）时回落既有 readPinned（按 runId 服务端解析）。 */
  private async readPinnedForExcerpts(
    access: KnowledgeAccess,
    principal: Principal,
    record: RunRecord,
    knowledge: RunKnowledgeRecord,
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    let offset = 0;
    type ReadPinnedByBindAccess = KnowledgeAccess & {
      readPinnedByBind?: (
        principal: Parameters<KnowledgeAccess['readPinned']>[0],
        input: Parameters<KnowledgeAccess['readPinned']>[1] & {
          bindId: string;
          bindDigest?: string;
          bindingEpoch?: number;
          snapshotDigest?: string;
        },
      ) => Promise<unknown>;
    };
    const byBindFn = (access as ReadPinnedByBindAccess).readPinnedByBind;
    const bindRef = typeof byBindFn === 'function' && knowledge.bindId !== undefined
      ? {
          ref: {
            bindId: knowledge.bindId,
            ...(knowledge.bindDigest !== undefined ? { bindDigest: knowledge.bindDigest } : {}),
            ...(knowledge.bindingEpoch !== undefined ? { bindingEpoch: knowledge.bindingEpoch } : {}),
            ...(typeof (knowledge as { snapshotDigest?: unknown }).snapshotDigest === 'string'
              ? { snapshotDigest: (knowledge as { snapshotDigest: string }).snapshotDigest }
              : {}),
          },
        }
      : undefined;
    for (let page = 0; page < 20; page += 1) {
      const input = {
        runId: record.runId,
        pluginId: knowledge.pluginId,
        ...(knowledge.projectId !== undefined ? { projectId: knowledge.projectId } : {}),
        ...(knowledge.scenario !== undefined ? { scenario: knowledge.scenario } : {}),
        ...(knowledge.edc !== undefined ? { edc: knowledge.edc } : {}),
        limit: 100,
        offset,
      };
      // 方法引用必须以 access 为接收者调用（byBindFn.call(access, …)）：裸调用丢 this，
      // InProcess 适配的 this.service 会变 undefined（QA-06 端到端回归）。
      const raw = bindRef !== undefined && typeof byBindFn === 'function'
        ? await byBindFn.call(access, this.toKnowledgePrincipal(principal), { ...input, ...bindRef.ref })
        : await access.readPinned(this.toKnowledgePrincipal(principal), input);
      const frame = raw as { items?: unknown; nextOffset?: unknown } | null | undefined;
      if (!frame || typeof frame !== 'object' || !Array.isArray(frame.items)) {
        throw new PlatformError('KNOWLEDGE_EXCERPTS_READ_INVALID', `${record.runId}: readPinned items`);
      }
      items.push(...frame.items);
      const next = frame.nextOffset;
      if (frame.items.length === 0 || next === null || next === undefined) break;
      if (typeof next !== 'number' || next <= offset || next > 10_000) break;
      offset = next;
    }
    return items;
  }
  /** Supervisor-only: launch the worker and bind its launchId/fencing token. Dispatch resolves
   *  the executor by THIS run's exact runtime bundle (never the app's default release), so a
   *  queued run always drains on the artifact it was admitted under. */
  async dispatchRun(
    runId: string,
    expectedRevision: number,
    principal: Principal,
    domain: ExecutionDomain = 'managed',
  ): Promise<RunRecord> {
    this.policy.authorize(principal, 'run.dispatch');
    let record = this.runs.get(runId);
    // RUN-07：派发前先判执行域归属。缺省 managed（控制面自己的派发）；原生会话域不得派发受管
    // Run，受管 Run 也不得由非受管域认领。越界在取凭据、占派发槽、spawn 之前拒绝，Run 保持 QUEUED。
    try {
      assertDomainDispatch(record, domain);
    } catch (error) {
      this.store.audit(principal.actorId, RUN_EXECUTION_DOMAIN_VIOLATION, runId, {
        domain,
        runDomain: domainOfRun(record),
        state: record.snapshot.state,
        requestKind: 'dispatch',
      });
      throw error;
    }
    if (this.emergencyBans.blocked(record.appId, record.appVersion, 'dispatch')) {
      this.store.audit(principal.actorId, 'RELEASE_EMERGENCY_BAN_BLOCKED', runId, {
        appId: record.appId, appVersion: record.appVersion, requestKind: 'dispatch',
      });
      throw new PlatformError('APP_RELEASE_BANNED', `${record.appId}@${record.appVersion}`);
    }
    if (record.snapshot.revision !== expectedRevision) throw new PlatformError('RUN_REVISION_STALE');
    // A cancelled run keeps its historical reason; the state gate below handles the rest.
    if (record.snapshot.cancelRequested) throw new PlatformError('RUN_CANCEL_REQUESTED');
    // DP07: a dispatch is legal only from QUEUED. This check runs before any spawn, so a second
    // dispatcher cannot start a worker for a run that already has a bound launch.
    if (record.snapshot.state !== 'QUEUED') {
      throw new PlatformError('RUN_DISPATCH_STATE_INVALID', record.snapshot.state);
    }
    // R10：认领前复核恢复栅栏。派发消息自带签发代次；旧代次或非 SERVING 阶段一律不认领——
    // Run 保持 QUEUED、不占派发槽、不写 attempt，只留一条拒绝审计。
    const dispatchEpochRow = this.store.db
      .prepare('SELECT recovery_epoch FROM outbox_messages WHERE run_id=? ORDER BY created_at DESC LIMIT 1')
      .get(runId) as { recovery_epoch?: unknown } | undefined;
    const dispatchEpoch = Number(dispatchEpochRow?.recovery_epoch ?? 0);
    const claimVerdict = recoveryPermitVerdict(this.store.recoveryFenceRead(), dispatchEpoch, 'claim');
    if (claimVerdict !== 'ALLOW') {
      this.store.audit(principal.actorId, 'RUN_DISPATCH_FENCE_REJECTED', runId, {
        verdict: claimVerdict,
        itemEpoch: dispatchEpoch,
        state: record.snapshot.state,
      });
      throw new PlatformError('RUN_DISPATCH_FENCE_REJECTED', claimVerdict);
    }
    const app = this.registry.get(record.appId, record.appVersion);
    if (app.state !== 'ACTIVE')
      throw new PlatformError('APP_RELEASE_NOT_ACTIVE', `${record.appId}@${record.appVersion}`);
    // PLT-01：派发前复核 Run 冻结的 Work 基线——投影缺失、摘要不符或内容不符一律拒绝派发，
    // 不回落角色自报、也不拿库内最新基线顶替；无基线引用的 Run 不受此检查（保持旧行为）。
    this.assertWorkBaselineDispatchable(record, principal);
    // D14：派发前补当前项目成员/数据授权复核（异常即拒绝），先于装配、绑定复核与派发槽。
    this.recheckDispatchAuthorization(record, principal);
    // D14：按计划闭包装配；摘要不符/闭包冲突在这里失败，Run 保持 QUEUED，不占派发槽。
    const { assembly, executor, executorKey } = this.resolveExecutor(app);
    if (!executor) throw new PlatformError('EXECUTOR_UNAVAILABLE', app.plan.runtimeBundleDigest);
    // 待决决定包：该 Run 有未决包时派发前就停住，等人工裁决后由放行依据放行。
    const pendingPackage = this.pendingPackageOf(runId);
    if (pendingPackage !== null) throw pendingDecisionError(RUN_DECISION_PENDING, pendingPackage);
    // 抽检挂起中的 Run 不派发：挂起解除前由调度反复推迟，不消耗重试预算。
    if (spotCheckHoldFindActive(this.store.db, 'RUN', runId).length > 0) {
      throw new PlatformError(SPOT_CHECK_HOLD_REASON, runId);
    }
    // 全局停止激活期间禁止新派发：消息记死信（原因码逐字为 GLOBAL_STOP_DISPATCH_BLOCKED，
    // 解除时按它重新武装），Run 留 QUEUED，不向上抛。
    try {
      assertDispatchAllowed(createGlobalStopPorts(this.store));
    } catch (error) {
      if (codeOfError(error) !== GLOBAL_STOP_DISPATCH_BLOCKED) throw error;
      this.deadLetterForGlobalStop(record, principal);
      return record;
    }
    // D14：(a) 过期先自动重绑（幂等键按派发尝试序号），重绑失败才按原复核路径抛 EXPIRED。
    record = (await this.refreshKnowledgeBeforeDispatch(record, app, principal)).record;
    if (this.productionHealthMaxAgeMs !== undefined) {
      this.requireApproval(app);
      // 旧队列中的空快照同样不得进入真实模型执行器或签发启动凭据。
      if (executor.requiresModelSnapshot) workerModelSnapshot(record.model, record.model, true);
    }
    if (record.model) {
      const catalog = this.store.modelCatalogGet();
      if (!catalog) throw new PlatformError('MODEL_CATALOG_UNAVAILABLE');
      if (catalog.runtimeBundleDigest !== record.model.runtimeBundleDigest) {
        throw new PlatformError('MODEL_CATALOG_RUNTIME_MISMATCH');
      }
      // Revalidate availability, never silently refresh the frozen route/options.
      retrySnapshot(catalog, record.model);
      if (this.productionHealthMaxAgeMs !== undefined && catalog.catalogDigest !== record.model.catalogDigest) {
        throw new PlatformError('MODEL_ROUTE_CHANGED', record.model.selectionId);
      }
      this.requireModelApprovalFor(record.model.selectionId, catalog);
      this.requireHealthy(requireAvailableEntry(catalog, record.model.selectionId), catalog);
    }
    // 已激活临床经验摘要：按固定绑定快照预取并写入派发视图（失败降级不阻断；OFF 臂跳过）。
    record = await this.attachKnowledgeExcerpts(record, principal);
    const inputs = this.runs.allInputs(runId);
    // Persist the launch intent BEFORE spawning so a crash between spawn and binding is reconcilable.
    const launchId = `worker-${runId}-${randomUUID()}`;
    const fencingToken = record.snapshot.fencingToken + 1;
    // ISO-03：worker 拉起前按 Run 与角色签发短期凭据。签发失败即停止派发，Run 保持 QUEUED；
    // 证据只落引用（不含签名/明文），执行侧凭 credentialId 向接线层校验。
    const credentialRef = issueDispatchCredential(deriveDispatchCredentialInput({
      run: record,
      app,
      principal,
      launchId,
      fencingToken,
      leaseEpoch: fencingToken,
      now: new Date().toISOString(),
    }));
    this.store.audit(principal.actorId, 'RUN_ROLE_CREDENTIAL_ISSUED', runId, { ...credentialRef });
    // DP07: a run has one dispatch slot. Two scheduler turns or control processes that both saw
    // QUEUED cannot both spawn; the loser is refused before any process exists.
    if (!this.store.dispatchClaimAcquire(runId, launchId, fencingToken, new Date().toISOString(), DISPATCH_CLAIM_TTL_MS)) {
      throw new PlatformError('RUN_DISPATCH_IN_PROGRESS', runId);
    }
    let claimHeld = true;
    const releaseClaim = () => {
      if (!claimHeld) return;
      claimHeld = false;
      this.store.dispatchClaimRelease(runId, launchId);
    };
    try {
      try {
        this.store.transaction(() => {
          // 自治档位决策门：派发前最后判定；人工批准事实=主体是操作者，或创建审计的依据含
          // HUMAN_APPROVED（操作者创建的 Run）。拒绝即派发事务回滚，claim 在 finally 释放。
          const createdDecision = this.store.decisionAuditLatestForRun(runId, 'run.create');
          runDecisionGate({
            action: 'run.dispatch',
            appId: record.appId,
            scenarioId: runScenarioOf(record)?.id ?? 'default',
            principal,
            humanApproved: principal.kind === 'operator' ||
              auditBasisCodes(createdDecision?.basis ?? '').includes('HUMAN_APPROVED'),
            independentEvidence: false,
            runId,
            ...(record.workId !== null ? { workId: record.workId } : {}),
            switches: this.decisionSwitches,
            now: new Date().toISOString(),
          }, this.decisionGatePorts());
          // A01-W1b：存量已认领 QUEUED 步骤的派发前闸（直接/队列/outbox 三入口共此事务）。
          // 无真实认领（formation_attempt 行）的普通任务与队形伪 context 零额外查询直接放行；
          // 有真实认领的在事务内以 formationGet(lockSteps=true) 取步骤行锁复核真实快照：
          // 认领已结算（过期归属）、缺图、缺步或步骤活动认领不属于本 Run 一律不可误放；
          // 按真实 step.kind/dependsOn 谓词判上游主责（lead）未 DONE 即以可区分内部原因
          // RUN_FORMATION_LEAD_PENDING 暂缓——事务回滚，Run 仍 QUEUED，不建派发 attempt、
          // 不重派/不清除既有 Run；主责 DONE 后下一次泵/拍自然放行（与 launchReadySteps 同口径）。
          const formationClaim = this.store.formationAttemptByRun(runId);
          // A01-W1b r2：真正等待与异常认领分开（有限稳定原因码）。已结算/缺图/缺步或错绑不再
          // 静默误当主责未完成——RUN_FORMATION_LEAD_PENDING 只留给真实上游主责未 DONE 等待；
          // 异常保持不放行、park 围栏退款延期、不进自动处置。冻结身份与认领不一致一律拒绝。
          // QA01：泵建 Run 后认领失败留下的无 attempt 孤儿——冻结队形身份在而无有效认领，
          // 禁止派发；真实认领补齐后下一拍自然放行；存量 Run 不删除、不取消、不重派。
          const frozenIdentity = PlatformControlService.frozenFormationIdentityOf(record);
          if (formationClaim) {
            if (formationClaim.outcome !== null || formationClaim.settledAt !== null) {
              throw new PlatformError('RUN_FORMATION_CLAIM_SETTLED', runId);
            }
            const formation = this.store.formationGet(formationClaim.formationId, { lockSteps: true });
            if (!formation) throw new PlatformError('RUN_FORMATION_GRAPH_MISSING', runId);
            const claimedStep = formation.steps.find((step) => step.stepId === formationClaim.stepId);
            if (!claimedStep || claimedStep.activeRunId !== runId) {
              throw new PlatformError('RUN_FORMATION_CLAIM_BINDING_MISMATCH', runId);
            }
            if (frozenIdentity !== undefined &&
                (frozenIdentity.formationId !== formationClaim.formationId ||
                 frozenIdentity.stepId !== formationClaim.stepId ||
                 frozenIdentity.attempt !== formationClaim.attempt)) {
              throw new PlatformError('RUN_FORMATION_CLAIM_BINDING_MISMATCH', runId);
            }
            if (hasIncompleteLeadUpstream(formation.steps, formationClaim.stepId)) {
              throw new PlatformError('RUN_FORMATION_LEAD_PENDING', runId);
            }
          } else if (frozenIdentity !== undefined) {
            throw new PlatformError('RUN_FORMATION_CLAIM_MISSING', runId);
          }
          this.runs.apply(runId, { type: 'dispatch', launchId, fencingToken }, record.snapshot.revision, whichService(principal));
          this.store.attemptInsert({
            launchId, runId, fencingToken, state: 'STARTING', executorKey,
            startedAt: new Date().toISOString(),
            leaseOwner: principal.actorId,
            leaseExpiresAt: new Date(Date.now() + LAUNCH_LEASE_TTL_MS).toISOString(),
          });
          // B02：spawn permit 与 launch intent 同事务登记；GRANTED=从未允许任何进程启动。
          this.store.spawnPermitGrant({
            permitId: launchId,
            runId,
            launchId,
            fencingToken,
            grantedAt: new Date().toISOString(),
          });
          this.runs.markDispatchedThrough(runId, inputs.at(-1)?.sequence ?? 0);
        });
      } catch (error) {
        // 门因缺人工批准拒绝：事务已回滚（Run 仍 QUEUED、无 attempt），在事务外幂等开包，
        // 再以 RUN_DECISION_PENDING 停住本次派发，等裁决后由放行依据放行。
        const packageId = this.openPackageOnRejection(error, {
          runId,
          workId: record.workId,
          scenarioId: runScenarioOf(record)?.id ?? 'default',
          action: 'run.dispatch',
          subject: `派发 Run 需人工批准：${record.appId}`,
        }, principal);
        if (packageId === null) throw error;
        throw pendingDecisionError(RUN_DECISION_PENDING, packageId);
      }
      // D14：装配结果写进本次 launch 证据——attempt.detail 供运行期查看，审计台账供事后核对。
      // attempt.detail 会被终态原因覆盖，台账是持久证据。
      const executorDigest = executorKey.startsWith('digest:') ? executorKey.slice(7) : app.plan.runtimeBundleDigest;
      if (assembly) {
        const evidence = {
          planDigest: app.plan.planDigest,
          runtimeBundleDigest: app.plan.runtimeBundleDigest,
          closureDigest: assembly.closureDigest,
          executorDigest,
          bundles: assembly.bundles,
          plugins: assembly.plugins.map((plugin) => ({
            pluginId: plugin.pluginId,
            pluginVersion: plugin.pluginVersion,
            artifactDigest: plugin.artifactDigest,
            packageName: plugin.packageName,
            bundles: plugin.bundles,
          })),
        };
        this.store.attemptUpdate(launchId, 'STARTING', `WORKER_ASSEMBLY ${JSON.stringify(evidence)}`.slice(0, 4000));
        this.store.audit(principal.actorId, 'RUN_WORKER_ASSEMBLED', runId, { launchId, ...evidence });
      } else {
        this.store.audit(principal.actorId, 'RUN_WORKER_ASSEMBLY_NOT_CONFIGURED', runId, {
          launchId,
          planDigest: app.plan.planDigest,
          runtimeBundleDigest: app.plan.runtimeBundleDigest,
          executorDigest,
        });
      }
      metrics.counter('platform_run_dispatch_started', { appId: record.appId });
      // B02：spawn 前必须原子消费持久许可。撤销/过期/并发取消意味着任何进程都不允许启动；
      // 这里失败时绝不调用执行器，并按证据把 Run 落为 CANCELLED（已取消）或 FAILED（许可非法）。
      if (!this.store.spawnPermitConsume(launchId, new Date().toISOString())) {
        const latest = this.runs.get(runId);
        const permit = this.store.spawnPermit(launchId);
        this.store.audit(principal.actorId, 'RUN_SPAWN_PERMIT_NOT_CONSUMED', runId, {
          launchId,
          permitState: permit?.state ?? 'MISSING',
          cancelRequested: latest.snapshot.cancelRequested,
          spawnAttempted: false,
        });
        try {
          if (latest.snapshot.cancelRequested) {
            this.runs.apply(runId, { type: 'cancel-settled' }, latest.snapshot.revision, whichService(principal));
            this.store.attemptUpdate(launchId, 'CANCELLED', 'SPAWN_PERMIT_REVOKED');
          } else {
            this.runs.apply(runId, { type: 'fail', reason: 'RUN_SPAWN_PERMIT_REVOKED' }, latest.snapshot.revision, whichService(principal));
            this.store.attemptUpdate(launchId, 'FAILED', 'RUN_SPAWN_PERMIT_REVOKED');
          }
        } catch {
          // A concurrent transition owns the run; the permit ledger still proves no spawn happened.
        }
        throw new PlatformError('RUN_SPAWN_PERMIT_REVOKED', permit?.state ?? 'MISSING');
      }
      let launch;
      try {
        launch = await executor.dispatch({
          run: record,
          plan: app.plan,
          inputs,
          model: record.model,
          launchId,
          fencingToken,
          onUserQuestion: (request, context) =>
            this.awaitQuestion(runId, request, context, { launchId, fencingToken }),
          onStarted: () => this.markStarted(runId, launchId, fencingToken),
          onActivity: (activity) => this.recordActivity(runId, activity, { launchId, fencingToken }),
        });
      } catch (error) {
        const latest = this.runs.get(runId);
        // A refusal that PROVES nothing started is settled as a diagnostic terminal outcome: no
        // process exists, so there is no uncertain launch to keep open, and the run is never
        // re-dispatched automatically (the durable queue entry is cancelled with the terminal state).
        if (isWorkerNotStarted(error) && latest.snapshot.launchId === launchId &&
            ['STARTING', 'RUNNING'].includes(latest.snapshot.state)) {
          const code = error instanceof PlatformError ? error.code : 'WORKER_LAUNCH_REFUSED';
          const detail = error instanceof Error ? error.message.slice(0, 1000) : '';
          // A proven-not-started refusal leaves a durable ABORTED permit: the consumed permission
          // exists, but no process does — restart reconciliation must not treat this as uncertain.
          this.store.spawnPermitAbort(launchId, new Date().toISOString(), code);
          if (latest.snapshot.cancelRequested) {
            this.runs.apply(runId, { type: 'cancel-settled' }, latest.snapshot.revision, whichService(principal));
            this.store.audit(principal.actorId, 'RUN_LAUNCH_REFUSED_NOT_STARTED', runId, {
              launchId, code, cancelled: true, autoRedispatch: false,
            });
          } else {
            const reason = `WORKER_LAUNCH_NOT_STARTED:${code}${detail ? `:${detail}` : ''}`.slice(0, 2000);
            this.runs.apply(runId, { type: 'fail', reason }, latest.snapshot.revision, whichService(principal));
            this.store.audit(principal.actorId, 'RUN_LAUNCH_REFUSED_NOT_STARTED', runId, {
              launchId, code, reason, autoRedispatch: false,
            });
          }
          this.store.attemptClearLease(launchId);
          metrics.counter('platform_run_dispatch_refused_not_started', { code });
          throw error;
        }
        // An uncertain launch keeps its conservative UNKNOWN, but the reason must stay diagnosable:
        // the execution-domain supervisor reports its phase/Win32 code on stderr, and a bare
        // `DISPATCH_RESPONSE_UNCONFIRMED` hides whether the target ever started (field D-002).
        const unconfirmed = `DISPATCH_RESPONSE_UNCONFIRMED${
          error instanceof Error && error.message ? `:${error.message.slice(0, 1000)}` : ''}`.slice(0, 2000);
        if (latest.snapshot.launchId === launchId && ['STARTING', 'RUNNING'].includes(latest.snapshot.state)) {
          logger.warn('run_unknown_source', { source: 'dispatch_unconfirmed', runId, launchId, reason: unconfirmed });
          this.runs.apply(runId, { type: 'unknown', reason: unconfirmed }, latest.snapshot.revision, whichService(principal));
        }
        this.store.attemptUpdate(launchId, 'UNKNOWN', unconfirmed.slice(0, 1000));
        this.store.attemptClearLease(launchId);
        metrics.counter('platform_run_dispatch_failed', {
          code: error instanceof PlatformError || error instanceof RunError ? error.code : 'UNKNOWN',
        });
        throw error;
      }
      if (launch.process) this.store.attemptSetProcess(launchId, launch.process);
      if (launch.launchId !== launchId || launch.fencingToken !== fencingToken) {
        await executor.cancel(launch.launchId).catch(() => false);
        const latest = this.runs.get(runId);
        if (['STARTING', 'RUNNING'].includes(latest.snapshot.state)) {
          logger.warn('run_unknown_source', { source: 'binding_mismatch', runId, launchId, fencingToken });
          this.runs.apply(runId, { type: 'unknown', reason: 'DISPATCH_BINDING_MISMATCH' }, latest.snapshot.revision, whichService(principal));
        }
        this.store.attemptUpdate(launchId, 'UNKNOWN', 'DISPATCH_BINDING_MISMATCH');
        throw new PlatformError('DISPATCH_BINDING_MISMATCH');
      }
      const bound = this.runs.get(runId);
      if (bound.snapshot.cancelRequested) await executor.cancel(launchId).catch(() => false);
      // The run is bound to one launch; the state check above now enforces uniqueness.
      releaseClaim();
      // Record the exact input prefix this dispatch carried; consumption evidence is scoped to it.
      this.runs.markDispatchedThrough(runId, inputs.at(-1)?.sequence ?? 0);
      if (launch.outcome) {
        void this.observeOutcome(runId, launch.launchId, launch.fencingToken, launch.outcome).catch((error: unknown) => {
          if (this.closed) return;
          this.store.audit('service:platform-control', 'RUN_OUTCOME_OBSERVER_FAILED', runId, {
            error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
          });
        });
      }
      return bound;
    } finally {
      releaseClaim();
    }
  }
  /** A01-W1b r2：队形认领异常的有限原因码（稳定常量）。与 RUN_FORMATION_LEAD_PENDING
   *  （真正等待：上游主责未 DONE）严格区分：已结算 / 缺图 / 错绑 / 冻结身份无认领，
   *  不得再静默误当主责未完成；异常保持不放行、park 围栏退款延期、不进自动处置。 */
  static readonly FORMATION_CLAIM_EXCEPTION_CODES: readonly string[] = [
    'RUN_FORMATION_CLAIM_SETTLED',
    'RUN_FORMATION_GRAPH_MISSING',
    'RUN_FORMATION_CLAIM_BINDING_MISMATCH',
    'RUN_FORMATION_CLAIM_MISSING',
  ];
  /** 用途：判定派发错误码是否队形认领异常。参数：code 为派发错误码。返回：是否异常认领码。 */
  static isFormationClaimException(code: string): boolean {
    return PlatformControlService.FORMATION_CLAIM_EXCEPTION_CODES.includes(code);
  }
  /** 用途：取 Run 记录体上冻结的队形步骤身份；没有或形状不符返回 undefined，不猜测。
   *  与 formation-service.ts 的 formationIdentityOf 同语义：普通 Run 无 context.formation，
   *  队形伪 context（formationHint）不是身份。参数：record 为运行记录。返回：身份或 undefined。 */
  private static frozenFormationIdentityOf(
    record: RunRecord,
  ): { formationId: string; planId: string; stepId: string; roleId: string; attempt: number } | undefined {
    const context = record.context as
      | (RunRecord['context'] & { formation?: { formationId: string; planId: string; stepId: string; roleId: string; attempt: number } })
      | undefined;
    const identity = context?.formation;
    if (identity === undefined || typeof identity !== 'object') return undefined;
    const { formationId, stepId, attempt } = identity;
    if (typeof formationId !== 'string' || typeof stepId !== 'string' || typeof attempt !== 'number') return undefined;
    return identity;
  }

  /** Supervisor-only: one bounded scheduling turn over queued runs. Failures leave the run queued. */
  async dispatchQueued(limit: number, principal: Principal): Promise<RunRecord[]> {
    this.policy.authorize(principal, 'run.dispatch');
    if (!this.executor && this.executorsByDigest.size === 0) throw new PlatformError('EXECUTOR_NOT_CONFIGURED');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new PlatformError('RUN_BATCH_INVALID');
    const queued = this.store
      .queuedRuns(100)
      .filter((run) => !run.snapshot.cancelRequested)
      .slice(0, limit);
    const dispatched: RunRecord[] = [];
    for (const run of queued) {
      try {
        dispatched.push(await this.dispatchRun(run.runId, run.snapshot.revision, principal));
      } catch (error) {
        // A01-W1b：主责未完成的暂缓是系统自行决定的推迟（Run 仍 QUEUED，等队形泵放行）：
        // 只记指标，不每拍刷 RUN_DISPATCH_DEFERRED 重复审计；队形认领异常按原因计指标、
        // 同样不刷审计；其余错误照旧留审计，不吞。
        if (error instanceof PlatformError && error.code === 'RUN_FORMATION_LEAD_PENDING') {
          metrics.counter('platform_run_dispatch_deferred_formation_lead');
          continue;
        }
        if (error instanceof PlatformError && PlatformControlService.isFormationClaimException(error.code)) {
          metrics.counter('platform_run_dispatch_deferred_formation_claim', { reason: error.code });
          continue;
        }
        this.store.audit(principal.actorId, 'RUN_DISPATCH_DEFERRED', run.runId, {
          error: error instanceof Error ? error.message.slice(0, 2000) : 'UNKNOWN',
        });
      }
    }
    return dispatched;
  }
  /**
   * Reconcile launches whose supervision lease expired. An expired lease means nobody currently
   * proves the worker is alive; the run becomes UNKNOWN (never FAILED, never restarted blindly).
   * A deployment that later proves exit may reconcile the UNKNOWN and retry as a new run.
   */
  reconcileExpiredLaunches(principal: Principal, now = new Date()): { reconciled: number } {
    this.policy.authorize(principal, 'run.fail');
    let reconciled = 0;
    for (const attempt of this.store.expiredAttempts(now.toISOString())) {
      let run: RunRecord;
      try {
        run = this.runs.get(attempt.runId);
      } catch {
        this.store.attemptUpdate(attempt.launchId, 'UNKNOWN', 'RUN_NOT_FOUND');
        this.store.attemptClearLease(attempt.launchId);
        continue;
      }
      if (run.snapshot.state !== 'STARTING' && run.snapshot.state !== 'RUNNING') continue;
      if (run.snapshot.launchId !== attempt.launchId) continue;
      const permit = this.store.spawnPermit(attempt.launchId);
      // GRANTED/ABORTED = 许可从未被消费（或执行器证明未启动）：没有任何进程存在。
      // 这比 UNKNOWN 更精确：按是否取消落 CANCELLED/FAILED，绝不自动重派。
      if (permit?.state === 'GRANTED' || permit?.state === 'ABORTED') {
        try {
          // GRANTED → EXPIRED（从未消费）；ABORTED 保持，二者都证明没有进程。
          this.store.spawnPermitExpire(attempt.launchId, now.toISOString(), 'LEASE_EXPIRED_BEFORE_SPAWN');
          if (run.snapshot.cancelRequested) {
            this.runs.apply(run.runId, { type: 'cancel-settled' }, run.snapshot.revision, principal.actorId);
            this.store.attemptUpdate(attempt.launchId, 'CANCELLED', 'SPAWN_NEVER_CONSUMED');
          } else {
            this.runs.apply(
              run.runId,
              { type: 'fail', reason: 'WORKER_LAUNCH_NOT_STARTED' },
              run.snapshot.revision,
              principal.actorId,
            );
            this.store.attemptUpdate(attempt.launchId, 'FAILED', 'SPAWN_NEVER_CONSUMED');
          }
          this.store.audit(principal.actorId, 'RUN_SPAWN_NEVER_CONSUMED', run.runId, {
            reason: 'LAUNCH_LEASE_EXPIRED',
            launchId: attempt.launchId,
            permitState: permit.state,
            previousState: run.snapshot.state,
            outcome: run.snapshot.cancelRequested ? 'CANCELLED' : 'FAILED',
            autoRestart: false,
          });
          this.recordAutoDispositionFor(principal, {
            code: 'RUN_SPAWN_NEVER_CONSUMED',
            outcome: run.snapshot.cancelRequested ? 'APPLIED' : 'FAILED',
            objectId: run.runId,
            basis: ['LAUNCH_LEASE_EXPIRED', `PERMIT:${permit.state}`],
            evidenceRefs: [`run:${run.runId}/spawn-permit`],
          });
          reconciled++;
        } catch {
          // A concurrent transition owns the run; leave it for its supervisor.
        } finally {
          this.store.attemptClearLease(attempt.launchId);
        }
        continue;
      }
      // A2：child 域优先读监督器控制文件（重启后无 OS 句柄也能对账）。
      const domainEvidence = attempt.processMode === 'child-process' && attempt.domainControlPath
        ? readDomainEvidenceSync(attempt.domainControlPath)
        : undefined;
      if (domainEvidence?.drainedProven) {
        try {
          if (run.snapshot.cancelRequested) {
            this.runs.apply(run.runId, { type: 'cancel-settled' }, run.snapshot.revision, principal.actorId);
            this.store.attemptUpdate(attempt.launchId, 'CANCELLED', 'DOMAIN_DRAINED_AFTER_RESTART');
          } else {
            this.runs.apply(
              run.runId,
              { type: 'fail', reason: 'WORKER_RESULT_LOST_BY_RESTART' },
              run.snapshot.revision,
              principal.actorId,
            );
            this.store.attemptUpdate(attempt.launchId, 'FAILED', 'DOMAIN_DRAINED_AFTER_RESTART');
          }
          this.store.audit(principal.actorId, 'RUN_DOMAIN_DRAINED_AFTER_RESTART', run.runId, {
            reason: 'LAUNCH_LEASE_EXPIRED',
            launchId: attempt.launchId,
            drainedExitCode: domainEvidence.drained?.exitCode ?? null,
            previousState: run.snapshot.state,
            outcome: run.snapshot.cancelRequested ? 'CANCELLED' : 'FAILED',
            autoRestart: false,
          });
          reconciled++;
        } catch {
          // A concurrent transition owns the run; leave it for its supervisor.
        } finally {
          this.store.attemptClearLease(attempt.launchId);
        }
        continue;
      }
      if (domainEvidence?.aliveLikely) {
        try {
          this.store.audit(principal.actorId, 'RUN_DOMAIN_ALIVE_AFTER_RESTART', run.runId, {
            reason: 'LAUNCH_LEASE_EXPIRED',
            launchId: attempt.launchId,
            targetPid: domainEvidence.started?.pid ?? null,
            supervisorPid: domainEvidence.started?.supervisorPid ?? null,
            activeProcesses: domainEvidence.latestAccounting?.activeProcesses ?? null,
            autoRestart: false,
          });
        } catch {
          // Audit-only evidence path.
        }
        continue;
      }
      try {
        logger.warn('run_unknown_source', { source: 'launch_lease_expired', runId: run.runId, launchId: run.snapshot.launchId ?? null });
        this.runs.apply(
          run.runId,
          { type: 'unknown', reason: 'LAUNCH_LEASE_EXPIRED' },
          run.snapshot.revision,
          principal.actorId,
        );
        this.store.attemptUpdateOpenByRun(run.runId, 'UNKNOWN', 'LAUNCH_LEASE_EXPIRED');
        // D20：对账动作留审计（主体/对象/原因）；UNKNOWN 保留，不自动转 FAILED/SUCCEEDED。
        this.store.audit(principal.actorId, 'RUN_EXPIRED_LAUNCH_RECONCILED', run.runId, {
          reason: 'LAUNCH_LEASE_EXPIRED',
          launchId: attempt.launchId,
          previousState: run.snapshot.state,
          outcome: 'UNKNOWN',
          autoRestart: false,
        });
        this.recordAutoDispositionFor(principal, {
          code: 'RUN_EXPIRED_LAUNCH_RECONCILED',
          outcome: 'APPLIED',
          objectId: run.runId,
          basis: ['LAUNCH_LEASE_EXPIRED', 'OUTCOME_UNKNOWN'],
          evidenceRefs: [`run:${run.runId}/launch-lease`],
        });
        reconciled++;
        metrics.counter('platform_launch_lease_expired');
        this.log.warn('launch.lease_expired', { runId: run.runId, launchId: attempt.launchId });
      } catch {
        // A concurrent transition owns the run; leave it for its supervisor.
      } finally {
        this.store.attemptClearLease(attempt.launchId);
      }
    }
    return { reconciled };
  }
  /** Startup reconciliation: active runs from a previous control process have unknown worker state.
   *  Fail them rather than reporting success; a deployment that proves the worker is gone may retry as a new run. */
  reconcileOrphans(principal: Principal): { failed: number } {
    this.policy.authorize(principal, 'run.fail');
    const all: RunRecord[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = this.runs.list(undefined, offset, 100);
      all.push(...page.items);
      if (page.items.length < 100) break;
    }
    let failed = 0;
    for (const run of all) {
      if (run.snapshot.state !== 'STARTING' && run.snapshot.state !== 'RUNNING') continue;
      const permit = run.snapshot.launchId ? this.store.spawnPermit(run.snapshot.launchId) : undefined;
      // 重启对账：未消费许可证明重启前没有进程被允许启动，按证据落 CANCELLED/FAILED；
      // 已消费/无记录的旧运行仍保持 UNKNOWN（可能真有进程存在）。绝不自动重派。
      if (permit?.state === 'GRANTED' || permit?.state === 'ABORTED') {
        try {
          // GRANTED → EXPIRED（从未消费）；ABORTED 保持，二者都证明没有进程。
          this.store.spawnPermitExpire(permit.launchId, new Date().toISOString(), 'HOST_RESTARTED_BEFORE_SPAWN');
          if (run.snapshot.cancelRequested) {
            this.runs.apply(run.runId, { type: 'cancel-settled' }, run.snapshot.revision, principal.actorId);
            this.store.attemptUpdate(permit.launchId, 'CANCELLED', 'SPAWN_NEVER_CONSUMED');
          } else {
            this.runs.apply(
              run.runId,
              { type: 'fail', reason: 'WORKER_LAUNCH_NOT_STARTED' },
              run.snapshot.revision,
              principal.actorId,
            );
            this.store.attemptUpdate(permit.launchId, 'FAILED', 'SPAWN_NEVER_CONSUMED');
          }
          this.store.audit(principal.actorId, 'RUN_SPAWN_NEVER_CONSUMED', run.runId, {
            reason: 'HOST_RESTARTED_RECONCILIATION',
            launchId: permit.launchId,
            permitState: permit.state,
            previousState: run.snapshot.state,
            outcome: run.snapshot.cancelRequested ? 'CANCELLED' : 'FAILED',
            autoRestart: false,
          });
          failed++;
        } catch {
          // A concurrent transition owns the run; leave it for its supervisor.
        }
        continue;
      }
      // A2：已消费许可的 child 域用监督器控制文件（磁盘上的读模型）判断生死：
      // drained → 按证据落终态（退出已证明，业务回执随旧进程丢失）；alive → 保持 RUNNING 并留证；
      // 都不猜、都不自动重派。in-process / 无控制文件的旧运行仍走 UNKNOWN。
      const attempt = run.snapshot.launchId ? this.store.attemptGet(run.snapshot.launchId) : undefined;
      const domainEvidence = attempt?.processMode === 'child-process' && attempt.domainControlPath
        ? readDomainEvidenceSync(attempt.domainControlPath)
        : undefined;
      if (domainEvidence?.drainedProven) {
        try {
          if (run.snapshot.cancelRequested) {
            this.runs.apply(run.runId, { type: 'cancel-settled' }, run.snapshot.revision, principal.actorId);
            this.store.attemptUpdate(attempt!.launchId, 'CANCELLED', 'DOMAIN_DRAINED_AFTER_RESTART');
          } else {
            this.runs.apply(
              run.runId,
              { type: 'fail', reason: 'WORKER_RESULT_LOST_BY_RESTART' },
              run.snapshot.revision,
              principal.actorId,
            );
            this.store.attemptUpdate(attempt!.launchId, 'FAILED', 'DOMAIN_DRAINED_AFTER_RESTART');
          }
          if (run.snapshot.launchId) this.store.attemptClearLease(run.snapshot.launchId);
          this.store.audit(principal.actorId, 'RUN_DOMAIN_DRAINED_AFTER_RESTART', run.runId, {
            reason: 'HOST_RESTARTED_RECONCILIATION',
            launchId: attempt!.launchId,
            drainedExitCode: domainEvidence.drained?.exitCode ?? null,
            previousState: run.snapshot.state,
            outcome: run.snapshot.cancelRequested ? 'CANCELLED' : 'FAILED',
            autoRestart: false,
          });
          this.recordAutoDispositionFor(principal, {
            code: 'RUN_DOMAIN_DRAINED_AFTER_RESTART',
            outcome: run.snapshot.cancelRequested ? 'APPLIED' : 'FAILED',
            objectId: run.runId,
            basis: ['HOST_RESTARTED_RECONCILIATION', 'DOMAIN_DRAINED'],
            evidenceRefs: [`run:${run.runId}/domain-control`],
          });
          failed++;
        } catch {
          // A concurrent transition owns the run; leave it for its supervisor.
        }
        continue;
      }
      if (domainEvidence?.aliveLikely) {
        // 域还活着：UNKNOWN 是错的。保持 RUNNING，把 OS 记账写进审计，租约清掉（重启前进程仍在，
        // 但本进程不持有 stdio；结果回收仍靠监督器记录或操作员接管）。
        try {
          this.store.attemptClearLease(run.snapshot.launchId!);
          this.store.audit(principal.actorId, 'RUN_DOMAIN_ALIVE_AFTER_RESTART', run.runId, {
            reason: 'HOST_RESTARTED_RECONCILIATION',
            launchId: attempt!.launchId,
            targetPid: domainEvidence.started?.pid ?? null,
            supervisorPid: domainEvidence.started?.supervisorPid ?? null,
            activeProcesses: domainEvidence.latestAccounting?.activeProcesses ?? null,
            autoRestart: false,
          });
          this.recordAutoDispositionFor(principal, {
            code: 'RUN_DOMAIN_ALIVE_AFTER_RESTART',
            outcome: 'APPLIED',
            objectId: run.runId,
            basis: ['HOST_RESTARTED_RECONCILIATION', 'DOMAIN_ALIVE'],
            evidenceRefs: [`run:${run.runId}/domain-control`],
          });
        } catch {
          // Audit-only evidence path; never blocks the supervisor's own bookkeeping.
        }
        continue;
      }
      try {
        logger.warn('run_unknown_source', { source: 'host_restarted', runId: run.runId, launchId: run.snapshot.launchId ?? null });
        this.runs.apply(
          run.runId,
          { type: 'unknown', reason: 'HOST_RESTARTED_RECONCILIATION_REQUIRED' },
          run.snapshot.revision,
          principal.actorId,
        );
        this.store.attemptUpdateOpenByRun(run.runId, 'UNKNOWN', 'HOST_RESTARTED_RECONCILIATION_REQUIRED');
        if (run.snapshot.launchId) this.store.attemptClearLease(run.snapshot.launchId);
        // D20 / R1–R3：自动路径只做「置 UNKNOWN + 清租约」并留审计；不重建 Run、不重发输入、
        // 不把 UNKNOWN 改写成 FAILED/SUCCEEDED。重新开展须由操作者确认旧执行停止后手动新建。
        this.store.audit(principal.actorId, 'RUN_ORPHAN_RECONCILED', run.runId, {
          reason: 'HOST_RESTARTED_RECONCILIATION_REQUIRED',
          launchId: run.snapshot.launchId ?? null,
          previousState: run.snapshot.state,
          outcome: 'UNKNOWN',
          autoRestart: false,
          requiresOperatorReconcile: !run.reconciledAt,
        });
        this.recordAutoDispositionFor(principal, {
          code: 'RUN_ORPHAN_RECONCILED',
          outcome: 'APPLIED',
          objectId: run.runId,
          basis: ['HOST_RESTARTED_RECONCILIATION_REQUIRED', 'OUTCOME_UNKNOWN'],
          evidenceRefs: [`run:${run.runId}/orphan-reconcile`],
        });
        failed++;
      } catch {
        // A concurrent transition owns the run; leave it for its supervisor.
      }
    }
    return { failed };
  }
  started(runId: string, expectedRevision: number, principal: Principal): RunRecord {
    return this.supervisorEvent(runId, { type: 'started' }, expectedRevision, principal, 'run.started');
  }
  setBarrier(
    runId: string,
    barrier: RunSnapshot['barrier'],
    expectedRevision: number,
    principal: Principal,
  ): RunRecord {
    return this.supervisorEvent(runId, { type: 'barrier', barrier }, expectedRevision, principal, 'run.barrier');
  }
  finish(runId: string, expectedRevision: number, principal: Principal, exitProven: boolean): RunRecord {
    // supervisor 直连 finish 必须携带 exitProven 证明；缺省 false 会被 runtime 内核拒绝，
    // 防止绕过 observeOutcome 门禁（2026-11-29 收口）。
    return this.supervisorEvent(runId, { type: 'finish', exitProven }, expectedRevision, principal, 'run.finish');
  }
  fail(runId: string, expectedRevision: number, reason: string, principal: Principal): RunRecord {
    return this.supervisorEvent(runId, { type: 'fail', reason }, expectedRevision, principal, 'run.fail');
  }
  status(): ControlStatus {
    const apps = this.registry.list();
    const counts = this.store.runCounts();
    const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
    const approvals = this.store.approvalList();
    return {
      apps: {
        active: apps.filter((app) => app.state === 'ACTIVE').length,
        revoked: apps.filter((app) => app.state === 'REVOKED').length,
      },
      runs: {
        total,
        queued: counts.QUEUED ?? 0,
        running: (counts.STARTING ?? 0) + (counts.RUNNING ?? 0),
        terminal:
          (counts.SUCCEEDED ?? 0) +
          (counts.FAILED ?? 0) +
          (counts.CANCELLED ?? 0) +
          (counts.UNKNOWN ?? 0),
      },
      executor:
        this.executor?.kind ??
        (this.executorsByDigest.size > 0 ? `${this.executorsByDigest.size} bundle executor(s)` : 'not-configured'),
      artifacts: this.store.artifactCount(),
      auditEntries: this.store.auditList(0, 1).total,
      outbox: this.store.outboxCounts(),
      approvals: {
        active: approvals.filter((approval) => approval.state === 'ACTIVE').length,
        revoked: approvals.filter((approval) => approval.state === 'REVOKED').length,
      },
    };
  }
  private backupSnapshot?: Promise<StorageSnapshot>;
  private verifiedStorage?: StorageSnapshot;

  /** 每个服务实例至多核验一次运维固定的备份，展示核验时点，轮换后需重载。 */
  async verifiedStorageFacts(principal: Principal) {
    this.policy.authorize(principal, 'metrics.read');
    this.backupSnapshot ??= loadStorageSnapshot(this.store.location);
    this.verifiedStorage = await this.backupSnapshot;
    return this.storageFacts(principal);
  }

  storageFacts(principal: Principal) {
    this.policy.authorize(principal, 'metrics.read');
    return {
      controlStorePath: this.store.location,
      ...structuredClone(this.verifiedStorage ?? unknownStorage()),
      recoveryRestrictionMarkers: false as const,
    };
  }
  /** Resolve a run's model route from the catalog, in explicit choice > saved preference >
   *  deployment default order. Every step is validated server-side; nothing is silently swapped. */
  private resolveRunModel(
    runtimeBundleDigest: string,
    principal: Principal,
    options: { modelSelectionId?: string; modelOptions?: unknown },
    app?: AppRecord,
  ): ModelConfigSnapshot | null {
    const catalog = this.store.modelCatalogGet();
    let selectionId: string | undefined;
    let source: ModelSelectionSource = 'catalog-default';
    if (options.modelSelectionId !== undefined) {
      if (typeof options.modelSelectionId !== 'string' || !options.modelSelectionId) {
        throw new PlatformError('MODEL_SELECTION_UNKNOWN', String(options.modelSelectionId));
      }
      selectionId = options.modelSelectionId;
      source = 'explicit';
    } else {
      const preference = this.store.modelPreferenceGet(principal.actorId);
      if (preference) {
        selectionId = preference.selectionId;
        source = 'preference';
      } else if (catalog?.defaultSelectionId) {
        selectionId = catalog.defaultSelectionId;
        source = 'catalog-default';
      }
    }
    if (selectionId === undefined) {
      // A deployment with a catalog must not start a run on an unrecorded route.
      if (catalog) throw new PlatformError('MODEL_SELECTION_REQUIRED');
      if (this.productionHealthMaxAgeMs !== undefined &&
          (app ? this.resolveExecutor(app).executor : this.executor)?.requiresModelSnapshot) {
        throw new PlatformError('MODEL_CATALOG_UNAVAILABLE');
      }
      return null;
    }
    if (!catalog) throw new PlatformError('MODEL_CATALOG_UNAVAILABLE');
    if (catalog.runtimeBundleDigest !== runtimeBundleDigest) {
      throw new PlatformError('MODEL_CATALOG_RUNTIME_MISMATCH');
    }
    this.requireModelVisible(principal, selectionId);
    let entry;
    try {
      entry = requireAvailableEntry(catalog, selectionId);
    } catch (error) {
      if (source === 'preference' && error instanceof PlatformError) {
        throw new PlatformError('MODEL_PREFERENCE_UNAVAILABLE', `${error.code}:${selectionId}`);
      }
      throw error;
    }
    this.requireHealthy(entry, catalog);
    // E2-4: when the deployment requires it, the resolved route must carry an ACTIVE approval —
    // whichever way the route was picked. Nothing is silently swapped to an approved model.
    this.requireModelApprovalFor(selectionId, catalog);
    // ENT-04：冻结路由出口前做资产准入。部署声明了区域/允许供应方时，未批准、区域不符、
    // 供应方未获批准或未登记的资产一律拒绝派发；未声明则保持既有行为（默认放行）。
    if (this.assetAdmission) {
      const outcome = assetCatalogAdmit(this.store.db as unknown as PgConnection, {
        assetId: selectionId,
        region: this.assetAdmission.region,
        allowedProviders: this.assetAdmission.allowedProviders,
      });
      if (!outcome.admitted) {
        throw new PlatformError(
          outcome.refusal ?? 'ASSET_NOT_APPROVED',
          `asset ${outcome.assetId} region=${this.assetAdmission.region} ` +
            `providers=${this.assetAdmission.allowedProviders.join(',')}`,
        );
      }
      // I18-02：异地模型路由拒绝——部署声明了区域且目录条目声明了模型处理区域时，二者不同
      // 且请求区域不在获准副本清单即拒绝派发；任一侧未声明则保持既有行为（不猜测区域）。
      const routeVerdict = decideModelRouteResidency({
        entryRegion: entry.region,
        requestRegion: this.assetAdmission.region,
        approvedCopyRegions: this.assetAdmission.allowedModelRegions,
      });
      if (routeVerdict.status === 'deny') {
        throw new PlatformError('MODEL_ROUTE_RESIDENCY_DENIED', routeVerdict.reason ?? selectionId);
      }
    }
    // Run-level options override the catalog entry's declared defaults per key; a run that
    // passes none inherits them wholesale. The catalog stays the only option authority.
    const runOptions = options.modelOptions === undefined || options.modelOptions === null
      ? {}
      : options.modelOptions as Record<string, unknown>;
    const merged = { ...(entry.modelOptions ?? {}), ...runOptions };
    const normalized = normalizeSelectionOptions(entry, merged);
    return snapshotSelection(catalog, entry, normalized, source);
  }
  private configuredModels(runtimeBundleDigest: string): ModelCatalogRecord | null {
    const catalog = this.store.modelCatalogGet();
    return catalog?.runtimeBundleDigest === runtimeBundleDigest ? catalog : null;
  }
  /** Model/environment facts key. v1/v2 plans pin the exact approved bundle, so model facts must
   *  match the plan's recorded digest. v3 plans carry the bundle digest as environment metadata
   *  only: model facts come from the deployment's CURRENT registered catalog, and the resulting
   *  snapshot stamps that same digest so the worker's model gate compares current vs current. */
  private modelRuntimeDigest(app: AppRecord): string {
    if (app.plan.planContractVersion === '3') {
      return this.store.modelCatalogGet()?.runtimeBundleDigest ?? app.plan.runtimeBundleDigest;
    }
    return app.plan.runtimeBundleDigest;
  }
  private availableForApp(app: AppRecord, principal: Principal) {
    const catalog = this.configuredModels(this.modelRuntimeDigest(app));
    return catalog ? {
      catalog,
      entries: catalog.entries.filter((entry) => {
        try {
          this.policy.authorize(principal, 'model.read', { modelSelectionId: entry.selectionId });
          return true;
        } catch (error) {
          if (error instanceof AuthorizationError) return false;
          throw error;
        }
      }),
    } : { catalog: null, entries: [] };
  }
  /** The worker runtime is starting; leave STARTING before any model request finishes. */
  private markStarted(runId: string, launchId: string, fencingToken: number): void {
    if (this.closed) return;
    try {
      const current = this.runs.get(runId);
      if (current.snapshot.state !== 'STARTING' ||
          current.snapshot.launchId !== launchId ||
          current.snapshot.fencingToken !== fencingToken) return;
      this.runs.apply(runId, { type: 'started' }, current.snapshot.revision, 'service:worker');
    } catch (error) {
      this.store.audit('service:platform-control', 'RUN_STARTED_NOT_APPLIED', runId, {
        error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
      });
    }
  }
  /** Live assistant text, deduplicated; the final result still binds to the settled outcome. */
  private recordActivity(
    runId: string,
    activity: NonNullable<RunOutcome['activities']>[number],
    binding?: { launchId: string; fencingToken: number },
  ): void {
    if (this.closed) return;
    try {
      const current = this.runs.get(runId);
      // D20：Run 已绑定 launch/fencing 身份后，只接受当前尝试的写入（R05）。旧尝试的活动
      // 被拒绝并留审计；绑定之前的早期活动属于正在持槽的本次派发，不误拒。
      if (
        binding &&
        current.snapshot.launchId !== undefined &&
        (current.snapshot.launchId !== binding.launchId ||
          current.snapshot.fencingToken !== binding.fencingToken)
      ) {
        this.store.audit('service:platform-control', 'RUN_STALE_ACTIVITY_REJECTED', runId, {
          launchId: binding.launchId,
          fencingToken: binding.fencingToken,
          boundLaunchId: current.snapshot.launchId,
          boundFencingToken: current.snapshot.fencingToken,
        });
        return;
      }
      // Visible model activity is the honest "running" signal, not the dispatch call itself.
      if (current.snapshot.state === 'STARTING') {
        this.runs.apply(runId, { type: 'started' }, current.snapshot.revision, 'service:worker');
      }
    } catch {
      // A stale projection must not drop the activity below.
    }
    const seen = this.conversationActivities.get(runId) ?? [];
    if (seen.some((item) =>
      item.text === activity.text &&
      item.kind === activity.kind &&
      (item.seq === undefined || activity.seq === undefined || item.seq === activity.seq))) return;
    this.conversationActivities.set(runId, [...seen, activity].slice(-200));
    // FAL-03：同一工具同一参数连续重复且无新证据即熔断，把该 Run 判失败。
    // RunActivity 无结构化 tool/argsDigest，只能从 tool-call 的 text/detail 派生；
    // tool-result 不参与（否则 steps 双计），elapsedMs/artifactBytes 控制面拿不到故不传。
    if (activity.kind === 'tool-call') {
      const tracker = this.progressTrackers.get(runId) ?? createRunProgressTracker(defaultNoProgressLimits());
      this.progressTrackers.set(runId, tracker);
      const argsDigest = createHash('sha256').update(activity.detail ?? '').digest('hex');
      const verdict = tracker.observe({ tool: activity.text, argsDigest, observationDigest: argsDigest });
      if (verdict.stop) {
        try {
          const live = this.runs.get(runId);
          if (!['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(live.snapshot.state)) {
            this.runs.apply(
              runId,
              { type: 'fail', reason: `NO_PROGRESS:${verdict.reason ?? 'NO_PROGRESS_IDENTICAL_CALLS'}` },
              live.snapshot.revision,
              'service:worker',
            );
            this.store.audit('service:no-progress', 'RUN_NO_PROGRESS_STOPPED', runId, {
              runId,
              reason: verdict.reason ?? 'NO_PROGRESS_IDENTICAL_CALLS',
              identicalCount: verdict.identicalCount,
              tool: activity.text,
            });
            this.progressTrackers.delete(runId);
          }
        } catch {
          // 并发流转已把 Run 推到终态时忽略，交给既有 observeOutcome 收口。
        }
      }
    }
    // Same dedupe above guards the live feed: a cursor-tagged copy is appended once and pushed to
    // every open stream, so the UI never needs to poll the run to see new activity.
    const cursor = (this.activityCursor.get(runId) ?? 0) + 1;
    this.activityCursor.set(runId, cursor);
    this.activityLog.set(runId, [...(this.activityLog.get(runId) ?? []), { cursor, activity }].slice(-200));
    for (const waiter of this.activityWaiters.get(runId) ?? []) {
      try {
        waiter({ cursor, activity });
      } catch {
        // A broken stream must not stop activity recording for the run.
      }
    }
  }

  /** Replay activities after `after`, then stream new ones. Authorized on subscribe and per push. */
  activityStream(
    runId: string,
    after: number,
    principal: Principal,
    deliver: (entry: { cursor: number; activity: RunActivity }) => void,
  ): () => void {
    this.getRun(runId, principal);
    for (const entry of this.activityLog.get(runId) ?? []) {
      if (entry.cursor > after) deliver(entry);
    }
    const guarded = (entry: { cursor: number; activity: RunActivity }): void => {
      // Re-authorize on every push: a stream must not outlive the caller's right to read the run.
      this.getRun(runId, principal);
      deliver(entry);
    };
    const waiters = this.activityWaiters.get(runId) ?? new Set();
    waiters.add(guarded);
    this.activityWaiters.set(runId, waiters);
    return () => {
      const current = this.activityWaiters.get(runId);
      current?.delete(guarded);
      if (current && current.size === 0) this.activityWaiters.delete(runId);
    };
  }
  private async observeOutcome(runId: string, launchId: string, fencingToken: number, promise: Promise<RunOutcome>): Promise<void> {
    try {
      await this.observeOutcomeInternal(runId, launchId, fencingToken, promise);
    } finally {
      // Any terminal outcome ends the run's right to keep asking questions.
      if (!this.closed) {
        try {
          const record = this.runs.get(runId);
          if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(record.snapshot.state)) {
            this.progressTrackers.delete(runId);
            this.settleInteractions(runId);
            this.captureKnowledge(record);
          }
        } catch {
          // The run was removed; nothing left to settle.
        }
      }
    }
  }
  /** AUT-06：Run 终态学习闭环。计划只含结论码（开个案 / 套件激活候选 / 回执事实 / 对账），
   *  写一条操作审计供检索；战绩账只收完成一类控制面可信结局，不从失败或模型自述推断。
   *  整个过程不激活知识、不改发布指针，异常由调用方吞掉且不影响 Run 终态落库。 */
  private captureTerminalLearning(run: RunRecord): void {
    const state = run.snapshot.state;
    if (state !== 'SUCCEEDED' && state !== 'FAILED' && state !== 'CANCELLED' && state !== 'UNKNOWN') return;
    const inspected = inspectRunScenario(run);
    if (inspected.state === 'INVALID' || (run.knowledge?.scenario && run.knowledge.scenario !== inspected.fact?.id)) {
      this.store.audit('platform-control', 'RUN_ROLE_ATTRIBUTION_PENDING', run.runId, { reason: 'scenario' });
      return;
    }
    const scenarioId = inspected.fact?.id ?? 'default';
    const role = executionRoleOf(run);
    const roleId = role.kind === 'bound' ? role.roleId : undefined;
    const pluginId = run.knowledge?.pluginId;
    const projectId = run.knowledge?.projectId ?? this.runProjectId(run);
    const knowledge = pluginId !== undefined && projectId !== undefined
      ? {
          pluginId,
          projectId,
          ...(run.knowledge?.orgId !== undefined ? { orgId: run.knowledge.orgId } : {}),
          ...(run.knowledge?.region !== undefined ? { region: run.knowledge.region } : {}),
          ...(run.inputDigest ? { inputDigest: run.inputDigest } : {}),
        }
      : undefined;
    const plan = terminalClosurePlanOf({
      runId: run.runId,
      state: state as TerminalRunState,
      ...(knowledge !== undefined ? { knowledge } : {}),
      artifacts: this.store.artifacts(run.runId).map((artifact) => ({ digest: artifact.digest })),
      // 独立验证回执只认已落库的复核决定，不把模型自述当回执。
      verificationReceipt: state === 'SUCCEEDED' && !!this.clinicalReview.approval(run).receipt,
      ...(state === 'UNKNOWN'
        ? {
            unknownRun: {
              runId: run.runId,
              launchId: run.runId,
              cancelRequested: run.snapshot.cancelRequested === true,
              since: run.createdAt,
              expectedRevision: run.snapshot.revision,
            },
          }
        : {}),
    });
    // openCase 是 terminalClosurePlanOf 的「计划开案」结论（应开案的信号种类），不是已开案事实；
    // 实际入队由 captureKnowledge 按终态与知识绑定判定（FAILED/UNKNOWN/SUCCEEDED 非复盘自身）。
    this.store.audit('platform-control', 'RUN_TERMINAL_LEARNING_CLOSURE', run.runId, {
      state,
      roleAttribution: role.kind === 'bound' ? role.roleId : role.kind,
      scenarioId,
      openCase: plan.openCase?.kind ?? null,
      suiteMode: plan.suiteActivation.mode,
      verificationReceipt: plan.verificationReceipt.present,
      reconcileRequired: plan.reconcile.required,
      basis: plan.basis,
    });
    // RUN-03：UNKNOWN 终态先按控制面证据端口自动对账——证据齐全即自动结清；证据不足由动作端口
    // 记缺口审计（转 A1，操作者仍可手动结清）。整个对账失败只记审计，绝不影响终态落库。
    // 全局停止把未派发的 QUEUED 行政性收口为 UNKNOWN：从未启动、无退出证据可查，不对账也不报缺口。
    if (plan.reconcile.required && run.snapshot.reason !== GLOBAL_STOP_SETTLE_REASON) this.autoReconcileUnknown(run);
    if (state === 'SUCCEEDED' && roleId !== undefined) {
      const scope = trackScopeOf(run.knowledge ?? {}, this.knowledgeScope);
      this.trackRecords.record({ roleId, scenarioId, kind: 'COMPLETED', source: 'CONTROL_PLANE' }, 'completed:' + run.runId, scope);
    } else if (state === 'SUCCEEDED' && (role.kind === 'conflict' || (run.clinicalRoleSelection?.roles?.length ?? 0) > 1)) {
      this.store.audit('platform-control', 'RUN_ROLE_ATTRIBUTION_PENDING', run.runId, { scenarioId, reason: role.kind });
    }
  }
  /** RUN-03：把 UNKNOWN Run 接到对账内核的真实端口上。证据端口读控制面存储（退出证据、进程树、
   *  事件、工件清单、输入消费、子任务），动作端口只提供「记已对账 + 审计」这一个合法出口；
   *  全程没有重派入口。判定完全以内核为准，本方法只负责装配与审计。 */
  private autoReconcileUnknown(run: RunRecord): void {
    try {
      const evidence = createReconcileEvidencePorts({
        // PlatformStorePort 是服务实际调用的最小面；退出证据与子任务许可是台账读口，
        // 两个实现（SQLite/PG）都提供，这里按证据端口需要收窄后传入。
        store: this.store as unknown as Parameters<typeof createReconcileEvidencePorts>[0]['store'],
        allInputs: (runId) => readAllInputs(this.store, runId),
        launchIdOf: (runId) => this.store.runGet(runId)?.snapshot.launchId,
      });
      const actions = createReconcileActionPorts({
        runs: { get: (runId) => this.runs.get(runId) },
        markReconciled: (runId, at) => this.store.runMarkReconciled(runId, at),
        audit: (event) => {
          const reconcileEvent = event as UnknownReconcileAuditEvent;
          this.store.audit('platform-control', reconcileEvent.type, reconcileEvent.runId, {
            launchId: reconcileEvent.launchId,
            settle: reconcileEvent.settle,
            automatic: reconcileEvent.automatic,
            missing: reconcileEvent.missing,
            redispatch: reconcileEvent.redispatch,
            since: reconcileEvent.since,
            ...(reconcileEvent.refusal !== undefined ? { refusal: reconcileEvent.refusal } : {}),
          });
        },
      });
      // CR-02：与 operator 路径（reconcileUnknown，C-18 同款）同口径——markReconciled 写回与
      // 对账审计在同一事务提交；store.transaction 嵌套走 SAVEPOINT，不破坏外层终态事务。
      const outcome = this.store.transaction(() => reconcileUnknownRun({ ...evidence, ...actions }, {
        runId: run.runId,
        launchId: run.snapshot.launchId ?? run.runId,
        cancelRequested: run.snapshot.cancelRequested === true,
        since: run.createdAt,
        expectedRevision: run.snapshot.revision,
      }));
      this.store.audit('platform-control', 'RUN_RECONCILE_AUTOMATIC', run.runId, {
        outcome: outcome.outcome,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        ...(outcome.staleRevision === true ? { staleRevision: true } : {}),
      });
    } catch (error) {
      this.store.audit('platform-control', 'RUN_RECONCILE_AUTOMATIC_FAILED', run.runId, {
        error: error instanceof Error ? error.message.slice(0, 300) : 'UNKNOWN',
      });
    }
  }
  /** ROL-06 读口：按角色 × 场景返回四项指标与可信事实条数；无数据如实返回 null（不补零）。 */
  trackRecord(roleId: string, scenarioId: string, principal: Principal): RoleScenarioTrackView | null {
    this.policy.authorize(principal, 'run.read');
    if (!roleId.trim() || !scenarioId.trim()) {
      throw new PlatformError('TRACK_RECORD_QUERY_INVALID', 'roleId / scenarioId');
    }
    return this.trustedTrackView(roleId, scenarioId, trackScopeOf(principal, this.knowledgeScope), this.visibleProjectIds(principal));
  }
  private trustedTrackView(
    roleId: string, scenarioId: string, scope: TrackScope, projects: string[] | null, requireFullScope = false,
  ): RoleScenarioTrackView | null {
    const visible = projects === null ? undefined : new Set(projects);
    const read = () => {
      // 租户级策略不能据局部项目的样本提出放宽建议。
      if (requireFullScope && visible && this.projects.list().some(p => !visible.has(p.projectId))) {
        throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED');
      }
      return this.trackRecords.viewOf(roleId, scenarioId, scope,
        runId => this.trackQuality(runId, roleId, scenarioId, scope),
        visible && (runId => {
          const run = this.store.runGet(runId);
          const project = run?.workId ? this.store.workGet(run.workId)?.projectId : undefined;
          if (run && project && visible.has(project) && (run.workspace?.projectId ?? project) === project
              && (run.knowledge?.projectId ?? project) === project && sameTrackScope(trackScopeOf(run.knowledge ?? {}, this.knowledgeScope), scope)) {
            return true;
          }
          if (requireFullScope) throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED');
          return false;
        }));
    };
    return scope.orgId ? runInTenantTransaction(this.store, scope.orgId, read) : read();
  }
  /** 复核结论只作控制面的质量凭证，无权代替验证器签发的知识验收。
   *  同一 Run 的重复纠正按一个被纠正样本计，晚于批准的纠正要求重新独立复核。 */
  private trackQuality(runId: string, roleId: string, scenarioId: string, scope: TrackScope): TrackQuality {
    const run = this.store.runGet(runId);
    if (!run || run.snapshot.state !== 'SUCCEEDED' || !sameTrackScope(trackScopeOf(run.knowledge ?? {}, this.knowledgeScope), scope)) {
      return { corrected: false };
    }
    const role = executionRoleOf(run);
    const scenario = inspectRunScenario(run);
    if (role.kind !== 'bound' || role.roleId !== roleId || scenario.state === 'INVALID'
      || (scenario.fact?.id ?? 'default') !== scenarioId
      || (run.knowledge?.scenario && run.knowledge.scenario !== scenario.fact?.id)) return { corrected: false };
    const { corrected, receipt } = this.clinicalReview.approval(run);
    return receipt ? { corrected, receipt } : { corrected };
  }
  /** ROL-06 写入面：可信结局回填（控制面结局 / 验证域回执 / 人的纠正）由内部事件调用。 */
  recordTrackOutcome(fact: OutcomeFact): void {
    // 无 Run 的旧式本机回填不具备受管租户来源，保留可读但不构成放宽依据。
    if (this.knowledgeScope?.mode === 'enterprise') throw new PlatformError('TRACK_RECORD_SCOPE_REQUIRED');
    this.trackRecords.record(fact);
  }
  /** ROL-05：按岗位镜头生成独立 Run 绑定并写入 Run 记录 body（不改表）。
   *  Run 不存在 → RUN_NOT_FOUND；岗位不在角色卡清单 → ROLE_LENS_ROLE_UNKNOWN（零写入）。 */
  roleLensBindingOfRun(
    runId: string,
    roleId: string,
    principal: Principal,
  ): { binding: RoleLensRunBinding; run: RunRecord } {
    this.policy.authorize(principal, 'run.reconcile');
    const run = this.store.runGet(runId);
    if (run === undefined) throw new PlatformError('RUN_NOT_FOUND', runId);
    const scenarioId = runScenarioOf(run)?.id ?? 'default';
    const binding = roleLensRunBindingOf(roleId, run.workId ?? runId, scenarioId);
    if (binding === undefined) throw new PlatformError('ROLE_LENS_ROLE_UNKNOWN', roleId);
    const role = executionRoleOf(run);
    const existing = (run as RunRecord & { roleLensBinding?: RoleLensRunBinding }).roleLensBinding;
    if (role.kind === 'conflict' || (role.kind === 'bound' && role.roleId !== roleId)
        || (existing && existing.bindingDigest !== binding.bindingDigest)) {
      throw new PlatformError('ROLE_BINDING_CROSS_ROLE_DENIED', runId);
    }
    if (existing) return { binding: existing, run };
    const merged = { ...run, roleLensBinding: binding } as RunRecord;
    this.store.db
      .prepare('UPDATE runs SET body=?, updated_at=? WHERE run_id=?')
      .run(JSON.stringify(merged), new Date().toISOString(), runId);
    return { binding, run: merged };
  }
  // O1：知识捕获/学习连续区段已整体平移到 learning/knowledge-capture.ts（行为零变化）；
  // 这里只留同签名转发入口，调用方（HTTP/调度/终态回调/测试探针）不受迁移影响。
  /** ADR-0005 D2：只有 FAILED / UNKNOWN 终态且绑定了知识插件与项目上下文的运行才打开学习个案；
   *  事件体只有标识与摘要（受限键集合），绝不放正文、路径、工具输出或错误消息。
   *  SUCCEEDED / CANCELLED / 无知识插件 / 无项目上下文 → 不入队。 */
  private captureKnowledge(run: RunRecord): void {
    this.knowledgeCapture.captureKnowledge(run);
  }
  /** M2-02 / ADR-0005 D2/D6：QC 复核决定是可信事件。复核备注与决定正文永不入 payload——
   *  事件只有标识与结论种类，投影为 qc.completed 个案，不改写 Run 状态。 */
  private captureReviewDecision(run: RunRecord, review: ReviewRecord): void {
    this.knowledgeCapture.captureReviewDecision(run, review);
  }
  /** ORC-08：决定 / 复核意见类信号的统一入口——事件体仍只有标识与摘要（封闭键集合），
   *  结论与操作者只体现在幂等键 eventId 上。WP-B：可选 semantics 段（仅 correction / commented 携带，
   *  形状与界由 assertKnowledgeCaseEvent 在入队前统一校验）。 */
  private captureKnowledgeSignal(
    run: RunRecord,
    kind: KnowledgeCaptureEvent['kind'],
    eventId: string,
    semantics?: KnowledgeCaseEventSemantics,
  ): void {
    this.knowledgeCapture.captureKnowledgeSignal(run, kind, eventId, semantics);
  }
  /** ORC-08：候选工件来源登记成功的 knowledge 信号出口——装配层作为
   *  candidate-provenance-service 的 onRegistered 注入；身份只编码进 eventId，
   *  事件体仍走 captureKnowledgeSignal 的封闭键集合与入队断言。 */
  recordCandidateProvenanceRegistered(input: { runId: string; artifactName: string }): void {
    this.knowledgeCapture.recordCandidateProvenanceRegistered(input);
  }
  /** 对比两版规则投影，不写纠正、不入队。正式提交仍须逐条重新鉴权及校验。 */
  previewHumanCorrections(
    runId: string, principal: Principal, input: unknown,
  ): ReturnType<KnowledgeCapture['previewHumanCorrections']> {
    return this.knowledgeCapture.previewHumanCorrections(runId, principal, input);
  }
  /** ORC-08：人工纠正写入口——纠正事实先落库并留审计，再发 revision.manual_edited 学习信号
   *  （实现见 learning/knowledge-capture.ts）。 */
  recordHumanCorrection(
    runId: string,
    note: string,
    actor: string | Principal,
    clinical?: unknown,
  ): { correctionId: string; runId: string; note: string; actor: string; createdAt: string } {
    return this.knowledgeCapture.recordHumanCorrection(runId, note, actor, clinical);
  }
  // ==== EL-11 临床纠错 v1（CLINICAL_CORRECTION_V1 默认关）====
  private clinicalCorrectionRoute?: ReturnType<typeof createClinicalCorrectionRoute>;
  /** 懒装配临床纠错 v1 路由：PG 存储装配持久账本与持久认领台账（确认/幂等/审计/决策 outbox
   *  单事务落库；claims/SLA/重开持久化）；非 PG 替身（测试夹具）按结构探测失败时回退内存实现，
   *  不以内存冒充生产。项目读授权走 policy 真实校验（CR02）。 */
  private clinicalCorrectionRouteOf(): ReturnType<typeof createClinicalCorrectionRoute> {
    if (this.clinicalCorrectionRoute === undefined) {
      const pgCapable = typeof (this.store as unknown as Partial<ClinicalCorrectionPgStorePort>).clinicalCorrectionConfirmAtomic === 'function';
      const port = this.store as unknown as ClinicalCorrectionPgStorePort;
      const ledger = pgCapable ? createCorrectionPgLedger(port) : undefined;
      const intake = pgCapable ? createCorrectionPgIntake(port) : undefined;
      this.clinicalCorrectionRoute = createClinicalCorrectionRoute({
        ...(ledger !== undefined ? { ledger } : {}),
        ...(intake !== undefined ? { intake } : {}),
        authorizeRunScope: (principal, runId) => this.knowledgeCapture.authorizeClinicalCorrection(principal, runId),
        authorizeProjectRead: (principal, projectId) => this.policy.authorize(principal, 'work.edit', { projectId }),
        resolveRunArtifact: (runId, artifactId) => {
          const run = this.store.runGet(runId);
          if (run === undefined) return undefined;
          const workId = run.workId;
          if (workId === null || workId === undefined) return undefined;
          const artifact = this.store.artifacts(runId).find((item) => item.name === artifactId);
          if (artifact === undefined) return undefined;
          const digest = artifact.digest;
          if (digest === null || digest === undefined) return undefined;
          const work = this.store.workGet(workId);
          if (work === undefined) return undefined;
          return { revision: workRevisionOf(work), sha256: digest };
        },
        auditWithRedaction: (actor, action, target, details) => this.auditWithRedaction(actor, action, target, details),
      });
    }
    return this.clinicalCorrectionRoute;
  }
  /** EL-11：决策证据 outbox 排水泵——生产泵交接接口（泵合同见 learning/correction-outbox.ts 的
   *  CorrectionDecisionOutboxDelivery）：deliver 未装配只如实返回 pending 计数，不伪造投递成功；
   *  跨库投递（PK 收件箱，deliver 回调实现）由后批经独立连接承接。outbox 端口未装配（非 PG
   *  存储）时如实返回全零。租约：认领铸一次性 claim_token，complete/retry 携 token，迟到拒绝。 */
  async clinicalCorrectionDecisionOutboxDrainV1(
    options: { deliver?: (message: unknown) => void | Promise<void>; limit?: number; now?: Date; operatorRef?: string } = {},
  ): Promise<{ pending: number; delivered: number; retried: number; dead: number; deliverConfigured: boolean }> {
    const pgCapable = typeof (this.store as unknown as Partial<ClinicalCorrectionPgStorePort & CorrectionDecisionOutboxPort>).clinicalCorrectionDecisionOutboxClaim === 'function';
    if (!pgCapable) return { pending: 0, delivered: 0, retried: 0, dead: 0, deliverConfigured: options.deliver !== undefined };
    return drainClinicalCorrectionDecisionOutbox(this.store as unknown as Parameters<typeof drainClinicalCorrectionDecisionOutbox>[0], options);
  }
  /** EL-11：临床纠错预览（服务器绑定作用域与工件真值；目标版本变化 CORRECTION_CONFLICT）。 */
  previewClinicalCorrectionV1(principal: Principal, input: unknown): ReturnType<ClinicalCorrectionRouteApi['preview']> {
    return this.clinicalCorrectionRouteOf().preview(principal, input);
  }
  /** EL-11：临床纠错确认（幂等键重放同回执；确认才落 CORRECTED 与 DecisionEvidence 引用）。 */
  confirmClinicalCorrectionV1(principal: Principal, input: unknown): ReturnType<ClinicalCorrectionRouteApi['confirm']> {
    return this.clinicalCorrectionRouteOf().confirm(principal, input);
  }
  /** EL-11：捕获守卫——普通评论/对话/模型输出只返回不可捕获与审计，永不产生学习候选。 */
  guardClinicalCaptureV1(principal: Principal, input: unknown): ReturnType<ClinicalCorrectionRouteApi['guardCapture']> {
    return this.clinicalCorrectionRouteOf().guardCapture(principal, input);
  }
  /** EL-11：纠错效果视图——correctionId 只标「操作已确认、未证明改善」。 */
  clinicalCorrectionEffectViewV1(principal: Principal, projectId?: string): ReturnType<ClinicalCorrectionRouteApi['effectView']> {
    return this.clinicalCorrectionRouteOf().effectView(principal, projectId);
  }
  /** EL-11：未认领纠错 SLA 评估——未配 SLA 列入积压清单，不静默丢弃；系统不自动处置。 */
  clinicalCorrectionSlaEvaluateV1(principal: Principal, input: unknown): ReturnType<ClinicalCorrectionRouteApi['slaEvaluate']> {
    return this.clinicalCorrectionRouteOf().slaEvaluate(principal, input);
  }
  // ==END EL-11==
  /** 候选自动验证泵：知识侧 V-01 签发 → 已安装套件 → V-02 回执 → 条件激活。
   *  激活不等于发布（发布仍走 releases/publish 授权流程）；未装配知识访问时如实返回全零。 */
  drainKnowledgeValidation(
    principal: Principal,
    options: { limit?: number; executorId?: string; leaseTtlMs?: number; maxAttempts?: number } = {},
  ): Promise<{ claimed: number; activated: number; notActivated: number; retried: number; dead: number }> {
    return this.knowledgeCapture.drainKnowledgeValidation(principal, options);
  }
  /** T04 泵（ADR-0005 D2）：把 outbox 中的学习个案事件投递给捕获 sink。
   *  payload 键集合不在允许集内 → 死信（PAYLOAD_SHAPE_INVALID）；sink 返回显式结局即交付完成；
   *  RETRY_REQUIRED 或抛错按退避重试（attempts ≥ 5 死信，60s × 2^attempts），死信写审计。 */
  drainKnowledgeCaptureOutbox(
    options: { limit?: number; now?: Date } = {},
  ): Promise<{ claimed: number; done: number; retried: number; dead: number }> {
    return this.knowledgeCapture.drainKnowledgeCaptureOutbox(options);
  }
  /** 人工重放死信（§5：持久游标、有限重试、死信与人工重放）；保留 run.reconcile 授权；
   *  成功重放写审计，证据保留不删 last_error。 */
  replayKnowledgeCaptureDeadLetters(principal: Principal, options: { now?: Date } = {}): { replayed: number } {
    return this.knowledgeCapture.replayKnowledgeCaptureDeadLetters(principal, options);
  }
  knowledgeCaptureOutboxStatus(principal: Principal): Record<string, number> {
    // C-34：outbox 状态读取不再无授权——观测面按 metrics.read 校验主体；服务内部对账复用私有口。
    this.policy.authorize(principal, 'metrics.read');
    return this.captureOutboxCounts();
  }
  /** 未授权内核口（仅服务内部对账摘要使用）：不经主体授权，不对外暴露。 */
  private captureOutboxCounts(): Record<string, number> {
    return this.knowledgeCapture.knowledgeCaptureOutboxStatus();
  }
  /** FAL-12：退避重派的实际执行——Run 复位为 QUEUED（新代次围栏旧 launch，输入与 dispatchedThrough
   *  保留），派发消息改到 dueAt 才可再认领；状态已变或已请求取消时不写任何东西。 */
  private rescheduleGatewayRetry(
    runId: string,
    detail: { errorKind: string; attempt: number; dueAt: string; actor: string; error: unknown },
  ): boolean {
    const current = this.runs.get(runId);
    if (current.snapshot.state !== 'STARTING' && current.snapshot.state !== 'RUNNING') return false;
    if (current.snapshot.cancelRequested) return false;
    // FAL-12：重派 reason 带上底层错误的类别与脱敏摘要（截 160 字符），审计里能直接看到失败原因。
    const reason = `MODEL_GATEWAY_RETRY:${detail.errorKind}:${String(redactForAudit(detail.error, this.dataSecurity) ?? '').slice(0, 160)}`;
    this.runs.apply(runId, { type: 'retry', reason }, current.snapshot.revision, detail.actor);
    const existing = this.store.outboxForRun(runId);
    if (existing === undefined) this.store.outboxEnqueue(runId, detail.dueAt);
    else this.store.outboxRetry(existing.messageId, 'MODEL_GATEWAY_RETRY', detail.dueAt);
    this.store.audit(detail.actor, 'RUN_GATEWAY_RETRY_SCHEDULED', runId, {
      errorKind: detail.errorKind,
      attempt: detail.attempt,
      dueAt: detail.dueAt,
    });
    return true;
  }
  /** (b) 查询该 Run 的知识检索记录；访问面缺方法/返回非数组/抛错一律折算 unverified，不抛给收口路径。 */
  private async retrievalCallsOf(runId: string): Promise<KnowledgeRetrievalQueryResult> {
    const access = this.knowledgeAccess as (KnowledgeAccess & KnowledgeRetrievalAccess) | undefined;
    if (access === undefined || typeof access.retrievalCalls !== 'function') {
      return { ok: false, error: 'retrieval calls access unavailable' };
    }
    try {
      const calls = await access.retrievalCalls(runId);
      return Array.isArray(calls) ? { ok: true, calls } : { ok: false, error: 'retrieval calls response invalid' };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 500) : String(error) };
    }
  }
  /** (b) 生成类 Run 完成前知识检索门禁：返回 true 表示已按 enforce 失败收口，observe 只写一条审计。 */
  private async enforceKnowledgeRetrievalGate(runId: string, actor: string): Promise<boolean> {
    const mode = this.knowledgeRetrievalGate;
    if (mode === 'off') return false;
    const run = this.runs.get(runId);
    const subject = knowledgeRetrievalSubjectOf(run, (formationId) => this.store.formationGet(formationId));
    if (!isKnowledgeRetrievalGateApplicable(subject)) return false;
    const query = await this.retrievalCallsOf(runId);
    const verdict = evaluateKnowledgeRetrievalGate(mode, subject, query);
    if (mode === 'observe') {
      this.store.audit(actor, 'RUN_KNOWLEDGE_RETRIEVAL_GATE', runId, knowledgeRetrievalGateAuditDetails(subject, verdict));
      return false;
    }
    if (verdict.failureCode === null) return false;
    this.store.audit(actor, 'RUN_KNOWLEDGE_RETRIEVAL_GATE', runId, {
      ...knowledgeRetrievalGateAuditDetails(subject, verdict),
      verdict: verdict.outcome,
      failureCode: verdict.failureCode,
    });
    const detail = verdict.outcome === 'unverified'
      ? (query.ok ? 'unknown' : query.error)
      : `calls=${verdict.calls ?? 0}`;
    const latest = this.runs.get(runId);
    this.runs.apply(
      runId,
      { type: 'fail', reason: `${verdict.failureCode}:${detail}`.slice(0, 2000) },
      latest.snapshot.revision,
      actor,
    );
    return true;
  }
  /** (b) 查询该 Run 的沉淀成功（PROPOSED）个案回执；访问面缺方法/返回非数组/抛错一律折算 unverified，
   *  不抛给收口路径。主体与 context 取自 Run 冻结的知识绑定事实。 */
  private async captureReceiptsOf(runId: string): Promise<KnowledgeCaptureQueryResult> {
    const access = this.knowledgeAccess as (KnowledgeAccess & KnowledgeCaptureAccess) | undefined;
    if (access === undefined || typeof access.learningCasesByRun !== 'function') {
      return { ok: false, error: 'learning case receipts access unavailable' };
    }
    const knowledge = this.runs.get(runId).knowledge;
    if (knowledge === undefined || typeof knowledge.pluginId !== 'string' || knowledge.pluginId.length === 0) {
      return { ok: false, error: 'run knowledge context unavailable' };
    }
    const principal: KnowledgePrincipal = {
      actorId: 'service:platform-control',
      kind: 'service',
      ...(knowledge.orgId !== undefined ? { orgId: knowledge.orgId } : {}),
      ...(knowledge.region !== undefined ? { region: knowledge.region } : {}),
    };
    const context: KnowledgeContext = {
      pluginId: knowledge.pluginId,
      ...(knowledge.projectId !== undefined ? { projectId: knowledge.projectId } : {}),
      ...(knowledge.orgId !== undefined ? { orgId: knowledge.orgId } : {}),
      ...(knowledge.region !== undefined ? { region: knowledge.region } : {}),
    };
    try {
      const receipts = await access.learningCasesByRun(principal, context, runId, { status: 'PROPOSED' });
      return Array.isArray(receipts)
        ? { ok: true, receipts }
        : { ok: false, error: 'learning case receipts response invalid' };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 500) : String(error) };
    }
  }
  /** (b) 学习类供稿 Run 完成前知识沉淀回执门禁：返回 true 表示已按 enforce 失败收口，observe 只写一条审计。 */
  private async enforceKnowledgeCaptureGate(runId: string, actor: string): Promise<boolean> {
    const mode = this.knowledgeCaptureGate;
    if (mode === 'off') return false;
    const run = this.runs.get(runId);
    const subject = knowledgeCaptureSubjectOf(run, (formationId) => this.store.formationGet(formationId));
    if (!isKnowledgeCaptureGateApplicable(subject)) return false;
    const query = await this.captureReceiptsOf(runId);
    const verdict = evaluateKnowledgeCaptureGate(mode, subject, query);
    if (mode === 'observe') {
      this.store.audit(actor, 'RUN_KNOWLEDGE_CAPTURE_GATE', runId, knowledgeCaptureGateAuditDetails(subject, verdict));
      return false;
    }
    if (verdict.failureCode === null) return false;
    this.store.audit(actor, 'RUN_KNOWLEDGE_CAPTURE_GATE', runId, {
      ...knowledgeCaptureGateAuditDetails(subject, verdict),
      verdict: verdict.outcome,
      failureCode: verdict.failureCode,
    });
    const detail = verdict.outcome === 'unverified'
      ? (query.ok ? 'unknown' : query.error)
      : `captures=${verdict.captures ?? 0}`;
    const latest = this.runs.get(runId);
    this.runs.apply(
      runId,
      { type: 'fail', reason: `${verdict.failureCode}:${detail}`.slice(0, 2000) },
      latest.snapshot.revision,
      actor,
    );
    return true;
  }
  private async observeOutcomeInternal(runId: string, launchId: string, fencingToken: number, promise: Promise<RunOutcome>): Promise<void> {
    let outcome: RunOutcome;
    try {
      outcome = await promise;
    } catch (error) {
      outcome = { status: 'failed', error: error instanceof Error ? error.message : 'UNKNOWN' };
    }
    if (this.closed) return;
    const actor = 'service:worker';
    const current = this.runs.get(runId);
    if (current.snapshot.launchId !== launchId || current.snapshot.fencingToken !== fencingToken) {
      this.store.audit(actor, 'RUN_STALE_OUTCOME_REJECTED', runId, { launchId, fencingToken });
      return;
    }
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(current.snapshot.state)) return;
    // R03：阈值改写只对授权整合岗原样可见；正文、标题/摘要、交接摘要三处收口共用同一判定，
    //  同一 Run 首次命中即记一条审计（只记入口与屏蔽条数，不落原文片段）。
    const integrationAuthorized = isIntegrationStepRun(current, (formationId) => this.store.formationGet(formationId));
    let thresholdRewriteAudited = false;
    const guardThresholdText = (text: string, entry: 'body' | 'title-summary' | 'handoff-summary'): string =>
      redactThresholdRewrites(text, {
        authorized: integrationAuthorized,
        onBlocked: (hitCount) => {
          if (thresholdRewriteAudited) return;
          thresholdRewriteAudited = true;
          this.store.audit(actor, 'THRESHOLD_REWRITE_BLOCKED', runId, { entry, hitCount });
        },
      });
    // R10：应用结果前复核回执代次。旧代次回执（RECONCILE_ONLY）只落对账证据、不改写 Run 状态；
    // 其余拒绝（REJECT）同样不应用结果——Run 保持原状态，交给启动/租约对账处置，不在这里猜。
    const receiptEpochRow = this.store.db
      .prepare('SELECT recovery_epoch FROM launch_attempts WHERE launch_id=?')
      .get(launchId) as { recovery_epoch?: unknown } | undefined;
    const receiptEpoch = Number(receiptEpochRow?.recovery_epoch ?? 0);
    const receiptVerdict = recoveryPermitVerdict(this.store.recoveryFenceRead(), receiptEpoch, 'receipt');
    if (receiptVerdict !== 'ALLOW') {
      // 证据只留标识与结论种类，不落正文。
      this.store.audit(actor, 'RUN_OUTCOME_FENCE_HELD', runId, {
        verdict: receiptVerdict,
        itemEpoch: receiptEpoch,
        launchId,
        state: current.snapshot.state,
        outcome: {
          status: outcome.status,
          finishReason: outcome.finishReason ?? null,
          exitProven: outcome.exitProven === true,
          cleanedUp: outcome.cleanedUp === true,
        },
      });
      return;
    }
    // H01-05：required 策略下退出证明必须是 OS 域级（exitScope='domain'）；仅 runtime-process
    //  证明、未知/晚到 scope → UNKNOWN（EXIT_SCOPE_INSUFFICIENT），取消也不得假报完成。
    // W6：开发替身豁免——替身架构上只能报 runtime-process（绝不冒称域证明），required 部署下
    // 不豁免则替身 run 必落 EXIT_SCOPE_INSUFFICIENT。豁免生效留 warn 痕迹，不静默放行。
    if (this.osDomainPolicy === 'required' && this.developmentDouble && outcome.exitScope !== 'domain') {
      logger.warn('exit_scope_development_double_exempt', { runId, launchId });
    }
    const exitScopeInsufficient =
      this.osDomainPolicy === 'required' && !this.developmentDouble && outcome.exitScope !== 'domain';
    if (outcome.exitProven !== true || outcome.cleanedUp !== true || exitScopeInsufficient) {
      // Parent close is not proof that the whole execution domain was cleaned up.
      // Both facts are required for every terminal outcome, including failure/cancellation.
      // (h) 保留已完成回合的业务事实留证：终态仍如实 UNKNOWN（栅栏不放宽），但 completed-turn
      // 的最终回复先落 result——「确认已停止并释放空间」与取证之前能看到已完成的工作内容
      // （5fedd71c 式 UNKNOWN 的产物恢复通道）。产物封存仍不做：custody 要求已证明的关闭。
      if (outcome.closeError && outcome.finalResponse) {
        try {
          this.store.runSetResult(runId, {
            finalResponse: `${outcome.closeError}\n${guardThresholdText(outcome.finalResponse, 'body')}`.slice(0, 20_000),
            ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
            at: new Date().toISOString(),
          });
        } catch {
          // 留证失败不改变 UNKNOWN 结案路径。
        }
      }
      // (DVP-06) 关闭未证明不再只是一个裸 UNKNOWN：reason 带可诊断码区分超时/失败，
      // 并把该执行器声明过的退出证明范围（若有）作为审计事实留下。
      this.store.audit(actor, 'RUN_WORKER_EXIT_UNPROVEN', runId, {
        launchId,
        exitProven: outcome.exitProven === true,
        exitScope: outcome.exitScope ?? null,
        closeError: outcome.closeError ?? outcome.error ?? null,
      });
      logger.warn('run_unknown_source', {
        source: 'exit_scope', runId, launchId,
        code: exitScopeInsufficient ? 'EXIT_SCOPE_INSUFFICIENT' : outcome.exitProven !== true ? 'WORKER_EXIT_UNPROVEN' : 'WORKER_CLEANUP_UNPROVEN',
      });
      this.runs.apply(
        runId,
        { type: 'unknown', reason: `${exitScopeInsufficient ? 'EXIT_SCOPE_INSUFFICIENT' : outcome.exitProven !== true ? 'WORKER_EXIT_UNPROVEN' : 'WORKER_CLEANUP_UNPROVEN'}:${outcome.closeError ?? outcome.error ?? ''}`.slice(0, 2000) },
        current.snapshot.revision,
        actor,
      );
      return;
    }
    if (current.model) {
      const selections = outcome.modelSelections ?? [];
      this.store.audit(actor, 'RUN_MODEL_SELECTION_EVIDENCE', runId, {
        launchId: current.snapshot.launchId, fencingToken: current.snapshot.fencingToken,
        selectionId: current.model.selectionId, selections,
        observed: selections.length > 0,
      });
      if (outcome.status === 'succeeded' && selections.length === 0) {
        logger.warn('run_unknown_source', { source: 'model_selection_unobserved', runId, launchId: current.snapshot.launchId ?? null });
        this.runs.apply(runId, { type: 'unknown', reason: 'WORKER_MODEL_SELECTION_UNOBSERVED' }, current.snapshot.revision, actor);
        return;
      }
      if (selections.some((selection) => selection.provider !== current.model!.provider ||
          selection.model !== current.model!.model || selection.reasoningEffort !== current.model!.options.reasoningEffort)) {
        // FAL-12：备选模型只能由计划或用户显式指定——静默换模型一律拦住并留审计。
        const switched = selections.find((selection) => selection.model !== current.model!.model);
        if (switched !== undefined) {
          try {
            assertModelSwitchAuthorized(switched.model, current.model.model);
          } catch (error) {
            if (error instanceof GatewayFailureError) {
              this.store.audit(actor, 'RUN_MODEL_SWITCH_BLOCKED', runId, {
                requestedModelId: switched.model,
                authorizedModelId: current.model.model,
                code: error.code,
              });
              this.runs.apply(runId, { type: 'fail', reason: error.code }, current.snapshot.revision, actor);
              return;
            }
            throw error;
          }
        }
        this.runs.apply(runId, { type: 'fail', reason: 'WORKER_MODEL_SELECTION_MISMATCH' }, current.snapshot.revision, actor);
        return;
      }
    }
    if (current.snapshot.cancelRequested) {
      if (current.snapshot.state === 'STARTING' || current.snapshot.state === 'RUNNING') {
        this.runs.apply(runId, { type: 'cancel-settled' }, current.snapshot.revision, actor);
      }
      return;
    }
    if (outcome.status === 'cancelled') {
      this.runs.apply(
        runId,
        { type: 'fail', reason: 'WORKER_CANCELLED_WITHOUT_REQUEST' },
        current.snapshot.revision,
        actor,
      );
      return;
    }
    if (outcome.status === 'failed') {
      // FAL-12：网关错误先按退避真重派（复位 QUEUED + 派发消息延后到期）；次数用完才记
      // MODEL_GATEWAY_UNAVAILABLE（可重试，走新 Run）。不静默换模型。
      const errorKind = gatewayErrorKindOf(outcome.error);
      if (errorKind !== undefined) {
        const retriesSoFar = this.store.runRetryCount(runId);
        const action = nextGatewayAction({ retriesSoFar, errorKind }, GATEWAY_RETRY_POLICY);
        if (action.action === 'retry') {
          const dueAt = new Date(Date.now() + action.delayMs).toISOString();
          const scheduled = this.rescheduleGatewayRetry(runId, {
            errorKind,
            error: outcome.error,
            attempt: retriesSoFar + 1,
            dueAt,
            actor,
          });
          if (scheduled) {
            this.store.audit(actor, 'RUN_GATEWAY_FAILURE', runId, {
              errorKind,
              action: 'retry',
              delayMs: action.delayMs,
              attempt: retriesSoFar + 1,
              dueAt,
            });
            return;
          }
        }
        this.store.audit(actor, 'RUN_GATEWAY_FAILURE', runId, {
          errorKind,
          action: 'fail',
          code: 'MODEL_GATEWAY_UNAVAILABLE',
          retryable: true,
          attempts: retriesSoFar,
        });
        // W6/W5：终态失败也落一条失败原因发现（重派分支不落，Run 还没终态）。
        this.recordFailureFinding(runId, 'MODEL_GATEWAY_UNAVAILABLE', actor);
        this.runs.apply(
          runId,
          { type: 'fail', reason: 'MODEL_GATEWAY_UNAVAILABLE' },
          current.snapshot.revision,
          actor,
        );
        return;
      }
      // W6/W5：失败原因在 apply 前落 run_findings（apply 内只写 run_events 与 launch_attempts.detail）。
      this.recordFailureFinding(runId, (outcome.error || 'WORKER_FAILED').slice(0, 2000), actor);
      this.runs.apply(
        runId,
        { type: 'fail', reason: (outcome.error || 'WORKER_FAILED').slice(0, 2000) },
        current.snapshot.revision,
        actor,
      );
      return;
    }
    // FAL-02：模型回合收口统一走 classifyModelFinish——空回复 / 截断 / 不合契约一律 FAILED，
    // 原因码稳定可审计，并写可读失败交接（不以空回复或截断片段直接冒充完成）。
    const finishVerdict = classifyModelFinish(String(outcome.finishReason ?? ''), {
      // 空回合：终态 completed、输入已全部结算，但既无最终回复、也无产物/发现/活动可交付。
      // 输入未结算仍走既有 UNKNOWN 栅栏，不在这里提前判失败。
      emptyContent: outcome.finishReason === 'completed'
        && this.runs.inputsSettled(runId)
        && !(outcome.finalResponse ?? '').trim()
        && (outcome.artifacts?.length ?? 0) === 0
        && (outcome.findings?.length ?? 0) === 0
        && (outcome.activities?.length ?? 0) === 0,
    });
    if (finishVerdict.terminal === 'FAILED') {
      const handoff = failureHandoffContent({
        reasonCode: finishVerdict.code,
        completed: [],
        incomplete: [],
        segmentedArtifactPaths: [],
      });
      // R03：失败交接摘要与正文同样按整合岗授权收口，未授权时阈值改写不可见。
      const guardedHandoff = { ...handoff, summary: guardThresholdText(handoff.summary, 'handoff-summary') };
      this.store.audit(actor, 'RUN_MODEL_FINISH_FAILED', runId, {
        finishReason: outcome.finishReason ?? null,
        code: finishVerdict.code,
        retryable: finishVerdict.retryable,
        handoff: { reasonCode: guardedHandoff.reasonCode, summary: guardedHandoff.summary },
      });
      const readable = readableFailureMessage(finishVerdict.code, guardedHandoff, 'zh');
      const prior = outcome.finalResponse?.trim()
        ? guardThresholdText(outcome.finalResponse.trim(), 'body')
        : undefined;
      try {
        this.store.runSetResult(runId, {
          finalResponse: (prior ? `${readable}\n\n${prior}` : readable).slice(0, 20_000),
          ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
          at: new Date().toISOString(),
        });
      } catch {
        // 交接留证失败不改变 FAILED 终态。
      }
      this.runs.apply(runId, { type: 'fail', reason: finishVerdict.code }, current.snapshot.revision, actor);
      return;
    }
    let latest = current;
    if (latest.snapshot.state === 'STARTING') {
      latest = this.runs.apply(runId, { type: 'started' }, latest.snapshot.revision, actor);
    }
    if (latest.snapshot.state !== 'RUNNING') return;
    // FAL-11（X-32）：受试者级数据形态一旦命中，该 Run 即判失败——此时最终回复未落库、产物未
    // 封存、发现项与知识均不入库；审计只留命中规则名与条数，绝不落被命中的原文片段。
    const probeTexts = subjectDataProbeTexts(outcome);
    const patterns: string[] = [];
    let hitCount = 0;
    for (const text of probeTexts) {
      const probe = detectSubjectLevelData(text);
      if (probe.clean) continue;
      hitCount += probe.disposition.quarantinedRanges.length;
      for (const range of probe.disposition.quarantinedRanges) {
        const name = subjectDataRuleName(range.rule);
        if (!patterns.includes(name)) patterns.push(name);
      }
    }
    if (hitCount > 0) {
      this.store.audit('service:subject-data-guard', 'SUBJECT_DATA_BLOCKED', runId, {
        runId,
        hitCount,
        patterns,
      });
      // FAL-11：拦截后向数据保护负责人告警。控制面无外部告警通道，告警落审计事件
      // SUBJECT_DATA_DPO_ALERT（可按 action 检索）并记结构化日志；两者都不带原文片段。
      const alert = subjectDataDpoAlertOf({ runId, hitCount, patterns, at: new Date().toISOString() });
      this.store.audit('service:subject-data-guard', 'SUBJECT_DATA_DPO_ALERT', runId, { ...alert });
      this.log.warn('subject_data.dpo_alert', { ...alert });
      const block = new PlatformError('SUBJECT_DATA_BLOCKED', 'subject-data-guard');
      this.runs.apply(
        runId,
        { type: 'fail', reason: `SUBJECT_DATA_BLOCKED:${block.message}`.slice(0, 2000) },
        latest.snapshot.revision,
        actor,
      );
      return;
    }
    // 生成类 Run 完成前知识检索门禁：必须在成功结局第一次落库前判定，enforce 失败不落结果/产物/发现/判断。
    if (await this.enforceKnowledgeRetrievalGate(runId, actor)) return;
    // 学习类供稿 Run 完成前知识沉淀回执门禁：同样在成功结局第一次落库前判定。
    if (await this.enforceKnowledgeCaptureGate(runId, actor)) return;
    if (outcome.finalResponse) {
      this.store.runSetResult(runId, {
        finalResponse: guardThresholdText(outcome.finalResponse, 'body').slice(0, 20_000),
        ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
        at: new Date().toISOString(),
      });
    }
    if (outcome.activities?.length) {
      for (const activity of outcome.activities) this.recordActivity(runId, activity);
    }
    // A returned SDK turn alone proves neither admission nor claim of the dispatched prompt.
    const dispatchedThrough = latest.dispatchedThrough ?? 0;
    if (outcome.consumedThrough === dispatchedThrough && dispatchedThrough > 0) {
      this.runs.consumeThrough(runId, dispatchedThrough, actor);
    }
    const inputsSettled = this.runs.inputsSettled(runId);
    let artifacts: ArtifactRecord[];
    try {
      artifacts = await this.recordArtifacts(runId, outcome.artifacts ?? []);
    } catch (error) {
      const detail = error instanceof PlatformError
        ? `${error.code}:${error.message}`
        : error instanceof Error
          ? error.message
          : 'UNKNOWN';
      this.runs.apply(
        runId,
        {
          type: 'fail',
          reason: `WORKER_RESULT_INVALID:${detail.slice(0, 1800)}`,
        },
        latest.snapshot.revision,
        actor,
      );
      return;
    }
    // Findings carry the app's stable business keys; a malformed contribution fails the run the
    // same way a malformed artifact does — the platform never silently drops declared facts.
    try {
      const findings = validateFindings(outcome.findings ?? []);
      // QCP-03：声明了 boundCandidateRevision 的发现必须落在本次 Run 已知的候选修订里；集合
      // 缺失（未注入或为空）时如实跳过校验，不误杀。
      const revisionCheck = checkCandidateRevisions(findings, this.candidateRevisionsForRun?.(runId));
      if (revisionCheck.violations.length > 0) {
        throw new PlatformError('RUN_FINDING_INVALID', 'boundCandidateRevision');
      }
      // QCP-07：发现的 evidenceRefs 同时校验输入侧与知识修订。输入清单只含工件类型 token，
      // 不含工件标识符，因此输入侧退化为工件类型匹配并把口径记为 TYPE_ONLY（不把类型匹配
      // 伪装成标识符命中）；两侧都无从校验时如实跳过，不误杀。
      const knowledgeIds = (current.knowledge?.records ?? []).map((record) => record.knowledgeId);
      const referenceCheck = validateFindingReferences(findings, {
        ...(current.inputManifest === undefined ? {} : { inputManifest: current.inputManifest }),
        knowledgeIds,
      });
      if (referenceCheck.checked) {
        this.store.audit(actor, 'RUN_FINDING_REFERENCES_CHECKED', runId, {
          inputRefMode: referenceCheck.inputRefMode ?? null,
          violationCount: referenceCheck.violations.length,
        });
      }
      if (referenceCheck.violations.length > 0) {
        throw new PlatformError('RUN_FINDING_INVALID', 'evidenceRefs');
      }
      // QCP-07：发现声明的外部引用（citations）按内核确定性复查——知识侧对冻结绑定、输入侧
      // 对输入清单；违规退回自修，同一 Run 连续两轮不合格判 calibration-failed（标「未通过
      // 校验」、不交付）。未声明如实跳过，不伪造校验。
      const declaredCitations = findings.flatMap((finding) => finding.citations ?? []);
      if (declaredCitations.length > 0) {
        this.closeOutCitations(runId, declaredCitations, current, actor);
      }
      // R03：发现的 summary 会作为问题标题/摘要展示，未授权整合岗同样看不到阈值改写。
      const visibleFindings = findings.map((finding) => finding.summary === undefined
        ? finding
        : { ...finding, summary: guardThresholdText(finding.summary, 'title-summary') });
      this.store.findingsReplace(runId, visibleFindings);
    } catch (error) {
      const detail = error instanceof PlatformError
        ? `${error.code}:${error.message}`
        : error instanceof Error
          ? error.message
          : 'UNKNOWN';
      this.runs.apply(
        runId,
        { type: 'fail', reason: `WORKER_FINDINGS_INVALID:${detail.slice(0, 1800)}` },
        latest.snapshot.revision,
        actor,
      );
      return;
    }
    // 目标 §6：结构化临床角色判断与 findings 同级——要么按契约完整入库，要么 Run 以可诊断
    // 原因失败；平台绝不静默裁剪声明的专家判断（无声明则如实跳过，不产生伪诊断）。
    try {
      if (outcome.clinicalRoleJudgments !== undefined) {
        this.store.clinicalJudgmentsReplace(runId, parseClinicalRoleJudgments(outcome.clinicalRoleJudgments));
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'UNKNOWN';
      this.runs.apply(
        runId,
        { type: 'fail', reason: `WORKER_JUDGMENTS_INVALID:${detail.slice(0, 1800)}` },
        latest.snapshot.revision,
        actor,
      );
      return;
    }
    // Delivery requires a sealed copy; metadata alone is not a deliverable artifact.
    const artifactsRegistered = artifacts.length > 0
      ? artifacts.every((artifact) => typeof artifact.sealedAt === 'string' && artifact.sealedPath)
      : !this.requireArtifacts;
    const barrier = {
      inputsSettled,
      descendantsDone: outcome.descendantsDone === true,
      artifactsRegistered,
      cleanedUp: outcome.cleanedUp === true,
    };
    latest = this.runs.apply(runId, { type: 'barrier', barrier }, latest.snapshot.revision, actor);
    if (Object.values(barrier).every(Boolean)) {
      // exitProven 已在外层门禁校验（:5117），这里显式传递，使 runtime 内核的 finish 校验与
      // 控制面门禁一致，supervisor 直接调 finish 也无法绕过（2026-11-29 收口）。
      this.runs.apply(runId, { type: 'finish', exitProven: outcome.exitProven === true }, latest.snapshot.revision, actor);
      return;
    }
    const missing = Object.entries(barrier)
      .filter(([, value]) => !value)
      .map(([key]) => key);
    logger.warn('run_unknown_source', { source: 'completion_facts', runId, launchId: latest.snapshot.launchId ?? null, missing });
    this.runs.apply(
      runId,
      { type: 'unknown', reason: `COMPLETION_FACTS_INCOMPLETE:${missing.join(',')}`.slice(0, 2000) },
      latest.snapshot.revision,
      actor,
    );
    this.store.audit(actor, 'RUN_AWAITING_COMPLETION_FACTS', runId, {
      missing,
      finalResponse: outcome.finalResponse?.slice(0, 2000) ?? null,
      sessionId: outcome.sessionId ?? null,
    });
  }
  private async awaitQuestion(
    runId: string,
    request: UserQuestionRequest,
    context: { signal: AbortSignal },
    binding?: { launchId: string; fencingToken: number },
  ): Promise<UserQuestionResult> {
    if (
      !request ||
      typeof request.requestId !== 'string' ||
      !request.requestId ||
      typeof request.sessionId !== 'string' ||
      !request.sessionId
    ) {
      throw new PlatformError('RUN_QUESTION_INVALID');
    }
    // D20：取消在途/终态的 Run 不再接受新的原生问题；旧 launch epoch 的问题同样拒绝。
    // 立即以 cancelled 结算并留审计——旧进程的问题不能把 SDK 或操作者卡在等待上。
    const currentRun = this.runs.get(runId);
    const staleQuestion =
      binding !== undefined &&
      currentRun.snapshot.launchId !== undefined &&
      (currentRun.snapshot.launchId !== binding.launchId ||
        currentRun.snapshot.fencingToken !== binding.fencingToken);
    if (
      ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(currentRun.snapshot.state) ||
      currentRun.snapshot.cancelRequested ||
      staleQuestion
    ) {
      this.store.audit('service:worker', 'RUN_QUESTION_REJECTED', runId, {
        requestId: request.requestId,
        sessionId: request.sessionId,
        state: currentRun.snapshot.state,
        cancelRequested: currentRun.snapshot.cancelRequested,
        stale: staleQuestion,
      });
      return { cancelled: true };
    }
    const questions = this.normalizeQuestionRequest(request.questions);
    const interactionId = randomUUID();
    try {
      this.store.interactionInsert({
        interactionId,
        runId,
        sessionId: request.sessionId,
        requestId: request.requestId,
        kind: 'user-question',
        body: { questions },
        state: 'PENDING',
        createdAt: new Date().toISOString(),
      });
    } catch {
      throw new PlatformError('RUN_QUESTION_DUPLICATE', request.requestId);
    }
    this.store.audit('service:worker', 'RUN_QUESTION_ASKED', runId, {
      interactionId,
      requestId: request.requestId,
      sessionId: request.sessionId,
      questions: questions.length,
    });
    return new Promise<UserQuestionResult>((resolveResult) => {
      let settled = false;
      const finish = (result: UserQuestionResult): void => {
        if (settled) return;
        settled = true;
        this.interactionWaiters.delete(interactionId);
        const cancelled = 'cancelled' in result && result.cancelled === true;
        try {
          this.store.interactionResolve(
            interactionId,
            cancelled ? 'CANCELLED' : 'ANSWERED',
            cancelled ? null : result,
          );
        } catch {
          // Persistence failure must not leave the SDK waiting forever.
        }
        resolveResult(result);
      };
      this.interactionWaiters.set(interactionId, finish);
      if (context.signal.aborted) finish({ cancelled: true });
      else context.signal.addEventListener('abort', () => finish({ cancelled: true }), { once: true });
    });
  }
  private normalizeQuestionRequest(questions: unknown): UserQuestionItem[] {
    if (!Array.isArray(questions) || questions.length === 0 || questions.length > 20) {
      throw new PlatformError('RUN_QUESTION_INVALID', 'questions');
    }
    const ids = new Set<string>();
    return questions.map((item) => {
      const value = item as Record<string, unknown> | null;
      if (!value || typeof value !== 'object') throw new PlatformError('RUN_QUESTION_INVALID', 'question');
      const id = typeof value.id === 'string' ? value.id : '';
      if (!id || id.length > 200 || ids.has(id)) throw new PlatformError('RUN_QUESTION_INVALID', 'question id');
      ids.add(id);
      if (typeof value.question !== 'string' || !value.question || value.question.length > 4000) {
        throw new PlatformError('RUN_QUESTION_INVALID', 'question text');
      }
      const options = Array.isArray(value.options)
        ? value.options.slice(0, 20).map((option) => {
            const entry = option as Record<string, unknown> | null;
            if (!entry || typeof entry.label !== 'string' || !entry.label || entry.label.length > 500) {
              throw new PlatformError('RUN_QUESTION_INVALID', 'option');
            }
            return {
              label: entry.label,
              ...(typeof entry.description === 'string' && entry.description.length <= 1000
                ? { description: entry.description }
                : {}),
            };
          })
        : undefined;
      return {
        id: id,
        question: value.question,
        ...(typeof value.header === 'string' && value.header.length <= 200 ? { header: value.header } : {}),
        ...(typeof value.detail === 'string' && value.detail.length <= 8000 ? { detail: value.detail } : {}),
        ...(options ? { options } : {}),
        ...(value.multiSelect === true ? { multiSelect: true } : {}),
      };
    });
  }
  private normalizeAnswer(record: InteractionRecord, answer: unknown): { answers: Array<{ id: string; selected: string[]; custom?: string }> } {
    const value = answer as Record<string, unknown> | null;
    if (!value || typeof value !== 'object' || !Array.isArray(value.answers)) {
      throw new PlatformError('INTERACTION_ANSWER_INVALID', 'answers');
    }
    const questions = (record.body as { questions: UserQuestionItem[] }).questions;
    const byId = new Map(questions.map((question) => [question.id, question]));
    const seen = new Set<string>();
    if (value.answers.length !== questions.length) throw new PlatformError('INTERACTION_ANSWER_INVALID', 'count');
    const normalized = value.answers.map((entry) => {
      const item = entry as Record<string, unknown> | null;
      const id = item && typeof item.id === 'string' ? item.id : '';
      const question = byId.get(id);
      if (!item || !question || seen.has(id)) throw new PlatformError('INTERACTION_ANSWER_INVALID', 'id');
      seen.add(id);
      const selected = Array.isArray(item.selected) ? item.selected : null;
      if (!selected || selected.length > 20 || selected.some((label) => typeof label !== 'string' || label.length > 500)) {
        throw new PlatformError('INTERACTION_ANSWER_INVALID', 'selected');
      }
      if (question.multiSelect !== true && selected.length > 1) {
        throw new PlatformError('INTERACTION_ANSWER_INVALID', 'multi-select');
      }
      const allowed = new Set((question.options ?? []).map((option) => option.label));
      if (allowed.size && selected.some((label) => !allowed.has(label as string))) {
        throw new PlatformError('INTERACTION_ANSWER_INVALID', 'unknown option');
      }
      const custom = typeof item.custom === 'string' ? item.custom.trim() : '';
      if (custom.length > 4000) throw new PlatformError('INTERACTION_ANSWER_INVALID', 'custom');
      if (!selected.length && !custom) throw new PlatformError('INTERACTION_ANSWER_INVALID', 'empty answer');
      return {
        id,
        selected: selected as string[],
        ...(custom ? { custom } : {}),
      };
    });
    return { answers: normalized };
  }
  /** Dismiss pending questions when the run stops waiting; persistence reflects it, not just memory. */
  private settleInteractions(runId: string, state: InteractionState = 'EXPIRED'): void {
    for (const record of this.store.interactionsForRun(runId)) {
      if (record.state !== 'PENDING') continue;
      this.store.interactionResolve(record.interactionId, state, null);
      this.interactionWaiters.get(record.interactionId)?.({ cancelled: true });
    }
  }
  /** Seal a whole declared batch, then register it. Validation happens before any write; every
   *  source is copied into a private staging directory and digest-verified there; the commit uses
   *  exclusive creation so an existing sealed artifact is never overwritten; and a failed
   *  registration removes exactly the files this batch created — the ledger and the seal
   *  directory therefore agree after every outcome (F01/F02). */
  private async recordArtifacts(runId: string, artifacts: RunArtifact[]): Promise<ArtifactRecord[]> {
    if (!Array.isArray(artifacts) || artifacts.length > 100) throw new PlatformError('RUN_ARTIFACTS_INVALID');
    const seen = new Set<string>();
    const entries: Array<{
      name: string;
      digest: string;
      bytes: number;
      mediaType?: string;
      sourcePath?: string;
    }> = [];
    let totalBytes = 0;
    for (const artifact of artifacts) {
      if (!artifact || typeof artifact !== 'object') throw new PlatformError('RUN_ARTIFACTS_INVALID');
      const name = this.canonicalArtifactName(artifact.name);
      if (typeof artifact.digest !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.digest)) {
        throw new PlatformError('RUN_ARTIFACTS_INVALID', 'digest');
      }
      if (!Number.isSafeInteger(artifact.bytes) || artifact.bytes < 0) {
        throw new PlatformError('RUN_ARTIFACTS_INVALID', 'bytes');
      }
      if (
        artifact.mediaType !== undefined &&
        (typeof artifact.mediaType !== 'string' || artifact.mediaType.length > 200)
      ) {
        throw new PlatformError('RUN_ARTIFACTS_INVALID', 'mediaType');
      }
      const targetKey = sealTargetKey(name);
      if (seen.has(targetKey)) throw new PlatformError('RUN_ARTIFACTS_INVALID', 'duplicate name');
      seen.add(targetKey);
      totalBytes += artifact.bytes;
      if (artifact.bytes > MAX_SEALED_BYTES || totalBytes > MAX_SEALED_TOTAL_BYTES) {
        throw new PlatformError('RUN_ARTIFACTS_INVALID', 'too large');
      }
      entries.push({
        name,
        digest: artifact.digest,
        bytes: artifact.bytes,
        ...(artifact.mediaType ? { mediaType: artifact.mediaType } : {}),
        ...(typeof artifact.sourcePath === 'string' ? { sourcePath: artifact.sourcePath } : {}),
      });
    }

    await mkdir(this.sealRoot, { recursive: true });
    const staging = await mkdtemp(join(this.sealRoot, '.staging-'));
    const created: string[] = [];
    try {
      // Phase 1 — stage and verify the complete batch before anything reaches its final path.
      const staged: Array<{ entry: (typeof entries)[number]; stagedPath: string; sealedPath: string; target: string }> = [];
      for (const [index, entry] of entries.entries()) {
        const data = await this.verifyArtifactSource(entry);
        const stagedPath = join(staging, String(index));
        await writeFile(stagedPath, data, { flag: 'wx' });
        const sealedPath = join(runId, entry.name);
        staged.push({ entry, stagedPath, sealedPath, target: join(this.sealRoot, sealedPath) });
      }
      // Phase 2 — commit exclusively. A pre-existing file (same run or a case/Unicode alias) is a
      // conflict, never something to overwrite; files created earlier in this batch are removed
      // by the catch below when a later commit fails.
      for (const item of staged) {
        await mkdir(dirname(item.target), { recursive: true });
        await this.commitSealedFile(item.stagedPath, item.target, item.entry.name);
        created.push(item.target);
      }
      // Phase 3 — register + audit in one transaction. On failure the catch removes the files
      // created above, so a database refusal cannot leave unregistered deliverables behind.
      const sealedAt = new Date().toISOString();
      const prepared: ArtifactRecord[] = staged.map((item) => ({
        name: item.entry.name,
        digest: item.entry.digest,
        bytes: item.entry.bytes,
        ...(item.entry.mediaType ? { mediaType: item.entry.mediaType } : {}),
        sealedPath: item.sealedPath,
        sealedAt,
        createdAt: sealedAt,
      }));
      const recorded = this.store.transaction(() => {
        for (const artifact of prepared) {
          try {
            this.store.artifactInsert(runId, artifact);
          } catch {
            throw new PlatformError('RUN_ARTIFACT_CONFLICT', artifact.name);
          }
          this.store.audit('service:worker', 'RUN_ARTIFACT_REGISTERED', runId, {
            name: artifact.name,
            digest: artifact.digest,
            bytes: artifact.bytes,
            sealed: true,
          });
        }
        return this.store.artifacts(runId);
      });
      created.length = 0; // committed: these files now belong to the registry
      return recorded;
    } finally {
      await this.removeSealedFiles(created);
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
  /** The recorded name must equal the POSIX-relative seal path. Aliases are refused, not folded. */
  private canonicalArtifactName(name: unknown): string {
    if (typeof name !== 'string' || name.length === 0 || name.length > 256) {
      throw new PlatformError('RUN_ARTIFACTS_INVALID', 'name');
    }
    const segments = name.split('/');
    if (
      segments.some(
        (segment) =>
          !ARTIFACT_SEGMENT.test(segment) ||
          WINDOWS_DEVICE.test(segment) ||
          segment.endsWith('.') ||
          segment.endsWith(' '),
      )
    ) {
      throw new PlatformError('RUN_ARTIFACTS_INVALID', 'name');
    }
    return segments.join('/');
  }
  /** One open handle for stat + read + digest (R02): the bytes hashed are the bytes counted, and
   *  the size ceiling is checked before a full buffer is allocated (R03). */
  private async verifyArtifactSource(entry: {
    name: string;
    digest: string;
    bytes: number;
    sourcePath?: string;
  }): Promise<Buffer> {
    if (typeof entry.sourcePath !== 'string' || !isAbsolute(entry.sourcePath)) {
      throw new PlatformError('RUN_ARTIFACT_SOURCE_INVALID', entry.name);
    }
    let handle;
    try {
      handle = await open(entry.sourcePath, 'r');
    } catch {
      throw new PlatformError('RUN_ARTIFACT_SOURCE_MISSING', entry.name);
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new PlatformError('RUN_ARTIFACT_SOURCE_INVALID', entry.name);
      if (info.size > MAX_SEALED_BYTES || info.size !== entry.bytes) {
        throw new PlatformError('RUN_ARTIFACT_DIGEST_MISMATCH', 'bytes');
      }
      const data = await handle.readFile();
      if (data.byteLength !== entry.bytes) throw new PlatformError('RUN_ARTIFACT_DIGEST_MISMATCH', 'bytes');
      if (createHash('sha256').update(data).digest('hex') !== entry.digest) {
        throw new PlatformError('RUN_ARTIFACT_DIGEST_MISMATCH', 'digest');
      }
      return data;
    } finally {
      await handle.close();
    }
  }
  /** Exclusive commit: link(2) is atomic and fails with EEXIST instead of replacing a file. On
   *  filesystems without hard links, fall back to an exclusive create + copy and remove the
   *  partial target if that copy fails. */
  private async commitSealedFile(stagedPath: string, target: string, name: string): Promise<void> {
    try {
      await link(stagedPath, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw new PlatformError('RUN_ARTIFACT_CONFLICT', name);
      if (!['EPERM', 'ENOTSUP', 'EXDEV', 'EACCES', 'EMLINK'].includes(code ?? '')) {
        throw new PlatformError('RUN_ARTIFACT_SEAL_FAILED', name);
      }
    }
    try {
      const handle = await open(target, 'wx');
      try {
        await handle.writeFile(await readFile(stagedPath));
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      await rm(target, { force: true }).catch(() => {});
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw new PlatformError('RUN_ARTIFACT_CONFLICT', name);
      throw new PlatformError('RUN_ARTIFACT_SEAL_FAILED', name);
    }
  }
  private async removeSealedFiles(paths: string[]): Promise<void> {
    for (const path of paths) await rm(path, { force: true }).catch(() => {});
  }
  /** Re-authorized read of a sealed artifact; the digest is verified again at read time. */
  async readArtifact(
    runId: string,
    name: string,
    principal: Principal,
  ): Promise<{ name: string; bytes: number; mediaType?: string; data: Buffer }> {
    const run = this.getRun(runId, principal);
    if (this.emergencyBans.blocked(run.appId, run.appVersion, 'read')) {
      this.store.audit(principal.actorId, 'RELEASE_EMERGENCY_BAN_BLOCKED', runId, {
        appId: run.appId, appVersion: run.appVersion, requestKind: 'read',
      });
      throw new PlatformError('APP_RELEASE_BANNED', `${run.appId}@${run.appVersion}`);
    }
    // REL-05：发布被撤权后，已封存产物不再可读/可下载（派发与创建入口已在各自位置阻断）。
    // 发布记录已不在库里的历史 Run 保持可读——查不到发布不构成阻断理由。
    let release: AppRecord | undefined;
    try {
      release = this.registry.get(run.appId, run.appVersion);
    } catch (error) {
      if (!(error instanceof PlatformError && error.code === 'APP_NOT_FOUND')) throw error;
    }
    if (release !== undefined && release.state !== 'ACTIVE') {
      throw new PlatformError('APP_RELEASE_REVOKED', `${run.appId}@${run.appVersion}`);
    }
    const record = this.store.artifacts(runId).find((artifact) => artifact.name === name);
    if (!record) throw new PlatformError('RUN_ARTIFACT_NOT_FOUND');
    if (!record.sealedPath) throw new PlatformError('RUN_ARTIFACT_NOT_SEALED');
    let handle;
    try {
      handle = await open(join(this.sealRoot, record.sealedPath), 'r');
    } catch {
      throw new PlatformError('RUN_ARTIFACT_STORAGE_MISSING', record.name);
    }
    let data: Buffer;
    try {
      const info = await handle.stat();
      // The registered byte count is the ceiling: refuse an oversized/replaced file before
      // allocating its contents (R03), and verify the same handle's bytes (R02).
      if (!info.isFile() || info.size !== record.bytes) {
        throw new PlatformError('RUN_ARTIFACT_TAMPERED', record.name);
      }
      data = await handle.readFile();
    } finally {
      await handle.close();
    }
    if (
      data.byteLength !== record.bytes ||
      createHash('sha256').update(data).digest('hex') !== record.digest
    ) {
      throw new PlatformError('RUN_ARTIFACT_TAMPERED', record.name);
    }
    return {
      name: record.name,
      bytes: record.bytes,
      ...(record.mediaType ? { mediaType: record.mediaType } : {}),
      data,
    };
  }
  private supervisorEvent(
    runId: string,
    event: RunEvent,
    expectedRevision: number,
    principal: Principal,
    action: 'run.started' | 'run.barrier' | 'run.finish' | 'run.fail',
  ): RunRecord {
    this.policy.authorize(principal, action);
    const result = this.runs.apply(runId, event, expectedRevision, principal.actorId);
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(result.snapshot.state)) {
      this.progressTrackers.delete(runId);
      this.settleInteractions(runId);
    }
    return result;
  }

  // ── H03-03 项目账本与 A2 学习闭环（P 泳道）───────────────────────────────
  /** 五角色识别：actorId 前缀。Planner/Executor/Observer/Critic/Learner 用前缀区分，
   *  不能靠 prompt 文字声明替代权限隔离（架构 §3.1 / 开发计划 §4）。 */
  private harnessRoleOf(principal: Principal): HarnessRole | null {
    return harnessRoleOf(principal);
  }
  /** 校验主体角色；不符即 LEDGER/EPISODE_ACCESS_DENIED（403）。 */
  private requireHarnessRole(principal: Principal, allowed: readonly HarnessRole[], code: string): HarnessRole {
    const role = this.harnessRoleOf(principal);
    if (role === null || !allowed.includes(role)) {
      throw new PlatformError(code, `${principal.actorId} role=${role ?? 'none'} not in ${allowed.join('/')}`);
    }
    return role;
  }
  /** 据 Run 终态事实自动立账（幂等 runId+inputRevision）。
   *  Observer/Critic 可立账；只有终态 Run 才立账；projectId 必须与 Run 项目一致（红标隔离）。 */
  ledgerOpen(
    principal: Principal,
    input: { runId: string; projectId?: string; inputRevision?: string; entries?: ProjectLedgerEntry[] },
  ): ProjectLedgerRecord {
    this.requireHarnessRole(principal, ['Observer', 'Critic'], 'LEDGER_ACCESS_DENIED');
    const run = this.runs.get(input.runId);
    if (!['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(run.snapshot.state)) {
      throw new PlatformError('LEDGER_RUN_NOT_TERMINAL', run.snapshot.state);
    }
    const runProject = run.knowledge?.projectId ?? this.runProjectId(run);
    const projectId = input.projectId ?? runProject;
    if (projectId === undefined) throw new PlatformError('LEDGER_PROJECT_UNRESOLVED', input.runId);
    // 不同项目红标不出经验侧：请求项目必须与 Run 实际项目一致。
    if (runProject !== undefined && runProject !== projectId) {
      throw new PlatformError('LEDGER_SCOPE_ACCESS_DENIED', `${projectId} != ${runProject}`);
    }
    const inputRevision = input.inputRevision ?? run.inputDigest;
    const at = new Date().toISOString();
    // entries 缺省时从 Run 终态事实自动生成一条 METHOD_APPLIED 条目（只含标识/摘要）。
    const entries: ProjectLedgerEntry[] = input.entries ?? [{
      entryId: `entry:${run.runId}`,
      kind: 'METHOD_APPLIED',
      situationFingerprint: run.inputDigest,
      evidenceRefs: [
        { source: 'run', digest: run.inputDigest },
        ...(this.store.artifacts(run.runId)[0]
          ? [{ source: 'artifact', digest: this.store.artifacts(run.runId)[0].digest }]
          : []),
      ],
      outcome: run.snapshot.state === 'SUCCEEDED' ? 'APPLIED' : 'PENDING_REVIEW',
    }];
    const { record, created } = this.store.projectLedgerOpenIdempotent({
      ledgerId: `ledger:${run.runId}:${inputRevision}`,
      projectId,
      runId: run.runId,
      inputRevision,
      entries,
      createdBy: principal.actorId,
      at,
    });
    if (created) {
      this.store.audit(principal.actorId, 'PROJECT_LEDGER_OPENED', record.ledgerId, {
        runId: run.runId, projectId, inputRevision, status: record.status,
      });
    }
    return record;
  }
  /** 监督器封存账本（OPEN→SEALED）。Observer 角色；CAS expectedVersion。 */
  ledgerSeal(
    principal: Principal,
    input: { ledgerId: string; expectedVersion: number; entries?: ProjectLedgerEntry[] },
  ): ProjectLedgerRecord {
    this.requireHarnessRole(principal, ['Observer'], 'LEDGER_ACCESS_DENIED');
    const current = this.store.projectLedgerGet(input.ledgerId);
    if (!current) throw new PlatformError('LEDGER_NOT_FOUND', input.ledgerId);
    if (current.status !== 'OPEN') {
      throw new PlatformError('LEDGER_STATE_CONFLICT', `${current.status}->SEALED`);
    }
    const next = this.store.projectLedgerAdvance(input.ledgerId, input.expectedVersion, {
      status: 'SEALED',
      ...(input.entries !== undefined ? { entries: input.entries } : {}),
      at: new Date().toISOString(),
    });
    if (!next) throw new PlatformError('LEDGER_REVISION_CONFLICT', input.ledgerId);
    this.store.audit(principal.actorId, 'PROJECT_LEDGER_SEALED', next.ledgerId, {
      runId: next.runId, version: next.version,
    });
    return next;
  }
  /** QC/政策主体复核领域结论（SEALED→REVIEWED）。Critic 角色；无自批准。
   *  reviewer 不得与立账人相同（自批准拒绝）。 */
  ledgerReview(
    principal: Principal,
    input: { ledgerId: string; expectedVersion: number; note?: string },
  ): ProjectLedgerRecord {
    this.requireHarnessRole(principal, ['Critic'], 'LEDGER_ACCESS_DENIED');
    const current = this.store.projectLedgerGet(input.ledgerId);
    if (!current) throw new PlatformError('LEDGER_NOT_FOUND', input.ledgerId);
    if (current.status !== 'SEALED') {
      throw new PlatformError('LEDGER_STATE_CONFLICT', `${current.status}->REVIEWED`);
    }
    // 无自批准：reviewer 不得与立账人相同。
    if (current.createdBy === principal.actorId) {
      throw new PlatformError('LEDGER_SELF_APPROVAL_ACCESS_DENIED', principal.actorId);
    }
    const next = this.store.projectLedgerAdvance(input.ledgerId, input.expectedVersion, {
      status: 'REVIEWED',
      reviewedBy: principal.actorId,
      at: new Date().toISOString(),
    });
    if (!next) throw new PlatformError('LEDGER_REVISION_CONFLICT', input.ledgerId);
    this.store.audit(principal.actorId, 'PROJECT_LEDGER_REVIEWED', next.ledgerId, {
      runId: next.runId, version: next.version,
      ...(input.note !== undefined ? { note: input.note.slice(0, 500) } : {}),
    });
    return next;
  }
  /** 策略按 failed/unknown/QC/纠正信号开案（PENDING_ANALYSIS）。
   *  Planner 角色；幂等键 eventId+contributor+projectionVersion；projectId 与 Run 一致（红标隔离）。 */
  episodeOpen(
    principal: Principal,
    input: {
      sourceEventId: string;
      runId: string;
      pluginId: string;
      projectId?: string;
      signal: 'FAILED' | 'UNKNOWN' | 'QC' | 'CORRECTION';
      contributor?: string;
      projectionVersion?: string;
      budgetMax?: number;
    },
  ): LearningEpisodeRecord {
    this.requireHarnessRole(principal, ['Planner'], 'EPISODE_ACCESS_DENIED');
    const run = this.runs.get(input.runId);
    if (!['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(run.snapshot.state)) {
      throw new PlatformError('EPISODE_RUN_NOT_TERMINAL', run.snapshot.state);
    }
    // 信号与 Run 终态匹配：FAILED 信号要求 Run FAILED；UNKNOWN 信号要求 Run UNKNOWN；
    // QC/CORRECTION 信号要求 Run 已终态（任意）。
    if (input.signal === 'FAILED' && run.snapshot.state !== 'FAILED') {
      throw new PlatformError('EPISODE_SIGNAL_CONFLICT', `signal=FAILED run=${run.snapshot.state}`);
    }
    if (input.signal === 'UNKNOWN' && run.snapshot.state !== 'UNKNOWN') {
      throw new PlatformError('EPISODE_SIGNAL_CONFLICT', `signal=UNKNOWN run=${run.snapshot.state}`);
    }
    const runProject = run.knowledge?.projectId ?? this.runProjectId(run);
    const projectId = input.projectId ?? runProject;
    // 不同项目红标不出经验侧。
    if (runProject !== undefined && projectId !== undefined && runProject !== projectId) {
      throw new PlatformError('EPISODE_PROJECT_ACCESS_DENIED', `${projectId} != ${runProject}`);
    }
    const contributor = input.contributor ?? 'platform-control';
    const projectionVersion = input.projectionVersion ?? 'l01-case/1';
    const budgetMax = input.budgetMax ?? 100;
    const at = new Date().toISOString();
    // episodeId 含 contributor+projectionVersion，避免同 sourceEventId 不同 contributor 主键冲突。
    const { record, created } = this.store.learningEpisodeOpenIdempotent({
      episodeId: `episode:${input.sourceEventId}:${contributor}:${projectionVersion}`,
      sourceEventId: input.sourceEventId,
      contributor,
      projectionVersion,
      runId: run.runId,
      pluginId: input.pluginId,
      ...(projectId !== undefined ? { projectId } : {}),
      budget: { max: budgetMax, used: 0 },
      at,
    });
    if (created) {
      this.store.audit(principal.actorId, 'LEARNING_EPISODE_OPENED', record.episodeId, {
        sourceEventId: input.sourceEventId, runId: run.runId, signal: input.signal, projectId,
      });
    }
    return record;
  }
  /** 仅限域 Learner 领取（PENDING_ANALYSIS→LEASED）：发 claimEpoch+租约+预算 CAS。
   *  LEASE_NOT_AVAILABLE / BUDGET_EXHAUSTED。 */
  episodeClaim(
    principal: Principal,
    input: { episodeId: string; leaseTtlMs?: number; budgetCost?: number },
  ): { record: LearningEpisodeRecord; claimEpoch: number; expiresAt: string } {
    this.requireHarnessRole(principal, ['Learner'], 'EPISODE_ACCESS_DENIED');
    const current = this.store.learningEpisodeGet(input.episodeId);
    if (!current) throw new PlatformError('EPISODE_NOT_FOUND', input.episodeId);
    const ttl = input.leaseTtlMs ?? 60_000;
    const cost = input.budgetCost ?? 1;
    const at = new Date().toISOString();
    const expiresAt = new Date(Date.parse(at) + ttl).toISOString();
    const { record, claimed, reason } = this.store.learningEpisodeClaim(
      input.episodeId, principal.actorId, expiresAt, at, cost,
    );
    if (!claimed) {
      if (reason === 'BUDGET_EXHAUSTED') {
        throw new PlatformError('BUDGET_EXHAUSTED', input.episodeId);
      }
      throw new PlatformError('LEASE_NOT_AVAILABLE', input.episodeId);
    }
    this.store.audit(principal.actorId, 'LEARNING_EPISODE_CLAIMED', input.episodeId, {
      claimEpoch: record!.claimEpoch, expiresAt, budgetCost: cost,
    });
    return { record: record!, claimEpoch: record!.claimEpoch, expiresAt };
  }
  /** Learner 带当前 fencing token 提交结论（LEASED→PROPOSED/NO_REUSABLE_CONCLUSION）。
   *  STALE_LEASE 拒绝；PROJECT_ONLY/NO_REUSE 可记。 */
  episodePropose(
    principal: Principal,
    input: {
      episodeId: string;
      claimEpoch: number;
      decision: 'CANDIDATE' | 'PROJECT_ONLY' | 'NO_REUSE';
      decisionDigest: string;
    },
  ): LearningEpisodeRecord {
    this.requireHarnessRole(principal, ['Learner'], 'EPISODE_ACCESS_DENIED');
    const current = this.store.learningEpisodeGet(input.episodeId);
    if (!current) throw new PlatformError('EPISODE_NOT_FOUND', input.episodeId);
    // fencing：claimEpoch 不匹配即 STALE_LEASE（租约过期被回收后旧持有者晚到）。
    if (current.state !== 'LEASED' || current.claimEpoch !== input.claimEpoch) {
      throw new PlatformError('STALE_LEASE', `${input.episodeId} epoch=${input.claimEpoch} current=${current.claimEpoch}`);
    }
    const nextState: LearningEpisodeState =
      input.decision === 'CANDIDATE' ? 'PROPOSED' : 'NO_REUSABLE_CONCLUSION';
    const { record, advanced } = this.store.learningEpisodeAdvance(input.episodeId, input.claimEpoch, {
      state: nextState,
      decisionDigest: input.decisionDigest,
      at: new Date().toISOString(),
    });
    if (!advanced) throw new PlatformError('STALE_LEASE', input.episodeId);
    this.store.audit(principal.actorId, 'LEARNING_EPISODE_PROPOSED', input.episodeId, {
      claimEpoch: input.claimEpoch, decision: input.decision, state: nextState,
    });
    return record!;
  }
  /** 结算（LEASED→DEAD_LETTER）：预算耗尽/超时/人工终止。Learner 角色；带 fencing token。 */
  episodeSettle(
    principal: Principal,
    input: { episodeId: string; claimEpoch: number; reason: string },
  ): LearningEpisodeRecord {
    this.requireHarnessRole(principal, ['Learner'], 'EPISODE_ACCESS_DENIED');
    const current = this.store.learningEpisodeGet(input.episodeId);
    if (!current) throw new PlatformError('EPISODE_NOT_FOUND', input.episodeId);
    if (current.state !== 'LEASED' || current.claimEpoch !== input.claimEpoch) {
      throw new PlatformError('STALE_LEASE', `${input.episodeId} epoch=${input.claimEpoch}`);
    }
    const { record, advanced } = this.store.learningEpisodeAdvance(input.episodeId, input.claimEpoch, {
      state: 'DEAD_LETTER',
      decisionDigest: input.reason.slice(0, 200),
      at: new Date().toISOString(),
    });
    if (!advanced) throw new PlatformError('STALE_LEASE', input.episodeId);
    this.store.audit(principal.actorId, 'LEARNING_EPISODE_SETTLED', input.episodeId, {
      claimEpoch: input.claimEpoch, reason: input.reason.slice(0, 200),
    });
    return record!;
  }
  /** 杀进程重启恢复：回收过期租约（LEASED→PENDING_ANALYSIS）。 */
  episodeReclaimExpired(nowIso: string = new Date().toISOString()): number {
    const reclaimed = this.store.learningEpisodeReclaimExpired(nowIso);
    if (reclaimed > 0) {
      this.store.audit('service:platform-control', 'LEARNING_EPISODE_RECLAIMED', `${reclaimed}`, { at: nowIso });
    }
    return reclaimed;
  }
  /** 账本查询（项目域只读）：与 projectLedgers 同口径做项目范围校验（C-35），防越权单点读。 */
  projectLedger(ledgerId: string, principal: Principal): ProjectLedgerRecord {
    this.policy.authorize(principal, 'learning.case.read');
    const record = this.store.projectLedgerGet(ledgerId);
    if (!record) throw new PlatformError('LEDGER_NOT_FOUND', ledgerId);
    const scope = this.visibleProjectIds(principal);
    if (scope !== null && !scope.includes(record.projectId)) {
      throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', record.projectId);
    }
    return record;
  }
  projectLedgers(projectId: string, principal: Principal): ProjectLedgerRecord[] {
    this.policy.authorize(principal, 'learning.case.read', { projectId });
    const scope = this.visibleProjectIds(principal);
    if (scope !== null && !scope.includes(projectId)) {
      throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', projectId);
    }
    return this.store.projectLedgersByProject(projectId);
  }
  learningEpisode(episodeId: string, principal: Principal): LearningEpisodeRecord {
    this.policy.authorize(principal, 'learning.case.read');
    const record = this.store.learningEpisodeGet(episodeId);
    if (!record) throw new PlatformError('EPISODE_NOT_FOUND', episodeId);
    // C-35：与 projectLedgers 同口径做项目范围校验，无项目的个案仅授权角色可见。
    if (record.projectId !== undefined) {
      const scope = this.visibleProjectIds(principal);
      if (scope !== null && !scope.includes(record.projectId)) {
        throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', record.projectId);
      }
    }
    return record;
  }
}
const whichService = (principal: Principal): string =>
  principal.kind === 'service' ? principal.actorId : `service:platform-control(${principal.actorId})`;

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, (item as Record<string, unknown>)[key]]),
      );
    }
    return item;
  });

// ── H03-03 五角色识别 ─────────────────────────────────────────────────────
/** Harness 五角色（架构 §3.1）：Planner/Executor/Observer/Critic/Learner。
 *  用 actorId 前缀区分，不能靠 prompt 文字声明替代权限隔离。 */
export type HarnessRole = 'Planner' | 'Executor' | 'Observer' | 'Critic' | 'Learner';
const HARNESS_ROLE_PREFIX: Record<HarnessRole, string> = {
  Planner: 'planner:',
  Executor: 'executor:',
  Observer: 'observer:',
  Critic: 'critic:',
  Learner: 'learner:',
};
/** 从 Principal.actorId 前缀解析角色；无匹配前缀返回 null。 */
export const harnessRoleOf = (principal: Principal): HarnessRole | null => {
  for (const role of Object.keys(HARNESS_ROLE_PREFIX) as HarnessRole[]) {
    if (principal.actorId.startsWith(HARNESS_ROLE_PREFIX[role])) return role;
  }
  return null;
};
