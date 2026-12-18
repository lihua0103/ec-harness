/** ADR-0005 D2：学习个案事件体的封闭形态。
 *
 *  进入 `knowledge_capture_outbox`（经验侧持久化介质）之前就必须是这个形状：键集合 ⊆ 允许集、
 *  必填键在、值全部是无空白、无路径分隔、≤200 字符的 id/摘要形态字符串。正文、路径、工具输出、
 *  错误消息一律不许出现在事件体里；不符即拒绝（`KNOWLEDGE_CASE_PAYLOAD_INVALID`），不另存备用。
 *  控制面服务在入队前调用，store 在落库前再查一次（纵深防御）；泵投递时仍逐条复核。 */

import { parseClinicalCorrection, type ClinicalCorrection } from '@ec-clinical/platform-knowledge/learning';

export type KnowledgeCaseKind =
  | 'run.failed' | 'run.unknown' | 'qc.completed'
  | 'decision.approved' | 'revision.manual_edited' | 'review.commented' | 'run.succeeded';

/** WP-B：correction / review.commented 信号的受控语义段——note 是有界文本（≤2000、trim 非空），
 *  evidence 是不可变证据引用（身份与摘要，仍走 id/摘要形态）。终态 run 事件不带本段。 */
export interface KnowledgeCaseEventSemantics {
  note: string;
  /** 仅人工纠正。此时 note 固定为 reasonCode，真实备注留在控制面。 */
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

export interface KnowledgeCaseEvent {
  eventId: string;
  contributor: 'platform-control';
  projectionVersion: 'l01-case/1';
  kind: KnowledgeCaseKind;
  runId: string;
  pluginId: string;
  projectId?: string;
  inputDigest?: string;
  artifactDigest?: string;
  /** WP-B：payload 契约版本；v2 起允许携带 semantics 段。缺省视为 v1 旧形状（兼容存量）。 */
  payloadVersion?: 2;
  semantics?: KnowledgeCaseEventSemantics;
}

export const KNOWLEDGE_CASE_PAYLOAD_INVALID = 'KNOWLEDGE_CASE_PAYLOAD_INVALID';
export const KNOWLEDGE_CASE_NOTE_INVALID = 'KNOWLEDGE_CASE_NOTE_INVALID';
export const KNOWLEDGE_CASE_EVIDENCE_INVALID = 'KNOWLEDGE_CASE_EVIDENCE_INVALID';

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'eventId', 'contributor', 'projectionVersion', 'kind', 'runId', 'pluginId', 'projectId', 'inputDigest', 'artifactDigest',
  'payloadVersion', 'semantics',
]);
const REQUIRED_KEYS = ['eventId', 'contributor', 'projectionVersion', 'kind', 'runId', 'pluginId'] as const;
const KINDS: ReadonlySet<string> = new Set([
  'run.failed', 'run.unknown', 'qc.completed',
  'decision.approved', 'revision.manual_edited', 'review.commented', 'run.succeeded',
]);

/** 投影到知识事件合同的 kind：run.unknown 折叠为 run.failed（同一去重键与处置），
 *  其余各类（含 KNW-05 的 run.succeeded）原样透传，不猜测、不合并。 */
export function projectKnowledgeCaseKind(kind: KnowledgeCaseKind): KnowledgeCaseKind {
  return kind === 'run.unknown' ? 'run.failed' : kind;
}

/** id/摘要形态：非空、≤200、不含空白与路径分隔符。 */
const boundedIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\s\\/]/.test(value);

/** WP-B：semantics.evidence 的可选引用键（全部仍是 id/摘要形态）。 */
const EVIDENCE_KEYS = ['correctionId', 'reviewId', 'artifactDigest', 'artifactRef', 'inputDigest'] as const;

/** WP-B：semantics 段校验界——合法返回 undefined，不符返回具体错误码
 *  （note 界 → KNOWLEDGE_CASE_NOTE_INVALID；evidence 引用界/与顶层 runId 不一致 → KNOWLEDGE_CASE_EVIDENCE_INVALID；
 *  形状本身不符 → KNOWLEDGE_CASE_PAYLOAD_INVALID）。parse 与 assert 共用同一判定。 */
function semanticsViolation(semantics: unknown, topRunId: string): string | undefined {
  if (!semantics || typeof semantics !== 'object' || Array.isArray(semantics)) return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  const value = semantics as Record<string, unknown>;
  if (Object.keys(value).some((key) => key !== 'note' && key !== 'evidence' && key !== 'clinical')) return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  if (typeof value.note !== 'string' || value.note.length > 2000 || value.note.trim() === '') {
    return KNOWLEDGE_CASE_NOTE_INVALID;
  }
  const evidence = value.evidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return KNOWLEDGE_CASE_EVIDENCE_INVALID;
  const record = evidence as Record<string, unknown>;
  if (record.artifactRef !== undefined && (value.clinical === undefined || !record.artifactDigest ||
      typeof record.artifactRef !== 'string' || !/^[a-f0-9]{64}$/.test(record.artifactRef))) return KNOWLEDGE_CASE_EVIDENCE_INVALID;
  if (Object.keys(record).some((key) => key !== 'runId' && !EVIDENCE_KEYS.includes(key as typeof EVIDENCE_KEYS[number]))) {
    return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  }
  if (!boundedIdentifier(record.runId) || record.runId !== topRunId) return KNOWLEDGE_CASE_EVIDENCE_INVALID;
  if (EVIDENCE_KEYS.some((key) => record[key] !== undefined && !boundedIdentifier(record[key]))) {
    return KNOWLEDGE_CASE_EVIDENCE_INVALID;
  }
  return undefined;
}

/** 逐项校验：合法返回 undefined，不符返回首个错误码（parse 与 assert 共用同一判定，绝无分支漂移）。 */
function payloadViolation(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some((key) => !ALLOWED_KEYS.has(key))) return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  if (REQUIRED_KEYS.some((key) => value[key] === undefined)) return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  if (!boundedIdentifier(value.eventId) || !boundedIdentifier(value.runId) || !boundedIdentifier(value.pluginId)) {
    return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  }
  if (value.projectId !== undefined && !boundedIdentifier(value.projectId)) return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  if (value.inputDigest !== undefined && !boundedIdentifier(value.inputDigest)) return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  if (value.artifactDigest !== undefined && !boundedIdentifier(value.artifactDigest)) return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  if (value.contributor !== 'platform-control' || value.projectionVersion !== 'l01-case/1') return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  if (typeof value.kind !== 'string' || !KINDS.has(value.kind)) return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  if (value.payloadVersion !== undefined && value.payloadVersion !== 2) return KNOWLEDGE_CASE_PAYLOAD_INVALID;
  if (value.semantics !== undefined) {
    const invalid = semanticsViolation(value.semantics, value.runId);
    if (invalid) return invalid;
    const { clinical, evidence, note } = value.semantics as KnowledgeCaseEventSemantics;
    if (clinical !== undefined) {
      if (value.payloadVersion !== 2 || value.kind !== 'revision.manual_edited' || !value.projectId ||
          !evidence.correctionId || evidence.reviewId !== undefined ||
          value.eventId !== `revision:${value.runId}:correction:${evidence.correctionId}` ||
          evidence.inputDigest !== value.inputDigest || evidence.artifactDigest !== value.artifactDigest) {
        return KNOWLEDGE_CASE_EVIDENCE_INVALID;
      }
      try {
        if (parseClinicalCorrection(clinical, value.pluginId).reasonCode !== note) return KNOWLEDGE_CASE_NOTE_INVALID;
      } catch {
        return KNOWLEDGE_CASE_PAYLOAD_INVALID;
      }
    }
  }
  return undefined;
}

/** 严格解析：任何不符返回 undefined；调用方据此拒绝，不猜测、不补默认值。 */
export function parseKnowledgeCaseEvent(raw: unknown): KnowledgeCaseEvent | undefined {
  return payloadViolation(raw) === undefined ? (raw as unknown as KnowledgeCaseEvent) : undefined;
}

/** 不符即抛，且带具体错误码（note / evidence 各有专码）；入队与落库两处共用同一判定。 */
export function assertKnowledgeCaseEvent(raw: unknown): asserts raw is KnowledgeCaseEvent {
  const violation = payloadViolation(raw);
  if (violation !== undefined) throw new Error(violation);
}
