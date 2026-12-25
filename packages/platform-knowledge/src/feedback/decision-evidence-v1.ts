/** EL-09 DecisionEvidence v1 契约、封闭校验与内存追加账本。
 *  - 岗位/项目/知识摘要只认服务端受信入参，不接受调用方自由文本自报。
 *  - 幂等键唯一：同键同内容返回原记录与原编号，同键不同内容拒绝。
 *  - 追加账不可改不可删；撤回/纠错只以新记录表达。
 *  - RETRIEVED/USED 独立留存，不参与效果推导；无下一轮验证回执一律标未证明效果。 */
import { randomUUID } from 'node:crypto';
import {
  hasValidNextRoundAuthority,
  verifyNextRoundAuthority,
  type NextRoundAuthorityLookup,
} from './next-round-authority.js';

export const DECISION_EVIDENCE_SCHEMA_VERSION = 'decision-evidence/v1';
export const DECISION_EVIDENCE_INVALID = 'DECISION_EVIDENCE_INVALID';
export const IDEMPOTENCY_KEY_REUSED = 'IDEMPOTENCY_KEY_REUSED';
export const OVERWRITE_NOT_ALLOWED = 'OVERWRITE_NOT_ALLOWED';
export const AUTO_CAPTURE_FORBIDDEN = 'AUTO_CAPTURE_FORBIDDEN';
export const DECISION_RATIONALE_MAX = 2000;

export const DECISION_OBJECT_TYPES = ['artifact', 'field', 'rule', 'case'] as const;
export type DecisionObjectType = (typeof DECISION_OBJECT_TYPES)[number];
export const DECISION_VALUES = ['ADOPTED', 'REJECTED', 'DEFERRED', 'NOT_USED'] as const;
export type DecisionValue = (typeof DECISION_VALUES)[number];
export const DECISION_REASON_CODES = [
  'APPLICABLE', 'CONDITION_MISMATCH', 'PROJECT_SPECIFIC', 'OUT_OF_SCOPE',
  'WRONG_VERSION', 'CONFLICT', 'INSUFFICIENT_EVIDENCE', 'OTHER',
] as const;
export type DecisionReasonCode = (typeof DECISION_REASON_CODES)[number];
export const DECISION_USAGE_KINDS = ['RETRIEVED', 'USED'] as const;
export type DecisionUsageKind = (typeof DECISION_USAGE_KINDS)[number];
export const DECISION_KNOWLEDGE_SCOPES = ['shared', 'plugin', 'project'] as const;
export type DecisionKnowledgeScope = (typeof DECISION_KNOWLEDGE_SCOPES)[number];
export const DECISION_NEXT_ROUND_STATUSES = ['PENDING', 'PASSED', 'FAILED', 'NOT_RUN'] as const;
export type DecisionNextRoundStatus = (typeof DECISION_NEXT_ROUND_STATUSES)[number];
/** DE-01：新决策提交的下一轮验证只允许未验证初态 PENDING；PASSED/FAILED/NOT_RUN 属验证结论或安排，
 *  不得由普通提交自报（验证结论只能由独立受信来源的下一轮回执补足；历史记录解析/重放/撤回不套用）。 */
export const DECISION_NEW_SUBMIT_STATUS: DecisionNextRoundStatus = 'PENDING';
export const DECISION_STATES = ['ACTIVE', 'RETRACTED'] as const;
export type DecisionState = (typeof DECISION_STATES)[number];
export const NEXT_ROUND_OUTCOMES = ['IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'] as const;
export type NextRoundOutcome = (typeof NEXT_ROUND_OUTCOMES)[number];
export const ORDINARY_INPUT_SOURCES = ['comment', 'ordinary_failure', 'model_output'] as const;
export type OrdinaryInputSource = (typeof ORDINARY_INPUT_SOURCES)[number];

export interface DecisionEvidenceTarget {
  objectType: DecisionObjectType;
  businessObjectId: string;
  version: string;
  revision: number;
  sha256: string;
  visitId?: string;
  formId?: string;
  fieldName?: string;
}

export interface DecisionEvidenceKnowledgeRef {
  entryId: string;
  revision: number;
  contentDigest: string;
  scope: DecisionKnowledgeScope;
}

export interface DecisionNextRoundCheck {
  plannedRoundId: string;
  criterionId: string;
  status: DecisionNextRoundStatus;
}

export interface DecisionUsageEventRef {
  kind: DecisionUsageKind;
  eventId: string;
  runId: string;
}

export interface DecisionEvidence {
  schemaVersion: typeof DECISION_EVIDENCE_SCHEMA_VERSION;
  evidenceId: string;
  idempotencyKey: string;
  runId: string;
  projectId: string;
  scenarioId: string;
  roleId: string;
  target: DecisionEvidenceTarget;
  knowledgeRef: DecisionEvidenceKnowledgeRef;
  decision: DecisionValue;
  reasonCode: DecisionReasonCode;
  rationale: string;
  nextRoundCheck: DecisionNextRoundCheck;
  usageEvents: readonly DecisionUsageEventRef[];
  correctionId?: string;
  observedAt: string;
  sourceEventId: string;
  state: DecisionState;
}

export interface DecisionEvidenceOptions {
  /** 服务端受信岗位；记录中的 roleId 只取自该入参。 */
  trustedRole: string;
  /** 服务端受信项目；提供时必须与输入 projectId 一致。 */
  trustedProjectId?: string;
  /** 服务端受信区域（与 trustedRole/trustedProjectId 同口径）：PG 持久原始域与存档核验均按该区域逐字精确匹配；
   *  请求体/客户端自报 region 由封闭校验拒绝；缺省为 '' 无区域合法域，只匹配同组织无区行，不推断非空区。 */
  trustedRegion?: string;
  now?: string | Date;
  maxRationaleLength?: number;
}

export interface NextRoundReceipt {
  evidenceId: string;
  plannedRoundId: string;
  criterionId: string;
  outcome: NextRoundOutcome;
  receiptId: string;
  observedAt: string;
}

/** DE-03：回执写入/效果读取的受信上下文（服务端独立传入，绝不取请求体或回执自报）。
 *  DE06/CR02：trustedRegion 缺省为 '' 无区域合法域——持久原始域（证据/回执行的 org_id/region_id）必须
 *  显式逐字绑定才命中，缺省只查同组织 '' 无区行，不推断非空区、不回退到非空区；
 *  “唯一可证明”只适用于知识修订归档查找（存档核验的修订级兼容口径），不得用于推断持久原始域。 */
export interface DecisionEvidenceTrustedContext {
  trustedRegion?: string;
}

/** DE-03：受信上下文封闭解析——未知键、显式 undefined、非法区域 token 一律 DECISION_EVIDENCE_INVALID。 */
export function parseTrustedRegionContext(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isPlain(value) || !exactKeys(value, [], ['trustedRegion'])) invalid();
  const region = value.trustedRegion;
  if (region === undefined) return undefined;
  if (!token(region)) invalid();
  return region;
}

/** DE04/CR01-03：决策证据原始可信域——org 取连接实例可信组织，region 取服务端独立受信上下文；
 *  缺省用 '' 表示“无区域/无组织”的合法命名空间，与旧未绑定历史（NULL/undefined）严格区分。 */
export interface DecisionDomain {
  readonly orgId: string;
  readonly regionId: string;
}

function tokenOrEmpty(value: string): boolean {
  return value === '' || token(value);
}

/** 解析可信域：只接受合法 token 或空串（无区域合法域）；非法值、非字符串一律 DECISION_EVIDENCE_INVALID。 */
export function resolveDecisionDomain(orgId: string | undefined, regionId: string | undefined): DecisionDomain {
  const org = orgId ?? '';
  const region = regionId ?? '';
  if (typeof org !== 'string' || typeof region !== 'string' || !tokenOrEmpty(org) || !tokenOrEmpty(region)) invalid();
  return Object.freeze({ orgId: org, regionId: region });
}

/** 原始域命中判定：只有显式绑定且逐字相等的域（含合法空串 ''）才命中；未绑定（NULL/undefined）永不命中。 */
export function matchesDecisionDomain(storedOrgId: unknown, storedRegionId: unknown, expected: DecisionDomain): boolean {
  return typeof storedOrgId === 'string' && typeof storedRegionId === 'string'
    && storedOrgId === expected.orgId && storedRegionId === expected.regionId;
}

export interface DecisionEvidenceFilter {
  projectId?: string;
  runId?: string;
  roleId?: string;
  visitId?: string;
  formId?: string;
  fieldName?: string;
  objectType?: DecisionObjectType;
  businessObjectId?: string;
  version?: string;
  revision?: number;
  sha256?: string;
  decision?: DecisionValue;
  state?: DecisionState;
  knowledgeEntryId?: string;
}

export interface DecisionEffectRow {
  evidenceId: string;
  projectId: string;
  runId: string;
  roleId: string;
  decision: DecisionValue;
  reasonCode: DecisionReasonCode;
  knowledgeRef: DecisionEvidenceKnowledgeRef;
  target: DecisionEvidenceTarget;
  usageEventKinds: readonly DecisionUsageKind[];
  nextRoundCheck: DecisionNextRoundCheck;
  receipt: NextRoundReceipt | null;
  retracted: boolean;
  effect: NextRoundOutcome | 'NOT_PROVEN';
  effectNotProven: boolean;
  correctionId?: string;
}

export interface AutoCaptureRejection {
  allowed: false;
  code: typeof AUTO_CAPTURE_FORBIDDEN;
  clueOnly: true;
  route: 'EL-11_REDACTED_CLUE_MANUAL_REVIEW';
  source: OrdinaryInputSource;
}

export type DecisionKnowledgeResolver = (
  entryId: string,
) => { revision: number; contentDigest: string; scope: DecisionKnowledgeScope } | undefined;

export interface DecisionEvidenceLedgerOptions {
  /** 权威知识库查询器：出现时校验知识条目修订、摘要与范围一致（按当前有效修订，用于提交）。 */
  resolveKnowledge?: DecisionKnowledgeResolver;
  /** CR04/CR05：修订级存档解析器——撤回按原已验证存档的精确 revision 核 digest+scope，不取最新修订。 */
  resolveKnowledgeRevision?: (entryId: string, revision: number) =>
    { contentDigest: string; scope: DecisionKnowledgeScope } | undefined;
  /** DE-02：下一轮验证回执的独立服务端只读查证端口（仅由可信装配注入，不接收请求自带认证/请求事实回显）。 */
  nextRoundAuthority?: NextRoundAuthorityLookup;
  /** DE-02：受信域（服务端装配注入），与权威查证记录 orgId/regionId 精确比对；缺省 '' 表示未绑定域。 */
  trustedOrganizationId?: string;
  trustedRegion?: string;
}

export interface RetractEvidenceInput {
  idempotencyKey: string;
  sourceEventId: string;
  observedAt: string;
  rationale?: string;
  correctionId?: string;
}

export interface DecisionEvidenceLedger {
  submit(input: unknown, options: DecisionEvidenceOptions): { record: DecisionEvidence; duplicate: boolean };
  retract(
    evidenceId: string,
    input: RetractEvidenceInput,
    options: DecisionEvidenceOptions,
  ): { record: DecisionEvidence; duplicate: boolean; retractsEvidenceId?: string };
  recordNextRoundReceipt(receipt: unknown): NextRoundReceipt;
  get(evidenceId: string): DecisionEvidence | undefined;
  list(): readonly DecisionEvidence[];
  query(filter?: DecisionEvidenceFilter): readonly DecisionEvidence[];
  effectView(filter?: DecisionEvidenceFilter): readonly DecisionEffectRow[];
  assertEffectClaim(evidenceId: string, claim: 'EFFECTIVE' | 'IMPROVED'): void;
  update(...args: unknown[]): never;
  remove(...args: unknown[]): never;
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const VERSION_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const ABSOLUTE_PATH = /(?:^|[\s"'`(])(?:[A-Za-z]:\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

function invalid(): never {
  throw new Error(DECISION_EVIDENCE_INVALID);
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/** 封闭键集合：未知键、缺必填、显式 undefined、访问器属性一律拒绝（导出供 PG 存储层撤回路径复用）。 */
export function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const own = Reflect.ownKeys(value);
  const allowed = new Set<string>([...required, ...optional]);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of own) {
    if (typeof key !== 'string' || !allowed.has(key)) return false;
    const descriptor = descriptors[key];
    if (!descriptor || !('value' in descriptor) || descriptor.value === undefined) return false;
  }
  return required.every((key) => descriptors[key] !== undefined);
}

function token(value: unknown, max?: number): value is string {
  if (typeof value !== 'string') return false;
  if (max !== undefined && value.length > max) return false;
  return TOKEN.test(value);
}

function versionToken(value: unknown): value is string {
  return typeof value === 'string' && VERSION_TOKEN.test(value);
}

function sha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256.test(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && ISO_TIME.test(value) && !Number.isNaN(Date.parse(value));
}

function nowMs(value: string | Date | undefined): number {
  if (value === undefined) return Date.now();
  const parsed = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(parsed)) invalid();
  return parsed;
}

/** 脱敏自由文本：限长、拒绝控制字符/长数字串/绝对路径，空文本拒绝。 */
function safeFreeText(value: unknown, max: number): string {
  if (typeof value !== 'string') invalid();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) invalid();
  if (CONTROL_CHARS.test(trimmed) || /\d{12,}/.test(trimmed) || ABSOLUTE_PATH.test(trimmed)) invalid();
  return trimmed;
}

function parseTarget(value: unknown): DecisionEvidenceTarget {
  if (!isPlain(value)) invalid();
  if (!exactKeys(value, ['objectType', 'businessObjectId', 'version', 'revision', 'sha256'],
    ['visitId', 'formId', 'fieldName'])) invalid();
  if (!(DECISION_OBJECT_TYPES as readonly unknown[]).includes(value.objectType)) invalid();
  if (!token(value.businessObjectId) || !versionToken(value.version) || !positiveInteger(value.revision) || !sha256(value.sha256))
    invalid();
  for (const key of ['visitId', 'formId', 'fieldName'] as const) {
    if (value[key] !== undefined && !token(value[key])) invalid();
  }
  return freeze({
    objectType: value.objectType as DecisionObjectType,
    businessObjectId: value.businessObjectId as string,
    version: value.version as string,
    revision: value.revision as number,
    sha256: (value.sha256 as string).toLowerCase(),
    ...(value.visitId !== undefined ? { visitId: value.visitId as string } : {}),
    ...(value.formId !== undefined ? { formId: value.formId as string } : {}),
    ...(value.fieldName !== undefined ? { fieldName: value.fieldName as string } : {}),
  });
}

function parseKnowledgeRef(value: unknown): DecisionEvidenceKnowledgeRef {
  if (!isPlain(value) || !exactKeys(value, ['entryId', 'revision', 'contentDigest', 'scope'])) invalid();
  if (!token(value.entryId) || !positiveInteger(value.revision) || !sha256(value.contentDigest)) invalid();
  if (!(DECISION_KNOWLEDGE_SCOPES as readonly unknown[]).includes(value.scope)) invalid();
  return freeze({
    entryId: value.entryId as string,
    revision: value.revision as number,
    contentDigest: (value.contentDigest as string).toLowerCase(),
    scope: value.scope as DecisionKnowledgeScope,
  });
}

function parseNextRoundCheck(value: unknown): DecisionNextRoundCheck {
  if (!isPlain(value) || !exactKeys(value, ['plannedRoundId', 'criterionId', 'status'])) invalid();
  if (!token(value.plannedRoundId) || !token(value.criterionId)) invalid();
  if (!(DECISION_NEXT_ROUND_STATUSES as readonly unknown[]).includes(value.status)) invalid();
  return freeze({
    plannedRoundId: value.plannedRoundId as string,
    criterionId: value.criterionId as string,
    status: value.status as DecisionNextRoundStatus,
  });
}

function parseUsageEvents(value: unknown): readonly DecisionUsageEventRef[] {
  if (!Array.isArray(value) || value.length > 64) invalid();
  const out: DecisionUsageEventRef[] = [];
  for (const raw of value) {
    if (!isPlain(raw) || !exactKeys(raw, ['kind', 'eventId', 'runId'])) invalid();
    if (!(DECISION_USAGE_KINDS as readonly unknown[]).includes(raw.kind)) invalid();
    if (!token(raw.eventId) || !token(raw.runId)) invalid();
    out.push(freeze({ kind: raw.kind as DecisionUsageKind, eventId: raw.eventId as string, runId: raw.runId as string }));
  }
  return Object.freeze(out);
}

function resolveRationaleLimit(options: DecisionEvidenceOptions): number {
  const limit = options.maxRationaleLength ?? DECISION_RATIONALE_MAX;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > DECISION_RATIONALE_MAX) invalid();
  return limit;
}

function resolveTrustedRole(options: unknown): { trustedRole: string; trustedProjectId?: string; trustedRegion?: string } {
  if (!isPlain(options)) invalid();
  if (!token(options.trustedRole)) invalid();
  if (options.trustedProjectId !== undefined && !token(options.trustedProjectId)) invalid();
  if (options.trustedRegion !== undefined && !token(options.trustedRegion)) invalid();
  return {
    trustedRole: options.trustedRole as string,
    ...(options.trustedProjectId !== undefined ? { trustedProjectId: options.trustedProjectId as string } : {}),
    ...(options.trustedRegion !== undefined ? { trustedRegion: options.trustedRegion as string } : {}),
  };
}

const REQUIRED_KEYS = [
  'schemaVersion', 'evidenceId', 'idempotencyKey', 'runId', 'projectId', 'scenarioId',
  'target', 'knowledgeRef', 'decision', 'reasonCode', 'rationale', 'nextRoundCheck',
  'usageEvents', 'observedAt', 'sourceEventId', 'state',
] as const;

/** 封闭校验并返回规范化副本；roleId 只能来自 options.trustedRole，输入出现 roleId 视为未知键拒绝。 */
export function validateDecisionEvidence(input: unknown, options: DecisionEvidenceOptions): DecisionEvidence {
  if (!isPlain(options)) invalid();
  const trusted = resolveTrustedRole(options);
  const limit = resolveRationaleLimit(options);
  const clock = nowMs(options.now);
  if (!isPlain(input) || !exactKeys(input, REQUIRED_KEYS, ['correctionId'])) invalid();
  const raw = input as Record<string, unknown>;
  if (raw.schemaVersion !== DECISION_EVIDENCE_SCHEMA_VERSION) invalid();
  if (!token(raw.evidenceId) || !token(raw.idempotencyKey)) invalid();
  if (!token(raw.runId) || !token(raw.projectId) || !token(raw.scenarioId)) invalid();
  if (trusted.trustedProjectId !== undefined && trusted.trustedProjectId !== raw.projectId) invalid();
  const target = parseTarget(raw.target);
  const knowledgeRef = parseKnowledgeRef(raw.knowledgeRef);
  if (!(DECISION_VALUES as readonly unknown[]).includes(raw.decision)) invalid();
  if (!(DECISION_REASON_CODES as readonly unknown[]).includes(raw.reasonCode)) invalid();
  const rationale = safeFreeText(raw.rationale, limit);
  const nextRoundCheck = parseNextRoundCheck(raw.nextRoundCheck);
  const usageEvents = parseUsageEvents(raw.usageEvents);
  if (raw.correctionId !== undefined && !token(raw.correctionId)) invalid();
  if (!timestamp(raw.observedAt)) invalid();
  if (Date.parse(raw.observedAt as string) > clock) invalid();
  if (!token(raw.sourceEventId)) invalid();
  if (!(DECISION_STATES as readonly unknown[]).includes(raw.state)) invalid();
  return freeze({
    schemaVersion: DECISION_EVIDENCE_SCHEMA_VERSION,
    evidenceId: raw.evidenceId as string,
    idempotencyKey: raw.idempotencyKey as string,
    runId: raw.runId as string,
    projectId: raw.projectId as string,
    scenarioId: raw.scenarioId as string,
    roleId: trusted.trustedRole,
    target,
    knowledgeRef,
    decision: raw.decision as DecisionValue,
    reasonCode: raw.reasonCode as DecisionReasonCode,
    rationale,
    nextRoundCheck,
    usageEvents,
    ...(raw.correctionId !== undefined ? { correctionId: raw.correctionId as string } : {}),
    observedAt: raw.observedAt as string,
    sourceEventId: raw.sourceEventId as string,
    state: raw.state as DecisionState,
  });
}

/** DE-01：新决策提交（非幂等重放/非撤回）只允许未验证初态 nextRoundCheck.status === PENDING。
 *  普通提交不得自报 PASSED/FAILED/NOT_RUN；历史记录的解析、同请求重放与撤回不调用本断言，不误伤旧记录。
 *  内存账本与 PG 存储层共用本判定，避免两处口径漂移。 */
export function assertNewDecisionInitialState(record: DecisionEvidence): void {
  if (record.nextRoundCheck.status !== DECISION_NEW_SUBMIT_STATUS) invalid();
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

/** 幂等比较只看业务内容，记录编号由账本分配后不参与比较。
 *  PG 侧（pg/store/decision-evidence.ts）从行重建记录后用同一指纹做幂等比较，禁止另写指纹。 */
export function contentFingerprint(record: DecisionEvidence): string {
  const { evidenceId: _evidenceId, ...rest } = record;
  return JSON.stringify(rest);
}

function matchesFilter(record: DecisionEvidence, filter: DecisionEvidenceFilter): boolean {
  if (filter.projectId !== undefined && record.projectId !== filter.projectId) return false;
  if (filter.runId !== undefined && record.runId !== filter.runId) return false;
  if (filter.roleId !== undefined && record.roleId !== filter.roleId) return false;
  if (filter.objectType !== undefined && record.target.objectType !== filter.objectType) return false;
  if (filter.businessObjectId !== undefined && record.target.businessObjectId !== filter.businessObjectId) return false;
  if (filter.version !== undefined && record.target.version !== filter.version) return false;
  if (filter.revision !== undefined && record.target.revision !== filter.revision) return false;
  if (filter.sha256 !== undefined && record.target.sha256 !== filter.sha256.toLowerCase()) return false;
  if (filter.visitId !== undefined && record.target.visitId !== filter.visitId) return false;
  if (filter.formId !== undefined && record.target.formId !== filter.formId) return false;
  if (filter.fieldName !== undefined && record.target.fieldName !== filter.fieldName) return false;
  if (filter.decision !== undefined && record.decision !== filter.decision) return false;
  if (filter.state !== undefined && record.state !== filter.state) return false;
  if (filter.knowledgeEntryId !== undefined && record.knowledgeRef.entryId !== filter.knowledgeEntryId) return false;
  return true;
}

function receiptKey(evidenceId: string, plannedRoundId: string, criterionId: string): string {
  return `${evidenceId}|${plannedRoundId}|${criterionId}`;
}

/** 回执封闭解析（导出供 PG 存储层复用，语义与内存账一致）。 */
export function parseReceipt(value: unknown): NextRoundReceipt {
  if (!isPlain(value) || !exactKeys(value, ['evidenceId', 'plannedRoundId', 'criterionId', 'outcome', 'receiptId', 'observedAt']))
    invalid();
  if (!token(value.evidenceId) || !token(value.plannedRoundId) || !token(value.criterionId) || !token(value.receiptId))
    invalid();
  if (!(NEXT_ROUND_OUTCOMES as readonly unknown[]).includes(value.outcome)) invalid();
  if (!timestamp(value.observedAt)) invalid();
  return freeze({
    evidenceId: value.evidenceId as string,
    plannedRoundId: value.plannedRoundId as string,
    criterionId: value.criterionId as string,
    outcome: value.outcome as NextRoundOutcome,
    receiptId: value.receiptId as string,
    observedAt: value.observedAt as string,
  });
}

/** 内存追加账：接口与 PG 表 knowledge_decision_evidence / feedback_inbox 对应。 */
export function createDecisionEvidenceLedger(options: DecisionEvidenceLedgerOptions = {}): DecisionEvidenceLedger {
  const resolver = options.resolveKnowledge;
  const authority = options.nextRoundAuthority;
  if (options.trustedOrganizationId !== undefined && !token(options.trustedOrganizationId)) invalid();
  if (options.trustedRegion !== undefined && !token(options.trustedRegion)) invalid();
  // DE04/CR01-03：账本固定单一受信域；提交/撤回的受信 region 若显式给出必须与账本域一致，
  // 缺省沿用账本域（绝不把别的受信域记录塞进本账本，去重/撤回/回执/效果全程同域）。
  const authorityDomain = resolveDecisionDomain(options.trustedOrganizationId, options.trustedRegion);
  const assertTrustedDomain = (trusted: { trustedRegion?: string }): void => {
    if (trusted.trustedRegion !== undefined && trusted.trustedRegion !== authorityDomain.regionId) invalid();
  };
  const byId = new Map<string, DecisionEvidence>();
  const byKey = new Map<string, DecisionEvidence>();
  const receipts = new Map<string, NextRoundReceipt>();
  const retracts = new Map<string, string>();
  const retracted = new Set<string>();

  const verifyKnowledge = (record: DecisionEvidence): void => {
    // DE-01：新提交必须有权威知识解析器；缺解析器不再默认放行（无权威来源不得写入）。
    if (!resolver) invalid();
    const authoritative = resolver(record.knowledgeRef.entryId);
    if (!authoritative) invalid();
    if (authoritative.revision !== record.knowledgeRef.revision
      || authoritative.contentDigest.toLowerCase() !== record.knowledgeRef.contentDigest
      || authoritative.scope !== record.knowledgeRef.scope) invalid();
  };

  /** CR03：存档核验（重放/撤回共用）——精确 revision+digest+scope，绝不拿撤回副本与原记录自比。
   *  有修订级解析器时按真实存档行；无修订级解析器时只认当前权威解析器仍精确落在被引用的同一
   *  revision+digest+scope（老记录唯一可证明才兼容）；无解析器/已升级/摘要或范围不符一律安全拒绝。 */
  const verifyArchived = (ref: DecisionEvidenceKnowledgeRef): void => {
    if (options.resolveKnowledgeRevision) {
      const archived = options.resolveKnowledgeRevision(ref.entryId, ref.revision);
      if (!archived) invalid();
      if (archived.contentDigest.toLowerCase() !== ref.contentDigest || archived.scope !== ref.scope) invalid();
      return;
    }
    if (!resolver) invalid();
    const current = resolver(ref.entryId);
    if (!current) invalid();
    if (current.revision !== ref.revision
      || current.contentDigest.toLowerCase() !== ref.contentDigest
      || current.scope !== ref.scope) invalid();
  };

  const effectRows = (filter: DecisionEvidenceFilter): readonly DecisionEffectRow[] => {
    const rows: DecisionEffectRow[] = [];
    for (const record of [...byId.values()]) {
      if (!matchesFilter(record, filter)) continue;
      const receipt = receipts.get(receiptKey(record.evidenceId, record.nextRoundCheck.plannedRoundId,
        record.nextRoundCheck.criterionId)) ?? null;
      const isRetracted = retracted.has(record.evidenceId) || record.state === 'RETRACTED';
      // DE-02：效果读取同样核权威来源；未接/失效/撤回/旧无证回执一律 NOT_PROVEN（存量无来源效果不虚报）。
      const proofValid = receipt !== null
        && hasValidNextRoundAuthority(authority, { decision: record, receipt, orgId: authorityDomain.orgId, regionId: authorityDomain.regionId });
      const improved = !isRetracted && record.decision === 'ADOPTED' && receipt !== null && proofValid && receipt.outcome === 'IMPROVED';
      const notImproved = !isRetracted && record.decision === 'ADOPTED' && receipt !== null && proofValid && receipt.outcome === 'NOT_IMPROVED';
      const effect: DecisionEffectRow['effect'] = improved ? 'IMPROVED' : notImproved ? 'NOT_IMPROVED' : 'NOT_PROVEN';
      rows.push(freeze({
        evidenceId: record.evidenceId,
        projectId: record.projectId,
        runId: record.runId,
        roleId: record.roleId,
        decision: record.decision,
        reasonCode: record.reasonCode,
        knowledgeRef: record.knowledgeRef,
        target: record.target,
        usageEventKinds: Object.freeze(record.usageEvents.map((event) => event.kind)),
        nextRoundCheck: record.nextRoundCheck,
        receipt,
        retracted: isRetracted,
        effect,
        effectNotProven: !improved && !notImproved,
        ...(record.correctionId !== undefined ? { correctionId: record.correctionId } : {}),
      }));
    }
    return Object.freeze(rows);
  };

  /** DEC1C4A2：同键命中先比对项目/岗位、再比对持久原ID绑定、后比指纹——撤回路径要求 retracts 映射
   *  与本次目标逐字一致（同键换目标/普通行缺绑定均 IDEMPOTENCY_KEY_REUSED，防同指纹误 ACK）；
   *  普通提交路径要求命中行无撤回绑定。命中/新写在撤回路径附带 retractsEvidenceId（仅由实写绑定取得）。 */
  const store = (record: DecisionEvidence, retractsId?: string):
    { record: DecisionEvidence; duplicate: boolean; retractsEvidenceId?: string } => {
    const existing = byKey.get(record.idempotencyKey);
    if (existing) {
      if (existing.projectId !== record.projectId || existing.roleId !== record.roleId) invalid();
      const heldTarget = retracts.get(existing.evidenceId);
      if (heldTarget !== retractsId) throw new Error(IDEMPOTENCY_KEY_REUSED);
      if (contentFingerprint(existing) !== contentFingerprint(record)) throw new Error(IDEMPOTENCY_KEY_REUSED);
      return {
        record: existing,
        duplicate: true,
        ...(heldTarget !== undefined ? { retractsEvidenceId: heldTarget } : {}),
      };
    }
    if (byId.has(record.evidenceId)) invalid();
    byKey.set(record.idempotencyKey, record);
    byId.set(record.evidenceId, record);
    if (retractsId !== undefined) {
      retracts.set(record.evidenceId, retractsId);
      retracted.add(retractsId);
    }
    return { record, duplicate: false, ...(retractsId !== undefined ? { retractsEvidenceId: retractsId } : {}) };
  };

  return {
    submit(input, submitOptions) {
      const trusted = resolveTrustedRole(submitOptions);
      assertTrustedDomain(trusted);
      if (!isPlain(input)) invalid();
      const withId = input.evidenceId === undefined ? { ...input, evidenceId: randomUUID() } : input;
      const record = validateDecisionEvidence(withId, { ...submitOptions, ...trusted });
      if (record.state !== 'ACTIVE') invalid();
      // CR04/CR05：同请求重放按原已验证存档的精确 revision+digest+scope 核实（幂等键命中即返回原编号，
      // 不按当前最新修订拒）；新提交仍必须引用当前有效修订，不得凭旧修订冒充当前有效。
      const existing = byKey.get(record.idempotencyKey);
      if (existing) {
        if (existing.projectId !== record.projectId || existing.roleId !== record.roleId) invalid();
        // DEC1C4A2R：普通提交早退显式核持久撤回映射——命中行带撤回绑定即拒绝（有绑定即 REUSED，
        // 不依赖 state 入指纹的隐式保证）；指纹与撤回路径语义不变。
        if (retracts.has(existing.evidenceId)) throw new Error(IDEMPOTENCY_KEY_REUSED);
        if (contentFingerprint(existing) !== contentFingerprint(record)) throw new Error(IDEMPOTENCY_KEY_REUSED);
        verifyArchived(existing.knowledgeRef);
        return { record: existing, duplicate: true };
      }
      // DE-01：仅新提交限制未验证初态 PENDING 并核当前有效知识；幂等重放走上方的存档核验，不重复限制。
      assertNewDecisionInitialState(record);
      verifyKnowledge(record);
      return store(record);
    },
    retract(evidenceId, input, retractOptions) {
      const original = byId.get(evidenceId);
      if (!original) invalid();
      const trusted = resolveTrustedRole(retractOptions);
      assertTrustedDomain(trusted);
      if (trusted.trustedRole !== original.roleId) invalid();
      if (trusted.trustedProjectId !== undefined && trusted.trustedProjectId !== original.projectId) invalid();
      if (!isPlain(input)) invalid();
      if (!exactKeys(input, ['idempotencyKey', 'sourceEventId', 'observedAt'], ['rationale', 'correctionId'])) invalid();
      const copy: Record<string, unknown> = {
        schemaVersion: original.schemaVersion,
        evidenceId: randomUUID(),
        idempotencyKey: input.idempotencyKey,
        runId: original.runId,
        projectId: original.projectId,
        scenarioId: original.scenarioId,
        target: original.target,
        knowledgeRef: original.knowledgeRef,
        decision: original.decision,
        reasonCode: original.reasonCode,
        rationale: input.rationale ?? original.rationale,
        nextRoundCheck: original.nextRoundCheck,
        usageEvents: original.usageEvents,
        ...(input.correctionId !== undefined
          ? { correctionId: input.correctionId }
          : original.correctionId !== undefined ? { correctionId: original.correctionId } : {}),
        observedAt: input.observedAt,
        sourceEventId: input.sourceEventId,
        state: 'RETRACTED',
      };
      const record = validateDecisionEvidence(copy, { ...retractOptions, ...trusted });
      // CR04/CR05/CR03：撤回按原已验证存档的精确 revision+digest+scope 核实，不取最新修订、不跳过校验；
      // 无修订级解析器时按权威当前解析器唯一可证明才兼容，绝不以副本与原行自比放行（与 PG 同语义）。
      verifyArchived(record.knowledgeRef);
      return store(record, original.evidenceId);
    },
    /** DE-01 回执独立可信来源契约（仅核对，不虚构来源、不新增公开写口）：
     *  回执是 effect 判为 IMPROVED 的唯一依据，必须由独立于决策提交方的受信下一轮验证执行方签发，至少需：
     *  (a) 与 (evidenceId, plannedRoundId, criterionId) 精确绑定；(b) 签发主体经服务端受信来源认证、
     *  run/项目/租户归属可核且与提交方隔离；(c) observedAt 来自受信执行记录且不早于决策时间；
     *  (d) receiptId 对应可核验的验证执行记录/摘要（防重放与改写）。当前实现只做形状/绑定/幂等与追加校验，
     *  来源认证尚未装配；RETRIEVED/USED 与纠错「操作发生」事实均不得当改善。 */
    recordNextRoundReceipt(receiptValue) {
      const receipt = parseReceipt(receiptValue);
      const record = byId.get(receipt.evidenceId);
      if (!record) invalid();
      // DE-02：已撤回/非 ACTIVE 决策不得再补回执（撤回拒写）。
      if (record.state !== 'ACTIVE' || retracted.has(record.evidenceId)) invalid();
      if (record.nextRoundCheck.plannedRoundId !== receipt.plannedRoundId
        || record.nextRoundCheck.criterionId !== receipt.criterionId) invalid();
      if (Date.parse(receipt.observedAt) < Date.parse(record.observedAt)) invalid();
      const key = receiptKey(receipt.evidenceId, receipt.plannedRoundId, receipt.criterionId);
      const expectation = {
        decision: record,
        receipt,
        orgId: authorityDomain.orgId,
        regionId: authorityDomain.regionId,
      };
      const existing = receipts.get(key);
      if (existing) {
        if (JSON.stringify(existing) !== JSON.stringify(receipt)) throw new Error(IDEMPOTENCY_KEY_REUSED);
        // DE-02：重复重放同样核权威来源；失效/撤回/未接一律拒写，不因幂等命中跳过。
        verifyNextRoundAuthority(authority, expectation);
        return existing;
      }
      // DE-02：写入必须由独立服务端查证端口按 receiptId 反查并逐项核对；未接/失效/撤回/冒报/同轮成功拒写。
      verifyNextRoundAuthority(authority, expectation);
      receipts.set(key, receipt);
      return receipt;
    },
    get(evidenceId) {
      return byId.get(evidenceId);
    },
    list() {
      return Object.freeze([...byId.values()]);
    },
    query(filter = {}) {
      return Object.freeze([...byId.values()].filter((record) => matchesFilter(record, filter)));
    },
    effectView(filter = {}) {
      return effectRows(filter);
    },
    assertEffectClaim(evidenceId, claim) {
      if (claim !== 'EFFECTIVE' && claim !== 'IMPROVED') invalid();
      const row = effectRows({}).find((item) => item.evidenceId === evidenceId);
      if (!row || row.effectNotProven || row.effect !== 'IMPROVED') invalid();
    },
    update() {
      throw new Error(OVERWRITE_NOT_ALLOWED);
    },
    remove() {
      throw new Error(OVERWRITE_NOT_ALLOWED);
    },
  };
}

/** 普通评论/普通失败/模型输出一律不得自动生成学习候选；只返回拒绝码，按 EL-11 另案人工核实线索。 */
export function guardOrdinaryInput(source: unknown): AutoCaptureRejection {
  if (typeof source !== 'string' || !(ORDINARY_INPUT_SOURCES as readonly string[]).includes(source)) invalid();
  return Object.freeze({
    allowed: false,
    code: AUTO_CAPTURE_FORBIDDEN,
    clueOnly: true,
    route: 'EL-11_REDACTED_CLUE_MANUAL_REVIEW',
    source: source as OrdinaryInputSource,
  });
}

/** 普通评论不解析内容、不生成候选，固定返回拒绝结果。 */
export function assertNoAutoCaptureFromComment(input: unknown): AutoCaptureRejection {
  void input;
  return guardOrdinaryInput('comment');
}

/** 开关 DECISION_EVIDENCE_V1 默认关。 */
export function decisionEvidenceV1Enabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.DECISION_EVIDENCE_V1;
  return value === '1' || value === 'true';
}
