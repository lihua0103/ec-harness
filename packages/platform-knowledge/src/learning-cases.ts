/** L3 学习个案与提案（§5 learning.proposeFromCase 行为合同）。
 *  从 KnowledgeService 抽出的内聚簇：个案打开/清单/处置/可见性/从个案提案。
 *  capture 由调用方（KnowledgeService）以回调注入，避免回传 service 实例；其余仅依赖 KnowledgeStore 与模块 helper。 */
import { randomUUID } from 'node:crypto';
import type { KnowledgeStore } from './store.js';
import type { KnowledgeContext } from './schema.js';
import type { KnowledgeDraft, KnowledgeRecord } from './schema.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import type {
  LearningCaseEventSemantics, LearningCaseRecord, LearningCaseSourceEvent, LearningCaseStatus,
} from './learning.js';
import { parseLearningCaseSourceEvent } from './learning.js';
import { validateContext, identifier, normalizeDraft, digest } from './schema.js';

/** 按主键取单条并做 scope 精确匹配（租户/插件/项目掩蔽；缺省项目只能看到无项目个案）。
 *  不可见或不存在返回 undefined，掩蔽语义由调用方决定（可见性抛错 / 清单返回 []）。 */
function learningCaseScoped(
  store: KnowledgeStore,
  context: KnowledgeContext,
  caseId: string,
): LearningCaseRecord | undefined {
  const record = store.learningCaseGet(caseId);
  if (
    !record ||
    record.orgId !== (context.orgId ?? '') ||
    record.region !== (context.region ?? '') ||
    record.pluginId !== context.pluginId ||
    record.projectId !== context.projectId
  )
    return undefined;
  return record;
}

/** 个案可见性：租户/插件/项目掩蔽。 */
export function learningCaseVisible(
  store: KnowledgeStore,
  context: KnowledgeContext,
  caseId: string,
): LearningCaseRecord {
  const record = learningCaseScoped(store, context, caseId);
  if (!record) throw new Error('LEARNING_CASE_NOT_FOUND');
  return record;
}

/** 打开个案：幂等键 (tenant, pluginId, eventId, hypothesisKey)；重复打开返回原个案（duplicate=true）。
 *  ADR-0005 D2：个案是运行台账的延伸（只有标识与摘要），由控制面投影投递打开，永远不是知识。 */
export function learningCaseOpen(
  store: KnowledgeStore,
  context: KnowledgeContext,
  input: { sourceEvent: LearningCaseSourceEvent; hypothesisKey: string; category?: string },
): { case: LearningCaseRecord; duplicate: boolean } {
  validateContext(context);
  const sourceEvent = parseLearningCaseSourceEvent(input.sourceEvent, context.pluginId);
  if (sourceEvent.semantics?.clinical && !context.projectId) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  identifier(input.hypothesisKey);
  if (
    input.category !== undefined &&
    (typeof input.category !== 'string' || !input.category.trim() || input.category.length > 160)
  )
    throw new Error('LEARNING_CASE_INVALID');
  // WP-B 旧事件容许仅备注改变的重投，仍保留首次备注。新临床事件必须逐项一致。
  const fingerprint = (event: LearningCaseSourceEvent): string => {
    const { semantics, ...identity } = event;
    return digest(semantics && !semantics.clinical
      ? { ...identity, semantics: { evidence: semantics.evidence } }
      : event);
  };
  const replay = (caseId: string) => {
    const record = learningCaseVisible(store, context, caseId);
    if (record.category !== input.category || fingerprint(record.sourceEvent) !== fingerprint(sourceEvent))
      throw new Error('LEARNING_CASE_EVENT_CONFLICT');
    return { case: record, duplicate: true };
  };
  const existing = store.learningCaseByEventKey(context, context.pluginId, sourceEvent.eventId, input.hypothesisKey);
  if (existing) return replay(existing.caseId);
  const now = new Date().toISOString();
  const record: LearningCaseRecord = {
    caseId: randomUUID(),
    orgId: context.orgId ?? '',
    region: context.region ?? '',
    pluginId: context.pluginId,
    ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
    sourceEvent,
    hypothesisKey: input.hypothesisKey,
    ...(input.category !== undefined ? { category: input.category } : {}),
    status: 'PENDING',
    createdAt: now,
    updatedAt: now,
  };
  try {
    store.learningCaseInsert(record);
  } catch (error) {
    // 并发打开同键个案：唯一索引兜底，返回已存在的个案（与投影台账同样的幂等语义）。
    const raced = store.learningCaseByEventKey(context, context.pluginId, sourceEvent.eventId, input.hypothesisKey);
    if (raced) return replay(raced.caseId);
    throw error;
  }
  return { case: record, duplicate: false };
}

/** 个案清单：按上下文插件与租户过滤；PENDING/NO_REUSABLE 都是有效结局，不隐瞒。
 *  options.caseId 给出时按主键精确取单条（scope 精确匹配、status 叠加过滤），不先取列表再找：
 *  不可见或不存在按列表语义返回 []；caseId 形态非法/类型错误按既有 KNOWLEDGE_ID_INVALID 拒绝。 */
export function learningCases(
  store: KnowledgeStore,
  context: KnowledgeContext,
  options: { status?: LearningCaseStatus; limit?: number; caseId?: string } = {},
): LearningCaseRecord[] {
  validateContext(context);
  if (options.caseId !== undefined) {
    identifier(options.caseId);
    const record = learningCaseScoped(store, context, options.caseId);
    if (!record || (options.status !== undefined && record.status !== options.status)) return [];
    return [record];
  }
  return store.learningCasesList(context, context.pluginId, options);
}

/** 个案处置：无需复用（NO_REUSABLE）与暂挂（PENDING）都是有效结局；已提案个案不可改判。 */
export function learningCaseDispose(
  store: KnowledgeStore,
  context: KnowledgeContext,
  caseId: string,
  disposition: 'NO_REUSABLE' | 'PENDING' | 'CONFLICT',
  reason?: string,
  principal?: KnowledgePrincipal,
  expectedUpdatedAt?: string,
): LearningCaseRecord {
  validateContext(context);
  identifier(caseId);
  const record = learningCaseVisible(store, context, caseId);
  if (record.status === 'PROPOSED') throw new Error('LEARNING_CASE_ALREADY_PROPOSED');
  if (!['NO_REUSABLE', 'PENDING', 'CONFLICT'].includes(disposition)) throw new Error('LEARNING_DISPOSITION_INVALID');
  if ((reason !== undefined && (typeof reason !== 'string' || !reason.trim() || reason.length > 200 || reason.includes('\0'))) ||
      ((disposition === 'CONFLICT' || record.status === 'CONFLICT' ||
        (disposition === 'PENDING' && record.status !== 'PENDING')) && !reason))
    throw new Error('LEARNING_DISPOSITION_INVALID');
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== record.updatedAt) throw new Error('LEARNING_CASE_STALE');
  if (record.status === disposition && reason === undefined) return record;
  // 非生产的旧本机调用可从读取的初态建立 CAS；正式处置、冲突裁决和复位必须提交所见版本。
  if ((process.env.NODE_ENV === 'production' || record.status === 'CONFLICT' || disposition === 'PENDING') &&
      expectedUpdatedAt === undefined) throw new Error('LEARNING_CASE_VERSION_REQUIRED');
  if (process.env.NODE_ENV === 'production' && !principal?.actorId?.trim())
    throw new Error('LEARNING_CASE_ACTOR_REQUIRED');
  return store.learningCaseUpdateStatus(caseId, disposition, record.proposal, {
    expectedUpdatedAt: record.updatedAt, actorId: principal?.actorId ?? 'local:knowledge-service',
    actorKind: principal ? principal.kind ?? 'agent' : 'service', ...(reason === undefined ? {} : { reason }),
  });
}

// 信号临床语义落库为单键 clinical，类型上不携带 evidence。
type CaseSemanticsWithOptionalEvidence = Omit<LearningCaseEventSemantics, 'evidence' | 'clinical'> & {
  evidence?: LearningCaseEventSemantics['evidence'];
  clinical?: LearningCaseEventSemantics['clinical'] & { artifactRef?: string };
};

// 旧案没有版本化工件定位，保留原账只供核对。需从获授权 Run 重新记录纠正后方可复用。
export function requireVerifiedCorrection(record: LearningCaseRecord): void {
  const { semantics } = record.sourceEvent;
  if (!semantics?.clinical) return;
  // 两种落库形状：旧结构化语义证据引用在 semantics.evidence，信号临床语义在 semantics.clinical。
  const shape = semantics as CaseSemanticsWithOptionalEvidence;
  const artifactRef = shape.evidence?.artifactRef ?? shape.clinical?.artifactRef;
  if (typeof artifactRef !== 'string' || artifactRef.trim() === '')
    throw new Error('LEARNING_CASE_EVIDENCE_UNVERIFIED');
}

export type CaptureFn = (context: KnowledgeContext, draft: KnowledgeDraft) => KnowledgeRecord;

/** 从个案提出公共候选：去项目化**新建**记录，不原地改可见性；拒绝直接 ACTIVE、拒绝携带项目身份。
 *  幂等：同幂等键同内容返回原 candidateRef；同键不同内容返回冲突（不用最后写入覆盖）。
 *  eventRef 用个案来源事件的真实 runId 与摘要（KA12），候选仍是 CANDIDATE，激活仍走 claims/coverage。 */
export function proposeFromCase(
  store: KnowledgeStore,
  capture: CaptureFn,
  context: KnowledgeContext,
  principal: KnowledgePrincipal,
  input: {
    caseId: string;
    /** 私人贡献必须显式选择（§2 界面例子：先看到将提议的去项目化文本、范围和用途）。 */
    contributionConfirmed: boolean;
    idempotencyKey: string;
    draft: Omit<KnowledgeDraft, 'eventRef' | 'scope' | 'pluginId' | 'projectId'> & { scope?: string; projectId?: string };
  },
): { knowledgeId: string; revision: number; contentDigest: string; duplicate: boolean; caseId: string } {
  validateContext(context);
  identifier(principal.actorId);
  identifier(input.idempotencyKey);
  if (input.contributionConfirmed !== true) throw new Error('LEARNING_CONTRIBUTION_NOT_CONFIRMED');
  const source = learningCaseVisible(store, context, input.caseId);
  requireVerifiedCorrection(source);
  const raw = input.draft as Record<string, unknown>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('KNOWLEDGE_DRAFT_INVALID');
  if (raw.state !== undefined) throw new Error('LEARNING_STATE_OVERRIDE_NOT_ALLOWED');
  if (raw.projectId !== undefined) throw new Error('LEARNING_PROPOSAL_PROJECT_LEAK');
  if (raw.scope !== undefined && raw.scope !== 'plugin') throw new Error('LEARNING_SCOPE_ESCALATION_NOT_ALLOWED');
  const normalized = normalizeDraft({
    ...(raw as unknown as Omit<KnowledgeDraft, 'eventRef' | 'scope' | 'pluginId' | 'projectId'>),
    scope: 'plugin',
    pluginId: context.pluginId,
  });
  const draftDigest = digest(normalized);
  // 幂等台账先于个案状态门：同一人工纠错的重复投递（即使个案已转为 PROPOSED）返回原回执（§5），
  // 相同键不同内容返回冲突——两种情况都不用最后写入覆盖。
  const tenant = { orgId: context.orgId, region: context.region };
  const existing = store.learningProposalGet(tenant, input.idempotencyKey);
  if (existing) {
    if (existing.caseId !== source.caseId || existing.draftDigest !== draftDigest) throw new Error('LEARNING_PROPOSAL_CONFLICT');
    return {
      knowledgeId: existing.knowledgeId,
      revision: existing.revision,
      contentDigest: existing.contentDigest,
      duplicate: true,
      caseId: existing.caseId,
    };
  }
  // 仅 PENDING 个案可提案：PROPOSED 已绑定候选，NO_REUSABLE/CONFLICT 是显式处置结局
  //（可先经 learningCaseDispose(…,'PENDING') 复位再提案，处置留台账）。
  if (source.status !== 'PENDING') throw new Error(source.status === 'PROPOSED' ? 'LEARNING_CASE_ALREADY_PROPOSED' : 'LEARNING_CASE_NOT_OPEN');
  // 提案候选去项目化：capture 只收插件/租户范围；projectId/scenario/role 维度留在个案与提案台账，
  // 不进 capture 上下文（capture 白名单本就拒绝这些键，带 projectId 的上下文会让提案死于形状错）。
  const captureContext = { pluginId: context.pluginId, orgId: context.orgId, region: context.region };
  const candidate = capture(captureContext, {
    ...normalized,
    eventRef: {
      kind: source.sourceEvent.kind,
      runId: source.sourceEvent.runId,
      ...(source.sourceEvent.inputDigest !== undefined ? { inputDigest: source.sourceEvent.inputDigest } : {}),
      at: new Date().toISOString(),
    },
  });
  // 幂等台账带岗位维度（取自个案来源事件临床段；缺省不写，旧行为不变）。
  const clinical = source.sourceEvent.semantics?.clinical;
  store.learningProposalInsert({
    orgId: context.orgId,
    region: context.region,
    idempotencyKey: input.idempotencyKey,
    caseId: source.caseId,
    knowledgeId: candidate.knowledgeId,
    revision: candidate.revision,
    contentDigest: candidate.contentDigest,
    draftDigest,
    ...(clinical ? {
      roleId: clinical.roleId, scenario: clinical.scenario,
      ...(clinical.roleVersion !== undefined ? { roleVersion: clinical.roleVersion } : {}),
    } : {}),
  });
  store.learningCaseUpdateStatus(source.caseId, 'PROPOSED', {
    knowledgeId: candidate.knowledgeId,
    revision: candidate.revision,
    proposedAt: new Date().toISOString(),
    proposedBy: principal.actorId,
  });
  return {
    knowledgeId: candidate.knowledgeId,
    revision: candidate.revision,
    contentDigest: candidate.contentDigest,
    duplicate: false,
    caseId: source.caseId,
  };
}