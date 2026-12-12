/** H03-04 审核面：候选只读清单 + 操作者验收命令（工作台审核页的服务端合同）。
 *
 *  边界（计划 §3 H03-04）：
 *  - 只有控制面审核路由（knowledge.review.* 授权，仅 operator）能到达本模块；普通业务 Run
 *    的检索/命中视图永远不列候选、不泄露候选计数。
 *  - 可见性=租户级（orgId/region 匹配，NULL 旧行本地兼容），不按插件收窄——「独立有权评审」
 *    语义；插件/项目过滤只作为可选收窄参数。
 *  - 验收是操作者命令，不是模型自批入口：必须带合格验证证据（≥1 条该插件 passed 回执），
 *    无证据一律 KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED——审核面不替代验证事务，也不降低
 *    CONTENT_CLAIMS 激活门槛（内容激活仍只走 applyValidationReceipt 事务）。
 *  - 验收事务与激活同构：supersedeActive + setState('ACTIVE') + 审计事件，单事务提交。 */
import type { KnowledgeStore } from './store.js';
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
  lifecycle: 'CANDIDATE' | 'VALIDATED' | 'ACTIVE';
  /** KNW-18：复核时按记录形状派生的当前知识形态（卡片/判定卡/清单/技能）。 */
  form: KnowledgeForm;
  /** 记录创建时间（审核面区分既有条目与本轮新增候选）。 */
  createdAt?: string;
  /** 来源插件 / 项目；缺省表示历史记录未携带。 */
  pluginId?: string;
  projectId?: string;
  runId?: string;
  validation?: {
    outcome: 'PASSED' | 'FAILED' | 'UNKNOWN' | 'STALE';
    requestId?: string;
    receiptDigest?: string;
  };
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

/** 审核面租户可见性：orgId/region 非空记录必须匹配；NULL 旧行保留本地兼容（不猜测归属）。 */
function tenantVisible(context: KnowledgeContext, record: KnowledgeRecord): boolean {
  if (record.orgId !== undefined && record.orgId !== context.orgId) return false;
  if (record.region !== undefined && record.region !== context.region) return false;
  return true;
}

/** 单条候选的验证结局投影：跨进程回执与进程内验证记录合并（两条通道同口径，见
 *  feedback-ledger.resolveRevalidation）；最近证据优先；有 OPEN 再验证请求标 STALE（证据过期）。 */
function validationOf(store: KnowledgeStore, record: KnowledgeRecord): ReviewCandidateView['validation'] {
  const receipts = store.receiptsFor(record.knowledgeId, record.revision);
  const latestReceipt = receipts[receipts.length - 1];
  const inProcess = store.validationsFor(record.knowledgeId, record.revision);
  const latestInProcess = inProcess[inProcess.length - 1];
  const openRevalidation = store
    .revalidationList(record.knowledgeId, 'OPEN')
    .some((row) => row.revision === record.revision);
  const requestId = latestReceipt?.requestId ?? latestInProcess?.id;
  const receiptDigest = latestReceipt?.receiptDigest ?? latestInProcess?.digest;
  if (openRevalidation) return { outcome: 'STALE', ...(requestId ? { requestId } : {}), ...(receiptDigest ? { receiptDigest } : {}) };
  // 回执结局口径与 feedback-ledger 一致：ACTIVATED/passed=合格通过；其余（含 RETRY/NO_OUTPUT）=未通过。
  if (latestReceipt) {
    const outcome = latestReceipt.outcome === 'ACTIVATED' ? 'PASSED' : 'FAILED';
    return { outcome, requestId: latestReceipt.requestId, receiptDigest: latestReceipt.receiptDigest };
  }
  if (latestInProcess) {
    const outcome = latestInProcess.passed ? 'PASSED' : 'FAILED';
    return { outcome, requestId: latestInProcess.id, receiptDigest: latestInProcess.digest };
  }
  return { outcome: 'UNKNOWN' };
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
  const containing = store
    .releasesList(tenant, pluginId, { limit: 200 })
    .find((release) => release.entries.some((entry) => entry.knowledgeId === record.knowledgeId && entry.revision === record.revision));
  if (!containing) return undefined;
  const pointer = store.releasePointer(pluginId, tenant);
  const withdrawal = store.releaseWithdrawal(record.knowledgeId, record.revision);
  const withdrawn = containing.state === 'WITHDRAWN' || withdrawal !== undefined;
  return {
    releaseId: containing.releaseId,
    pointerVersion: pointer?.version ?? 0,
    state: withdrawn ? 'WITHDRAWN' : 'CURRENT',
    ...(withdrawal ? { withdrawnReason: withdrawal.reason } : {}),
  };
}

/** U-05：验收回执与验收事件投影（只读；回执来自已应用台账，事件来自审计流）。 */
function receiptsOf(store: KnowledgeStore, record: KnowledgeRecord): {
  receipts: ReviewReceiptView[];
  acceptedEvents: ReviewAcceptedEventView[];
} {
  const receipts = store.receiptsFor(record.knowledgeId).map((receipt) => ({
    receiptDigest: receipt.receiptDigest,
    requestId: receipt.requestId,
    pluginId: receipt.pluginId,
    revision: receipt.revision,
    outcome: receipt.outcome,
    appliedAt: receipt.appliedAt,
  }));
  const acceptedEvents = store
    .recentEvents(record.knowledgeId, 0, 200)
    .filter((event) => event.operation === 'KNOWLEDGE_REVIEW_ACCEPTED')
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

function viewOf(store: KnowledgeStore, record: KnowledgeRecord, context: KnowledgeContext): ReviewCandidateView {
  const validation = validationOf(store, record);
  const source = store.learningCaseByKnowledgeId(record.knowledgeId);
  const proposal = source?.proposal;
  const release = releaseOf(store, context, record);
  const { receipts, acceptedEvents } = receiptsOf(store, record);
  return {
    candidateId: record.knowledgeId,
    revision: record.revision,
    lifecycle: record.state === 'ACTIVE' ? 'ACTIVE' : validation?.outcome === 'PASSED' ? 'VALIDATED' : 'CANDIDATE',
    form: formOfRecord(record),
    ...(record.createdAt ? { createdAt: record.createdAt } : {}),
    ...(record.pluginId ? { pluginId: record.pluginId } : {}),
    ...(record.projectId ? { projectId: record.projectId } : {}),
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

/** 审核面候选清单：租户可见范围内 CANDIDATE/ACTIVE 记录（跨插件），按 id/修订稳定排序。
 *  lifecycle：ACTIVE=已激活；VALIDATED=CANDIDATE 但已有合格验证证据（回执 ACTIVATED）；
 *  其余=CANDIDATE（无证据，保持原态——计划「无证据保持原态」）。 */
export function reviewCandidates(
  store: KnowledgeStore,
  context: KnowledgeContext,
  options: { pluginId?: string; projectId?: string; limit?: number } = {},
): ReviewCandidateView[] {
  if (context.orgId !== undefined) identifier(context.orgId);
  if (context.region !== undefined) identifier(context.region);
  const limit = Number.isSafeInteger(options.limit) && (options.limit ?? 0) > 0 ? Math.min(options.limit!, 500) : 200;
  const views = store
    .listByStates(REVIEW_STATES, { orgId: context.orgId, region: context.region }, limit * 2)
    .filter((record) => tenantVisible(context, record))
    .filter((record) => options.pluginId === undefined || record.pluginId === options.pluginId)
    .filter((record) => options.projectId === undefined || record.projectId === options.projectId)
    .map((record) => viewOf(store, record, context));
  views.sort((a, b) => (a.candidateId === b.candidateId ? b.revision - a.revision : a.candidateId < b.candidateId ? -1 : 1));
  return views.slice(0, limit);
}

/** 操作者验收一条候选：证据闸（≥1 条 passed 回执）→ 单事务激活（与 applyValidationReceipt
 *  同构：supersedeActive + setState + 审计事件）。expectedRevision 不符即
 *  KNOWLEDGE_REVIEW_REVISION_CONFLICT（CAS，不接受最后写入覆盖）；已是 ACTIVE 幂等返回。 */
export function acceptReviewCandidate(
  store: KnowledgeStore,
  context: KnowledgeContext,
  principal: KnowledgePrincipal,
  candidateId: string,
  expectedRevision: number,
): ReviewCandidateView {
  identifier(candidateId);
  identifier(principal.actorId);
  if (context.orgId !== undefined) identifier(context.orgId);
  if (context.region !== undefined) identifier(context.region);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('KNOWLEDGE_REVIEW_REVISION_INVALID');
  // CAS 以库内最新修订为准：id 存在但修订不符 → 冲突（列表过期，刷新后重试）；
  // 跨租户与不存在对无权限方不可区分（KNOWLEDGE_NOT_FOUND）。
  const target = store.get(candidateId);
  if (!target || !tenantVisible(context, target)) throw new Error('KNOWLEDGE_NOT_FOUND');
  if (target.revision !== expectedRevision) throw new Error('KNOWLEDGE_REVIEW_REVISION_CONFLICT');
  if (target.state === 'ACTIVE') return viewOf(store, target, context); // 幂等：重复验收不重复记账
  if (target.state !== 'CANDIDATE') throw new Error('KNOWLEDGE_REVIEW_STATE_INVALID');
  // 业务裁定类记录不走技术验证激活（与 validation 路径同码同口径），也不得经操作者复核通道激活。
  if (target.kind === 'project_decision') throw new Error('KNOWLEDGE_NOT_TECHNICAL_CANDIDATE');
  // 证据闸与 resolveRevalidation 同口径：跨进程 ACTIVATED 回执 + 进程内 passed CONTENT_CLAIMS
  // 验证记录，任一通道有合格证据即可；无证据一律拒绝（审核面不是自批入口）。
  const crossProcess = store
    .receiptsFor(candidateId, expectedRevision)
    .filter((receipt) => receipt.pluginId === target.pluginId && receipt.outcome === 'ACTIVATED');
  const inProcess = store
    .validationsFor(candidateId, expectedRevision)
    .filter((record) => record.passed && record.scope === 'CONTENT_CLAIMS');
  const receiptDigests = [...crossProcess.map((receipt) => receipt.receiptDigest), ...inProcess.map((record) => record.digest)];
  if (receiptDigests.length === 0) throw new Error('KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED');
  store.transaction(() => {
    // 复核激活没有套件结果：覆盖 = 复核证据摘要集合（suiteId/suiteVersion 用 activation-evidence
    // 里写明的固定约定值），三件摘要随 ACTIVE 事件详情留痕。
    const evidence = activationEvidence({
      knowledgeId: candidateId,
      candidateRevision: expectedRevision,
      content: target,
      claims: target.claims ?? [],
      coverage: { suiteId: 'operator-review', suiteVersion: '1', caseIds: receiptDigests },
    });
    store.supersedeActive(candidateId, expectedRevision);
    store.setState(candidateId, expectedRevision, 'ACTIVE', {
      source: 'operator-review',
      acceptedBy: principal.actorId,
      receiptDigests,
      form: formOfRecord(target),
      activationEvidence: evidence,
    });
    store.event(candidateId, expectedRevision, 'KNOWLEDGE_REVIEW_ACCEPTED', {
      acceptedBy: principal.actorId,
      acceptedByKind: principal.kind,
      receiptDigests,
      form: formOfRecord(target),
    });
  });
  return viewOf(store, store.get(candidateId, expectedRevision)!, context);
}