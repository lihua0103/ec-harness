/** 运行知识引用事实（控制面只读供数）：一条引用对应一条事实；locator 固定为
 *  knowledge:<knowledgeId>@<revision>。卡元数据切片与验证范围只在来源确有时给出——
 *  引用记录取不到对应知识修订时不猜，只保留引用自带字段。纯映射：不持 db、不做租户过滤。 */
import { digest, type KnowledgeRecord } from '../schema.js';
import type { CardMeta } from '../safety.js';
import type { CitationRecord } from '../store.js';

/** 引用来源侧事实：记录卡元数据切片 + 该修订有效通过回执的验证范围（找不到来源时不给）。 */
export interface CitationFactSource {
  cardMeta?: CardMeta | null;
  validationScope?: string;
  validationReceiptId?: string;
  lastValidationAttempt?: { id: string; scope: string; passed: boolean; at?: string };
}

/** 一条运行引用事实：引用自带字段恒在，来源侧字段可缺省。 */
export interface RunCitationFact {
  runId: string;
  snapshotDigest?: string;
  knowledgeId: string;
  revision: number;
  contentDigest: string;
  citedBy: string;
  citedAt: string;
  locator: string;
  scenarioFamily?: string;
  pageSet?: readonly string[];
  edcFamilies: readonly string[];
  conflictsWith: readonly string[];
  validationScope?: string;
  validationReceiptId?: string;
  lastValidationAttempt?: { id: string; scope: string; passed: boolean; at?: string };
}

/** 按 knowledgeId + revision 取引用来源事实；取不到（已撤销/越界修订）返回 undefined。 */
export type CitationFactRecordOf = (knowledgeId: string, revision: number, contentDigest: string) => CitationFactSource | undefined;

/** 引用台账 → 引用事实：一进一出，不改序、不去重（与 citationsForRun 的台账口径一致）。 */
export function runCitationFactsOf(
  citations: readonly CitationRecord[],
  recordOf: CitationFactRecordOf,
): RunCitationFact[] {
  return citations.map((citation) => {
    const source = recordOf(citation.knowledgeId, citation.revision, citation.contentDigest);
    const meta = source?.cardMeta;
    return {
      runId: citation.runId,
      snapshotDigest: citation.snapshotDigest,
      knowledgeId: citation.knowledgeId,
      revision: citation.revision,
      contentDigest: citation.contentDigest,
      citedBy: citation.citedBy,
      citedAt: citation.citedAt,
      locator: `knowledge:${citation.knowledgeId}@${citation.revision}`,
      ...(meta?.scenarioFamily !== undefined ? { scenarioFamily: meta.scenarioFamily } : {}),
      ...(meta?.appliesTo !== undefined ? { pageSet: [...meta.appliesTo.pageSet] } : {}),
      edcFamilies: meta?.appliesTo ? [...meta.appliesTo.edcFamilies] : [],
      conflictsWith: (meta?.conflictsWith ?? []).map((ref) => ref.knowledgeId),
      ...(source?.lastValidationAttempt ? { lastValidationAttempt: source.lastValidationAttempt } : {}),
      ...(source?.validationReceiptId ? { validationReceiptId: source.validationReceiptId } : {}),
      ...(source?.validationScope !== undefined ? { validationScope: source.validationScope } : {}),
    };
  });
}

export interface ValidationEvidence {
  id: string;
  digest: string;
  passed: boolean;
  scope: string;
  recordedAt?: string;
  expiresAt?: string;
  binding?: string;
  source?: string;
  receiptDigest?: string;
  requestId?: string;
  requestDigest?: string;
  executorId?: string;
  executionEpoch?: number;
  permissionId?: string;
  revalidationRequestId?: string;
  finishedAt?: string;
}

/** 证据归属由保存者用已校验修订生成。不得以知识 ID 和版本号代替租户隔离。 */
export function validationBinding(record: KnowledgeRecord): string {
  return digest({
    orgId: record.orgId ?? '', region: record.region ?? '', pluginId: record.pluginId ?? '',
    projectId: record.projectId ?? '', knowledgeId: record.knowledgeId,
    revision: record.revision, candidateDigest: record.contentDigest,
  });
}

export function belongsToRevision(row: ValidationEvidence, record: KnowledgeRecord): boolean {
  if (!row.id || row.digest !== record.contentDigest) return false;
  if (row.binding === undefined) return record.orgId === undefined && record.region === undefined && !record.projectId;
  return row.binding === validationBinding(record);
}

/** 旧回执无时间戳时按 ID 定序，置于有时间戳的回执之后；不可解析的日期不构成有效证据。 */
export function validationFacts(rows: ValidationEvidence[], contentDigest: string, now: number): CitationFactSource {
  const time = (row: ValidationEvidence) => row.recordedAt === undefined ? -Infinity : Date.parse(row.recordedAt);
  const ordered = rows.filter((row) => row.digest === contentDigest && row.id && time(row) <= now &&
    (row.finishedAt === undefined || Date.parse(row.finishedAt) <= now) &&
    (row.scope === 'CONTENT_CLAIMS' || row.scope === 'TOOL_REGRESSION_ONLY'))
    .sort((a, b) => time(b) - time(a) || (a.id > b.id ? -1 : a.id < b.id ? 1 : 0));
  const last = ordered[0];
  if (!last) return {};
  const valid = ordered.find((row) => row.passed === true && (row.expiresAt === undefined || Date.parse(row.expiresAt) > now));
  return {
    lastValidationAttempt: {
      id: last.id, scope: last.scope, passed: last.passed,
      ...(last.recordedAt !== undefined ? { at: last.recordedAt } : {}),
    },
    ...(valid ? { validationScope: valid.scope, validationReceiptId: valid.id } : {}),
  };
}
