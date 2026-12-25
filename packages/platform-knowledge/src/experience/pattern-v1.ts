/** EL-10 ExperiencePattern v1 安全结构与旧版兼容。
 *  - 自带封闭校验（不改 safety.ts 放宽任意键）：未知键、未知版本、超长自由文本一律拒绝。
 *  - 缺条件/证据/失效条件/反例的泛化模式不得进入验证；旧版只读并标 legacy。
 *  - 冲突仅把 ACTIVE 降为 CANDIDATE（其他状态原样保留）并产生 KNOWLEDGE_CONFLICT_SUSPECTED 事件，不覆盖旧条目、不自动合并。 */
import type { DecisionReasonCode } from '../feedback/decision-evidence-v1.js';
import { DECISION_REASON_CODES } from '../feedback/decision-evidence-v1.js';

export const EXPERIENCE_PATTERN_SCHEMA_VERSION = 'experience-pattern/v1';
export const PATTERN_SCHEMA_UNSUPPORTED = 'PATTERN_SCHEMA_UNSUPPORTED';
export const PATTERN_SCHEMA_INVALID = 'PATTERN_SCHEMA_INVALID';
export const KNOWLEDGE_CONFLICT_SUSPECTED = 'KNOWLEDGE_CONFLICT_SUSPECTED';
export const PATTERN_TEXT_MAX = 2000;
export const PATTERN_ITEM_TEXT_MAX = 1000;
export const PATTERN_LIST_MAX = 16;
export const PATTERN_EVIDENCE_MAX = 32;

export const PATTERN_RISK_LEVELS = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type PatternRiskLevel = (typeof PATTERN_RISK_LEVELS)[number];
export const PATTERN_STATUSES = ['CANDIDATE', 'ACTIVE', 'REVOKED', 'SUPERSEDED', 'CONFLICT'] as const;
export type PatternStatus = (typeof PATTERN_STATUSES)[number];
export const PATTERN_CONDITION_KEYS = ['edc', 'version', 'visit', 'form', 'field', 'rule'] as const;
export type PatternConditionKey = (typeof PATTERN_CONDITION_KEYS)[number];

export interface PatternScope {
  orgId: string;
  regionId: string;
  projectId: string;
  shared: boolean;
  sceneId: string;
  roleScope: readonly string[];
}

export type PatternCondition = Partial<Record<PatternConditionKey, string>>;

export interface PatternEvidenceRef {
  evidenceId: string;
  digest: string;
}

export interface PatternConflictRef {
  patternId: string;
  revision: number;
}

export interface PatternCorrectionMapping {
  field: string;
  from: string;
  to: string;
  reasonCode: DecisionReasonCode;
  evidenceRef: string;
}

export interface PatternSyntheticCase {
  input: string;
  expected: string;
}

export interface ExperiencePatternV1 {
  schemaVersion: typeof EXPERIENCE_PATTERN_SCHEMA_VERSION;
  patternId: string;
  revision: number;
  sourceCaseIds: readonly string[];
  scope: PatternScope;
  riskLevel: PatternRiskLevel;
  condition: PatternCondition;
  why: string;
  how: string;
  counterexamples: readonly string[];
  invalidWhen: readonly string[];
  validFrom: string;
  expiresAt: string;
  evidenceRefs: readonly PatternEvidenceRef[];
  conflictsWith: readonly PatternConflictRef[];
  correctionMapping: PatternCorrectionMapping;
  validationStrategy: string;
  limitations: readonly string[];
  syntheticCases: readonly PatternSyntheticCase[];
  status: PatternStatus;
}

export interface ValidationEligibility {
  eligible: boolean;
  reasons: readonly string[];
}

export interface ConflictEvent {
  code: typeof KNOWLEDGE_CONFLICT_SUSPECTED;
  patternId: string;
  revision: number;
  reason: 'EXPLICIT' | 'SAME_TOPIC';
  against: readonly PatternConflictRef[];
}

export interface ConflictCheckResult {
  pattern: ExperiencePatternV1;
  conflict: boolean;
  event: ConflictEvent | null;
}

export interface LegacyPatternView {
  legacy: true;
  readOnly: true;
  status: 'LEGACY';
  schemaVersion: null;
  activatable: false;
  eligibleForValidation: false;
  record: Readonly<Record<string, unknown>>;
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const ABSOLUTE_PATH = /(?:^|[\s"'`(])(?:[A-Za-z]:\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

function schemaInvalid(): never {
  throw new Error(PATTERN_SCHEMA_INVALID);
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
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

function token(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.test(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** 真实日历/时刻校验：4 位年 ISO 8601，保留 1-6 位小数秒与合法 ±hh:mm 偏移，拒绝 2-30/4-31 等溢出与越界时刻。 */
function timestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 40) return false;
  const match = ISO_TIME.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && leap ? 29 : (MONTH_DAYS[month - 1] ?? 0);
  if (day > maxDay || hour > 23 || minute > 59 || second > 59) return false;
  if (match[8] !== undefined && (Number(match[9]) > 23 || Number(match[10]) > 59)) return false;
  return true;
}

/** 限长且拒绝敏感标记的自由文本（why/how/why-like 字段统一上限）。 */
function boundedText(value: unknown, max = PATTERN_ITEM_TEXT_MAX): string {
  if (typeof value !== 'string') schemaInvalid();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) schemaInvalid();
  if (CONTROL_CHARS.test(trimmed) || /\d{12,}/.test(trimmed) || ABSOLUTE_PATH.test(trimmed)) schemaInvalid();
  return trimmed;
}

function stringList(value: unknown, max: number, required: boolean): readonly string[] {
  if (!Array.isArray(value) || value.length > max || (required && value.length === 0)) schemaInvalid();
  return Object.freeze(value.map((item) => boundedText(item)));
}

function parseScope(value: unknown): PatternScope {
  if (!isPlain(value) || !exactKeys(value, ['orgId', 'regionId', 'projectId', 'shared', 'sceneId', 'roleScope']))
    schemaInvalid();
  if (!token(value.orgId) || !token(value.regionId) || !token(value.projectId) || !token(value.sceneId)) schemaInvalid();
  // shared 必须显式布尔，不接受字符串/缺省推断为共享。
  if (typeof value.shared !== 'boolean') schemaInvalid();
  const roles = stringList(value.roleScope, PATTERN_LIST_MAX, true);
  if (roles.some((role) => !token(role))) schemaInvalid();
  return Object.freeze({
    orgId: value.orgId as string,
    regionId: value.regionId as string,
    projectId: value.projectId as string,
    shared: value.shared,
    sceneId: value.sceneId as string,
    roleScope: Object.freeze([...new Set(roles)]),
  });
}

function parseCondition(value: unknown): PatternCondition {
  if (!isPlain(value)) schemaInvalid();
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > PATTERN_CONDITION_KEYS.length) schemaInvalid();
  const out: Record<string, string> = {};
  for (const key of keys) {
    if (!(PATTERN_CONDITION_KEYS as readonly string[]).includes(key)) schemaInvalid();
    if (!token(value[key])) schemaInvalid();
    out[key] = value[key] as string;
  }
  return Object.freeze(out) as PatternCondition;
}

function parseEvidenceRefs(value: unknown): readonly PatternEvidenceRef[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > PATTERN_EVIDENCE_MAX) schemaInvalid();
  const out: PatternEvidenceRef[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!isPlain(raw) || !exactKeys(raw, ['evidenceId', 'digest'])) schemaInvalid();
    if (!token(raw.evidenceId) || typeof raw.digest !== 'string' || !SHA256.test(raw.digest)) schemaInvalid();
    if (seen.has(raw.evidenceId)) schemaInvalid();
    seen.add(raw.evidenceId);
    out.push(Object.freeze({ evidenceId: raw.evidenceId, digest: raw.digest.toLowerCase() }));
  }
  return Object.freeze(out);
}

function parseConflictsWith(value: unknown): readonly PatternConflictRef[] {
  if (!Array.isArray(value) || value.length > PATTERN_LIST_MAX) schemaInvalid();
  const out: PatternConflictRef[] = [];
  for (const raw of value) {
    if (!isPlain(raw) || !exactKeys(raw, ['patternId', 'revision'])) schemaInvalid();
    if (!token(raw.patternId) || !positiveInteger(raw.revision)) schemaInvalid();
    if (out.some((held) => held.patternId === raw.patternId && held.revision === raw.revision)) schemaInvalid();
    out.push(Object.freeze({ patternId: raw.patternId, revision: raw.revision }));
  }
  return Object.freeze(out);
}

function parseCorrectionMapping(value: unknown, evidenceIds: ReadonlySet<string>): PatternCorrectionMapping {
  if (!isPlain(value) || !exactKeys(value, ['field', 'from', 'to', 'reasonCode', 'evidenceRef'])) schemaInvalid();
  if (!token(value.field)) schemaInvalid();
  const from = boundedText(value.from);
  const to = boundedText(value.to);
  if (!(DECISION_REASON_CODES as readonly unknown[]).includes(value.reasonCode)) schemaInvalid();
  if (!token(value.evidenceRef) || !evidenceIds.has(value.evidenceRef)) schemaInvalid();
  return Object.freeze({
    field: value.field,
    from,
    to,
    reasonCode: value.reasonCode as DecisionReasonCode,
    evidenceRef: value.evidenceRef,
  });
}

function parseSyntheticCases(value: unknown): readonly PatternSyntheticCase[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > PATTERN_LIST_MAX) schemaInvalid();
  const out: PatternSyntheticCase[] = [];
  for (const raw of value) {
    if (!isPlain(raw) || !exactKeys(raw, ['input', 'expected'])) schemaInvalid();
    const input = boundedText(raw.input, 1024);
    const expected = boundedText(raw.expected, 1024);
    out.push(Object.freeze({ input, expected }));
  }
  return Object.freeze(out);
}

const REQUIRED_KEYS = [
  'schemaVersion', 'patternId', 'revision', 'sourceCaseIds', 'scope', 'riskLevel', 'condition',
  'why', 'how', 'counterexamples', 'invalidWhen', 'validFrom', 'expiresAt', 'evidenceRefs',
  'conflictsWith', 'correctionMapping', 'validationStrategy', 'limitations', 'syntheticCases', 'status',
] as const;

/** 封闭解析 ExperiencePattern v1：未知版本抛 PATTERN_SCHEMA_UNSUPPORTED，其余形状问题抛 PATTERN_SCHEMA_INVALID。 */
export function parseExperiencePatternV1(value: unknown): ExperiencePatternV1 {
  if (!isPlain(value)) schemaInvalid();
  if (value.schemaVersion === undefined) schemaInvalid();
  if (value.schemaVersion !== EXPERIENCE_PATTERN_SCHEMA_VERSION) throw new Error(PATTERN_SCHEMA_UNSUPPORTED);
  if (!exactKeys(value, REQUIRED_KEYS)) schemaInvalid();
  if (!token(value.patternId) || !positiveInteger(value.revision)) schemaInvalid();
  const sourceCaseIds = stringList(value.sourceCaseIds, PATTERN_LIST_MAX, true);
  if (sourceCaseIds.some((id) => !token(id))) schemaInvalid();
  const scope = parseScope(value.scope);
  if (!(PATTERN_RISK_LEVELS as readonly unknown[]).includes(value.riskLevel)) schemaInvalid();
  const condition = parseCondition(value.condition);
  const why = boundedText(value.why, PATTERN_TEXT_MAX);
  const how = boundedText(value.how, PATTERN_TEXT_MAX);
  const counterexamples = stringList(value.counterexamples, PATTERN_LIST_MAX, true);
  const invalidWhen = stringList(value.invalidWhen, PATTERN_LIST_MAX, true);
  if (!timestamp(value.validFrom) || !timestamp(value.expiresAt)) schemaInvalid();
  if (Date.parse(value.expiresAt) <= Date.parse(value.validFrom)) schemaInvalid();
  const evidenceRefs = parseEvidenceRefs(value.evidenceRefs);
  const conflictsWith = parseConflictsWith(value.conflictsWith);
  const correctionMapping = parseCorrectionMapping(value.correctionMapping,
    new Set(evidenceRefs.map((ref) => ref.evidenceId)));
  const validationStrategy = boundedText(value.validationStrategy);
  const limitations = stringList(value.limitations, PATTERN_LIST_MAX, true);
  const syntheticCases = parseSyntheticCases(value.syntheticCases);
  if (!(PATTERN_STATUSES as readonly unknown[]).includes(value.status)) schemaInvalid();
  return freeze({
    schemaVersion: EXPERIENCE_PATTERN_SCHEMA_VERSION,
    patternId: value.patternId,
    revision: value.revision,
    sourceCaseIds: Object.freeze([...new Set(sourceCaseIds)]),
    scope,
    riskLevel: value.riskLevel as PatternRiskLevel,
    condition,
    why,
    how,
    counterexamples,
    invalidWhen,
    validFrom: value.validFrom,
    expiresAt: value.expiresAt,
    evidenceRefs,
    conflictsWith,
    correctionMapping,
    validationStrategy,
    limitations,
    syntheticCases,
    status: value.status as PatternStatus,
  });
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

/** 验证准入：缺条件/证据/失效条件/反例或非 CANDIDATE 不得进入验证。 */
export function isEligibleForValidation(pattern: unknown, now?: string | Date): ValidationEligibility {
  const reasons: string[] = [];
  if (!isPlain(pattern)) return Object.freeze({ eligible: false, reasons: Object.freeze(['INVALID_RECORD']) });
  const condition = pattern.condition;
  if (!isPlain(condition) || Object.keys(condition).length === 0) reasons.push('CONDITION_MISSING');
  const evidenceRefs = pattern.evidenceRefs;
  if (!Array.isArray(evidenceRefs) || evidenceRefs.length === 0
    || !evidenceRefs.every((ref) => isPlain(ref) && token(ref.evidenceId) && typeof ref.digest === 'string' && SHA256.test(ref.digest)))
    reasons.push('EVIDENCE_MISSING');
  if (!Array.isArray(pattern.invalidWhen) || pattern.invalidWhen.length === 0) reasons.push('INVALID_WHEN_MISSING');
  if (!Array.isArray(pattern.counterexamples) || pattern.counterexamples.length === 0) reasons.push('COUNTEREXAMPLES_MISSING');
  if (pattern.status !== 'CANDIDATE') reasons.push('STATUS_NOT_CANDIDATE');
  // 缺省取一次系统 UTC 时刻（不可跳过时效检查）；显式传入 Date/string 可复现。
  const expiresAt = pattern.expiresAt;
  if (!timestamp(expiresAt)) reasons.push('EXPIRES_INVALID');
  const parsedNow = now === undefined
    ? Date.now()
    : now instanceof Date
      ? now.getTime()
      : timestamp(now) ? Date.parse(now) : Number.NaN;
  if (!Number.isFinite(parsedNow)) reasons.push('CLOCK_INVALID');
  else if (timestamp(expiresAt) && Date.parse(expiresAt) <= parsedNow) reasons.push('EXPIRED');
  return Object.freeze({ eligible: reasons.length === 0, reasons: Object.freeze(reasons) });
}

function conditionOverlap(a: PatternCondition, b: PatternCondition): boolean {
  return PATTERN_CONDITION_KEYS.some((key) => a[key] !== undefined && b[key] !== undefined && a[key] === b[key]);
}

/** CR-T3-02：同域判定——同租户+区域+项目，或双方显式 shared 的共享域；跨域不作冲突判定。 */
export function samePatternDomain(a: ExperiencePatternV1, b: ExperiencePatternV1): boolean {
  if (!isPlain(a) || !isPlain(b)) return false;
  const left = a.scope;
  const right = b.scope;
  if (!isPlain(left) || !isPlain(right)) return false;
  if (left.orgId !== right.orgId || left.regionId !== right.regionId) return false;
  return left.projectId === right.projectId || (left.shared === true && right.shared === true);
}

function sameTopic(pattern: ExperiencePatternV1, active: ExperiencePatternV1): boolean {
  if (pattern.scope.sceneId !== active.scope.sceneId) return false;
  const leftRoles = new Set(pattern.scope.roleScope);
  if (!active.scope.roleScope.some((role) => leftRoles.has(role))) return false;
  return conditionOverlap(pattern.condition, active.condition);
}

function explicitConflict(pattern: ExperiencePatternV1, active: ExperiencePatternV1): boolean {
  return pattern.conflictsWith.some((ref) => ref.patternId === active.patternId && ref.revision === active.revision)
    || (Array.isArray(active.conflictsWith) && active.conflictsWith.some((ref) =>
      ref && ref.patternId === pattern.patternId && ref.revision === pattern.revision));
}

/** 冲突检查：只与 ACTIVE 条目比对；命中仅把 ACTIVE 降为 CANDIDATE（其他状态原样保留）并返回冲突事件，不覆盖、不合并。 */
export function applyConflictCheck(
  pattern: ExperiencePatternV1,
  activePatterns: readonly ExperiencePatternV1[],
): ConflictCheckResult {
  if (!isPlain(pattern)) schemaInvalid();
  const against: PatternConflictRef[] = [];
  let explicit = false;
  for (const active of activePatterns as readonly unknown[]) {
    if (!isPlain(active) || active.status !== 'ACTIVE') continue;
    if (active.patternId === pattern.patternId && active.revision === pattern.revision) continue;
    const candidate = active as unknown as ExperiencePatternV1;
    // CR-T3-02：跨域条目不参与同题/显式冲突，也不进入冲突事件 against（不泄露他域标识）。
    if (!samePatternDomain(pattern, candidate)) continue;
    if (explicitConflict(pattern, candidate)) {
      explicit = true;
      against.push(Object.freeze({ patternId: candidate.patternId, revision: candidate.revision }));
    } else if (isPlain(candidate.scope) && isPlain(candidate.condition) && sameTopic(pattern, candidate)) {
      against.push(Object.freeze({ patternId: candidate.patternId, revision: candidate.revision }));
    }
  }
  if (!against.length) return Object.freeze({ pattern, conflict: false, event: null });
  const event: ConflictEvent = freeze({
    code: KNOWLEDGE_CONFLICT_SUSPECTED,
    patternId: pattern.patternId,
    revision: pattern.revision,
    reason: explicit ? 'EXPLICIT' : 'SAME_TOPIC',
    against: Object.freeze(against),
  });
  // 仅 ACTIVE 因冲突降为 CANDIDATE；已是 CANDIDATE 保留；REVOKED/SUPERSEDED/CONFLICT 等状态
  // 不得借冲突检查晋级或复活（原对象不变，事件照常冻结留痕）。
  const nextStatus = pattern.status === 'ACTIVE' ? 'CANDIDATE' : pattern.status;
  return Object.freeze({
    pattern: Object.freeze({ ...pattern, status: nextStatus }),
    conflict: true,
    event,
  });
}

/** 映射到 DecisionEvidence 编号与摘要（只读副本）。 */
export function toDecisionEvidenceRefs(pattern: ExperiencePatternV1): readonly PatternEvidenceRef[] {
  return Object.freeze(pattern.evidenceRefs.map((ref) => Object.freeze({ evidenceId: ref.evidenceId, digest: ref.digest })));
}

function clonePlain(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') schemaInvalid();
    return value;
  }
  if (Array.isArray(value)) return Object.freeze(value.map(clonePlain));
  if (!isPlain(value)) schemaInvalid();
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = clonePlain(item);
  return Object.freeze(out);
}

/** 旧版记录只读展示并标 legacy：不补默认共享字段、不进入验证或激活。 */
export function toLegacyView(record: unknown): LegacyPatternView {
  if (!isPlain(record)) schemaInvalid();
  return freeze({
    legacy: true,
    readOnly: true,
    status: 'LEGACY',
    schemaVersion: null,
    activatable: false,
    eligibleForValidation: false,
    record: clonePlain(record) as Readonly<Record<string, unknown>>,
  });
}

/** 开关 EXPERIENCE_PATTERN_V1 默认关。 */
export function experiencePatternV1Enabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.EXPERIENCE_PATTERN_V1;
  return value === '1' || value === 'true';
}
