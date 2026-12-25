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
import { applyValidationReceipt, issueValidationRequest, receiptDriftKindOf, revisionHeldOf, suiteFor, type ValidationDeps } from './validation.js';
import { autoActivationEligible, classifyKnowledgeRisk, riskReasonOf } from './applicability/risk.js';

/** 无法通过重试自愈的确定性拒绝：直接 DEAD，避免无意义重试。
 *  KG5-CONS r2：KNOWLEDGE_REVISION_HELD 不在此列——修订级暂挂是暂时延后而非失败，
 *  由调度侧按 RETRY 有界延迟延后（见 drainValidationTasks），hold 解除后同一任务继续验证。 */
const FATAL_CODES = new Set([
  'KNOWLEDGE_NOT_FOUND',
  'KNOWLEDGE_NOT_TECHNICAL_CANDIDATE',
  'KNOWLEDGE_EVIDENCE_INCOMPLETE',
  'KNOWLEDGE_VALIDATOR_NOT_REGISTERED',
  'KNOWLEDGE_VALIDATOR_TARGET_MISMATCH',
  'KNOWLEDGE_CASE_GROUPS_INCOMPLETE',
  /** Phase 0 风险边界：非低风险技术类候选不允许自动激活（用户 2026-12-21 裁定），确定性拒绝走人工复核。 */
  'KNOWLEDGE_AUTO_ACTIVATION_RISK_GATE',
]);

/** 暂挂延后标记：预检命中隔离时抛出，调度侧识别为 RETRY 有界延后（不计失败预算、不 DEAD）。 */
const HOLD_DEFER_REASON = 'KNOWLEDGE_REVISION_HELD';

/** 暂挂延后累计数在任务 detail 内的专属键：与 detail 其它内容并存，每次延后原子累加。 */
const HOLD_DEFERRALS_KEY = 'holdDeferrals';

/** 任务 detail 的对象视图（缺失/非对象按空对象，不臆造内容）。 */
function taskDetailObjectOf(task: ValidationTaskRow): Record<string, unknown> {
  const detail = task.detail;
  return detail !== null && typeof detail === 'object' && !Array.isArray(detail)
    ? { ...(detail as Record<string, unknown>) }
    : {};
}

/** 任务已记录的暂挂延后累计数：失败预算按 attempt - 延后数（真实失败次数）计，不凭上一轮 reason 推断。
 *  无记录/畸形按 0——宁使真实预算提前受限，不无限重试（fail-closed）。 */
function holdDeferralsOf(task: ValidationTaskRow): number {
  const value = taskDetailObjectOf(task)[HOLD_DEFERRALS_KEY];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** 事件租户命名空间：任务自带 org/region（缺省空串）。 */
function tenantOf(task: ValidationTaskRow): { orgId: string; region: string } {
  return { orgId: task.orgId, region: task.region };
}

/** 自动激活冲突怀疑（Phase 0）：候选与同插件/同租户/同 scope 的现存 ACTIVE 记录
 *  - 同题名（NFKC 后逐字相等），或
 *  - 任一方 cardMeta.conflictsWith 显式声明指向对方
 *  时视为新旧知识冲突嫌疑：不自动激活，留 KNOWLEDGE_CONFLICT_SUSPECTED 事件并保持 CANDIDATE，
 *  由人工复核裁决（复用 CONFLICT/SUPERSEDED 状态机与 /review 路由）。纯主题词重叠不算冲突
 *  （受控词表下主题重叠是常态，只影响召回不算同题）。 */
function findActiveConflicts(
  store: KnowledgeStore,
  task: ValidationTaskRow,
  record: KnowledgeRecord,
): Array<{ knowledgeId: string; revision: number; title: string; basis: 'SAME_TITLE' | 'DECLARED_CONFLICT' }> {
  const normalizedTitle = record.title.normalize('NFKC');
  const declared = (from: KnowledgeRecord, targetId: string): boolean =>
    Array.isArray(from.cardMeta?.conflictsWith) && from.cardMeta!.conflictsWith.some((ref) => ref.knowledgeId === targetId);
  const conflicts: Array<{ knowledgeId: string; revision: number; title: string; basis: 'SAME_TITLE' | 'DECLARED_CONFLICT' }> = [];
  for (const row of store.scoped(task.pluginId, task.projectId, {
    // DEV-05：租户谓词显式传递，'' 不得折叠成 undefined（丢谓词→跨租户扫 ACTIVE）。
    // scoped 契约（K-14）：'' 上下文经 COALESCE(org_id,'')='' 只匹配 ''/NULL 旧行，绝不跨租户。
    orgId: task.orgId,
    region: task.region,
  })) {
    if (row.state !== 'ACTIVE' || row.knowledgeId === record.knowledgeId) continue;
    if (row.pluginId !== record.pluginId || row.scope !== record.scope) continue;
    if ((row.projectId ?? undefined) !== (record.projectId ?? undefined)) continue;
    const basis = row.title.normalize('NFKC') === normalizedTitle ? 'SAME_TITLE'
      : declared(row, record.knowledgeId) || declared(record, row.knowledgeId) ? 'DECLARED_CONFLICT' : undefined;
    if (!basis) continue;
    conflicts.push({ knowledgeId: row.knowledgeId, revision: row.revision, title: row.title, basis });
    if (conflicts.length >= 8) break;
  }
  return conflicts;
}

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

/** 入队/重入队共用输入（KG5-CONS r2 抽出，字段与既有 enqueue 完全一致）。 */
export interface ValidationTaskEnqueueInput {
  context: Pick<KnowledgeContext, 'pluginId' | 'orgId' | 'region' | 'projectId'>;
  record: Pick<KnowledgeRecord, 'knowledgeId' | 'revision' | 'contentDigest' | 'state' | 'kind'>;
  validatorId: string;
  /** 已装插件工厂清单；缺省 = 不做批准目录匹配（保持既有调用方行为）。 */
  approvedValidatorIds?: readonly string[];
  now?: Date;
}

/** 入队核心：按给定幂等键插入 QUEUED 任务；批准目录不匹配时按 KNW-30 落分诊记录并返回 false。 */
function queueValidationTask(store: KnowledgeStore, input: ValidationTaskEnqueueInput, idempotencyKey: string): boolean {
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
    idempotencyKey,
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

/** 入队（幂等）。返回 true 表示本次确实新建；已存在同键任务返回 false。
 *  KNW-07：给出 approvedValidatorIds（已装插件工厂清单）时按批准目录匹配；匹配不到不入队，
 *  改按 KNW-30 的 knowledge_triage_decisions 落一条分诊记录（category=tool-template-defect），
 *  不再让任务在调度阶段直接 DEAD。 */
export function enqueueValidationTask(store: KnowledgeStore, input: ValidationTaskEnqueueInput): boolean {
  return queueValidationTask(store, input, validationTaskKey({
    pluginId: input.context.pluginId,
    knowledgeId: input.record.knowledgeId,
    revision: input.record.revision,
    candidateDigest: input.record.contentDigest,
    validatorId: input.validatorId,
  }));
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
  // KG5-CONS r2：隔离中的候选是暂时延后而非终局——hold 未解除前不签发请求、不激活、不留失败记录；
  // 抛 KNOWLEDGE_REVISION_HELD 由调度侧按 RETRY 有界延后（不计失败预算、不 DEAD），解除后同一任务
  // 下一次认领照常真实验证，无需人工重新入队；暂挂事件照常落审计链，不静默放宽激活条件。
  if (revisionHeldOf(store, task.knowledgeId, task.revision, tenantOf(task))) {
    // KG5-CONS r4（CR-02）：预检延后不在此处落审计——延后专属事件由调度侧在 fenced retry 与
    // 延后计数同一事务成功后补落，失租/回滚不残留误报。
    throw new Error(HOLD_DEFER_REASON);
  }
  if (!record.preconditions.length || !record.counterexamples.length || !record.sources.length) {
    throw new Error('KNOWLEDGE_EVIDENCE_INCOMPLETE');
  }
  // Phase 0 风险边界（防御性复判）：入队闸在 capture 时执行，任务执行时策略可能已变化——
  // 非 LOW 风险候选确定性拒绝（DEAD）并留事件，绝不静默放宽。
  if (!autoActivationEligible(record)) {
    store.event(task.knowledgeId, task.revision, 'KNOWLEDGE_AUTO_ACTIVATION_RISK_GATE', {
      risk: classifyKnowledgeRisk(record),
      reason: riskReasonOf(record),
      validatorId: task.validatorId,
    }, tenantOf(task));
    throw new Error('KNOWLEDGE_AUTO_ACTIVATION_RISK_GATE');
  }
  // Phase 0 冲突检测：与现存 ACTIVE 同题/显式声明的候选不自动激活，保持 CANDIDATE 走人工复核；
  // 任务按终态 NOT_ACTIVATED 记账（非 DEAD：冲突方撤回/替代后可重新入队验证）。
  const conflicts = findActiveConflicts(store, task, record);
  if (conflicts.length > 0) {
    store.event(task.knowledgeId, task.revision, 'KNOWLEDGE_CONFLICT_SUSPECTED', {
      conflictWith: conflicts,
      validatorId: task.validatorId,
    }, tenantOf(task));
    return {
      requestId: `conflict-suspect:${task.knowledgeId}@${task.revision}`,
      state: 'NOT_ACTIVATED',
      detail: { reason: 'CONFLICT_SUSPECTED', conflictWith: conflicts },
    };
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
      // KG5-CONS r3：暂挂是暂时延后而非失败——预检（KNOWLEDGE_REVISION_HELD）与提交时刚被 hold
      //（applyValidationReceipt 在事务内判定的精确原因，经类型化错误属性 receiptDriftKindOf 带回，
      //  非事后复查：事务后 hold 状态可能已变，复查会误判）都走 RETRY 有界延迟：不 DEAD、不计入
      //  失败预算；hold 解除后下一次认领照常真实验证，不忙等。真实漂移/撤回（driftKind 非
      //  REVISION_HELD）照旧按真实失败计。
      const heldDeferred = reason === HOLD_DEFER_REASON
        || (reason === 'KNOWLEDGE_RECEIPT_REVISION_DRIFT' && receiptDriftKindOf(error) === 'REVISION_HELD');
      // 失败预算与退避按真实失败次数计：attempt 仍随每次认领原始递增（租约/围栏语义不变），
      // 暂挂轮次以 detail 内专属累计数从 attempt 扣除；无暂挂任务的 heldDeferrals=0，
      // 公式与既有语义逐字相同。不凭上一轮 reason 推断预算。
      const heldDeferrals = holdDeferralsOf(task);
      const realAttempt = task.attempt - heldDeferrals;
      const dead = !heldDeferred && (FATAL_CODES.has(reason) || realAttempt + 1 >= maxAttempts);
      const backoffMs = heldDeferred
        ? Math.min(60_000 * 2 ** Math.max(heldDeferrals, 0), 3_600_000)
        : Math.min(60_000 * 2 ** Math.max(realAttempt - 1, 0), 3_600_000);
      const nextAttemptAt = new Date(now.getTime() + backoffMs).toISOString();
      // fenced retry 与延后计数同一事务：retry 成功后对既有 detail 做精确单行参数化条件更新
      //（CR-01：WHERE 使用与 retry 同一实际落库 reason——提交时刚被 hold 落
      //  KNOWLEDGE_RECEIPT_REVISION_DRIFT 原码，不改码不改 409；保留其它内容、校验影响行数）；
      // 更新异常或行数≠1 整体回滚并显式上抛，不静默丢延后。
      const moved = store.transaction(() => {
        if (!store.validationTaskRetry(task.taskId, executorId, task.executionEpoch, nextAttemptAt, reason, dead, nowIso)) return false;
        if (heldDeferred) {
          const conn = store.getConnection?.();
          if (conn === undefined) throw new Error('KNOWLEDGE_HOLD_DEFER_NOT_PERSISTABLE');
          const changes = conn.execute(
            "UPDATE knowledge_validation_tasks SET detail=?,updated_at=? WHERE task_id=? AND state='RETRY' AND reason=? AND executor_id=? AND execution_epoch=?",
            [canonical({ ...taskDetailObjectOf(task), [HOLD_DEFERRALS_KEY]: heldDeferrals + 1 }), nowIso, task.taskId, reason, executorId, task.executionEpoch],
          );
          if (changes !== 1) throw new Error('KNOWLEDGE_HOLD_DEFER_DETAIL_UPDATE_MISSED');
          // KG5-CONS r4（CR-02）：两个延后分支（预检/提交中）的延后专属审计都在 retry 与计数
          // 成功后于同一事务补落；每轮 attempt+轮次+来源不同防去重。回执路径事务内原有的
          // VALIDATION_RECEIPT_STALE 漂移证据不动。失租或回滚不留延后审计误报。
          store.event(task.knowledgeId, task.revision, 'KNOWLEDGE_REVISION_HELD', {
            taskId: task.taskId,
            validatorId: task.validatorId,
            executorId,
            attempt: task.attempt,
            holdDeferralRound: heldDeferrals + 1,
            source: reason === HOLD_DEFER_REASON ? 'PRECHECK' : 'RECEIPT_DRIFT',
          }, tenantOf(task));
        }
        return true;
      });
      if (!moved) continue;
      if (dead) counts.dead += 1;
      else counts.retried += 1;
    }
  }
  return counts;
}
