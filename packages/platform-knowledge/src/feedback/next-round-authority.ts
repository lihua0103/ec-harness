/** DE-02：下一轮验证回执的独立服务端只读查证端口与统一校验。
 *
 *  - 回执（v1 封闭 6 字段 NextRoundReceipt）只是请求声明；是否成立必须由独立服务端查证端口按
 *    receiptId 反查自身权威执行记录，绝不让请求携带的 outcome/时间/run 等事实回显成证据。
 *  - 端口仅由可信装配注入（内存账 createDecisionEvidenceLedger options / PgKnowledgeStore 构造参数），
 *    不接收请求自带认证；查证方只读。
 *  - 写入与效果读取共用 verifyNextRoundAuthority / hasValidNextRoundAuthority：核对同证据、同项目、
 *    同域（org/region）、同题制品、同知识版本、真实后一轮（run 必须不同于决策 run，绑定 plannedRoundId
 *    与 criterionId）、时间不早于决策、结果与签发来源、状态 VALID；未接/失效/撤回/旧无证一律拒写或 NOT_PROVEN。
 *  - 本文件只做校验与契约，不新建公开写口或数据库结构。 */
import type {
  DecisionEvidence,
  DecisionEvidenceKnowledgeRef,
  DecisionEvidenceTarget,
  NextRoundOutcome,
  NextRoundReceipt,
} from './decision-evidence-v1.js';

export const NEXT_ROUND_AUTHORITY_UNWIRED = 'NEXT_ROUND_AUTHORITY_UNWIRED';
export const NEXT_ROUND_AUTHORITY_INVALID = 'NEXT_ROUND_AUTHORITY_INVALID';

export type NextRoundAuthorityStatus = 'VALID' | 'REVOKED';

/** 独立权威查证记录（由查证端口按 receiptId 从服务端只读来源返回，字段封闭）。 */
export interface NextRoundAuthorityRecord {
  receiptId: string;
  evidenceId: string;
  projectId: string;
  orgId: string;
  regionId: string;
  target: DecisionEvidenceTarget;
  knowledgeRef: DecisionEvidenceKnowledgeRef;
  runId: string;
  plannedRoundId: string;
  criterionId: string;
  outcome: NextRoundOutcome;
  observedAt: string;
  source: string;
  status: NextRoundAuthorityStatus;
}

/** 独立服务端只读查证端口：只按 receiptId 反查；不得接收/回显请求事实，不得写入。 */
export interface NextRoundAuthorityLookup {
  lookupReceipt(receiptId: string): NextRoundAuthorityRecord | undefined;
}

export interface NextRoundAuthorityExpectation {
  decision: DecisionEvidence;
  receipt: NextRoundReceipt;
  orgId: string;
  regionId: string;
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const OBJECT_TYPES = ['artifact', 'field', 'rule', 'case'] as const;
const SCOPES = ['shared', 'plugin', 'project'] as const;
const OUTCOMES = ['IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'] as const;
const STATUSES = ['VALID', 'REVOKED'] as const;
const TARGET_REQUIRED = ['objectType', 'businessObjectId', 'version', 'revision', 'sha256'] as const;
const TARGET_OPTIONAL = ['visitId', 'formId', 'fieldName'] as const;
const KNOWLEDGE_KEYS = ['entryId', 'revision', 'contentDigest', 'scope'] as const;
const AUTHORITY_KEYS = [
  'receiptId', 'evidenceId', 'projectId', 'orgId', 'regionId', 'target', 'knowledgeRef',
  'runId', 'plannedRoundId', 'criterionId', 'outcome', 'observedAt', 'source', 'status',
] as const;

function fail(code: string): never {
  throw new Error(code);
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/** 封闭键集合：未知键、缺必填、显式 undefined、访问器属性一律拒绝（与 v1 exactKeys 同口径）。 */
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

function tokenOrEmpty(value: unknown): value is string {
  return value === '' || token(value);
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

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

function parseAuthorityTarget(value: unknown): DecisionEvidenceTarget {
  if (!isPlain(value) || !exactKeys(value, TARGET_REQUIRED, TARGET_OPTIONAL)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!(OBJECT_TYPES as readonly unknown[]).includes(value.objectType)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!token(value.businessObjectId) || !token(value.version) || !positiveInteger(value.revision) || !sha256(value.sha256))
    fail(NEXT_ROUND_AUTHORITY_INVALID);
  for (const key of TARGET_OPTIONAL) {
    if (value[key] !== undefined && !token(value[key])) fail(NEXT_ROUND_AUTHORITY_INVALID);
  }
  return freeze({
    objectType: value.objectType as DecisionEvidenceTarget['objectType'],
    businessObjectId: value.businessObjectId as string,
    version: value.version as string,
    revision: value.revision as number,
    sha256: (value.sha256 as string).toLowerCase(),
    ...(value.visitId !== undefined ? { visitId: value.visitId as string } : {}),
    ...(value.formId !== undefined ? { formId: value.formId as string } : {}),
    ...(value.fieldName !== undefined ? { fieldName: value.fieldName as string } : {}),
  });
}

function parseAuthorityKnowledgeRef(value: unknown): DecisionEvidenceKnowledgeRef {
  if (!isPlain(value) || !exactKeys(value, KNOWLEDGE_KEYS)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!token(value.entryId) || !positiveInteger(value.revision) || !sha256(value.contentDigest)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!(SCOPES as readonly unknown[]).includes(value.scope)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  return freeze({
    entryId: value.entryId as string,
    revision: value.revision as number,
    contentDigest: (value.contentDigest as string).toLowerCase(),
    scope: value.scope as DecisionEvidenceKnowledgeRef['scope'],
  });
}

function parseAuthorityRecord(value: unknown): NextRoundAuthorityRecord {
  if (!isPlain(value) || !exactKeys(value, AUTHORITY_KEYS)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!token(value.receiptId) || !token(value.evidenceId) || !token(value.projectId)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!tokenOrEmpty(value.orgId) || !tokenOrEmpty(value.regionId)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!token(value.runId) || !token(value.plannedRoundId) || !token(value.criterionId) || !token(value.source))
    fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!(OUTCOMES as readonly unknown[]).includes(value.outcome)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!(STATUSES as readonly unknown[]).includes(value.status)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!timestamp(value.observedAt)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  return freeze({
    receiptId: value.receiptId as string,
    evidenceId: value.evidenceId as string,
    projectId: value.projectId as string,
    orgId: value.orgId as string,
    regionId: value.regionId as string,
    target: parseAuthorityTarget(value.target),
    knowledgeRef: parseAuthorityKnowledgeRef(value.knowledgeRef),
    runId: value.runId as string,
    plannedRoundId: value.plannedRoundId as string,
    criterionId: value.criterionId as string,
    outcome: value.outcome as NextRoundOutcome,
    observedAt: value.observedAt as string,
    source: value.source as string,
    status: value.status as NextRoundAuthorityStatus,
  });
}

function sameTarget(a: DecisionEvidenceTarget, b: DecisionEvidenceTarget): boolean {
  return a.objectType === b.objectType
    && a.businessObjectId === b.businessObjectId
    && a.version === b.version
    && a.revision === b.revision
    && a.sha256.toLowerCase() === b.sha256.toLowerCase()
    && (a.visitId ?? '') === (b.visitId ?? '')
    && (a.formId ?? '') === (b.formId ?? '')
    && (a.fieldName ?? '') === (b.fieldName ?? '');
}

function sameKnowledgeRef(a: DecisionEvidenceKnowledgeRef, b: DecisionEvidenceKnowledgeRef): boolean {
  return a.entryId === b.entryId
    && a.revision === b.revision
    && a.contentDigest.toLowerCase() === b.contentDigest.toLowerCase()
    && a.scope === b.scope;
}

/** DE-10：查证端口形状守卫（纯函数，工厂装配与 verify 共用；原在 authority-store，现下沉到本文件）。
 *  undefined = 未装，放行；合法类实例或普通对象（含原型方法）按原引用放行以保留 this；
 *  拒绝 null、数组（即使数组自带 lookupReceipt）、函数以及无 lookupReceipt 方法的对象。 */
export function isNextRoundAuthorityShape(value: unknown): value is NextRoundAuthorityLookup | undefined {
  if (value === undefined) return true;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return typeof (value as { lookupReceipt?: unknown }).lookupReceipt === 'function';
}

/** DE-02 统一校验：写入与效果读取都调用。失败抛受控码（UNWIRED/INVALID）。 */
export function verifyNextRoundAuthority(
  authority: NextRoundAuthorityLookup | undefined,
  expected: NextRoundAuthorityExpectation,
): NextRoundAuthorityRecord {
  // DE-10：未装或形状非法（null/数组含方法/函数/无方法）一律 UNWIRED，且不调用 lookupReceipt。
  if (authority === undefined || !isNextRoundAuthorityShape(authority)) fail(NEXT_ROUND_AUTHORITY_UNWIRED);
  if (!tokenOrEmpty(expected.orgId) || !tokenOrEmpty(expected.regionId)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  const { decision, receipt } = expected;
  // 只把 receiptId 交给查证方反查；请求里的 outcome/时间/run 等事实不传给查证方。
  const looked: unknown = authority.lookupReceipt(receipt.receiptId);
  if (looked === undefined || looked === null) fail(NEXT_ROUND_AUTHORITY_INVALID);
  // DE-10：thenable/Promise 一律拒绝（INVALID），并接管其拒绝，未等待 Promise 不产生 unhandledRejection。
  if ((typeof looked === 'object' || typeof looked === 'function')
    && typeof (looked as { then?: unknown }).then === 'function') {
    void Promise.resolve(looked as PromiseLike<unknown>).catch(() => undefined);
    fail(NEXT_ROUND_AUTHORITY_INVALID);
  }
  const record = parseAuthorityRecord(looked);
  if (record.status !== 'VALID') fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (receipt.evidenceId !== decision.evidenceId) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.receiptId !== receipt.receiptId || record.evidenceId !== decision.evidenceId) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.projectId !== decision.projectId) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.orgId !== expected.orgId || record.regionId !== expected.regionId) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!sameTarget(record.target, decision.target)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (!sameKnowledgeRef(record.knowledgeRef, decision.knowledgeRef)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.plannedRoundId !== decision.nextRoundCheck.plannedRoundId
    || record.plannedRoundId !== receipt.plannedRoundId) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.criterionId !== decision.nextRoundCheck.criterionId
    || record.criterionId !== receipt.criterionId) fail(NEXT_ROUND_AUTHORITY_INVALID);
  // 禁止取同轮成功：权威记录的 run 必须不同于决策 run（真实后一轮）。
  if (record.runId === decision.runId) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.outcome !== receipt.outcome) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (record.observedAt !== receipt.observedAt) fail(NEXT_ROUND_AUTHORITY_INVALID);
  if (Date.parse(record.observedAt) < Date.parse(decision.observedAt)) fail(NEXT_ROUND_AUTHORITY_INVALID);
  // 签发来源必须是独立执行方标识，不得回显为决策提交来源。
  if (record.source === decision.sourceEventId) fail(NEXT_ROUND_AUTHORITY_INVALID);
  return record;
}

/** 效果读取用：仅把受控查证失败映射为 false（→ NOT_PROVEN），其他异常原样上抛不吞错。 */
export function hasValidNextRoundAuthority(
  authority: NextRoundAuthorityLookup | undefined,
  expected: NextRoundAuthorityExpectation,
): boolean {
  try {
    verifyNextRoundAuthority(authority, expected);
    return true;
  } catch (error) {
    if (error instanceof Error
      && (error.message === NEXT_ROUND_AUTHORITY_UNWIRED || error.message === NEXT_ROUND_AUTHORITY_INVALID)) return false;
    throw error;
  }
}
