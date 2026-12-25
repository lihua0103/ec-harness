/** EL-12 G8/G9：真实撤回审计事实、重评路径与激活上下文审计端口。
 *
 *  真实旧撤回事实：core-crud.setState → audit-chain.event 写入的 knowledge_events 行
 *  （sequence 标识审计事实，created_at 记录撤回时刻；details 只有 reason/code/replacement 等，
 *  无 run/主体/回执标识）。审计事件 details 里自报的 receiptDigest 等字段属自证，不作为撤回证明；
 *  真实验证回执（store.ts ReceiptRecord）也不是撤回证据——本模块绝不读取 receiptsFor。
 *  新修订权威重验证回执：FinalReceipt v1（formalInput，控制面消费复验产物），与旧撤回事实分账：
 *  mode=authoritative、receiptId 与 receipt.receiptId 精确一致、schemaVersion=final-receipt/v1、
 *  terminalState=COMPLETE、receiptType=final、state ACTIVE、eligibility.state=ELIGIBLE、
 *  parentReceiptId 精确一致、摘要一致、scope（orgId/regionId/projectId）与候选模式一致、
 *  receipt.createdAt 晚于旧撤回 withdrawnAt。
 *  G13/AP9C 三轴各核其源、互不冒充：审定版本 R（auditedRevision ↔ verifiedArtifact）、
 *  回执存储流水（serialRevision ↔ receipt.revision/identity.revision）、知识修订（candidateRevision
 *  只与撤回历史 revision 比较）；不得把知识修订或流水当审定 R。
 *  重评路径判定（EL-12：撤回后版本不复用、重评生成新记录与新证据、不原地改旧结论）：
 *  缺真实撤回事实、缺源、错版、作用域不符、先后颠倒、回执已撤回（再撤回）一律拒绝。
 *  本模块零运行时依赖（错误码字符串与 feedback/activation-context.ts 同值），供脚本侧直接加载。 */

const ACTIVATION_CONTEXT_UNAVAILABLE = 'ACTIVATION_CONTEXT_UNAVAILABLE';

export const WITHDRAWAL_STATES = Object.freeze(['REVOKED', 'SUPERSEDED', 'CONFLICT'] as const);
export type WithdrawalState = (typeof WITHDRAWAL_STATES)[number];

/** 单页读取上限与 service.events 分页校验同口径；翻页读完全部本租户事件，绝不以单页 recent 当完整。 */
export const WITHDRAWAL_AUDIT_PAGE_LIMIT = 100;

export const REVOCATION_BLOCKERS = Object.freeze({
  inputInvalid: 'REEVALUATION_INPUT_INVALID',
  knowledgeMismatch: 'ACCEPTANCE_KNOWLEDGE_MISMATCH',
  recordRevoked: 'ACCEPTANCE_RECORD_REVOKED',
  recordInvalid: 'ACCEPTANCE_REVOCATION_RECORD_INVALID',
  withdrawalFactMissing: 'REEVALUATION_WITHDRAWAL_FACT_MISSING',
  formalInputMissing: 'REEVALUATION_FORMAL_INPUT_MISSING',
  receiptSourceMissing: 'REEVALUATION_RECEIPT_SOURCE_MISSING',
  receiptMismatch: 'REEVALUATION_RECEIPT_MISMATCH',
  receiptNotActive: 'REEVALUATION_RECEIPT_NOT_ACTIVE',
  versionMismatch: 'REEVALUATION_VERSION_MISMATCH',
  scopeMissing: 'REEVALUATION_SCOPE_MISSING',
  scopeMismatch: 'REEVALUATION_SCOPE_MISMATCH',
  digestMissing: 'REEVALUATION_DIGEST_MISSING',
  digestMismatch: 'REEVALUATION_DIGEST_MISMATCH',
  orderInvalid: 'REEVALUATION_ORDER_INVALID',
});

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** G13：状态归一（trim+大写）后再判定；非撤回态/非法形状返回 undefined（绝不误当未撤回）。 */
const normalizeWithdrawalState = (value: unknown): WithdrawalState | undefined => {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toUpperCase();
  return (WITHDRAWAL_STATES as readonly string[]).includes(normalized) ? normalized as WithdrawalState : undefined;
};

const isSha256 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

const timestampOf = (value: unknown): number | null => {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const textOf = (record: Record<string, unknown> | undefined, key: string): string | undefined => {
  const value = record?.[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
};

const integerOf = (record: Record<string, unknown> | undefined, key: string): number | undefined => {
  const value = record?.[key];
  return Number.isSafeInteger(value) && (value as number) >= 1 ? value as number : undefined;
};

/** 真实撤回审计事实（名实相符：auditSequence 标识事实，不是验证回执、没有 receiptId）。 */
export interface WithdrawalAuditFact {
  knowledgeId: string;
  revision: number;
  state: WithdrawalState;
  auditSequence: number;
  recordedAt: string;
  reason?: string;
  code?: string;
  actorId?: string;
  replacement?: number;
  replacementKnowledgeId?: string;
  replacementRevision?: number;
}

/** 重新验证证据（与撤回事实分账）：权威口径的新修订 FinalReceipt。三轴分列，不互相冒充。 */
export interface ReVerificationEvidence {
  kind: 're-verification';
  mode: 'authoritative';
  receiptId: string;
  /** 新知识修订（candidateRevision），与审定版本 R、回执存储流水各自独立。 */
  revision: number;
  /** AP9C 审定版本 R（auditedRevision，已与 verifiedArtifact 核对）。 */
  auditedRevision: number;
  /** 回执存储流水（receipt.revision === receipt.identity.revision）。 */
  serialRevision: number;
  sha256: string;
  issuedAt: string;
}

/** 撤回历史投影：真实旧撤回事实（auditSequence/withdrawnAt 来自 knowledge_events）。 */
export interface WithdrawalHistoryFact {
  knowledgeId: string;
  revision: number;
  state: WithdrawalState;
  auditSequence?: number;
  withdrawnAt?: string;
}

/** 真实审计事件读取端口：KnowledgeStoreLike.recentEvents（按租户归一、sequence DESC 分页）。 */
export interface WithdrawalAuditEventSource {
  recentEvents(
    id: string,
    offset: number,
    limit: number,
    namespace?: { orgId: string; region: string },
  ): unknown;
}

export type WithdrawalAuditEventsFor = (
  id: string,
  revision: number,
  tenant: { orgId: string; region: string },
) => readonly unknown[];

interface AuditEventRow {
  sequence: number;
  id: string;
  revision: number;
  operation: string;
  details: unknown;
  createdAt: string;
}

function auditEventRowOf(value: unknown): AuditEventRow | undefined {
  if (!isPlainRecord(value)) return undefined;
  const id = value.id;
  if (!Number.isSafeInteger(value.sequence) || (value.sequence as number) < 1) return undefined;
  if (!isNonEmptyString(id)) return undefined;
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) return undefined;
  const operation = value.operation;
  if (!isNonEmptyString(operation)) return undefined;
  const createdAt = value.createdAt;
  if (typeof createdAt !== 'string') return undefined;
  return {
    sequence: value.sequence as number,
    id,
    revision: value.revision as number,
    operation,
    details: value.details,
    createdAt,
  };
}

/** 读完全部本租户审计事件（按 sequence DESC 分页）。形状不可证实/串号/翻页漂移（重复或回升
 *  序号）一律失败关闭：此时无法证明已读完整，绝不把部分 recent 页当完整审计事实。 */
function readTenantAuditEvents(
  source: WithdrawalAuditEventSource,
  id: string,
  tenant: { orgId: string; region: string },
): AuditEventRow[] {
  const events: AuditEventRow[] = [];
  let offset = 0;
  let previousSequence: number | undefined;
  for (;;) {
    const page = source.recentEvents(id, offset, WITHDRAWAL_AUDIT_PAGE_LIMIT, { orgId: tenant.orgId, region: tenant.region });
    if (!Array.isArray(page) || page.length > WITHDRAWAL_AUDIT_PAGE_LIMIT) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    for (const raw of page) {
      const row = auditEventRowOf(raw);
      if (row === undefined || row.id !== id) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
      if (previousSequence !== undefined && row.sequence >= previousSequence) {
        throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
      }
      previousSequence = row.sequence;
      events.push(row);
    }
    if (page.length < WITHDRAWAL_AUDIT_PAGE_LIMIT) break;
    offset += page.length;
  }
  return events;
}

/** 激活上下文 auditEventsFor 端口工厂：仅本租户、本 id、本 revision 的真实审计事件行。
 *  G9（CR05）：工厂实例内按 (id, tenant) 首次读取后缓存同一份完整快照，同一请求的多个修订复用
 *  一次一致读取（不再每次撤回重复全表 OFFSET）；缓存只属于本工厂实例，绝不跨请求共享——调用方
 *  必须每个请求新建工厂。端口缺失（无 recentEvents）即刻失败关闭；不读取 receiptsFor。 */
export function createWithdrawalAuditEventsFor(
  source: WithdrawalAuditEventSource | null | undefined,
): WithdrawalAuditEventsFor {
  if (!source || typeof source.recentEvents !== 'function') throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  const snapshots = new Map<string, AuditEventRow[]>();
  return (id, revision, tenant) => {
    if (!isNonEmptyString(id) || !Number.isSafeInteger(revision) || revision < 1
      || !tenant || !isNonEmptyString(tenant.orgId) || typeof tenant.region !== 'string') {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    const key = `${id}\u0000${tenant.orgId}\u0000${tenant.region}`;
    let events = snapshots.get(key);
    if (events === undefined) {
      events = readTenantAuditEvents(source, id, { orgId: tenant.orgId, region: tenant.region });
      snapshots.set(key, events);
    }
    return Object.freeze(events.filter((event) => event.revision === revision));
  };
}

/** 从真实审计事件装配名实相符的撤回事实：只收同知识/同修订/撤回终态操作的事件，字段按
 *  真实 details 取；形状不可证实的事件不装配（绝不补造）。details 中的回执类字段一律忽略。 */
export function withdrawalAuditFactsOf(
  events: readonly unknown[],
  claim: { knowledgeId: string; revision: number },
): WithdrawalAuditFact[] {
  if (!Array.isArray(events) || !claim || !isNonEmptyString(claim.knowledgeId)
    || !Number.isSafeInteger(claim.revision) || claim.revision < 1) {
    throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  }
  const facts: WithdrawalAuditFact[] = [];
  for (const raw of events) {
    const row = auditEventRowOf(raw);
    if (row === undefined) continue;
    if (row.id !== claim.knowledgeId || row.revision !== claim.revision) continue;
    const state = normalizeWithdrawalState(row.operation);
    if (state === undefined) continue;
    const details = isPlainRecord(row.details) ? row.details : undefined;
    const reason = textOf(details, 'reason');
    const code = textOf(details, 'code');
    const actorId = textOf(details, 'actorId');
    const replacement = integerOf(details, 'replacement');
    const replacementKnowledgeId = textOf(details, 'replacementKnowledgeId');
    const replacementRevision = integerOf(details, 'replacementRevision');
    facts.push({
      knowledgeId: row.id,
      revision: row.revision,
      state,
      auditSequence: row.sequence,
      recordedAt: row.createdAt,
      ...(reason !== undefined ? { reason } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(actorId !== undefined ? { actorId } : {}),
      ...(replacement !== undefined ? { replacement } : {}),
      ...(replacementKnowledgeId !== undefined ? { replacementKnowledgeId } : {}),
      ...(replacementRevision !== undefined ? { replacementRevision } : {}),
    });
  }
  return facts;
}

export interface ReEvaluationInput {
  candidateKnowledgeId: string;
  candidateRevision: number;
  /** 候选内容（读库真实内容）：用于核对同知识、当前是否已撤回与 pattern.scope 作用域。 */
  candidateContent?: unknown;
  /** 激活上下文 revokedHistory（真实修订状态条目：{knowledgeId, revision, state, auditSequence?, withdrawnAt?}）。 */
  revokedHistory?: readonly unknown[];
  /** 新修订权威重验证回执（formalInput：mode/receiptId/revision/sha256/receipt）。 */
  formalInput?: unknown;
}

export interface ReEvaluationDecision {
  ok: boolean;
  path: 'FRESH_CANDIDATE' | 'REEVALUATION_WITH_REVERIFICATION' | 'BLOCKED';
  blockers: string[];
  withdrawalHistory: WithdrawalHistoryFact[];
  reVerification: ReVerificationEvidence | null;
}

/** 作用域三元组（orgId/regionId/projectId）：缺任一项不可证实。 */
function scopeOf(record: unknown): { orgId: string; regionId: string; projectId: string } | null {
  if (!isPlainRecord(record)) return null;
  const orgId = textOf(record, 'orgId');
  const regionId = textOf(record, 'regionId');
  const projectId = textOf(record, 'projectId');
  if (!orgId || !regionId || !projectId) return null;
  return { orgId, regionId, projectId };
}

/** 撤回复核 + 重评路径判定（纯函数，不抛错，不原地改旧结论）：
 *  - 撤回后版本不复用 / 再撤回：同知识撤回修订 ≥ 候选修订，或候选当前已被撤回 → 拒绝；
 *  - 旧撤回事实只认真实审计事实（auditSequence + withdrawnAt）；仅有旧 receiptId/自报字段 → 缺源拒绝；
 *  - 新修订权威重验证回执（FinalReceipt）逐项核对：同知识（候选内容与撤回记录）、同作用域
 *    （receipt.scope 与候选 pattern.scope 的 orgId/regionId/projectId）、新版本（receipt 与
 *    formalInput 的 revision === 候选修订且 > 旧撤回修订；同版/错版拒）、摘要一致、receiptId 一致、
 *    回执 ACTIVE 且资格 ELIGIBLE（回执被撤回/失效 → 再撤回拒）、createdAt 晚于旧撤回 withdrawnAt（先后）；
 *  - 撤回事实与新修订重新验证证据在返回结构中分账（withdrawalHistory / reVerification）。 */
export function reEvaluationPathOf(input: ReEvaluationInput): ReEvaluationDecision {
  const blockers: string[] = [];
  const withdrawalHistory: WithdrawalHistoryFact[] = [];
  let reVerification: ReVerificationEvidence | null = null;
  const content = isPlainRecord(input?.candidateContent) ? input.candidateContent : undefined;
  if (!input || !isNonEmptyString(input.candidateKnowledgeId)
    || !Number.isSafeInteger(input.candidateRevision) || input.candidateRevision < 1) {
    return { ok: false, path: 'BLOCKED', blockers: [REVOCATION_BLOCKERS.inputInvalid], withdrawalHistory, reVerification };
  }
  if (content && typeof content.knowledgeId === 'string' && content.knowledgeId !== ''
    && content.knowledgeId !== input.candidateKnowledgeId) {
    blockers.push(REVOCATION_BLOCKERS.knowledgeMismatch);
  }
  if (content && normalizeWithdrawalState(content.state) !== undefined) {
    blockers.push(REVOCATION_BLOCKERS.recordRevoked);
  }
  if (input.revokedHistory !== undefined && !Array.isArray(input.revokedHistory)) {
    blockers.push(REVOCATION_BLOCKERS.recordInvalid);
  }
  const records = Array.isArray(input.revokedHistory) ? input.revokedHistory : [];
  for (const raw of records) {
    if (!isPlainRecord(raw)) {
      blockers.push(REVOCATION_BLOCKERS.recordInvalid);
      continue;
    }
    const state = normalizeWithdrawalState(raw.state);
    if (state === undefined) {
      blockers.push(REVOCATION_BLOCKERS.recordInvalid);
      continue;
    }
    if (typeof raw.knowledgeId !== 'string' || raw.knowledgeId !== input.candidateKnowledgeId) continue;
    const revision = integerOf(raw, 'revision');
    if (revision === undefined) {
      blockers.push(REVOCATION_BLOCKERS.recordInvalid);
      continue;
    }
    const auditSequence = integerOf(raw, 'auditSequence');
    const withdrawnAt = typeof raw.withdrawnAt === 'string' && timestampOf(raw.withdrawnAt) !== null
      ? raw.withdrawnAt
      : undefined;
    withdrawalHistory.push({
      knowledgeId: input.candidateKnowledgeId,
      revision,
      state,
      ...(auditSequence !== undefined ? { auditSequence } : {}),
      ...(withdrawnAt !== undefined ? { withdrawnAt } : {}),
    });
    if (revision >= input.candidateRevision) {
      blockers.push(REVOCATION_BLOCKERS.recordRevoked);
      continue;
    }
    // 低修订旧撤回（重评路径）：先核真实撤回事实，再核新修订权威重验证回执。
    if (auditSequence === undefined || withdrawnAt === undefined) {
      blockers.push(REVOCATION_BLOCKERS.withdrawalFactMissing);
      continue;
    }
    const formal = input.formalInput;
    if (!isPlainRecord(formal) || formal.mode !== 'authoritative') {
      blockers.push(REVOCATION_BLOCKERS.formalInputMissing);
      continue;
    }
    const receipt = isPlainRecord(formal.receipt) ? formal.receipt : undefined;
    if (receipt === undefined) {
      blockers.push(REVOCATION_BLOCKERS.receiptSourceMissing);
      continue;
    }
    const formalReceiptId = textOf(formal, 'receiptId');
    const receiptReceiptId = textOf(receipt, 'receiptId');
    if (formalReceiptId === undefined || receiptReceiptId === undefined) {
      blockers.push(REVOCATION_BLOCKERS.receiptSourceMissing);
      continue;
    }
    if (formalReceiptId !== receiptReceiptId) {
      blockers.push(REVOCATION_BLOCKERS.receiptMismatch);
      continue;
    }
    // G13/CR02：按真实 FinalReceipt v1 合同强制回执字段；缺 eligibility/资格失效不得放行（不当合法回执）。
    if (receipt.state !== 'ACTIVE'
      || !isPlainRecord(receipt.eligibility) || receipt.eligibility.state !== 'ELIGIBLE') {
      blockers.push(REVOCATION_BLOCKERS.receiptNotActive);
      continue;
    }
    if (textOf(receipt, 'schemaVersion') !== 'final-receipt/v1'
      || textOf(receipt, 'terminalState') !== 'COMPLETE'
      || textOf(receipt, 'receiptType') !== 'final'
      || receiptReceiptId !== formalReceiptId) {
      blockers.push(REVOCATION_BLOCKERS.receiptMismatch);
      continue;
    }
    // G15/AP10：显式字段必填，缺任一即拒（无 formal.revision 回退、无 verifiedArtifact 可选旁路）；
    // 三轴各核其源、互不冒充——知识修订（candidateRevision）只与撤回历史 revision 比较；
    // 审定版本 R（auditedRevision ↔ formalInput.revision ↔ verifiedArtifact.revision）；
    // 回执存储流水（serialRevision ↔ receipt.revision ↔ receipt.identity.revision）。
    const auditedRevision = integerOf(formal, 'auditedRevision');
    const formalRevision = integerOf(formal, 'revision');
    const serialRevision = integerOf(formal, 'serialRevision');
    const receiptRevision = integerOf(receipt, 'revision');
    const identity = isPlainRecord(receipt.identity) ? receipt.identity : undefined;
    const identityRevision = identity === undefined ? undefined : integerOf(identity, 'revision');
    const receiptParentId = textOf(receipt, 'parentReceiptId');
    const formalParentId = textOf(formal, 'parentReceiptId');
    if (auditedRevision === undefined || formalRevision === undefined || serialRevision === undefined
      || receiptRevision === undefined || identity === undefined || identityRevision === undefined
      || receiptParentId === undefined || formalParentId === undefined
      || textOf(identity, 'tenantId') === undefined || textOf(identity, 'projectId') === undefined
      || textOf(identity, 'artifactId') === undefined
      || textOf(receipt, 'artifactId') !== textOf(identity, 'artifactId')) {
      blockers.push(REVOCATION_BLOCKERS.receiptSourceMissing);
      continue;
    }
    if (formalRevision !== auditedRevision || serialRevision !== receiptRevision
      || identityRevision !== receiptRevision) {
      blockers.push(REVOCATION_BLOCKERS.versionMismatch);
      continue;
    }
    if (formalParentId !== receiptParentId) {
      blockers.push(REVOCATION_BLOCKERS.receiptMismatch);
      continue;
    }
    // G15/AP10：权威审定制品 verifiedArtifact 必填，revision/artifactId/sha256 缺任一即拒（缺摘要另判 digestMissing）。
    const verifiedArtifact = isPlainRecord(formal.verifiedArtifact) ? formal.verifiedArtifact : undefined;
    if (verifiedArtifact === undefined || integerOf(verifiedArtifact, 'revision') === undefined
      || textOf(verifiedArtifact, 'artifactId') === undefined) {
      blockers.push(REVOCATION_BLOCKERS.receiptSourceMissing);
      continue;
    }
    if (integerOf(verifiedArtifact, 'revision') !== auditedRevision) {
      blockers.push(REVOCATION_BLOCKERS.versionMismatch);
      continue;
    }
    if (textOf(verifiedArtifact, 'artifactId') !== textOf(identity, 'artifactId')) {
      blockers.push(REVOCATION_BLOCKERS.receiptMismatch);
      continue;
    }
    const artifact = isPlainRecord(receipt.artifact) ? receipt.artifact : undefined;
    const formalSha = typeof formal.sha256 === 'string' ? formal.sha256.toLowerCase() : undefined;
    const receiptSha = textOf(artifact, 'sha256')?.toLowerCase();
    if (!isSha256(formalSha) || !isSha256(receiptSha)) {
      blockers.push(REVOCATION_BLOCKERS.digestMissing);
      continue;
    }
    if (formalSha !== receiptSha) {
      blockers.push(REVOCATION_BLOCKERS.digestMismatch);
      continue;
    }
    // G15/AP10：审定摘要（auditedSha256）必填，且与 verifiedArtifact 摘要各自独立与回执工件摘要核对。
    const auditedSha = typeof formal.auditedSha256 === 'string' ? formal.auditedSha256.toLowerCase() : undefined;
    if (!isSha256(auditedSha)) {
      blockers.push(REVOCATION_BLOCKERS.digestMissing);
      continue;
    }
    if (auditedSha !== receiptSha) {
      blockers.push(REVOCATION_BLOCKERS.digestMismatch);
      continue;
    }
    const verifiedSha = textOf(verifiedArtifact, 'sha256')?.toLowerCase();
    if (!isSha256(verifiedSha)) {
      blockers.push(REVOCATION_BLOCKERS.digestMissing);
      continue;
    }
    if (verifiedSha !== receiptSha) {
      blockers.push(REVOCATION_BLOCKERS.digestMismatch);
      continue;
    }
    const patternScope = isPlainRecord(content?.pattern) ? (content.pattern as Record<string, unknown>).scope : undefined;
    const candidateScope = scopeOf(patternScope ?? content?.scope);
    const receiptScope = scopeOf(receipt.scope);
    if (candidateScope === null || receiptScope === null) {
      blockers.push(REVOCATION_BLOCKERS.scopeMissing);
      continue;
    }
    if (receiptScope.orgId !== candidateScope.orgId || receiptScope.regionId !== candidateScope.regionId
      || receiptScope.projectId !== candidateScope.projectId
      || (typeof identity?.projectId === 'string' && identity.projectId !== receiptScope.projectId)) {
      blockers.push(REVOCATION_BLOCKERS.scopeMismatch);
      continue;
    }
    const receiptCreatedMs = timestampOf(receipt.createdAt);
    const withdrawnMs = timestampOf(withdrawnAt) as number;
    if (receiptCreatedMs === null) {
      blockers.push(REVOCATION_BLOCKERS.receiptSourceMissing);
      continue;
    }
    if (!(receiptCreatedMs > withdrawnMs)) {
      blockers.push(REVOCATION_BLOCKERS.orderInvalid);
      continue;
    }
    reVerification = {
      kind: 're-verification',
      mode: 'authoritative',
      receiptId: formalReceiptId,
      revision: input.candidateRevision,
      auditedRevision,
      serialRevision: receiptRevision,
      sha256: formalSha,
      issuedAt: receipt.createdAt as string,
    };
  }
  const uniqueBlockers = [...new Set(blockers)];
  const ok = uniqueBlockers.length === 0;
  const path = !ok ? 'BLOCKED' : (withdrawalHistory.length > 0 ? 'REEVALUATION_WITH_REVERIFICATION' : 'FRESH_CANDIDATE');
  return { ok, path, blockers: uniqueBlockers, withdrawalHistory, reVerification };
}
