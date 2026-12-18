/** H03-04 审核面：候选只读清单 + 操作者验收命令（工作台审核页的服务端合同）。
 *
 *  边界（计划 §3 H03-04）：
 *  - 只有控制面审核路由（knowledge.review.* 授权，仅 operator）能到达本模块；普通业务 Run
 *    的检索/命中视图永远不列候选、不泄露候选计数。
 *  - 普通候选按租户过滤。临床候选须额外核对来源项目、插件、当前岗位及独立身份。
 *  - 验收是操作者命令，不是模型自批入口：必须带合格验证证据（当前修订最近一次有效 CONTENT_CLAIMS 验证），
 *    无证据一律 KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED——审核面不替代验证事务，也不降低
 *    CONTENT_CLAIMS 门槛。临床候选技术核验通过之后仍需独立业务复核。
 *  - 验收事务与激活同构：supersedeActive + setState('ACTIVE') + 审计事件，单事务提交。 */
import {
  hasClinicalReview, requireClinicalReviewer, reviewSource, type ClinicalReviewAuthority, type ClinicalReviewScope,
} from './learning/clinical-review.js';
import { reviewEvidence, type ReviewEvidence } from './review-evidence.js';
import type { KnowledgeStore, ReceiptRecord } from './store.js';
import type { KnowledgeContext, KnowledgeRecord } from './schema.js';
import { identifier } from './schema.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type { HygieneHits } from './hygiene.js';
import { activationEvidence } from './claims/activation-evidence.js';
import { formOfRecord, type KnowledgeForm } from './consumption/form-promotion.js';

/** U-05：候选当前所在发布的状态（按候选自身插件/租户的清单与指针读取）。 */
export interface ReviewCandidateRelease {
  releaseId: string;
  pointerVersion: number;
  /** Present only when the active pointer covers this precise content. */
  manifestDigest?: string;
  stage?: 'STAGED' | 'SHADOW' | 'CANARY' | 'ACTIVE';
  state: 'CURRENT' | 'WITHDRAWN';
  withdrawnReason?: string;
}

/** U-05：一条已应用验证回执（只含标识与结局，不含受限正文）。 */
export interface ReviewReceiptView {
  receiptDigest: string;
  requestId: string;
  pluginId: string;
  revision: number;
  outcome: string;
  appliedAt: string;
}

/** U-05：一次操作者验收事件（KNOWLEDGE_REVIEW_ACCEPTED）的可读投影。 */
export interface ReviewAcceptedEventView {
  acceptedBy: string;
  receiptDigests: string[];
  at: string;
}

/** 审核面候选视图（与工作台 KnowledgeReviewCandidate 同形；只含标识、生命周期与验证结局）。 */
export interface ReviewCandidateView {
  candidateId: string;
  revision: number;
  contentDigest?: string;
  lifecycle: 'CANDIDATE' | 'VALIDATED' | 'ACTIVE';
  /** KNW-18：复核时按记录形状派生的当前知识形态（卡片/判定卡/清单/技能）。 */
  form: KnowledgeForm;
  /** 记录创建时间（审核面区分既有条目与本轮新增候选）。 */
  createdAt?: string;
  /** 来源插件 / 项目；缺省表示历史记录未携带。 */
  pluginId?: string;
  projectId?: string;
  /** 临床来源岗位仅向获准独立复核人展示。 */
  clinicalRoleId?: string;
  runId?: string;
  validation?: ReviewEvidence;
  /** U-05：来源学习个案（候选经 captureSafeAbstract 落库时携带）。 */
  sourceCaseId?: string;
  /** U-05：合成用例（随提案 JSON 持久化；缺省 = 历史记录未携带）。 */
  syntheticCases?: Array<{ input: string; expected: string }>;
  /** U-05：卫生检查类别计数（ALLOW 与 REJECT 都保留；不含命中原文）。 */
  hygiene?: HygieneHits;
  /** U-05：候选所在发布清单的当前状态与指针版本；未发布时缺省。 */
  release?: ReviewCandidateRelease;
  /** U-05：该候选的已应用验证回执（验收回执可读/可导出）。 */
  receipts?: ReviewReceiptView[];
  /** U-05：操作者验收事件（含验收人与回执摘要）。 */
  acceptedEvents?: ReviewAcceptedEventView[];
}

const REVIEW_STATES = ['CANDIDATE', 'ACTIVE'] as const;

function tenantVisible(context: KnowledgeContext, record: KnowledgeRecord): boolean {
  return context.orgId === record.orgId && context.region === record.region;
}

/** U-05：候选所在发布（清单包含该 knowledgeId+revision 即视为所在发布）。
 *  按候选自身插件与租户读取；撤回台账优先于清单状态（撤回条目不得复活）。 */
function releaseOf(
  store: KnowledgeStore,
  context: KnowledgeContext,
  record: KnowledgeRecord,
): ReviewCandidateRelease | undefined {
  const pluginId = record.pluginId;
  if (!pluginId) return undefined;
  const tenant = { orgId: context.orgId, region: context.region };
  const pointer = store.releasePointer(pluginId, tenant);
  const active = pointer && store.releaseGet(pointer.releaseId);
  const matches = (entry: { knowledgeId: string; revision: number; contentDigest: string }) =>
    entry.knowledgeId === record.knowledgeId && entry.revision === record.revision && entry.contentDigest === record.contentDigest;
  const current = active && active.pluginId === pluginId && active.manifestDigest === pointer?.manifestDigest
    && active.orgId === (tenant.orgId ?? '') && active.region === (tenant.region ?? '')
    && active.entries.some(matches) ? active : undefined;
  const containing = current ?? store
    .releasesList(tenant, pluginId, { limit: 200 })
    .find((release) => release.entries.some(matches));
  if (!containing) return undefined;
  const withdrawal = store.releaseWithdrawal(record.knowledgeId, record.revision);
  const withdrawn = containing.state === 'WITHDRAWN' || withdrawal !== undefined;
  return {
    releaseId: containing.releaseId,
    pointerVersion: pointer?.version ?? 0,
    ...(current && !withdrawn ? { manifestDigest: current.manifestDigest, stage: current.stage } : {}),
    state: withdrawn ? 'WITHDRAWN' : 'CURRENT',
    ...(withdrawal ? { withdrawnReason: withdrawal.reason } : {}),
  };
}

/** U-05：验收回执与验收事件投影（只读；回执来自已应用台账，事件来自审计流）。 */
function receiptsOf(store: KnowledgeStore, record: KnowledgeRecord, matched: ReceiptRecord[]): {
  receipts: ReviewReceiptView[];
  acceptedEvents: ReviewAcceptedEventView[];
} {
  const receipts = matched.map((receipt) => ({
    receiptDigest: receipt.receiptDigest,
    requestId: receipt.requestId,
    pluginId: receipt.pluginId,
    revision: receipt.revision,
    outcome: receipt.outcome,
    appliedAt: receipt.appliedAt,
  }));
  const acceptedEvents = store
    .recentEvents(record.knowledgeId, 0, 200, { orgId: record.orgId ?? 'default', region: record.region ?? 'default' })
    .filter((event) => event.revision === record.revision && event.operation === 'KNOWLEDGE_REVIEW_ACCEPTED')
    .map((event) => {
      const details = (event.details ?? {}) as { acceptedBy?: unknown; receiptDigests?: unknown };
      return {
        acceptedBy: typeof details.acceptedBy === 'string' ? details.acceptedBy : '',
        receiptDigests: Array.isArray(details.receiptDigests)
          ? details.receiptDigests.filter((value): value is string => typeof value === 'string')
          : [],
        at: event.createdAt,
      };
    });
  return { receipts, acceptedEvents };
}

function viewOf(
  store: KnowledgeStore, record: KnowledgeRecord, context: KnowledgeContext,
  origin: ReturnType<typeof reviewSource>,
): ReviewCandidateView {
  const { validation, receipts: matched } = reviewEvidence(store, record);
  const learning = origin.source;
  const source = learning && (learning.orgId ?? '') === (record.orgId ?? '') && (learning.region ?? '') === (record.region ?? '')
    && (learning.pluginId === record.pluginId || (!learning.pluginId && !record.orgId && !record.region))
    && (!record.projectId || record.projectId === learning.projectId) ? learning : undefined;
  const proposal = source?.proposal;
  const release = releaseOf(store, context, record);
  const { receipts, acceptedEvents } = receiptsOf(store, record, matched);
  return {
    candidateId: record.knowledgeId,
    contentDigest: record.contentDigest,
    revision: record.revision,
    lifecycle: record.state === 'ACTIVE' ? 'ACTIVE' : validation?.outcome === 'PASSED' ? 'VALIDATED' : 'CANDIDATE',
    form: formOfRecord(record),
    ...(record.createdAt ? { createdAt: record.createdAt } : {}),
    ...(record.pluginId ? { pluginId: record.pluginId } : {}),
    ...(record.projectId ? { projectId: record.projectId } : {}),
    ...(origin.clinical ? { projectId: source?.projectId, clinicalRoleId: source?.sourceEvent.semantics?.clinical?.roleId } : {}),
    ...(record.eventRef?.runId ? { runId: record.eventRef.runId } : {}),
    ...(validation ? { validation } : {}),
    ...(source ? { sourceCaseId: source.caseId } : {}),
    ...(proposal?.syntheticCases?.length ? { syntheticCases: proposal.syntheticCases } : {}),
    ...(proposal?.hygiene ? { hygiene: proposal.hygiene } : {}),
    ...(release ? { release } : {}),
    ...(receipts.length ? { receipts } : {}),
    ...(acceptedEvents.length ? { acceptedEvents } : {}),
  };
}

export interface ReviewCandidateOptions {
  pluginId?: string;
  projectId?: string;
  candidateId?: string;
  limit?: number;
}

/** 每批只保留有限修订，跨批从上一个 ID 和修订继续，直至授权后数量达标。 */
function* reviewRecords(store: KnowledgeStore, tenant: { orgId: string; region: string }, options: ReviewCandidateOptions) {
  if (options.candidateId !== undefined) {
    yield store.get(options.candidateId, undefined, tenant);
    return;
  }
  const pageSize = 32;
  let after: Pick<KnowledgeRecord, 'knowledgeId' | 'revision'> | undefined;
  for (;;) {
    const rows = store.listByStates(REVIEW_STATES, tenant, pageSize, {
      projectId: options.projectId, pluginId: options.pluginId, after,
    });
    yield* rows;
    if (rows.length < pageSize) return;
    const { knowledgeId, revision } = rows[rows.length - 1];
    after = { knowledgeId, revision };
  }
}

/** 只投影授权范围，按 ID 查最新修订不受清单截断影响。临床个案的项目保留在来源账内。 */
export function reviewCandidates(
  store: KnowledgeStore, context: KnowledgeContext, principal: KnowledgePrincipal,
  options: ReviewCandidateOptions = {}, authority?: ClinicalReviewAuthority, scope?: ClinicalReviewScope,
): ReviewCandidateView[] {
  if (context.orgId !== undefined) identifier(context.orgId);
  if (context.region !== undefined) identifier(context.region);
  if (options.candidateId !== undefined) identifier(options.candidateId);
  const limit = Number.isSafeInteger(options.limit) && (options.limit ?? 0) > 0 ? Math.min(options.limit!, 500) : 200;
  const tenant = { orgId: context.orgId ?? '', region: context.region ?? '' };
  const views: ReviewCandidateView[] = [];
  for (const record of reviewRecords(store, tenant, options)) {
    if (!record || !tenantVisible(context, record) || (record.state !== 'ACTIVE' && record.state !== 'CANDIDATE') ||
        (options.pluginId !== undefined && record.pluginId !== options.pluginId)) continue;
    const origin = reviewSource(store, record);
    const projectId = origin.clinical ? origin.source?.projectId : record.projectId;
    if (options.projectId !== undefined && options.projectId !== projectId) continue;
    if (origin.clinical) {
      if (context.projectId !== undefined && context.projectId !== projectId) continue;
      try {
        requireClinicalReviewer(record, origin, principal, authority, scope);
      } catch { continue; }
    }
    views.push(viewOf(store, record, context, origin));
    if (views.length === limit) break;
  }
  return views;
}

/** 操作者验收一条候选：证据闸（最近一次有效内容验证）→ 单事务激活（与 applyValidationReceipt
 *  同构：supersedeActive + setState + 审计事件）。expectedRevision 不符即
 *  KNOWLEDGE_REVIEW_REVISION_CONFLICT（CAS，不接受最后写入覆盖）；已是 ACTIVE 幂等返回。 */
export function acceptReviewCandidate(
  store: KnowledgeStore,
  context: KnowledgeContext,
  principal: KnowledgePrincipal,
  candidateId: string,
  expectedRevision: number,
  authority?: ClinicalReviewAuthority, scope?: ClinicalReviewScope,
): ReviewCandidateView {
  identifier(candidateId);
  identifier(principal.actorId);
  if (context.orgId !== undefined) identifier(context.orgId);
  if (context.region !== undefined) identifier(context.region);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('KNOWLEDGE_REVIEW_REVISION_INVALID');
  if (principal.orgId !== context.orgId || principal.region !== context.region) throw new Error('KNOWLEDGE_NOT_FOUND');
  const namespace = { orgId: context.orgId ?? '', region: context.region ?? '' };
  return store.transaction(() => {
    store.getConnection?.().query(
      "SELECT revision FROM knowledge_revisions WHERE id=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? ORDER BY revision DESC LIMIT 1 FOR UPDATE",
      [candidateId, namespace.orgId, namespace.region],
    );
    const target = store.get(candidateId, undefined, namespace);
    if (!target || !tenantVisible(context, target)) throw new Error('KNOWLEDGE_NOT_FOUND');
    const origin = reviewSource(store, target);
    if (origin.clinical && context.projectId !== undefined && context.projectId !== origin.source?.projectId)
      throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
    const clinicalReview = origin.clinical ? requireClinicalReviewer(target, origin, principal, authority, scope) : undefined;
    if (target.revision !== expectedRevision) throw new Error('KNOWLEDGE_REVIEW_REVISION_CONFLICT');
    if (target.state !== 'ACTIVE' && target.state !== 'CANDIDATE') throw new Error('KNOWLEDGE_REVIEW_STATE_INVALID');
    if (target.kind === 'project_decision') throw new Error('KNOWLEDGE_NOT_TECHNICAL_CANDIDATE');
    const { validation, executorId } = reviewEvidence(store, target);
    if (clinicalReview && (executorId === principal.actorId || executorId === 'operator:' + principal.actorId))
      throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
    if (validation.outcome !== 'PASSED' || !validation.receiptDigest) throw new Error('KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED');
    if (target.state === 'ACTIVE') {
      if (origin.clinical && !hasClinicalReview(store, target, origin.source))
        throw new Error('KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED');
      return viewOf(store, target, context, origin);
    }
    const receiptDigests = [validation.receiptDigest];
    // 复核激活没有套件结果：覆盖 = 复核证据摘要集合（suiteId/suiteVersion 用 activation-evidence
    // 里写明的固定约定值），三件摘要随 ACTIVE 事件详情留痕。
    const evidence = activationEvidence({
      knowledgeId: candidateId,
      candidateRevision: expectedRevision,
      content: target,
      claims: target.claims ?? [],
      coverage: { suiteId: 'operator-review', suiteVersion: '1', caseIds: receiptDigests },
    });
    store.supersedeActive(candidateId, expectedRevision, namespace);
    store.setState(candidateId, expectedRevision, 'ACTIVE', {
      source: 'operator-review',
      acceptedBy: principal.actorId,
      receiptDigests,
      form: formOfRecord(target),
      activationEvidence: evidence,
    }, namespace);
    store.event(candidateId, expectedRevision, 'KNOWLEDGE_REVIEW_ACCEPTED', {
      acceptedBy: principal.actorId,
      acceptedByKind: principal.kind,
      ...(clinicalReview ? { clinicalReview } : {}),
      receiptDigests,
      form: formOfRecord(target),
    }, namespace);
    return viewOf(store, store.get(candidateId, expectedRevision, namespace)!, context, origin);
  });
}
