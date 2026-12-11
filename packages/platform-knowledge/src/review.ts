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
import { activationEvidence } from './claims/activation-evidence.js';

/** 审核面候选视图（与工作台 KnowledgeReviewCandidate 同形；只含标识、生命周期与验证结局）。 */
export interface ReviewCandidateView {
  candidateId: string;
  revision: number;
  lifecycle: 'CANDIDATE' | 'VALIDATED' | 'ACTIVE';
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

function viewOf(store: KnowledgeStore, record: KnowledgeRecord): ReviewCandidateView {
  const validation = validationOf(store, record);
  return {
    candidateId: record.knowledgeId,
    revision: record.revision,
    lifecycle: record.state === 'ACTIVE' ? 'ACTIVE' : validation?.outcome === 'PASSED' ? 'VALIDATED' : 'CANDIDATE',
    ...(record.createdAt ? { createdAt: record.createdAt } : {}),
    ...(record.pluginId ? { pluginId: record.pluginId } : {}),
    ...(record.projectId ? { projectId: record.projectId } : {}),
    ...(record.eventRef?.runId ? { runId: record.eventRef.runId } : {}),
    ...(validation ? { validation } : {}),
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
    .map((record) => viewOf(store, record));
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
  if (target.state === 'ACTIVE') return viewOf(store, target); // 幂等：重复验收不重复记账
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
      activationEvidence: evidence,
    });
    store.event(candidateId, expectedRevision, 'KNOWLEDGE_REVIEW_ACCEPTED', {
      acceptedBy: principal.actorId,
      acceptedByKind: principal.kind,
      receiptDigests,
    });
  });
  return viewOf(store, store.get(candidateId, expectedRevision)!);
}