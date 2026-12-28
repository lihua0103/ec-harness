/** 只有受信宿主能按原始纠正记录和现行岗位名册核实独立复核人。
 *  来源项目和处理岗位取自个案，不接受模型、浏览器或调用方提交的对应字段。 */
import type { KnowledgePrincipal } from '../identity-scope.js';
import { parseLearningCaseSourceEvent, type ClinicalCorrection, type LearningCaseRecord, type LearningSignalClinicalSemantics } from '../learning.js';
import { digest, identifier, type KnowledgeRecord } from '../schema.js';
import type { KnowledgeStore } from '../store.js';

export interface ClinicalReviewRequest {
  actorId: string;
  orgId: string;
  region: string;
  projectId: string;
  pluginId: string;
  runId: string;
  correctionId?: string;
  roleId: string;
  scenario?: string;
  roleVersion?: string;
  artifactRef: string;
  artifactDigest: string;
  clinical: ClinicalCorrection;
}
export type ClinicalReviewAuthority = (input: Readonly<ClinicalReviewRequest>) => {
  source: string;
  capturedAt: string;
  expiresAt: string;
};
export type ClinicalReviewScope = (input: Readonly<ClinicalReviewRequest>) => boolean;
export const CLINICAL_REVIEW_REQUIRED = 'CLINICAL_REVIEW_REQUIRED';

type SignalOrCorrectionClinical = (ClinicalCorrection & { readonly artifactRef?: string }) | LearningSignalClinicalSemantics;
type RuntimeSemantics = {
  evidence?: { runId: string; correctionId?: string; artifactRef?: string; artifactDigest?: string };
  clinical?: SignalOrCorrectionClinical;
};
const SIGNAL_CLINICAL_KEYS = new Set(['roleId', 'scenario', 'roleVersion', 'artifactRef', 'artifactDigest', 'clinical']);
const SIGNAL_SUMMARY_KEYS = new Set(['kind', 'runId', 'eventId', 'contributor', 'projectionVersion', 'inputDigest', 'artifactDigest']);
const boundedReference = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\s\\/]/.test(value);
const identifierReference = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 160 && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value);

/** 学习信号临床语义与 parseSignalClinicalSemantics 同界：不接受缺字段、畸形摘要或游离键。 */
function readSignalClinical(semantics: RuntimeSemantics, event: { kind: string; runId: string }): LearningSignalClinicalSemantics {
  const keys = Object.keys(semantics);
  if (keys.length !== 1 || keys[0] !== 'clinical') throw new Error();
  const fields = semantics.clinical;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error();
  const record = fields as unknown as Record<string, unknown>;
  if (Object.keys(record).some((key) => !SIGNAL_CLINICAL_KEYS.has(key))) throw new Error();
  if (!boundedReference(record.roleId)) throw new Error();
  if (typeof record.artifactRef !== 'string' || !/^[a-f0-9]{64}$/.test(record.artifactRef)) throw new Error();
  if (!boundedReference(record.artifactDigest)) throw new Error();
  if (record.scenario !== undefined && !boundedReference(record.scenario)) throw new Error();
  if (record.roleVersion !== undefined && !boundedReference(record.roleVersion)) throw new Error();
  const summary = record.clinical;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) throw new Error();
  const s = summary as Record<string, unknown>;
  if (Object.keys(s).some((key) => !SIGNAL_SUMMARY_KEYS.has(key))) throw new Error();
  if (typeof s.kind !== 'string' || s.kind !== event.kind) throw new Error();
  if (!boundedReference(s.runId) || s.runId !== event.runId) throw new Error();
  for (const key of ['eventId', 'contributor', 'projectionVersion'] as const) {
    if (s[key] !== undefined && !identifierReference(s[key])) throw new Error();
  }
  for (const key of ['inputDigest', 'artifactDigest'] as const) {
    if (s[key] !== undefined && !/^[a-f0-9]{64}$/.test(String(s[key]))) throw new Error();
  }
  return record as unknown as LearningSignalClinicalSemantics;
}

function markerKey(record: KnowledgeRecord): string {
  return 'clinical-source:' + digest([record.orgId ?? '', record.region ?? '', record.knowledgeId]);
}

function binding(record: KnowledgeRecord, source: LearningCaseRecord, actor = source.proposal?.proposedBy): string {
  return digest([source.orgId, source.region, source.projectId, source.pluginId, source.caseId,
    source.sourceEvent, actor, record.knowledgeId, record.revision, record.contentDigest]);
}

/** 去项目化的知识正文不保存个案身份。独立的不可变摘要防止来源缺失或被改后当作普通候选激活。 */
export function bindClinicalSource(store: KnowledgeStore, record: KnowledgeRecord, source: LearningCaseRecord, actor: string): void {
  if (source.sourceEvent.semantics?.clinical !== undefined)
    store.saveSnapshot(markerKey(record), binding(record, source, actor));
}

export function reviewSource(store: KnowledgeStore, record: KnowledgeRecord) {
  // V2.1：旧学习个案存储已删除；仅保留 marker 快照判定（旧临床来源标记不可降级为普通候选）。
  const legacy = store as unknown as {
    learningCaseByKnowledgeId?: (knowledgeId: string, tenant: { orgId: string; region: string }) => LearningCaseRecord | undefined;
  };
  const source = typeof legacy.learningCaseByKnowledgeId === 'function'
    ? legacy.learningCaseByKnowledgeId(record.knowledgeId, { orgId: record.orgId ?? '', region: record.region ?? '' })
    : undefined;
  const marker = store.optionalSnapshot(markerKey(record));
  // 升级前个案没有绑定摘要。临床段损坏、缺岗位或只剩临床工件定位时都不能降为普通候选。
  const semantics = source?.sourceEvent?.semantics;
  const clinical = marker !== undefined || semantics?.clinical !== undefined || semantics?.evidence?.artifactRef !== undefined;
  return { source, clinical, marker };
}

export function deferClinicalActivation(store: KnowledgeStore, record: KnowledgeRecord, receiptId: string): boolean {
  if (!reviewSource(store, record).clinical) return false;
  store.event(record.knowledgeId, record.revision, CLINICAL_REVIEW_REQUIRED, {
    receiptId, contentDigest: record.contentDigest,
  }, { orgId: record.orgId ?? '', region: record.region ?? '' });
  return true;
}

/** 复核清单与验收使用同一授权。授权器异常或返回异步结果时，调用者只得到统一拒绝码。 */
export function requireClinicalReviewer(
  record: KnowledgeRecord, origin: ReturnType<typeof reviewSource>, principal: KnowledgePrincipal,
  authority?: ClinicalReviewAuthority, scope?: ClinicalReviewScope,
) {
  try {
    const { source, marker } = origin;
    if (principal.kind !== 'operator' || !authority || !source || source.status !== 'PROPOSED' ||
        !source.proposal || source.proposal.knowledgeId !== record.knowledgeId ||
        source.proposal.revision !== record.revision || source.proposal.sourceCaseId !== source.caseId ||
        record.scope !== 'plugin' || source.pluginId !== record.pluginId || source.orgId !== record.orgId ||
        source.region !== record.region || principal.orgId !== source.orgId || principal.region !== source.region ||
        (principal.pluginIds !== undefined && (!Array.isArray(principal.pluginIds) ||
          !principal.pluginIds.includes(source.pluginId)))) throw new Error();
    const { actorId } = principal;
    const { orgId, region, pluginId, projectId, proposal } = source;
    identifier(proposal.proposedBy);
    if (proposal.proposedBy === actorId) throw new Error();
    const sourceBinding = binding(record, source);
    // 来源绑定不匹配单独留码：已留痕的 ACTIVE 复验按证据缺失分流（见 acceptReviewCandidate）。
    if (marker !== undefined && marker !== sourceBinding) throw new Error('KNOWLEDGE_REVIEW_SOURCE_BINDING_MISMATCH');
    const parsedSourceEvent = parseLearningCaseSourceEvent(source.sourceEvent, pluginId);
    const { runId } = parsedSourceEvent;
    const runtimeSemantics = parsedSourceEvent.semantics as RuntimeSemantics | undefined;
    let correctionId: string | undefined;
    let artifactRef: string;
    let artifactDigest: string;
    let clinical: SignalOrCorrectionClinical;
    if (runtimeSemantics?.evidence !== undefined) {
      const evidence = runtimeSemantics.evidence;
      const correctionClinical = runtimeSemantics.clinical as ClinicalCorrection | undefined;
      if (!projectId || !correctionClinical?.roleId || !evidence.correctionId ||
          !evidence.artifactRef || !evidence.artifactDigest ||
          !/^[a-f0-9]{64}$/.test(evidence.artifactDigest)) throw new Error();
      correctionId = evidence.correctionId;
      artifactRef = evidence.artifactRef;
      artifactDigest = evidence.artifactDigest;
      clinical = correctionClinical;
    } else {
      if (!projectId || !runtimeSemantics) throw new Error();
      const signal = readSignalClinical(runtimeSemantics, parsedSourceEvent);
      clinical = signal;
      artifactRef = signal.artifactRef;
      artifactDigest = signal.artifactDigest;
    }
    if (!projectId) throw new Error();
    const roleId = clinical.roleId;
    const ids: {
      actorId: string; orgId: string; region: string; projectId: string; pluginId: string; runId: string;
      correctionId?: string; roleId: string;
    } = {
      actorId, orgId, region, projectId, pluginId, runId,
      ...(correctionId !== undefined ? { correctionId } : {}),
      roleId,
    };
    for (const value of Object.values(ids)) if (value !== undefined) identifier(value);
    const input = Object.freeze({ ...ids, scenario: clinical.scenario,
      ...(clinical.roleVersion !== undefined ? { roleVersion: clinical.roleVersion } : {}),
      artifactRef, artifactDigest, clinical: Object.freeze(clinical) as ClinicalCorrection });
    if (scope && scope(input) !== true) throw new Error();
    const proof = authority(input);
    if (proof instanceof Promise) {
      void proof.catch(() => undefined);
      throw new Error();
    }
    const { source: directory, capturedAt, expiresAt } = proof;
    const now = Date.now();
    if (typeof directory !== 'string' || !directory.trim() || directory.length > 256 ||
        typeof capturedAt !== 'string' || typeof expiresAt !== 'string' ||
        !(Date.parse(capturedAt) <= now && now < Date.parse(expiresAt))) throw new Error();
    // 场景与岗位版本随复核证据留痕，验收按个案来源核对（见 hasClinicalReview）。
    return { roleId, scenario: clinical.scenario,
      ...(clinical.roleVersion !== undefined ? { roleVersion: clinical.roleVersion } : {}),
      sourceBinding, sourceDigest: digest(source.sourceEvent),
      contentDigest: record.contentDigest, source: directory, capturedAt, expiresAt };
  } catch (error) {
    if (error instanceof Error && error.message === 'KNOWLEDGE_REVIEW_SOURCE_BINDING_MISMATCH') throw error;
    throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
  }
}

/** 同次命中内核：布尔判定 hasClinicalReview 的辅助函数。逐页找到第一条满足全部核对条件的
 *  KNOWLEDGE_REVIEW_ACCEPTED 签署时原样返回该事件与签署人（激活证据读取端据此取真实激活
 *  时刻，同一次迭代命中，不重复查询）；无命中返回 undefined。核对条件与短路顺序与既有
 *  布尔判定逐字一致，布尔 API 语义由本函数唯一决定。 */
export function findClinicalReviewAcceptance(
  store: KnowledgeStore, record: KnowledgeRecord, source: LearningCaseRecord | undefined, reviewerId?: string,
): { event: ReturnType<KnowledgeStore['recentEvents']>[number]; acceptedBy: string } | undefined {
  const semantics = source?.sourceEvent?.semantics as RuntimeSemantics | undefined;
  const clinical = semantics?.clinical;
  const artifactRef = semantics?.evidence?.artifactRef ?? clinical?.artifactRef;
  if (!source?.proposal || source.status !== 'PROPOSED' || source.proposal.revision !== record.revision ||
      source.proposal.sourceCaseId !== source.caseId || source.proposal.knowledgeId !== record.knowledgeId ||
      !clinical?.roleId || !artifactRef ||
      source.pluginId !== record.pluginId || source.orgId !== record.orgId || source.region !== record.region) return undefined;
  const { orgId, region } = source;
  const sourceBinding = binding(record, source);
  for (let offset = 0; ; offset += 200) {
    const page = store.recentEvents(record.knowledgeId, offset, 200, { orgId, region });
    for (const event of page) {
      if (event.revision !== record.revision || event.operation !== 'KNOWLEDGE_REVIEW_ACCEPTED') continue;
      const { acceptedBy, acceptedByKind, clinicalReview: proof, receiptDigests } = (event.details ?? {}) as {
        acceptedBy?: string; acceptedByKind?: string; clinicalReview?: ReturnType<typeof requireClinicalReviewer>;
        receiptDigests?: string[];
      };
      if (acceptedByKind === 'operator' && acceptedBy && acceptedBy !== source.proposal.proposedBy &&
          (reviewerId === undefined || reviewerId === acceptedBy) &&
          proof?.sourceBinding === sourceBinding && proof.contentDigest === record.contentDigest &&
          proof.sourceDigest === digest(source.sourceEvent) && proof.roleId === clinical.roleId &&
          // 岗位维度核对：新回执必须同场景；旧回执（无 scenario）保持既有兼容行为；个案带 roleVersion 时必须一致。
          (proof.scenario === undefined || proof.scenario === clinical.scenario) &&
          (clinical.roleVersion === undefined || proof.roleVersion === clinical.roleVersion) &&
          Array.isArray(receiptDigests) && receiptDigests.length === 1 && /^[a-f0-9]{64}$/.test(receiptDigests[0]))
        return { event, acceptedBy };
    }
    if (page.length < 200) return undefined;
  }
}

/** 旧版 ACTIVE 不能替代独立复核。按租户逐页找本修订的签署，外部归纳账也必须指向同一人。 */
export function hasClinicalReview(
  store: KnowledgeStore, record: KnowledgeRecord, source: LearningCaseRecord | undefined, reviewerId?: string,
): boolean {
  return findClinicalReviewAcceptance(store, record, source, reviewerId) !== undefined;
}
