/** L01-B/C 反馈账本与再验证请求（§5 feedback.* / revalidation 行为合同）。
 *  从 KnowledgeService 抽出的内聚簇：记录/列举反馈、提出/列举/关闭再验证请求。
 *  依赖 KnowledgeStore + 少量服务回调（get/visible/ensureLearningEnabled/autoRecallThreshold）以 deps 注入，
 *  避免回传 service 实例；类方法委托到此处，行为不变。 */
import { reviewEvidence } from './review-evidence.js';
import { randomUUID } from 'node:crypto';
import type { KnowledgeStore, RevalidationRequestRow } from './store.js';
import type { KnowledgeContext, KnowledgeRecord } from './schema.js';
import { validateContext, identifier } from './schema.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import { CORRECTION_CODES, validateFeedbackInput, type FeedbackInput, type FeedbackRecord } from './feedback.js';

/** 服务侧回调束：可见性判定、当前修订读取、学习开关、自动召回阈值。 */
export interface FeedbackDeps {
  get(context: KnowledgeContext, id: string, revision?: number): KnowledgeRecord;
  visible(context: KnowledgeContext, record: KnowledgeRecord): boolean;
  ensureLearningEnabled(context: KnowledgeContext): void;
  autoRecallThreshold: number | undefined;
}

export function recordFeedback(
  store: KnowledgeStore,
  deps: FeedbackDeps,
  context: KnowledgeContext,
  principal: KnowledgePrincipal,
  input: FeedbackInput,
): { feedback: FeedbackRecord; duplicate: boolean } {
  validateContext(context);
  const parsed = validateFeedbackInput(input);
  deps.ensureLearningEnabled(context);
  identifier(principal.actorId);
  deps.get(context, parsed.knowledgeId); // current revision must be visible
  // K-21：目标修订读取、回执核验、计数与状态变更全部移入同一事务并按命名空间（'' 口径）读取，
  // 消除事务外 TOCTOU 与跨租户计数；验证证据/回执读取同样带租户校验。
  const namespace = { orgId: context.orgId ?? '', region: context.region ?? '' };
  const feedback: FeedbackRecord = {
    feedbackId: randomUUID(),
    orgId: context.orgId ?? '',
    region: context.region ?? '',
    pluginId: context.pluginId,
    knowledgeId: parsed.knowledgeId,
    revision: parsed.revision,
    kind: parsed.kind,
    ...(parsed.runId !== undefined ? { runId: parsed.runId } : {}),
    ...(parsed.correctionCode !== undefined ? { correctionCode: parsed.correctionCode } : {}),
    recordedBy: principal.actorId,
    recordedAt: new Date().toISOString(),
  };
  const outcome = store.transaction(() => {
    const target = store.get(parsed.knowledgeId, parsed.revision, namespace);
    if (!target || !deps.visible(context, target)) throw new Error('KNOWLEDGE_NOT_FOUND');
    if (parsed.kind === 'VALIDATED') {
      const activated = store
        .receiptsFor(parsed.knowledgeId, parsed.revision, namespace)
        .some((receipt) => receipt.pluginId === context.pluginId && receipt.outcome === 'ACTIVATED');
      if (!activated) throw new Error('FEEDBACK_VALIDATION_EVIDENCE_REQUIRED');
    }
    if (parsed.kind === 'CORRECTED' && principal.kind !== 'operator')
      throw new Error('FEEDBACK_CORRECTION_PRINCIPAL_INVALID');
    const written = store.feedbackInsert(feedback);
    if (!written.duplicate) {
      store.event(parsed.knowledgeId, parsed.revision, `FEEDBACK_${parsed.kind}`, {
        kind: parsed.kind,
        ...(parsed.runId !== undefined ? { runId: parsed.runId } : {}),
        ...(parsed.correctionCode !== undefined ? { correctionCode: parsed.correctionCode } : {}),
        recordedBy: principal.actorId,
      });
    }
    // L01-C opt-in 策略：ACTIVE 修订累计到阈值条 CORRECTED → 自动撤回。幂等重复回执也要复核
    // 计数（另一条不同 run 的纠正可能刚好越过阈值）。未配置策略时永远不触发；单条纠正绝不召回。
    if (parsed.kind === 'CORRECTED' && deps.autoRecallThreshold !== undefined && target.state === 'ACTIVE') {
      const corrections = store.feedbackCounts(parsed.knowledgeId, parsed.revision, namespace).CORRECTED;
      if (corrections >= deps.autoRecallThreshold) {
        store.setState(parsed.knowledgeId, parsed.revision, 'REVOKED', {
          reason: 'AUTO_RECALLED_BY_CORRECTIONS',
          code: 'SAFETY',
          corrections,
          threshold: deps.autoRecallThreshold,
        });
        store.event(parsed.knowledgeId, parsed.revision, 'AUTO_RECALLED', {
          corrections,
          threshold: deps.autoRecallThreshold,
          recordedBy: principal.actorId,
        });
      }
    }
    return written;
  });
  return { feedback: outcome.record, duplicate: outcome.duplicate };
}

/** 账本分页：先做可见性判定，再加载任何反馈行。 */
export function feedback(
  store: KnowledgeStore,
  deps: FeedbackDeps,
  context: KnowledgeContext,
  knowledgeId: string,
  options: { revision?: number; offset?: number; limit?: number } = {},
): { items: FeedbackRecord[]; total: number; offset: number } {
  validateContext(context);
  identifier(knowledgeId);
  deps.get(context, knowledgeId);
  const { offset = 0, limit = 50 } = options;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error('KNOWLEDGE_PAGE_INVALID');
  if (options.revision !== undefined && (!Number.isSafeInteger(options.revision) || options.revision < 1))
    throw new Error('KNOWLEDGE_REVISION_INVALID');
  const page = store.feedbackList(knowledgeId, {
    ...(options.revision !== undefined ? { revision: options.revision } : {}),
    // K-05：反馈清单按上下文命名空间过滤（knowledge_feedback 行键是 '' 口径）。
    namespace: { orgId: context.orgId ?? '', region: context.region ?? '' },
    offset,
    limit,
  });
  return { items: page.items, total: page.total, offset };
}

/** 提出再验证请求：附着到具体修订；同一目标的 OPEN 请求幂等。操作者治理动作，agent 不可发起。 */
export function requestRevalidation(
  store: KnowledgeStore,
  deps: FeedbackDeps,
  context: KnowledgeContext,
  principal: KnowledgePrincipal,
  input: { knowledgeId: string; revision?: number; reasonCode: RevalidationRequestRow['reasonCode']; note?: string },
): { request: RevalidationRequestRow; duplicate: boolean } {
  validateContext(context);
  if (principal.kind !== 'operator') throw new Error('KNOWLEDGE_REVALIDATION_NOT_ALLOWED');
  identifier(principal.actorId);
  identifier(input.knowledgeId);
  if (!CORRECTION_CODES.includes(input.reasonCode)) throw new Error('KNOWLEDGE_REVALIDATION_REASON_INVALID');
  if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 500))
    throw new Error('KNOWLEDGE_REVALIDATION_NOTE_INVALID');
  // P2: note is operator audit text; reject obvious sensitive markers (long digit runs).
  if (input.note !== undefined && /\d{12,}/.test(input.note)) throw new Error('KNOWLEDGE_REVALIDATION_NOTE_INVALID');
  const target = deps.get(context, input.knowledgeId);
  const revision = input.revision ?? target.revision;
  const namespace = { orgId: context.orgId ?? '', region: context.region ?? '' };
  const stored = store.get(input.knowledgeId, revision, namespace);
  if (!stored || !deps.visible(context, stored)) throw new Error('KNOWLEDGE_NOT_FOUND');
  const request: RevalidationRequestRow = {
    requestId: randomUUID(),
    orgId: context.orgId ?? '',
    region: context.region ?? '',
    pluginId: context.pluginId,
    knowledgeId: input.knowledgeId,
    revision,
    reasonCode: input.reasonCode,
    ...(input.note !== undefined ? { note: input.note } : {}),
    requestedBy: principal.actorId,
    state: 'OPEN',
    createdAt: new Date().toISOString(),
  };
  const outcome = store.transaction(() => {
    const written = store.revalidationInsert(request);
    if (!written.duplicate) {
      store.event(input.knowledgeId, revision, 'REVALIDATION_REQUESTED', {
        requestId: written.record.requestId,
        reasonCode: input.reasonCode,
        requestedBy: principal.actorId,
      }, namespace);
    }
    return written;
  });
  return { request: outcome.record, duplicate: outcome.duplicate };
}

/** 再验证请求列表：可见性先于加载；行按租户/插件过滤。 */
export function revalidationRequests(
  store: KnowledgeStore,
  deps: FeedbackDeps,
  context: KnowledgeContext,
  options: { knowledgeId?: string; state?: 'OPEN' | 'DONE' } = {},
): RevalidationRequestRow[] {
  validateContext(context);
  if (options.knowledgeId !== undefined) {
    identifier(options.knowledgeId);
    deps.get(context, options.knowledgeId);
  }
  const rows = store.revalidationList(options.knowledgeId, options.state);
  const orgId = context.orgId ?? '';
  const region = context.region ?? '';
  return rows.filter((row) => row.pluginId === context.pluginId && row.orgId === orgId && row.region === region);
}

/** 人工关闭（已人工复核）：仅 operator；目标必须可见。 */
export function resolveRevalidation(
  store: KnowledgeStore,
  deps: FeedbackDeps,
  context: KnowledgeContext,
  requestId: string,
  principal: KnowledgePrincipal,
): void {
  validateContext(context);
  identifier(requestId);
  if (principal.kind !== 'operator') throw new Error('KNOWLEDGE_REVALIDATION_NOT_ALLOWED');
  if (principal.orgId !== context.orgId || principal.region !== context.region) throw new Error('KNOWLEDGE_REVALIDATION_NOT_ALLOWED');
  const namespace = { orgId: context.orgId ?? '', region: context.region ?? '' };
  store.transaction(() => {
    const request = store.getConnection().query(
      "SELECT knowledge_id,revision,created_at FROM knowledge_revalidation_requests WHERE request_id=? AND org_id=? AND region=? AND plugin_id=? AND state='OPEN' FOR UPDATE",
      [requestId, namespace.orgId, namespace.region, context.pluginId],
    )[0];
    if (!request) throw new Error('KNOWLEDGE_REVALIDATION_NOT_FOUND');
    const record = deps.get(context, String(request.knowledge_id), Number(request.revision));
    const { validation } = reviewEvidence(store, record, requestId);
    if (validation.outcome !== 'PASSED' || !validation.recordedAt ||
        !(Date.parse(validation.recordedAt) >= Date.parse(String(request.created_at)))) throw new Error('REVALIDATION_REQUIRED');
    store.revalidationClose(requestId, new Date().toISOString());
    store.event(record.knowledgeId, record.revision, 'REVALIDATION_RESOLVED', {
      requestId, resolvedBy: principal.actorId, receiptDigest: validation.receiptDigest,
    }, namespace);
  });
}
