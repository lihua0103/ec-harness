/** EL-10 候选模式绑定：显式完整 ExperiencePattern v1 随真实候选同事务落库、按授权同修订读取。
 *
 *  - 封闭校验单点走 pattern-v1.parseExperiencePatternV1：未知键/未知版本/缺条件证据反例失效条件一律拒绝，
 *    不补任何默认字段、不接受非 CANDIDATE 状态；
 *  - 写入受 EXPERIENCE_PATTERN_V1 开关（默认关）控制：关态停写新模式，历史无模式候选照常兼容（读取时不暴露，
 *    因而不得用于激活）；
 *  - 同租户绑定：pattern.scope.orgId/regionId/projectId 必须等于服务端受信上下文租户与可信项目（缺失/空值
 *    失败关闭，绝不回退空租户命名空间）；候选 knowledgeId+revision 由存储 insert 同事务分配（不采信请求自报、
 *    不按全局同名 id 或列表首条猜）；
 *  - 真实同题独立双证据：pattern.evidenceRefs 至少两条且 evidenceId/摘要互不重复；每条必须命中本库已落账的
 *    DecisionEvidence（EL-09）：ACTIVE、ADOPTED、未撤回、projectId 与 pattern.scope.projectId 一致、
 *    scenarioId 与 pattern.scope.sceneId 同题（"同题"）；其摘要必须等于该不可变记录内容指纹
 *    （contentFingerprint → sha256）；其 knowledgeRef 必须按精确 entryId+revision+同租户命中真实知识修订且
 *    摘要/范围一致，并仍是本租户当前有效修订（错修订/失效拒绝）；空租户旧行不再参与回退；
 *  - 真实同租户个案：pattern.sourceCaseIds 逐件核为同租户/同项目（及同插件）的真实个案，不认自造编号。 */
import { createHash } from 'node:crypto';
import {
  PATTERN_SCHEMA_INVALID,
  experiencePatternV1Enabled,
  isEligibleForValidation,
  parseExperiencePatternV1,
  type ExperiencePatternV1,
} from './pattern-v1.js';
import type { DecisionEvidence } from '../feedback/decision-evidence-v1.js';

export const EXPERIENCE_PATTERN_V1_DISABLED = 'EXPERIENCE_PATTERN_V1_DISABLED';
export const CANDIDATE_PATTERN_SCOPE_MISMATCH = 'CANDIDATE_PATTERN_SCOPE_MISMATCH';
export const CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED = 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED';
export const CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED = 'CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED';
export const CANDIDATE_PATTERN_CASE_UNVERIFIED = 'CANDIDATE_PATTERN_CASE_UNVERIFIED';
export const CANDIDATE_PATTERN_STORE_UNAVAILABLE = 'CANDIDATE_PATTERN_STORE_UNAVAILABLE';

export interface CandidatePatternTenant {
  orgId: string;
  region: string;
  projectId: string;
  pluginId?: string;
}

export interface CandidatePatternCaseRecord {
  caseId: string;
  orgId: string;
  region: string;
  pluginId?: string;
  projectId?: string;
}

export interface CandidatePatternKnowledgeRecord {
  revision?: number;
  contentDigest?: string;
  scope?: string;
}

export interface CandidatePatternEvidenceStore {
  decisionEvidenceGet?(evidenceId: string): unknown;
  decisionEvidenceRetracted?(evidenceId: string): boolean;
  get?(id: string, revision?: number, tenant?: { orgId?: string; region?: string }): CandidatePatternKnowledgeRecord | undefined;
  learningCaseGet?(caseId: string): CandidatePatternCaseRecord | undefined;
}

/** CR-T3-02：递归稳定规范化（供 Node 端公开复算）：对象键按字典序排序、数组保持原顺序、
 *  仅排除顶层 evidenceId（保留其余业务字段）；对象 undefined 属性省略、数组 undefined 项按 JSON 写 null。
 *  不依赖插入键序/库行重建顺序，不改 EL-09 旧决策幂等协议（contentFingerprint 保持原样）。 */
export function canonicalEvidenceContent(record: unknown): string {
  const normalize = (value: unknown, root: boolean): unknown => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
      return value;
    }
    if (Array.isArray(value)) return value.map((item) => normalize(item === undefined ? null : item, false));
    if (typeof value === 'object') {
      const source = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) {
        if (root && key === 'evidenceId') continue;
        const item = source[key];
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
        out[key] = normalize(item, false);
      }
      return out;
    }
    throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
  };
  return JSON.stringify(normalize(record, true));
}

/** 不可变 DecisionEvidence 内容摘要：对稳定规范化内容取 sha256 十六进制；
 *  模式 evidenceRef.digest 必须逐条等于该值，请求自造/改写摘要一律拒绝。 */
export function candidateEvidenceDigest(record: unknown): string {
  return createHash('sha256').update(canonicalEvidenceContent(record)).digest('hex');
}

/** 封闭结构校验（读写共用）：完整 v1 + CANDIDATE 状态，不补默认字段。 */
export function parseCandidatePattern(value: unknown): ExperiencePatternV1 {
  const parsed = parseExperiencePatternV1(value);
  const eligibility = isEligibleForValidation(parsed);
  if (!eligibility.eligible) throw new Error(PATTERN_SCHEMA_INVALID);
  return parsed;
}

/** 写入校验：先过开关（默认关 → 停写新模式），再过封闭结构校验（含失效/过期）。 */
export function parseCandidatePatternForWrite(
  value: unknown,
  env: Record<string, string | undefined> = process.env,
): ExperiencePatternV1 {
  if (!experiencePatternV1Enabled(env)) throw new Error(EXPERIENCE_PATTERN_V1_DISABLED);
  const parsed = parseCandidatePattern(value);
  if (!isEligibleForValidation(parsed, new Date()).eligible) throw new Error(PATTERN_SCHEMA_INVALID);
  return parsed;
}

/** 校验租户与证据/个案绑定；任何不确定/缺端口/缺可信项目一律失败关闭（不静默放行、不回退空租户）。 */
export function bindCandidatePatternEvidence(
  store: CandidatePatternEvidenceStore,
  pattern: ExperiencePatternV1,
  tenant: CandidatePatternTenant,
): void {
  if (typeof tenant.orgId !== 'string' || tenant.orgId.trim() === ''
    || typeof tenant.region !== 'string' || tenant.region.trim() === '') {
    throw new Error(CANDIDATE_PATTERN_SCOPE_MISMATCH);
  }
  if (typeof tenant.projectId !== 'string' || tenant.projectId.trim() === '') {
    throw new Error(CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED);
  }
  if (pattern.scope.orgId !== tenant.orgId || pattern.scope.regionId !== tenant.region
    || pattern.scope.projectId !== tenant.projectId) {
    throw new Error(CANDIDATE_PATTERN_SCOPE_MISMATCH);
  }
  if (typeof store.decisionEvidenceGet !== 'function' || typeof store.decisionEvidenceRetracted !== 'function'
    || typeof store.get !== 'function' || typeof store.learningCaseGet !== 'function') {
    throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
  }
  // 真实同题独立双证据：至少两条、摘要互不重复（同证据重复引用拒绝）。
  if (pattern.evidenceRefs.length < 2) throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
  const exact = { orgId: tenant.orgId, region: tenant.region };
  const seenDigests = new Set<string>();
  for (const ref of pattern.evidenceRefs) {
    if (seenDigests.has(ref.digest)) throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
    seenDigests.add(ref.digest);
    const raw = store.decisionEvidenceGet(ref.evidenceId) as DecisionEvidence | undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
    if (raw.evidenceId !== ref.evidenceId || raw.state !== 'ACTIVE' || raw.decision !== 'ADOPTED'
      || raw.projectId !== pattern.scope.projectId || raw.scenarioId !== pattern.scope.sceneId
      || store.decisionEvidenceRetracted(ref.evidenceId)) {
      throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
    }
    let actualDigest: string;
    try {
      actualDigest = candidateEvidenceDigest(raw);
    } catch {
      throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
    }
    if (actualDigest !== ref.digest) throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
    const knowledgeRef = raw.knowledgeRef;
    if (!knowledgeRef || typeof knowledgeRef !== 'object' || Array.isArray(knowledgeRef)
      || typeof knowledgeRef.entryId !== 'string' || !knowledgeRef.entryId
      || !Number.isSafeInteger(knowledgeRef.revision) || knowledgeRef.revision < 1
      || typeof knowledgeRef.contentDigest !== 'string' || typeof knowledgeRef.scope !== 'string') {
      throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
    }
    // 精确同租户（禁空租户回退）：仅按受信 org+region 命中真实知识修订，不兼容 {'',''} 旧命名空间、不取列表首条。
    const record = store.get(knowledgeRef.entryId, knowledgeRef.revision, exact);
    if (!record || record.revision !== knowledgeRef.revision
      || typeof record.contentDigest !== 'string'
      || record.contentDigest.toLowerCase() !== knowledgeRef.contentDigest.toLowerCase()
      || record.scope !== knowledgeRef.scope) {
      throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
    }
    // 错修订/失效：引用的修订必须仍是本租户当前有效修订，旧修订冒充当前一律拒绝。
    const latest = store.get(knowledgeRef.entryId, undefined, exact);
    if (!latest || latest.revision !== knowledgeRef.revision || typeof latest.contentDigest !== 'string'
      || latest.contentDigest.toLowerCase() !== knowledgeRef.contentDigest.toLowerCase()
      || latest.scope !== knowledgeRef.scope) {
      throw new Error(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
    }
  }
  // 来源个案逐件核：真实存在且与模式同租户/同项目（受信插件存在时还需同插件），不认请求自造 caseId。
  for (const caseId of pattern.sourceCaseIds) {
    const record = store.learningCaseGet(caseId);
    if (!record || record.caseId !== caseId || record.orgId !== tenant.orgId || record.region !== tenant.region
      || record.projectId !== tenant.projectId
      || (tenant.pluginId !== undefined && record.pluginId !== tenant.pluginId)) {
      throw new Error(CANDIDATE_PATTERN_CASE_UNVERIFIED);
    }
  }
}
