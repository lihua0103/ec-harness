/** Workbench locale and time-zone preferences.
 *
 *  The shell copy is still authored in Chinese, but chrome labels now go through a small
 *  dictionary with an English fallback, and every recorded timestamp is rendered through one
 *  formatter with an explicit time zone. Business dates (date-only values) are never shifted by
 *  this formatter: it is used for stored instant strings only.
 *
 *  A missing translation returns the zh-CN text, never a key or an empty string, so a partially
 *  translated shell stays usable.
 */
import { useSyncExternalStore } from 'react';

export type Locale = 'zh-CN' | 'en-US';

export interface Preferences {
  locale: Locale;
  /** IANA zone used to render recorded instants; '' means the browser's own zone. */
  timeZone: string;
}

const STORAGE_KEY = 'ec-wb-preferences';
const DEFAULT_PREFERENCES: Preferences = { locale: 'zh-CN', timeZone: '' };

export const LOCALES: ReadonlyArray<{ id: Locale; label: string }> = [
  { id: 'zh-CN', label: '简体中文' },
  { id: 'en-US', label: 'English' },
];

/** The zones offered in settings: UTC plus the browser's zone (deduplicated). */
export function availableTimeZones(): string[] {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return [...new Set(['', 'UTC', local].filter((zone) => zone !== undefined))];
}

const read = (): Preferences => {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<Preferences>;
    return {
      locale: parsed.locale === 'en-US' ? 'en-US' : 'zh-CN',
      timeZone: typeof parsed.timeZone === 'string' ? parsed.timeZone : '',
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
};

let current: Preferences = read();
const listeners = new Set<() => void>();

export function getPreferences(): Preferences {
  return current;
}

export function subscribePreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setPreferences(patch: Partial<Preferences>): Preferences {
  current = {
    locale: patch.locale === 'en-US' ? 'en-US' : patch.locale === 'zh-CN' ? 'zh-CN' : current.locale,
    timeZone: patch.timeZone !== undefined ? patch.timeZone : current.timeZone,
  };
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // A storage-restricted shell keeps the in-memory choice; no business data is stored here.
  }
  for (const listener of listeners) listener();
  return current;
}

/** Every chrome label the shell may render. Exported so a component can hold a copy KEY and
 *  translate it at render time (a language switch then re-renders the same notice). */
export type CopyKey =
  | 'events.title' | 'events.description' | 'events.incomplete' | 'events.partial' | 'events.complete'
  | 'restore.unavailable' | 'restore.transient' | 'restore.domain' | 'restore.archived' | 'restore.unbound'
  | 'nav.works' | 'nav.sessions' | 'nav.projects' | 'nav.apps' | 'nav.pending' | 'nav.coverage' | 'nav.settings'
  | 'nav.training'
  | 'side.expand' | 'side.collapse' | 'side.drawerLabel' | 'side.pendingBadge' | 'home.connDown'
  | 'action.refresh' | 'action.back' | 'action.open' | 'action.create' | 'action.next' | 'action.previous' | 'action.cancel'
  | 'action.openSession' | 'action.viewDetail' | 'action.stop' | 'action.enterChat' | 'action.archive'
  | 'review.title' | 'review.request' | 'review.approve' | 'review.reject'
  | 'label.lastUpdated' | 'label.language' | 'label.timeZone'
  | 'home.recent'
  | 'home.search'
  | 'home.clearSearch'
  | 'home.filter'
  | 'home.active'
  | 'home.archived'
  | 'home.allStates'
  | 'home.sort'
  | 'home.activity'
  | 'home.name'
  | 'home.byProject'
  | 'home.reset'
  | 'home.work'
  | 'home.app'
  | 'home.run'
  | 'home.actions'
  | 'home.more'
  | 'home.loading'
  | 'home.serverSort'
  | 'home.noMatches'
  | 'home.querying'
  | 'home.empty'
  | 'home.noActive' | 'home.retry'
  | 'home.end'
  | 'home.new'
  | 'home.newLabel'
  | 'home.recentOpened'
  | 'home.noRecent'
  | 'home.navLandmark'
  | 'home.projectFilter'
  | 'home.allProjects'
  | 'home.appFilter'
  | 'home.allApps'
  | 'home.workspaceFilter'
  | 'home.allWorkspaces'
  | 'home.batchFilter'
  | 'home.allBatches'
  | 'home.failure'
  | 'home.details'
  | 'home.noRun'
  | 'home.opening'
  | 'home.priority'
  | 'home.failedHint'
  | 'home.todoHint'
  | 'home.openTodo'
  | 'home.context'
  | 'home.noProjects'
  | 'home.todosUnavailable'
  | 'home.noTodos'
  | 'home.allTodos'
  | 'home.loadError'
  | 'home.limit'
  | 'home.partial'
  | 'home.shown'
  | 'home.loaded'
  | 'hint.creatingConversation'
  | 'session.viewTabs'
  | 'desk.index'
  | 'desk.filters'
  | 'desk.rowLabel'
  | 'desk.current'
  | 'desk.backToIndex'
  | 'desk.emptyTitle'
  | 'brief.project'
  | 'brief.application'
  | 'brief.enter'
  | 'brief.viewRuns'
  | 'brief.needsReview'
  | 'brief.recentRun'
  | 'brief.noRuns'
  | 'brief.noRunsHint'
  | 'brief.runsError'
  | 'brief.artifacts'
  | 'brief.artifactCount'
  | 'brief.noArtifacts'
  | 'brief.noRunArtifacts'
  | 'brief.artifactsError'
  | 'brief.download'
  | 'brief.downloadFailed'
  | 'brief.sealed'
  | 'brief.unsealed'
  | 'brief.genericFile'
  | 'brief.latestActivity'
  | 'brief.noEvents'
  | 'brief.noActivity'
  | 'brief.eventsError'
  | 'brief.pending'
  | 'brief.archived'
  | 'brief.showAll'
  | 'brief.collapse'
  | 'brief.generated'
  | 'brief.format.workbook'
  | 'brief.format.table'
  | 'brief.format.document'
  | 'brief.format.script'
  | 'brief.format.file'
  | 'action.retry'
  | 'desk.crumbDetail'
  | 'desk.crumbSession'
  | 'desk.searchGlobal'
  | 'desk.tools'
  | 'desk.menuRefresh'
  | 'desk.menuCompact'
  | 'desk.menuExpert'
  | 'desk.connected'
  | 'desk.brandSuffix'
  | 'rail.currentRun'
  | 'rail.pending'
  | 'rail.files'
  | 'rail.runs'
  | 'rail.launch'
  | 'rail.materials'
  | 'panel.formation.title' | 'panel.formation.cancelRequested' | 'panel.formation.error'
  | 'panel.formation.notFound'
  | 'panel.formation.start' | 'panel.formation.starting'
  | 'panel.formation.plan' | 'panel.formation.scenario' | 'panel.formation.steps' | 'panel.formation.empty'
  | 'panel.formation.degradations' | 'panel.formation.noDegradations'
  | 'panel.formation.resolutions' | 'panel.formation.noResolutions'
  | 'panel.formation.stepLine' | 'panel.formation.degradationLine' | 'panel.formation.resolutionLine'
  | 'panel.formation.vacancyNoted' | 'panel.formation.vacancyUnnoted'
  | 'panel.formation.kind.lead' | 'panel.formation.kind.contribution'
  | 'panel.formation.kind.integration' | 'panel.formation.kind.review'
  | 'panel.formation.state.PENDING' | 'panel.formation.state.RUNNING' | 'panel.formation.state.UNKNOWN'
  | 'panel.formation.state.DONE' | 'panel.formation.state.FAILED' | 'panel.formation.state.CANCELLED'
  | 'panel.formation.state.SKIPPED' | 'panel.formation.state.DEGRADED'
  | 'panel.formation.disposition.FAILED' | 'panel.formation.disposition.DONE'
  | 'panel.usage.title' | 'panel.usage.error' | 'panel.usage.unknown' | 'panel.usage.statusLine'
  | 'panel.usage.reportCount' | 'panel.usage.byRole' | 'panel.usage.noByRole' | 'panel.usage.roleLine'
  | 'panel.usage.byModel' | 'panel.usage.noByModel' | 'panel.usage.modelLine'
  | 'panel.usage.inputTokens' | 'panel.usage.outputTokens' | 'panel.usage.toolCalls'
  | 'panel.usage.queueMs' | 'panel.usage.serviceMs' | 'panel.usage.validationCost'
  | 'panel.usage.failures' | 'panel.usage.recalls'
  | 'panel.usage.status.REPORTED' | 'panel.usage.status.PARTIAL' | 'panel.usage.status.UNKNOWN'
  | 'panel.diagnosis.title' | 'panel.diagnosis.error' | 'panel.diagnosis.generatedAt'
  | 'panel.diagnosis.byState' | 'panel.diagnosis.byRole' | 'panel.diagnosis.byProject'
  | 'panel.diagnosis.empty' | 'panel.diagnosis.countLine'
  | 'panel.diagnosis.recentFailures' | 'panel.diagnosis.noFailures' | 'panel.diagnosis.failureLine'
  | 'panel.plan.title' | 'panel.plan.trimmed' | 'panel.plan.error' | 'panel.plan.notFound'
  | 'panel.plan.goals' | 'panel.plan.noGoals' | 'panel.plan.goalLine' | 'panel.plan.projectSuffix'
  | 'panel.plan.versions' | 'panel.plan.noVersions' | 'panel.plan.versionLine' | 'panel.plan.versionNoEvidence'
  | 'panel.plan.decisionSummary' | 'panel.plan.decisionNone' | 'panel.plan.owned' | 'panel.plan.ownedHint'
  | 'panel.plan.basis' | 'panel.plan.noBasis'
  | 'panel.plan.suggested' | 'panel.plan.noSuggested' | 'panel.plan.evidenceLine'
  | 'panel.plan.gaps' | 'panel.plan.noGaps'
  | 'panel.plan.observed' | 'panel.plan.noObserved'
  | 'panel.plan.changeOrStop' | 'panel.plan.changeOrStopNone'
  | 'panel.plan.artifacts' | 'panel.plan.noArtifacts' | 'panel.plan.artifactLine'
  | 'panel.plan.artifactNoConclusion' | 'panel.plan.artifactSuperseded'
  | 'panel.reassign.title' | 'panel.reassign.error' | 'panel.reassign.planLine'
  | 'panel.reassign.steps' | 'panel.reassign.empty' | 'panel.reassign.stepLine'
  | 'panel.reassign.state.not-started' | 'panel.reassign.state.queued' | 'panel.reassign.state.running'
  | 'panel.reassign.roleInputLabel' | 'panel.reassign.addChange'
  | 'panel.reassign.collected' | 'panel.reassign.noChanges' | 'panel.reassign.changeLine' | 'panel.reassign.remove'
  | 'panel.reassign.preview' | 'panel.reassign.confirm' | 'panel.reassign.submitting' | 'panel.reassign.submitError'
  | 'panel.reassign.previewSummary' | 'panel.reassign.summaryLine' | 'panel.reassign.newRevision'
  | 'panel.reassign.fail.PLAN_REVISION_CONFLICT' | 'panel.reassign.fail.STEP_NOT_FOUND'
  | 'panel.reassign.fail.STEP_ALREADY_STARTED'
  | 'panel.issues.title' | 'panel.issues.error' | 'panel.issues.empty'
  | 'panel.issues.category.clarification' | 'panel.issues.category.native-authorization'
  | 'panel.issues.category.environment-failure' | 'panel.issues.category.business-review'
  | 'panel.issues.tier' | 'panel.issues.ownerLine' | 'panel.issues.metaLine' | 'panel.issues.metaNoRun'
  | 'panel.issues.answerLine'
  | 'panel.issues.todoOnly' | 'panel.issues.todoOnlyEmpty' | 'panel.issues.key'
  | 'panel.issues.declared' | 'panel.issues.undeclared' | 'panel.issues.owningSide'
  | 'panel.issues.assignee' | 'panel.issues.answerInputLabel' | 'panel.issues.answerSubmit'
  | 'panel.issues.answerSubmitting' | 'panel.issues.answerStale' | 'panel.issues.answerFailed'
  | 'panel.issues.answerUnbound'
  | 'panel.citations.title' | 'panel.citations.incomplete' | 'panel.citations.error'
  | 'panel.citations.empty' | 'panel.citations.elementLine'
  | 'panel.model-route.title' | 'panel.model-route.state' | 'panel.model-route.facts'
  | 'panel.model-route.factLine' | 'panel.model-route.factTrue' | 'panel.model-route.factFalse'
  | 'panel.model-route.factAbsent' | 'panel.model-route.error'
  | 'panel.execution-environment.title' | 'panel.execution-environment.unavailable'
  | 'panel.execution-environment.fieldLine' | 'panel.execution-environment.error'
  | 'panel.execution-environment.unprovided' | 'panel.execution-environment.isolation'
  // ── WB-01 中心对话「运行总览」：六段聚合与逐段缺失说明 ──
  | 'panel.runOverview.title' | 'panel.runOverview.goal' | 'panel.runOverview.plan'
  | 'panel.runOverview.decision' | 'panel.runOverview.evidence' | 'panel.runOverview.gaps'
  | 'panel.runOverview.stop' | 'panel.runOverview.none' | 'panel.runOverview.error'
  | 'panel.runOverview.planLine' | 'panel.runOverview.evidenceLine' | 'panel.runOverview.originUnknown'
  // ── I18-02 区域驻留：只读展示区域、发布驻留与跨区消费 ──
  | 'panel.residency.title' | 'panel.residency.region' | 'panel.residency.release'
  | 'panel.residency.crossRegion' | 'panel.residency.unknown' | 'panel.residency.allowed'
  | 'panel.residency.denied' | 'panel.residency.fieldLine' | 'panel.residency.error'
  | 'panel.project-profile.title' | 'panel.project-profile.error' | 'panel.project-profile.empty'
  | 'panel.project-profile.projectLine' | 'panel.project-profile.fieldLine'
  | 'panel.project-profile.confidence' | 'panel.project-profile.evidence'
  | 'panel.knowledgeReview.lens.readButton' | 'panel.knowledgeReview.lens.reading'
  | 'panel.knowledgeReview.lens.recorded' | 'panel.knowledgeReview.lens.notVisible' | 'panel.knowledgeReview.lens.denied'
  | 'panel.knowledgeReview.lens.project'
  | 'panel.knowledgeReview.lens.role'
  | 'panel.knowledgeReview.lens.method'
  | 'panel.knowledgeReview.lens.digest'
  | 'panel.knowledgeReview.lens.receipt'
  | 'panel.knowledgeReview.lens.unavailable'
  | 'panel.knowledgeReview.lens.accept'
  | 'panel.knowledgeReview.lens.refresh'
  | 'panel.knowledgeReview.lens.pending'
  | 'panel.knowledgeReview.lens.incomplete'
  | 'panel.knowledgeReview.title' | 'brand.name'
  | 'panel.knowledgeReview.intro'
  | 'panel.knowledgeReview.loadFailed' | 'panel.knowledgeReview.deniedPresentation'
  | 'panel.knowledgeReview.empty'
  | 'panel.knowledgeReview.accept' | 'panel.knowledgeReview.export' | 'panel.knowledgeReview.exportFailed'
  | 'panel.knowledgeReview.unverified' | 'panel.knowledgeReview.activationNote'
  | 'panel.knowledgeReview.revision' | 'panel.knowledgeReview.run' | 'panel.knowledgeReview.noSourceRun'
  | 'panel.knowledgeReview.sourceCase' | 'panel.knowledgeReview.syntheticCases'
  | 'panel.knowledgeReview.hygiene' | 'panel.knowledgeReview.hygieneNone'
  | 'panel.knowledgeReview.release' | 'panel.knowledgeReview.release.current' | 'panel.knowledgeReview.release.withdrawn'
  | 'panel.knowledgeReview.audit.title' | 'panel.knowledgeReview.audit.none' | 'panel.knowledgeReview.audit.acceptedEvent'
  | 'panel.knowledgeReview.audit.receipts'
  | 'panel.knowledgeReview.refs.title' | 'panel.knowledgeReview.refs.none'
  | 'panel.knowledgeReview.state.title' | 'panel.knowledgeReview.state.revoke' | 'panel.knowledgeReview.state.supersede'
  | 'panel.knowledgeReview.state.conflict' | 'panel.knowledgeReview.state.confirmHint' | 'panel.knowledgeReview.state.reason'
  | 'panel.knowledgeReview.state.reasonRequired' | 'panel.knowledgeReview.state.confirm' | 'panel.knowledgeReview.state.cancel'
  | 'panel.knowledgeReview.state.working' | 'panel.knowledgeReview.state.failed' | 'panel.knowledgeReview.state.done'
  | 'panel.knowledgeReview.lens.fieldLine'
  | 'panel.knowledgeReview.lens.field.at' | 'panel.knowledgeReview.lens.field.viewerRole'
  | 'panel.knowledgeReview.lens.field.viewerSubject' | 'panel.knowledgeReview.lens.field.revision'
  | 'panel.knowledgeReview.lens.field.channel' | 'panel.knowledgeReview.lens.field.knowledgeId'
  | 'panel.knowledgeReview.lens.field.locator' | 'panel.knowledgeReview.lens.field.description'
  | 'panel.knowledgeReview.lens.code.KNOWLEDGE_VALIDATION_FORBIDDEN' | 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_ROLE_DENIED'
  | 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_TENANT_MISMATCH' | 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED'
  | 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_VIEWER_UNRESOLVED' | 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_VIEWER_DIRECTORY_EXPIRED'
  | 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_REQUEST_INVALID' | 'panel.knowledgeReview.lens.code.KNOWLEDGE_SERVICE_UNAVAILABLE'
  | 'panel.knowledgeReview.lens.code.KNOWLEDGE_WITHDRAWN' | 'panel.knowledgeReview.lens.code.KNOWLEDGE_CANDIDATE_CHANNEL_CLOSED'
  | 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_NOT_CANDIDATE'
  | 'panel.knowledgeInventory.title' | 'panel.knowledgeInventory.intro' | 'panel.knowledgeInventory.readonly'
  | 'panel.knowledgeInventory.authorityNote' | 'panel.knowledgeInventory.query' | 'panel.knowledgeInventory.querying'
  | 'panel.knowledgeInventory.loadFailed' | 'panel.knowledgeInventory.denied' | 'panel.knowledgeInventory.anomaly'
  | 'panel.knowledgeInventory.totalRevisions' | 'panel.knowledgeInventory.distinctItems'
  | 'panel.knowledgeInventory.latestRevisions' | 'panel.knowledgeInventory.historyRevisions'
  | 'panel.knowledgeInventory.state.ACTIVE' | 'panel.knowledgeInventory.state.CANDIDATE' | 'panel.knowledgeInventory.state.REVOKED'
  | 'panel.knowledgeInventory.state.SUPERSEDED' | 'panel.knowledgeInventory.state.CONFLICT'
  | 'panel.knowledgeInventory.nonCardRevisions' | 'panel.knowledgeInventory.incompleteCardRevisions'
  | 'panel.knowledgeInventory.unparseableRevisions' | 'panel.knowledgeInventory.heldCandidates'
  | 'panel.knowledgeReview.hold.title' | 'panel.knowledgeReview.hold.note' | 'panel.knowledgeReview.hold.hold'
  | 'panel.knowledgeReview.hold.resume' | 'panel.knowledgeReview.hold.confirmHint' | 'panel.knowledgeReview.hold.reason'
  | 'panel.knowledgeReview.hold.reasonFixed' | 'panel.knowledgeReview.hold.evidenceRef' | 'panel.knowledgeReview.hold.evidenceHint'
  | 'panel.knowledgeReview.hold.evidenceInvalid' | 'panel.knowledgeReview.hold.confirm'
  | 'panel.knowledgeReview.hold.cancel' | 'panel.knowledgeReview.hold.working' | 'panel.knowledgeReview.hold.failed'
  | 'panel.knowledgeReview.hold.done' | 'panel.knowledgeReview.hold.unchanged' | 'panel.knowledgeReview.hold.heldBadge'
  | 'panel.knowledgeReview.hold.reason.TEST_ARTIFACT' | 'panel.knowledgeReview.hold.reason.EMPTY_PAYLOAD'
  | 'panel.knowledgeReview.hold.reason.VERIFIED_DUPLICATE' | 'panel.knowledgeReview.hold.reason.DISPROVED'
  | 'page.coverage.title' | 'page.coverage.subtitle' | 'page.coverage.error' | 'page.coverage.empty'
  | 'page.coverage.col.plugin' | 'page.coverage.col.scenarioFamily' | 'page.coverage.col.pageSet'
  | 'page.coverage.col.edcFamily' | 'page.coverage.col.active' | 'page.coverage.col.candidate'
  | 'page.coverage.col.validators' | 'page.coverage.col.denominator' | 'page.coverage.col.status'
  | 'status.QUEUED' | 'status.STARTING' | 'status.RUNNING' | 'status.WAITING_FOR_USER'
  | 'status.FINALIZING' | 'status.CANCELLING' | 'status.SUCCEEDED' | 'status.FAILED'
  | 'status.CANCELLED' | 'status.UNKNOWN'
  | 'runSession.unavailableTitle' | 'runSession.missing' | 'runSession.unknown' | 'runSession.released' | 'runSession.unavailable'
  | 'runSession.projected'
  | 'runHistory.title' | 'runHistory.open' | 'runHistory.opening' | 'runHistory.unavailableHint' | 'runHistory.empty'
  | 'runHistory.sessionChat' | 'runHistory.sessionChatHint' | 'runHistory.runPrefix'
  | 'runConversation.title' | 'runConversation.projectedBadge' | 'runConversation.readOnly' | 'runConversation.projectedHint'
  | 'runConversation.empty' | 'runConversation.loading' | 'runConversation.loadError' | 'runConversation.retry'
  | 'runConversation.noItems' | 'runConversation.kind.input' | 'runConversation.kind.status' | 'runConversation.kind.step'
  | 'runConversation.kind.activity' | 'runConversation.kind.result' | 'runConversation.kind.failure' | 'runConversation.kind.artifact'
  | 'runConversation.stepMeta' | 'runConversation.roleMeta' | 'runConversation.errorCode'
  | 'runConversation.artifactEmpty' | 'runConversation.candidate'
  | 'runConversation.inputLabel' | 'runConversation.inputPlaceholder' | 'runConversation.send' | 'runConversation.sending'
  | 'runConversation.inputRequired' | 'runConversation.modelRequired' | 'runConversation.sendError'
  | 'runConversation.neutralBadge' | 'runConversation.submitted' | 'runConversation.toolStrip'
  | 'runConversation.stepDivider' | 'runConversation.statusUpdate' | 'runConversation.failureSentence'
  | 'runConversation.technicalDetails' | 'runConversation.showMore' | 'runConversation.showLess'
  | 'runConversation.continueHint' | 'runConversation.retryRun'
  | 'runConversation.status.running' | 'runConversation.status.queued' | 'runConversation.status.starting'
  | 'runConversation.status.succeeded' | 'runConversation.status.completed' | 'runConversation.status.failed'
  | 'runConversation.status.cancelled' | 'runConversation.status.unknown' | 'runConversation.status.not-started'
  | 'goal.taskMissing'
  | 'panel.runOverview.expand' | 'panel.runOverview.collapse'
  | 'brief.goalExpand' | 'brief.goalCollapse'
  | 'brief.failureArtifactMismatch' | 'brief.failureLaunch' | 'brief.failureGeneric'
  | 'redact.workspacePath'
  | 'console.noRunHint' | 'console.viewResults'
  | 'action.submitting' | 'action.requesting' | 'action.confirming' | 'action.archiving' | 'action.creatingConversation'
  | 'action.confirmStopped'
  | 'detail.collapse' | 'detail.expand' | 'pager.previous' | 'pager.next' | 'time.unknown'
  | 'collab.title' | 'collab.body'
  | 'panel.collab.title' | 'panel.collab.error' | 'panel.collab.revision' | 'panel.collab.revisionUnknown'
  | 'panel.collab.assignee' | 'panel.collab.unassigned' | 'panel.collab.assigneeInputLabel'
  | 'panel.collab.assigneePlaceholder' | 'panel.collab.assign' | 'panel.collab.assigning'
  | 'panel.collab.clearAssignee' | 'panel.collab.assignDone' | 'panel.collab.cleared'
  | 'panel.collab.edit' | 'panel.collab.titleLabel' | 'panel.collab.goalLabel' | 'panel.collab.goalEmpty'
  | 'panel.collab.save' | 'panel.collab.saving' | 'panel.collab.cancelEdit' | 'panel.collab.saved'
  | 'panel.collab.noChange' | 'panel.collab.titleRequired'
  | 'panel.collab.comments' | 'panel.collab.commentsError' | 'panel.collab.commentsEmpty'
  | 'panel.collab.commentMeta' | 'panel.collab.commentEdited' | 'panel.collab.commentWithdrawn'
  | 'panel.collab.commentInputLabel' | 'panel.collab.commentPlaceholder' | 'panel.collab.commentSubmit'
  | 'panel.collab.commentSubmitting' | 'panel.collab.commentPosted' | 'panel.collab.commentEmpty'
  | 'panel.collab.stale' | 'panel.collab.writeError'
  | 'settings.title' | 'settings.subtitle' | 'settings.identity' | 'settings.identityBadge'
  | 'settings.reviewFailed'
  | 'settings.form' | 'settings.operator' | 'settings.isolation' | 'settings.dataAuth' | 'settings.audit' | 'settings.auditHint'
  | 'settings.modelCatalog' | 'settings.modelCatalogHint' | 'audit.title' | 'audit.unavailable'
  | 'nav.decisions' | 'nav.audit' | 'nav.facts' | 'nav.spot-checks'
  | 'page.decisions.title' | 'page.decisions.subtitle' | 'page.decisions.total' | 'page.decisions.list'
  | 'page.decisions.empty' | 'page.decisions.error' | 'page.decisions.detailError'
  | 'panel.decision.title' | 'panel.decision.escalatedFlag' | 'panel.decision.rowLine'
  | 'panel.decision.status.PENDING' | 'panel.decision.status.ESCALATED' | 'panel.decision.status.DECIDED'
  | 'panel.decision.status.EXPIRED' | 'panel.decision.status.WITHDRAWN'
  | 'panel.decision.blocked.closed' | 'panel.decision.blocked.expired'
  | 'panel.decision.blocked.evidence' | 'panel.decision.blocked.counterEvidence'
  | 'panel.decision.code.DECISION_PACKAGE_CLOSED' | 'panel.decision.code.DECISION_PACKAGE_EXPIRED'
  | 'panel.decision.code.DECISION_ACTOR_NOT_ROUTED' | 'panel.decision.code.PLATFORM_AUTHORIZATION_DENIED'
  | 'panel.decision.code.PLATFORM_REQUEST_TIMEOUT'
  | 'panel.decision.side.for' | 'panel.decision.side.against' | 'panel.decision.side.both'
  | 'panel.decision.subject' | 'panel.decision.status' | 'panel.decision.recommendation'
  | 'panel.decision.validUntil' | 'panel.decision.waitPolicy'
  | 'panel.decision.evidence' | 'panel.decision.evidenceNone' | 'panel.decision.evidenceLine'
  | 'panel.decision.options' | 'panel.decision.optionNone' | 'panel.decision.optionLine'
  | 'panel.decision.rejected' | 'panel.decision.rejectedNone'
  | 'panel.decision.routing' | 'panel.decision.routingLine' | 'panel.decision.noEscalation'
  | 'panel.decision.escalatedAt' | 'panel.decision.manualDispatch'
  | 'panel.decision.decision' | 'panel.decision.decisionNone' | 'panel.decision.decisionLine'
  | 'panel.decision.evidenceSeen' | 'panel.decision.note' | 'panel.decision.notePlaceholder'
  | 'panel.decision.approve' | 'panel.decision.reject' | 'panel.decision.submitting'
  | 'panel.decision.withdrawReason' | 'panel.decision.withdraw'
  | 'panel.decision.assignee' | 'panel.decision.reassignReason' | 'panel.decision.reassign'
  | 'panel.decision.actionError'
  | 'panel.globalStop.title' | 'panel.globalStop.active' | 'panel.globalStop.activeYes'
  | 'panel.globalStop.activeNo' | 'panel.globalStop.epoch' | 'panel.globalStop.triggeredBy'
  | 'panel.globalStop.triggeredAt' | 'panel.globalStop.releasedBy' | 'panel.globalStop.releasedAt'
  | 'panel.globalStop.none' | 'panel.globalStop.banner' | 'panel.globalStop.error'
  | 'panel.globalStop.trigger' | 'panel.globalStop.reason' | 'panel.globalStop.triggerConfirm'
  | 'panel.globalStop.triggerAction' | 'panel.globalStop.release' | 'panel.globalStop.confirmationBy'
  | 'panel.globalStop.releaseReason' | 'panel.globalStop.releaseConfirm' | 'panel.globalStop.releaseAction'
  | 'panel.globalStop.submitting'
  | 'panel.globalStop.code.GLOBAL_STOP_ALREADY_ACTIVE' | 'panel.globalStop.code.GLOBAL_STOP_RELEASE_UNCONFIRMED'
  | 'panel.globalStop.code.GLOBAL_STOP_NOT_ACTIVE' | 'panel.globalStop.code.PLATFORM_AUTHORIZATION_DENIED'
  | 'page.audit.title' | 'page.audit.subtitle' | 'page.audit.total'
  | 'panel.audit.integrity' | 'panel.audit.integrityError' | 'panel.audit.continuous' | 'panel.audit.broken'
  | 'panel.audit.list' | 'panel.audit.error' | 'panel.audit.empty'
  | 'panel.audit.actionFilter' | 'panel.audit.actionPlaceholder' | 'panel.audit.search'
  | 'panel.audit.pager' | 'panel.audit.pageLine'
  | 'panel.audit.col.sequence' | 'panel.audit.col.createdAt' | 'panel.audit.col.actor'
  | 'panel.audit.col.action' | 'panel.audit.col.target' | 'panel.audit.col.details'
  | 'panel.audit.code.PLATFORM_AUTHORIZATION_DENIED' | 'panel.audit.code.PLATFORM_REQUEST_TIMEOUT'
  | 'panel.audit.completeness.title' | 'panel.audit.completeness.line' | 'panel.audit.completeness.ratio'
  | 'panel.audit.completeness.error'
  | 'panel.audit.autonomy.title' | 'panel.audit.autonomy.total' | 'panel.audit.autonomy.typeFilter'
  | 'panel.audit.autonomy.typePlaceholder' | 'panel.audit.autonomy.search' | 'panel.audit.autonomy.error'
  | 'panel.audit.autonomy.empty' | 'panel.audit.autonomy.pager' | 'panel.audit.autonomy.pageLine'
  | 'panel.audit.autonomy.col.sequence' | 'panel.audit.autonomy.col.at' | 'panel.audit.autonomy.col.actor'
  | 'panel.audit.autonomy.col.action' | 'panel.audit.autonomy.col.autonomyLevel'
  | 'panel.audit.autonomy.col.outcome' | 'panel.audit.autonomy.col.eventType'
  // ── 四轴事实页：按轴分开展示交付事实，不合并、不给业务结论 ──
  | 'page.facts.title' | 'page.facts.subtitle' | 'page.facts.packageId' | 'page.facts.packagePlaceholder'
  | 'page.facts.load' | 'page.facts.loading' | 'page.facts.error' | 'page.facts.packageRequired'
  | 'page.facts.code.PLATFORM_AUTHORIZATION_DENIED'
  | 'panel.facts.completeness' | 'panel.facts.completenessYes' | 'panel.facts.completenessNo'
  | 'panel.facts.axis.knowledgeState' | 'panel.facts.axis.audienceRelease'
  | 'panel.facts.axis.qcUat' | 'panel.facts.axis.clinicalApproval'
  | 'panel.facts.missing' | 'panel.facts.state' | 'panel.facts.released' | 'panel.facts.releasedYes'
  | 'panel.facts.releasedNo' | 'panel.facts.revision' | 'panel.facts.records'
  | 'panel.facts.recordsEmpty' | 'panel.facts.col.state' | 'panel.facts.col.detail'
  | 'panel.facts.col.recordedBy' | 'panel.facts.col.recordedAt'
  | 'panel.facts.state.knowledgeState.CANDIDATE' | 'panel.facts.state.knowledgeState.ACTIVE'
  | 'panel.facts.state.knowledgeState.CONFLICT' | 'panel.facts.state.knowledgeState.SUPERSEDED'
  | 'panel.facts.state.knowledgeState.REVOKED'
  | 'panel.facts.state.qcUat.NOT_RUN' | 'panel.facts.state.qcUat.PASSED' | 'panel.facts.state.qcUat.FAILED'
  | 'panel.facts.state.clinicalApproval.NOT_SUBMITTED' | 'panel.facts.state.clinicalApproval.APPROVED'
  | 'panel.facts.state.clinicalApproval.REJECTED'
  // ── 抽检页：只读样本与影响范围，不给裁决入口，也不给业务结论色 ──
  | 'page.spotChecks.title' | 'page.spotChecks.subtitle' | 'page.spotChecks.list' | 'page.spotChecks.total'
  | 'page.spotChecks.empty' | 'page.spotChecks.loading' | 'page.spotChecks.error'
  | 'page.spotChecks.previous' | 'page.spotChecks.next'
  | 'page.spotChecks.code.PLATFORM_AUTHORIZATION_DENIED'
  | 'panel.spotChecks.stateFilter' | 'panel.spotChecks.stateAny'
  | 'panel.spotChecks.sourceFilter' | 'panel.spotChecks.sourceAny'
  | 'panel.spotChecks.col.sampleId' | 'panel.spotChecks.col.source' | 'panel.spotChecks.col.subject'
  | 'panel.spotChecks.col.level' | 'panel.spotChecks.col.reason' | 'panel.spotChecks.col.status'
  | 'panel.spotChecks.col.sampledAt' | 'panel.spotChecks.col.affected'
  | 'panel.spotChecks.col.runId' | 'panel.spotChecks.col.packageId' | 'panel.spotChecks.col.workId'
  | 'panel.spotChecks.col.state' | 'panel.spotChecks.noWork'
  | 'panel.spotChecks.affectedShow' | 'panel.spotChecks.affectedHide'
  | 'panel.spotChecks.affectedRuns' | 'panel.spotChecks.affectedRunsEmpty'
  | 'panel.spotChecks.affectedPackages' | 'panel.spotChecks.affectedPackagesEmpty'
  | 'panel.spotChecks.affectedLoading' | 'panel.spotChecks.affectedError'
  | 'panel.spotChecks.status.PENDING' | 'panel.spotChecks.status.CORRECT' | 'panel.spotChecks.status.MISJUDGED'
  | 'panel.spotChecks.source.DECISION_AUDIT' | 'panel.spotChecks.source.DECISION_PACKAGE'
  | 'panel.spotChecks.source.AUTO_DISPOSITION'
  | 'panel.spotChecks.reason.RANDOM' | 'panel.spotChecks.reason.HIGH_APPROVAL_RATE'
  | 'panel.spotChecks.reason.SHORT_REVIEW' | 'panel.spotChecks.reason.ABNORMAL_DISPOSITION'
  // ── 训练控制器（U-01～U-04）：项目登记与基线、轮次控制台、逐臂与增量 ──
  | 'page.training.title' | 'page.training.subtitle' | 'page.training.error'
  | 'panel.training.projects' | 'panel.training.projectEmpty' | 'panel.training.projectLine'
  | 'panel.training.refresh' | 'panel.training.selectProject'
  | 'panel.training.u01.title' | 'panel.training.codeName' | 'panel.training.controlledDir'
  | 'panel.training.inputs' | 'panel.training.inputLogicalName' | 'panel.training.inputSha256'
  | 'panel.training.inputType' | 'panel.training.addInput' | 'panel.training.removeInput'
  | 'panel.training.masterDigest' | 'panel.training.masterDigestHint'
  | 'panel.training.masterDigestPresent' | 'panel.training.masterDigestAbsent'
  | 'panel.training.missing' | 'panel.training.register' | 'panel.training.registering' | 'panel.training.registered'
  | 'panel.training.u02.title' | 'panel.training.baselineValue' | 'panel.training.baselineHash'
  | 'panel.training.baselineEditable' | 'panel.training.baselineMissing'
  | 'panel.training.freeze' | 'panel.training.frozen' | 'panel.training.frozenAt'
  | 'panel.training.recompute' | 'panel.training.recomputed' | 'panel.training.onlyRecompute'
  | 'panel.training.saving'
  | 'panel.training.u03.title' | 'panel.training.rounds' | 'panel.training.roundEmpty'
  | 'panel.training.roundKind' | 'panel.training.createRound' | 'panel.training.roundLine'
  | 'panel.training.roundError' | 'panel.training.missingGates' | 'panel.training.gatesClear'
  | 'panel.training.transition' | 'panel.training.transitionAction' | 'panel.training.transitioned'
  | 'panel.training.stop' | 'panel.training.stopAction' | 'panel.training.stopEvent' | 'panel.training.stopped'
  | 'panel.training.acceptance' | 'panel.training.acceptanceAction' | 'panel.training.acceptanceKey'
  | 'panel.training.acceptanceVerdict' | 'panel.training.acceptanceSaved'
  | 'panel.training.processAudit' | 'panel.training.processAuditDone' | 'panel.training.processAuditPending'
  | 'panel.training.processAuditMark' | 'panel.training.processAuditUndo' | 'panel.training.processAuditSaved'
  | 'panel.training.coverage' | 'panel.training.coverageHint' | 'panel.training.coverageLine'
  | 'panel.training.coverageSet' | 'panel.training.coverageSaved'
  | 'panel.training.roundInvalid' | 'panel.training.closeProgress'
  | 'panel.training.closeEnabled' | 'panel.training.closeDisabled'
  | 'panel.training.u04.title' | 'panel.training.arms' | 'panel.training.armEmpty'
  | 'panel.training.armLine' | 'panel.training.armSelect'
  | 'panel.training.planArm' | 'panel.training.planArmAction' | 'panel.training.knowledgeMode'
  | 'panel.training.armPlanned'
  | 'panel.training.armBinding' | 'panel.training.armBindingMissing'
  | 'panel.training.bindRunId' | 'panel.training.bindManifest' | 'panel.training.bindTaskBook'
  | 'panel.training.bindModelSelection' | 'panel.training.bindRuntimeBundle' | 'panel.training.bindScorer'
  | 'panel.training.bindSnapshot' | 'panel.training.armBind' | 'panel.training.armBound'
  | 'panel.training.armScore' | 'panel.training.armScoreAction' | 'panel.training.armScored'
  | 'panel.training.metricName' | 'panel.training.metricValue' | 'panel.training.metricRequired'
  | 'panel.training.addMetric' | 'panel.training.removeMetric'
  | 'panel.training.delta' | 'panel.training.deltaAction' | 'panel.training.deltaMetric'
  | 'panel.training.deltaLine' | 'panel.training.deltaError'
  | 'panel.training.stale' | 'panel.training.writeError'
  // ── 训练控制器本轮新增（U-01 脱敏状态 / ALS 豁免、U-04 差异复盘、U-06 评分报告、评分列）──
  | 'panel.training.desensStatus'
  | 'panel.training.desens.CLEAN' | 'panel.training.desens.PENDING' | 'panel.training.desens.RESIDUAL'
  | 'panel.training.als.title' | 'panel.training.als.reason'
  | 'panel.training.als.save' | 'panel.training.als.saved'
  | 'panel.training.als.PENDING' | 'panel.training.als.EXEMPT' | 'panel.training.als.REQUIRED'
  | 'panel.training.projectInputLine'
  | 'panel.training.scoreColumn'
  | 'panel.training.column.baseline' | 'panel.training.column.regression' | 'panel.training.column.blind'
  | 'panel.training.gateReasonsLine'
  | 'panel.training.classification.title' | 'panel.training.classification.selectProject'
  | 'panel.training.classification.round' | 'panel.training.classification.noRound'
  | 'panel.training.classification.progressFallback' | 'panel.training.classification.progressRecorded'
  | 'panel.training.classification.formTitle' | 'panel.training.classification.itemId'
  | 'panel.training.classification.category' | 'panel.training.classification.disposition'
  | 'panel.training.classification.evidence' | 'panel.training.classification.evidenceHint'
  | 'panel.training.classification.record' | 'panel.training.classification.empty'
  | 'panel.training.category.projectException' | 'panel.training.category.businessMisjudgment'
  | 'panel.training.category.toolBug' | 'panel.training.category.scoringBug'
  | 'panel.training.category.templateIssue' | 'panel.training.category.transferableMethod'
  | 'panel.training.disposition.ticket' | 'panel.training.disposition.scorerRevision'
  | 'panel.training.disposition.projectScope' | 'panel.training.disposition.candidate'
  | 'panel.training.scoreReport.title' | 'panel.training.scoreReport.selectProject'
  | 'panel.training.scoreReport.round' | 'panel.training.scoreReport.noRound'
  | 'panel.training.scoreReport.invalidRound' | 'panel.training.scoreReport.metric'
  | 'panel.training.scoreReport.precisionRow' | 'panel.training.scoreReport.recallRow'
  | 'panel.training.scoreReport.falsePositiveRow'
  | 'panel.training.scoreReport.baselineVersion' | 'panel.training.scoreReport.baselineHash'
  | 'panel.training.scoreReport.scorerVersion'
  | 'panel.training.scoreReport.gateStage' | 'panel.training.scoreReport.gateGeneralization'
  | 'panel.training.scoreReport.gateThreshold' | 'panel.training.scoreReport.gateFailures'
  | 'panel.training.scoreReport.gatePassed' | 'panel.training.scoreReport.gateFailed'
  | 'panel.training.scoreReport.verdict' | 'panel.training.scoreReport.missing'
  | 'panel.training.scoreReport.noData'
  | 'panel.training.falsePositive.omission' | 'panel.training.falsePositive.fabrication'
  | 'panel.training.falsePositive.duplication';

const STATUS_KEYS: Record<string, CopyKey> = {
  QUEUED: 'status.QUEUED',
  STARTING: 'status.STARTING',
  RUNNING: 'status.RUNNING',
  WAITING_FOR_USER: 'status.WAITING_FOR_USER',
  FINALIZING: 'status.FINALIZING',
  CANCELLING: 'status.CANCELLING',
  SUCCEEDED: 'status.SUCCEEDED',
  FAILED: 'status.FAILED',
  CANCELLED: 'status.CANCELLED',
  UNKNOWN: 'status.UNKNOWN',
};

const COPY: Record<Locale, Partial<Record<CopyKey, string>>> = {
  'zh-CN': {
    "events.title": "运行事件历史",
    "events.description": "控制面持久化的状态转移；数量为已加载 / 总数，? 表示总数未知。",
    "events.incomplete": "读取失败；已显示记录可能不完整。",
    "events.partial": "仅显示部分历史，请加载更多。",
    "events.complete": "已加载核对时的全部历史。",
    "restore.unavailable": "上次打开的视图不可用；未重建内容，已清除失效坐标。",
    "restore.transient": "暂时无法恢复视图；已保留坐标，请刷新重试。",
    "restore.domain": "此工作缺少执行环境绑定，暂无法关联对话提交记录。",
    "restore.archived": "这项工作已归档；已打开只读详情，不会重建对话。",
    "restore.unbound": "这项工作尚未绑定专属对话；已打开详情页，可在此创建或绑定。",
    "runSession.unavailableTitle": "运行会话不可载入",
    "runSession.missing": "这次运行没有记录原生会话（可能不是原生运行，或结果未携带会话 id）。",
    "runSession.unknown": "当前宿主不识别该运行会话（它可能属于另一个 home，或已被删除）。",
    "runSession.released": "该运行会话的引用已释放，无法在当前视图挂载。",
    "runSession.unavailable": "运行会话暂时不可载入。",
    "runSession.projected": "该运行在不同执行域执行；对话以运行投影展示，不跨 home 挂载宿主会话。",
    "runHistory.title": "运行历史",
    "runHistory.open": "打开运行",
    "runHistory.opening": "正在打开该运行的原生会话…",
    "runHistory.unavailableHint": "该运行的记录仍在右侧卡片中。",
    "runHistory.empty": "此工作还没有执行记录。",
    "runHistory.sessionChat": "会话对话",
    "runHistory.sessionChatHint": "绑定会话的实时问答",
    "runHistory.runPrefix": "运行",
    "runConversation.title": "运行对话",
    "runConversation.projectedBadge": "运行投影",
    "runConversation.readOnly": "只读结果",
    "runConversation.projectedHint": "该运行在独立执行域执行，下面的对话由运行记录投影得到。",
    "runConversation.empty": "该运行没有对话记录",
    "runConversation.loading": "正在读取运行对话…",
    "runConversation.loadError": "无法读取运行对话：{message}",
    "runConversation.retry": "重试",
    "runConversation.noItems": "该运行还没有记录条目。",
    "runConversation.kind.input": "目标",
    "runConversation.kind.status": "状态",
    "runConversation.kind.step": "步骤",
    "runConversation.kind.activity": "AI 工作过程",
    "runConversation.kind.result": "结果",
    "runConversation.kind.failure": "失败原因",
    "runConversation.kind.artifact": "成果",
    "runConversation.stepMeta": "步骤 {stepId}",
    "runConversation.roleMeta": "角色 {roleId}",
    "runConversation.errorCode": "错误码 {code}",
    "runConversation.artifactEmpty": "成果信息未记录",
    "runConversation.candidate": "候选（未生效）",
    "runConversation.inputLabel": "继续输入",
    "runConversation.inputPlaceholder": "发送将创建新的运行",
    "runConversation.send": "发送",
    "runConversation.sending": "正在发起…",
    "runConversation.inputRequired": "请输入要发送的内容。",
    "runConversation.modelRequired": "没有可用模型，无法发起运行；请先在设置中登记模型目录。",
    "runConversation.sendError": "发起运行失败：{message}",
    "runConversation.neutralBadge": "运行记录",
    "runConversation.submitted": "已提交任务",
    "runConversation.toolStrip": "AI 工作过程 · {count} 步",
    "runConversation.stepDivider": "执行步骤",
    "runConversation.statusUpdate": "运行状态更新",
    "runConversation.status.running": "运行中",
    "runConversation.status.queued": "已排队",
    "runConversation.status.starting": "启动中",
    "runConversation.status.succeeded": "已完成",
    "runConversation.status.completed": "已完成",
    "runConversation.status.failed": "失败",
    "runConversation.status.cancelled": "已停止",
    "runConversation.status.unknown": "结果未知",
    "runConversation.status.not-started": "未启动",
    "goal.taskMissing": "未填写任务",
    "runConversation.failureSentence": "运行失败，可重试。",
    "runConversation.technicalDetails": "技术详情",
    "runConversation.showMore": "展开全部",
    "runConversation.showLess": "收起",
    "runConversation.continueHint": "发送将创建新的运行。",
    "runConversation.retryRun": "重试运行",
    "console.noRunHint": "还没有运行记录——发送第一条消息开始工作。",
    "console.viewResults": "查看成果",
    "action.confirmStopped": "确认已停止",
    "action.submitting": "提交中…",
    "action.requesting": "请求中…",
    "action.confirming": "确认中…",
    "action.archiving": "归档中…",
    "action.creatingConversation": "正在创建对话…",
    "detail.collapse": "收起详情",
    "detail.expand": "详情",
    "pager.previous": "上一页",
    "pager.next": "下一页",
    "time.unknown": "时间未记录",
    "collab.title": "协作",
    "collab.body": "分派负责人、修改标题与目标、发表评论都在工作详情页的「工作协作」里完成；并发修改以修订号保护，过期写入会被拒绝并刷新。",
    "panel.collab.title": "工作协作",
    "panel.collab.error": "无法读取该工作的协作信息：{message}",
    "panel.collab.revision": "修订 {revision}",
    "panel.collab.revisionUnknown": "未报告修订号；写入前请刷新。",
    "panel.collab.assignee": "负责人：{assignee}",
    "panel.collab.unassigned": "未分派",
    "panel.collab.assigneeInputLabel": "负责人标识",
    "panel.collab.assigneePlaceholder": "输入负责人标识",
    "panel.collab.assign": "分派",
    "panel.collab.assigning": "分派中…",
    "panel.collab.clearAssignee": "清空负责人",
    "panel.collab.assignDone": "负责人已更新。",
    "panel.collab.cleared": "已清空负责人。",
    "panel.collab.edit": "编辑标题与目标",
    "panel.collab.titleLabel": "标题",
    "panel.collab.goalLabel": "目标",
    "panel.collab.goalEmpty": "未记录目标",
    "panel.collab.save": "保存",
    "panel.collab.saving": "保存中…",
    "panel.collab.cancelEdit": "取消",
    "panel.collab.saved": "标题与目标已保存。",
    "panel.collab.noChange": "没有需要保存的改动。",
    "panel.collab.titleRequired": "标题不能为空。",
    "panel.collab.comments": "评论",
    "panel.collab.commentsError": "无法读取该工作的评论：{message}",
    "panel.collab.commentsEmpty": "该工作还没有评论。",
    "panel.collab.commentMeta": "{author} · {at}",
    "panel.collab.commentEdited": "已编辑",
    "panel.collab.commentWithdrawn": "已撤回",
    "panel.collab.commentInputLabel": "发表评论",
    "panel.collab.commentPlaceholder": "写下对这一工作的说明或决定",
    "panel.collab.commentSubmit": "发表",
    "panel.collab.commentSubmitting": "发表中…",
    "panel.collab.commentPosted": "评论已发表。",
    "panel.collab.commentEmpty": "评论内容不能为空。",
    "panel.collab.stale": "已被他人修改，已刷新。",
    "panel.collab.writeError": "操作失败：{message}",
    "settings.title": "平台设置",
    "settings.subtitle": "执行模型、平台连接与运行状态。业务平台独立维护，执行引擎通过版本化适配层接入。",
    "settings.reviewFailed": "复核未通过：该候选可能已被他人处理或修订号已变化，请刷新后重试。",
    "settings.identity": "身份与部署",
    "settings.identityBadge": "单操作者部署",
    "settings.form": "部署形态",
    "settings.operator": "操作者",
    "settings.isolation": "隔离",
    "settings.dataAuth": "数据授权",
    "settings.audit": "审计",
    "settings.auditHint": "所有操作记入审计链，可导出核对；审计辅助追溯，不是电子签名。",
    "settings.modelCatalog": "模型目录",
    "settings.modelCatalogHint": "目录只列出经部署登记并接入的模型；选择随运行冻结，切换不会改写已有记录。",
    "audit.title": "查看审计",
    "audit.unavailable": "审计未接入",
    'home.recent': "最近工作",
    'home.search': "按标题搜索工作",
    'home.clearSearch': "清除搜索",
    'home.filter': "按状态筛选",
    'home.active': "进行中",
    'home.archived': "已归档",
    'home.allStates': "全部状态",
    'home.sort': "排序方式",
    'home.activity': "最近活动",
    'home.name': "工作名称",
    'home.byProject': "按项目",
    'home.reset': "重置工作筛选",
    'home.work': "工作",
    'home.app': "专业应用",
    'home.run': "最近已知运行",
    'home.actions': "操作",
    'home.more': "加载更多",
    'home.loading': "正在加载…",
    'home.serverSort': "结果按最近活动排序",
    'home.noMatches': "没有匹配的工作。换个关键词，或放宽筛选。",
    'home.querying': "正在读取工作…",
    'home.empty': "还没有工作。新建一项即可开始。",
    'home.noActive': "没有进行中的工作。",
    'home.retry': "重试",
    'home.end': "没有更多结果",
    'home.new': "＋ 新建工作",
    'home.newLabel': "新建工作",
    'home.recentOpened': "最近打开",
    'home.noRecent': "还没有工作记录。新建工作后，最近打开会出现在这里。",
    'home.navLandmark': "企业导航",
    'home.projectFilter': "按项目筛选",
    'home.allProjects': "所有项目",
    'home.appFilter': "按应用筛选",
    'home.allApps': "所有应用",
    'home.workspaceFilter': "空间",
    'home.allWorkspaces': "全部空间",
    'home.batchFilter': "按批次筛选",
    'home.allBatches': "所有批次",
    'home.failure': "查看失败",
    'home.details': "详情",
    'home.noRun': "暂无运行状态",
    'home.opening': "正在打开工作…",
    'home.priority': "优先处理",
    'home.failedHint': "打开工作，查看最近已知运行的失败详情。",
    'home.todoHint': "这项工作有一条待你处理的事项。",
    'home.openTodo': "查看待办",
    'home.context': "项目与待办",
    'home.noProjects': "尚未创建项目。",
    'home.todosUnavailable': "暂未获取待办。",
    'home.noTodos': "没有待你处理的事项。",
    'home.allTodos': "查看全部待办",
    'home.loadError': "无法读取工作列表",
    'home.limit': "已达到加载上限，请缩小搜索范围",
    'home.partial': "已加载的工作中没有匹配项",
    'home.shown': "显示",
    'home.loaded': "已加载",
    'nav.works': '我的工作',
    'nav.sessions': '历史会话',
    'nav.projects': '项目空间',
    'nav.apps': '应用中心',
    'nav.pending': '待我处理',
    'nav.coverage': '覆盖矩阵',
    'nav.training': '训练控制器',
    'nav.settings': '平台设置',
    'side.expand': '展开导航',
    'side.collapse': '收起导航',
    'side.drawerLabel': '企业导航',
    'side.pendingBadge': '待我处理 {count} 项',
    'home.connDown': '平台未连接',
    'action.refresh': '刷新',
    'action.back': '返回',
    'action.open': '打开',
    'action.create': '创建工作',
    'action.next': '下一步',
    'action.previous': '上一步',
    'action.cancel': '取消',
    'action.openSession': '打开会话',
    'session.viewTabs': '会话视图',
    'action.viewDetail': '查看工作详情',
    'action.stop': '请求停止',
    'action.enterChat': '进入对话',
    'action.archive': '归档工作',
    'action.retry': '重试',
    'brief.generated': '{time} 生成',
    'brief.format.workbook': '工作簿',
    'brief.format.table': '表格',
    'brief.format.document': '文档',
    'brief.format.script': '脚本',
    'brief.goalExpand': '查看完整任务书',
    'brief.goalCollapse': '收起任务书',
    'brief.failureArtifactMismatch': '运行启动失败：工作区插件工件校验不一致。',
    'brief.failureLaunch': '运行启动失败：执行器未能启动工作进程。',
    'brief.failureGeneric': '运行失败：具体原因见技术详情。',
    'redact.workspacePath': '工作区内路径',
    'brief.format.file': '文件',
    'desk.crumbDetail': '工作详情',
    'desk.crumbSession': '工作会话',
    'desk.searchGlobal': '全局搜索',
    'desk.tools': '工具菜单',
    'desk.menuRefresh': '刷新平台数据',
    'desk.menuCompact': '紧凑布局',
    'desk.menuExpert': '专家诊断',
    'desk.connected': '平台已连接',
    'desk.brandSuffix': '工作台',
    'review.title': '业务复核',
    'review.request': '发起复核',
    'review.approve': '复核通过',
    'review.reject': '驳回',
    'status.QUEUED': '已排队',
    'status.STARTING': '正在启动',
    'status.RUNNING': '运行中',
    'status.WAITING_FOR_USER': '等待答复',
    'status.FINALIZING': '正在结算',
    'status.CANCELLING': '正在停止',
    'status.SUCCEEDED': '已完成',
    'status.FAILED': '失败',
    'status.CANCELLED': '已取消',
    'status.UNKNOWN': '结果未知',
    'label.lastUpdated': '最后更新',
    'label.language': '界面语言',
    'label.timeZone': '时区',
    'hint.creatingConversation': '正在为本工作创建专属对话…',
    'desk.index': '工作索引',
    'desk.filters': '筛选',
    'desk.rowLabel': '查看「{title}」的工作摘要',
    'desk.current': '当前对话',
    'desk.backToIndex': '返回工作索引',
    'desk.emptyTitle': '还没有选择工作',
    'brief.project': '项目',
    'brief.application': '专业应用',
    'brief.enter': '进入工作会话',
    'brief.viewRuns': '查看运行记录',
    'brief.needsReview': '待复核',
    'brief.recentRun': '最近一次运行',
    'brief.noRuns': '这项工作还没有运行记录。',
    'brief.noRunsHint': '普通对话没有登记文件是正常情况。',
    'brief.runsError': '无法定位运行记录',
    'brief.artifacts': '工作底稿',
    'brief.artifactCount': '{count} 个文件',
    'brief.noArtifacts': '本次运行未登记文件。',
    'brief.noRunArtifacts': '还没有可定位的运行；普通对话没有登记文件是正常情况。',
    'brief.artifactsError': '无法读取成果',
    'brief.download': '下载文件',
    'brief.downloadFailed': '下载失败',
    'brief.sealed': '已封存',
    'brief.unsealed': '待封存',
    'brief.genericFile': '文件',
    'brief.latestActivity': '最新活动',
    'brief.noEvents': '该运行还没有记录事件。',
    'brief.noActivity': '有运行记录后，这里会显示最新活动。',
    'brief.eventsError': '无法读取活动',
    'brief.pending': '待你处理',
    'brief.archived': '这项工作已归档；记录与成果仍可查看。',
    'brief.showAll': '查看全部 {count} 项',
    'brief.collapse': '收起',
    'rail.currentRun': '当前运行',
    'rail.pending': '待处理',
    'rail.files': '文件成果',
    'rail.runs': '运行记录',
    'rail.launch': '发起执行',
    'rail.materials': '工作资料',
    'panel.formation.title': '队形与步骤',
    'panel.formation.cancelRequested': '已请求取消',
    'panel.formation.error': '无法读取该工作的队形：{message}',
    'panel.formation.notFound': '尚未生成队形：该工作还没有发起运行。',
    'panel.formation.start': '发起队形',
    'panel.formation.starting': '发起中…',
    'panel.formation.plan': '计划 {planId} · 版本 {revision}',
    'panel.formation.scenario': '场景 {scenarioId} · 最大并发 {count}',
    'panel.formation.steps': '步骤',
    'panel.formation.empty': '该工作还没有队形步骤。',
    'panel.formation.stepLine': '步骤 {stepId} · 岗位 {roleId} · {kind} · {state} · 尝试 {attempts} 次',
    'panel.formation.degradations': '降级记录',
    'panel.formation.noDegradations': '没有降级记录。',
    'panel.formation.degradationLine': '步骤 {stepId}：{fromRoleId} → {degradedTo} · {vacancy}',
    'panel.formation.vacancyNoted': '缺岗已标注',
    'panel.formation.vacancyUnnoted': '缺岗未标注',
    'panel.formation.resolutions': '裁定记录',
    'panel.formation.noResolutions': '没有 UNKNOWN 裁定记录。',
    'panel.formation.resolutionLine': '步骤 {stepId}：收口为 {disposition} · 证据 {evidenceRef}',
    'panel.formation.kind.lead': '主笔',
    'panel.formation.kind.contribution': '供稿',
    'panel.formation.kind.integration': '整合',
    'panel.formation.kind.review': '复核',
    'panel.formation.state.PENDING': '待启动',
    'panel.formation.state.RUNNING': '运行中',
    'panel.formation.state.UNKNOWN': '结果未知',
    'panel.formation.state.DONE': '已完成',
    'panel.formation.state.FAILED': '失败',
    'panel.formation.state.CANCELLED': '已取消',
    'panel.formation.state.SKIPPED': '已跳过',
    'panel.formation.state.DEGRADED': '已降级',
    'panel.formation.disposition.FAILED': '失败',
    'panel.formation.disposition.DONE': '完成',
    'panel.usage.title': '用量与成本',
    'panel.usage.error': '无法读取该工作的用量：{message}',
    'panel.usage.unknown': '未知',
    'panel.usage.statusLine': '报告状态：{status}',
    'panel.usage.reportCount': '报告份数 {count}',
    'panel.usage.byRole': '按角色',
    'panel.usage.noByRole': '没有按角色的用量报告。',
    'panel.usage.roleLine': '岗位 {key} · {count} 份报告',
    'panel.usage.byModel': '按模型',
    'panel.usage.noByModel': '没有按模型的用量报告。',
    'panel.usage.modelLine': '模型 {key} · {count} 份报告',
    'panel.usage.inputTokens': '输入 token',
    'panel.usage.outputTokens': '输出 token',
    'panel.usage.toolCalls': '工具调用',
    'panel.usage.queueMs': '排队毫秒',
    'panel.usage.serviceMs': '服务毫秒',
    'panel.usage.validationCost': '校验成本',
    'panel.usage.failures': '失败次数',
    'panel.usage.recalls': '召回次数',
    'panel.usage.status.REPORTED': '已报告',
    'panel.usage.status.PARTIAL': '部分报告',
    'panel.usage.status.UNKNOWN': '未知',
    'panel.diagnosis.title': '运行诊断',
    'panel.diagnosis.error': '无法读取运行诊断：{message}',
    'panel.diagnosis.generatedAt': '生成于 {at}',
    'panel.diagnosis.byState': '按运行状态',
    'panel.diagnosis.byRole': '按角色',
    'panel.diagnosis.byProject': '按项目',
    'panel.diagnosis.empty': '该维度没有记录。',
    'panel.diagnosis.countLine': '{key} · {count}',
    'panel.diagnosis.recentFailures': '最近失败',
    'panel.diagnosis.noFailures': '没有记录的失败。',
    'panel.diagnosis.failureLine': '运行 {runId} · {at} · {code}',
    'panel.plan.title': '计划活动',
    'panel.plan.trimmed': '已按权限裁剪 {count} 项',
    'panel.plan.error': '无法读取该工作的计划活动：{message}',
    'panel.plan.notFound': '尚未生成计划：该工作还没有发起运行。',
    'panel.plan.goals': '目标与岗位',
    'panel.plan.noGoals': '没有可见的角色目标。',
    'panel.plan.goalLine': '岗位 {roleId}：{goal}{project}',
    'panel.plan.projectSuffix': '（项目 {projectId}）',
    'panel.plan.versions': '计划版序列',
    'panel.plan.noVersions': '没有计划版记录。',
    'panel.plan.versionLine': '第 {revision} 版 · 触发证据：{evidence}',
    'panel.plan.versionNoEvidence': '第 {revision} 版 · 未记录触发证据',
    'panel.plan.decisionSummary': '决策理由摘要',
    'panel.plan.decisionNone': '没有可见的决策理由摘要。',
    'panel.plan.owned': '待本人承担的决定',
    'panel.plan.ownedHint': '决定包只经待办路由给对应岗位现任；证据、反方证据与被否方案在待办的决定包里查看，本面板不代行裁决，也不显示受限标题或统计。',
    'panel.plan.basis': '专业依据（已执行的工具结果）',
    'panel.plan.noBasis': '没有已执行的工具结果。',
    'panel.plan.suggested': '模型建议（未执行）',
    'panel.plan.noSuggested': '没有模型建议。',
    'panel.plan.evidenceLine': '{name} · {origin}',
    'panel.plan.gaps': '未决输入（知识缺口）',
    'panel.plan.noGaps': '没有待补的知识缺口。',
    'panel.plan.observed': '已观察结果',
    'panel.plan.noObserved': '还没有已观察结果。',
    'panel.plan.changeOrStop': '改策或停止原因',
    'panel.plan.changeOrStopNone': '没有记录改策或停止原因。',
    'panel.plan.artifacts': '工件与复核结论',
    'panel.plan.noArtifacts': '没有工件记录。',
    'panel.plan.artifactLine': '工件 {artifactId} · 修订 {revision} · 复核：{conclusion}{superseded}',
    'panel.plan.artifactNoConclusion': '未记录',
    'panel.plan.artifactSuperseded': ' · 新版指向 {artifactId}',
    'panel.reassign.title': '计划改派',
    'panel.reassign.error': '无法读取该工作的计划：{message}',
    'panel.reassign.planLine': '计划 {planId} · 当前修订 {revision}',
    'panel.reassign.steps': '步骤',
    'panel.reassign.empty': '计划里没有步骤。',
    'panel.reassign.stepLine': '步骤 {stepId} · 岗位 {roleId} · {state}',
    'panel.reassign.state.not-started': '未启动',
    'panel.reassign.state.queued': '已排队定序',
    'panel.reassign.state.running': '运行中',
    'panel.reassign.roleInputLabel': '步骤 {stepId} 的新岗位',
    'panel.reassign.addChange': '加入改派',
    'panel.reassign.collected': '已收集的改派',
    'panel.reassign.noChanges': '还没有加入改派。',
    'panel.reassign.changeLine': '步骤 {stepId}：{fromRoleId} → {toRoleId}',
    'panel.reassign.remove': '移除',
    'panel.reassign.preview': '预览',
    'panel.reassign.confirm': '确认改派',
    'panel.reassign.submitting': '正在提交改派…',
    'panel.reassign.submitError': '改派提交失败：{message}',
    'panel.reassign.previewSummary': '将生效的改派（{count} 项）',
    'panel.reassign.summaryLine': '步骤 {stepId}：{fromRoleId} → {toRoleId}',
    'panel.reassign.newRevision': '改派后计划修订号：{revision}',
    'panel.reassign.fail.PLAN_REVISION_CONFLICT': '计划修订号已变化，预览作废；请重新读取后再改派。',
    'panel.reassign.fail.STEP_NOT_FOUND': '改派引用了计划里不存在的步骤，已按视图模型拒改。',
    'panel.reassign.fail.STEP_ALREADY_STARTED': '只能改派未启动的步骤，已启动的步骤被拒改。',
    'panel.issues.title': '问题',
    'panel.issues.error': '无法读取该工作的问题清单：{message}',
    'panel.issues.empty': '该工作没有记录问题。',
    'panel.issues.category.clarification': '澄清',
    'panel.issues.category.native-authorization': '原生授权',
    'panel.issues.category.environment-failure': '环境故障',
    'panel.issues.category.business-review': '业务复核',
    'panel.issues.tier': '档位 {tier}',
    'panel.issues.ownerLine': '责任人 {owner}',
    'panel.issues.metaLine': '来源运行 {runId} · 修订 {revision}',
    'panel.issues.metaNoRun': '修订 {revision}',
    'panel.issues.answerLine': '回答 · 修订 {revision}：{answer}',
    'panel.issues.todoOnly': '只看 A1 待办',
    'panel.issues.todoOnlyEmpty': '当前没有 A1 待办。',
    'panel.issues.key': '键 {key}',
    'panel.issues.declared': '已声明分类',
    'panel.issues.undeclared': '未声明分类',
    'panel.issues.owningSide': '归属方 {side}',
    'panel.issues.assignee': '负责人 {assignee}',
    'panel.issues.answerInputLabel': '回答发现项 {key}',
    'panel.issues.answerSubmit': '提交回答',
    'panel.issues.answerSubmitting': '提交中…',
    'panel.issues.answerStale': '该发现项已被他人更新，请刷新后重试：{message}',
    'panel.issues.answerFailed': '回答提交失败：{message}',
    'panel.issues.answerUnbound': '该发现项未绑定运行，暂不能提交回答。',
    'panel.citations.title': '知识引用',
    'panel.citations.incomplete': '引用不完整',
    'panel.citations.error': '无法读取该运行的知识引用：{message}',
    'panel.citations.empty': '该运行没有记录知识引用。',
    'panel.citations.elementLine': '{element}：{value}',
    'panel.model-route.title': '模型路由',
    'panel.model-route.state': '路由状态：{state}',
    'panel.model-route.facts': '路由事实',
    'panel.model-route.factLine': '{fact}：{value}',
    'panel.model-route.factTrue': '是',
    'panel.model-route.factFalse': '否',
    'panel.model-route.factAbsent': '未提供',
    'panel.model-route.error': '无法读取该运行的模型路由：{message}',
    'panel.execution-environment.title': '执行环境',
    'panel.execution-environment.unavailable': '该运行没有记录执行目录。',
    'panel.execution-environment.fieldLine': '{field}：{value}',
    'panel.execution-environment.error': '无法读取该运行的执行环境：{message}',
    'panel.execution-environment.unprovided': '控制面未提供执行环境信息。',
    'panel.execution-environment.isolation': '隔离方式',
    'panel.runOverview.title': '运行总览',
    'panel.runOverview.goal': '目标',
    'panel.runOverview.plan': '计划',
    'panel.runOverview.decision': '决策理由',
    'panel.runOverview.evidence': '工具证据',
    'panel.runOverview.gaps': '缺口',
    'panel.runOverview.stop': '停止原因',
    'panel.runOverview.none': '未记录',
    'panel.runOverview.error': '无法读取运行总览：{message}',
    'panel.runOverview.planLine': '修订 {revision} · 触发证据：{evidence}',
    'panel.runOverview.evidenceLine': '{name}（{origin}）',
    'panel.runOverview.originUnknown': '来源未记录',
    'panel.runOverview.expand': '展开运行概览',
    'panel.runOverview.collapse': '收起总览',
    'panel.residency.title': '区域驻留',
    'panel.residency.region': '所在区域',
    'panel.residency.release': '发布驻留',
    'panel.residency.crossRegion': '跨区消费',
    'panel.residency.unknown': '未知',
    'panel.residency.allowed': '允许',
    'panel.residency.denied': '禁止',
    'panel.residency.fieldLine': '{field}：{value}',
    'panel.residency.error': '无法读取区域驻留：{message}',
    'panel.project-profile.title': '项目档案',
    'panel.project-profile.error': '无法读取该项目档案：{message}',
    'panel.project-profile.empty': '该项目还没有档案字段。',
    'panel.project-profile.projectLine': '项目 {projectId}',
    'panel.project-profile.fieldLine': '{field}：{value}',
    'panel.project-profile.confidence': '置信度 {confidence}',
    'panel.project-profile.evidence': '证据 {location}',
    'panel.knowledgeReview.lens.readButton': '验证镜头读取',
    'panel.knowledgeReview.lens.reading': '读取中…',
    'panel.knowledgeReview.lens.recorded': '已留据',
    'panel.knowledgeReview.lens.notVisible': '不可见',
    'panel.knowledgeReview.lens.denied': '读取被拒',
    'panel.knowledgeReview.lens.project': '项目',
    'panel.knowledgeReview.lens.role': '来源岗位',
    'panel.knowledgeReview.lens.method': '去标识处理方法',
    'panel.knowledgeReview.lens.digest': '内容摘要',
    'panel.knowledgeReview.lens.receipt': '验证回执摘要',
    'panel.knowledgeReview.lens.unavailable': '复核内容缺失或与当前修订不符，请刷新候选清单后重新读取。',
    'panel.knowledgeReview.lens.accept': '确认本次临床复核',
    'panel.knowledgeReview.lens.refresh': '刷新候选',
    'panel.knowledgeReview.title': '知识审核',
    'brand.name': 'EMERALD 企业 AI',
    'panel.knowledgeReview.intro': '候选（CANDIDATE）仅在本评审面可见并恒标未验证；技术验证通过（VALIDATED）不自动激活；只有受众指针下发布（ACTIVE）才可被业务消费。本面不提供模型自批的激活入口。',
    'panel.knowledgeReview.loadFailed': '无法读取知识候选：',
    'panel.knowledgeReview.deniedPresentation': '知识候选暂不可读：企业知识审核签发器未配置（KNOWLEDGE_SERVICE_PRESENTATION_DENIED）。这是部署配置缺口，不是当前账号权限问题；请联系管理员装配审核签发器后重试。',
    'panel.knowledgeReview.empty': '评审面无候选（候选存在性计数见零命中诊断）。',
    'panel.knowledgeReview.accept': '提交验收命令',
    'panel.knowledgeReview.export': '导出回执',
    'panel.knowledgeReview.exportFailed': '回执导出失败',
    'panel.knowledgeReview.unverified': '未验证：候选不进快照、对业务 Run 不可见。',
    'panel.knowledgeReview.activationNote': '验证通过不自动激活；是否可消费由受众指针发布决定。',
    'panel.knowledgeReview.revision': '修订',
    'panel.knowledgeReview.run': '运行',
    'panel.knowledgeReview.noSourceRun': '无来源 Run',
    'panel.knowledgeReview.sourceCase': '来源个案：',
    'panel.knowledgeReview.syntheticCases': '合成用例：',
    'panel.knowledgeReview.hygiene': '卫生类别计数：',
    'panel.knowledgeReview.hygieneNone': '无命中',
    'panel.knowledgeReview.release': '发布：',
    'panel.knowledgeReview.release.current': '生效（指针 v',
    'panel.knowledgeReview.release.withdrawn': '已撤回（指针 v',
    'panel.knowledgeReview.audit.title': '激活审计',
    'panel.knowledgeReview.audit.none': '暂无已记录的验收/回执事件',
    'panel.knowledgeReview.audit.acceptedEvent': '验收事件',
    'panel.knowledgeReview.audit.receipts': '验证回执',
    'panel.knowledgeReview.refs.title': '引用/依据留痕',
    'panel.knowledgeReview.refs.none': '暂无随行引用留痕（引用方查询接口未装配）',
    'panel.knowledgeReview.state.title': '状态处置',
    'panel.knowledgeReview.state.revoke': '标撤回',
    'panel.knowledgeReview.state.supersede': '标替代',
    'panel.knowledgeReview.state.conflict': '标冲突',
    'panel.knowledgeReview.state.confirmHint': '二次确认：提交后写入该候选的状态与审计事件（历史保留、不改写）；请填写原因后确认。',
    'panel.knowledgeReview.state.reason': '原因',
    'panel.knowledgeReview.state.reasonRequired': '原因必填',
    'panel.knowledgeReview.state.confirm': '确认提交',
    'panel.knowledgeReview.state.cancel': '取消',
    'panel.knowledgeReview.state.working': '提交中…',
    'panel.knowledgeReview.state.failed': '状态处置失败：',
    'panel.knowledgeReview.state.done': '已提交状态处置，清单已刷新',
    'panel.knowledgeInventory.title': '知识盘点摘要',
    'panel.knowledgeInventory.intro': '服务端独立统计（签发器不可用不影响本统计）：修订总数、独立条目、最新与历史修订分列；非卡、不完整卡、不可解析三类独立列出、均不代表无效；授权拒绝或数据异常显式呈现，不伪装为 0。',
    'panel.knowledgeInventory.readonly': '只读盘点',
    'panel.knowledgeInventory.authorityNote': '只读盘点不代表审核授权；处置须使用受信企业审核入口。本地（local-operator）形态不能替企业审核签发。',
    'panel.knowledgeInventory.query': '盘点查询',
    'panel.knowledgeInventory.querying': '盘点中…',
    'panel.knowledgeInventory.loadFailed': '盘点失败：',
    'panel.knowledgeInventory.denied': '知识盘点暂不可读（KNOWLEDGE_SERVICE_PRESENTATION_DENIED）。这是部署形态缺口：本地（local-operator）形态不能替企业审核签发，处置须使用受信企业审核入口；不是当前账号权限问题。',
    'panel.knowledgeInventory.anomaly': '盘点数据异常：服务端返回不是有效统计（缺字段或非数字），按合同不显示为 0。',
    'panel.knowledgeInventory.totalRevisions': '修订总数：',
    'panel.knowledgeInventory.distinctItems': '独立条目：',
    'panel.knowledgeInventory.latestRevisions': '最新修订：',
    'panel.knowledgeInventory.historyRevisions': '历史修订：',
    'panel.knowledgeInventory.state.ACTIVE': '激活：',
    'panel.knowledgeInventory.state.CANDIDATE': '候选：',
    'panel.knowledgeInventory.state.REVOKED': '撤回：',
    'panel.knowledgeInventory.state.SUPERSEDED': '替代：',
    'panel.knowledgeInventory.state.CONFLICT': '冲突：',
    'panel.knowledgeInventory.nonCardRevisions': '非卡修订：',
    'panel.knowledgeInventory.incompleteCardRevisions': '适用信息不完整卡修订：',
    'panel.knowledgeInventory.unparseableRevisions': '不可解析修订：',
    'panel.knowledgeInventory.heldCandidates': '暂隔候选：',
    'panel.knowledgeReview.hold.title': '暂隔/恢复',
    'panel.knowledgeReview.hold.note': '暂隔为可逆隔离态：暂隔期间禁止验收与终态处置；恢复固定理由 RELEASE_HOLD。',
    'panel.knowledgeReview.hold.hold': '暂隔',
    'panel.knowledgeReview.hold.resume': '恢复',
    'panel.knowledgeReview.hold.confirmHint': '二次确认：提交后写入版本化暂隔记录与审计事件（历史保留）；证据编号仅限不含正文的系统引用。',
    'panel.knowledgeReview.hold.reason': '暂隔理由',
    'panel.knowledgeReview.hold.reasonFixed': '恢复理由固定为 RELEASE_HOLD',
    'panel.knowledgeReview.hold.evidenceRef': '证据编号（必填，系统引用不含正文）',
    'panel.knowledgeReview.hold.evidenceHint': '证据编号仅限内部证据编号（如 QA-1234）：禁路径、网址、电邮与正文；无需上传业务资料。',
    'panel.knowledgeReview.hold.evidenceInvalid': '证据编号格式不符：以字母或数字开头，仅含字母、数字、点、下划线、连字符，最长 96 字符（如 QA-1234）。',
    'panel.knowledgeReview.hold.confirm': '确认提交',
    'panel.knowledgeReview.hold.cancel': '取消',
    'panel.knowledgeReview.hold.working': '提交中…',
    'panel.knowledgeReview.hold.failed': '暂隔/恢复失败：',
    'panel.knowledgeReview.hold.done': '已提交暂隔/恢复，清单已刷新',
    'panel.knowledgeReview.hold.unchanged': '服务端返回无变化（防重复，未新增记录）',
    'panel.knowledgeReview.hold.heldBadge': '暂隔中（禁止验收与终态处置）',
    'panel.knowledgeReview.hold.reason.TEST_ARTIFACT': '测试工件',
    'panel.knowledgeReview.hold.reason.EMPTY_PAYLOAD': '空载荷',
    'panel.knowledgeReview.hold.reason.VERIFIED_DUPLICATE': '已证实重复',
    'panel.knowledgeReview.hold.reason.DISPROVED': '已被证伪',
    'panel.knowledgeReview.lens.pending': '请先核对项目、岗位和本次修订的处理方法。',
    'panel.knowledgeReview.lens.incomplete': '当前修订缺少有效的技术验证回执。',
    'panel.knowledgeReview.lens.fieldLine': '{field}：{value}',
    'panel.knowledgeReview.lens.field.at': '读取时间',
    'panel.knowledgeReview.lens.field.viewerRole': '查看者角色',
    'panel.knowledgeReview.lens.field.viewerSubject': '查看者主体',
    'panel.knowledgeReview.lens.field.revision': '修订',
    'panel.knowledgeReview.lens.field.channel': '渠道',
    'panel.knowledgeReview.lens.field.knowledgeId': '知识 ID',
    'panel.knowledgeReview.lens.field.locator': '定位',
    'panel.knowledgeReview.lens.field.description': '描述',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_VALIDATION_FORBIDDEN': '当前操作者不是获本案授权的知识工程师或独立验证 / QC 角色，验证镜头拒绝读取。',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_ROLE_DENIED': '该角色不在验证镜头允许名单内。',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_TENANT_MISMATCH': '查看者与该知识修订的归属租户不一致。',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED': '查看者未获本案授权，不能读取该知识修订。',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_VIEWER_UNRESOLVED': '查看者名册未配置或该主体未登记，无法核验身份。',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_VIEWER_DIRECTORY_EXPIRED': '查看者名册已过期，需重新登记后才能读取。',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_REQUEST_INVALID': '读取请求不合法，未受理。',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_SERVICE_UNAVAILABLE': '知识权威服务暂不可用，请稍后重试。',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_WITHDRAWN': '该修订已撤回，任何通道都不可见。',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_CANDIDATE_CHANNEL_CLOSED': '候选修订只允许经验证镜头读取。',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_NOT_CANDIDATE': '该修订不再是候选，验证镜头不再开放读取。',
    'page.coverage.title': '覆盖矩阵',
    'page.coverage.subtitle': '按 插件 × 场景族 × 页集合 × EDC 族 展示 ACTIVE/CANDIDATE 基数、验证器与空白格；零分母格如实显示「不可估计」，缺事实的格为空白。',
    'page.coverage.error': '无法读取覆盖矩阵：{message}',
    'page.coverage.empty': '覆盖矩阵还没有可显示的格。',
    'page.coverage.col.plugin': '插件',
    'page.coverage.col.scenarioFamily': '场景族',
    'page.coverage.col.pageSet': '页集合',
    'page.coverage.col.edcFamily': 'EDC 族',
    'page.coverage.col.active': 'ACTIVE',
    'page.coverage.col.candidate': 'CANDIDATE',
    'page.coverage.col.validators': '验证器',
    'page.coverage.col.denominator': '分母',
    'page.coverage.col.status': '状态',
    'nav.decisions': '决定包收件箱',
    'nav.audit': '审计检索',
    'nav.facts': '四轴事实',
    'nav.spot-checks': '抽检',
    'page.spotChecks.title': '抽检',
    'page.spotChecks.subtitle': '控制面抽取的已作决定样本，按状态与来源筛选；展开一行可看该样本影响到的运行与交付包。本页只读，裁决走控制面权限。',
    'page.spotChecks.list': '抽检样本',
    'page.spotChecks.total': '共 {total} 项',
    'page.spotChecks.empty': '当前筛选下没有抽检样本。',
    'page.spotChecks.loading': '正在读取…',
    'page.spotChecks.error': '无法读取抽检样本：{message}',
    'page.spotChecks.previous': '上一页',
    'page.spotChecks.next': '下一页',
    'page.spotChecks.code.PLATFORM_AUTHORIZATION_DENIED': '平台拒绝该操作：当前主体没有抽检读取权限。',
    'panel.spotChecks.stateFilter': '按状态筛选',
    'panel.spotChecks.stateAny': '全部状态',
    'panel.spotChecks.sourceFilter': '按来源筛选',
    'panel.spotChecks.sourceAny': '全部来源',
    'panel.spotChecks.col.sampleId': '样本号',
    'panel.spotChecks.col.source': '来源',
    'panel.spotChecks.col.subject': '对象',
    'panel.spotChecks.col.level': '层级',
    'panel.spotChecks.col.reason': '抽取原因',
    'panel.spotChecks.col.status': '状态',
    'panel.spotChecks.col.sampledAt': '抽取时间',
    'panel.spotChecks.col.affected': '影响范围',
    'panel.spotChecks.col.runId': '运行',
    'panel.spotChecks.col.packageId': '交付包',
    'panel.spotChecks.col.workId': '工作',
    'panel.spotChecks.col.state': '状态',
    'panel.spotChecks.noWork': '未关联工作',
    'panel.spotChecks.affectedShow': '查看影响范围',
    'panel.spotChecks.affectedHide': '收起影响范围',
    'panel.spotChecks.affectedRuns': '受影响的运行',
    'panel.spotChecks.affectedRunsEmpty': '没有受影响的运行。',
    'panel.spotChecks.affectedPackages': '受影响的交付包',
    'panel.spotChecks.affectedPackagesEmpty': '没有受影响的交付包。',
    'panel.spotChecks.affectedLoading': '正在读取影响范围…',
    'panel.spotChecks.affectedError': '无法读取影响范围：{message}',
    'panel.spotChecks.status.PENDING': '待裁决',
    'panel.spotChecks.status.CORRECT': '裁决为正确',
    'panel.spotChecks.status.MISJUDGED': '裁决为误判',
    'panel.spotChecks.source.DECISION_AUDIT': '决定审计',
    'panel.spotChecks.source.DECISION_PACKAGE': '决定包',
    'panel.spotChecks.source.AUTO_DISPOSITION': '自动处置',
    'panel.spotChecks.reason.RANDOM': '随机抽样',
    'panel.spotChecks.reason.HIGH_APPROVAL_RATE': '高批准率',
    'panel.spotChecks.reason.SHORT_REVIEW': '短审阅',
    'panel.spotChecks.reason.ABNORMAL_DISPOSITION': '异常处置',
    'page.decisions.title': '决定包收件箱',
    'page.decisions.subtitle': '待你裁决的决定包，最早到期在前；先看证据，再裁决、撤回或改派。',
    'page.decisions.total': '共 {total} 项',
    'page.decisions.list': '待办',
    'page.decisions.empty': '没有待你处理的决定包。',
    'page.decisions.error': '无法读取决定包：{message}',
    'page.decisions.detailError': '无法读取决定包详情：{message}',
    'panel.decision.title': '决定包详情',
    'panel.decision.escalatedFlag': '已升级',
    'panel.decision.rowLine': '岗位 {post} · 到期 {until}',
    'panel.decision.status.PENDING': '未决',
    'panel.decision.status.ESCALATED': '已升级',
    'panel.decision.status.DECIDED': '已裁决',
    'panel.decision.status.EXPIRED': '已到期',
    'panel.decision.status.WITHDRAWN': '已撤回',
    'panel.decision.blocked.closed': '该决定包已关闭，不能再裁决。',
    'panel.decision.blocked.expired': '该决定包已过有效期，不能再裁决。',
    'panel.decision.blocked.evidence': '请先查看证据与反方证据，再裁决。',
    'panel.decision.blocked.counterEvidence': '该决定包缺少反方证据，不能提交裁决。',
    'panel.decision.code.DECISION_PACKAGE_CLOSED': '该决定包已关闭，操作未被受理。',
    'panel.decision.code.DECISION_PACKAGE_EXPIRED': '该决定包已过有效期，操作未被受理。',
    'panel.decision.code.DECISION_ACTOR_NOT_ROUTED': '你不在该决定包的路由范围内，不能操作。',
    'panel.decision.code.PLATFORM_AUTHORIZATION_DENIED': '平台拒绝该操作：当前主体没有相应授权。',
    'panel.decision.code.PLATFORM_REQUEST_TIMEOUT': '请求超时，未完成；请重试。',
    'panel.decision.side.for': '正方',
    'panel.decision.side.against': '反方',
    'panel.decision.side.both': '正反两方',
    'panel.decision.subject': '事项',
    'panel.decision.status': '状态',
    'panel.decision.recommendation': '推荐',
    'panel.decision.validUntil': '有效期至',
    'panel.decision.waitPolicy': '等待策略',
    'panel.decision.evidence': '证据引用',
    'panel.decision.evidenceNone': '没有登记证据引用。',
    'panel.decision.evidenceLine': '{ref} · {label}',
    'panel.decision.options': '可选方案',
    'panel.decision.optionNone': '没有登记可选方案。',
    'panel.decision.optionLine': '{id} · {description}',
    'panel.decision.rejected': '被否方案',
    'panel.decision.rejectedNone': '没有被否方案。',
    'panel.decision.routing': '路由与升级',
    'panel.decision.routingLine': '岗位 {postId} · 第 {level} 级 · 现任 {assignees}',
    'panel.decision.noEscalation': '没有升级记录。',
    'panel.decision.escalatedAt': '升级时刻：{at}',
    'panel.decision.manualDispatch': '人工改派：{actor} 于 {at} 改派，原因：{reason}',
    'panel.decision.decision': '已有裁决',
    'panel.decision.decisionNone': '还没有裁决。',
    'panel.decision.decisionLine': '结论 {outcome} · 裁决人 {actor} · {at} · 说明：{note}',
    'panel.decision.evidenceSeen': '我已查看证据与反方证据',
    'panel.decision.note': '裁决说明',
    'panel.decision.notePlaceholder': '写明裁决依据；缺反方证据的包不能提交。',
    'panel.decision.approve': '批准',
    'panel.decision.reject': '驳回',
    'panel.decision.submitting': '正在提交…',
    'panel.decision.withdrawReason': '撤回原因',
    'panel.decision.withdraw': '撤回决定包',
    'panel.decision.assignee': '新负责人',
    'panel.decision.reassignReason': '改派原因',
    'panel.decision.reassign': '改派',
    'panel.decision.actionError': '操作未被受理：{message}',
    'panel.globalStop.title': '全局停止',
    'panel.globalStop.active': '是否激活',
    'panel.globalStop.activeYes': '已激活',
    'panel.globalStop.activeNo': '未激活',
    'panel.globalStop.epoch': '代次',
    'panel.globalStop.triggeredBy': '触发人',
    'panel.globalStop.triggeredAt': '触发时间',
    'panel.globalStop.releasedBy': '解除人',
    'panel.globalStop.releasedAt': '解除时间',
    'panel.globalStop.none': '无记录',
    'panel.globalStop.banner': '全局停止已激活：全部 A2、A3 动作降为 A1，在途运行收口，不派新活。解除须再次确认。',
    'panel.globalStop.error': '无法完成全局停止操作：{message}',
    'panel.globalStop.trigger': '触发全局停止',
    'panel.globalStop.reason': '触发原因（必填）',
    'panel.globalStop.triggerConfirm': '我确认立即触发全局停止',
    'panel.globalStop.triggerAction': '触发全局停止',
    'panel.globalStop.release': '解除全局停止',
    'panel.globalStop.confirmationBy': '确认人（必填）',
    'panel.globalStop.releaseReason': '解除原因（可选）',
    'panel.globalStop.releaseConfirm': '我再次确认解除全局停止',
    'panel.globalStop.releaseAction': '解除全局停止',
    'panel.globalStop.submitting': '正在提交…',
    'panel.globalStop.code.GLOBAL_STOP_ALREADY_ACTIVE': '全局停止已激活，不能重复触发。',
    'panel.globalStop.code.GLOBAL_STOP_RELEASE_UNCONFIRMED': '解除未被确认，全局停止仍在生效。',
    'panel.globalStop.code.GLOBAL_STOP_NOT_ACTIVE': '全局停止当前未激活，无需解除。',
    'panel.globalStop.code.PLATFORM_AUTHORIZATION_DENIED': '平台拒绝该操作：当前主体没有相应授权。',
    'page.audit.title': '审计检索',
    'page.audit.subtitle': '按动作类型检索审计链，并查看链完整性；审计辅助追溯，不是电子签名。',
    'page.audit.total': '共 {total} 条',
    'panel.audit.integrity': '链完整性',
    'panel.audit.integrityError': '无法读取链完整性：{message}',
    'panel.audit.continuous': '链完整：{entries} 条，链头摘要 {head}',
    'panel.audit.broken': '链不连续：首个断点序号 {sequence}，共 {entries} 条',
    'panel.audit.list': '审计记录',
    'panel.audit.error': '无法读取审计记录：{message}',
    'panel.audit.empty': '没有匹配的审计记录。',
    'panel.audit.actionFilter': '按动作类型筛选',
    'panel.audit.actionPlaceholder': '动作类型，例如 AUTO_APPROVAL',
    'panel.audit.search': '检索',
    'panel.audit.pager': '审计分页',
    'panel.audit.pageLine': '第 {offset} 项起，本页 {count} 条，共 {total} 条',
    'panel.audit.col.sequence': '序号',
    'panel.audit.col.createdAt': '时间',
    'panel.audit.col.actor': '操作者',
    'panel.audit.col.action': '动作',
    'panel.audit.col.target': '对象',
    'panel.audit.col.details': '细节',
    'panel.audit.code.PLATFORM_AUTHORIZATION_DENIED': '平台拒绝该操作：当前主体没有相应授权。',
    'panel.audit.code.PLATFORM_REQUEST_TIMEOUT': '请求超时，未完成；请重试。',
    'panel.audit.completeness.title': '自治审计四要素齐全率',
    'panel.audit.completeness.line': '已齐全 {complete} / 共 {total} 条',
    'panel.audit.completeness.ratio': '齐全率 {ratio}',
    'panel.audit.completeness.error': '无法读取四要素齐全率：{message}',
    'panel.audit.autonomy.title': '自治审计事件',
    'panel.audit.autonomy.total': '共 {total} 条',
    'panel.audit.autonomy.typeFilter': '按事件类型筛选',
    'panel.audit.autonomy.typePlaceholder': '事件类型，多个用逗号分隔',
    'panel.audit.autonomy.search': '检索',
    'panel.audit.autonomy.error': '无法读取自治审计事件：{message}',
    'panel.audit.autonomy.empty': '没有匹配的自治审计事件。',
    'panel.audit.autonomy.pager': '自治审计分页',
    'panel.audit.autonomy.pageLine': '第 {offset} 项起，本页 {count} 条，共 {total} 条',
    'panel.audit.autonomy.col.sequence': '序号',
    'panel.audit.autonomy.col.at': '时间',
    'panel.audit.autonomy.col.actor': '操作者',
    'panel.audit.autonomy.col.action': '动作',
    'panel.audit.autonomy.col.autonomyLevel': '自治档位',
    'panel.audit.autonomy.col.outcome': '结果',
    'panel.audit.autonomy.col.eventType': '事件类型',
    'page.facts.title': '四轴事实',
    'page.facts.subtitle': '按包查看知识状态、受众发布、QC/UAT 与临床批准四类事实；四轴分开展示，各自独立，缺轴如实标注未登记。',
    'page.facts.packageId': '交付包 ID',
    'page.facts.packagePlaceholder': '交付包 ID',
    'page.facts.load': '查询',
    'page.facts.loading': '正在读取…',
    'page.facts.error': '无法读取四轴事实：{message}',
    'page.facts.packageRequired': '请先填写交付包 ID。',
    'page.facts.code.PLATFORM_AUTHORIZATION_DENIED': '平台拒绝该操作：当前主体没有相应授权。',
    'panel.facts.completeness': '逐轴完备性',
    'panel.facts.completenessYes': '已登记',
    'panel.facts.completenessNo': '未登记',
    'panel.facts.axis.knowledgeState': '知识状态',
    'panel.facts.axis.audienceRelease': '受众发布',
    'panel.facts.axis.qcUat': 'QC/UAT',
    'panel.facts.axis.clinicalApproval': '临床批准',
    'panel.facts.missing': '未登记',
    'panel.facts.state': '取值',
    'panel.facts.released': '已发布',
    'panel.facts.releasedYes': '是',
    'panel.facts.releasedNo': '否',
    'panel.facts.revision': '修订号',
    'panel.facts.records': '登记记录',
    'panel.facts.recordsEmpty': '该轴没有登记记录。',
    'panel.facts.col.state': '取值',
    'panel.facts.col.detail': '细节',
    'panel.facts.col.recordedBy': '登记人',
    'panel.facts.col.recordedAt': '登记时间',
    'panel.facts.state.knowledgeState.CANDIDATE': '候选',
    'panel.facts.state.knowledgeState.ACTIVE': '生效',
    'panel.facts.state.knowledgeState.CONFLICT': '冲突',
    'panel.facts.state.knowledgeState.SUPERSEDED': '被替代',
    'panel.facts.state.knowledgeState.REVOKED': '已撤销',
    'panel.facts.state.qcUat.NOT_RUN': '未运行',
    'panel.facts.state.qcUat.PASSED': '通过',
    'panel.facts.state.qcUat.FAILED': '失败',
    'panel.facts.state.clinicalApproval.NOT_SUBMITTED': '未提交',
    'panel.facts.state.clinicalApproval.APPROVED': '已批准',
    'panel.facts.state.clinicalApproval.REJECTED': '已拒绝',
    'page.training.title': '训练控制器',
    'page.training.subtitle': '登记项目与冻结九项基线，按 R0–R5 推进轮次并逐臂评分；缺失闸逐条列出，未过闸不提供推进入口。',
    'page.training.error': '无法读取训练项目：{message}',
    'panel.training.projects': '训练项目',
    'panel.training.projectEmpty': '还没有登记任何训练项目。',
    'panel.training.projectLine': '状态 {state} · 基线 v{version}',
    'panel.training.refresh': '刷新',
    'panel.training.selectProject': '先在上方选择一个训练项目。',
    'panel.training.u01.title': 'U-01 项目登记',
    'panel.training.codeName': '项目代号',
    'panel.training.controlledDir': '受控目录',
    'panel.training.inputs': '输入工件',
    'panel.training.inputLogicalName': '逻辑名',
    'panel.training.inputSha256': 'sha256',
    'panel.training.inputType': '类型',
    'panel.training.addInput': '添加输入工件',
    'panel.training.removeInput': '删除',
    'panel.training.masterDigest': '母本摘要（仅评分端登记存在性）',
    'panel.training.masterDigestHint': '登记后只显示是否存在，不回显摘要本身',
    'panel.training.masterDigestPresent': '母本摘要已登记',
    'panel.training.masterDigestAbsent': '母本摘要未登记',
    'panel.training.missing': '还缺必填项：{fields}',
    'panel.training.register': '登记项目',
    'panel.training.registering': '登记中…',
    'panel.training.registered': '项目已登记，输入工件已冻结。',
    'panel.training.u02.title': 'U-02 基线与冻结',
    'panel.training.baselineValue': '基线值',
    'panel.training.baselineHash': '基线 hash',
    'panel.training.baselineEditable': '九项基线填齐后可冻结；冻结后不提供原地改值。',
    'panel.training.baselineMissing': '还缺基线项：{keys}',
    'panel.training.freeze': '冻结基线',
    'panel.training.frozen': '基线已冻结。',
    'panel.training.frozenAt': '冻结时间 {at}',
    'panel.training.recompute': '重算基线另起新列',
    'panel.training.recomputed': '基线已重算，另起新列。',
    'panel.training.onlyRecompute': '基线已冻结：唯一入口是「重算基线另起新列」，旧轮次不混算。',
    'panel.training.saving': '保存中…',
    'panel.training.u03.title': 'U-03 轮次控制台',
    'panel.training.rounds': '轮次',
    'panel.training.roundEmpty': '该项目还没有轮次。',
    'panel.training.roundKind': '轮次编号',
    'panel.training.createRound': '创建轮次',
    'panel.training.roundLine': '状态 {state} · 基线 v{version} · 臂 {arms}',
    'panel.training.roundError': '无法读取轮次：{message}',
    'panel.training.missingGates': '缺失前置闸：{gates}',
    'panel.training.gatesClear': '前置闸已齐备。',
    'panel.training.transition': '推进到',
    'panel.training.transitionAction': '推进',
    'panel.training.transitioned': '轮次状态已推进。',
    'panel.training.stop': '停止事件',
    'panel.training.stopAction': '记录停止',
    'panel.training.stopEvent': '停止原因或事件文本',
    'panel.training.stopped': '停止事件已记录。',
    'panel.training.acceptance': '验收结论',
    'panel.training.acceptanceAction': '记录验收',
    'panel.training.acceptanceKey': '验收项编号，例如 H-09',
    'panel.training.acceptanceVerdict': '结论，例如 PASS',
    'panel.training.acceptanceSaved': '验收结论已记录。',
    'panel.training.processAudit': '过程审计',
    'panel.training.processAuditDone': '已完成',
    'panel.training.processAuditPending': '未完成',
    'panel.training.processAuditMark': '标记完成',
    'panel.training.processAuditUndo': '撤销标记',
    'panel.training.processAuditSaved': '过程审计标记已更新。',
    'panel.training.coverage': '六分类覆盖率',
    'panel.training.coverageHint': '0..1 的小数，例如 1',
    'panel.training.coverageLine': '当前覆盖率 {value}',
    'panel.training.coverageSet': '记录覆盖率',
    'panel.training.coverageSaved': '覆盖率已记录。',
    'panel.training.roundInvalid': '作废（产物只读归档）',
    'panel.training.closeProgress': '关轮进度 {value}（{state}）',
    'panel.training.closeEnabled': '可关轮',
    'panel.training.closeDisabled': '覆盖率未到 100%，关轮禁用',
    'panel.training.u04.title': 'U-04 逐臂与增量',
    'panel.training.arms': '双臂',
    'panel.training.armEmpty': '本轮还没有派发任何臂。',
    'panel.training.armLine': '状态 {state} · Run {runId}',
    'panel.training.armSelect': '选择臂',
    'panel.training.planArm': '计划一条臂',
    'panel.training.planArmAction': '计划',
    'panel.training.knowledgeMode': '知识模式',
    'panel.training.armPlanned': '臂已计划。',
    'panel.training.armBinding': '绑定 Run 与冻结指纹',
    'panel.training.armBindingMissing': '五项冻结指纹必填（Run、输入清单、任务书、模型路由、运行时包、评分器）。',
    'panel.training.bindRunId': 'Run 编号',
    'panel.training.bindManifest': '输入清单摘要',
    'panel.training.bindTaskBook': '任务书 hash',
    'panel.training.bindModelSelection': '模型路由 selectionId',
    'panel.training.bindRuntimeBundle': '运行时包摘要',
    'panel.training.bindScorer': '评分器版本',
    'panel.training.bindSnapshot': '知识快照摘要（仅 ON 臂）',
    'panel.training.armBind': '绑定',
    'panel.training.armBound': '臂已绑定。',
    'panel.training.armScore': '臂评分',
    'panel.training.armScoreAction': '提交评分',
    'panel.training.armScored': '评分已记录。',
    'panel.training.metricName': '指标名',
    'panel.training.metricValue': '指标值（留空即未跑）',
    'panel.training.metricRequired': '至少填写一个指标名。',
    'panel.training.addMetric': '添加指标',
    'panel.training.removeMetric': '删除',
    'panel.training.delta': '增量查看',
    'panel.training.deltaAction': '读取增量',
    'panel.training.deltaMetric': '指标名',
    'panel.training.deltaLine': 'OFF {off} · ON {on} · 差值 {delta}',
    'panel.training.deltaError': '无法读取增量：{message}',
    'panel.training.stale': '已被他人修改，已刷新',
    'panel.training.writeError': '操作失败：{message}',
    'panel.training.desensStatus': '脱敏残留状态',
    'panel.training.desens.CLEAN': '无残留',
    'panel.training.desens.PENDING': '待查',
    'panel.training.desens.RESIDUAL': '有残留',
    'panel.training.als.title': 'ALS 豁免口径（PENDING 时 R1 禁跑）',
    'panel.training.als.reason': '裁定理由（可选）',
    'panel.training.als.save': '保存 ALS 口径',
    'panel.training.als.saved': 'ALS 豁免口径已保存。',
    'panel.training.als.PENDING': '未定夺',
    'panel.training.als.EXEMPT': '已豁免',
    'panel.training.als.REQUIRED': '必须执行',
    'panel.training.projectInputLine': '{name} · {sha256} · {desens}',
    'panel.training.scoreColumn': '评分列',
    'panel.training.column.baseline': '基线列',
    'panel.training.column.regression': '回归列',
    'panel.training.column.blind': '盲测列',
    'panel.training.gateReasonsLine': '闸原因：{reasons}',
    'panel.training.classification.title': 'U-04 差异复盘',
    'panel.training.classification.selectProject': '请先选择训练项目。',
    'panel.training.classification.round': '复盘轮次',
    'panel.training.classification.noRound': '该项目还没有轮次。',
    'panel.training.classification.progressFallback': '无逐条记录，回退覆盖率 {ratio}',
    'panel.training.classification.progressRecorded': '已录 {recorded}/{total}（{percent}%）',
    'panel.training.classification.formTitle': '录入差异条目',
    'panel.training.classification.itemId': '差异条目编号',
    'panel.training.classification.category': '六分类',
    'panel.training.classification.disposition': '处置去向',
    'panel.training.classification.evidence': '依据/去向',
    'panel.training.classification.evidenceHint': '工单号 / knowledgeId / 不动理由',
    'panel.training.classification.record': '录入',
    'panel.training.classification.empty': '暂无差异条目。',
    'panel.training.category.projectException': '项目特例',
    'panel.training.category.businessMisjudgment': '业务误判',
    'panel.training.category.toolBug': '工具Bug',
    'panel.training.category.scoringBug': '评分Bug',
    'panel.training.category.templateIssue': '模板问题',
    'panel.training.category.transferableMethod': '可迁移方法',
    'panel.training.disposition.ticket': '转工单',
    'panel.training.disposition.scorerRevision': '评分器改版',
    'panel.training.disposition.projectScope': '项目范围记录',
    'panel.training.disposition.candidate': '候选知识',
    'panel.training.scoreReport.title': 'U-06 评分报告',
    'panel.training.scoreReport.selectProject': '请先选择训练项目。',
    'panel.training.scoreReport.round': '评分轮次',
    'panel.training.scoreReport.noRound': '该项目还没有轮次。',
    'panel.training.scoreReport.invalidRound': '判无效轮不计达标列',
    'panel.training.scoreReport.metric': '指标',
    'panel.training.scoreReport.precisionRow': '{layer} 精确率',
    'panel.training.scoreReport.recallRow': '{layer} 召回率',
    'panel.training.scoreReport.falsePositiveRow': '误报 · {kind}',
    'panel.training.scoreReport.baselineVersion': '基线版本',
    'panel.training.scoreReport.baselineHash': '基线 hash',
    'panel.training.scoreReport.scorerVersion': '评分器版本',
    'panel.training.scoreReport.gateStage': 'P2 阶段门（同类已见场景）',
    'panel.training.scoreReport.gateGeneralization': 'P3 泛化门（未见同类盲测）',
    'panel.training.scoreReport.gateThreshold': 'precision ≥ {precision} · recall ≥ {recall}',
    'panel.training.scoreReport.gateFailures': '未达标：{failures}',
    'panel.training.scoreReport.gatePassed': '通过',
    'panel.training.scoreReport.gateFailed': '未通过',
    'panel.training.scoreReport.verdict': '结论：{label} · {hint}',
    'panel.training.scoreReport.missing': '缺数据 {count} 项：{items}',
    'panel.training.scoreReport.noData': '无数据',
    'panel.training.falsePositive.omission': '关键遗漏',
    'panel.training.falsePositive.fabrication': '虚构',
    'panel.training.falsePositive.duplication': '重复误报',
  },
  'en-US': {
    "events.title": "Run event history",
    "events.description": "Durable control-plane transitions. Loaded / total; ? means the total is unknown.",
    "events.incomplete": "Read failed; displayed records may be incomplete.",
    "events.partial": "Partial history. Load more to continue.",
    "events.complete": "All history at the verification point is loaded.",
    "restore.unavailable": "The saved view is unavailable. Nothing was recreated; the invalid coordinate was cleared.",
    "restore.transient": "The view could not be restored temporarily. Its coordinate is retained; refresh to retry.",
    "restore.domain": "This work has no execution-domain binding; conversation submissions cannot be associated.",
    "restore.archived": "This work is archived; its read-only details were opened and no conversation was rebuilt.",
    "restore.unbound": "This work has no dedicated conversation yet; its details were opened so you can create or bind one.",
    "runSession.unavailableTitle": "Run session unavailable",
    "runSession.missing": "This run recorded no native session (it may not be a native run, or the result carried no session id).",
    "runSession.unknown": "The host does not recognize this run session (it may belong to another home, or was deleted).",
    "runSession.released": "The run session reference was already released and cannot be mounted in the current view.",
    "runSession.unavailable": "The run session is temporarily unavailable.",
    "runSession.projected": "This run executes in another execution domain; its conversation is shown as a run projection without mounting cross-home sessions.",
    "runHistory.title": "Run history",
    "runHistory.open": "Open run",
    "runHistory.opening": "Opening the run's native session…",
    "runHistory.unavailableHint": "The run's records remain in the card on the right.",
    "runHistory.empty": "This work has no runs yet.",
    "runHistory.sessionChat": "Session chat",
    "runHistory.sessionChatHint": "Live Q&A bound to the session",
    "runHistory.runPrefix": "Run",
    "runConversation.title": "Run conversation",
    "runConversation.projectedBadge": "Run projection",
    "runConversation.readOnly": "Read-only result",
    "runConversation.projectedHint": "This run executed in an execution domain; the conversation below is projected from its run record.",
    "runConversation.empty": "This run has no conversation record",
    "runConversation.loading": "Loading the run conversation…",
    "runConversation.loadError": "Could not read the run conversation: {message}",
    "runConversation.retry": "Retry",
    "runConversation.noItems": "This run has no recorded items yet.",
    "runConversation.kind.input": "Goal",
    "runConversation.kind.status": "Status",
    "runConversation.kind.step": "Step",
    "runConversation.kind.activity": "AI activity",
    "runConversation.kind.result": "Result",
    "runConversation.kind.failure": "Failure",
    "runConversation.kind.artifact": "Artifact",
    "runConversation.stepMeta": "Step {stepId}",
    "runConversation.roleMeta": "Role {roleId}",
    "runConversation.errorCode": "Error code {code}",
    "runConversation.artifactEmpty": "Artifact facts not recorded",
    "runConversation.candidate": "Candidate (not effective)",
    "runConversation.inputLabel": "Continue input",
    "runConversation.inputPlaceholder": "Sending starts a new run",
    "runConversation.send": "Send",
    "runConversation.sending": "Starting…",
    "runConversation.inputRequired": "Type something to send.",
    "runConversation.modelRequired": "No model is available to start a run; register a model catalog in settings first.",
    "runConversation.sendError": "Could not start the run: {message}",
    "runConversation.neutralBadge": "Run record",
    "runConversation.submitted": "Task submitted",
    "runConversation.toolStrip": "AI activity · {count} steps",
    "runConversation.stepDivider": "Step",
    "runConversation.statusUpdate": "Run status update",
    "runConversation.status.running": "Running",
    "runConversation.status.queued": "Queued",
    "runConversation.status.starting": "Starting",
    "runConversation.status.succeeded": "Completed",
    "runConversation.status.completed": "Completed",
    "runConversation.status.failed": "Failed",
    "runConversation.status.cancelled": "Stopped",
    "runConversation.status.unknown": "Unknown result",
    "runConversation.status.not-started": "Not started",
    "goal.taskMissing": "Task not filled in",
    "runConversation.failureSentence": "The run failed. You can retry.",
    "runConversation.technicalDetails": "Technical details",
    "runConversation.showMore": "Show all",
    "runConversation.showLess": "Collapse",
    "runConversation.continueHint": "Sending starts a new run.",
    "runConversation.retryRun": "Retry run",
    "console.noRunHint": "No run yet — send your first message to start.",
    "console.viewResults": "View results",
    "action.confirmStopped": "Confirm stopped",
    "action.submitting": "Submitting…",
    "action.requesting": "Requesting…",
    "action.confirming": "Confirming…",
    "action.archiving": "Archiving…",
    "action.creatingConversation": "Creating conversation…",
    "detail.collapse": "Collapse details",
    "detail.expand": "Details",
    "pager.previous": "Previous",
    "pager.next": "Next",
    "time.unknown": "Time not recorded",
    "collab.title": "Collaboration",
    "collab.body": "Assigning an owner, editing the title and goal, and commenting all happen in the work detail page's Collaboration panel; concurrent edits are protected by the revision number, so a stale write is refused and the panel refreshes.",
    "panel.collab.title": "Collaboration",
    "panel.collab.error": "Could not read this work's collaboration facts: {message}",
    "panel.collab.revision": "Revision {revision}",
    "panel.collab.revisionUnknown": "No revision was reported; refresh before writing.",
    "panel.collab.assignee": "Owner: {assignee}",
    "panel.collab.unassigned": "Unassigned",
    "panel.collab.assigneeInputLabel": "Owner identifier",
    "panel.collab.assigneePlaceholder": "Enter an owner identifier",
    "panel.collab.assign": "Assign",
    "panel.collab.assigning": "Assigning…",
    "panel.collab.clearAssignee": "Clear owner",
    "panel.collab.assignDone": "The owner was updated.",
    "panel.collab.cleared": "The owner was cleared.",
    "panel.collab.edit": "Edit title and goal",
    "panel.collab.titleLabel": "Title",
    "panel.collab.goalLabel": "Goal",
    "panel.collab.goalEmpty": "No goal recorded",
    "panel.collab.save": "Save",
    "panel.collab.saving": "Saving…",
    "panel.collab.cancelEdit": "Cancel",
    "panel.collab.saved": "Title and goal were saved.",
    "panel.collab.noChange": "Nothing to save.",
    "panel.collab.titleRequired": "The title cannot be empty.",
    "panel.collab.comments": "Comments",
    "panel.collab.commentsError": "Could not read this work's comments: {message}",
    "panel.collab.commentsEmpty": "This work has no comments yet.",
    "panel.collab.commentMeta": "{author} · {at}",
    "panel.collab.commentEdited": "edited",
    "panel.collab.commentWithdrawn": "withdrawn",
    "panel.collab.commentInputLabel": "Post a comment",
    "panel.collab.commentPlaceholder": "Record a note or a decision about this work",
    "panel.collab.commentSubmit": "Post",
    "panel.collab.commentSubmitting": "Posting…",
    "panel.collab.commentPosted": "The comment was posted.",
    "panel.collab.commentEmpty": "The comment cannot be empty.",
    "panel.collab.stale": "Someone else changed this work; it has been refreshed.",
    "panel.collab.writeError": "The operation failed: {message}",
    "settings.title": "Platform settings",
    "settings.subtitle": "Execution model, platform connection and runtime status. Business platforms are maintained independently; the engine connects through a versioned adapter.",
    "settings.reviewFailed": "The review did not go through: the candidate may have been handled by someone else or its revision changed. Refresh and try again.",
    "settings.identity": "Identity & deployment",
    "settings.identityBadge": "Single-operator deployment",
    "settings.form": "Deployment form",
    "settings.operator": "Operator",
    "settings.isolation": "Isolation",
    "settings.dataAuth": "Data authorization",
    "settings.audit": "Audit",
    "settings.auditHint": "All operations are recorded in the audit chain and can be exported; audit aids traceability and is not an electronic signature.",
    "settings.modelCatalog": "Model catalog",
    "settings.modelCatalogHint": "The catalog lists only models registered and connected by the deployment; the selection is frozen per run and switching does not rewrite existing records.",
    "audit.title": "View audit",
    "audit.unavailable": "Audit not connected",
    'home.recent': "Recent work",
    'home.search': "Search work titles",
    'home.clearSearch': "Clear search",
    'home.filter': "Filter by status",
    'home.active': "Active",
    'home.archived': "Archived",
    'home.allStates': "All statuses",
    'home.sort': "Sort work",
    'home.activity': "Last activity",
    'home.name': "Work name",
    'home.byProject': "By project",
    'home.reset': "Reset work filters",
    'home.work': "Work",
    'home.app': "Application",
    'home.run': "Latest known run",
    'home.actions': "Actions",
    'home.more': "Load more",
    'home.loading': "Loading…",
    'home.serverSort': "Results are sorted by recent activity",
    'home.noMatches': "No matching work. Change your search or filters.",
    'home.querying': "Loading work…",
    'home.empty': "No work yet. Create work to get started.",
    'home.noActive': "No active work.",
    'home.retry': "Retry",
    'home.end': "No more results",
    'home.new': "+ New work",
    'home.newLabel': "New work",
    'home.recentOpened': "Recently opened",
    'home.noRecent': "No work yet. Create work and it will show up here.",
    'home.navLandmark': "Enterprise navigation",
    'home.projectFilter': "Filter by project",
    'home.allProjects': "All projects",
    'home.appFilter': "Filter by application",
    'home.allApps': "All applications",
    'home.workspaceFilter': "Workspace",
    'home.allWorkspaces': "All workspaces",
    'home.batchFilter': "Filter by batch",
    'home.allBatches': "All batches",
    'home.failure': "View failure",
    'home.details': "Details",
    'home.noRun': "No run status available",
    'home.opening': "Opening work…",
    'home.priority': "Priority work",
    'home.failedHint': "Open this work to see details of its latest known failed run.",
    'home.todoHint': "This work has an item that needs your attention.",
    'home.openTodo': "View to-do",
    'home.context': "Projects and to-dos",
    'home.noProjects': "No projects yet.",
    'home.todosUnavailable': "To-dos are unavailable.",
    'home.noTodos': "Nothing needs your attention.",
    'home.allTodos': "View all to-dos",
    'home.loadError': "Could not load work",
    'home.limit': "Load limit reached. Narrow your search.",
    'home.partial': "No match in loaded work",
    'home.shown': "Shown",
    'home.loaded': "Loaded",
    'nav.works': 'My work',
    'nav.sessions': 'Conversations',
    'nav.projects': 'Projects',
    'nav.apps': 'Applications',
    'nav.pending': 'Needs me',
    'nav.coverage': 'Coverage matrix',
    'nav.training': 'Training controller',
    'nav.settings': 'Settings',
    'side.expand': 'Expand navigation',
    'side.collapse': 'Collapse navigation',
    'side.drawerLabel': 'Enterprise navigation',
    'side.pendingBadge': 'Needs you: {count}',
    'home.connDown': 'Platform offline',
    'action.refresh': 'Refresh',
    'action.back': 'Back',
    'action.open': 'Open',
    'action.create': 'Create work',
    'action.next': 'Next',
    'action.previous': 'Previous',
    'action.cancel': 'Cancel',
    'action.openSession': 'Open conversation',
    'session.viewTabs': 'Conversation views',
    'action.viewDetail': 'Work details',
    'action.stop': 'Request stop',
    'action.enterChat': 'Open conversation',
    'action.archive': 'Archive work',
    'action.retry': 'Retry',
    'brief.generated': 'Generated {time}',
    'brief.format.workbook': 'Workbook',
    'brief.format.table': 'Table',
    'brief.format.document': 'Document',
    'brief.format.script': 'Script',
    'brief.goalExpand': 'View the full task brief',
    'brief.goalCollapse': 'Hide the task brief',
    'brief.failureArtifactMismatch': 'The run failed to start: workspace plugin artifact verification failed.',
    'brief.failureLaunch': 'The run failed to start: the executor could not launch the worker.',
    'brief.failureGeneric': 'The run failed: see technical details.',
    'redact.workspacePath': 'workspace path',
    'brief.format.file': 'File',
    'desk.crumbDetail': 'Work details',
    'desk.crumbSession': 'Work conversation',
    'desk.searchGlobal': 'Global search',
    'desk.tools': 'Tools menu',
    'desk.menuRefresh': 'Refresh platform data',
    'desk.menuCompact': 'Compact layout',
    'desk.menuExpert': 'Expert diagnostics',
    'desk.connected': 'Platform connected',
    'desk.brandSuffix': 'Workspace',
    'review.title': 'Business review',
    'review.request': 'Request review',
    'review.approve': 'Approve',
    'review.reject': 'Reject',
    'status.QUEUED': 'Queued',
    'status.STARTING': 'Starting',
    'status.RUNNING': 'Running',
    'status.WAITING_FOR_USER': 'Waiting for answer',
    'status.FINALIZING': 'Finalizing',
    'status.CANCELLING': 'Stopping',
    'status.SUCCEEDED': 'Succeeded',
    'status.FAILED': 'Failed',
    'status.CANCELLED': 'Cancelled',
    'status.UNKNOWN': 'Unknown',
    'label.lastUpdated': 'Last updated',
    'label.language': 'Language',
    'label.timeZone': 'Time zone',
    'hint.creatingConversation': 'Creating a dedicated conversation for this work…',
    'desk.index': 'Work index',
    'desk.filters': 'Filters',
    'desk.rowLabel': 'View the summary of "{title}"',
    'desk.current': 'Current conversation',
    'desk.backToIndex': 'Back to the work index',
    'desk.emptyTitle': 'No work selected',
    'brief.project': 'Project',
    'brief.application': 'Application',
    'brief.enter': 'Enter the work conversation',
    'brief.viewRuns': 'View run records',
    'brief.needsReview': 'Review pending',
    'brief.recentRun': 'Most recent run',
    'brief.noRuns': 'This work has no run record yet.',
    'brief.noRunsHint': 'A plain conversation registers no files.',
    'brief.runsError': 'Could not locate a run record',
    'brief.artifacts': 'Work files',
    'brief.artifactCount': '{count} files',
    'brief.noArtifacts': 'This run registered no files.',
    'brief.noRunArtifacts': 'No run to locate yet; a plain conversation registers no files.',
    'brief.artifactsError': 'Could not read the files',
    'brief.download': 'Download file',
    'brief.downloadFailed': 'Download failed',
    'brief.sealed': 'Sealed',
    'brief.unsealed': 'Not sealed',
    'brief.genericFile': 'File',
    'brief.latestActivity': 'Latest activity',
    'brief.noEvents': 'This run has no recorded events.',
    'brief.noActivity': 'Activity will appear here once this work has a run.',
    'brief.eventsError': 'Could not read the activity',
    'brief.pending': 'Needs your attention',
    'brief.archived': 'This work is archived; its records and files stay viewable.',
    'brief.showAll': 'Show all {count}',
    'brief.collapse': 'Collapse',
    'rail.currentRun': 'Current run',
    'rail.pending': 'Needs attention',
    'rail.files': 'Files',
    'rail.runs': 'Run records',
    'rail.launch': 'Start a run',
    'rail.materials': 'Work materials',
    'panel.formation.title': 'Formation and steps',
    'panel.formation.cancelRequested': 'Cancellation requested',
    'panel.formation.error': 'Could not read this work\u2019s formation: {message}',
    'panel.formation.notFound': 'No formation yet: start a run to generate it.',
    'panel.formation.start': 'Start formation',
    'panel.formation.starting': 'Starting…',
    'panel.formation.plan': 'Plan {planId} · version {revision}',
    'panel.formation.scenario': 'Scenario {scenarioId} · max concurrency {count}',
    'panel.formation.steps': 'Steps',
    'panel.formation.empty': 'This work has no formation steps yet.',
    'panel.formation.stepLine': 'Step {stepId} · role {roleId} · {kind} · {state} · {attempts} attempts',
    'panel.formation.degradations': 'Degradations',
    'panel.formation.noDegradations': 'No degradation was recorded.',
    'panel.formation.degradationLine': 'Step {stepId}: {fromRoleId} → {degradedTo} · {vacancy}',
    'panel.formation.vacancyNoted': 'vacancy noted',
    'panel.formation.vacancyUnnoted': 'vacancy not noted',
    'panel.formation.resolutions': 'Resolutions',
    'panel.formation.noResolutions': 'No UNKNOWN resolution was recorded.',
    'panel.formation.resolutionLine': 'Step {stepId}: resolved as {disposition} · evidence {evidenceRef}',
    'panel.formation.kind.lead': 'Lead',
    'panel.formation.kind.contribution': 'Contribution',
    'panel.formation.kind.integration': 'Integration',
    'panel.formation.kind.review': 'Review',
    'panel.formation.state.PENDING': 'Pending',
    'panel.formation.state.RUNNING': 'Running',
    'panel.formation.state.UNKNOWN': 'Outcome unknown',
    'panel.formation.state.DONE': 'Done',
    'panel.formation.state.FAILED': 'Failed',
    'panel.formation.state.CANCELLED': 'Cancelled',
    'panel.formation.state.SKIPPED': 'Skipped',
    'panel.formation.state.DEGRADED': 'Degraded',
    'panel.formation.disposition.FAILED': 'failed',
    'panel.formation.disposition.DONE': 'done',
    'panel.usage.title': 'Usage and cost',
    'panel.usage.error': 'Could not read this work\u2019s usage: {message}',
    'panel.usage.unknown': 'Unknown',
    'panel.usage.statusLine': 'Report status: {status}',
    'panel.usage.reportCount': '{count} reports',
    'panel.usage.byRole': 'By role',
    'panel.usage.noByRole': 'No usage report per role.',
    'panel.usage.roleLine': 'Role {key} · {count} reports',
    'panel.usage.byModel': 'By model',
    'panel.usage.noByModel': 'No usage report per model.',
    'panel.usage.modelLine': 'Model {key} · {count} reports',
    'panel.usage.inputTokens': 'Input tokens',
    'panel.usage.outputTokens': 'Output tokens',
    'panel.usage.toolCalls': 'Tool calls',
    'panel.usage.queueMs': 'Queue ms',
    'panel.usage.serviceMs': 'Service ms',
    'panel.usage.validationCost': 'Validation cost',
    'panel.usage.failures': 'Failures',
    'panel.usage.recalls': 'Recalls',
    'panel.usage.status.REPORTED': 'Reported',
    'panel.usage.status.PARTIAL': 'Partly reported',
    'panel.usage.status.UNKNOWN': 'Unknown',
    'panel.diagnosis.title': 'Run diagnosis',
    'panel.diagnosis.error': 'Could not read the run diagnosis: {message}',
    'panel.diagnosis.generatedAt': 'Generated {at}',
    'panel.diagnosis.byState': 'By run state',
    'panel.diagnosis.byRole': 'By role',
    'panel.diagnosis.byProject': 'By project',
    'panel.diagnosis.empty': 'Nothing recorded for this dimension.',
    'panel.diagnosis.countLine': '{key} · {count}',
    'panel.diagnosis.recentFailures': 'Recent failures',
    'panel.diagnosis.noFailures': 'No failure was recorded.',
    'panel.diagnosis.failureLine': 'Run {runId} · {at} · {code}',
    'panel.plan.title': 'Plan activity',
    'panel.plan.trimmed': '{count} items trimmed by permissions',
    'panel.plan.error': 'Could not read this work\u2019s plan activity: {message}',
    'panel.plan.notFound': 'No plan yet: start a run to generate it.',
    'panel.plan.goals': 'Goals and roles',
    'panel.plan.noGoals': 'No visible role goal.',
    'panel.plan.goalLine': 'Role {roleId}: {goal}{project}',
    'panel.plan.projectSuffix': ' (project {projectId})',
    'panel.plan.versions': 'Plan versions',
    'panel.plan.noVersions': 'No plan version was recorded.',
    'panel.plan.versionLine': 'Revision {revision} · trigger evidence: {evidence}',
    'panel.plan.versionNoEvidence': 'Revision {revision} · no trigger evidence recorded',
    'panel.plan.decisionSummary': 'Decision summary',
    'panel.plan.decisionNone': 'No visible decision summary.',
    'panel.plan.owned': 'Decisions you personally own',
    'panel.plan.ownedHint': 'Decision packages route only to the current post holder through the to-do list; evidence, counter-evidence and rejected options are read inside that package. This panel never decides and never shows restricted titles or counts.',
    'panel.plan.basis': 'Professional basis (executed tool results)',
    'panel.plan.noBasis': 'No executed tool result.',
    'panel.plan.suggested': 'Model suggestions (not executed)',
    'panel.plan.noSuggested': 'No model suggestion.',
    'panel.plan.evidenceLine': '{name} · {origin}',
    'panel.plan.gaps': 'Pending inputs (knowledge gaps)',
    'panel.plan.noGaps': 'No knowledge gap is pending.',
    'panel.plan.observed': 'Observed results',
    'panel.plan.noObserved': 'No observed result yet.',
    'panel.plan.changeOrStop': 'Reason for replanning or stopping',
    'panel.plan.changeOrStopNone': 'No replanning or stopping reason was recorded.',
    'panel.plan.artifacts': 'Artifacts and review conclusions',
    'panel.plan.noArtifacts': 'No artifact was recorded.',
    'panel.plan.artifactLine': 'Artifact {artifactId} · revision {revision} · review: {conclusion}{superseded}',
    'panel.plan.artifactNoConclusion': 'not recorded',
    'panel.plan.artifactSuperseded': ' · superseded by {artifactId}',
    'panel.reassign.title': 'Plan reassignment',
    'panel.reassign.error': 'Could not read this work\u2019s plan: {message}',
    'panel.reassign.planLine': 'Plan {planId} · current revision {revision}',
    'panel.reassign.steps': 'Steps',
    'panel.reassign.empty': 'The plan has no steps.',
    'panel.reassign.stepLine': 'Step {stepId} · role {roleId} · {state}',
    'panel.reassign.state.not-started': 'Not started',
    'panel.reassign.state.queued': 'Queued',
    'panel.reassign.state.running': 'Running',
    'panel.reassign.roleInputLabel': 'New role for step {stepId}',
    'panel.reassign.addChange': 'Add reassignment',
    'panel.reassign.collected': 'Collected reassignments',
    'panel.reassign.noChanges': 'No reassignment has been added yet.',
    'panel.reassign.changeLine': 'Step {stepId}: {fromRoleId} → {toRoleId}',
    'panel.reassign.remove': 'Remove',
    'panel.reassign.preview': 'Preview',
    'panel.reassign.confirm': 'Confirm reassignment',
    'panel.reassign.submitting': 'Submitting reassignment…',
    'panel.reassign.submitError': 'Reassignment failed: {message}',
    'panel.reassign.previewSummary': 'Reassignments to apply ({count})',
    'panel.reassign.summaryLine': 'Step {stepId}: {fromRoleId} → {toRoleId}',
    'panel.reassign.newRevision': 'Plan revision after reassignment: {revision}',
    'panel.reassign.fail.PLAN_REVISION_CONFLICT': 'The plan revision has moved and the preview is stale; reload the plan before reassigning.',
    'panel.reassign.fail.STEP_NOT_FOUND': 'A reassignment references a step that is not in the plan; it was rejected by the view model.',
    'panel.reassign.fail.STEP_ALREADY_STARTED': 'Only steps that have not started can be reassigned; started steps were rejected.',
    'panel.issues.title': 'Issues',
    'panel.issues.error': 'Could not read this work\u2019s issues: {message}',
    'panel.issues.empty': 'No issue was recorded for this work.',
    'panel.issues.category.clarification': 'Clarification',
    'panel.issues.category.native-authorization': 'Native authorization',
    'panel.issues.category.environment-failure': 'Environment failure',
    'panel.issues.category.business-review': 'Business review',
    'panel.issues.tier': 'Tier {tier}',
    'panel.issues.ownerLine': 'Owner: {owner}',
    'panel.issues.metaLine': 'Source run {runId} · revision {revision}',
    'panel.issues.metaNoRun': 'Revision {revision}',
    'panel.issues.answerLine': 'Answer · revision {revision}: {answer}',
    'panel.issues.todoOnly': 'Only A1 to-dos',
    'panel.issues.todoOnlyEmpty': 'No A1 to-do is open.',
    'panel.issues.key': 'Key {key}',
    'panel.issues.declared': 'Declared category',
    'panel.issues.undeclared': 'Undeclared category',
    'panel.issues.owningSide': 'Owning side: {side}',
    'panel.issues.assignee': 'Assignee: {assignee}',
    'panel.issues.answerInputLabel': 'Answer finding {key}',
    'panel.issues.answerSubmit': 'Submit answer',
    'panel.issues.answerSubmitting': 'Submitting…',
    'panel.issues.answerStale': 'This finding was updated by someone else; refresh and try again: {message}',
    'panel.issues.answerFailed': 'Could not submit the answer: {message}',
    'panel.issues.answerUnbound': 'This finding is not bound to a run, so no answer can be submitted.',
    'panel.citations.title': 'Knowledge citations',
    'panel.citations.incomplete': 'Citation incomplete',
    'panel.citations.error': 'Could not read this run\u2019s knowledge citations: {message}',
    'panel.citations.empty': 'No knowledge citation was recorded for this run.',
    'panel.citations.elementLine': '{element}: {value}',
    'panel.model-route.title': 'Model route',
    'panel.model-route.state': 'Route state: {state}',
    'panel.model-route.facts': 'Route facts',
    'panel.model-route.factLine': '{fact}: {value}',
    'panel.model-route.factTrue': 'Yes',
    'panel.model-route.factFalse': 'No',
    'panel.model-route.factAbsent': 'Not provided',
    'panel.model-route.error': 'Could not read this run\u2019s model route: {message}',
    'panel.execution-environment.title': 'Execution environment',
    'panel.execution-environment.unavailable': 'No execution directory was recorded for this run.',
    'panel.execution-environment.fieldLine': '{field}: {value}',
    'panel.execution-environment.error': 'Could not read this run\u2019s execution environment: {message}',
    'panel.execution-environment.unprovided': 'The control plane does not provide execution-environment facts.',
    'panel.execution-environment.isolation': 'Isolation',
    'panel.runOverview.title': 'Run overview',
    'panel.runOverview.goal': 'Goal',
    'panel.runOverview.plan': 'Plan',
    'panel.runOverview.decision': 'Decision rationale',
    'panel.runOverview.evidence': 'Tool evidence',
    'panel.runOverview.gaps': 'Gaps',
    'panel.runOverview.stop': 'Stop reason',
    'panel.runOverview.none': 'Not recorded',
    'panel.runOverview.error': 'Could not read the run overview: {message}',
    'panel.runOverview.planLine': 'Revision {revision} \u00b7 Triggering evidence: {evidence}',
    'panel.runOverview.evidenceLine': '{name} ({origin})',
    'panel.runOverview.originUnknown': 'Source not recorded',
    'panel.runOverview.expand': 'Show run overview',
    'panel.runOverview.collapse': 'Hide overview',
    'panel.residency.title': 'Region residency',
    'panel.residency.region': 'Region',
    'panel.residency.release': 'Release residency',
    'panel.residency.crossRegion': 'Cross-region consumption',
    'panel.residency.unknown': 'Unknown',
    'panel.residency.allowed': 'Allowed',
    'panel.residency.denied': 'Denied',
    'panel.residency.fieldLine': '{field}: {value}',
    'panel.residency.error': 'Could not read region residency: {message}',
    'panel.project-profile.title': 'Project profile',
    'panel.project-profile.error': 'Could not read this project\u2019s profile: {message}',
    'panel.project-profile.empty': 'No profile fields were recorded for this project.',
    'panel.project-profile.projectLine': 'Project {projectId}',
    'panel.project-profile.fieldLine': '{field}: {value}',
    'panel.project-profile.confidence': 'Confidence {confidence}',
    'panel.project-profile.evidence': 'Evidence {location}',
    'panel.knowledgeReview.lens.readButton': 'Read via validation lens',
    'panel.knowledgeReview.lens.reading': 'Reading\u2026',
    'panel.knowledgeReview.lens.recorded': 'Evidence recorded',
    'panel.knowledgeReview.lens.notVisible': 'Not visible',
    'panel.knowledgeReview.lens.denied': 'Read denied',
    'panel.knowledgeReview.lens.project': 'Project',
    'panel.knowledgeReview.lens.role': 'Source role',
    'panel.knowledgeReview.lens.method': 'De-identified method',
    'panel.knowledgeReview.lens.digest': 'Content digest',
    'panel.knowledgeReview.lens.receipt': 'Validation receipt digest',
    'panel.knowledgeReview.lens.unavailable': 'Review details are missing or do not match this revision. Refresh the list and read again.',
    'panel.knowledgeReview.lens.accept': 'Confirm clinical review',
    'panel.knowledgeReview.lens.refresh': 'Refresh candidates',
    'panel.knowledgeReview.title': 'Knowledge review',
    'brand.name': 'EMERALD Enterprise AI',
    'panel.knowledgeReview.intro': 'CANDIDATE rows are visible only on this review surface and are always marked unverified; passing technical validation (VALIDATED) does not activate; only release under an audience pointer (ACTIVE) makes them consumable. This surface offers no model self-approval entry.',
    'panel.knowledgeReview.loadFailed': 'Unable to load knowledge candidates: ',
    'panel.knowledgeReview.deniedPresentation': 'Knowledge candidates are temporarily unavailable: the enterprise review delegation issuer is not configured (KNOWLEDGE_SERVICE_PRESENTATION_DENIED). This is a deployment configuration gap, not a permission problem with your account; contact an administrator to assemble the issuer, then retry.',
    'panel.knowledgeReview.empty': 'No candidates on the review surface (candidate existence counts appear in the zero-hit diagnosis).',
    'panel.knowledgeReview.accept': 'Submit acceptance command',
    'panel.knowledgeReview.export': 'Export receipts',
    'panel.knowledgeReview.exportFailed': 'Failed to export receipts',
    'panel.knowledgeReview.audit.title': 'Activation audit',
    'panel.knowledgeReview.audit.none': 'No recorded acceptance or receipt events',
    'panel.knowledgeReview.audit.acceptedEvent': 'Acceptance event',
    'panel.knowledgeReview.audit.receipts': 'Validation receipts',
    'panel.knowledgeReview.refs.title': 'Citation / basis trail',
    'panel.knowledgeReview.refs.none': 'No inline citation trail (reference-party query not assembled)',
    'panel.knowledgeReview.state.title': 'State disposition',
    'panel.knowledgeReview.state.revoke': 'Mark revoked',
    'panel.knowledgeReview.state.supersede': 'Mark superseded',
    'panel.knowledgeReview.state.conflict': 'Mark conflict',
    'panel.knowledgeReview.state.confirmHint': 'Double confirmation: submitting records the state and audit event for this candidate (history is kept, never rewritten); fill in a reason, then confirm.',
    'panel.knowledgeReview.state.reason': 'Reason',
    'panel.knowledgeReview.state.reasonRequired': 'Reason is required',
    'panel.knowledgeReview.state.confirm': 'Confirm submission',
    'panel.knowledgeReview.state.cancel': 'Cancel',
    'panel.knowledgeReview.state.working': 'Submitting…',
    'panel.knowledgeReview.state.failed': 'State disposition failed: ',
    'panel.knowledgeReview.state.done': 'State disposition submitted; list refreshed',
    'panel.knowledgeInventory.title': 'Knowledge inventory summary',
    'panel.knowledgeInventory.intro': 'Server-side independent statistics (signer unavailability does not affect this inventory): total revisions, distinct items, latest vs history revisions listed separately; non-card, incomplete-card and unparseable revisions are three independent categories, none of them means invalid; authorization denials and data anomalies are shown explicitly, never disguised as 0.',
    'panel.knowledgeInventory.readonly': 'Read-only inventory',
    'panel.knowledgeInventory.authorityNote': 'Read-only inventory is not review authorization; dispositions must use the trusted enterprise review entry. The local (local-operator) shape cannot substitute enterprise review issuance.',
    'panel.knowledgeInventory.query': 'Run inventory',
    'panel.knowledgeInventory.querying': 'Counting…',
    'panel.knowledgeInventory.loadFailed': 'Inventory failed: ',
    'panel.knowledgeInventory.denied': 'Knowledge inventory is temporarily unavailable (KNOWLEDGE_SERVICE_PRESENTATION_DENIED). This is a deployment-shape gap: the local (local-operator) shape cannot substitute enterprise review issuance; dispositions must use the trusted enterprise review entry. This is not a permission problem with the current account.',
    'panel.knowledgeInventory.anomaly': 'Inventory data anomaly: the server response is not a valid summary (missing fields or non-numeric values); per contract it is never displayed as 0.',
    'panel.knowledgeInventory.totalRevisions': 'Total revisions: ',
    'panel.knowledgeInventory.distinctItems': 'Distinct items: ',
    'panel.knowledgeInventory.latestRevisions': 'Latest revisions: ',
    'panel.knowledgeInventory.historyRevisions': 'History revisions: ',
    'panel.knowledgeInventory.state.ACTIVE': 'ACTIVE: ',
    'panel.knowledgeInventory.state.CANDIDATE': 'CANDIDATE: ',
    'panel.knowledgeInventory.state.REVOKED': 'REVOKED: ',
    'panel.knowledgeInventory.state.SUPERSEDED': 'SUPERSEDED: ',
    'panel.knowledgeInventory.state.CONFLICT': 'CONFLICT: ',
    'panel.knowledgeInventory.nonCardRevisions': 'Non-card revisions: ',
    'panel.knowledgeInventory.incompleteCardRevisions': 'Incomplete-card revisions: ',
    'panel.knowledgeInventory.unparseableRevisions': 'Unparseable revisions: ',
    'panel.knowledgeInventory.heldCandidates': 'Held candidates: ',
    'panel.knowledgeReview.hold.title': 'Hold / resume',
    'panel.knowledgeReview.hold.note': 'Hold is a reversible quarantine: acceptance and terminal dispositions are disabled while held; resume always uses RELEASE_HOLD.',
    'panel.knowledgeReview.hold.hold': 'Hold',
    'panel.knowledgeReview.hold.resume': 'Resume',
    'panel.knowledgeReview.hold.confirmHint': 'Double confirmation: submits a versioned hold record and audit event (history preserved); the evidence reference is a system-only reference without payload content.',
    'panel.knowledgeReview.hold.reason': 'Hold reason',
    'panel.knowledgeReview.hold.reasonFixed': 'Resume reason is fixed to RELEASE_HOLD',
    'panel.knowledgeReview.hold.evidenceRef': 'Evidence reference (required, system-only, no payload content)',
    'panel.knowledgeReview.hold.evidenceHint': 'The evidence reference is an internal evidence number only (e.g. QA-1234): no paths, URLs, emails or payload content; no business material uploads.',
    'panel.knowledgeReview.hold.evidenceInvalid': 'Invalid evidence reference format: must start with a letter or digit, contain only letters, digits, dot, underscore and hyphen, up to 96 characters (e.g. QA-1234).',
    'panel.knowledgeReview.hold.confirm': 'Confirm',
    'panel.knowledgeReview.hold.cancel': 'Cancel',
    'panel.knowledgeReview.hold.working': 'Submitting…',
    'panel.knowledgeReview.hold.failed': 'Hold/resume failed: ',
    'panel.knowledgeReview.hold.done': 'Hold/resume submitted; list refreshed',
    'panel.knowledgeReview.hold.unchanged': 'Server reported no change (idempotent, no new record)',
    'panel.knowledgeReview.hold.heldBadge': 'Held (acceptance and terminal dispositions disabled)',
    'panel.knowledgeReview.hold.reason.TEST_ARTIFACT': 'Test artifact',
    'panel.knowledgeReview.hold.reason.EMPTY_PAYLOAD': 'Empty payload',
    'panel.knowledgeReview.hold.reason.VERIFIED_DUPLICATE': 'Verified duplicate',
    'panel.knowledgeReview.hold.reason.DISPROVED': 'Disproved',
    'panel.knowledgeReview.unverified': 'Unverified: candidates do not enter snapshots and stay invisible to business Runs.',
    'panel.knowledgeReview.activationNote': 'Passing validation does not activate automatically; consumption is decided by audience pointer release.',
    'panel.knowledgeReview.revision': 'Revision',
    'panel.knowledgeReview.run': 'Run',
    'panel.knowledgeReview.noSourceRun': 'No source Run',
    'panel.knowledgeReview.sourceCase': 'Source case: ',
    'panel.knowledgeReview.syntheticCases': 'Synthetic cases: ',
    'panel.knowledgeReview.hygiene': 'Hygiene category counts: ',
    'panel.knowledgeReview.hygieneNone': 'none',
    'panel.knowledgeReview.release': 'Release: ',
    'panel.knowledgeReview.release.current': 'current (pointer v',
    'panel.knowledgeReview.release.withdrawn': 'withdrawn (pointer v',
    'panel.knowledgeReview.lens.pending': 'Check the project, source role and method for this revision before confirming.',
    'panel.knowledgeReview.lens.incomplete': 'This revision has no valid technical validation receipt.',
    'panel.knowledgeReview.lens.fieldLine': '{field}: {value}',
    'panel.knowledgeReview.lens.field.at': 'Read at',
    'panel.knowledgeReview.lens.field.viewerRole': 'Viewer role',
    'panel.knowledgeReview.lens.field.viewerSubject': 'Viewer subject',
    'panel.knowledgeReview.lens.field.revision': 'Revision',
    'panel.knowledgeReview.lens.field.channel': 'Channel',
    'panel.knowledgeReview.lens.field.knowledgeId': 'Knowledge ID',
    'panel.knowledgeReview.lens.field.locator': 'Locator',
    'panel.knowledgeReview.lens.field.description': 'Description',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_VALIDATION_FORBIDDEN': 'The caller is not a case-authorized knowledge engineer or independent validator / QC; the validation lens refused the read.',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_ROLE_DENIED': 'This role is not on the validation lens allow list.',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_TENANT_MISMATCH': 'The viewer\u2019s tenant does not own this knowledge revision.',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED': 'The viewer holds no authorization for this case; the revision stays unread.',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_VIEWER_UNRESOLVED': 'The viewer directory is not configured or the subject is not registered; identity cannot be verified.',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_VIEWER_DIRECTORY_EXPIRED': 'The viewer directory has expired; registration must be renewed before reading.',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_REQUEST_INVALID': 'The read request is invalid and was not processed.',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_SERVICE_UNAVAILABLE': 'The knowledge authority service is unavailable; try again later.',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_WITHDRAWN': 'This revision is withdrawn and invisible on every channel.',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_CANDIDATE_CHANNEL_CLOSED': 'Candidate revisions are readable through the validation lens only.',
    'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_NOT_CANDIDATE': 'This revision is no longer a candidate; the validation lens no longer opens it.',
    'page.coverage.title': 'Coverage matrix',
    'page.coverage.subtitle': 'Active/candidate counts, validators and blank cells by plugin \u00d7 scenario family \u00d7 page set \u00d7 EDC family; zero-denominator cells honestly read \u201cnot estimable\u201d, missing facts stay blank.',
    'page.coverage.error': 'Could not read the coverage matrix: {message}',
    'page.coverage.empty': 'The coverage matrix has no cells to show.',
    'page.coverage.col.plugin': 'Plugin',
    'page.coverage.col.scenarioFamily': 'Scenario family',
    'page.coverage.col.pageSet': 'Page set',
    'page.coverage.col.edcFamily': 'EDC family',
    'page.coverage.col.active': 'ACTIVE',
    'page.coverage.col.candidate': 'CANDIDATE',
    'page.coverage.col.validators': 'Validators',
    'page.coverage.col.denominator': 'Denominator',
    'page.coverage.col.status': 'Status',
    'nav.decisions': 'Decision inbox',
    'nav.audit': 'Audit search',
    'nav.facts': 'Four-axis facts',
    'nav.spot-checks': 'Spot checks',
    'page.spotChecks.title': 'Spot checks',
    'page.spotChecks.subtitle': 'Samples the control plane drew from decisions already made, filterable by state and source; expand a row to see the runs and delivery packages that sample affects. This page is read-only — verdicts belong to the control plane.',
    'page.spotChecks.list': 'Samples',
    'page.spotChecks.total': '{total} samples',
    'page.spotChecks.empty': 'No sample matches the current filters.',
    'page.spotChecks.loading': 'Reading…',
    'page.spotChecks.error': 'Could not read spot-check samples: {message}',
    'page.spotChecks.previous': 'Previous',
    'page.spotChecks.next': 'Next',
    'page.spotChecks.code.PLATFORM_AUTHORIZATION_DENIED': 'The platform denied the operation: this principal has no spot-check read authorization.',
    'panel.spotChecks.stateFilter': 'Filter by state',
    'panel.spotChecks.stateAny': 'All states',
    'panel.spotChecks.sourceFilter': 'Filter by source',
    'panel.spotChecks.sourceAny': 'All sources',
    'panel.spotChecks.col.sampleId': 'Sample',
    'panel.spotChecks.col.source': 'Source',
    'panel.spotChecks.col.subject': 'Subject',
    'panel.spotChecks.col.level': 'Level',
    'panel.spotChecks.col.reason': 'Drawn because',
    'panel.spotChecks.col.status': 'State',
    'panel.spotChecks.col.sampledAt': 'Sampled at',
    'panel.spotChecks.col.affected': 'Affected scope',
    'panel.spotChecks.col.runId': 'Run',
    'panel.spotChecks.col.packageId': 'Package',
    'panel.spotChecks.col.workId': 'Work',
    'panel.spotChecks.col.state': 'State',
    'panel.spotChecks.noWork': 'No work linked',
    'panel.spotChecks.affectedShow': 'Show affected scope',
    'panel.spotChecks.affectedHide': 'Hide affected scope',
    'panel.spotChecks.affectedRuns': 'Affected runs',
    'panel.spotChecks.affectedRunsEmpty': 'No run is affected.',
    'panel.spotChecks.affectedPackages': 'Affected delivery packages',
    'panel.spotChecks.affectedPackagesEmpty': 'No delivery package is affected.',
    'panel.spotChecks.affectedLoading': 'Reading the affected scope…',
    'panel.spotChecks.affectedError': 'Could not read the affected scope: {message}',
    'panel.spotChecks.status.PENDING': 'Awaiting verdict',
    'panel.spotChecks.status.CORRECT': 'Verdicted correct',
    'panel.spotChecks.status.MISJUDGED': 'Verdicted misjudged',
    'panel.spotChecks.source.DECISION_AUDIT': 'Decision audit',
    'panel.spotChecks.source.DECISION_PACKAGE': 'Decision package',
    'panel.spotChecks.source.AUTO_DISPOSITION': 'Automatic disposition',
    'panel.spotChecks.reason.RANDOM': 'Random draw',
    'panel.spotChecks.reason.HIGH_APPROVAL_RATE': 'High approval rate',
    'panel.spotChecks.reason.SHORT_REVIEW': 'Short review',
    'panel.spotChecks.reason.ABNORMAL_DISPOSITION': 'Abnormal disposition',
    'page.decisions.title': 'Decision inbox',
    'page.decisions.subtitle': 'Decision packages waiting for you, earliest deadline first; read the evidence, then decide, withdraw or reassign.',
    'page.decisions.total': '{total} packages',
    'page.decisions.list': 'To decide',
    'page.decisions.empty': 'No decision package needs you.',
    'page.decisions.error': 'Could not read decision packages: {message}',
    'page.decisions.detailError': 'Could not read decision package detail: {message}',
    'panel.decision.title': 'Decision package',
    'panel.decision.escalatedFlag': 'Escalated',
    'panel.decision.rowLine': 'Post {post} · due {until}',
    'panel.decision.status.PENDING': 'Pending',
    'panel.decision.status.ESCALATED': 'Escalated',
    'panel.decision.status.DECIDED': 'Decided',
    'panel.decision.status.EXPIRED': 'Expired',
    'panel.decision.status.WITHDRAWN': 'Withdrawn',
    'panel.decision.blocked.closed': 'This package is closed and can no longer be decided.',
    'panel.decision.blocked.expired': 'This package has passed its validity and can no longer be decided.',
    'panel.decision.blocked.evidence': 'Read the evidence and counter-evidence before deciding.',
    'panel.decision.blocked.counterEvidence': 'This package has no counter-evidence and cannot be submitted.',
    'panel.decision.code.DECISION_PACKAGE_CLOSED': 'This package is closed; the operation was not accepted.',
    'panel.decision.code.DECISION_PACKAGE_EXPIRED': 'This package has expired; the operation was not accepted.',
    'panel.decision.code.DECISION_ACTOR_NOT_ROUTED': 'You are not routed for this package and cannot act on it.',
    'panel.decision.code.PLATFORM_AUTHORIZATION_DENIED': 'The platform denied the operation: this principal has no such authorization.',
    'panel.decision.code.PLATFORM_REQUEST_TIMEOUT': 'The request timed out before completing; please retry.',
    'panel.decision.side.for': 'Supporting',
    'panel.decision.side.against': 'Counter',
    'panel.decision.side.both': 'Both sides',
    'panel.decision.subject': 'Subject',
    'panel.decision.status': 'Status',
    'panel.decision.recommendation': 'Recommendation',
    'panel.decision.validUntil': 'Valid until',
    'panel.decision.waitPolicy': 'Wait policy',
    'panel.decision.evidence': 'Evidence references',
    'panel.decision.evidenceNone': 'No evidence reference recorded.',
    'panel.decision.evidenceLine': '{ref} · {label}',
    'panel.decision.options': 'Options',
    'panel.decision.optionNone': 'No option recorded.',
    'panel.decision.optionLine': '{id} · {description}',
    'panel.decision.rejected': 'Rejected options',
    'panel.decision.rejectedNone': 'No rejected option.',
    'panel.decision.routing': 'Routing and escalation',
    'panel.decision.routingLine': 'Post {postId} · level {level} · assignees {assignees}',
    'panel.decision.noEscalation': 'No escalation recorded.',
    'panel.decision.escalatedAt': 'Escalated at {at}',
    'panel.decision.manualDispatch': 'Manually reassigned by {actor} at {at}; reason: {reason}',
    'panel.decision.decision': 'Recorded decision',
    'panel.decision.decisionNone': 'Not decided yet.',
    'panel.decision.decisionLine': 'Outcome {outcome} · by {actor} · {at} · note: {note}',
    'panel.decision.evidenceSeen': 'I have read the evidence and the counter-evidence',
    'panel.decision.note': 'Decision note',
    'panel.decision.notePlaceholder': 'State the basis for the decision; a package without counter-evidence cannot be submitted.',
    'panel.decision.approve': 'Approve',
    'panel.decision.reject': 'Reject',
    'panel.decision.submitting': 'Submitting…',
    'panel.decision.withdrawReason': 'Withdrawal reason',
    'panel.decision.withdraw': 'Withdraw package',
    'panel.decision.assignee': 'New assignee',
    'panel.decision.reassignReason': 'Reassignment reason',
    'panel.decision.reassign': 'Reassign',
    'panel.decision.actionError': 'The operation was not accepted: {message}',
    'panel.globalStop.title': 'Global stop',
    'panel.globalStop.active': 'Active',
    'panel.globalStop.activeYes': 'Active',
    'panel.globalStop.activeNo': 'Not active',
    'panel.globalStop.epoch': 'Epoch',
    'panel.globalStop.triggeredBy': 'Triggered by',
    'panel.globalStop.triggeredAt': 'Triggered at',
    'panel.globalStop.releasedBy': 'Released by',
    'panel.globalStop.releasedAt': 'Released at',
    'panel.globalStop.none': 'None',
    'panel.globalStop.banner': 'Global stop is active: every A2/A3 action drops to A1, in-flight runs are closed out and no new work is dispatched. Release requires a second confirmation.',
    'panel.globalStop.error': 'Could not complete the global-stop operation: {message}',
    'panel.globalStop.trigger': 'Trigger global stop',
    'panel.globalStop.reason': 'Reason (required)',
    'panel.globalStop.triggerConfirm': 'I confirm triggering the global stop now',
    'panel.globalStop.triggerAction': 'Trigger global stop',
    'panel.globalStop.release': 'Release global stop',
    'panel.globalStop.confirmationBy': 'Confirmed by (required)',
    'panel.globalStop.releaseReason': 'Release reason (optional)',
    'panel.globalStop.releaseConfirm': 'I confirm releasing the global stop once more',
    'panel.globalStop.releaseAction': 'Release global stop',
    'panel.globalStop.submitting': 'Submitting…',
    'panel.globalStop.code.GLOBAL_STOP_ALREADY_ACTIVE': 'The global stop is already active and cannot be triggered twice.',
    'panel.globalStop.code.GLOBAL_STOP_RELEASE_UNCONFIRMED': 'The release was not confirmed; the global stop stays in force.',
    'panel.globalStop.code.GLOBAL_STOP_NOT_ACTIVE': 'The global stop is not active; nothing to release.',
    'panel.globalStop.code.PLATFORM_AUTHORIZATION_DENIED': 'The platform denied the operation: this principal has no such authorization.',
    'page.audit.title': 'Audit search',
    'page.audit.subtitle': 'Search the audit chain by action type and check its integrity; audit aids traceability and is not an electronic signature.',
    'page.audit.total': '{total} entries',
    'panel.audit.integrity': 'Chain integrity',
    'panel.audit.integrityError': 'Could not read chain integrity: {message}',
    'panel.audit.continuous': 'Chain intact: {entries} entries, head digest {head}',
    'panel.audit.broken': 'Chain broken: first broken sequence {sequence}, {entries} entries',
    'panel.audit.list': 'Audit entries',
    'panel.audit.error': 'Could not read audit entries: {message}',
    'panel.audit.empty': 'No matching audit entry.',
    'panel.audit.actionFilter': 'Filter by action type',
    'panel.audit.actionPlaceholder': 'Action type, e.g. AUTO_APPROVAL',
    'panel.audit.search': 'Search',
    'panel.audit.pager': 'Audit paging',
    'panel.audit.pageLine': 'From entry {offset}, {count} on this page, {total} in total',
    'panel.audit.col.sequence': 'Sequence',
    'panel.audit.col.createdAt': 'Time',
    'panel.audit.col.actor': 'Actor',
    'panel.audit.col.action': 'Action',
    'panel.audit.col.target': 'Target',
    'panel.audit.col.details': 'Details',
    'panel.audit.code.PLATFORM_AUTHORIZATION_DENIED': 'The platform denied the operation: this principal has no such authorization.',
    'panel.audit.code.PLATFORM_REQUEST_TIMEOUT': 'The request timed out before completing; please retry.',
    'panel.audit.completeness.title': 'Autonomy audit completeness',
    'panel.audit.completeness.line': 'Complete {complete} of {total}',
    'panel.audit.completeness.ratio': 'Completeness {ratio}',
    'panel.audit.completeness.error': 'Could not read the completeness: {message}',
    'panel.audit.autonomy.title': 'Autonomy audit events',
    'panel.audit.autonomy.total': '{total} entries',
    'panel.audit.autonomy.typeFilter': 'Filter by event type',
    'panel.audit.autonomy.typePlaceholder': 'Event types, comma separated',
    'panel.audit.autonomy.search': 'Search',
    'panel.audit.autonomy.error': 'Could not read the autonomy audit events: {message}',
    'panel.audit.autonomy.empty': 'No matching autonomy audit event.',
    'panel.audit.autonomy.pager': 'Autonomy audit paging',
    'panel.audit.autonomy.pageLine': 'From entry {offset}, {count} on this page, {total} in total',
    'panel.audit.autonomy.col.sequence': 'Sequence',
    'panel.audit.autonomy.col.at': 'Time',
    'panel.audit.autonomy.col.actor': 'Actor',
    'panel.audit.autonomy.col.action': 'Action',
    'panel.audit.autonomy.col.autonomyLevel': 'Autonomy level',
    'panel.audit.autonomy.col.outcome': 'Outcome',
    'panel.audit.autonomy.col.eventType': 'Event type',
    'page.facts.title': 'Four-axis facts',
    'page.facts.subtitle': 'Read the knowledge state, audience release, QC/UAT and clinical approval facts of one package; the four axes are shown separately and each stands on its own — a missing axis is labelled as not recorded.',
    'page.facts.packageId': 'Package ID',
    'page.facts.packagePlaceholder': 'Delivery package ID',
    'page.facts.load': 'Read',
    'page.facts.loading': 'Reading…',
    'page.facts.error': 'Could not read the four-axis facts: {message}',
    'page.facts.packageRequired': 'Enter a delivery package ID first.',
    'page.facts.code.PLATFORM_AUTHORIZATION_DENIED': 'The platform denied the operation: this principal has no such authorization.',
    'panel.facts.completeness': 'Per-axis completeness',
    'panel.facts.completenessYes': 'Recorded',
    'panel.facts.completenessNo': 'Not recorded',
    'panel.facts.axis.knowledgeState': 'Knowledge state',
    'panel.facts.axis.audienceRelease': 'Audience release',
    'panel.facts.axis.qcUat': 'QC/UAT',
    'panel.facts.axis.clinicalApproval': 'Clinical approval',
    'panel.facts.missing': 'Not recorded',
    'panel.facts.state': 'Value',
    'panel.facts.released': 'Released',
    'panel.facts.releasedYes': 'Yes',
    'panel.facts.releasedNo': 'No',
    'panel.facts.revision': 'Revision',
    'panel.facts.records': 'Recorded entries',
    'panel.facts.recordsEmpty': 'No entry is recorded on this axis.',
    'panel.facts.col.state': 'Value',
    'panel.facts.col.detail': 'Detail',
    'panel.facts.col.recordedBy': 'Recorded by',
    'panel.facts.col.recordedAt': 'Recorded at',
    'panel.facts.state.knowledgeState.CANDIDATE': 'Candidate',
    'panel.facts.state.knowledgeState.ACTIVE': 'Active',
    'panel.facts.state.knowledgeState.CONFLICT': 'Conflict',
    'panel.facts.state.knowledgeState.SUPERSEDED': 'Superseded',
    'panel.facts.state.knowledgeState.REVOKED': 'Revoked',
    'panel.facts.state.qcUat.NOT_RUN': 'Not run',
    'panel.facts.state.qcUat.PASSED': 'Passed',
    'panel.facts.state.qcUat.FAILED': 'Failed',
    'panel.facts.state.clinicalApproval.NOT_SUBMITTED': 'Not submitted',
    'panel.facts.state.clinicalApproval.APPROVED': 'Approved',
    'panel.facts.state.clinicalApproval.REJECTED': 'Rejected',
    'page.training.title': 'Training controller',
    'page.training.subtitle': 'Register a project and freeze the nine baselines, advance R0–R5 rounds and score each arm; missing gates are listed one by one and no advance is offered until they clear.',
    'page.training.error': 'Could not read training projects: {message}',
    'panel.training.projects': 'Training projects',
    'panel.training.projectEmpty': 'No training project has been registered yet.',
    'panel.training.projectLine': 'State {state} · baseline v{version}',
    'panel.training.refresh': 'Refresh',
    'panel.training.selectProject': 'Select a training project above first.',
    'panel.training.u01.title': 'U-01 Project registration',
    'panel.training.codeName': 'Project code name',
    'panel.training.controlledDir': 'Controlled directory',
    'panel.training.inputs': 'Input artifacts',
    'panel.training.inputLogicalName': 'Logical name',
    'panel.training.inputSha256': 'sha256',
    'panel.training.inputType': 'Type',
    'panel.training.addInput': 'Add input artifact',
    'panel.training.removeInput': 'Remove',
    'panel.training.masterDigest': 'Master digest (scoring side records presence only)',
    'panel.training.masterDigestHint': 'After registration only its presence is shown, never the digest itself',
    'panel.training.masterDigestPresent': 'Master digest registered',
    'panel.training.masterDigestAbsent': 'Master digest not registered',
    'panel.training.missing': 'Still missing required fields: {fields}',
    'panel.training.register': 'Register project',
    'panel.training.registering': 'Registering…',
    'panel.training.registered': 'Project registered; its input artifacts are frozen.',
    'panel.training.u02.title': 'U-02 Baseline and freeze',
    'panel.training.baselineValue': 'Baseline value',
    'panel.training.baselineHash': 'Baseline hash',
    'panel.training.baselineEditable': 'Freeze once all nine baselines are filled; after freezing there is no in-place edit.',
    'panel.training.baselineMissing': 'Still missing baseline items: {keys}',
    'panel.training.freeze': 'Freeze baseline',
    'panel.training.frozen': 'Baseline frozen.',
    'panel.training.frozenAt': 'Frozen at {at}',
    'panel.training.recompute': 'Recompute baseline as a new column',
    'panel.training.recomputed': 'Baseline recomputed as a new column.',
    'panel.training.onlyRecompute': 'Baseline is frozen: the only entry is "recompute as a new column"; older rounds keep their own column.',
    'panel.training.saving': 'Saving…',
    'panel.training.u03.title': 'U-03 Round console',
    'panel.training.rounds': 'Rounds',
    'panel.training.roundEmpty': 'This project has no rounds yet.',
    'panel.training.roundKind': 'Round id',
    'panel.training.createRound': 'Create round',
    'panel.training.roundLine': 'State {state} · baseline v{version} · arms {arms}',
    'panel.training.roundError': 'Could not read rounds: {message}',
    'panel.training.missingGates': 'Missing gates: {gates}',
    'panel.training.gatesClear': 'All gates are clear.',
    'panel.training.transition': 'Advance to',
    'panel.training.transitionAction': 'Advance',
    'panel.training.transitioned': 'Round state advanced.',
    'panel.training.stop': 'Stop event',
    'panel.training.stopAction': 'Record stop',
    'panel.training.stopEvent': 'Stop reason or event text',
    'panel.training.stopped': 'Stop event recorded.',
    'panel.training.acceptance': 'Acceptance verdict',
    'panel.training.acceptanceAction': 'Record verdict',
    'panel.training.acceptanceKey': 'Acceptance key, e.g. H-09',
    'panel.training.acceptanceVerdict': 'Verdict, e.g. PASS',
    'panel.training.acceptanceSaved': 'Acceptance verdict recorded.',
    'panel.training.processAudit': 'Process audit',
    'panel.training.processAuditDone': 'Done',
    'panel.training.processAuditPending': 'Not done',
    'panel.training.processAuditMark': 'Mark done',
    'panel.training.processAuditUndo': 'Undo mark',
    'panel.training.processAuditSaved': 'Process-audit mark updated.',
    'panel.training.coverage': 'Six-category coverage',
    'panel.training.coverageHint': 'A decimal in 0..1, e.g. 1',
    'panel.training.coverageLine': 'Current coverage {value}',
    'panel.training.coverageSet': 'Record coverage',
    'panel.training.coverageSaved': 'Coverage recorded.',
    'panel.training.roundInvalid': 'Void (artifacts archived read-only)',
    'panel.training.closeProgress': 'Close progress {value} ({state})',
    'panel.training.closeEnabled': 'May close',
    'panel.training.closeDisabled': 'Coverage is below 100%, closing is disabled',
    'panel.training.u04.title': 'U-04 Arms and delta',
    'panel.training.arms': 'Arms',
    'panel.training.armEmpty': 'This round has no arms yet.',
    'panel.training.armLine': 'State {state} · Run {runId}',
    'panel.training.armSelect': 'Select arm',
    'panel.training.planArm': 'Plan one arm',
    'panel.training.planArmAction': 'Plan',
    'panel.training.knowledgeMode': 'Knowledge mode',
    'panel.training.armPlanned': 'Arm planned.',
    'panel.training.armBinding': 'Bind a Run and the frozen fingerprints',
    'panel.training.armBindingMissing': 'All five frozen fingerprints are required (Run, input manifest, task book, model route, runtime bundle, scorer).',
    'panel.training.bindRunId': 'Run id',
    'panel.training.bindManifest': 'Input manifest digest',
    'panel.training.bindTaskBook': 'Task book hash',
    'panel.training.bindModelSelection': 'Model route selectionId',
    'panel.training.bindRuntimeBundle': 'Runtime bundle digest',
    'panel.training.bindScorer': 'Scorer version',
    'panel.training.bindSnapshot': 'Knowledge snapshot digest (ON arm only)',
    'panel.training.armBind': 'Bind',
    'panel.training.armBound': 'Arm bound.',
    'panel.training.armScore': 'Arm score',
    'panel.training.armScoreAction': 'Submit score',
    'panel.training.armScored': 'Score recorded.',
    'panel.training.metricName': 'Metric name',
    'panel.training.metricValue': 'Metric value (leave empty when not run)',
    'panel.training.metricRequired': 'Fill in at least one metric name.',
    'panel.training.addMetric': 'Add metric',
    'panel.training.removeMetric': 'Remove',
    'panel.training.delta': 'Delta',
    'panel.training.deltaAction': 'Read delta',
    'panel.training.deltaMetric': 'Metric name',
    'panel.training.deltaLine': 'OFF {off} · ON {on} · delta {delta}',
    'panel.training.deltaError': 'Could not read the delta: {message}',
    'panel.training.stale': 'Changed by someone else; refreshed',
    'panel.training.writeError': 'The operation failed: {message}',
    'panel.training.desensStatus': 'Desensitization status',
    'panel.training.desens.CLEAN': 'No residue',
    'panel.training.desens.PENDING': 'Pending review',
    'panel.training.desens.RESIDUAL': 'Residue present',
    'panel.training.als.title': 'ALS exemption (R1 blocked while PENDING)',
    'panel.training.als.reason': 'Ruling reason (optional)',
    'panel.training.als.save': 'Save ALS exemption',
    'panel.training.als.saved': 'ALS exemption saved.',
    'panel.training.als.PENDING': 'Undecided',
    'panel.training.als.EXEMPT': 'Exempted',
    'panel.training.als.REQUIRED': 'Required',
    'panel.training.projectInputLine': '{name} · {sha256} · {desens}',
    'panel.training.scoreColumn': 'Score column',
    'panel.training.column.baseline': 'Baseline',
    'panel.training.column.regression': 'Regression',
    'panel.training.column.blind': 'Blind',
    'panel.training.gateReasonsLine': 'Gate reasons: {reasons}',
    'panel.training.classification.title': 'U-04 Variance review',
    'panel.training.classification.selectProject': 'Select a training project first.',
    'panel.training.classification.round': 'Review round',
    'panel.training.classification.noRound': 'This project has no rounds yet.',
    'panel.training.classification.progressFallback': 'No per-item records; falling back to coverage {ratio}',
    'panel.training.classification.progressRecorded': 'Recorded {recorded}/{total} ({percent}%)',
    'panel.training.classification.formTitle': 'Record a variance item',
    'panel.training.classification.itemId': 'Variance item id',
    'panel.training.classification.category': 'Category',
    'panel.training.classification.disposition': 'Disposition',
    'panel.training.classification.evidence': 'Evidence / destination',
    'panel.training.classification.evidenceHint': 'Ticket id / knowledgeId / reason for no action',
    'panel.training.classification.record': 'Record',
    'panel.training.classification.empty': 'No variance items yet.',
    'panel.training.category.projectException': 'Project exception',
    'panel.training.category.businessMisjudgment': 'Business misjudgment',
    'panel.training.category.toolBug': 'Tool bug',
    'panel.training.category.scoringBug': 'Scoring bug',
    'panel.training.category.templateIssue': 'Template issue',
    'panel.training.category.transferableMethod': 'Transferable method',
    'panel.training.disposition.ticket': 'To ticket',
    'panel.training.disposition.scorerRevision': 'Scorer revision',
    'panel.training.disposition.projectScope': 'Project-scope record',
    'panel.training.disposition.candidate': 'Candidate knowledge',
    'panel.training.scoreReport.title': 'U-06 Score report',
    'panel.training.scoreReport.selectProject': 'Select a training project first.',
    'panel.training.scoreReport.round': 'Scoring round',
    'panel.training.scoreReport.noRound': 'This project has no rounds yet.',
    'panel.training.scoreReport.invalidRound': 'Invalid rounds are excluded from passing columns',
    'panel.training.scoreReport.metric': 'Metric',
    'panel.training.scoreReport.precisionRow': '{layer} precision',
    'panel.training.scoreReport.recallRow': '{layer} recall',
    'panel.training.scoreReport.falsePositiveRow': 'False positives · {kind}',
    'panel.training.scoreReport.baselineVersion': 'Baseline version',
    'panel.training.scoreReport.baselineHash': 'Baseline hash',
    'panel.training.scoreReport.scorerVersion': 'Scorer version',
    'panel.training.scoreReport.gateStage': 'P2 stage gate (seen scenarios)',
    'panel.training.scoreReport.gateGeneralization': 'P3 generalization gate (unseen blind test)',
    'panel.training.scoreReport.gateThreshold': 'precision ≥ {precision} · recall ≥ {recall}',
    'panel.training.scoreReport.gateFailures': 'Below threshold: {failures}',
    'panel.training.scoreReport.gatePassed': 'Passed',
    'panel.training.scoreReport.gateFailed': 'Failed',
    'panel.training.scoreReport.verdict': 'Verdict: {label} · {hint}',
    'panel.training.scoreReport.missing': 'Missing {count} data items: {items}',
    'panel.training.scoreReport.noData': 'No data',
    'panel.training.falsePositive.omission': 'Critical omission',
    'panel.training.falsePositive.fabrication': 'Fabrication',
    'panel.training.falsePositive.duplication': 'Duplication',
  },
};

/** Keys authored in the zh-CN copy; the English table must cover every one of them. */
export function translationKeys(): string[] {
  return Object.keys(COPY['zh-CN']);
}

/** Translate one chrome label; an untranslated key falls back to the zh-CN copy, then the key. */
export function t(key: CopyKey, locale: Locale = current.locale): string {
  return COPY[locale][key] ?? COPY['zh-CN'][key] ?? key;
}

export function navLabel(view: string, locale: Locale = current.locale): string {
  const key = `nav.${view}` as CopyKey;
  return t(key, locale);
}

/** Localized run state; an unknown enum value renders as itself, never as a fake success. */
export function runStateText(state: unknown, locale: Locale = current.locale): string {
  const key = typeof state === 'string' ? STATUS_KEYS[state] : undefined;
  return key ? t(key, locale) : typeof state === 'string' && state ? state : '—';
}

/** Render a recorded instant with the chosen zone; date-only business values never pass here. */
export function formatDateTime(value: unknown, preferences: Preferences = current, fallback = '时间未记录'): string {
  if (typeof value !== 'string' || !value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  try {
    return new Intl.DateTimeFormat(preferences.locale, {
      dateStyle: 'medium',
      timeStyle: 'medium',
      ...(preferences.timeZone ? { timeZone: preferences.timeZone } : {}),
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function formatDate(value: number, preferences: Preferences = current): string {
  try {
    return new Intl.DateTimeFormat(preferences.locale, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      ...(preferences.timeZone ? { timeZone: preferences.timeZone } : {}),
    }).format(new Date(value));
  } catch {
    return new Date(value).toDateString();
  }
}

/** React binding for the preference store: every `sidebar`/`main` slot occupant renders the
 *  same locale source, so a language switch re-renders both slots together. */
export function usePreferences(): Preferences {
  return useSyncExternalStore(subscribePreferences, getPreferences);
}