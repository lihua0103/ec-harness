/** EL-12 学习验收证据绑定：验收结论必须与正式评分 FinalReceipt、DecisionEvidence、
 *  ExperiencePattern v1 与纠错记录一致性绑定；任一项被拒绝、失败、PARTIAL、诊断态或 QC 未通过，
 *  不得通过降级路径进入候选或激活。按 ADR-0015：仅 LOW 风险且证据受信完整可进自动验证队列。
 *  AP12：证据指纹与同域判定只用平台知识包正式构建产物 lib/experience/pattern-public.js 公开导出，
 *  不在此复制影子算法；缺函数（旧 lib）明确拒绝。DecisionEvidence 与下一轮回执只经受信独立读端口
 *  读取，候选只给引用；普通 JSON 无法冒充端口。 */
import { codedError } from '../dvp-learning-round/errors.mjs';

export const RISK_LEVELS = ['LOW', 'MEDIUM', 'HIGH'];
export const PATTERN_STATES = ['CANDIDATE', 'ACTIVE', 'REVOKED', 'SUPERSEDED', 'CONFLICT'];

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;
const isSha256 = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const VERSION_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

const PATTERN_PUBLIC_URL = new URL('../../../packages/platform-knowledge/lib/experience/pattern-public.js', import.meta.url);

async function loadPatternPublic() {
  try {
    const mod = await import(PATTERN_PUBLIC_URL.href);
    if (typeof mod.candidateEvidenceDigest !== 'function'
      || typeof mod.canonicalEvidenceContent !== 'function'
      || typeof mod.samePatternDomain !== 'function'
      || typeof mod.parseExperiencePatternV1 !== 'function') return null;
    return mod;
  } catch {
    return null;
  }
}

const PATTERN_PUBLIC = await loadPatternPublic();

/** EL-10 证据内容摘要：直接调用权威构建产物公开导出；旧 lib 缺函数明确拒绝。 */
export function canonicalEvidenceContent(record) {
  if (PATTERN_PUBLIC === null) throw codedError('PATTERN_VALIDATOR_UNAVAILABLE', '官方 pattern-public 缺 canonicalEvidenceContent/旧版，拒绝复算影子');
  return PATTERN_PUBLIC.canonicalEvidenceContent(record);
}

export function candidateEvidenceDigest(record) {
  if (PATTERN_PUBLIC === null) throw codedError('PATTERN_VALIDATOR_UNAVAILABLE', '官方 pattern-public 缺 candidateEvidenceDigest/旧版，拒绝复算影子');
  return PATTERN_PUBLIC.candidateEvidenceDigest(record);
}

const DECISION_EVIDENCE_REQUIRED = [
  'schemaVersion', 'evidenceId', 'idempotencyKey', 'runId', 'projectId', 'scenarioId',
  'target', 'knowledgeRef', 'decision', 'reasonCode', 'rationale', 'nextRoundCheck',
  'usageEvents', 'observedAt', 'sourceEventId', 'state',
];
const DECISION_OBJECT_TYPES = ['artifact', 'field', 'rule', 'case'];
const DECISION_VALUES = ['ADOPTED', 'REJECTED', 'DEFERRED', 'NOT_USED'];
const DECISION_REASON_CODES = [
  'APPLICABLE', 'CONDITION_MISMATCH', 'PROJECT_SPECIFIC', 'OUT_OF_SCOPE',
  'WRONG_VERSION', 'CONFLICT', 'INSUFFICIENT_EVIDENCE', 'OTHER',
];
const DECISION_KNOWLEDGE_SCOPES = ['shared', 'plugin', 'project'];
const NEXT_ROUND_STATUSES = ['PENDING', 'PASSED', 'FAILED', 'NOT_RUN'];
const DECISION_STATES = ['ACTIVE', 'RETRACTED'];
const DECISION_USAGE_KINDS = ['RETRIEVED', 'USED'];

const token = (value) => typeof value === 'string' && TOKEN.test(value);
const exactKeys = (value, required, optional = []) => {
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(value);
  if (keys.some((key) => !allowed.has(key))) return false;
  return required.every((key) => Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined);
};

/** EL-09 封闭结构校验（对齐 decision-evidence-v1.ts:345-382 落账记录形状）：
 *  未知键/缺必填拒绝；roleId 是服务端 trustedRole 落账时赋的字段（:370），真记录必带且须为 token，
 *  不再把合法落账 roleId 误判为未知键。 */
function decisionEvidenceSchemaBlockers(evidence) {
  const blockers = [];
  if (!exactKeys(evidence, DECISION_EVIDENCE_REQUIRED, ['correctionId', 'roleId'])) {
    blockers.push('DECISION_EVIDENCE_SCHEMA_INVALID');
    return blockers;
  }
  if (evidence.schemaVersion !== 'decision-evidence/v1') blockers.push('DECISION_EVIDENCE_SCHEMA_INVALID');
  if (!token(evidence.evidenceId)) blockers.push('DECISION_EVIDENCE_ID_MISSING');
  if (!token(evidence.roleId)) blockers.push('DECISION_EVIDENCE_SCHEMA_INVALID');
  if (!token(evidence.idempotencyKey) || !token(evidence.runId) || !token(evidence.projectId)
    || !token(evidence.scenarioId) || !token(evidence.sourceEventId)) blockers.push('DECISION_EVIDENCE_SCHEMA_INVALID');
  const target = evidence.target;
  if (!isObject(target) || !exactKeys(target, ['objectType', 'businessObjectId', 'version', 'revision', 'sha256'],
    ['visitId', 'formId', 'fieldName'])
    || !DECISION_OBJECT_TYPES.includes(target.objectType)
    || !token(target.businessObjectId) || typeof target.version !== 'string' || !VERSION_TOKEN.test(target.version)
    || !Number.isSafeInteger(target.revision) || target.revision < 1
    || !isSha256(target.sha256)) {
    blockers.push('EVIDENCE_TARGET_VERSION_MISSING');
  }
  if (!isObject(target) || !isSha256(target.sha256)) blockers.push('EVIDENCE_TARGET_SHA_MISSING');
  const knowledgeRef = evidence.knowledgeRef;
  if (!isObject(knowledgeRef) || !exactKeys(knowledgeRef, ['entryId', 'revision', 'contentDigest', 'scope'])
    || !token(knowledgeRef.entryId) || !Number.isSafeInteger(knowledgeRef.revision) || knowledgeRef.revision < 1
    || !isSha256(knowledgeRef.contentDigest) || !DECISION_KNOWLEDGE_SCOPES.includes(knowledgeRef.scope)) {
    blockers.push('DECISION_EVIDENCE_SCHEMA_INVALID');
  }
  if (!DECISION_VALUES.includes(evidence.decision)) blockers.push('DECISION_INVALID');
  else if (evidence.decision === 'REJECTED') blockers.push('DECISION_REJECTED');
  else if (evidence.decision !== 'ADOPTED') blockers.push('DECISION_NOT_ADOPTED');
  if (!DECISION_REASON_CODES.includes(evidence.reasonCode)) blockers.push('DECISION_EVIDENCE_SCHEMA_INVALID');
  if (typeof evidence.rationale !== 'string' || !evidence.rationale.trim()) blockers.push('DECISION_EVIDENCE_SCHEMA_INVALID');
  const check = evidence.nextRoundCheck;
  if (!isObject(check) || !exactKeys(check, ['plannedRoundId', 'criterionId', 'status'])
    || !token(check.plannedRoundId) || !token(check.criterionId) || !NEXT_ROUND_STATUSES.includes(check.status)) {
    blockers.push('NEXT_ROUND_CHECK_MISSING');
  }
  // 注意：不再把 nextRoundCheck.status === 'PASSED' 当作次轮通过依据（同轮/自报无效），
  // 必须由受信读端返回的真实独立下一轮 IMPROVED 回执证明（见 bindTrustedPatternEvidence）。
  if (!Array.isArray(evidence.usageEvents) || evidence.usageEvents.length > 64
    || !evidence.usageEvents.every((event) => isObject(event)
      && exactKeys(event, ['kind', 'eventId', 'runId'])
      && DECISION_USAGE_KINDS.includes(event.kind) && token(event.eventId) && token(event.runId))) {
    blockers.push('DECISION_EVIDENCE_SCHEMA_INVALID');
  }
  if (typeof evidence.observedAt !== 'string' || evidence.observedAt.length > 40
    || !ISO_TIME.test(evidence.observedAt) || Number.isNaN(Date.parse(evidence.observedAt))) {
    blockers.push('DECISION_EVIDENCE_SCHEMA_INVALID');
  }
  if (!DECISION_STATES.includes(evidence.state)) blockers.push('DECISION_EVIDENCE_NOT_ACTIVE');
  else if (evidence.state !== 'ACTIVE') blockers.push('DECISION_EVIDENCE_NOT_ACTIVE');
  if (evidence.correctionId !== undefined && !token(evidence.correctionId)) blockers.push('DECISION_EVIDENCE_SCHEMA_INVALID');
  return blockers;
}

/** 逐项核对：回执、证据、模式、纠错四类证据齐全且均为成功态。证据必须来自受信来源并按 v1 封闭校验。 */
export function bindAcceptanceEvidence({ receipt, evidence, pattern, corrections = [] } = {}) {
  const blockers = [];
  if (!isObject(receipt)) blockers.push('RECEIPT_MISSING');
  else {
    if (receipt.schemaVersion !== 'final-receipt/v1') blockers.push('RECEIPT_SCHEMA_INVALID');
    if (receipt.state !== 'ACTIVE') blockers.push('RECEIPT_NOT_ACTIVE');
    if (receipt.terminalState !== 'COMPLETE') blockers.push('RECEIPT_TERMINAL_NOT_COMPLETE');
    if (receipt.receiptType !== 'final') blockers.push('RECEIPT_TYPE_NOT_FINAL');
    if (!nonEmpty(receipt.receiptId)) blockers.push('RECEIPT_ID_MISSING');
    if (receipt.eligibility?.state !== 'ELIGIBLE') blockers.push('ELIGIBILITY_NOT_ELIGIBLE');
    if (!isSha256(receipt.artifact?.sha256)) blockers.push('RECEIPT_ARTIFACT_SHA_MISSING');
  }
  if (!isObject(evidence)) blockers.push('DECISION_EVIDENCE_MISSING');
  else blockers.push(...decisionEvidenceSchemaBlockers(evidence));
  if (!isObject(pattern)) blockers.push('PATTERN_MISSING');
  else {
    if (pattern.schemaVersion !== 'experience-pattern/v1') blockers.push('PATTERN_SCHEMA_INVALID');
    if (!nonEmpty(pattern.patternId)) blockers.push('PATTERN_ID_MISSING');
    if (!RISK_LEVELS.includes(pattern.riskLevel)) blockers.push('PATTERN_RISK_INVALID');
    if (!PATTERN_STATES.includes(pattern.status)) blockers.push('PATTERN_STATE_INVALID');
    if (!isObject(pattern.scope) || !token(pattern.scope.sceneId) || !token(pattern.scope.projectId)) {
      blockers.push('PATTERN_SCHEMA_INVALID');
    }
    if (!Array.isArray(pattern.evidenceRefs) || pattern.evidenceRefs.length < 2) blockers.push('PATTERN_EVIDENCE_REFS_MISSING');
    else if (!pattern.evidenceRefs.every((ref) => isObject(ref) && token(ref.evidenceId) && isSha256(ref.digest))) {
      blockers.push('PATTERN_EVIDENCE_REFS_MISSING');
    }
    if (!Array.isArray(pattern.counterexamples) || pattern.counterexamples.length === 0) blockers.push('PATTERN_COUNTEREXAMPLES_MISSING');
    if (!Array.isArray(pattern.invalidWhen) || pattern.invalidWhen.length === 0) blockers.push('PATTERN_INVALID_WHEN_MISSING');
  }
  const normalizedCorrections = Array.isArray(corrections) ? corrections : [];
  for (const correction of normalizedCorrections) {
    if (!isObject(correction)) {
      blockers.push('CORRECTION_INVALID');
      continue;
    }
    if (correction.state !== 'CORRECTED') blockers.push('CORRECTION_NOT_CONFIRMED');
    if (!nonEmpty(correction.operator)) blockers.push('CORRECTION_OPERATOR_MISSING');
    if (correction.operatorKind !== undefined && correction.operatorKind !== null && correction.operatorKind !== 'operator') {
      blockers.push('CORRECTION_OPERATOR_INVALID');
    }
    if (correction.diagnostic === true || correction.terminalState === 'PARTIAL') blockers.push('CORRECTION_DIAGNOSTIC_ONLY');
  }
  return { ok: blockers.length === 0, blockers };
}

export const TRUSTED_PORT_METHODS = Object.freeze([
  'decisionEvidenceGet', 'decisionEvidenceRetracted', 'nextRoundReceiptsFor',
  'knowledgeRevisionGet', 'evidenceReceiptLinkGet',
]);

/** 受信独立读端口解析：只接受带真实方法的端口（普通 JSON/候选自报无方法→不可用），缺则明确 BLOCKED。 */
export function resolveTrustedEvidencePort({ trustedEvidencePort, formalInput } = {}) {
  return trustedEvidencePort ?? formalInput?.trustedEvidencePort ?? null;
}

export function trustedEvidencePortIssues(port) {
  if (!port || typeof port !== 'object' || Array.isArray(port)) return ['ACCEPTANCE_TRUSTED_PORT_UNAVAILABLE'];
  if (!TRUSTED_PORT_METHODS.every((method) => typeof port[method] === 'function')) {
    return ['ACCEPTANCE_TRUSTED_PORT_UNAVAILABLE'];
  }
  return [];
}

/** AP17f/KENG02：受信端口五方法统一同步返回边界：保留 this 调用；throw 与 thenable（含 rejected Promise）
 *  一律按端口错误返回（不采纳异步结果、不泄露原异常/拒绝原因，并挂空拒绝处理防 unhandled）。 */
function callTrustedPortSync(port, method, args) {
  let value;
  try {
    value = port[method](...args);
  } catch {
    return { ok: false };
  }
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    let then;
    try {
      then = value.then;
    } catch {
      return { ok: false };
    }
    if (typeof then === 'function') {
      try {
        then.call(value, () => {}, () => {});
      } catch {
        // thenable 自身抛错也按端口错误处理，不采纳异步结果
      }
      return { ok: false };
    }
  }
  return { ok: true, value };
}

const RECEIPT_REQUIRED = ['evidenceId', 'plannedRoundId', 'criterionId', 'outcome', 'receiptId', 'observedAt'];
const isTimestamp = (value) => typeof value === 'string' && value.length <= 40
  && ISO_TIME.test(value) && !Number.isNaN(Date.parse(value));

/** CR02/CR03/CR05：逐条 ref（≥2 独立、未撤回、当前有效修订、同域同题）经受信读端核真实落账记录、
 *  独立下一轮 IMPROVED 回执、正式回执关联记录；不采信候选自报或普通 JSON。 */
export function bindTrustedPatternEvidence({
  pattern,
  trustedPort,
  candidateKnowledgeId,
  candidateRevision,
  reviewRunId = null,
  currentRoundId = null,
  receiptId = null,
  registeredReceiptId = null,
  auditedRevision = null,
  auditedSha = null,
} = {}) {
  const blockers = [];
  const portIssues = trustedEvidencePortIssues(trustedPort);
  if (portIssues.length > 0) {
    return { ok: false, blockers: portIssues, primaryEvidence: null, primaryDigest: null, boundRefs: null };
  }
  const refs = Array.isArray(pattern?.evidenceRefs) ? pattern.evidenceRefs : [];
  if (refs.length < 2) blockers.push('PATTERN_EVIDENCE_REFS_MISSING');
  // CR01：独立下一轮必须用真实当前轮标识（不是 review runId）；缺真实轮次来源即拒。
  const hasRoundSource = typeof currentRoundId === 'string' && currentRoundId.length > 0
    && currentRoundId.trim() === currentRoundId;
  if (!hasRoundSource) blockers.push('NEXT_ROUND_ROUND_SOURCE_MISSING');
  if (typeof reviewRunId !== 'string' || !reviewRunId.trim()) blockers.push('DECISION_EVIDENCE_RUN_INVALID');
  const ids = new Set();
  const digests = new Set();
  for (const ref of refs) {
    const id = ref?.evidenceId;
    const digest = String(ref?.digest ?? '').toLowerCase();
    if (ids.has(id) || digests.has(digest)) blockers.push('PATTERN_EVIDENCE_REFS_DUPLICATE');
    ids.add(id);
    digests.add(digest);
  }
  const boundRefs = new Map();
  const seenNextReceiptIds = new Set();
  let primaryEvidence = null;
  let primaryDigest = null;
  for (const ref of refs) {
    if (!isObject(ref) || !token(ref.evidenceId) || !isSha256(ref.digest)) {
      blockers.push('PATTERN_EVIDENCE_REFS_MISSING');
      continue;
    }
    const recordCall = callTrustedPortSync(trustedPort, 'decisionEvidenceGet', [ref.evidenceId]);
    if (!recordCall.ok) {
      blockers.push('ACCEPTANCE_TRUSTED_PORT_ERROR');
      continue;
    }
    const record = recordCall.value;
    if (!isObject(record)) {
      blockers.push('DECISION_EVIDENCE_MISSING');
      continue;
    }
    const schemaBlockers = decisionEvidenceSchemaBlockers(record);
    if (schemaBlockers.length > 0) {
      blockers.push(...schemaBlockers);
      continue;
    }
    if (record.evidenceId !== ref.evidenceId) blockers.push('ACCEPTANCE_EVIDENCE_MISMATCH');
    // 运行与轮次分开比：决策 runId 对当前评审 runId；下一轮 plannedRoundId 对当前 roundId。
    if (typeof reviewRunId === 'string' && reviewRunId.trim() && record.runId !== reviewRunId) blockers.push('ACCEPTANCE_EVIDENCE_MISMATCH');
    if (record.projectId !== pattern?.scope?.projectId || record.scenarioId !== pattern?.scope?.sceneId) {
      blockers.push('ACCEPTANCE_EVIDENCE_MISMATCH');
    }
    // AP17f/KENG02：撤回查询只接受严格布尔：false 继续、true 原拒码、缺失/空/数字/其他及 thenable 一律端口错误。
    const retractedCall = callTrustedPortSync(trustedPort, 'decisionEvidenceRetracted', [ref.evidenceId]);
    if (!retractedCall.ok || typeof retractedCall.value !== 'boolean') {
      blockers.push('ACCEPTANCE_TRUSTED_PORT_ERROR');
      continue;
    }
    if (retractedCall.value === true) blockers.push('DECISION_EVIDENCE_RETRACTED');
    let actualDigest = null;
    try {
      actualDigest = candidateEvidenceDigest(record);
    } catch (error) {
      blockers.push(error?.code === 'PATTERN_VALIDATOR_UNAVAILABLE' ? 'PATTERN_VALIDATOR_UNAVAILABLE' : 'ACCEPTANCE_EVIDENCE_MISMATCH');
      continue;
    }
    if (String(ref.digest).toLowerCase() !== actualDigest.toLowerCase()) blockers.push('ACCEPTANCE_EVIDENCE_MISMATCH');
    boundRefs.set(ref.evidenceId, actualDigest);
    if (auditedRevision !== null && auditedRevision !== undefined && record.target.revision !== auditedRevision) {
      blockers.push('ACCEPTANCE_AUDITED_VERSION_MISMATCH');
    }
    if (auditedSha !== null && auditedSha !== undefined && String(record.target.sha256).toLowerCase() !== String(auditedSha).toLowerCase()) {
      blockers.push('ACCEPTANCE_DIGEST_MISMATCH');
    }
    // AP17P4：新候选可无 ID（candidateKnowledgeId 为 null），但每条决策仍按其自身
    // knowledgeRef.entryId 核当前 revision/contentDigest/scope；候选相等性（target 与
    // knowledgeRef 双层 ID、candidateRevision）仅在候选 ID 非空时生效，错误分类沿用原码。
    if (candidateKnowledgeId !== null && candidateKnowledgeId !== undefined) {
      if (record.target.businessObjectId !== candidateKnowledgeId || record.knowledgeRef.entryId !== candidateKnowledgeId) {
        blockers.push('ACCEPTANCE_EVIDENCE_MISMATCH');
      }
      if (candidateRevision !== null && candidateRevision !== undefined && record.knowledgeRef.revision !== candidateRevision) {
        blockers.push('ACCEPTANCE_EVIDENCE_MISMATCH');
      }
    }
    const currentCall = callTrustedPortSync(trustedPort, 'knowledgeRevisionGet', [record.knowledgeRef.entryId]);
    if (!currentCall.ok) {
      blockers.push('ACCEPTANCE_TRUSTED_PORT_ERROR');
      continue;
    }
    const current = currentCall.value;
    if (!isObject(current) || current.revision !== record.knowledgeRef.revision
      || typeof current.contentDigest !== 'string'
      || current.contentDigest.toLowerCase() !== record.knowledgeRef.contentDigest.toLowerCase()
      || current.scope !== record.knowledgeRef.scope) {
      blockers.push('DECISION_EVIDENCE_KNOWLEDGE_MISMATCH');
    }
    // CR03/AP17P2：真实独立下一轮 IMPROVED 回执——严格唯一六键、每决策仅允许绑定一条；
    // 缺失保留 MISSING；多条/混入/重复或跨证据复用次轮 ID 用 MISMATCH（不泄露原值）。
    const receiptsCall = callTrustedPortSync(trustedPort, 'nextRoundReceiptsFor', [ref.evidenceId]);
    if (!receiptsCall.ok) {
      blockers.push('ACCEPTANCE_TRUSTED_PORT_ERROR');
      continue;
    }
    const receipts = receiptsCall.value;
    if (!Array.isArray(receipts)) {
      blockers.push('ACCEPTANCE_TRUSTED_PORT_ERROR');
      continue;
    }
    if (receipts.length === 0) {
      blockers.push('NEXT_ROUND_RECEIPT_MISSING');
      continue;
    }
    if (receipts.length !== 1) {
      blockers.push('NEXT_ROUND_RECEIPT_MISMATCH');
      continue;
    }
    const nextReceipt = receipts[0];
    if (!isObject(nextReceipt) || !exactKeys(nextReceipt, RECEIPT_REQUIRED)
      || nextReceipt.evidenceId !== ref.evidenceId
      || !token(nextReceipt.receiptId) || !isTimestamp(nextReceipt.observedAt)) {
      blockers.push('NEXT_ROUND_RECEIPT_MISMATCH');
      continue;
    }
    if (seenNextReceiptIds.has(nextReceipt.receiptId)) blockers.push('NEXT_ROUND_RECEIPT_MISMATCH');
    seenNextReceiptIds.add(nextReceipt.receiptId);
    if (nextReceipt.plannedRoundId !== record.nextRoundCheck.plannedRoundId
      || nextReceipt.criterionId !== record.nextRoundCheck.criterionId) {
      blockers.push('NEXT_ROUND_RECEIPT_MISMATCH');
      continue;
    }
    if (!hasRoundSource) continue;
    if (nextReceipt.plannedRoundId === currentRoundId) {
      blockers.push('NEXT_ROUND_SAME_ROUND');
      continue;
    }
    if (Date.parse(nextReceipt.observedAt) < Date.parse(record.observedAt)) {
      blockers.push('NEXT_ROUND_RECEIPT_MISMATCH');
      continue;
    }
    if (nextReceipt.outcome !== 'IMPROVED') {
      blockers.push('NEXT_ROUND_NOT_IMPROVED');
      continue;
    }
    // CR05：正式回执绑定走 schema 外真实关联记录（单参独立读，不作 pattern/evidence 字段自证）。
    const linkCall = callTrustedPortSync(trustedPort, 'evidenceReceiptLinkGet', [ref.evidenceId]);
    if (!linkCall.ok) {
      blockers.push('ACCEPTANCE_TRUSTED_PORT_ERROR');
      continue;
    }
    const link = linkCall.value;
    if (!isObject(link) || link.evidenceId !== ref.evidenceId || !token(link.receiptId)) {
      blockers.push('ACCEPTANCE_RECEIPT_BINDING_MISSING');
    } else if (registeredReceiptId !== null && registeredReceiptId !== undefined
      && (link.receiptId !== registeredReceiptId || receiptId !== registeredReceiptId)) {
      blockers.push('ACCEPTANCE_RECEIPT_BINDING_MISMATCH');
    } else if (receiptId !== null && receiptId !== undefined && link.receiptId !== receiptId) {
      blockers.push('ACCEPTANCE_RECEIPT_BINDING_MISMATCH');
    } else if (nextReceipt.receiptId === link.receiptId
      || (receiptId !== null && receiptId !== undefined && nextReceipt.receiptId === receiptId)
      || (registeredReceiptId !== null && registeredReceiptId !== undefined && nextReceipt.receiptId === registeredReceiptId)) {
      // AP17P2：次轮 receiptId 不得与本次正式回执 ID 相同（严禁拿正式 ID 当次轮证明）。
      blockers.push('ACCEPTANCE_RECEIPT_BINDING_MISMATCH');
    }
    if (primaryEvidence === null) {
      primaryEvidence = record;
      primaryDigest = actualDigest;
    }
  }
  return {
    ok: blockers.length === 0,
    blockers: [...new Set(blockers)],
    primaryEvidence,
    primaryDigest,
    boundRefs,
  };
}

/** AP14/CR02：activePatterns 作用域形状校验（对齐 pattern-v1.ts PatternScope）：缺/非法 scope
 *  不能证明跨域，必须显式 blocker 拒绝，不得在冲突检查前被当作「非同域」跳过。 */
export function activePatternScopeValid(scope) {
  return isObject(scope)
    && token(scope.orgId) && token(scope.regionId) && token(scope.projectId)
    && typeof scope.shared === 'boolean' && token(scope.sceneId)
    && Array.isArray(scope.roleScope) && scope.roleScope.length > 0
    && scope.roleScope.every((role) => token(role));
}

const CONDITION_KEYS = ['edc', 'version', 'visit', 'form', 'field', 'rule'];
const sameTopic = (pattern, active) => {
  if (!isObject(pattern.scope) || !isObject(active.scope) || !isObject(pattern.condition) || !isObject(active.condition)) return false;
  if (pattern.scope.sceneId !== active.scope.sceneId) return false;
  const leftRoles = new Set(Array.isArray(pattern.scope.roleScope) ? pattern.scope.roleScope : []);
  if (!Array.isArray(active.scope.roleScope) || !active.scope.roleScope.some((role) => leftRoles.has(role))) return false;
  return CONDITION_KEYS.some((key) => pattern.condition[key] !== undefined
    && active.condition[key] !== undefined && pattern.condition[key] === active.condition[key]);
};

const conflictRefValid = (ref) => isObject(ref) && token(ref.patternId)
  && Number.isSafeInteger(ref.revision) && ref.revision >= 1;

/** AP17d/CR：activePatterns 项状态显式校验（authority-context/evidence-binder/verify-evidence 三入口共用）：
 *  仅接受自有 state 或 status 严格 === 'ACTIVE'；两者都出现须均为 ACTIVE；
 *  缺失/null/矛盾/未知/非 ACTIVE 一律判非法，绝不由调用方静默跳过或按 AUTO 放行。 */
export function activePatternStateValid(active) {
  if (!isObject(active)) return false;
  const hasOwnValue = (key) => Object.prototype.hasOwnProperty.call(active, key) && active[key] !== undefined;
  const hasState = hasOwnValue('state');
  const hasStatus = hasOwnValue('status');
  if (!hasState && !hasStatus) return false;
  if (hasState && active.state !== 'ACTIVE') return false;
  if (hasStatus && active.status !== 'ACTIVE') return false;
  return true;
}

/** AP17a/QA01 + AP17d/CR：ACTIVE 条目前置校验（routeActivation 与 verifyAcceptanceEvidence 共用）：
 *  scope/state/status/revision/conflictsWith 均须合法；即使跨域/同 id 同版/无候选也先校验，不得默认 [] 或静默跳过。 */
export function validateActivePatternEntry(active) {
  if (!isObject(active) || !activePatternScopeValid(active.scope)) {
    throw codedError('ACTIVE_PATTERN_SCOPE_INVALID', 'activePatterns 项缺/非法 scope，无法判定同域，拒绝路由');
  }
  if (!activePatternStateValid(active)) {
    throw codedError('ACTIVE_PATTERN_STATE_INVALID', 'activePatterns 项缺/非法/矛盾 state/status（仅接受严格 ACTIVE），不得静默跳过');
  }
  // AP16/CR01：ACTIVE 条目必须有准确 revision（不伪造、不因缺 revision 放宽匹配）。
  if (!Number.isSafeInteger(active.revision) || active.revision < 1) {
    throw codedError('ACTIVE_PATTERN_REVISION_INVALID', 'activePatterns 项缺/非法 revision，无法判定显式冲突，拒绝路由');
  }
  // 旧源缺/null/非数组冲突清单不得按 [] 放行；空数组合法。
  if (!Array.isArray(active.conflictsWith) || !active.conflictsWith.every(conflictRefValid)) {
    throw codedError('ACTIVE_PATTERN_CONFLICT_REF_INVALID', 'activePatterns 项缺/非法 conflictsWith 冲突清单（须为数组且每项含 patternId 与正整数 revision），不得默认为 []');
  }
  return active;
}

/** AP17c/QA02：activePatterns 容器校验（routeActivation 与 verifyAcceptanceEvidence 共用）：
 *  省略（undefined）仅保留原允许路径按 [] 处理；[] 有效；null/对象/字符串等非数组一律拒绝。 */
export function validateActivePatternsContainer(activePatterns) {
  if (activePatterns === undefined) return [];
  if (!Array.isArray(activePatterns)) {
    throw codedError('ACTIVE_PATTERN_CONTAINER_INVALID', 'activePatterns 容器非法（须为数组；仅缺省允许按空列表处理）');
  }
  return activePatterns;
}

/** AP16/CR01：候选侧冲突引用严格校验（候选口径不变：缺省视为空列表）；非法显式拒绝，不静默漏判。 */
const conflictRefsOf = (owner, code) => {
  if (owner.conflictsWith === undefined) return [];
  if (!Array.isArray(owner.conflictsWith) || !owner.conflictsWith.every(conflictRefValid)) {
    throw codedError(code, '冲突引用形状非法（须含 patternId 与正整数 revision），不得静默漏判');
  }
  return owner.conflictsWith;
};

/** 官方 pattern-v1.ts:353-357 双向显式冲突：候选侧或 ACTIVE 侧声明均命中，严格 patternId+revision。 */
const explicitConflict = (pattern, active) => pattern.conflictsWith
  .some((ref) => ref.patternId === active.patternId && ref.revision === active.revision)
  || active.conflictsWith.some((ref) => ref.patternId === pattern.patternId && ref.revision === pattern.revision);

/** 按 ADR-0015 决定自动验证/人工复核/冲突保留；不通过即拒绝，不得因候选「看起来合理」绕过证据。 */
export function routeActivation({ receipt, evidence, pattern, corrections = [], activePatterns = [] } = {}) {
  const bound = bindAcceptanceEvidence({ receipt, evidence, pattern, corrections });
  if (!bound.ok) {
    throw codedError('ACCEPTANCE_EVIDENCE_INCOMPLETE', `验收证据不齐备：${bound.blockers.join(',')}`);
  }
  if (pattern.status === 'ACTIVE' || pattern.status === 'REVOKED' || pattern.status === 'SUPERSEDED') {
    throw codedError('ACCEPTANCE_RECORD_IMMUTABLE', `旧状态 ${pattern.status} 不得被直接改写，须生成新记录`);
  }
  if (PATTERN_PUBLIC === null) throw codedError('PATTERN_VALIDATOR_UNAVAILABLE', '官方 pattern-public 缺 samePatternDomain/旧版，拒绝同域判定');
  const samePatternDomain = PATTERN_PUBLIC.samePatternDomain;
  if (!activePatternScopeValid(pattern?.scope)) {
    throw codedError('PATTERN_SCHEMA_INVALID', '候选模式 scope 缺失或非法，无法判定冲突域');
  }
  if (!Number.isSafeInteger(pattern?.revision) || pattern.revision < 1) {
    throw codedError('PATTERN_SCHEMA_INVALID', '候选模式缺合法 revision，无法判定显式冲突');
  }
  const candidatePattern = { ...pattern, conflictsWith: conflictRefsOf(pattern, 'PATTERN_SCHEMA_INVALID') };
  const actives = validateActivePatternsContainer(activePatterns);
  for (const active of actives) validateActivePatternEntry(active);
  const conflicts = actives.filter((active) => {
    // AP17d/CR：state/status 已在 validateActivePatternEntry 显式校验（缺失/null/矛盾/非 ACTIVE 直接拒绝），此处不再静默跳过。
    // CR03：按官方 pattern-public samePatternDomain 过滤，合法跨域条目不参与显式/同题冲突（pattern-v1.ts:372）。（作用域均已在上面校验）
    if (!samePatternDomain({ scope: candidatePattern.scope }, { scope: active.scope })) return false;
    // AP16/CR01：仅同 id 且同 revision 视为同一记录；同 id 异版不跳过，进入官方双向显式冲突/同题判定。
    if (active.patternId === candidatePattern.patternId && active.revision === candidatePattern.revision) return false;
    if (explicitConflict(candidatePattern, active)) return true;
    return sameTopic(candidatePattern, active);
  });
  if (conflicts.length > 0) {
    return {
      route: 'HOLD_CANDIDATE',
      event: 'KNOWLEDGE_CONFLICT_SUSPECTED',
      conflicts: conflicts.map((active) => active.patternId),
    };
  }
  if (pattern.riskLevel !== 'LOW') {
    return { route: 'MANUAL_REVIEW', event: 'AUTO_VALIDATION_WITHHELD_RISK', riskLevel: pattern.riskLevel };
  }
  // AP17g/KENG02：共享域候选（scope.shared===true）按官方 samePatternDomain（pattern-v1.ts:337-344）
  // 可与同组织/区域的他项目共享条目判定冲突，但服务激活上下文只查本项目（activation-context.ts:246-248），
  // 覆盖不足且不采信调用方自报完整；本来将 AUTO 时保守 HOLD_CANDIDATE，不返回他项目详情。
  if (pattern.scope.shared === true) {
    return {
      route: 'HOLD_CANDIDATE',
      event: 'SHARED_DOMAIN_COVERAGE_INCOMPLETE',
      reason: 'SHARED_DOMAIN_COVERAGE_INCOMPLETE',
    };
  }
  return { route: 'AUTO_VALIDATION', event: null };
}

/** 证据双绑核对：pattern.evidenceRefs 必须 ≥2 条独立（编号/摘要不重复），全部已由受信读端绑定摘要，
 *  且主证据编号+内容指纹与对应引用精确一致。 */
export function assertEvidenceBinding({ pattern, evidence, digest, boundRefs = null } = {}) {
  if (!isObject(pattern) || !isObject(evidence)) throw codedError('ACCEPTANCE_EVIDENCE_INCOMPLETE', '证据或模式缺失');
  const refs = Array.isArray(pattern.evidenceRefs) ? pattern.evidenceRefs : [];
  if (refs.length < 2) throw codedError('PATTERN_EVIDENCE_REFS_MISSING', '模式证据引用不足 2 条（须独立双证据）');
  const ids = new Set(refs.map((ref) => ref?.evidenceId));
  const digests = new Set(refs.map((ref) => String(ref?.digest ?? '').toLowerCase()));
  if (ids.size !== refs.length || digests.size !== refs.length) {
    throw codedError('PATTERN_EVIDENCE_REFS_DUPLICATE', '模式证据引用重复（须独立编号与摘要）');
  }
  if (!isSha256(digest)) throw codedError('ACCEPTANCE_EVIDENCE_MISMATCH', 'DecisionEvidence 摘要不可计算或非法');
  const matched = refs.find((ref) => isObject(ref) && ref.evidenceId === evidence.evidenceId);
  if (!matched) throw codedError('ACCEPTANCE_EVIDENCE_MISMATCH', '模式证据引用与 DecisionEvidence 编号不一致');
  if (String(matched.digest).toLowerCase() !== digest.toLowerCase()) {
    throw codedError('ACCEPTANCE_EVIDENCE_MISMATCH', '模式证据摘要与 DecisionEvidence 内容指纹不一致');
  }
  if (boundRefs !== null && boundRefs !== undefined) {
    for (const ref of refs) {
      const bound = typeof boundRefs.get === 'function' ? boundRefs.get(ref.evidenceId) : boundRefs[ref.evidenceId];
      if (!isSha256(bound) || String(bound).toLowerCase() !== String(ref.digest).toLowerCase()) {
        throw codedError('ACCEPTANCE_EVIDENCE_MISMATCH', '模式引用未逐条绑定受信 DecisionEvidence 内容指纹');
      }
    }
  }
  return { ok: true };
}
