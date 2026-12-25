/** V 族：独立验证请求/回执/结局 + 进程内激活（D23 · D05 §2.4/§3）。
 *  从 KnowledgeService 抽出的内聚簇：validate / createValidationRequestFor / validateWithReceipt /
 *  issueValidationRequest / applyValidationReceipt / queryValidationOutcome + technicalValidationTarget。
 *  依赖 KnowledgeStore + 服务回调（get / suites 注册表）以 deps 注入；类方法委托到此处，行为不变。 */
import { randomUUID } from 'node:crypto';
import type { KnowledgeStore } from './store.js';
import type { CaseGroup, KnowledgeContext, KnowledgeRecord, State, ValidationSuite } from './schema.js';
import { canonical, digest, identifier, validateContext } from './schema.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import { openRevalidation } from './review-evidence.js';
import { CLINICAL_REVIEW_REQUIRED, deferClinicalActivation } from './learning/clinical-review.js';
import { activationEvidence } from './claims/activation-evidence.js';
import {
  verifyCandidateEvidenceSync,
  type CandidateEvidenceStore,
  type CandidateKnowledgeRecord,
  type PcTrustedPorts,
  type TrustedExportScope,
} from './learning/candidate-evidence-export.js';
import type { ExperiencePatternV1 } from './experience/pattern-v1.js';
import {
  bindRequestCandidate,
  caseSetDigest,
  createValidationRequest,
  executionPlanDigest,
  isPermissionExpired,
  receiptDigest,
  runtimeBundleDigest,
  validatorDigest,
  verifyValidationReceipt,
  verifyValidationReceiptV2,
  type PlanBinding,
  type ReceiptPermission,
  type ValidationReceipt,
  type ValidationReceiptV2,
  type ValidationRequest,
  type ValidationRequestV2,
  type ValidationResult,
} from './validation-protocol.js';

/** 服务侧回调束：当前修订读取（含可见性）、已安装验证套件注册表。 */
export interface ValidationDeps {
  get(context: KnowledgeContext, id: string, revision?: number): KnowledgeRecord;
  suites: Map<string, ValidationSuite>;
  /** 动态套件解析（候选自动验证）：仅由已安装插件代码注册的工厂提供，绝不来自候选输入。
   *  返回的套件必须绑定该候选的 contentDigest；不覆盖时必须返回 undefined（交给人工审核）。 */
  resolveSuite?: (pluginId: string, validatorId: string, record: KnowledgeRecord) => ValidationSuite | undefined;
}

/** 套件解析唯一入口：先查静态注册表，再回落到已安装代码工厂。 */
export function suiteFor(
  deps: ValidationDeps,
  pluginId: string,
  validatorId: string,
  record: KnowledgeRecord,
): ValidationSuite | undefined {
  return deps.suites.get(`${pluginId}:${validatorId}`) ?? deps.resolveSuite?.(pluginId, validatorId, record);
}

/** 受信宿主读取器：按 store 实例首绑（WeakMap），拒重绑；输入仅持久 knowledgeId+revision 与服务端上下文，
 *  不接受请求回调、布尔或自报 scope/round。解析器由宿主独立给出四域项目、真当前轮次与真 PC 双口。
 *  生产宿主未在本包装配（未安装即缺绑定 → 仅拒 pattern，非模式记录语义不变）。 */
export interface ValidationPatternHostInput {
  context: KnowledgeContext;
  knowledgeId: string;
  revision: number;
}
export interface ValidationPatternHostResolution {
  runId: string;
  trustedScope: TrustedExportScope;
  pc: PcTrustedPorts;
}
export interface ValidationPatternHost {
  resolve(input: ValidationPatternHostInput): ValidationPatternHostResolution | undefined;
}
const patternHosts = new WeakMap<object, ValidationPatternHost>();

/** 首绑唯一入口：同 store 实例再次绑定一律拒绝（防测试/调用方替换受信宿主）。 */
export function bindValidationPatternHost(store: KnowledgeStore, host: ValidationPatternHost): void {
  if (!store || typeof store !== 'object') throw new Error('KNOWLEDGE_PATTERN_HOST_INVALID');
  if (patternHosts.has(store as object)) throw new Error('KNOWLEDGE_PATTERN_HOST_REBIND');
  if (!host || typeof host.resolve !== 'function') throw new Error('KNOWLEDGE_PATTERN_HOST_INVALID');
  patternHosts.set(store as object, host);
}

/** H03-02：claim→结构化断言校验。声明 claimChecks 后必须满足：
 *  1. 每条 claim 恰好一条 check（漏/重复/未知都不行）；claim 原文必须逐字属于候选 claims；
 *  2. claimId 稳定且唯一；checkType 非空、执行器不 eval；
 *  3. 每条 check 的 caseIds 均属于本套件且全部通过（空集不算证据）。
 *  未声明 claimChecks 的套件沿用旧语义（返回 true，由 claims/evidence 决定）。 */
export function claimChecksValid(
  binding: { claims?: readonly string[]; claimChecks?: readonly { claimId: string; claim: string; checkType: string; caseIds: readonly string[] }[] } | undefined,
  declaredClaims: readonly string[],
  suiteCaseIds: ReadonlySet<string>,
  passedCaseIds: ReadonlySet<string>,
): { valid: boolean; reason?: string } {
  const checks = binding?.claimChecks;
  if (!checks || checks.length === 0) return { valid: true };
  const claimIds = new Set<string>();
  const covered = new Set<string>();
  for (const check of checks) {
    if (typeof check.claimId !== 'string' || !check.claimId.trim()) return { valid: false, reason: 'CLAIM_ID_INVALID' };
    if (claimIds.has(check.claimId)) return { valid: false, reason: 'CLAIM_ID_DUPLICATE' };
    claimIds.add(check.claimId);
    if (typeof check.claim !== 'string' || !declaredClaims.includes(check.claim)) return { valid: false, reason: 'CLAIM_NOT_DECLARED' };
    if (covered.has(check.claim)) return { valid: false, reason: 'CLAIM_WITH_MULTIPLE_CHECKS' };
    covered.add(check.claim);
    if (typeof check.checkType !== 'string' || !check.checkType.trim()) return { valid: false, reason: 'CLAIM_CHECK_TYPE_INVALID' };
    if (!Array.isArray(check.caseIds) || check.caseIds.length === 0) return { valid: false, reason: 'CLAIM_CHECK_CASES_EMPTY' };
    if (check.caseIds.some((caseId) => !suiteCaseIds.has(caseId))) return { valid: false, reason: 'CLAIM_CHECK_CASE_UNKNOWN' };
    if (check.caseIds.some((caseId) => !passedCaseIds.has(caseId))) return { valid: false, reason: 'CLAIM_CHECK_CASE_NOT_PASSED' };
  }
  const uncovered = declaredClaims.filter((claim) => !covered.has(claim));
  if (uncovered.length > 0) return { valid: false, reason: 'CLAIM_WITHOUT_CHECK' };
  return { valid: true };
}

function receiptRejectionCode(reason: string): string {  switch (reason) {
    case 'PERMISSION_BINDING_MISMATCH':
      return 'KNOWLEDGE_RECEIPT_PERMISSION_ABSENT';
    case 'PERMISSION_EXPIRED':
      return 'KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED';
    case 'EPOCH_MISMATCH':
      return 'KNOWLEDGE_RECEIPT_EPOCH_MISMATCH';
    case 'EXECUTOR_MISMATCH':
      return 'KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH';
    case 'REQUEST_BINDING_MISMATCH':
      return 'KNOWLEDGE_REQUEST_DIGEST_MISMATCH';
    case 'RESULTS_EMPTY':
      return 'KNOWLEDGE_RECEIPT_COVERAGE_EMPTY';
    // 结构合同层新增的两类拒绝（两条回执路径共用，见 validation-protocol.ts）。
    case 'FAKE_PASSED':
      return 'KNOWLEDGE_RECEIPT_FAKE_PASSED';
    case 'EXIT_EVIDENCE_INVALID':
      return 'KNOWLEDGE_RECEIPT_EXIT_INVALID';
    default:
      return `KNOWLEDGE_RECEIPT_REJECTED:${reason}`;
  }
}

/** 内容激活的退出证据判定（V-01 与 V-02 两条回执路径同口径，QA P0-6 / 审计 §9.6）：
 *  回执必须携带真实进程退出证据——exit 缺失、outcome 非 COMPLETED、或退出码非 0，都不得内容激活
 *  （只记工具回归）。此前只有 V-02 路径有这道闸，V-01 路径照抄 digest(expected) 的伪造回执仍能激活。 */
function exitProvesCompletion(receipt: { exit?: unknown }): boolean {
  const exit = receipt.exit as { outcome?: unknown; code?: unknown } | undefined;
  return Boolean(
    exit
    && typeof exit === 'object'
    && exit.outcome === 'COMPLETED'
    && (exit.code === undefined || exit.code === 0),
  );
}

/** KG5 r1 AC3 隔离读：精确租户 + 修订的 hold 行（held=true 即被隔离）。
 *  无 PG 连接（内存版没有 hold 机制，hold 行不存在）恒 false；查询失败原样抛错，不静默当未隔离。
 *  租户缺省按 '' 归一（与 supersedeActive/inventory 同口径：NULL 旧行用 '' 键隔离）。 */
export function revisionHeldOf(
  store: KnowledgeStore,
  id: string,
  revision: number,
  namespace?: { orgId?: string; region?: string },
): boolean {
  const conn = store.getConnection?.();
  if (conn === undefined) return false;
  const rows = conn.query(
    'SELECT held FROM knowledge_revision_holds WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
    [namespace?.orgId ?? '', namespace?.region ?? '', id, revision],
  );
  return rows.length > 0 && rows[0].held === true;
}

/** KG5-CONS r3：回执漂移错误。KNOWLEDGE_RECEIPT_REVISION_DRIFT 的消息码与 409 合同不变，
 *  事务内判定的精确原因（'REVISION_HELD' | 'REVISION_DRIFT' | 'WITHDRAWN'）经附加属性随错误带出。 */
export interface ReceiptDriftError extends Error {
  driftKind: string;
}

/** 读取回执漂移错误的事务内精确原因；非漂移错误或属性缺失返回 undefined（不吞其它错误）。
 *  调度侧据此分类「暂挂延后 / 真实失败」，不做事务后 hold 状态复查（复查时状态可能已变，会误判）。 */
export function receiptDriftKindOf(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const kind = (error as Partial<ReceiptDriftError>).driftKind;
  return typeof kind === 'string' && kind.length > 0 ? kind : undefined;
}

export async function validate(
  store: KnowledgeStore,
  deps: ValidationDeps,
  context: KnowledgeContext,
    id: string,
    revision: number,
    validatorId: string,
    principal?: KnowledgePrincipal,
  ) {
    // H03-01：拆掉激活旁路——缺 principal 的 validate() 一律拒绝（旧匿名进程内自检不是验证）。
    //  只有独立验证执行域（kind='validator'）可提交回执并触发 CAS 激活；operator/agent/service 不行。
    if (principal === undefined) throw new Error('KNOWLEDGE_ACTIVATION_NOT_ALLOWED');
    identifier(principal.actorId);
    if ((principal.kind ?? 'agent') !== 'validator') throw new Error('KNOWLEDGE_ACTIVATION_NOT_ALLOWED');
    const record = deps.get(context, id, revision);
    const revalidationRequestId = openRevalidation(store, record);
    if (revalidationRequestId && (principal.orgId !== record.orgId || principal.region !== record.region))
      throw new Error('KNOWLEDGE_ACTIVATION_NOT_ALLOWED');
    if ((record.state !== 'CANDIDATE' && !(revalidationRequestId && record.state === 'ACTIVE')) || record.kind === 'project_decision')
      throw new Error('KNOWLEDGE_NOT_TECHNICAL_CANDIDATE');
    // KG5 r1 AC3：隔离中的候选不得进入验证/升级（hold 解除后恢复）；ACTIVE 复验不受 hold 影响。
    if (record.state === 'CANDIDATE' && revisionHeldOf(store, id, revision, { orgId: record.orgId, region: record.region }))
      throw new Error('KNOWLEDGE_REVISION_HELD');
    if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length)
      throw new Error('KNOWLEDGE_EVIDENCE_INCOMPLETE');
    const suite = suiteFor(deps, context.pluginId, validatorId, record);
    if (!suite) throw new Error('KNOWLEDGE_VALIDATOR_NOT_REGISTERED');
    if (!suite.knowledgeIds.includes(id)) throw new Error('KNOWLEDGE_VALIDATOR_TARGET_MISMATCH');
    if (!['positive', 'negative', 'boundary'].every((g) => suite.cases.some((c) => c.group === g)))
      throw new Error('KNOWLEDGE_CASE_GROUPS_INCOMPLETE');
    // 成功项与执行失败项形状不同：失败项只带 error，不带摘要，故为联合类型。
    const results: (ValidationResult | { id: string; group: CaseGroup; passed: false; error: string })[] = [];
    for (const testCase of suite.cases) {
      try {
        const actual = await suite.execute(structuredClone(record), structuredClone(testCase));
        results.push({
          id: testCase.id,
          group: testCase.group,
          passed: canonical(actual) === canonical(testCase.expected),
          actualDigest: digest(actual),
          expectedDigest: digest(testCase.expected),
        });
      } catch {
        results.push({ id: testCase.id, group: testCase.group, passed: false, error: 'VALIDATION_EXECUTION_FAILED' });
      }
    }
    const declaredClaims = [...(record.claims ?? [])];
    const binding = suite.coverage?.find((entry) => entry.knowledgeId === id);
    const contentBindingMatches = binding?.candidateDigest === record.contentDigest;
    const coveredClaims = contentBindingMatches ? [...(binding?.claims ?? [])] : [];
    const uncoveredClaims = declaredClaims.filter((claim) => !coveredClaims.includes(claim));
    const testsPassed = results.every((r) => r.passed);
    const evidenceEntries = binding?.evidence ?? [];
    const passedCaseIds = new Set(results.filter((r) => r.passed).map((r) => r.id));
    // 向后兼容：未声明 evidence 的已安装套件沿用既有 claims/coverage 语义；
    // 一旦声明 evidence，则必须全部指向当前套件且 caseIds 均为本次实际通过的用例。
    const evidenceValid = evidenceEntries.length === 0 || evidenceEntries.every((entry) =>
      entry.suiteId === suite.id && entry.suiteVersion === suite.version &&
      entry.caseIds.length > 0 && entry.caseIds.every((caseId) => passedCaseIds.has(caseId)));
    // H03-02：结构化断言必须全覆盖且每条 check 的用例都实际通过。
    const claimCheck = claimChecksValid(
      binding,
      declaredClaims,
      new Set(suite.cases.map((testCase) => testCase.id)),
      passedCaseIds,
    );
    const contentActivation = testsPassed && contentBindingMatches === true && declaredClaims.length > 0 &&
      uncoveredClaims.length === 0 && evidenceValid && claimCheck.valid;
    const validationScope = contentActivation ? ('CONTENT_CLAIMS' as const) : ('TOOL_REGRESSION_ONLY' as const);
    const receipt = {
      id: randomUUID(),
      ...(revalidationRequestId ? { revalidationRequestId } : {}),
      candidateId: id,
      executorId: principal.actorId,
      revision,
      candidateDigest: record.contentDigest,
      validatorId: suite.id,
      validatorVersion: suite.version,
      caseDigest: digest(suite.cases),
      passed: testsPassed,
      contentBinding: { matched: contentBindingMatches, candidateDigest: record.contentDigest, boundDigest: binding?.candidateDigest ?? null },
      claimEvidence: { valid: evidenceValid, entries: evidenceEntries },
      validationScope,
      claims: { declared: declaredClaims, covered: coveredClaims, uncovered: uncoveredClaims },
      results,
      recordedAt: new Date().toISOString(),
    };
    store.transaction(() => {
      const latest = deps.get(context, id);
      if (
        latest.revision !== revision ||
        latest.contentDigest !== record.contentDigest ||
        latest.state !== record.state || openRevalidation(store, latest) !== revalidationRequestId
      ) {
        store.validation(receipt.id, record, { ...receipt, passed: false });
        store.event(id, revision, 'VALIDATION_STALE_NOT_ACTIVATED', { receiptId: receipt.id });
        return;
      }
      // Contribution disposal or validator replacement while awaiting tests cannot activate old code.
      // 动态工厂每次解析都会返回新对象，因此按摘要比对而不是对象同一性。
      const installed = suiteFor(deps, context.pluginId, validatorId, latest);
      if (!installed || validatorDigest(installed) !== validatorDigest(suite)) {
        store.validation(receipt.id, record, { ...receipt, passed: false });
        store.event(id, revision, 'VALIDATOR_CHANGED_NOT_ACTIVATED', { receiptId: receipt.id });
        return;
      }
      // AXFINAL2 本地事务闸：成功回执与激活前，仅对持久原件 pattern 复用共享同步五口核验（与外部导出同一
      // verifyCandidateEvidenceSync，不复制验证逻辑）。直接读持久字段不经投影；同版漂移锁定 revision/digest/
      // state/pattern 与实际 scope 一致；受信宿主按 store 实例首绑（WeakMap），仅按持久 ID+revision 解析四域
      // 项目、真当前轮次与真 PC 双口；PK 端口仍真实动态读取。缺失/错域/撤回/同轮/thenable/不可用一律固定失败
      // 回执与事件（不激活）；非模式旧记录不经过此闸，语义不变；合法 ACTIVE 重验沿用既有 REVALIDATION_VERIFIED。
      const persistedPattern = record.pattern as ExperiencePatternV1 | undefined;
      if (persistedPattern !== undefined) {
        const rejectPattern = (reason: string): void => {
          store.validation(receipt.id, record, { ...receipt, passed: false });
          store.event(id, revision, 'VALIDATION_PATTERN_EVIDENCE_INVALID', { receiptId: receipt.id, reason });
        };
        const latestPattern = latest.pattern as ExperiencePatternV1 | undefined;
        let patternDrifted = latestPattern === undefined;
        if (!patternDrifted) {
          try {
            patternDrifted = canonical(latestPattern) !== canonical(persistedPattern);
          } catch {
            patternDrifted = true;
          }
        }
        if (patternDrifted) {
          rejectPattern('CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED');
          return;
        }
        const host = patternHosts.get(store as object);
        let resolved: ValidationPatternHostResolution | undefined;
        try {
          resolved = host?.resolve({ context, knowledgeId: id, revision });
        } catch {
          resolved = undefined;
        }
        if (!resolved) {
          rejectPattern('TRUSTED_PORT_ERROR');
          return;
        }
        const outcome = verifyCandidateEvidenceSync({
          store: store as unknown as CandidateEvidenceStore,
          pc: resolved.pc,
          trustedScope: resolved.trustedScope,
          runId: resolved.runId,
          knowledgeId: id,
          revision,
          candidate: latest as unknown as CandidateKnowledgeRecord,
          ...(context.pluginId !== undefined ? { pluginId: context.pluginId } : {}),
        });
        if (!outcome.ok || outcome.candidate.knowledgeId !== id || outcome.candidate.revision !== revision
          || outcome.candidate.contentDigest !== record.contentDigest.toLowerCase()) {
          rejectPattern(outcome.ok ? 'CANDIDATE_PATTERN_EVIDENCE_UNVERIFIED' : outcome.code);
          return;
        }
      }
      store.validation(receipt.id, record, receipt);
      if (!testsPassed) {
        store.event(id, revision, 'VALIDATION_FAILED', { receiptId: receipt.id });
        return;
      }
      if (!contentActivation) {
        // Fixed helper tests passing is not evidence that the knowledge text is correct.
        store.event(id, revision, 'VALIDATION_SCOPE_INSUFFICIENT', {
          receiptId: receipt.id,
          reason: declaredClaims.length === 0 ? 'NO_DECLARED_CLAIMS' : contentBindingMatches !== true ? 'CONTENT_BINDING_MISMATCH' : uncoveredClaims.length > 0 ? 'UNCOVERED_CLAIMS' : 'CLAIM_EVIDENCE_INVALID',
          declaredClaims,
          coveredClaims,
          uncoveredClaims,
        });
        return;
      }
      const namespace = { orgId: record.orgId ?? '', region: record.region ?? '' };
      if (revalidationRequestId) {
        store.event(id, revision, 'REVALIDATION_VERIFIED', { revalidationRequestId, receiptId: receipt.id }, namespace);
        return;
      }
      if (deferClinicalActivation(store, latest, receipt.id)) return;
      store.supersedeActive(id, revision, namespace);
      const evidence = activationEvidence({
        knowledgeId: id,
        candidateRevision: revision,
        content: record,
        claims: declaredClaims,
        coverage: {
          suiteId: suite.id,
          suiteVersion: suite.version,
          caseIds: [...passedCaseIds],
          expectedDigests: results.filter((r): r is ValidationResult => r.passed).map((r) => r.expectedDigest),
        },
      });
      store.setState(id, revision, 'ACTIVE', {
        receiptId: receipt.id,
        validationScope,
        validatedClaims: declaredClaims,
        activationEvidence: evidence,
      }, namespace);
    });
    return { ...receipt, state: deps.get(context, id, revision).state };
  }
  /** KA13：为已安装套件签发跨进程验证请求；候选与套件摘要都从 store 读取，不接受模型自报。 */
export function createValidationRequestFor(
  store: KnowledgeStore,
  deps: ValidationDeps,
  context: KnowledgeContext,
    id: string,
    revision: number,
    validatorId: string,
    actor: string,
    executionEpoch = 1,
  ): ValidationRequest {
    validateContext(context);
    identifier(id);
    identifier(actor);
    const record = deps.get(context, id, revision);
    if (record.state !== 'CANDIDATE' || record.kind === 'project_decision') {
      throw new Error('KNOWLEDGE_NOT_TECHNICAL_CANDIDATE');
    }
    // KG5 r1 AC3：隔离中的候选不签发验证请求（hold 解除后恢复）。
    if (revisionHeldOf(store, id, revision, { orgId: record.orgId, region: record.region })) {
      throw new Error('KNOWLEDGE_REVISION_HELD');
    }
    if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length) {
      throw new Error('KNOWLEDGE_EVIDENCE_INCOMPLETE');
    }
    const suite = suiteFor(deps, context.pluginId, validatorId, record);
    if (!suite) throw new Error('KNOWLEDGE_VALIDATOR_NOT_REGISTERED');
    if (!suite.knowledgeIds.includes(id)) throw new Error('KNOWLEDGE_VALIDATOR_TARGET_MISMATCH');
    if (!['positive', 'negative', 'boundary'].every((group) => suite.cases.some((c) => c.group === group))) {
      throw new Error('KNOWLEDGE_CASE_GROUPS_INCOMPLETE');
    }
    if (!Number.isSafeInteger(executionEpoch) || executionEpoch < 1) throw new Error('KNOWLEDGE_EPOCH_INVALID');
    return createValidationRequest({
      requestId: randomUUID(),
      actor,
      pluginId: context.pluginId,
      knowledgeId: id,
      revision,
      candidateDigest: record.contentDigest,
      validatorId: suite.id,
      validatorVersion: suite.version,
      validatorDigest: validatorDigest(suite),
      caseSetDigest: caseSetDigest(suite),
      executionEpoch,
      issuedAt: new Date().toISOString(),
    });
  }

  /**
   * Apply an out-of-process validation receipt. The center never trusts the executor's prose: the
   * request must bind this candidate revision/digest and the installed suite, every declared case
   * must have exactly one result, and activation follows the same claims/coverage rules as the
   * in-process path. A receipt is recorded as evidence even when activation is refused.
   */
export function validateWithReceipt(
  store: KnowledgeStore,
  deps: ValidationDeps,
  context: KnowledgeContext,
    id: string,
    revision: number,
    request: ValidationRequest,
    receipt: ValidationReceipt,
    allowedExecutors: readonly string[],
  ): { receiptDigest: string; state: State; reason?: string; validationScope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY'; duplicate: boolean } {
    validateContext(context);
    identifier(id);
    const record = deps.get(context, id, revision);
    const suite = suiteFor(deps, context.pluginId, request.validatorId, record);
    if (!suite) throw new Error('KNOWLEDGE_VALIDATOR_NOT_REGISTERED');
    if (request.pluginId !== context.pluginId || request.knowledgeId !== id || request.revision !== revision) {
      throw new Error('KNOWLEDGE_REQUEST_TARGET_MISMATCH');
    }
    if (!bindRequestCandidate(request, record)) throw new Error('KNOWLEDGE_REQUEST_DIGEST_MISMATCH');
    // The request must describe the currently installed suite, not an older one the executor kept.
    if (request.validatorVersion !== suite.version || request.validatorDigest !== validatorDigest(suite)) {
      throw new Error('KNOWLEDGE_VALIDATOR_CHANGED');
    }
    if (request.caseSetDigest !== caseSetDigest(suite)) throw new Error('KNOWLEDGE_CASE_SET_CHANGED');
    const verified = verifyValidationReceipt(request, receipt, [...allowedExecutors]);
    // 结构合同已在协议层统一核验（含伪 passed 与退出证据形状）；这里只把拒绝原因落成稳定错误码。
    if (!verified.ok) throw new Error(receiptRejectionCode(verified.reason));
    const expectedCases = new Map(suite.cases.map((testCase) => [testCase.id, testCase]));
    if (receipt.results.length !== suite.cases.length) throw new Error('KNOWLEDGE_RECEIPT_CASE_COUNT_MISMATCH');
    const seen = new Set<string>();
    const results: ValidationResult[] = receipt.results.map((result) => {
      const expected = expectedCases.get(result.id);
      if (!expected || seen.has(result.id)) throw new Error('KNOWLEDGE_RECEIPT_CASE_MISMATCH');
      seen.add(result.id);
      if (result.group !== expected.group) throw new Error('KNOWLEDGE_RECEIPT_GROUP_MISMATCH');
      if (result.expectedDigest !== digest(expected.expected)) throw new Error('KNOWLEDGE_RECEIPT_EXPECTATION_MISMATCH');
      return { ...result };
    });
    const declaredClaims = [...(record.claims ?? [])];
    const binding = suite.coverage?.find((entry) => entry.knowledgeId === id);
    const contentBindingMatches = binding?.candidateDigest === record.contentDigest;
    const coveredClaims = contentBindingMatches ? [...(binding?.claims ?? [])] : [];
    const uncoveredClaims = declaredClaims.filter((claim) => !coveredClaims.includes(claim));
    const testsPassed = results.every((result) => result.passed);
    const passedCaseIds = new Set(results.filter((result) => result.passed).map((result) => result.id));
    const evidenceEntries = binding?.evidence ?? [];
    const evidenceValid = evidenceEntries.length === 0 || evidenceEntries.every((entry) =>
      entry.suiteId === suite.id && entry.suiteVersion === suite.version &&
      entry.caseIds.length > 0 && entry.caseIds.every((caseId) => passedCaseIds.has(caseId)));
    // AXREC1：与 V01 同口径，结构化声明检查必须全覆盖且每条 check 的用例实际通过。
    const claimCheck = claimChecksValid(
      binding,
      declaredClaims,
      new Set(suite.cases.map((testCase) => testCase.id)),
      passedCaseIds,
    );
    const exitProven = exitProvesCompletion(receipt);
    const contentActivation = testsPassed && contentBindingMatches === true && declaredClaims.length > 0 &&
      uncoveredClaims.length === 0 && evidenceValid && claimCheck.valid && exitProven;
    const validationScope = contentActivation ? ('CONTENT_CLAIMS' as const) : ('TOOL_REGRESSION_ONLY' as const);
    const receiptId = receiptDigest(receipt);
    // 一次性回执（M2-03）：同一回执重复投递幂等返回原结局；同一请求的第二份不同回执拒绝。
    const already = store.receiptByDigest(receiptId);
    if (already) {
      const current = deps.get(context, id);
      return {
        receiptDigest: receiptId,
        state: current.state,
        ...(already.outcome === 'ACTIVATED' ? {} : { reason: already.outcome }),
        validationScope: already.validationScope as 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY',
        duplicate: true,
      };
    }
    if (store.receiptByRequest(request.requestId)) throw new Error('KNOWLEDGE_RECEIPT_ALREADY_APPLIED');
    let state: State = record.state;
    let reason: string | undefined;
    let outcome = 'NOT_APPLIED';
    store.transaction(() => {
      store.validation(receiptId, record, {
        source: 'cross-process',
        requestId: request.requestId,
        requestDigest: receipt.requestDigest,
        executorId: receipt.executorId,
        results,
        validationScope,
        passed: testsPassed,
        ...(receipt.exit !== undefined ? { exit: receipt.exit } : {}),
      });
      const latest = deps.get(context, id);
      // KG5 r1 AC3：候选在验证期间被隔离（hold）视同 drift——不激活、留 VALIDATION_RECEIPT_STALE 审计。
      if (latest.revision !== revision || latest.contentDigest !== record.contentDigest || latest.state !== 'CANDIDATE'
        || openRevalidation(store, latest)
        || (latest.state === 'CANDIDATE' && revisionHeldOf(store, id, revision, { orgId: latest.orgId, region: latest.region }))) {
        store.event(id, revision, 'VALIDATION_RECEIPT_STALE', { receiptId });
        state = latest.state;
        reason = 'VALIDATION_STALE_NOT_ACTIVATED';
        outcome = reason;
        return;
      }
      if (!testsPassed) {
        store.event(id, revision, 'VALIDATION_FAILED', { receiptId, source: 'cross-process' });
        state = latest.state;
        reason = 'VALIDATION_FAILED';
        outcome = reason;
        return;
      }
      if (!contentActivation) {
        store.event(id, revision, 'VALIDATION_SCOPE_INSUFFICIENT', {
          receiptId,
          source: 'cross-process',
          reason: declaredClaims.length === 0
            ? 'NO_DECLARED_CLAIMS'
            : contentBindingMatches !== true
              ? 'CONTENT_BINDING_MISMATCH'
              : uncoveredClaims.length > 0
                ? 'UNCOVERED_CLAIMS'
                : !exitProven
                  ? 'EXIT_PROOF_MISSING'
                  : 'CLAIM_EVIDENCE_INVALID',
          declaredClaims,
          coveredClaims,
          uncoveredClaims,
        });
        state = latest.state;
        reason = 'VALIDATION_SCOPE_INSUFFICIENT';
        outcome = reason;
        return;
      }
      const namespace = { orgId: record.orgId ?? '', region: record.region ?? '' };
      if (deferClinicalActivation(store, latest, receiptId)) {
        state = latest.state;
        reason = outcome = CLINICAL_REVIEW_REQUIRED;
        return;
      }
      store.supersedeActive(id, revision, namespace);
      const evidence = activationEvidence({
        knowledgeId: id,
        candidateRevision: revision,
        content: record,
        claims: declaredClaims,
        coverage: {
          suiteId: suite.id,
          suiteVersion: suite.version,
          caseIds: [...passedCaseIds],
          expectedDigests: results.filter((result) => result.passed).map((result) => result.expectedDigest),
        },
      });
      store.setState(id, revision, 'ACTIVE', {
        receiptId,
        source: 'cross-process',
        executorId: receipt.executorId,
        validationScope,
        validatedClaims: declaredClaims,
        activationEvidence: evidence,
      }, namespace);
      state = 'ACTIVE';
      outcome = 'ACTIVATED';
    });
    store.recordReceipt({
      receiptDigest: receiptId,
      requestId: request.requestId,
      pluginId: context.pluginId,
      knowledgeId: id,
      revision,
      executorId: receipt.executorId,
      outcome,
      validationScope,
      detail: reason ? { reason } : {},
      appliedAt: new Date().toISOString(),
    });
    return { receiptDigest: receiptId, state, ...(reason ? { reason } : {}), validationScope, duplicate: false };
  }
  // ================= V 族：独立验证请求/回执/结局（D23 · D05 §2.4/§3） =================
  /** 回执权限有效期（D05 V-01：默认 900 秒）；到期不可用，续期=新请求新权限。 */
const RECEIPT_PERMISSION_TTL_MS = 900_000;

  /** 候选与已安装套件都从 store/注册表读取：不接受模型自报摘要、验证器或执行器目录。 */
function technicalValidationTarget(
  store: KnowledgeStore,
  deps: ValidationDeps,
  context: KnowledgeContext,
    id: string,
    revision: number,
    validatorId: string,
  ): { record: KnowledgeRecord; suite: ValidationSuite } {
    const record = deps.get(context, id, revision);
    if (record.state !== 'CANDIDATE' || record.kind === 'project_decision') {
      throw new Error('KNOWLEDGE_NOT_TECHNICAL_CANDIDATE');
    }
    // KG5 r1 AC3：隔离中的候选不签发验证请求（hold 解除后恢复）。
    if (revisionHeldOf(store, id, revision, { orgId: record.orgId, region: record.region })) {
      throw new Error('KNOWLEDGE_REVISION_HELD');
    }
    if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length) {
      throw new Error('KNOWLEDGE_EVIDENCE_INCOMPLETE');
    }
    const suite = suiteFor(deps, context.pluginId, validatorId, record);
    if (!suite) throw new Error('KNOWLEDGE_VALIDATOR_NOT_REGISTERED');
    if (!suite.knowledgeIds.includes(id)) throw new Error('KNOWLEDGE_VALIDATOR_TARGET_MISMATCH');
    if (!['positive', 'negative', 'boundary'].every((group) => suite.cases.some((testCase) => testCase.group === group))) {
      throw new Error('KNOWLEDGE_CASE_GROUPS_INCOMPLETE');
    }
    return { record, suite };
  }

  /** V-01 issueValidationRequest：中心签发请求并附一次性回执权限。
   *  只有 operator/service（控制面派发或人工操作）可签发；普通 Agent 只能提交候选与学习个案，
   *  拿不到请求与权限，也就没有自激活通道。同键同内容返回原请求且不重签权限。 */
export function issueValidationRequest(
  store: KnowledgeStore,
  deps: ValidationDeps,
  principal: KnowledgePrincipal,
    input: {
      pluginId: string;
      projectId?: string;
      knowledgeId: string;
      revision: number;
      validatorId: string;
      executionEpoch: number;
      executorId: string;
    },
  ): ValidationRequestV2 & { duplicate: boolean } {
    identifier(principal.actorId);
    const kind = principal.kind ?? 'agent';
    if (kind !== 'operator' && kind !== 'service') throw new Error('KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED');
    if (!input || typeof input !== 'object') throw new Error('KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED');
    identifier(input.pluginId);
    identifier(input.knowledgeId);
    identifier(input.validatorId);
    identifier(input.executorId);
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw new Error('KNOWLEDGE_NOT_FOUND');
    if (!Number.isSafeInteger(input.executionEpoch) || input.executionEpoch < 1) throw new Error('KNOWLEDGE_EPOCH_INVALID');
    const orgId = principal.orgId ?? '';
    const region = principal.region ?? '';
    const context: KnowledgeContext = {
      pluginId: input.pluginId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
      ...(principal.region !== undefined ? { region: principal.region } : {}),
    };
    const { record, suite } = technicalValidationTarget(store, deps, context, input.knowledgeId, input.revision, input.validatorId);
    const suiteDigest = validatorDigest(suite);
    const caseDigest = caseSetDigest(suite);
    // 幂等键包含租户与执行实例：一次性权限按执行实例签发，换实例必须是新请求（不得复用他人权限）。
    const idempotencyKey = digest({
      pluginId: input.pluginId,
      orgId,
      region,
      projectId: input.projectId ?? null,
      knowledgeId: input.knowledgeId,
      revision: input.revision,
      candidateDigest: record.contentDigest,
      validatorDigest: suiteDigest,
      caseSetDigest: caseDigest,
      executionEpoch: input.executionEpoch,
      executorId: input.executorId,
    });
    const prior = store.validationRequestByKey(idempotencyKey);
    if (prior) return { ...(prior.body as ValidationRequestV2), duplicate: true };
    const requestId = randomUUID();
    const issuedAt = new Date().toISOString();
    const permission: ReceiptPermission = {
      permissionId: randomUUID(),
      issuedTo: input.executorId,
      requestId,
      executionEpoch: input.executionEpoch,
      issuedAt,
      expiresAt: new Date(Date.parse(issuedAt) + RECEIPT_PERMISSION_TTL_MS).toISOString(),
      nonce: randomUUID(),
    };
    const plan: PlanBinding = {
      pluginId: input.pluginId,
      knowledgeId: input.knowledgeId,
      revision: input.revision,
      candidateDigest: record.contentDigest,
      validatorId: suite.id,
      validatorVersion: suite.version,
      validatorDigest: suiteDigest,
      caseSetDigest: caseDigest,
      executionEpoch: input.executionEpoch,
      executorId: input.executorId,
    };
    const request: ValidationRequestV2 = {
      ...createValidationRequest({
        requestId,
        actor: principal.actorId,
        pluginId: input.pluginId,
        knowledgeId: input.knowledgeId,
        revision: input.revision,
        candidateDigest: record.contentDigest,
        validatorId: suite.id,
        validatorVersion: suite.version,
        validatorDigest: suiteDigest,
        caseSetDigest: caseDigest,
        executionEpoch: input.executionEpoch,
        issuedAt,
      }),
      executionPlanDigest: executionPlanDigest(plan),
      runtimeBundleDigest: runtimeBundleDigest(plan),
      receiptPermission: permission,
    };
    store.transaction(() => {
      store.validationRequestInsert({
        requestId,
        idempotencyKey,
        pluginId: input.pluginId,
        orgId,
        region,
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        knowledgeId: input.knowledgeId,
        revision: input.revision,
        candidateDigest: record.contentDigest,
        validatorId: suite.id,
        validatorVersion: suite.version,
        validatorDigest: suiteDigest,
        caseSetDigest: caseDigest,
        executionEpoch: input.executionEpoch,
        issuedAt,
        body: request,
      });
      store.receiptPermissionInsert({
        permissionId: permission.permissionId,
        requestId,
        issuedTo: permission.issuedTo,
        executionEpoch: permission.executionEpoch,
        nonce: permission.nonce,
        issuedAt: permission.issuedAt,
        expiresAt: permission.expiresAt,
      });
    });
    return { ...request, duplicate: false };
  }

  /** V-02 applyValidationReceipt：一次性回执核验 + 事务内 CAS 激活。
   *  提交主体必须是被分配的执行实例（kind='validator'）且与权限 issuedTo 一致；
   *  普通 Agent/操作者通道没有激活权。请求与权限只从中心签发台账回读，不接受调用方自造。 */
export function applyValidationReceipt(
  store: KnowledgeStore,
  deps: ValidationDeps,
  principal: KnowledgePrincipal,
    input: { requestId: string; executionEpoch: number; permissionId: string; receipt: ValidationReceiptV2 },
  ): {
    receiptDigest: string;
    state: State;
    reason?: string;
    validationScope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY';
    duplicate: boolean;
    supersededReceipts: string[];
  } {
    identifier(principal.actorId);
    // 普通 Agent/操作者没有激活权：回执只接受请求分配的执行实例。
    if ((principal.kind ?? 'agent') !== 'validator') throw new Error('KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH');
    if (!input || typeof input !== 'object' || typeof input.requestId !== 'string' || !input.requestId) {
      throw new Error('KNOWLEDGE_RECEIPT_PERMISSION_ABSENT');
    }
    identifier(input.requestId);
    if (typeof input.permissionId !== 'string' || !input.permissionId) throw new Error('KNOWLEDGE_RECEIPT_PERMISSION_ABSENT');
    identifier(input.permissionId);
    if (!Number.isSafeInteger(input.executionEpoch) || input.executionEpoch < 1) throw new Error('KNOWLEDGE_EPOCH_INVALID');
    const receipt = input.receipt;
    if (!receipt || typeof receipt !== 'object') throw new Error('KNOWLEDGE_RECEIPT_REJECTED:RECEIPT_INVALID');
    const stored = store.validationRequest(input.requestId);
    // 请求不存在或不属于本主体租户，与"无权限"不可区分（掩蔽）。
    if (!stored || stored.orgId !== (principal.orgId ?? '') || stored.region !== (principal.region ?? '')) {
      throw new Error('KNOWLEDGE_RECEIPT_PERMISSION_ABSENT');
    }
    const request = stored.body as ValidationRequestV2;
    const permission = store.receiptPermission(input.permissionId);
    if (
      !permission ||
      permission.requestId !== request.requestId ||
      request.receiptPermission?.permissionId !== permission.permissionId
    ) {
      throw new Error('KNOWLEDGE_RECEIPT_PERMISSION_ABSENT');
    }
    if (isPermissionExpired(permission)) throw new Error('KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED');
    if (input.executionEpoch !== request.executionEpoch || permission.executionEpoch !== request.executionEpoch) {
      throw new Error('KNOWLEDGE_RECEIPT_EPOCH_MISMATCH');
    }
    if (permission.issuedTo !== principal.actorId || receipt.executorId !== principal.actorId) {
      throw new Error('KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH');
    }
    const receiptId = receiptDigest(receipt);
    const context: KnowledgeContext = {
      pluginId: stored.pluginId,
      ...(stored.projectId !== undefined ? { projectId: stored.projectId } : {}),
      ...(stored.orgId ? { orgId: stored.orgId } : {}),
      ...(stored.region ? { region: stored.region } : {}),
    };
    // 一次性回执：同一回执摘要重复投递幂等返回原结局；同请求第二份不同回执拒绝。
    const already = store.receiptByDigest(receiptId);
    if (already) {
      const current = deps.get(context, stored.knowledgeId, stored.revision);
      return {
        receiptDigest: receiptId,
        state: current.state,
        ...(already.outcome === 'ACTIVATED' ? {} : { reason: already.outcome }),
        validationScope: already.validationScope as 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY',
        duplicate: true,
        supersededReceipts: [],
      };
    }
    if (store.receiptByRequest(request.requestId)) throw new Error('KNOWLEDGE_RECEIPT_ALREADY_APPLIED');
    const verified = verifyValidationReceiptV2(request, receipt);
    const emptyResults = !verified.ok && verified.reason === 'RESULTS_EMPTY';
    if (!verified.ok && !emptyResults) throw new Error(receiptRejectionCode(verified.reason));
    // 回执必须描述当前已安装套件，不能拿旧套件/旧用例集当证据。
    const target = deps.get(context, stored.knowledgeId, stored.revision);
    const suite = suiteFor(deps, stored.pluginId, request.validatorId, target);
    if (!suite) throw new Error('KNOWLEDGE_VALIDATOR_NOT_REGISTERED');
    if (request.validatorVersion !== suite.version || request.validatorDigest !== validatorDigest(suite)) {
      throw new Error('KNOWLEDGE_VALIDATOR_CHANGED');
    }
    if (request.caseSetDigest !== caseSetDigest(suite)) throw new Error('KNOWLEDGE_CASE_SET_CHANGED');
    const results: ValidationResult[] = [];
    if (!emptyResults) {
      const expectedCases = new Map(suite.cases.map((testCase) => [testCase.id, testCase]));
      if (receipt.results.length !== suite.cases.length) throw new Error('KNOWLEDGE_RECEIPT_CASE_COUNT_MISMATCH');
      const seen = new Set<string>();
      for (const result of receipt.results) {
        const expected = expectedCases.get(result.id);
        if (!expected || seen.has(result.id)) throw new Error('KNOWLEDGE_RECEIPT_CASE_MISMATCH');
        seen.add(result.id);
        if (result.group !== expected.group) throw new Error('KNOWLEDGE_RECEIPT_GROUP_MISMATCH');
        if (result.expectedDigest !== digest(expected.expected)) throw new Error('KNOWLEDGE_RECEIPT_EXPECTATION_MISMATCH');
        // H03-01：模型伪 passed 封堵——中心按摘要重算，passed 必须与 actualDigest===expectedDigest 一致。
        // 声称 passed 但实际输出与预期摘要不符的回执一律拒绝，候选状态不变。
        if (result.passed && result.actualDigest !== result.expectedDigest) throw new Error('KNOWLEDGE_RECEIPT_FAKE_PASSED');
        results.push({ ...result });
      }
    }
    let state: State = 'CANDIDATE';
    let reason: string | undefined;
    let validationScope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY' = 'TOOL_REGRESSION_ONLY';
    let driftReason: string | undefined;
    let coverageEmpty = emptyResults;
    const appliedAt = new Date().toISOString();
    store.transaction(() => {
      // CAS：事务内重读候选当前修订/摘要/状态；判断与写状态在同一事务内完成（D05 §3.2 #7）。
      // validated = 回执实际核验的那一版（证据落点）；current = 该知识当前最新修订（激活基准）。
      const namespace = { orgId: stored.orgId, region: stored.region };
      const validated = store.get(stored.knowledgeId, stored.revision, namespace);
      const current = store.get(stored.knowledgeId, undefined, namespace);
      if (!validated || !current) throw new Error('KNOWLEDGE_NOT_FOUND');
      // 一次性权限：同一权限只能被一份回执消费（并发重复提交在此失败关闭）。
      if (!store.consumeReceiptPermission(permission.permissionId, receiptId, appliedAt)) {
        throw new Error('KNOWLEDGE_RECEIPT_ALREADY_APPLIED');
      }
      const withdrawal = store.releaseWithdrawal(stored.knowledgeId, stored.revision, { orgId: stored.orgId, region: stored.region });
      // KG5 r1 AC3：候选在验证期间被隔离（hold）视同 drift——不激活、留审计（保留审核/追溯口径）。
      const held = validated.state === 'CANDIDATE' && revisionHeldOf(store, stored.knowledgeId, stored.revision, namespace);
      const drift =
        current.revision !== stored.revision ||
        validated.contentDigest !== request.candidateDigest ||
        validated.state !== 'CANDIDATE' || openRevalidation(store, validated) !== undefined ||
        current.kind === 'project_decision' ||
        validated.kind === 'project_decision' ||
        withdrawal !== undefined ||
        held;
      const writeEvidence = (scope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY', passed: boolean) =>
        store.validation(receiptId, validated, {
          source: 'cross-process',
          requestId: request.requestId,
          permissionId: permission.permissionId,
          requestDigest: receipt.requestDigest,
          executorId: receipt.executorId,
          executionEpoch: request.executionEpoch,
          executionPlanDigest: request.executionPlanDigest,
          runtimeBundleDigest: request.runtimeBundleDigest,
          results,
          passed,
          validationScope: scope,
          ...(receipt.startedAt !== undefined ? { startedAt: receipt.startedAt } : {}),
          ...(receipt.finishedAt !== undefined ? { finishedAt: receipt.finishedAt } : {}),
          ...(receipt.exit !== undefined ? { exit: receipt.exit } : {}),
        });
      const finish = (outcome: string, scope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY', projection: 'ANALYSED' | 'NO_OUTPUT' | 'RETRY' | 'CANDIDATE', why?: string) => {
        store.recordReceipt({
          receiptDigest: receiptId,
          requestId: request.requestId,
          pluginId: stored.pluginId,
          knowledgeId: stored.knowledgeId,
          revision: stored.revision,
          executorId: receipt.executorId,
          outcome,
          validationScope: scope,
          detail: {
            ...(why !== undefined ? { reason: why } : {}),
            executionEpoch: request.executionEpoch,
            permissionId: permission.permissionId,
          },
          appliedAt,
        });
        store.validationOutcomeAppend({
          idempotencyKey: `validation:${receiptId}:${projection}`,
          pluginId: stored.pluginId,
          knowledgeId: stored.knowledgeId,
          revision: stored.revision,
          candidateDigest: request.candidateDigest,
          kind: projection,
          receiptDigest: receiptId,
          ...(why !== undefined ? { reason: why } : {}),
          detail: { executionEpoch: request.executionEpoch, permissionId: permission.permissionId, validationScope: scope },
          recordedAt: appliedAt,
        });
        state = outcome === 'ACTIVATED' ? 'ACTIVE' : validated.state;
        reason = why;
        validationScope = scope;
      };
      if (drift) {
        driftReason = withdrawal !== undefined ? 'WITHDRAWN' : held ? 'REVISION_HELD' : 'REVISION_DRIFT';
        writeEvidence('TOOL_REGRESSION_ONLY', false);
        store.event(stored.knowledgeId, stored.revision, 'VALIDATION_RECEIPT_STALE', {
          receiptId,
          reason: driftReason,
          executorId: receipt.executorId,
        });
        finish(driftReason, 'TOOL_REGRESSION_ONLY', 'RETRY', 'VALIDATION_STALE_NOT_ACTIVATED');
        return;
      }
      const declaredClaims = [...(validated.claims ?? [])];
      const binding = suite.coverage?.find((entry) => entry.knowledgeId === validated.knowledgeId);
      const contentBindingMatches = binding?.candidateDigest === validated.contentDigest;
      const coveredClaims = contentBindingMatches ? [...(binding?.claims ?? [])] : [];
      const uncoveredClaims = declaredClaims.filter((claim) => !coveredClaims.includes(claim));
      const testsPassed = results.length > 0 && results.every((result) => result.passed);
      const passedCaseIds = new Set(results.filter((result) => result.passed).map((result) => result.id));
      const evidenceEntries = binding?.evidence ?? [];
      const evidenceValid = evidenceEntries.length === 0 || evidenceEntries.every((entry) =>
        entry.suiteId === suite.id && entry.suiteVersion === suite.version &&
        entry.caseIds.length > 0 && entry.caseIds.every((caseId) => passedCaseIds.has(caseId)));
      // 空覆盖（0 用例结果或候选 0 claims）永不激活：固定 helper 通过 ≠ 知识正文已验证。
      if (results.length === 0 || declaredClaims.length === 0) {
        writeEvidence('TOOL_REGRESSION_ONLY', false);
        store.event(stored.knowledgeId, stored.revision, 'VALIDATION_SCOPE_INSUFFICIENT', {
          receiptId,
          source: 'cross-process',
          reason: results.length === 0 ? 'NO_CASE_RESULTS' : 'NO_DECLARED_CLAIMS',
          declaredClaims,
          coveredClaims,
        });
        coverageEmpty = true;
        finish('COVERAGE_EMPTY', 'TOOL_REGRESSION_ONLY', 'RETRY', 'COVERAGE_EMPTY');
        return;
      }
      if (!testsPassed) {
        writeEvidence('TOOL_REGRESSION_ONLY', false);
        store.event(stored.knowledgeId, stored.revision, 'VALIDATION_FAILED', { receiptId, source: 'cross-process' });
        finish('VALIDATION_FAILED', 'TOOL_REGRESSION_ONLY', 'RETRY', 'VALIDATION_FAILED');
        return;
      }
      // H03-02：结构化断言全覆盖且每条 check 的用例都通过，才允许内容激活。
      const claimCheck = claimChecksValid(
        binding,
        declaredClaims,
        new Set(suite.cases.map((testCase) => testCase.id)),
        passedCaseIds,
      );
      // QA P0-6：回执必须携带真实进程退出证据。此前 `receipt.exit` 可选且从不校验，
      // 于是「不执行套件、照抄 digest(expected)」的伪造回执也能激活为 CONTENT_CLAIMS。
      // 现在：exit 缺失、outcome 非 COMPLETED、或 exitCode 非 0 → 不得内容激活（降级 TOOL_REGRESSION_ONLY）。
      // 判定与 V-01 路径共用 exitProvesCompletion（审计 §9.6：两条路径同口径）。
      const exitProven = exitProvesCompletion(receipt);
      const contentActivation = contentBindingMatches === true && uncoveredClaims.length === 0 && evidenceValid
        && claimCheck.valid && exitProven;
      if (!contentActivation) {
        writeEvidence('TOOL_REGRESSION_ONLY', true);
        store.event(stored.knowledgeId, stored.revision, 'VALIDATION_SCOPE_INSUFFICIENT', {
          receiptId,
          source: 'cross-process',
          reason: contentBindingMatches !== true ? 'CONTENT_BINDING_MISMATCH'
            : uncoveredClaims.length > 0 ? 'UNCOVERED_CLAIMS'
            : !claimCheck.valid ? `CLAIM_CHECK_INVALID:${claimCheck.reason}`
            : !exitProven ? 'EXIT_PROOF_MISSING'
            : 'CLAIM_EVIDENCE_INVALID',
          declaredClaims,
          coveredClaims,
          uncoveredClaims,
        });
        finish('VALIDATION_SCOPE_INSUFFICIENT', 'TOOL_REGRESSION_ONLY', 'NO_OUTPUT', 'VALIDATION_SCOPE_INSUFFICIENT');
        return;
      }
      const evidence = activationEvidence({
        knowledgeId: validated.knowledgeId,
        candidateRevision: validated.revision,
        content: validated,
        claims: declaredClaims,
        coverage: {
          suiteId: suite.id,
          suiteVersion: suite.version,
          caseIds: [...passedCaseIds],
          expectedDigests: results.filter((result) => result.passed).map((result) => result.expectedDigest),
        },
      });
      writeEvidence('CONTENT_CLAIMS', true);
      if (deferClinicalActivation(store, validated, receiptId)) {
        finish(CLINICAL_REVIEW_REQUIRED, 'CONTENT_CLAIMS', 'CANDIDATE', CLINICAL_REVIEW_REQUIRED);
        return;
      }
      store.supersedeActive(stored.knowledgeId, stored.revision, namespace);
      store.setState(stored.knowledgeId, stored.revision, 'ACTIVE', {
        receiptId,
        source: 'cross-process',
        executorId: receipt.executorId,
        permissionId: permission.permissionId,
        validationScope: 'CONTENT_CLAIMS',
        validatedClaims: declaredClaims,
        activationEvidence: evidence,
      }, namespace);
      state = 'ACTIVE';
      finish('ACTIVATED', 'CONTENT_CLAIMS', 'ANALYSED');
    });
    // 留痕已完成：被撤回/漂移或空覆盖的回执记账后拒绝，不静默转通过。
    // KG5-CONS r3：driftReason 是事务内判定值，随错误属性带出供调度侧精确分类，保持原码与 409。
    if (driftReason !== undefined) {
      const driftError: ReceiptDriftError = Object.assign(new Error('KNOWLEDGE_RECEIPT_REVISION_DRIFT'), { driftKind: driftReason });
      throw driftError;
    }
    if (coverageEmpty) throw new Error('KNOWLEDGE_RECEIPT_COVERAGE_EMPTY');
    return {
      receiptDigest: receiptId,
      state,
      ...(reason !== undefined ? { reason } : {}),
      validationScope,
      duplicate: false,
      supersededReceipts: [],
    };
  }

  /** V-03 queryValidationOutcome：只增不改的结局投影（ANALYSED/NO_OUTPUT/CANDIDATE/RETRY）。 */
export function queryValidationOutcome(
  store: KnowledgeStore,
  deps: ValidationDeps,
  principal: KnowledgePrincipal,
    input: { pluginId: string; knowledgeId: string; revision?: number },
  ): {
    knowledgeId: string;
    revision: number;
    candidateDigest: string;
    outcomes: Array<{ kind: 'ANALYSED' | 'NO_OUTPUT' | 'CANDIDATE' | 'RETRY'; revision: number; at: string; reason?: string; receiptDigest?: string }>;
    lastActivation?: { receiptDigest: string; at: string; executionEpoch?: number };
  } {
    identifier(principal.actorId);
    identifier(input.pluginId);
    identifier(input.knowledgeId);
    if (input.revision !== undefined && (!Number.isSafeInteger(input.revision) || input.revision < 1)) {
      throw new Error('KNOWLEDGE_NOT_FOUND');
    }
    const context: KnowledgeContext = {
      pluginId: input.pluginId,
      ...(principal.orgId !== undefined ? { orgId: principal.orgId } : {}),
      ...(principal.region !== undefined ? { region: principal.region } : {}),
    };
    const record = input.revision === undefined ? deps.get(context, input.knowledgeId) : deps.get(context, input.knowledgeId, input.revision);
    // 指定修订只回该修订的结局；不指定时回该知识条目的全部结局历史（每条自带 revision），
    // 使"旧修订上的重试/漂移"仍可审计，而不是被最新修订遮蔽。
    const rows = store.validationOutcomes(input.knowledgeId, input.revision);
    const outcomes = rows.map((row) => ({
      kind: row.kind,
      revision: row.revision,
      at: row.recordedAt,
      ...(row.reason !== undefined ? { reason: row.reason } : {}),
      ...(row.receiptDigest !== undefined ? { receiptDigest: row.receiptDigest } : {}),
    }));
    const activation = [...rows].reverse().find((row) => row.kind === 'ANALYSED' && row.receiptDigest !== undefined);
    const activationEpoch = (activation?.detail as { executionEpoch?: number } | undefined)?.executionEpoch;
    return {
      knowledgeId: input.knowledgeId,
      revision: record.revision,
      candidateDigest: record.contentDigest,
      outcomes,
      ...(activation !== undefined && activation.receiptDigest !== undefined
        ? {
            lastActivation: {
              receiptDigest: activation.receiptDigest,
              at: activation.recordedAt,
              ...(activationEpoch !== undefined ? { executionEpoch: activationEpoch } : {}),
            },
          }
        : {}),
    };
  }
