/** L01-B/C 反馈账本与再验证请求（§5 feedback.* / revalidation 行为合同）。
 *  从 KnowledgeService 抽出的内聚簇：记录/列举反馈、提出/列举/关闭再验证请求。
 *  依赖 KnowledgeStore + 少量服务回调（get/visible/ensureLearningEnabled/autoRecallThreshold）以 deps 注入，
 *  避免回传 service 实例；类方法委托到此处，行为不变。 */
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
  const target = store.get(parsed.knowledgeId, parsed.revision);
  if (!target || !deps.visible(context, target)) throw new Error('KNOWLEDGE_NOT_FOUND');
  if (parsed.kind === 'VALIDATED') {
    const activated = store
      .receiptsFor(parsed.knowledgeId, parsed.revision)
      .some((receipt) => receipt.pluginId === context.pluginId && receipt.outcome === 'ACTIVATED');
    if (!activated) throw new Error('FEEDBACK_VALIDATION_EVIDENCE_REQUIRED');
  }
  if (parsed.kind === 'CORRECTED' && principal.kind !== 'operator')
    throw new Error('FEEDBACK_CORRECTION_PRINCIPAL_INVALID');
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
      const corrections = store.feedbackCounts(parsed.knowledgeId, parsed.revision).CORRECTED;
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
  const stored = store.get(input.knowledgeId, revision);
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
      });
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
  const rows = store.revalidationList(undefined, 'OPEN');
  const row = rows.find((item) => item.requestId === requestId)
    ?? store.revalidationList(undefined, 'DONE').find((item) => item.requestId === requestId);
  if (!row) throw new Error('KNOWLEDGE_REVALIDATION_NOT_FOUND');
  deps.get(context, row.knowledgeId);
  // QA P0-7：重验清除必须凭「匹配修订 + 当前策略下的新合格回执」，不能只是 operator 点一下。
  // 此前实现只做 UPDATE state='DONE'，会把旧策略下验证过的旧修订直接放回可消费集合。
  // 要求：该修订存在一次「内容级合格验证证据」，不能只是 operator 点一下。
  // 两条验证路径都要认：cross-process 回执（knowledge_receipts，outcome=ACTIVATED）
  // 与 in-process 验证（knowledge_validations，passed=true 且 scope=CONTENT_CLAIMS）。
  // 不强制时间序：重验请求可针对已激活修订提出（例如策略升级后复核）。
  const receipts = store.receiptsFor(row.knowledgeId, row.revision);
  const crossProcess = receipts.filter((receipt) =>
    receipt.outcome === 'ACTIVATED' && receipt.pluginId === context.pluginId);
  const inProcess = store.validationsFor(row.knowledgeId, row.revision)
    .filter((record) => record.passed && record.scope === 'CONTENT_CLAIMS');
  const qualifying = [...crossProcess.map((r) => r.receiptDigest), ...inProcess.map((r) => r.id)];
  if (qualifying.length === 0) {
    throw new Error('REVALIDATION_REQUIRED');
  }
  store.revalidationClose(requestId, new Date().toISOString());
  store.event(row.knowledgeId, row.revision, 'REVALIDATION_RESOLVED', {
    requestId,
    resolvedBy: principal.actorId,
    receiptDigest: qualifying[qualifying.length - 1],
  });
}