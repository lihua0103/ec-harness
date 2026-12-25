/** EL13S3C2B1 学习激活证据纯读端（只读，不写任何存储、不制造复核证据）：
 *  按控制面（PC）核真实终稿回执后传入的 runId+correctionId 与知识三元组，
 *  在 PK 侧重算既有事实链：
 *  ① 精确纠错个案：event 键 `revision:<runId>:correction:<correctionId>`，
 *     禁猜 run，与 pg/store/learning.ts learningCaseByCorrectionEvent 同键同域；
 *  ② 同域项目制品双键：semantics.evidence.artifactRef/artifactDigest 均 64hex；
 *  ③ 个案 PROPOSED、提案 knowledgeId/revision 与三元组一致（知识来源核对）；
 *  ④ 当前知识正文摘要一致且状态为未撤 ACTIVE；
 *  ⑤ 复用真实 hasClinicalReview 重算独立复核：只核已留痕
 *     KNOWLEDGE_REVIEW_ACCEPTED 签署，不重跑授权时间窗。
 *  状态四分：NOT_FOUND（真实未找到）/ INVALID（无效）/ UNAVAILABLE（不可用）/
 *  VALID（有效）。调用方契约错误（域/键/形状）在 verdict 边界外原样上抛；
 *  受控存储坏行与歧义转 UNAVAILABLE；任何异常路径都不返回 VALID、不降级、
 *  不吞错。门面转发另行批次接入（主控裁定），本模块仅依赖结构化读端，
 *  不反向依赖控制面，旧入口不变。 */
import type { KnowledgeRecord } from '../schema.js';
import type { KnowledgeStore } from '../store.js';
import type { LearningCaseRecord } from '../learning.js';
import { findClinicalReviewAcceptance, hasClinicalReview } from './clinical-review.js';

/** 知识三元组：与控制面决策原件 knowledgeRef 同形（entryId/revision/contentDigest）。 */
export interface ActivationEvidenceKnowledge {
  entryId: string;
  revision: number;
  contentDigest: string;
}

/** 结构化最小读端：KnowledgeStore 基础读 + 纠错个案精确读端（门面转发另批接入）。 */
export type ActivationEvidenceStore = KnowledgeStore & {
  learningCaseByCorrectionEvent(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
    runId: string,
    correctionId: string,
  ): LearningCaseRecord | undefined;
};

/** 重算所得激活证据：全部字段取自个案、提案与知识记录本身，无调用方自报口径。 */
export interface ActivationEvidence {
  caseId: string;
  runId: string;
  correctionId: string;
  artifactRef: string;
  artifactDigest: string;
  roleId: string;
  scenario?: string;
  roleVersion?: string;
  knowledgeId: string;
  revision: number;
  contentDigest: string;
}

/** 按真实提案查询激活所得证据：在既有证据形状上新增 activationAt——取匹配的
 *  KNOWLEDGE_REVIEW_ACCEPTED 留痕事件 createdAt，不用提案/本地时间。 */
export interface ActivationEvidenceActivated extends ActivationEvidence {
  activationAt: string;
}

export type ActivationEvidenceVerdict =
  | { kind: 'VALID'; evidence: ActivationEvidence }
  | { kind: 'NOT_FOUND'; reason: string }
  | { kind: 'INVALID'; reason: string }
  | { kind: 'UNAVAILABLE'; reason: string };

/** 纠错个案语义段的结构化只读视图：仅取重算所需键，不做深解析。 */
type CorrectionSemantics = {
  evidence?: {
    runId?: string;
    correctionId?: string;
    artifactRef?: string;
    artifactDigest?: string;
  };
  clinical?: {
    roleId?: string;
    scenario?: string;
    roleVersion?: string;
  };
};

const SHA64 = /^[a-f0-9]{64}$/;
const isPositiveRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
const nonEmptyBounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max;

/** 调用方契约校验：域/键/形状错误原样上抛（不转 verdict），键约束与存储层入口一致。 */
function requireContract(
  scope: { orgId?: string; region?: string; pluginId: string },
  input: { runId: string; correctionId: string; knowledge: ActivationEvidenceKnowledge },
): void {
  if (!nonEmptyBounded(scope.pluginId, 160)) throw new Error('ACTIVATION_EVIDENCE_SCOPE_INVALID');
  if (!nonEmptyBounded(input.runId, 160)) throw new Error('LEARNING_RUN_ID_INVALID');
  if (!nonEmptyBounded(input.correctionId, 200) || /[\s\\/]/.test(input.correctionId))
    throw new Error('LEARNING_CORRECTION_ID_INVALID');
  const knowledge = input.knowledge;
  if (!knowledge || typeof knowledge !== 'object' || Array.isArray(knowledge))
    throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  if (!nonEmptyBounded(knowledge.entryId, 160)) throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  if (!isPositiveRevision(knowledge.revision)) throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  if (typeof knowledge.contentDigest !== 'string' || !SHA64.test(knowledge.contentDigest))
    throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
}

/** 纯读重算入口：任何路径不写存储；错误显式上抛或返回固定码，不静默丢数据。 */
export function readActivationEvidence(
  store: ActivationEvidenceStore,
  scope: { orgId?: string; region?: string; pluginId: string },
  input: { runId: string; correctionId: string; knowledge: ActivationEvidenceKnowledge },
): ActivationEvidenceVerdict {
  requireContract(scope, input);
  const namespace = { orgId: scope.orgId ?? '', region: scope.region ?? '' };
  const eventId = `revision:${input.runId}:correction:${input.correctionId}`;
  let source: LearningCaseRecord | undefined;
  try {
    source = store.learningCaseByCorrectionEvent(
      { orgId: scope.orgId, region: scope.region }, scope.pluginId, input.runId, input.correctionId);
  } catch (error) {
    // 同键多行（不可判定）与坏行（受控存储异常）固定转 UNAVAILABLE；其余异常原样上抛。
    if (error instanceof Error && error.message === 'LEARNING_CASE_EVENT_AMBIGUOUS')
      return { kind: 'UNAVAILABLE', reason: 'case.ambiguous' };
    if (error instanceof Error && error.message === 'LEARNING_CASE_EVENT_ROW_INVALID')
      return { kind: 'UNAVAILABLE', reason: 'row.invalid' };
    throw error;
  }
  if (!source) return { kind: 'NOT_FOUND', reason: 'case.missing' };
  // 同域与插件须与查询键全等（真实读端按域过滤，此处复核注入端契约，不泄露域外存在性）。
  if (source.pluginId !== scope.pluginId || source.orgId !== namespace.orgId || source.region !== namespace.region)
    return { kind: 'INVALID', reason: 'scope.mismatch' };
  // 精确事件键复核：事件号与 runId/correctionId 全等，禁前缀猜测。
  if (source.sourceEvent.eventId !== eventId || source.sourceEvent.runId !== input.runId)
    return { kind: 'INVALID', reason: 'source.event' };
  const semantics = (source.sourceEvent.semantics ?? undefined) as unknown as CorrectionSemantics | undefined;
  const evidence = semantics?.evidence;
  const clinical = semantics?.clinical;
  // 同域项目制品双键：artifactRef 与 artifactDigest 均须为 64hex，且 correctionId 全等。
  if (!evidence || evidence.correctionId !== input.correctionId ||
      evidence.runId !== input.runId ||
      typeof evidence.artifactRef !== 'string' || !SHA64.test(evidence.artifactRef) ||
      typeof evidence.artifactDigest !== 'string' || !SHA64.test(evidence.artifactDigest))
    return { kind: 'INVALID', reason: 'evidence.artifact' };
  if (!clinical || typeof clinical.roleId !== 'string' || !clinical.roleId.trim())
    return { kind: 'INVALID', reason: 'clinical.role' };
  // 纠错临床语义必须绑定项目（与 requireClinicalReviewer 的纠错路径同口径）。
  if (!source.projectId) return { kind: 'INVALID', reason: 'case.project' };
  // 仅 PROPOSED 个案承载激活证据；提案缺项单独留码。
  if (source.status !== 'PROPOSED') return { kind: 'INVALID', reason: 'case.status' };
  const proposal = source.proposal;
  if (!proposal) return { kind: 'INVALID', reason: 'case.proposal' };
  // 提案 revision 与知识来源须与三元组一致（proposal 不含 contentDigest，正文摘要按记录核对）。
  if (proposal.knowledgeId !== input.knowledge.entryId || proposal.revision !== input.knowledge.revision)
    return { kind: 'INVALID', reason: 'knowledge.mismatch' };
  const record: KnowledgeRecord | undefined =
    store.get(input.knowledge.entryId, input.knowledge.revision, namespace);
  if (!record) return { kind: 'NOT_FOUND', reason: 'knowledge.missing' };
  if (record.contentDigest !== input.knowledge.contentDigest) return { kind: 'INVALID', reason: 'knowledge.digest' };
  // 当前未撤 ACTIVE：非 ACTIVE（含 CANDIDATE 与已撤）不给证据。
  if (record.state !== 'ACTIVE') return { kind: 'INVALID', reason: 'knowledge.state' };
  // 真实复核重算：hasClinicalReview 核已留痕签署（自审隔离、绑定/摘要/场景/岗位版本全核对）。
  if (!hasClinicalReview(store, record, source)) return { kind: 'INVALID', reason: 'review.missing' };
  return {
    kind: 'VALID',
    evidence: {
      caseId: source.caseId,
      runId: input.runId,
      correctionId: input.correctionId,
      artifactRef: evidence.artifactRef,
      artifactDigest: evidence.artifactDigest,
      roleId: clinical.roleId,
      ...(clinical.scenario !== undefined ? { scenario: clinical.scenario } : {}),
      ...(clinical.roleVersion !== undefined ? { roleVersion: clinical.roleVersion } : {}),
      knowledgeId: input.knowledge.entryId,
      revision: input.knowledge.revision,
      contentDigest: input.knowledge.contentDigest,
    },
  };
}

/** 按提案查询激活的调用方契约校验：域/键/形状错误原样上抛；项目与制品双键须规范。 */
function requireProposalContract(
  scope: { orgId?: string; region?: string; pluginId: string },
  input: {
    projectId: string; runId: string; correctionId: string;
    artifactRef: string; artifactDigest: string;
    knowledge: ActivationEvidenceKnowledge;
  },
): void {
  if (!nonEmptyBounded(scope.pluginId, 160)) throw new Error('ACTIVATION_EVIDENCE_SCOPE_INVALID');
  if (!nonEmptyBounded(input.projectId, 160)) throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  if (!nonEmptyBounded(input.runId, 160)) throw new Error('LEARNING_RUN_ID_INVALID');
  if (!nonEmptyBounded(input.correctionId, 200) || /[\s\\/]/.test(input.correctionId))
    throw new Error('LEARNING_CORRECTION_ID_INVALID');
  if (typeof input.artifactRef !== 'string' || !SHA64.test(input.artifactRef) ||
      typeof input.artifactDigest !== 'string' || !SHA64.test(input.artifactDigest))
    throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  const knowledge = input.knowledge;
  if (!knowledge || typeof knowledge !== 'object' || Array.isArray(knowledge))
    throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  if (!nonEmptyBounded(knowledge.entryId, 160)) throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  if (!isPositiveRevision(knowledge.revision)) throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  if (typeof knowledge.contentDigest !== 'string' || !SHA64.test(knowledge.contentDigest))
    throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
}

export type ActivationByProposalVerdict =
  | { kind: 'VALID'; evidence: ActivationEvidenceActivated }
  | { kind: 'NOT_FOUND'; reason: string }
  | { kind: 'INVALID'; reason: string }
  | { kind: 'UNAVAILABLE'; reason: string };

/** EL13S3C3B1 按真实提案查询激活（纯读，不写存储、不泄正文）：以已核域+插件/项目/
 *  run/correction 与 artifactRef/artifactDigest 双键精确查同一 PROPOSED 纠错个案 →
 *  提案知识同 revision 且真实正文摘要一致 → 当前 ACTIVE 且真实临床复核留痕。激活时刻
 *  只取匹配的 KNOWLEDGE_REVIEW_ACCEPTED.createdAt（findClinicalReviewAcceptance 同次
 *  命中，单次读不重复查询），不用提案时间、本地时钟或其它事件，也不从旧决策取新知识。
 *  撤回/歧义/错域错物/时间缺失不判有效：固定 INVALID/UNAVAILABLE 码；未知存储异常原样
 *  上抛；任何路径不返回伪 VALID、不降级、不吞错。 */
export function readActivationByProposal(
  store: ActivationEvidenceStore,
  scope: { orgId?: string; region?: string; pluginId: string },
  input: {
    projectId: string; runId: string; correctionId: string;
    artifactRef: string; artifactDigest: string;
    knowledge: ActivationEvidenceKnowledge;
  },
): ActivationByProposalVerdict {
  requireProposalContract(scope, input);
  const namespace = { orgId: scope.orgId ?? '', region: scope.region ?? '' };
  const eventId = `revision:${input.runId}:correction:${input.correctionId}`;
  let source: LearningCaseRecord | undefined;
  try {
    source = store.learningCaseByCorrectionEvent(
      { orgId: scope.orgId, region: scope.region }, scope.pluginId, input.runId, input.correctionId);
  } catch (error) {
    // 同键多行（不可判定）与坏行（受控存储异常）固定转 UNAVAILABLE；其余异常原样上抛。
    if (error instanceof Error && error.message === 'LEARNING_CASE_EVENT_AMBIGUOUS')
      return { kind: 'UNAVAILABLE', reason: 'case.ambiguous' };
    if (error instanceof Error && error.message === 'LEARNING_CASE_EVENT_ROW_INVALID')
      return { kind: 'UNAVAILABLE', reason: 'row.invalid' };
    throw error;
  }
  if (!source) return { kind: 'NOT_FOUND', reason: 'case.missing' };
  if (source.pluginId !== scope.pluginId || source.orgId !== namespace.orgId || source.region !== namespace.region)
    return { kind: 'INVALID', reason: 'scope.mismatch' };
  if (source.sourceEvent.eventId !== eventId || source.sourceEvent.runId !== input.runId)
    return { kind: 'INVALID', reason: 'source.event' };
  // 项目是查询键之一：与个案绑定的项目全等，错物不判有效。
  if (source.projectId !== input.projectId) return { kind: 'INVALID', reason: 'case.project' };
  const semantics = (source.sourceEvent.semantics ?? undefined) as unknown as CorrectionSemantics | undefined;
  const evidence = semantics?.evidence;
  const clinical = semantics?.clinical;
  // 制品双键与个案语义段全等（契约已保证输入规范 64hex），错物不判有效。
  if (!evidence || evidence.correctionId !== input.correctionId ||
      evidence.runId !== input.runId ||
      evidence.artifactRef !== input.artifactRef || evidence.artifactDigest !== input.artifactDigest)
    return { kind: 'INVALID', reason: 'evidence.artifact' };
  if (!clinical || typeof clinical.roleId !== 'string' || !clinical.roleId.trim())
    return { kind: 'INVALID', reason: 'clinical.role' };
  if (source.status !== 'PROPOSED') return { kind: 'INVALID', reason: 'case.status' };
  const proposal = source.proposal;
  if (!proposal) return { kind: 'INVALID', reason: 'case.proposal' };
  if (proposal.knowledgeId !== input.knowledge.entryId || proposal.revision !== input.knowledge.revision)
    return { kind: 'INVALID', reason: 'knowledge.mismatch' };
  const record: KnowledgeRecord | undefined =
    store.get(input.knowledge.entryId, input.knowledge.revision, namespace);
  if (!record) return { kind: 'NOT_FOUND', reason: 'knowledge.missing' };
  if (record.contentDigest !== input.knowledge.contentDigest) return { kind: 'INVALID', reason: 'knowledge.digest' };
  // 当前未撤 ACTIVE：撤回/降级一律不给激活时刻。
  if (record.state !== 'ACTIVE') return { kind: 'INVALID', reason: 'knowledge.state' };
  // 同次命中内核：单次读取匹配签署事件，不重复查询；无留痕不给证据。
  const match = findClinicalReviewAcceptance(store, record, source);
  if (!match) return { kind: 'INVALID', reason: 'review.missing' };
  // 激活时刻=匹配 KNOWLEDGE_REVIEW_ACCEPTED 事件的 createdAt；缺失或不可解析不判有效。
  const activationAt = (match.event as unknown as { createdAt?: unknown }).createdAt;
  if (typeof activationAt !== 'string' || !activationAt.trim() || !Number.isFinite(Date.parse(activationAt)))
    return { kind: 'INVALID', reason: 'activation.time' };
  return {
    kind: 'VALID',
    evidence: {
      caseId: source.caseId,
      runId: input.runId,
      correctionId: input.correctionId,
      artifactRef: evidence.artifactRef,
      artifactDigest: evidence.artifactDigest,
      roleId: clinical.roleId,
      ...(clinical.scenario !== undefined ? { scenario: clinical.scenario } : {}),
      ...(clinical.roleVersion !== undefined ? { roleVersion: clinical.roleVersion } : {}),
      knowledgeId: input.knowledge.entryId,
      revision: input.knowledge.revision,
      contentDigest: input.knowledge.contentDigest,
      activationAt,
    },
  };
}
