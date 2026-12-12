/** 候选自动验证任务：入队、调度执行（V-01 → 独立套件 → V-02 → V-03）与任务终态。
 *
 *  设计边界：
 *  1. 只服务**可机械验证的技术候选**；project_decision / 证据不全 / 无已安装套件覆盖的候选
 *     一律不入队或直接进入 DEAD，交给人工审核，绝不放宽激活条件。
 *  2. 激活仍由 V-02 的 CAS 事务完成；本模块不写 ACTIVE，也不触发发布（激活 ≠ 发布）。
 *  3. 验证输入只来自已安装套件的确定性用例，不读取任何临床数据。
 *  4. 任务状态迁移全部带 executorId + executionEpoch 围栏：被接管的旧执行器不能提交结果。 */
import { randomUUID } from 'node:crypto';
import type { KnowledgeStore, ValidationTaskRow } from './store.js';
import type { KnowledgeContext, KnowledgeRecord } from './schema.js';
import { canonical, digest } from './schema.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import { createValidationReceiptV2, type ValidationResult } from './validation-protocol.js';
import { applyValidationReceipt, issueValidationRequest, suiteFor, type ValidationDeps } from './validation.js';

/** 无法通过重试自愈的确定性拒绝：直接 DEAD，避免无意义重试。 */
const FATAL_CODES = new Set([
  'KNOWLEDGE_NOT_FOUND',
  'KNOWLEDGE_NOT_TECHNICAL_CANDIDATE',
  'KNOWLEDGE_EVIDENCE_INCOMPLETE',
  'KNOWLEDGE_VALIDATOR_NOT_REGISTERED',
  'KNOWLEDGE_VALIDATOR_TARGET_MISMATCH',
  'KNOWLEDGE_CASE_GROUPS_INCOMPLETE',
]);

function contextOf(task: ValidationTaskRow): KnowledgeContext {
  return {
    pluginId: task.pluginId,
    ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
    ...(task.orgId ? { orgId: task.orgId } : {}),
    ...(task.region ? { region: task.region } : {}),
  };
}

/** 入队幂等键：同一候选修订 + 同一候选摘要 + 同一验证器，只允许一条任务。 */
export function validationTaskKey(input: {
  pluginId: string;
  knowledgeId: string;
  revision: number;
  candidateDigest: string;
  validatorId: string;
}): string {
  return 'auto-validation:' + digest({ ...input });
}

/** 入队（幂等）。返回 true 表示本次确实新建；已存在同键任务返回 false。
 *  KNW-07：给出 approvedValidatorIds（已装插件工厂清单）时按批准目录匹配；匹配不到不入队，
 *  改按 KNW-30 的 knowledge_triage_decisions 落一条分诊记录（category=tool-template-defect），
 *  不再让任务在调度阶段直接 DEAD。 */
export function enqueueValidationTask(
  store: KnowledgeStore,
  input: {
    context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region' | 'projectId'>;
    record: Pick<KnowledgeRecord, 'knowledgeId' | 'revision' | 'contentDigest' | 'state' | 'kind'>;
    validatorId: string;
    /** 已装插件工厂清单；缺省 = 不做批准目录匹配（保持既有调用方行为）。 */
    approvedValidatorIds?: readonly string[];
    now?: Date;
  },
): boolean {
  const now = (input.now ?? new Date()).toISOString();
  if (input.approvedValidatorIds !== undefined && !input.approvedValidatorIds.includes(input.validatorId)) {
    store.triageDecisionUpsert({
      caseId: `validation:${input.record.knowledgeId}@${input.record.revision}`,
      category: 'tool-template-defect',
      decidedBy: { subject: 'system:knowledge-auto-validation', independent: true },
      planId: 'auto-validation-approved-catalogue',
      reasons: [`validator:${input.validatorId || 'none'}`, 'NOT_IN_APPROVED_CATALOGUE'],
      deprojected: false,
      deduplicated: false,
      independentlyVerified: false,
      audiencePublished: false,
      at: now,
      createdAt: now,
    });
    return false;
  }
  return store.validationTaskInsert({
    taskId: randomUUID(),
    idempotencyKey: validationTaskKey({
      pluginId: input.context.pluginId,
      knowledgeId: input.record.knowledgeId,
      revision: input.record.revision,
      candidateDigest: input.record.contentDigest,
      validatorId: input.validatorId,
    }),
    pluginId: input.context.pluginId,
    orgId: input.context.orgId ?? '',
    region: input.context.region ?? '',
    ...(input.context.projectId !== undefined ? { projectId: input.context.projectId } : {}),
    knowledgeId: input.record.knowledgeId,
    revision: input.record.revision,
    candidateDigest: input.record.contentDigest,
    validatorId: input.validatorId,
    state: 'QUEUED',
    attempt: 0,
    executionEpoch: 1,
    nextAttemptAt: now,
    createdAt: now,
    updatedAt: now,
  });
}

export interface DrainValidationTasksOptions {
  limit?: number;
  /** 执行实例标识：既是任务 lease 持有者，也是 V-01 签发对象与 V-02 回执主体。 */
  executorId?: string;
  now?: Date;
  leaseTtlMs?: number;
  maxAttempts?: number;
}

export interface DrainValidationTasksResult {
  claimed: number;
  activated: number;
  notActivated: number;
  retried: number;
  dead: number;
}

/** 一次性执行一个任务：V-01 签发 → 跑已安装套件 → V-02 回执 → 任务终态。 */
async function runValidationTask(
  store: KnowledgeStore,
  deps: ValidationDeps,
  task: ValidationTaskRow,
  executorId: string,
  nowIso: string,
): Promise<{ requestId: string; state: 'ACTIVATED' | 'NOT_ACTIVATED'; detail: unknown }> {
  const context = contextOf(task);
  const record = deps.get(context, task.knowledgeId, task.revision);
  if (record.state !== 'CANDIDATE' || record.kind === 'project_decision') {
    throw new Error('KNOWLEDGE_NOT_TECHNICAL_CANDIDATE');
  }
  if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length) {
    throw new Error('KNOWLEDGE_EVIDENCE_INCOMPLETE');
  }
  const suite = suiteFor(deps, task.pluginId, task.validatorId, record);
  if (!suite) throw new Error('KNOWLEDGE_VALIDATOR_NOT_REGISTERED');
  // V-01：只有服务身份可签发；执行实例必须是先领取到租约的那一个。
  const service: KnowledgePrincipal = {
    actorId: 'service:knowledge-auto-validation',
    kind: 'service',
    ...(task.orgId ? { orgId: task.orgId } : {}),
    ...(task.region ? { region: task.region } : {}),
  };
  const request = issueValidationRequest(store, deps, service, {
    pluginId: task.pluginId,
    ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
    knowledgeId: task.knowledgeId,
    revision: task.revision,
    validatorId: task.validatorId,
    executionEpoch: task.executionEpoch,
    executorId,
  });
  const startedAt = new Date().toISOString();
  const results: ValidationResult[] = [];
  for (const testCase of suite.cases) {
    const actual = await suite.execute(structuredClone(record), structuredClone(testCase));
    results.push({
      id: testCase.id,
      group: testCase.group,
      passed: canonical(actual) === canonical(testCase.expected),
      actualDigest: digest(actual),
      expectedDigest: digest(testCase.expected),
    });
  }
  const receipt = createValidationReceiptV2(request, executorId, results, {
    startedAt,
    finishedAt: new Date().toISOString(),
    exit: { outcome: 'COMPLETED', code: 0 },
  });
  const validator: KnowledgePrincipal = {
    actorId: executorId,
    kind: 'validator',
    ...(task.orgId ? { orgId: task.orgId } : {}),
    ...(task.region ? { region: task.region } : {}),
  };
  const applied = applyValidationReceipt(store, deps, validator, {
    requestId: request.requestId,
    executionEpoch: task.executionEpoch,
    permissionId: request.receiptPermission.permissionId,
    receipt,
  });
  if (applied.state === 'ACTIVE') {
    return { requestId: request.requestId, state: 'ACTIVATED', detail: { receiptDigest: applied.receiptDigest } };
  }
  return {
    requestId: request.requestId,
    state: 'NOT_ACTIVATED',
    detail: { receiptDigest: applied.receiptDigest, validationScope: applied.validationScope, ...(applied.reason ? { reason: applied.reason } : {}) },
  };
}

/** 有界调度：每条任务独立围栏，单个失败不影响同批其他任务。 */
export async function drainValidationTasks(
  store: KnowledgeStore,
  deps: ValidationDeps,
  options: DrainValidationTasksOptions = {},
): Promise<DrainValidationTasksResult> {
  const limit = options.limit ?? 5;
  const executorId = options.executorId ?? 'validator:platform-auto';
  const now = options.now ?? new Date();
  const leaseTtlMs = options.leaseTtlMs ?? 60_000;
  const maxAttempts = options.maxAttempts ?? 5;
  const counts: DrainValidationTasksResult = { claimed: 0, activated: 0, notActivated: 0, retried: 0, dead: 0 };
  const nowIso = now.toISOString();
  const leaseUntil = new Date(now.getTime() + leaseTtlMs).toISOString();
  for (let index = 0; index < limit; index += 1) {
    const task = store.validationTaskClaim(executorId, nowIso, leaseUntil);
    if (!task) break;
    counts.claimed += 1;
    try {
      const outcome = await runValidationTask(store, deps, task, executorId, nowIso);
      const completed = store.validationTaskComplete(
        task.taskId,
        executorId,
        task.executionEpoch,
        outcome.requestId,
        outcome.state,
        outcome.detail,
        nowIso,
      );
      if (!completed) continue;
      if (outcome.state === 'ACTIVATED') counts.activated += 1;
      else counts.notActivated += 1;
    } catch (error) {
      const code = error instanceof Error ? error.message : 'UNKNOWN';
      const reason = (code.split(':')[0] ?? 'UNKNOWN').slice(0, 120);
      const dead = FATAL_CODES.has(reason) || task.attempt + 1 >= maxAttempts;
      const backoffMs = Math.min(60_000 * 2 ** Math.max(task.attempt - 1, 0), 3_600_000);
      const nextAttemptAt = new Date(now.getTime() + backoffMs).toISOString();
      const moved = store.validationTaskRetry(task.taskId, executorId, task.executionEpoch, nextAttemptAt, reason, dead, nowIso);
      if (!moved) continue;
      if (dead) counts.dead += 1;
      else counts.retried += 1;
    }
  }
  return counts;
}
