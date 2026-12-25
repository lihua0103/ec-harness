/** AX04A 候选级受信证据导出（服务端全件重验，不导出任何决策正文）。
 *  只接受已鉴权主体 + runId + 候选 knowledgeId/revision：先按服务端绑定域独立授权，再取精确持久候选原件；
 *  以真实 bindCandidatePatternEvidence 全件核 PK（撤回/场景项目/知识三元组/摘要/来源个案），
 *  再逐条按 evidence-binder 口径同步核 PC 正式回执链接与真实下一轮权威记录
 *  （仅 IMPROVED、异 run/源、R1≠R2、严格布尔与精确键）。只读、无缓存、同步短读（拒 thenable）；
 *  响应仅含候选定位与逐 ref 无正文关联键，禁止 rationale/临床正文或错误原文。 */
import {
  bindCandidatePatternEvidence,
  candidateEvidenceDigest,
  CANDIDATE_PATTERN_CASE_UNVERIFIED,
  CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED,
  CANDIDATE_PATTERN_SCOPE_MISMATCH,
  CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED,
  type CandidatePatternEvidenceStore,
} from '../experience/candidate-pattern.js';
import { verifyNextRoundAuthority, type NextRoundAuthorityRecord } from '../feedback/next-round-authority.js';
import type { DecisionEvidence } from '../feedback/decision-evidence-v1.js';
import type { ExperiencePatternV1 } from '../experience/pattern-v1.js';

export interface ExportPrincipal {
  actorId: string;
  orgId: string;
  region: string;
  kind?: string;
  pluginId?: string;
}

export interface ExportRequest {
  principal: ExportPrincipal;
  runId: string;
  knowledgeId: string;
  revision: number;
}

export interface TrustedExportScope {
  orgId: string;
  region: string;
  /** 服务端绑定的受信区（'' 合法 = 无区）；不取请求自报。 */
  trustedRegion?: string;
  /** 可选受信项目绑定：给出时候选 pattern.scope.projectId 必须逐字一致。 */
  projectId?: string;
  /** 受信服务端当前评审轮次 ID（必填）：与次轮 plannedRoundId 严格比较；禁请求自报、禁以 runId 代替。 */
  currentRoundId: string;
}

export interface CandidateKnowledgeRecord {
  revision: number;
  contentDigest: string;
  scope: string;
  state?: string;
  kind?: string;
  orgId?: string;
  region?: string;
  pattern?: unknown;
}

export interface CandidateEvidenceStore {
  get(entryId: string, revision?: number, tenant?: { orgId?: string; region?: string }): CandidateKnowledgeRecord | undefined;
  decisionEvidenceGet(evidenceId: string, trusted?: { trustedRegion: string }): unknown;
  decisionEvidenceRetracted(evidenceId: string, trusted?: { trustedRegion: string }): unknown;
  learningCaseGet(caseId: string): unknown;
}

/** PC 受信四域作用域（构造期固定；不取请求自报）。 */
export interface PcExportScope {
  tenantId: string;
  projectId: string;
  orgId: string;
  regionId: string;
}

/** 真实 PC 只读源（真实 PC 工厂装配另案）：link 口按 scope-first 调用，authority 两口单参反查。 */
export interface TrustedPcExportSource {
  getReceiptLinkByEvidence(scope: PcExportScope, evidenceId: string): unknown;
  nextRoundAuthority: {
    getProjectionByEvidence(evidenceId: string): unknown;
    lookupReceipt(receiptId: string): unknown;
  };
}

/** 受信四域绑定工厂产物；服务只接受带品牌且绑定域与受信服务作用域一致的端口，禁裸口兼容。 */
export interface PcTrustedPorts {
  getReceiptLinkByEvidence(evidenceId: string): unknown;
  nextRoundAuthority: {
    getProjectionByEvidence(evidenceId: string): unknown;
    lookupReceipt(receiptId: string): unknown;
  };
}

export interface CandidateEvidenceExportDeps {
  store: CandidateEvidenceStore;
  pc: PcTrustedPorts;
  trustedScope: TrustedExportScope;
}

export interface ExportedEvidenceRef {
  evidenceId: string;
  digest: string;
  nextRoundReceiptId: string;
}

export type CandidateEvidenceExportResult =
  | {
      ok: true;
      candidate: { knowledgeId: string; revision: number; contentDigest: string };
      runId: string;
      evidenceRefs: readonly ExportedEvidenceRef[];
    }
  | { ok: false; code: string; blockers: readonly string[] };

const REQUEST_KEYS = ['principal', 'runId', 'knowledgeId', 'revision'] as const;
const PROJECTION_KEYS = ['evidenceId', 'plannedRoundId', 'criterionId', 'outcome', 'receiptId', 'observedAt'] as const;
const LINK_KEYS = ['evidenceId', 'receiptId'] as const;
const PC_SCOPE_KEYS = ['tenantId', 'projectId', 'orgId', 'regionId'] as const;
const TRUSTED_PC_PORT_BRAND: unique symbol = Symbol('trusted-pc-export-ports');

interface TrustedPcPortBinding {
  readonly scope: PcExportScope;
}

type BrandedPcPorts = PcTrustedPorts & { readonly [TRUSTED_PC_PORT_BRAND]: TrustedPcPortBinding };
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

class ExportRejection extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function reject(code: string): never {
  throw new ExportRejection(code);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function exactKeys(value: unknown, required: readonly string[]): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  const allowed = new Set(required);
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.has(key)) return false;
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) return false;
  }
  return true;
}

function nonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 && value.trim() === value;
}

function token(value: unknown): value is string {
  return nonEmptyText(value) && TOKEN.test(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256.test(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && ISO_TIME.test(value) && !Number.isNaN(Date.parse(value));
}

/** 同步短读边界：throw 与 thenable（含 rejected Promise）一律按端口错误拒绝，不采纳异步结果、不泄露原异常。 */
function callSync(fn: () => unknown): { ok: true; value: unknown } | { ok: false } {
  let value: unknown;
  try {
    value = fn();
  } catch {
    return { ok: false };
  }
  if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
    let then: unknown;
    try {
      then = (value as { then?: unknown }).then;
    } catch {
      return { ok: false };
    }
    if (typeof then === 'function') {
      try {
        (then as (...args: unknown[]) => unknown).call(value, () => {}, () => {});
      } catch {
        // thenable 自身抛错同样按端口错误处理，不采纳异步结果
      }
      return { ok: false };
    }
  }
  return { ok: true, value };
}

/** 受信四域绑定工厂：PC 两口必须由此构造，禁止裸口兼容与请求自报 scope。
 *  scope 四域（tenantId/projectId/orgId/regionId）全部非空、封闭键、构造期冻结；
 *  link 口按 scope-first 调真实源；authority 两口单参闭包绑定（不给 14 键记录强加不存在字段）。 */
export function createTrustedPcExportPorts(config: unknown): PcTrustedPorts {
  if (!isPlainObject(config)) throw new Error('CANDIDATE_EXPORT_PC_CONFIG_INVALID');
  const { pc, scope } = config as { pc?: unknown; scope?: unknown };
  if (!isPlainObject(pc)) throw new Error('CANDIDATE_EXPORT_PC_CONFIG_INVALID');
  const source = pc as Partial<TrustedPcExportSource>;
  const linkSource = source.getReceiptLinkByEvidence;
  const authoritySource = source.nextRoundAuthority;
  if (typeof linkSource !== 'function' || !isPlainObject(authoritySource)
    || typeof authoritySource.getProjectionByEvidence !== 'function'
    || typeof authoritySource.lookupReceipt !== 'function') {
    throw new Error('CANDIDATE_EXPORT_PC_CONFIG_INVALID');
  }
  if (!exactKeys(scope, [...PC_SCOPE_KEYS])) throw new Error('CANDIDATE_EXPORT_PC_SCOPE_INVALID');
  const rawScope = scope as Record<string, unknown>;
  for (const key of PC_SCOPE_KEYS) {
    if (!nonEmptyText(rawScope[key])) throw new Error('CANDIDATE_EXPORT_PC_SCOPE_INVALID');
  }
  const boundScope: PcExportScope = Object.freeze({
    tenantId: rawScope.tenantId as string,
    projectId: rawScope.projectId as string,
    orgId: rawScope.orgId as string,
    regionId: rawScope.regionId as string,
  });
  const boundLink = linkSource as TrustedPcExportSource['getReceiptLinkByEvidence'];
  const boundAuthority = authoritySource as TrustedPcExportSource['nextRoundAuthority'];
  const ports: Record<PropertyKey, unknown> = {
    getReceiptLinkByEvidence: (evidenceId: string) => boundLink(boundScope, evidenceId),
    nextRoundAuthority: Object.freeze({
      getProjectionByEvidence: (evidenceId: string) => boundAuthority.getProjectionByEvidence(evidenceId),
      lookupReceipt: (receiptId: string) => boundAuthority.lookupReceipt(receiptId),
    }),
  };
  Object.defineProperty(ports, TRUSTED_PC_PORT_BRAND, {
    value: Object.freeze({ scope: boundScope }),
    enumerable: false,
  });
  return Object.freeze(ports) as unknown as PcTrustedPorts;
}

function isTrustedPcPorts(value: unknown): value is BrandedPcPorts {
  if (!isPlainObject(value)) return false;
  const binding = (value as Record<PropertyKey, unknown>)[TRUSTED_PC_PORT_BRAND];
  if (!isPlainObject(binding) || !isPlainObject(binding.scope)) return false;
  const authority = (value as { nextRoundAuthority?: unknown }).nextRoundAuthority;
  return typeof (value as { getReceiptLinkByEvidence?: unknown }).getReceiptLinkByEvidence === 'function'
    && isPlainObject(authority)
    && typeof (authority as { getProjectionByEvidence?: unknown }).getProjectionByEvidence === 'function'
    && typeof (authority as { lookupReceipt?: unknown }).lookupReceipt === 'function';
}

function parseRequest(request: unknown): {
  principal: ExportPrincipal;
  runId: string;
  knowledgeId: string;
  revision: number;
} {
  if (!exactKeys(request, REQUEST_KEYS)) reject('REQUEST_INVALID');
  const { principal, runId, knowledgeId, revision } = request;
  if (!isPlainObject(principal)) reject('REQUEST_INVALID');
  const actorId = principal.actorId;
  const orgId = principal.orgId;
  const region = principal.region;
  const kind = principal.kind;
  const pluginId = principal.pluginId;
  if (!token(actorId) || !nonEmptyText(orgId) || !nonEmptyText(region)) reject('REQUEST_INVALID');
  if (kind !== undefined && !nonEmptyText(kind)) reject('REQUEST_INVALID');
  if (pluginId !== undefined && !nonEmptyText(pluginId)) reject('REQUEST_INVALID');
  if (!token(runId) || runId === 'scoring') reject('RUN_INVALID');
  if (!nonEmptyText(knowledgeId)) reject('REQUEST_INVALID');
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) reject('REQUEST_INVALID');
  return {
    principal: {
      actorId,
      orgId,
      region,
      ...(kind !== undefined ? { kind } : {}),
      ...(pluginId !== undefined ? { pluginId } : {}),
    },
    runId,
    knowledgeId,
    revision,
  };
}

/** 共享同步核输入：外部导出与内部激活闸共用同一套五口核验；状态集合不由请求传入。 */
export interface SyncCandidateEvidenceInput {
  store: CandidateEvidenceStore;
  pc: PcTrustedPorts;
  trustedScope: TrustedExportScope;
  runId: string;
  knowledgeId: string;
  revision: number;
  candidate: CandidateKnowledgeRecord;
  pluginId?: string;
}

/** 共享同步核（外部导出与内部最终激活闸共用）：只读、同步、无缓存；拒绝即返回固定码。 */
function runCandidateEvidenceSync(input: SyncCandidateEvidenceInput): CandidateEvidenceExportResult {
  const { store, pc, trustedScope, runId, knowledgeId, revision, candidate, pluginId } = input;
  if (!store || typeof store !== 'object' || typeof store.get !== 'function'
    || typeof store.decisionEvidenceGet !== 'function' || typeof store.decisionEvidenceRetracted !== 'function'
    || typeof store.learningCaseGet !== 'function') reject('TRUSTED_PORT_ERROR');
  if (!isPlainObject(trustedScope) || !nonEmptyText(trustedScope.orgId) || !nonEmptyText(trustedScope.region)) {
    reject('CANDIDATE_EXPORT_CONFIG_INVALID');
  }
  if (trustedScope.trustedRegion !== undefined && typeof trustedScope.trustedRegion !== 'string') {
    reject('CANDIDATE_EXPORT_CONFIG_INVALID');
  }
  if (trustedScope.projectId !== undefined && !nonEmptyText(trustedScope.projectId)) {
    reject('CANDIDATE_EXPORT_CONFIG_INVALID');
  }
  if (!token(trustedScope.currentRoundId)) reject('CANDIDATE_EXPORT_CONFIG_INVALID');
  if (!isTrustedPcPorts(pc)) reject('CANDIDATE_EXPORT_CONFIG_INVALID');
  const pcScope = pc[TRUSTED_PC_PORT_BRAND].scope;
  if (pcScope.orgId !== trustedScope.orgId || pcScope.regionId !== trustedScope.region
    || (trustedScope.projectId !== undefined && pcScope.projectId !== trustedScope.projectId)) {
    reject('CANDIDATE_EXPORT_CONFIG_INVALID');
  }
  if (!token(runId) || runId === 'scoring') reject('RUN_INVALID');
  if (!nonEmptyText(knowledgeId)) reject('REQUEST_INVALID');
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) reject('REQUEST_INVALID');
  if (pluginId !== undefined && !nonEmptyText(pluginId)) reject('REQUEST_INVALID');
  if (!isPlainObject(candidate)) reject('CANDIDATE_NOT_FOUND');
  if (candidate.revision !== revision || !nonEmptyText(candidate.contentDigest) || !nonEmptyText(candidate.scope)) {
    reject('CANDIDATE_INVALID');
  }
  if (candidate.state !== 'CANDIDATE' && candidate.state !== 'ACTIVE') reject('CANDIDATE_INVALID');
  if (candidate.kind === 'project_decision') reject('CANDIDATE_INVALID');
  if (candidate.orgId !== undefined && candidate.orgId !== trustedScope.orgId) reject('DOMAIN_MISMATCH');
  if (candidate.region !== undefined && candidate.region !== trustedScope.region) reject('DOMAIN_MISMATCH');

  const trustedRegion = trustedScope.trustedRegion ?? '';
  const trustedArg = trustedRegion === '' ? undefined : { trustedRegion };
  const currentRoundId = trustedScope.currentRoundId;
  const PORT_UNAVAILABLE = 'CANDIDATE_EXPORT_PORT_UNAVAILABLE';
  const guardPort = (call: () => unknown): unknown => {
    const result = callSync(call);
    if (!result.ok) throw new Error(PORT_UNAVAILABLE);
    return result.value;
  };
  const binderStore = {
    decisionEvidenceGet: (evidenceId: string) => guardPort(() => store.decisionEvidenceGet(evidenceId, trustedArg)),
    decisionEvidenceRetracted: (evidenceId: string) => {
      const value = guardPort(() => store.decisionEvidenceRetracted(evidenceId, trustedArg));
      if (typeof value !== 'boolean') throw new Error(PORT_UNAVAILABLE);
      return value;
    },
    get: (entryId: string, rev?: number, tenant?: { orgId?: string; region?: string }) =>
      guardPort(() => store.get(entryId, rev, tenant)),
    learningCaseGet: (caseId: string) => guardPort(() => store.learningCaseGet(caseId)),
  };
  const authorityLookup = {
    lookupReceipt: (receiptId: string) =>
      pc.nextRoundAuthority.lookupReceipt(receiptId) as NextRoundAuthorityRecord | undefined,
  };

  const pattern = candidate.pattern;
  if (!isPlainObject(pattern)) reject('CANDIDATE_INVALID');
  const scope = pattern.scope;
  if (!isPlainObject(scope) || !nonEmptyText(scope.orgId) || !nonEmptyText(scope.regionId)
    || !nonEmptyText(scope.projectId) || !nonEmptyText(scope.sceneId)) reject('CANDIDATE_INVALID');
  if (scope.orgId !== trustedScope.orgId || scope.regionId !== trustedScope.region) reject('DOMAIN_MISMATCH');
  if (scope.projectId !== pcScope.projectId) reject('DOMAIN_MISMATCH');
  if (trustedScope.projectId !== undefined && scope.projectId !== trustedScope.projectId) reject('DOMAIN_MISMATCH');
  const refs = pattern.evidenceRefs;
  if (!Array.isArray(refs) || refs.length < 2) reject('CANDIDATE_INVALID');
  if (!Array.isArray(pattern.sourceCaseIds)) reject('CANDIDATE_INVALID');

  // 真实 PK binder 全件重验（撤回/场景项目/知识三元组/摘要/来源个案），不绕过、不降级。
  try {
    bindCandidatePatternEvidence(
      binderStore as unknown as CandidatePatternEvidenceStore,
      pattern as unknown as ExperiencePatternV1,
      {
        orgId: trustedScope.orgId,
        region: trustedScope.region,
        projectId: scope.projectId,
        ...(pluginId !== undefined ? { pluginId } : {}),
      } as unknown as Parameters<typeof bindCandidatePatternEvidence>[2],
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    if (reason === PORT_UNAVAILABLE) reject('TRUSTED_PORT_ERROR');
    if (reason === CANDIDATE_PATTERN_SCOPE_MISMATCH) reject('CANDIDATE_PATTERN_SCOPE_MISMATCH');
    if (reason === CANDIDATE_PATTERN_CASE_UNVERIFIED) reject('CANDIDATE_PATTERN_CASE_UNVERIFIED');
    if (reason === CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED) reject('CANDIDATE_PATTERN_TRUSTED_PROJECT_REQUIRED');
    reject(CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED);
  }

  const seenEvidenceIds = new Set<string>();
  const seenDigests = new Set<string>();
  const seenNextReceiptIds = new Set<string>();
  const exported: ExportedEvidenceRef[] = [];

  for (const rawRef of refs) {
    if (!isPlainObject(rawRef) || !nonEmptyText(rawRef.evidenceId) || !isSha256(rawRef.digest)) {
      reject('PATTERN_EVIDENCE_REFS_MISSING');
    }
    const evidenceId = rawRef.evidenceId;
    const refDigest = rawRef.digest.toLowerCase();
    if (seenEvidenceIds.has(evidenceId) || seenDigests.has(refDigest)) reject('PATTERN_EVIDENCE_REFS_DUPLICATE');
    seenEvidenceIds.add(evidenceId);
    seenDigests.add(refDigest);

    const decisionCall = callSync(() => store.decisionEvidenceGet(evidenceId, trustedArg));
    if (!decisionCall.ok) reject('TRUSTED_PORT_ERROR');
    const decision = decisionCall.value;
    if (!isPlainObject(decision)) reject('DECISION_EVIDENCE_MISSING');
    if (decision.evidenceId !== evidenceId) reject('ACCEPTANCE_EVIDENCE_MISMATCH');
    if (decision.runId !== runId) reject('ACCEPTANCE_EVIDENCE_MISMATCH');
    if (decision.projectId !== scope.projectId || decision.scenarioId !== scope.sceneId
      || decision.projectId !== pcScope.projectId) {
      reject('ACCEPTANCE_EVIDENCE_MISMATCH');
    }
    const target = decision.target;
    const knowledgeRef = decision.knowledgeRef;
    const nextRoundCheck = decision.nextRoundCheck;
    if (!isPlainObject(target) || target.businessObjectId !== knowledgeId) reject('ACCEPTANCE_EVIDENCE_MISMATCH');
    if (!isPlainObject(knowledgeRef) || knowledgeRef.entryId !== knowledgeId || knowledgeRef.revision !== revision
      || !nonEmptyText(knowledgeRef.contentDigest) || !nonEmptyText(knowledgeRef.scope)) {
      reject('ACCEPTANCE_EVIDENCE_MISMATCH');
    }
    if (!isPlainObject(nextRoundCheck) || !token(nextRoundCheck.plannedRoundId)
      || !token(nextRoundCheck.criterionId)) reject('ACCEPTANCE_EVIDENCE_MISMATCH');
    if (!isTimestamp(decision.observedAt) || !token(decision.sourceEventId)) reject('ACCEPTANCE_EVIDENCE_MISMATCH');

    // 撤回只接受严格布尔；缺失/非布尔/异常一律端口错误（fail-closed，不把 truthy 当证明）。
    const retractedCall = callSync(() => store.decisionEvidenceRetracted(evidenceId, trustedArg));
    if (!retractedCall.ok || typeof retractedCall.value !== 'boolean') reject('TRUSTED_PORT_ERROR');
    if (retractedCall.value === true) reject('DECISION_EVIDENCE_RETRACTED');

    let actualDigest: string;
    try {
      actualDigest = candidateEvidenceDigest(decision);
    } catch {
      reject('ACCEPTANCE_EVIDENCE_MISMATCH');
    }
    if (actualDigest !== refDigest) reject('ACCEPTANCE_EVIDENCE_MISMATCH');

    // 当前知识修订（现查不缓存）：revision/contentDigest/scope 三元组必须仍一致。
    const currentCall = callSync(() => store.get(knowledgeRef.entryId as string, undefined, { orgId: trustedScope.orgId, region: trustedScope.region }));
    if (!currentCall.ok) reject('TRUSTED_PORT_ERROR');
    const current = currentCall.value;
    if (!isPlainObject(current) || current.revision !== knowledgeRef.revision
      || !nonEmptyText(current.contentDigest)
      || current.contentDigest.toLowerCase() !== (knowledgeRef.contentDigest as string).toLowerCase()
      || current.scope !== knowledgeRef.scope) reject('DECISION_EVIDENCE_KNOWLEDGE_MISMATCH');

    // PC 真实下一轮：六键投影 → 十四键权威记录全核；bool/缺失/伪造/失效一律拒绝。
    const projectionCall = callSync(() => pc.nextRoundAuthority.getProjectionByEvidence(evidenceId));
    if (!projectionCall.ok) reject('TRUSTED_PORT_ERROR');
    const projection = projectionCall.value;
    if (projection === undefined || projection === null) reject('NEXT_ROUND_RECEIPT_MISSING');
    if (!exactKeys(projection, PROJECTION_KEYS)) reject('NEXT_ROUND_RECEIPT_MISMATCH');
    if (projection.evidenceId !== evidenceId || !token(projection.plannedRoundId)
      || !token(projection.criterionId) || !token(projection.receiptId)
      || !isTimestamp(projection.observedAt)) reject('NEXT_ROUND_RECEIPT_MISMATCH');
    if (projection.plannedRoundId !== nextRoundCheck.plannedRoundId
      || projection.criterionId !== nextRoundCheck.criterionId) reject('NEXT_ROUND_RECEIPT_MISMATCH');
    if (projection.plannedRoundId === currentRoundId) reject('NEXT_ROUND_SAME_ROUND');
    if (Date.parse(projection.observedAt) < Date.parse(decision.observedAt)) reject('NEXT_ROUND_RECEIPT_MISMATCH');
    if (projection.outcome !== 'IMPROVED') reject('NEXT_ROUND_NOT_IMPROVED');
    if (seenNextReceiptIds.has(projection.receiptId)) reject('NEXT_ROUND_RECEIPT_MISMATCH');
    seenNextReceiptIds.add(projection.receiptId);

    let authorityRecord: unknown;
    try {
      authorityRecord = verifyNextRoundAuthority(authorityLookup, {
        decision: decision as unknown as DecisionEvidence,
        receipt: projection as unknown as Parameters<typeof verifyNextRoundAuthority>[1]['receipt'],
        orgId: pcScope.orgId,
        regionId: pcScope.regionId,
      });
    } catch {
      reject('NEXT_ROUND_RECEIPT_MISMATCH');
    }
    if (!isPlainObject(authorityRecord) || authorityRecord.outcome !== 'IMPROVED') reject('NEXT_ROUND_NOT_IMPROVED');

    // PC 正式回执链接：缺失/错形/异号拒；R1 链接号不得等于 R2 次轮号。
    const linkCall = callSync(() => pc.getReceiptLinkByEvidence(evidenceId));
    if (!linkCall.ok) reject('TRUSTED_PORT_ERROR');
    const link = linkCall.value;
    if (!exactKeys(link, LINK_KEYS) || link.evidenceId !== evidenceId || !token(link.receiptId)) {
      reject('ACCEPTANCE_RECEIPT_BINDING_MISSING');
    }
    if (link.receiptId === projection.receiptId) reject('ACCEPTANCE_RECEIPT_BINDING_MISMATCH');

    exported.push(Object.freeze({
      evidenceId,
      digest: actualDigest,
      nextRoundReceiptId: projection.receiptId,
    }));
  }

  return Object.freeze({
    ok: true as const,
    candidate: Object.freeze({
      knowledgeId,
      revision,
      contentDigest: (candidate.contentDigest as string).toLowerCase(),
    }),
    runId,
    evidenceRefs: Object.freeze(exported),
  });
}

/** 同步共享核入口：任何异常收敛为固定码，不回显原错误或决策原文。 */
export function verifyCandidateEvidenceSync(input: SyncCandidateEvidenceInput): CandidateEvidenceExportResult {
  try {
    return runCandidateEvidenceSync(input);
  } catch (error) {
    if (error instanceof ExportRejection) {
      return Object.freeze({ ok: false as const, code: error.code, blockers: Object.freeze([error.code]) });
    }
    return Object.freeze({ ok: false as const, code: 'CANDIDATE_EXPORT_FAILED', blockers: Object.freeze(['CANDIDATE_EXPORT_FAILED']) });
  }
}

/** 固定真实 store 与受信授权、PC 双口；返回只读导出函数（每次调用现读，不缓存）。 */
export function createCandidateEvidenceExportService(deps: CandidateEvidenceExportDeps) {
  if (!isPlainObject(deps)) throw new Error('CANDIDATE_EXPORT_CONFIG_INVALID');
  const { store, pc, trustedScope } = deps;
  if (!store || typeof store !== 'object' || typeof store.get !== 'function'
    || typeof store.decisionEvidenceGet !== 'function' || typeof store.decisionEvidenceRetracted !== 'function'
    || typeof store.learningCaseGet !== 'function') throw new Error('CANDIDATE_EXPORT_CONFIG_INVALID');
  if (!isPlainObject(trustedScope) || !nonEmptyText(trustedScope.orgId) || !nonEmptyText(trustedScope.region)) {
    throw new Error('CANDIDATE_EXPORT_CONFIG_INVALID');
  }
  if (trustedScope.trustedRegion !== undefined && typeof trustedScope.trustedRegion !== 'string') {
    throw new Error('CANDIDATE_EXPORT_CONFIG_INVALID');
  }
  if (trustedScope.projectId !== undefined && !nonEmptyText(trustedScope.projectId)) {
    throw new Error('CANDIDATE_EXPORT_CONFIG_INVALID');
  }
  if (!token(trustedScope.currentRoundId)) throw new Error('CANDIDATE_EXPORT_CONFIG_INVALID');
  // 显验 PC 端口绑定：必须来自受信四域工厂且绑定域与受信服务作用域一致，裸口/错域一律拒。
  if (!isTrustedPcPorts(pc)) throw new Error('CANDIDATE_EXPORT_CONFIG_INVALID');
  const pcScope = pc[TRUSTED_PC_PORT_BRAND].scope;
  if (pcScope.orgId !== trustedScope.orgId || pcScope.regionId !== trustedScope.region
    || (trustedScope.projectId !== undefined && pcScope.projectId !== trustedScope.projectId)) {
    throw new Error('CANDIDATE_EXPORT_CONFIG_INVALID');
  }
  function verifyAndBind(request: unknown): CandidateEvidenceExportResult {
    const { principal, runId, knowledgeId, revision } = parseRequest(request);
    // 独立真域授权：请求主体必须属于服务端绑定域，不采信请求自报域。
    if (principal.orgId !== trustedScope.orgId || principal.region !== trustedScope.region) {
      reject('PRINCIPAL_UNAUTHORIZED');
    }
    const exactTenant = { orgId: principal.orgId, region: principal.region };
    // 精确持久候选原件：按请求 ID+revision 与受信租户读取一次；不接受请求证据列表。
    const candidateCall = callSync(() => store.get(knowledgeId, revision, exactTenant));
    if (!candidateCall.ok) reject('CANDIDATE_READ_FAILED');
    const candidate = candidateCall.value;
    if (!isPlainObject(candidate)) reject('CANDIDATE_NOT_FOUND');
    // 外部导出仅接受 CANDIDATE；ACTIVE 仅走内部重验路径，不接受请求传状态绕过。
    if (candidate.state !== 'CANDIDATE') reject('CANDIDATE_INVALID');
    return verifyCandidateEvidenceSync({
      store,
      pc,
      trustedScope,
      runId,
      knowledgeId,
      revision,
      candidate: candidate as unknown as CandidateKnowledgeRecord,
      ...(principal.pluginId !== undefined ? { pluginId: principal.pluginId } : {}),
    });
  }

  /** 导出入口：只返回候选级绑定结果；任何异常收敛为固定码，不回显原错误或决策原文。 */
  async function exportCandidateEvidence(request: unknown): Promise<CandidateEvidenceExportResult> {
    try {
      return verifyAndBind(request);
    } catch (error) {
      if (error instanceof ExportRejection) {
        return Object.freeze({ ok: false as const, code: error.code, blockers: Object.freeze([error.code]) });
      }
      return Object.freeze({ ok: false as const, code: 'CANDIDATE_EXPORT_FAILED', blockers: Object.freeze(['CANDIDATE_EXPORT_FAILED']) });
    }
  }

  return Object.freeze({ exportCandidateEvidence });
}
