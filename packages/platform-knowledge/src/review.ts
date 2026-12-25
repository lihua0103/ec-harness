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
import { validateRevocationCode } from './feedback.js';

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
  /** KG5：暂隔标记（knowledge_revision_holds；无记录默认 false）。 */
  held: boolean;
  /** KG5：持有台账版本（CAS 用；无记录默认 0）。 */
  holdVersion: number;
}

/** 操作者候选状态处置结果：候选视图 + 迁出后的终态。 */
export interface ReviewCandidateStateView extends ReviewCandidateView {
  state: 'CONFLICT' | 'REVOKED' | 'SUPERSEDED';
}

const REVIEW_STATES = ['CANDIDATE', 'ACTIVE'] as const;

function tenantVisible(context: KnowledgeContext, record: KnowledgeRecord): boolean {
  return context.orgId === record.orgId && context.region === record.region;
}

/** KG5：候选持有标记（知识修订暂隔）。台账表 knowledge_revision_holds(org_id,region,knowledge_id,revision,held,version)：
 *  同租户按精确 (knowledgeId, revision) 对批量读取（勿按 id 单独匹配），无记录默认 held=false/version=0；
 *  无原生连接（内存库无持有台账）同样默认无标记。PG BIGINT version 必须安全转 number，异常失败关闭。 */
export interface RevisionHoldMark {
  held: boolean;
  version: number;
}

const revisionHoldKey = (knowledgeId: string, revision: number): string => `${knowledgeId}@${revision}`;

export function revisionHoldsFor(
  store: KnowledgeStore,
  tenant: { orgId: string; region: string },
  pairs: ReadonlyArray<{ knowledgeId: string; revision: number }>,
  options?: { forUpdate?: boolean },
): Map<string, RevisionHoldMark> {
  const marks = new Map<string, RevisionHoldMark>();
  if (pairs.length === 0) return marks;
  const requested = new Set(pairs.map((pair) => revisionHoldKey(pair.knowledgeId, pair.revision)));
  const connection = store.getConnection?.();
  // 无原生连接（内存库无持有台账）：无标记（下游按缺省 false/0 兜底），查询失败原样抛出，
  // 不得把连接缺失或查询异常当可操作默认。
  if (!connection) return marks;
  const filters: string[] = [];
  const params: unknown[] = [tenant.orgId, tenant.region];
  for (const pair of pairs) {
    filters.push('(knowledge_id = ? AND revision = ?)');
    params.push(pair.knowledgeId, pair.revision);
  }
  const rows = connection.query(
    'SELECT knowledge_id, revision, held, version FROM knowledge_revision_holds'
    + ` WHERE org_id = ? AND region = ? AND (${filters.join(' OR ')})${options?.forUpdate === true ? ' FOR UPDATE' : ''}`,
    params,
  ) as unknown as Array<{ knowledge_id: unknown; revision: unknown; held: unknown; version: unknown }>;
  for (const row of rows) {
    const key = revisionHoldKey(String(row.knowledge_id), Number(row.revision));
    // 只接受本次确切请求的 (knowledgeId, revision) 对；其余行（含异租户/越权漏网行）不入标记。
    if (!requested.has(key)) continue;
    const version = Number(row.version ?? 0);
    if (!Number.isSafeInteger(version) || version < 0) throw new Error('KNOWLEDGE_HOLD_VERSION_INVALID');
    marks.set(key, {
      held: row.held === true || row.held === 1 || row.held === '1',
      version,
    });
  }
  // 成功查询后：无精确行的请求对一律补默认 {held:false, version:0}——候选不因台账缺行而视图缺字段。
  for (const key of requested) {
    if (!marks.has(key)) marks.set(key, { held: false, version: 0 });
  }
  return marks;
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
  const withdrawal = store.releaseWithdrawal(record.knowledgeId, record.revision, { orgId: record.orgId ?? '', region: record.region ?? '' });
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
  hold?: RevisionHoldMark,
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
    held: hold?.held ?? false,
    holdVersion: hold?.version ?? 0,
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
  const matched: Array<{ record: KnowledgeRecord; origin: ReturnType<typeof reviewSource> }> = [];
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
    matched.push({ record, origin });
    if (matched.length === limit) break;
  }
  // KG5：同租户按精确 (knowledgeId, revision) 对批量取持有标记（无记录默认 false/0），不做逐条查询。
  const holds = revisionHoldsFor(
    store, tenant,
    matched.map(({ record }) => ({ knowledgeId: record.knowledgeId, revision: record.revision })),
  );
  return matched.map(({ record, origin }) =>
    viewOf(store, record, context, origin, holds.get(revisionHoldKey(record.knowledgeId, record.revision))));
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
    // KG5：持有中的修订一律拒绝验收（含 ACTIVE 幂等复验）；在 FOR UPDATE 之后锁持有行读，
    // 与 revision-hold.setRevisionHold 互斥，防验收与暂隔并发互穿。
    if (revisionHoldsFor(store, namespace, [{ knowledgeId: candidateId, revision: target.revision }], { forUpdate: true })
      .get(revisionHoldKey(candidateId, target.revision))?.held === true)
      throw new Error('KNOWLEDGE_REVIEW_CANDIDATE_HELD');
    const origin = reviewSource(store, target);
    if (origin.clinical && context.projectId !== undefined && context.projectId !== origin.source?.projectId)
      throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
    let clinicalReview: ReturnType<typeof requireClinicalReviewer> | undefined;
    try {
      clinicalReview = origin.clinical ? requireClinicalReviewer(target, origin, principal, authority, scope) : undefined;
    } catch (error) {
      // 个案来源被改：已留痕的 ACTIVE 复验按证据闸报缺失，未留痕的候选激活仍统一拒绝。
      if (error instanceof Error && error.message === 'KNOWLEDGE_REVIEW_SOURCE_BINDING_MISMATCH')
        throw new Error(target.state === 'ACTIVE' ? 'KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED' : 'KNOWLEDGE_REVIEW_NOT_ALLOWED');
      throw error;
    }
    if (target.revision !== expectedRevision) throw new Error('KNOWLEDGE_REVIEW_REVISION_CONFLICT');
    if (target.state !== 'ACTIVE' && target.state !== 'CANDIDATE') throw new Error('KNOWLEDGE_REVIEW_STATE_INVALID');
    if (target.kind === 'project_decision') throw new Error('KNOWLEDGE_NOT_TECHNICAL_CANDIDATE');
    const { validation, executorId } = reviewEvidence(store, target);
    // K-22：执行人自审隔离对所有候选生效（原仅在 clinicalReview 条件内，非临床候选可自审自验）。
    if (executorId === principal.actorId || executorId === 'operator:' + principal.actorId)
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

/** 操作者处置一条候选：把当前 CANDIDATE 迁出到 CONFLICT/REVOKED/SUPERSEDED；Phase 0 误激活
 *  处置补口——允许把已激活（ACTIVE）的条目迁出到同一组终态（撤回/替代/标冲突），审计事件带
 *  previousState 前后态留痕。消费面按既有 NON_ACTIVE 过滤与 visible() 口径自然失效，历史保留；
 *  其余来源态（终态不得复活/二次改判）仍拒为 KNOWLEDGE_REVIEW_STATE_INVALID。
 *  单事务 CAS（expectedRevision 不符即 KNOWLEDGE_REVISION_STALE）+ 审计事件（store.setState
 *  自动按终态写事件，details 带来源、原因、原因码与操作者）；状态非法/原因为空/原因码非法在写入前拒绝。 */
export function setCandidateState(
  store: KnowledgeStore,
  context: KnowledgeContext,
  principal: KnowledgePrincipal,
  candidateId: string,
  expectedRevision: number,
  state: string,
  reason: string,
  code?: string,
  authority?: ClinicalReviewAuthority, scope?: ClinicalReviewScope,
): ReviewCandidateStateView {
  identifier(candidateId);
  identifier(principal.actorId);
  if (context.orgId !== undefined) identifier(context.orgId);
  if (context.region !== undefined) identifier(context.region);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('KNOWLEDGE_REVIEW_REVISION_INVALID');
  if (principal.orgId !== context.orgId || principal.region !== context.region) throw new Error('KNOWLEDGE_NOT_FOUND');
  if (!['CONFLICT', 'REVOKED', 'SUPERSEDED'].includes(state) || typeof reason !== 'string' || !reason.trim())
    throw new Error('KNOWLEDGE_TRANSITION_INVALID');
  const disposition = state as ReviewCandidateStateView['state'];
  const parsedCode = code === undefined ? undefined : validateRevocationCode(code);
  const namespace = { orgId: context.orgId ?? '', region: context.region ?? '' };
  return store.transaction(() => {
    store.getConnection?.().query(
      "SELECT revision FROM knowledge_revisions WHERE id=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? ORDER BY revision DESC LIMIT 1 FOR UPDATE",
      [candidateId, namespace.orgId, namespace.region],
    );
    const target = store.get(candidateId, undefined, namespace);
    if (!target || !tenantVisible(context, target)) throw new Error('KNOWLEDGE_NOT_FOUND');
    // KG5：持有中的修订一律拒绝终态迁移；在 FOR UPDATE 之后锁持有行读，与 setRevisionHold 互斥。
    if (revisionHoldsFor(store, namespace, [{ knowledgeId: candidateId, revision: target.revision }], { forUpdate: true })
      .get(revisionHoldKey(candidateId, target.revision))?.held === true)
      throw new Error('KNOWLEDGE_REVIEW_CANDIDATE_HELD');
    const origin = reviewSource(store, target);
    if (origin.clinical && context.projectId !== undefined && context.projectId !== origin.source?.projectId)
      throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
    if (origin.clinical) {
      try {
        requireClinicalReviewer(target, origin, principal, authority, scope);
      } catch (error) {
        if (error instanceof Error && error.message === 'KNOWLEDGE_REVIEW_SOURCE_BINDING_MISMATCH')
          throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
        throw error;
      }
    }
    if (target.revision !== expectedRevision) throw new Error('KNOWLEDGE_REVISION_STALE');
    // Phase 0：误激活（ACTIVE）允许迁出到终态；终态来源（REVOKED/SUPERSEDED/CONFLICT）一律拒绝，
    // 不提供终态复活或二次改判入口（复核重开走既有 CANDIDATE 链路）。
    if (target.state !== 'CANDIDATE' && target.state !== 'ACTIVE') throw new Error('KNOWLEDGE_REVIEW_STATE_INVALID');
    store.setState(candidateId, expectedRevision, disposition, {
      source: 'operator-review',
      state: disposition,
      previousState: target.state,
      reason,
      actorId: principal.actorId,
      ...(parsedCode !== undefined ? { code: parsedCode } : {}),
    }, namespace);
    return { ...viewOf(store, store.get(candidateId, expectedRevision, namespace)!, context, origin), state: disposition };
  });
}
