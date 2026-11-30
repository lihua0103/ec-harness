/** V 族：独立验证请求/回执/结局 + 进程内激活（D23 · D05 §2.4/§3）。
 *  从 KnowledgeService 抽出的内聚簇：validate / createValidationRequestFor / validateWithReceipt /
 *  issueValidationRequest / applyValidationReceipt / queryValidationOutcome + technicalValidationTarget。
 *  依赖 KnowledgeStore + 服务回调（get / suites 注册表）以 deps 注入；类方法委托到此处，行为不变。 */
import { randomUUID } from 'node:crypto';
import type { KnowledgeStore } from './store.js';
import type { KnowledgeContext, KnowledgeRecord, State, ValidationSuite } from './schema.js';
import { canonical, digest, identifier, validateContext } from './schema.js';
import type { KnowledgePrincipal } from './identity-scope.js';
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
}

function receiptRejectionCode(reason: string): string {
  switch (reason) {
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
    default:
      return `KNOWLEDGE_RECEIPT_REJECTED:${reason}`;
  }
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
    if (principal !== undefined) {
      identifier(principal.actorId);
      if ((principal.kind ?? 'agent') !== 'validator') throw new Error('KNOWLEDGE_ACTIVATION_NOT_ALLOWED');
    }
    const record = deps.get(context, id, revision);
    if (record.state !== 'CANDIDATE' || record.kind === 'project_decision')
      throw new Error('KNOWLEDGE_NOT_TECHNICAL_CANDIDATE');
    if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length)
      throw new Error('KNOWLEDGE_EVIDENCE_INCOMPLETE');
    const suite = deps.suites.get(`${context.pluginId}:${validatorId}`);
    if (!suite) throw new Error('KNOWLEDGE_VALIDATOR_NOT_REGISTERED');
    if (!suite.knowledgeIds.includes(id)) throw new Error('KNOWLEDGE_VALIDATOR_TARGET_MISMATCH');
    if (!['positive', 'negative', 'boundary'].every((g) => suite.cases.some((c) => c.group === g)))
      throw new Error('KNOWLEDGE_CASE_GROUPS_INCOMPLETE');
    const results = [];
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
    const contentActivation = testsPassed && contentBindingMatches === true && declaredClaims.length > 0 &&
      uncoveredClaims.length === 0 && evidenceValid;
    const validationScope = contentActivation ? ('CONTENT_CLAIMS' as const) : ('TOOL_REGRESSION_ONLY' as const);
    const receipt = {
      id: randomUUID(),
      candidateId: id,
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
      store.validation(receipt.id, record, receipt);
      const latest = deps.get(context, id);
      if (
        latest.revision !== revision ||
        latest.contentDigest !== record.contentDigest ||
        latest.state !== 'CANDIDATE'
      ) {
        store.event(id, revision, 'VALIDATION_STALE_NOT_ACTIVATED', { receiptId: receipt.id });
        return;
      }
      // Contribution disposal or validator replacement while awaiting tests cannot activate old code.
      if (deps.suites.get(`${context.pluginId}:${validatorId}`) !== suite) {
        store.event(id, revision, 'VALIDATOR_CHANGED_NOT_ACTIVATED', { receiptId: receipt.id });
        return;
      }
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
      store.supersedeActive(id, revision);
      store.setState(id, revision, 'ACTIVE', {
        receiptId: receipt.id,
        validationScope,
        validatedClaims: declaredClaims,
      });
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
    if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length) {
      throw new Error('KNOWLEDGE_EVIDENCE_INCOMPLETE');
    }
    const suite = deps.suites.get(`${context.pluginId}:${validatorId}`);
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
    const suite = deps.suites.get(`${context.pluginId}:${request.validatorId}`);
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
    if (!verified.ok) throw new Error(`KNOWLEDGE_RECEIPT_REJECTED:${verified.reason}`);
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
    const contentActivation = testsPassed && contentBindingMatches === true && declaredClaims.length > 0 &&
      uncoveredClaims.length === 0 && evidenceValid;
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
        requestDigest: receipt.requestDigest,
        executorId: receipt.executorId,
        results,
        validationScope,
        passed: testsPassed,
      });
      const latest = deps.get(context, id);
      if (latest.revision !== revision || latest.contentDigest !== record.contentDigest || latest.state !== 'CANDIDATE') {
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
      store.supersedeActive(id, revision);
      store.setState(id, revision, 'ACTIVE', {
        receiptId,
        source: 'cross-process',
        executorId: receipt.executorId,
        validationScope,
        validatedClaims: declaredClaims,
      });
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
    if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length) {
      throw new Error('KNOWLEDGE_EVIDENCE_INCOMPLETE');
    }
    const suite = deps.suites.get(`${context.pluginId}:${validatorId}`);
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
    const { record, suite } = technicalValidationTarget(deps, context, input.knowledgeId, input.revision, input.validatorId);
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
    const suite = deps.suites.get(`${stored.pluginId}:${request.validatorId}`);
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
      const validated = store.get(stored.knowledgeId, stored.revision);
      const current = store.get(stored.knowledgeId);
      if (!validated || !current) throw new Error('KNOWLEDGE_NOT_FOUND');
      // 一次性权限：同一权限只能被一份回执消费（并发重复提交在此失败关闭）。
      if (!store.consumeReceiptPermission(permission.permissionId, receiptId, appliedAt)) {
        throw new Error('KNOWLEDGE_RECEIPT_ALREADY_APPLIED');
      }
      const withdrawal = store.releaseWithdrawal(stored.knowledgeId, stored.revision);
      const drift =
        current.revision !== stored.revision ||
        validated.contentDigest !== request.candidateDigest ||
        validated.state !== 'CANDIDATE' ||
        current.kind === 'project_decision' ||
        validated.kind === 'project_decision' ||
        withdrawal !== undefined;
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
      const finish = (outcome: string, scope: 'CONTENT_CLAIMS' | 'TOOL_REGRESSION_ONLY', projection: 'ANALYSED' | 'NO_OUTPUT' | 'RETRY', why?: string) => {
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
        driftReason = withdrawal !== undefined ? 'WITHDRAWN' : 'REVISION_DRIFT';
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
      const contentActivation = contentBindingMatches === true && uncoveredClaims.length === 0 && evidenceValid;
      if (!contentActivation) {
        writeEvidence('TOOL_REGRESSION_ONLY', true);
        store.event(stored.knowledgeId, stored.revision, 'VALIDATION_SCOPE_INSUFFICIENT', {
          receiptId,
          source: 'cross-process',
          reason: contentBindingMatches !== true ? 'CONTENT_BINDING_MISMATCH' : uncoveredClaims.length > 0 ? 'UNCOVERED_CLAIMS' : 'CLAIM_EVIDENCE_INVALID',
          declaredClaims,
          coveredClaims,
          uncoveredClaims,
        });
        finish('VALIDATION_SCOPE_INSUFFICIENT', 'TOOL_REGRESSION_ONLY', 'NO_OUTPUT', 'VALIDATION_SCOPE_INSUFFICIENT');
        return;
      }
      writeEvidence('CONTENT_CLAIMS', true);
      store.supersedeActive(stored.knowledgeId, stored.revision);
      store.setState(stored.knowledgeId, stored.revision, 'ACTIVE', {
        receiptId,
        source: 'cross-process',
        executorId: receipt.executorId,
        permissionId: permission.permissionId,
        validationScope: 'CONTENT_CLAIMS',
        validatedClaims: declaredClaims,
      });
      state = 'ACTIVE';
      finish('ACTIVATED', 'CONTENT_CLAIMS', 'ANALYSED');
    });
    // 留痕已完成：被撤回/漂移或空覆盖的回执记账后拒绝，不静默转通过。
    if (driftReason !== undefined) throw new Error('KNOWLEDGE_RECEIPT_REVISION_DRIFT');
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
