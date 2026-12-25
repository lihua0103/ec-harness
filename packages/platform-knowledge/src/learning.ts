/** L3 复盘与发布：LearningCase（个案台账）与 KnowledgeRelease（不可变发布清单）的数据合同。
 *  个案沿用投影去重（(eventId, contributor, projectionVersion)），单事件可按 hypothesisKey 分多个假设；
 *  “未能判断（PENDING）”与“无需复用（NO_REUSABLE）”都是有效结局。
 *  发布清单不可变（manifest 内容寻址），当前指针按 (pluginId, org, region) 做 expectedVersion 原子切换；
 *  撤回走台账，撤回条目不得复活。 */
import { identifier } from './schema.js';
import { parseClinicalCorrection, type ClinicalCorrection } from './learning/clinical-correction.js';
export * from './learning/clinical-correction.js';
import type { HygieneHits } from './hygiene.js';
import type { KnowledgeForm } from './consumption/form-promotion.js';

export type LearningCaseStatus = 'PENDING' | 'NO_REUSABLE' | 'PROPOSED' | 'CONFLICT';

/** WP-B：correction / review.commented 信号的受控语义段（与控制面事件合同同界：
 *  note ≤2000 且 trim 非空；evidence.runId 必须与来源事件顶层 runId 一致）。 */
export interface LearningCaseEventSemantics {
  note: string;
  /** 结构化纠正只保留受控理由码与元数据。完整备注保留在控制面。 */
  clinical?: ClinicalCorrection;
  evidence: {
    runId: string;
    correctionId?: string;
    reviewId?: string;
    artifactDigest?: string;
    artifactRef?: string;
    inputDigest?: string;
  };
}

/** 个案来源事件：与投影台账同一套标识（真实事件，不由模型自报）。 */
export interface LearningCaseSourceEvent {
  eventId: string;
  contributor: string;
  projectionVersion: string;
  kind: 'run.failed' | 'run.unknown' | 'program.revised' | 'qc.completed' | 'business.clarified'
    | 'run.succeeded' | 'decision.approved' | 'revision.manual_edited' | 'review.commented';
  runId: string;
  inputDigest?: string;
  /** 制品摘要（控制面事件有则随行；历史来源无此键，行为不变）。 */
  artifactDigest?: string;
  /** WP-B：payload 契约版本（v2 起允许 semantics 段）；缺省视为 v1 旧形状。 */
  payloadVersion?: number;
  /** WP-B：受控语义段；不参与开案幂等键，仅随个案留痕。 */
  semantics?: LearningCaseEventSemantics;
}

export interface LearningCaseProposal {
  knowledgeId: string;
  revision: number;
  proposedAt: string;
  proposedBy: string;
  /** U-05：来源个案标识（提案 JSON 内留痕，不新增 schema 列/版本）。 */
  sourceCaseId?: string;
  /** U-05：合成用例随提案持久化（审核面候选视图只读展示）。 */
  syntheticCases?: Array<{ input: string; expected: string }>;
  /** U-05：卫生命中类别计数（ALLOW 路径也保留；不含命中原文）。 */
  hygiene?: HygieneHits;
}

export interface LearningDisposition {
  expectedUpdatedAt: string;
  actorId: string;
  actorKind: string;
  reason?: string;
}

export interface LearningCaseRecord {
  caseId: string;
  /** '' = 未声明租户（本地部署）。 */
  orgId: string;
  region: string;
  pluginId: string;
  projectId?: string;
  sourceEvent: LearningCaseSourceEvent;
  hypothesisKey: string;
  category?: string;
  status: LearningCaseStatus;
  proposal?: LearningCaseProposal;
  createdAt: string;
  updatedAt: string;
}

/** WP-B：id/摘要形态（与控制面事件合同同界：非空、≤200、不含空白与路径分隔符）。 */
const boundedReference = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\s\\/]/.test(value);

/** 控制面标识形态（与 schema.identifier 同界：≤160、无空白）。 */
const identifierReference = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 160 && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value);

/** 学习信号临床语义（v22）：岗位维度 + 产物引用/摘要 + 来源事件摘要（kind/runId）。
 *  与结构化纠正的 ClinicalCorrection 段区分：后者含完整受控位置与前后动作。 */
export interface LearningSignalClinicalSummary {
  readonly kind: LearningCaseSourceEvent['kind'];
  readonly runId: string;
  readonly eventId?: string;
  readonly contributor?: string;
  readonly projectionVersion?: string;
  readonly inputDigest?: string;
  readonly artifactDigest?: string;
}

export interface LearningSignalClinicalSemantics {
  readonly roleId: string;
  readonly scenario?: string;
  readonly roleVersion?: string;
  readonly artifactRef: string;
  readonly artifactDigest: string;
  readonly clinical: LearningSignalClinicalSummary;
}

const SOURCE_EVENT_KINDS = [
  'run.failed', 'run.unknown', 'program.revised', 'qc.completed', 'business.clarified', 'run.succeeded',
  'decision.approved', 'revision.manual_edited', 'review.commented',
] as const;
const SIGNAL_CLINICAL_KEYS = new Set(['roleId', 'scenario', 'roleVersion', 'artifactRef', 'artifactDigest', 'clinical']);
const SIGNAL_SUMMARY_KEYS = new Set(['kind', 'runId', 'eventId', 'contributor', 'projectionVersion', 'inputDigest', 'artifactDigest']);

function isSignalClinicalSemantics(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== 'clinical') return false;
  const clinical = (value as Record<string, unknown>).clinical;
  return Boolean(clinical) && typeof clinical === 'object' && !Array.isArray(clinical);
}

/** 来源事件摘要规范化：至少要求 kind 与 runId 且与顶层一致，其余可选标识/摘要逐项验形。 */
function normalizeSignalSummary(value: unknown, event: Record<string, unknown>): LearningSignalClinicalSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  const summary = value as Record<string, unknown>;
  if (Object.keys(summary).some((key) => !SIGNAL_SUMMARY_KEYS.has(key))) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  if (typeof summary.kind !== 'string' || !(SOURCE_EVENT_KINDS as readonly string[]).includes(summary.kind) ||
      summary.kind !== event.kind) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  if (!boundedReference(summary.runId) || summary.runId !== event.runId) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  for (const key of ['eventId', 'contributor', 'projectionVersion'] as const) {
    if (summary[key] !== undefined && !identifierReference(summary[key])) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  }
  for (const key of ['inputDigest', 'artifactDigest'] as const) {
    if (summary[key] !== undefined && !/^[a-f0-9]{64}$/.test(String(summary[key]))) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  }
  return Object.freeze({
    kind: summary.kind as LearningCaseSourceEvent['kind'],
    runId: summary.runId,
    ...(summary.eventId !== undefined ? { eventId: summary.eventId as string } : {}),
    ...(summary.contributor !== undefined ? { contributor: summary.contributor as string } : {}),
    ...(summary.projectionVersion !== undefined ? { projectionVersion: summary.projectionVersion as string } : {}),
    ...(summary.inputDigest !== undefined ? { inputDigest: summary.inputDigest as string } : {}),
    ...(summary.artifactDigest !== undefined ? { artifactDigest: summary.artifactDigest as string } : {}),
  });
}

/** 学习信号临床语义段：形状封闭（roleId/artifactRef/artifactDigest/摘要必填，scenario/roleVersion 可选），
 *  规范化后冻结返回；与旧结构化纠正段分开解析，互不改变既有校验。 */
function parseSignalClinicalSemantics(value: unknown, event: Record<string, unknown>): LearningCaseEventSemantics {
  const semantics = value as Record<string, unknown>;
  const fields = semantics.clinical as Record<string, unknown>;
  if (Object.keys(fields).some((key) => !SIGNAL_CLINICAL_KEYS.has(key))) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  if (!boundedReference(fields.roleId)) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  if (typeof fields.artifactRef !== 'string' || !/^[a-f0-9]{64}$/.test(fields.artifactRef) ||
      !boundedReference(fields.artifactDigest)) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  if (fields.scenario !== undefined && !boundedReference(fields.scenario)) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  if (fields.roleVersion !== undefined && !boundedReference(fields.roleVersion)) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  const clinical = Object.freeze({
    roleId: fields.roleId,
    ...(fields.scenario !== undefined ? { scenario: fields.scenario } : {}),
    ...(fields.roleVersion !== undefined ? { roleVersion: fields.roleVersion } : {}),
    artifactRef: fields.artifactRef,
    artifactDigest: fields.artifactDigest,
    clinical: normalizeSignalSummary(fields.clinical, event),
  });
  return Object.freeze({ clinical }) as unknown as LearningCaseEventSemantics;
}

/** WP-B：semantics 段界校验（note ≤2000 且 trim 非空；evidence.runId 必须与来源事件顶层 runId
 *  一致，引用键全部是 id/摘要形态）。不符即按既有来源事件错误码拒绝。 */
function validSemantics(semantics: unknown, topRunId: string): semantics is LearningCaseEventSemantics {
  if (!semantics || typeof semantics !== 'object' || Array.isArray(semantics)) return false;
  const value = semantics as Record<string, unknown>;
  if (Object.keys(value).some((key) => key !== 'note' && key !== 'evidence' && key !== 'clinical')) return false;
  if (typeof value.note !== 'string' || value.note.length > 2000 || value.note.trim() === '') return false;
  const evidence = value.evidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return false;
  const record = evidence as Record<string, unknown>;
  if (record.artifactRef !== undefined && (value.clinical === undefined || !record.artifactDigest ||
      typeof record.artifactRef !== 'string' || !/^[a-f0-9]{64}$/.test(record.artifactRef))) return false;
  if (
    Object.keys(record).some(
      (key) => key !== 'runId' && !['correctionId', 'reviewId', 'artifactDigest', 'artifactRef', 'inputDigest'].includes(key),
    )
  )
    return false;
  if (!boundedReference(record.runId) || record.runId !== topRunId) return false;
  if (
    ['correctionId', 'reviewId', 'artifactDigest', 'artifactRef', 'inputDigest'].some(
      (key) => record[key] !== undefined && !boundedReference(record[key]),
    )
  )
    return false;
  return true;
}

export function parseLearningCaseSourceEvent(value: unknown, pluginId?: string): LearningCaseSourceEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  const event = value as Record<string, unknown>;
  if (
    typeof event.eventId !== 'string' ||
    typeof event.contributor !== 'string' ||
    typeof event.projectionVersion !== 'string' ||
    typeof event.runId !== 'string' ||
    !(SOURCE_EVENT_KINDS as readonly string[]).includes(String(event.kind))
  )
    throw new Error('LEARNING_CASE_SOURCE_INVALID');
  identifier(event.eventId);
  identifier(event.contributor);
  identifier(event.projectionVersion);
  if (event.runId.length > 160) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  if (event.inputDigest !== undefined && !/^[a-f0-9]{64}$/.test(String(event.inputDigest)))
    throw new Error('LEARNING_CASE_SOURCE_INVALID');
  // WP-B：扩展形状（artifactDigest / payloadVersion / semantics）有则校验界并随行；
  // 旧形状（无这些键）行为完全不变。semantics 不参与开案幂等键。
  if (event.artifactDigest !== undefined && !boundedReference(event.artifactDigest))
    throw new Error('LEARNING_CASE_SOURCE_INVALID');
  if (event.payloadVersion !== undefined && event.payloadVersion !== 2) throw new Error('LEARNING_CASE_SOURCE_INVALID');
  let semantics: LearningCaseEventSemantics | undefined;
  if (event.semantics !== undefined) {
    if (isSignalClinicalSemantics(event.semantics)) {
      semantics = parseSignalClinicalSemantics(event.semantics, event);
    } else {
      if (!validSemantics(event.semantics, event.runId)) throw new Error('LEARNING_CASE_SOURCE_INVALID');
      semantics = event.semantics;
      if ('clinical' in semantics) {
        const evidence = semantics.evidence;
        if (event.payloadVersion !== 2 || event.kind !== 'revision.manual_edited' ||
          event.contributor !== 'platform-control' || event.projectionVersion !== 'l01-case/1' ||
          !boundedReference(evidence.correctionId) || evidence.reviewId !== undefined ||
          event.eventId !== `revision:${event.runId}:correction:${evidence.correctionId}` ||
          evidence.inputDigest !== event.inputDigest || evidence.artifactDigest !== event.artifactDigest)
          throw new Error('LEARNING_CASE_SOURCE_INVALID');
        let clinical: ClinicalCorrection;
        try {
          clinical = parseClinicalCorrection(semantics.clinical, pluginId);
        } catch {
          throw new Error('LEARNING_CASE_SOURCE_INVALID');
        }
        if (semantics.note !== clinical.reasonCode) throw new Error('LEARNING_CASE_SOURCE_INVALID');
        semantics = { note: clinical.reasonCode, evidence: { ...evidence }, clinical };
      }
    }
  }
  return {
    eventId: event.eventId,
    contributor: event.contributor,
    projectionVersion: event.projectionVersion,
    kind: event.kind as LearningCaseSourceEvent['kind'],
    runId: event.runId,
    ...(event.inputDigest !== undefined ? { inputDigest: String(event.inputDigest) } : {}),
    ...(event.artifactDigest !== undefined ? { artifactDigest: String(event.artifactDigest) } : {}),
    ...(event.payloadVersion !== undefined ? { payloadVersion: event.payloadVersion } : {}),
    ...(semantics !== undefined ? { semantics } : {}),
  };
}

export interface KnowledgeReleaseEntry {
  knowledgeId: string;
  revision: number;
  contentDigest: string;
  /** KNW-18：发布时记录的当前形态（清单摘要覆盖该字段，升级因此走同一 CAS 指针）。 */
  form?: KnowledgeForm;
}

export interface KnowledgeReleaseRecord {
  releaseId: string;
  pluginId: string;
  orgId: string;
  region: string;
  /** 获授权受众标识（如 org:demo / region:cn-north / plugin-users:<id>）；不是“全公司可见”。 */
  audience: string;
  entries: KnowledgeReleaseEntry[];
  /** 单读时从撤回台账投影。仅含本清单中的失效修订，不属于不可变清单或其摘要。 */
  withdrawnEntries?: Array<Pick<KnowledgeReleaseEntry, 'knowledgeId' | 'revision'>>;
  manifestDigest: string;
  evalReportRef?: string;
  approver: string;
  prevReleaseId?: string;
  state: 'CURRENT' | 'WITHDRAWN';
  /** H04-01/QA P0-4：发布阶段必须持久化（STAGED→SHADOW→CANARY→ACTIVE），
   *  否则阶段推进的 from 由调用方自报，可跳级。 */
  stage?: 'STAGED' | 'SHADOW' | 'CANARY' | 'ACTIVE';
  createdAt: string;
}

export interface KnowledgeReleasePointer {
  releaseId: string;
  version: number;
  manifestDigest: string;
}
