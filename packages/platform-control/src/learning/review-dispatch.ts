/** WP-C：学习个案自动复盘的受管派发适配器。
 *
 *  把编排器（review-job）的派发端口接到正规 Run 通道：
 *  - 创建走 `service.createRun`（幂等键 = launchId，重启回放命中 RUN_IDEMPOTENCY_CONFLICT 时
 *    复用既有 Run 追踪结局，绝不双派）；主体是部署配置的低权限服务主体引用（沿用现有
 *    Principal 与策略解析，config 校验禁 admin/禁全量操作员）。
 *  - 派发动作归平台：Run 创建时已入派发 outbox，调度拍经 dispatchOutbox → dispatchRun 派发
 *    （DP07 状态门 + dispatchClaim 围栏天然防双派）。适配器不自行调 dispatchRun、不裸调
 *    执行器、不代持 run.dispatch 权限。
 *  - 专用复盘应用合同：登记版本必须真实存在（AppRecord 经既有 app.read 授权读取）且 plan
 *    capabilities 声明 `ec-platform-knowledge` 能力（provider pluginId）——通用应用不作复盘。
 *    应用注册发生在 configureControlService 之后（api-cli 顺序），所以该检查留在派发时点：
 *    未登记按既有错误码失败 → 编排器重试/死信，不在装配时误拒。
 *  - 派发输入只收封闭的版本化 contextFile（标识 + 来源指针，镜像 review-job 的工件形状），
 *    不收 YAML、不收本机路径；patch 必须是封闭的 reviewTools=true 契约串。
 *  - 结局以实际 Run 终态为准（getRun 有限轮询，定时器 unref 可释放，无死轮询）；SUCCEEDED
 *    还必须经知识端查到个案已离开 PENDING（NO_REUSABLE/PROPOSED/CONFLICT）才承认完成——
 *    派发回执与模型文本都不算结论；查询不到确切状态一律按未完成结算。
 */
import { logger } from '../observability.js';
import { PlatformError } from '../registry.js';
import { KNOWLEDGE_BUNDLE_ID } from '../knowledge-binding.js';
import { KNOWLEDGE_REVIEW_PATCH_YAML, KNOWLEDGE_REVIEW_SCENARIO_ID } from '../scenarios/knowledge-review.js';
import type { Principal } from '../policy.js';
import type { PlatformControlService } from '../service.js';
import type { WorkRecord } from '../store.js';
import {
  assertTrustedCaseReplay,
  resolveTrustedCaseBinding,
  type TrustedCaseBinding,
  type TrustedCaseLookup,
} from './trusted-case-binding.js';
import type { KnowledgeReviewDispatchPort, ReviewCaseRef, ReviewDispatchRequest } from './review-job.js';

/** 知识端个案终态（LearningCaseStatus 的本地镜像，避免控制面反向依赖知识包内部类型）。 */
export type ReviewCaseTerminalStatus = 'PENDING' | 'NO_REUSABLE' | 'PROPOSED' | 'CONFLICT';

export interface KnowledgeReviewDispatchOptions {
  appId: string;
  appVersion: string;
  /** 低权限创建主体（run.create + app.read + run.read 授权即可；派发归平台调度主体）。 */
  principal: Principal;
  /** 个案终态查询端口（知识端）。缺席/查询失败/查到 PENDING 一律按未完成结算（ok=false）。 */
  caseStatus?: (caseId: string, caseRef: ReviewCaseRef) => Promise<ReviewCaseTerminalStatus | undefined>;
  /** M11：受信个案查询端口；缺席/查无/不符一律拒绝（创建 0）。 */
  trustedCases?: TrustedCaseLookup;
  /** 结局轮询间隔与总时限；缺省 5s / 10min。超时按未完成结算，Run 仍归平台管理。 */
  pollIntervalMs?: number;
  outcomeTimeoutMs?: number;
  /** 测试注入等待（缺省 setTimeout + unref，不持进程）；now 供时限判定。 */
  delay?: (ms: number) => Promise<void>;
  now?: () => number;
}

const LAUNCH_SHAPE = /^kreview:[^:]+:(\d+)$/;
// patch 白名单与场景资产同源（scenarios/knowledge-review）：执行端投递的就是本白名单放行的契约串。
const CANONICAL_PATCH = KNOWLEDGE_REVIEW_PATCH_YAML;
const TERMINAL_RUN_STATES = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'] as const;
const CONFIRMED_CASE_STATUSES = ['NO_REUSABLE', 'PROPOSED', 'CONFLICT'] as const;

/** 派发请求校验：launchId 形状、封闭 patch、contextFile 与个案身份/租户/区域/项目/来源一致。 */
export const validateDispatchRequest = (request: ReviewDispatchRequest): void => {
  if (!LAUNCH_SHAPE.test(request.launchId)) {
    throw new PlatformError('KNOWLEDGE_REVIEW_LAUNCH_INVALID', request.launchId);
  }
  if (request.patchYaml !== CANONICAL_PATCH) {
    throw new PlatformError('KNOWLEDGE_REVIEW_PATCH_INVALID', request.launchId);
  }
  const ref = request.case;
  // M9（CR13）：Work 级创建要求项目作用域（WorkDraft.projectId 必填）——缺 projectId 一律
  // fail-closed，绝不造默认租户/项目（此前无 scope 建 Run 必败并留孤儿）。
  for (const key of ['caseId', 'pluginId', 'orgId', 'projectId'] as const) {
    if (typeof ref[key] !== 'string' || !ref[key].trim()) {
      throw new PlatformError('KNOWLEDGE_REVIEW_CASE_INVALID', `${request.launchId}:${key}`);
    }
  }
  const file = request.contextFile;
  if (file?.schemaVersion !== 1) {
    throw new PlatformError('KNOWLEDGE_REVIEW_CONTEXT_INVALID', `${request.launchId}:schemaVersion`);
  }
  if (file.caseId !== ref.caseId || file.pluginId !== ref.pluginId || file.orgId !== ref.orgId) {
    throw new PlatformError('KNOWLEDGE_REVIEW_CONTEXT_INVALID', `${request.launchId}:identity`);
  }
  if (file.region !== ref.region || file.projectId !== ref.projectId) {
    throw new PlatformError('KNOWLEDGE_REVIEW_CONTEXT_INVALID', `${request.launchId}:scope`);
  }
  const fileSource = file.sourceEvent;
  const refSource = ref.sourceEvent;
  if ((fileSource?.eventId ?? undefined) !== (refSource?.eventId ?? undefined)
    || (fileSource?.kind ?? undefined) !== (refSource?.kind ?? undefined)
    || (fileSource?.runId ?? undefined) !== (refSource?.runId ?? undefined)) {
    throw new PlatformError('KNOWLEDGE_REVIEW_CONTEXT_INVALID', `${request.launchId}:sourceEvent`);
  }
};

// M12（CR05）：已删除未接入真实路径的废守卫（assertReviewTrustedScope / trustedScopeOfRun）——
// 真实 scope 核对由受信个案解析（resolveTrustedCaseBinding）与重放摘要核对（assertTrustedCaseReplay）承担。

const WORK_SCAN_PAGE_LIMIT = 50;
const WORK_SCAN_MAX_PAGES = 20;

/** M9（CR13）：每案每版本一个 Work（与 curation 同构）：项目作用域权威在 Work 行，
 *  createWorkRun 才能取得真实知识绑定/项目 scope，彻底避免 createRun 无 scope 必败的孤儿 Run。 */
const findExistingReviewWork = (
  service: PlatformControlService,
  options: KnowledgeReviewDispatchOptions,
  title: string,
  projectId: string,
): WorkRecord | undefined => {
  let cursor: string | null = null;
  let best: WorkRecord | undefined;
  let exhausted = false;
  for (let page = 0; page < WORK_SCAN_MAX_PAGES && !exhausted; page += 1) {
    const result = service.getStorePort().workQuery({ appId: options.appId, projectId, q: title }, cursor, WORK_SCAN_PAGE_LIMIT);
    for (const work of result.items) {
      if (work.title !== title || work.projectId !== projectId || work.appId !== options.appId
        || work.appVersion !== options.appVersion || work.createdBy !== options.principal.actorId) continue;
      if (best === undefined || work.createdAt < best.createdAt) best = work;
    }
    if (result.nextCursor === null) exhausted = true;
    else cursor = result.nextCursor;
  }
  return best;
};

const ensureReviewWork = (
  service: PlatformControlService,
  options: KnowledgeReviewDispatchOptions,
  request: ReviewDispatchRequest,
): string => {
  const projectId = request.case.projectId;
  if (typeof projectId !== 'string' || projectId.trim() === '') {
    throw new PlatformError('KNOWLEDGE_REVIEW_SCOPE_MISMATCH', `${request.launchId}:projectId`);
  }
  const title = `kreview:${request.case.caseId}@${options.appVersion}`;
  const existing = findExistingReviewWork(service, options, title, projectId);
  // 持久源 Work 归属核对：命中 Work 的项目必须等于个案项目（禁止跨项目复用）。
  if (existing !== undefined) {
    if (existing.projectId !== projectId) {
      throw new PlatformError('KNOWLEDGE_REVIEW_SCOPE_MISMATCH', `${request.launchId}:work-project`);
    }
    return existing.workId;
  }
  try {
    return service.createWork(
      { projectId, appId: options.appId, appVersion: options.appVersion, title },
      options.principal,
      `kreview-work:${request.case.caseId}:${options.appVersion}`,
    ).workId;
  } catch (error) {
    if (!(error instanceof PlatformError) || error.code !== 'IDEMPOTENCY_KEY_CONFLICT') throw error;
    const fallback = findExistingReviewWork(service, options, title, projectId);
    if (fallback === undefined || fallback.projectId !== projectId) throw error;
    logger.warn('knowledge_review.work_reused_after_idempotency_conflict', {
      launchId: request.launchId, workId: fallback.workId,
    });
    return fallback.workId;
  }
};

const defaultDelay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/** 复盘 runner 准入（拉取个案前与每次派发前共用）：登记版本真实存在且 ACTIVE（既有
 *  app.read 授权读取），plan capabilities 声明 `ec-platform-knowledge` 能力（通用应用不认作
 *  复盘专用应用）。应用注册发生在 configureControlService 之后（api-cli 顺序），故此检查在
 *  运行时点执行：未登记/非 ACTIVE/能力不符都抛既有或显式错误码，调用方按「暂不取案/重试/
 *  死信」处理，可恢复，绝不在装配时误拒、也绝不静默降级。主体能否创建（run.create 授权）
 *  不在此伪造探测——由 createRun 的真实授权门裁决。 */
export function ensureReviewRunnerAdmission(
  service: PlatformControlService,
  options: KnowledgeReviewDispatchOptions,
): void {
  const app = service.getApp(options.appId, options.appVersion, options.principal);
  if (!app.plan.capabilities.some((capability) => capability.pluginId === KNOWLEDGE_BUNDLE_ID)) {
    throw new PlatformError(
      'KNOWLEDGE_REVIEW_RUNNER_INVALID',
      `${options.appId}@${options.appVersion}: plan 未声明 ${KNOWLEDGE_BUNDLE_ID} 能力，不认作复盘专用应用`,
    );
  }
}

export function createKnowledgeReviewDispatch(
  service: PlatformControlService,
  options: KnowledgeReviewDispatchOptions,
): KnowledgeReviewDispatchPort {
  const now = options.now ?? Date.now;
  const wait = options.delay ?? defaultDelay;
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const outcomeTimeoutMs = options.outcomeTimeoutMs ?? 600_000;

  /** 有限轮询 Run 终态；SUCCEEDED 还需知识端确认个案已处置/提案，否则不宣称完成。 */
  const trackOutcome = (runId: string, caseRef: ReviewCaseRef): Promise<{ ok: boolean }> => {
    const startedAt = now();
    const settle = async (): Promise<{ ok: boolean }> => {
      while (now() - startedAt < outcomeTimeoutMs) {
        await wait(pollIntervalMs);
        let state: string;
        try {
          state = service.getRun(runId, options.principal).snapshot.state;
        } catch (error) {
          logger.warn('knowledge_review.outcome_read_failed', {
            runId,
            error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
          });
          return { ok: false };
        }
        if (!TERMINAL_RUN_STATES.includes(state as (typeof TERMINAL_RUN_STATES)[number])) continue;
        if (state !== 'SUCCEEDED') {
          logger.warn('knowledge_review.run_terminal_failed', { runId, state });
          return { ok: false };
        }
        if (options.caseStatus === undefined) {
          logger.warn('knowledge_review.outcome_case_unconfirmed', { runId, reason: 'case_status_port_absent' });
          return { ok: false };
        }
        let status: ReviewCaseTerminalStatus | undefined;
        try {
          status = await options.caseStatus(caseRef.caseId, caseRef);
        } catch (error) {
          logger.warn('knowledge_review.outcome_case_unconfirmed', {
            runId,
            caseId: caseRef.caseId,
            reason: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
          });
          return { ok: false };
        }
        if (status !== undefined && CONFIRMED_CASE_STATUSES.includes(status as (typeof CONFIRMED_CASE_STATUSES)[number])) {
          logger.info('knowledge_review.outcome_confirmed', { runId, caseId: caseRef.caseId, status });
          return { ok: true };
        }
        logger.warn('knowledge_review.outcome_case_unconfirmed', { runId, caseId: caseRef.caseId, status: status ?? 'NOT_FOUND' });
        return { ok: false };
      }
      logger.warn('knowledge_review.outcome_timeout', { runId, outcomeTimeoutMs });
      return { ok: false };
    };
    return settle();
  };

  return async (request) => {
    validateDispatchRequest(request);
    // 专用复盘应用合同（派发时点复查，与 pendingCases 拉取前的准入共用同一实现）。
    ensureReviewRunnerAdmission(service, options);
    const input = { kind: 'knowledge-review', schemaVersion: 1, launchId: request.launchId, case: request.contextFile };
    // M9（CR13）：创建前先核对持久 Work 项目归属并复用真实 Work 建 Run（不留无 scope 孤儿）。
    // M11（CR13）：创建前经受信个案端口核 caseId/plugin/org/project/sourceEvent，缺依据零创建。
    const binding: TrustedCaseBinding = await resolveTrustedCaseBinding(request.case, options.trustedCases, request.launchId);
    const workId = ensureReviewWork(service, options, request);
    let runId: string;
    try {
      runId = service.createWorkRun(workId, input, options.principal, {
        scenario: KNOWLEDGE_REVIEW_SCENARIO_ID,
        idempotencyKey: request.launchId,
        trustedCaseBinding: binding,
      }).runId;
    } catch (error) {
      if (!(error instanceof PlatformError) || error.code !== 'RUN_IDEMPOTENCY_CONFLICT') throw error;
      // 同 launchId 已有 Run：按幂等键结构化查询实际记录（不解析错误文本），经 getRun 授权
      // 核实应用/版本/原输入与本次封闭 contextFile 一致才复用追踪结局；找不到或不符如实上抛
      // （编排器按 caseId 去重与恢复标记防重派，交重试/死信处置）。
      const existing = service.getStorePort().runByIdempotencyKey(options.appId, request.launchId);
      if (existing === undefined) throw error;
      const record = service.getRun(existing.runId, options.principal);
      const prior = record.input as { kind?: unknown; schemaVersion?: unknown; launchId?: unknown; case?: unknown };
      const matches = record.appId === options.appId
        && record.appVersion === options.appVersion
        && prior?.kind === 'knowledge-review'
        && prior?.schemaVersion === 1
        && prior?.launchId === request.launchId
        && priorInputsMatch(prior?.case as ReviewDispatchRequest['contextFile'] | undefined, request.contextFile);
      if (!matches) throw error;
      if (record.workId !== null && record.workId !== workId) {
        logger.warn('knowledge_review.dispatch_run_work_mismatch', {
          launchId: request.launchId, runId: record.runId, runWorkId: record.workId, resolvedWorkId: workId,
        });
      }
      runId = record.runId;
      logger.warn('knowledge_review.dispatch_idempotent', { launchId: request.launchId, runId });
    }
    // M11：新建/复用都核对持久内部受信绑定摘要（不依赖 deferred 后为空的 knowledge/workspace）。
    assertTrustedCaseReplay(service.getStorePort().runGet(runId), binding, request.launchId);
    // 派发归平台：调度拍经 dispatchOutbox → dispatchRun 派发该 Run（run.create 已入 outbox）。
    return { runId, outcome: trackOutcome(runId, request.case) };
  };
}

/** 复用既有 Run 前的输入核实：封闭 contextFile 的身份/租户/区域/项目/来源指针逐字段一致。 */
const priorInputsMatch = (prior: unknown, current: ReviewDispatchRequest['contextFile']): boolean => {
  if (prior === undefined || prior === null || typeof prior !== 'object') return false;
  const file = prior as ReviewDispatchRequest['contextFile'];
  const same = (a: unknown, b: unknown) => a === b;
  return same(file.schemaVersion, current.schemaVersion)
    && same(file.caseId, current.caseId)
    && same(file.pluginId, current.pluginId)
    && same(file.orgId, current.orgId)
    && same(file.region ?? undefined, current.region ?? undefined)
    && same(file.projectId ?? undefined, current.projectId ?? undefined)
    && same(file.sourceEvent?.eventId ?? undefined, current.sourceEvent?.eventId ?? undefined)
    && same(file.sourceEvent?.kind ?? undefined, current.sourceEvent?.kind ?? undefined)
    && same(file.sourceEvent?.runId ?? undefined, current.sourceEvent?.runId ?? undefined);
};
