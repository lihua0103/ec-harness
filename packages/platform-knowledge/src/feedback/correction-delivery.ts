/** EL-09/EL-11 L1：PC 纠错 outbox → PK 真实收件箱 + 显式决策证据提交（纯编排，无 I/O）。
 *
 *  两条互不等同的通道：
 *  1. 纠错事实（correction fact）：PC clinical_corrections outbox（PENDING_DELIVERY）经
 *     POST /knowledge/feedback/inbox 由受信服务身份投递。收件箱行只存摘要；事实必须经
 *     recordCorrectionFact 耐久落账（缺该持久层即拒绝，绝不空回调伪成功）。纠错事实
 *     只有「操作发生」语义，effect 恒为 NOT_PROVEN，绝不携带或推导采纳/拒绝决定，
 *     也无知识引用——不能过 decision-evidence-v1 封闭校验，不得当决策回执。
 *  2. 显式决策证据（explicit decision evidence）：仅操作者明确且可验证的完整
 *     decisionEvidence（含 knowledgeRef/decision/usageEvents 等）才经 POST
 *     /knowledge/decision-evidence 提交；服务端角色/项目/区域一律取自已认证作用域与
 *     同实例权威 Run 登记（trustedRole/trustedProjectId/trustedRegion），缺少权威来源
 *     即拒绝，绝不采信 body 自报；幂等/同键异内容/重投语义在存储层事务内收口。
 *  错误按包内既有风格 throw new Error('CODE')。 */

import { INBOX_PAYLOAD_CONFLICT, parseFeedbackInboxDelivery } from './feedback-inbox.js';
import { bindingTenantMatches } from '../retrieval/learning-role-resolver.js';

export const CORRECTION_DELIVERY_UNWIRED = 'CORRECTION_DELIVERY_UNWIRED';
export const CORRECTION_DELIVERY_FORBIDDEN = 'CORRECTION_DELIVERY_FORBIDDEN';
export const CORRECTION_FACT_INVALID = 'CORRECTION_FACT_INVALID';
export const CORRECTION_FACT_NOT_PERSISTED = 'CORRECTION_FACT_NOT_PERSISTED';
export const DECISION_EVIDENCE_FORBIDDEN = 'DECISION_EVIDENCE_FORBIDDEN';

/** 受控确定性业务拒绝（仅在本包明确规则判定点、且该判定点前无任何部分写入时抛出）。
 *  收件箱只对带此受控类型且业务码在白名单内的拒绝持久记 REJECTED；存储/未知异常即使
 *  message/name 与业务码同名也不是本类型，必须原样上抛由事务回滚。 */
export class CorrectionDeterministicRejection extends Error {
  readonly deterministicRejection = true as const;
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'CorrectionDeterministicRejection';
    this.code = code;
  }
}

/** 结构化判定受控确定性拒绝（绝不按 message/name 猜测，避免把同名存储异常吞成业务冲突）。 */
export function isCorrectionDeterministicRejection(
  value: unknown,
): value is CorrectionDeterministicRejection {
  return value instanceof CorrectionDeterministicRejection
    && value.deterministicRejection === true
    && typeof value.code === 'string';
}

/** 收件箱投递端回执（与 pg/store/decision-evidence InboxApplyResult 同形；端口鸭子类型）。 */
export interface InboxApplyLike {
  eventId: string;
  idempotencyKey: string;
  payloadDigest?: string;
  duplicate?: boolean;
  applied?: boolean;
  state: 'APPLIED' | 'REJECTED';
  errorCode?: string;
}

/** 封闭纠错事实（PC outbox payload 的服务端落账形状）：无 decision/knowledgeRef/effect 决定字段。 */
export interface CorrectionFactRecord {
  correctionMessageId: string;
  idempotencyKey: string;
  runId: string;
  projectId: string;
  target: {
    objectType: string;
    businessObjectId: string;
    version: string;
    revision: number;
    sha256: string;
  };
  scope: Record<string, unknown>;
  reasonCode: string;
  evidenceDigest: string;
  operatorRef: string;
  confirmedAt: string;
  /** 事实语义常量：纠错只证明操作发生，不证明改善（PC 同口径）。 */
  effect: 'NOT_PROVEN';
}

/** L1 投递端口：inbox 事务收账 + 纠错事实耐久落账 + 显式决策证据提交（幂等在存储层）。 */
export interface CorrectionDeliveryPort {
  feedbackInboxApply(delivery: unknown, apply: (payload: unknown) => void): InboxApplyLike;
  /** 纠错事实耐久持久层（PK PG 表由 H6 域另接；未接即拒绝投递，不伪成功）。 */
  recordCorrectionFact(fact: CorrectionFactRecord): unknown;
  /** L5：只读核实（重投确认用）——精确作用域/内容指纹一致才 verified:true，缺行/不符 false；绝不写入。 */
  verifyCorrectionFact?(fact: CorrectionFactRecord): { verified: boolean; record?: CorrectionFactRecord; reason?: string };
  /** 显式决策证据提交（pg PgKnowledgeStore.decisionEvidenceSubmit 同形；可选装配）。 */
  decisionEvidenceSubmit?(input: unknown, options: {
    trustedRole: string;
    trustedProjectId?: string;
    trustedRegion?: string;
  }): { record: unknown; duplicate: boolean };
}

export interface CorrectionDeliveryPrincipal {
  actorId?: string;
  kind?: string;
  orgId?: string;
  region?: string;
}

/** 已认证服务端作用域 + 同实例权威 Run 登记（实现注入，绝不取 body）。 */
export interface CorrectionDeliveryTrusted {
  resolveRun?: (runId: string) => unknown;
}

export interface CorrectionDeliveryAck {
  eventId: string;
  idempotencyKey: string;
  accepted: boolean;
  /** 纠错事实恒 NOT_PROVEN：不伪造采纳/拒绝，也不当决策回执。 */
  effect: 'NOT_PROVEN';
  duplicate?: boolean;
  errorCode?: string;
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isPlain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const FACT_KEYS = [
  'schemaVersion', 'outboxMessageId', 'state', 'note', 'idempotencyKey', 'runId', 'projectId',
  'target', 'scope', 'reasonCode', 'evidenceDigest', 'operatorRef', 'confirmedAt', 'effect',
] as const;

/** 封闭解析 PC 纠错 outbox 事实：未知键/缺必填/状态/schema 不符一律 CORRECTION_FACT_INVALID。
 *  只解析「操作发生」事实；载荷带 decision/knowledgeRef/usageEvents 等决定字段即拒绝
 *  （纠错事实与采纳决定分账，绝不越界代提交决策）。 */
export function parseCorrectionFact(payload: unknown): CorrectionFactRecord {
  // 纯校验拒绝：发生在此前无任何写入，属受控确定性业务拒绝（结构化类型，便于收件箱精确分类）。
  const invalid = (): never => { throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID); };
  if (!isPlain(payload)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  const keys = Object.keys(payload);
  if (keys.some((key) => !(FACT_KEYS as readonly string[]).includes(key))) invalid();
  const text = (key: string): string => {
    const value = payload[key];
    if (!isNonEmptyString(value)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
    return value;
  };
  if (text('schemaVersion') !== 'decision-evidence/v1') invalid();
  if (text('state') !== 'PENDING_DELIVERY') invalid();
  // effect 仅允许既成输出常量 NOT_PROVEN（存储层二次解析自身输出幂等）；任何其他值即拒。
  if (payload.effect !== undefined && payload.effect !== 'NOT_PROVEN') invalid();
  const targetRaw = payload.target;
  if (!isPlain(targetRaw)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  if (!isPlain(payload.scope)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  if (Object.keys(targetRaw).some((key) => !['objectType', 'businessObjectId', 'version', 'revision', 'sha256'].includes(key)))
    invalid();
  const targetText = (key: string): string => {
    const value = targetRaw[key];
    if (!isNonEmptyString(value)) throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
    return value;
  };
  if (targetText('objectType') !== 'artifact') invalid();
  const revision = targetRaw.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1)
    throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
  return {
    correctionMessageId: text('outboxMessageId'),
    idempotencyKey: text('idempotencyKey'),
    runId: text('runId'),
    projectId: text('projectId'),
    target: {
      objectType: targetText('objectType'),
      businessObjectId: targetText('businessObjectId'),
      version: targetText('version'),
      revision,
      sha256: targetText('sha256'),
    },
    scope: payload.scope,
    reasonCode: text('reasonCode'),
    evidenceDigest: text('evidenceDigest'),
    operatorRef: text('operatorRef'),
    confirmedAt: text('confirmedAt'),
    effect: 'NOT_PROVEN',
  };
}

const RECORD_KEYS = [
  'correctionMessageId', 'idempotencyKey', 'runId', 'projectId', 'target', 'scope',
  'reasonCode', 'evidenceDigest', 'operatorRef', 'confirmedAt', 'effect',
] as const;

/** L3：存储层入参归一——接受已解析事实形状（CorrectionFactRecord）或 PC 原始 outbox 载荷；
 *  两者都走同一封闭校验（未知键/缺字段/非 NOT_PROVEN effect 一律拒绝）。 */
export function normalizeCorrectionFact(input: unknown): CorrectionFactRecord {
  if (isPlain(input) && 'correctionMessageId' in input) {
    const keys = Object.keys(input);
    if (keys.some((key) => !(RECORD_KEYS as readonly string[]).includes(key)))
      throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
    if (input.effect !== undefined && input.effect !== 'NOT_PROVEN')
      throw new CorrectionDeterministicRejection(CORRECTION_FACT_INVALID);
    return parseCorrectionFact({
      schemaVersion: 'decision-evidence/v1',
      outboxMessageId: input.correctionMessageId,
      state: 'PENDING_DELIVERY',
      idempotencyKey: input.idempotencyKey,
      runId: input.runId,
      projectId: input.projectId,
      target: input.target,
      scope: input.scope,
      reasonCode: input.reasonCode,
      evidenceDigest: input.evidenceDigest,
      operatorRef: input.operatorRef,
      confirmedAt: input.confirmedAt,
    });
  }
  return parseCorrectionFact(input);
}

/** 关联核实：受信服务身份、信封与载荷项目一致、请求 run 在同实例权威登记且租户/项目一致。
 *  错服务主体/错租户/错项目/错 run（含登记未命中）一律 CORRECTION_DELIVERY_FORBIDDEN。 */
export function verifyCorrectionDeliveryAssociation(
  principal: CorrectionDeliveryPrincipal,
  envelopeProjectId: string | undefined,
  fact: Pick<CorrectionFactRecord, 'projectId' | 'runId'>,
  trusted: CorrectionDeliveryTrusted,
): void {
  if (principal.kind !== 'service' || !isNonEmptyString(principal.actorId))
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  if (envelopeProjectId !== undefined && envelopeProjectId !== fact.projectId)
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  if (trusted.resolveRun === undefined) throw new Error(CORRECTION_DELIVERY_UNWIRED);
  const resolved = trusted.resolveRun(fact.runId) as
    | { context?: unknown; orgId?: unknown; region?: unknown; projectId?: unknown }
    | null | undefined;
  if (!resolved || typeof resolved !== 'object') throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  const context = resolved.context && typeof resolved.context === 'object'
    ? resolved.context as Record<string, unknown>
    : undefined;
  const tenantView = context ?? { orgId: resolved.orgId, region: resolved.region };
  if (!bindingTenantMatches(tenantView, { orgId: principal.orgId ?? '', region: principal.region ?? '' }))
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  const registeredProject = context !== undefined ? context.projectId : resolved.projectId;
  if (registeredProject !== undefined && registeredProject !== fact.projectId)
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
}

/** CR01/02：独立可信信封 + 权威 Run 登记证明 scope——仅受信服务身份、信封明确 projectId、
 *  payload.runId 可经权威登记解析且租户匹配主体、登记项目与信封项目一致才通过。
 *  未鉴权/串租户/不可证明 scope 一律在收件箱事务外拒绝（不写收件箱、不占用幂等键）。 */
function verifyCorrectionDeliveryScope(
  principal: CorrectionDeliveryPrincipal,
  envelopeProjectId: unknown,
  runId: unknown,
  trusted: CorrectionDeliveryTrusted,
): void {
  if (principal.kind !== 'service' || !isNonEmptyString(principal.actorId))
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  if (!isNonEmptyString(envelopeProjectId)) throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  if (trusted.resolveRun === undefined) throw new Error(CORRECTION_DELIVERY_UNWIRED);
  if (!isNonEmptyString(runId)) throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  const resolved = trusted.resolveRun(runId) as
    | { context?: unknown; orgId?: unknown; region?: unknown; projectId?: unknown }
    | null | undefined;
  if (!resolved || typeof resolved !== 'object') throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  const context = resolved.context && typeof resolved.context === 'object'
    ? resolved.context as Record<string, unknown>
    : undefined;
  const tenantView = context ?? { orgId: resolved.orgId, region: resolved.region };
  if (!bindingTenantMatches(tenantView, { orgId: principal.orgId ?? '', region: principal.region ?? '' }))
    throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  const registeredProject = context !== undefined ? context.projectId : resolved.projectId;
  if (registeredProject !== envelopeProjectId) throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
}

/** 仅结构化提取 runId 作权威登记查找键（不信任/不校验业务体其余字段）；缺失即不可证明 scope。 */
function rawPayloadRunId(payload: unknown): unknown {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>).runId
    : undefined;
}

/** PC 纠错 outbox 投递：收件箱事务收账 + 纠错事实耐久落账（只有事实，NOT_PROVEN）。
 *  未装配（端口/事实持久层/run 登记缺）→ CORRECTION_DELIVERY_UNWIRED；应用回调未被真实
 *  执行而端口谎报 APPLIED → CORRECTION_FACT_NOT_PERSISTED（不允许空回调伪成功）；
 *  收件箱拒绝（同键异内容等）原样返回拒绝码。绝不返回决策回执语义。 */
export function deliverCorrectionInbox(
  port: CorrectionDeliveryPort | undefined,
  principal: CorrectionDeliveryPrincipal,
  delivery: unknown,
  trusted: CorrectionDeliveryTrusted = {},
): CorrectionDeliveryAck {
  if (port === undefined || typeof port.feedbackInboxApply !== 'function'
    || typeof port.recordCorrectionFact !== 'function')
    throw new Error(CORRECTION_DELIVERY_UNWIRED);
  const parsed = parseFeedbackInboxDelivery(delivery);
  if (parsed.sourceService !== 'platform-control') throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  // CR01/02：可信身份+授权+独立可信信封 scope/幂等键证明后才进入收件箱事务；
  // 业务体校验（parse/association/落账）全部移入 apply，确定性业务失败由收件箱持久记录一次。
  if (!isNonEmptyString(parsed.projectId)) throw new Error(CORRECTION_DELIVERY_FORBIDDEN);
  verifyCorrectionDeliveryScope(principal, parsed.projectId, rawPayloadRunId(parsed.payload), trusted);
  const envelopeProjectId = parsed.projectId;
  const declaredEffect = (value: unknown): unknown => (value && typeof value === 'object' && 'effect' in (value as Record<string, unknown>)
    ? (value as { effect?: unknown }).effect : undefined);
  // 注意：此校验在 recordCorrectionFact 返回之后执行，可能已有部分写入——故意用普通异常
  // （非 CorrectionDeterministicRejection），由收件箱事务回滚，不得持久记 REJECTED。
  const requireNotProven = (stored: unknown): void => {
    if (declaredEffect(stored) !== undefined && declaredEffect(stored) !== 'NOT_PROVEN')
      throw new Error(CORRECTION_FACT_INVALID);
    const nested = stored && typeof stored === 'object' ? (stored as { record?: unknown }).record : undefined;
    if (declaredEffect(nested) !== undefined && declaredEffect(nested) !== 'NOT_PROVEN')
      throw new Error(CORRECTION_FACT_INVALID);
  };
  let factRecorded = false;
  let parsedFact: CorrectionFactRecord | undefined;
  const result = port.feedbackInboxApply(delivery, (payload) => {
    const fact = parseCorrectionFact(payload);
    verifyCorrectionDeliveryAssociation(principal, envelopeProjectId, fact, trusted);
    parsedFact = fact;
    const stored = port.recordCorrectionFact(fact);
    // L3：无真实写入不发 ack——事实持久层必须返回落账结果（不得空回调伪成功），
    // 且落账结果不得携带非 NOT_PROVEN 的 effect（纠错不意味着已采用）。
    if (stored === undefined || stored === null) throw new Error(CORRECTION_FACT_NOT_PERSISTED);
    requireNotProven(stored);
    factRecorded = true;
  });
  const applied = result.state === 'APPLIED';
  if (applied && result.duplicate !== true && !factRecorded) throw new Error(CORRECTION_FACT_NOT_PERSISTED);
  // L5：收件箱重复投递确认（APPLIED 已有行时真实路径不回调 apply）——确认必须只读核实
  // 事实已存在且精确作用域/内容指纹一致（绝不写入、绝不自动修补审计）：缺只读核实能力
  // 即未装配拒；缺行/内容不符一律 CORRECTION_FACT_NOT_PERSISTED，连续重投同样拒绝。
  if (applied && result.duplicate === true && !factRecorded) {
    if (typeof port.verifyCorrectionFact !== 'function') throw new Error(CORRECTION_DELIVERY_UNWIRED);
    const fact = parsedFact ?? parseCorrectionFact(parsed.payload);
    verifyCorrectionDeliveryAssociation(principal, envelopeProjectId, fact, trusted);
    const verified = port.verifyCorrectionFact(fact);
    if (!verified || typeof verified !== 'object' || verified.verified !== true)
      throw new Error(CORRECTION_FACT_NOT_PERSISTED);
    requireNotProven(verified.record ?? verified);
  }
  const ack: CorrectionDeliveryAck = {
    eventId: result.eventId,
    idempotencyKey: result.idempotencyKey,
    accepted: applied,
    effect: 'NOT_PROVEN',
    ...(result.duplicate === true ? { duplicate: true } : {}),
  };
  if (!applied) ack.errorCode = result.errorCode ?? INBOX_PAYLOAD_CONFLICT;
  return ack;
}

/** 服务端作用域（显式决策）：trustedRole 来自部署受信岗位来源；trustedRegion 来自鉴权主体；
 *  trustedProjectId 来自同实例权威 Run 登记的注册项目。三者缺权威来源即拒绝，绝不取 body。 */
export interface ExplicitDecisionTrusted {
  trustedRole?: string;
  resolveRun?: (runId: string) => unknown;
}

/** 显式决策证据提交：仅操作者/服务主体且服务端受信岗位、登记 run、项目关联齐备才放行；
 *  校验与幂等事务由 decision-evidence-v1 / PG 存储层收口（roleId 等自报字段由封闭校验拒绝；
 *  DE-01：新提交只允许未验证初态 PENDING 且必须有权威知识解析器，自报验证终态/无权威来源由存储层拒绝）。
 *  未装配（端口缺提交能力或 run 登记缺）→ CORRECTION_DELIVERY_UNWIRED（未装配拒）。 */
export function submitExplicitDecisionEvidence(
  port: CorrectionDeliveryPort | undefined,
  principal: CorrectionDeliveryPrincipal,
  input: unknown,
  trusted: ExplicitDecisionTrusted = {},
): { record: unknown; duplicate: boolean } {
  if (port === undefined || typeof port.decisionEvidenceSubmit !== 'function')
    throw new Error(CORRECTION_DELIVERY_UNWIRED);
  if (!['operator', 'service'].includes(principal.kind ?? '') || !isNonEmptyString(principal.actorId))
    throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  if (!isNonEmptyString(trusted.trustedRole)) throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  if (!isPlain(input) || !isNonEmptyString(input.projectId) || !isNonEmptyString(input.runId))
    throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  if (trusted.resolveRun === undefined) throw new Error(CORRECTION_DELIVERY_UNWIRED);
  const resolved = trusted.resolveRun(input.runId) as
    | { context?: Record<string, unknown> }
    | null | undefined;
  if (!resolved || typeof resolved !== 'object') throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  const context = resolved.context && typeof resolved.context === 'object'
    ? resolved.context as Record<string, unknown>
    : undefined;
  if (context === undefined) throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  if (!bindingTenantMatches(context, { orgId: principal.orgId ?? '', region: principal.region ?? '' })
    || context.projectId !== input.projectId)
    throw new Error(DECISION_EVIDENCE_FORBIDDEN);
  return port.decisionEvidenceSubmit(input, {
    trustedRole: trusted.trustedRole,
    trustedProjectId: context.projectId,
    ...(isNonEmptyString(principal.region) ? { trustedRegion: principal.region } : {}),
  });
}
