/** 系统 AI 知识库经验自动沉淀（knowledge.curate）的受管派发适配器。
 *
 *  把编排器（knowledge-curation-job）的派发端口接到正规 Run 通道：
 *  - 创建走 Work 级通道（每案每版本一个 Work + `service.createWorkRun`；场景 knowledge.curate；Run 幂等键
 *    = launchId，重启回放命中 RUN_IDEMPOTENCY_CONFLICT 时按结构化查询复用既有 Run 追踪结局，
 *    绝不双派）：项目作用域权威在 Work 行，声明知识的应用据此取得固定知识绑定（service 策略下
 *    为 COMMAND 意图——Run 先建 QUEUED，绑定命令写回后补派发）；主体是部署配置的低权限服务
 *    主体引用（沿用现有 Principal 与策略解析，config 校验禁 admin/禁全量操作员）。
 *  - 派发动作归平台：Run 创建时已入派发 outbox，调度拍经 dispatchOutbox → dispatchRun 派发。
 *  - 专用 curation 应用合同：登记版本必须真实存在且 plan capabilities 声明 `ec-platform-knowledge`
 *    能力（provider pluginId）——通用应用不作 curation。检查留在派发时点（应用晚注册自愈）。
 *  - 派发输入收封闭的版本化 contextFile + 冻结的 clinicalRoleSelection（platform.knowledge-engineer
 *    @2.0.0）；patch 必须是封闭的 reviewTools=true 契约串（与 scenario 常量逐字一致）。
 *  - 结局以实际 Run 终态为准（getRun 有限轮询，定时器 unref 可释放）；SUCCEEDED 还必须经知识端
 *    查到个案已离开 PENDING 才承认完成——派发回执与模型文本都不算结论。
 */
import { logger } from '../observability.js';
import { PlatformError } from '../registry.js';
import { KNOWLEDGE_BUNDLE_ID } from '../knowledge-binding.js';
import {
  KNOWLEDGE_CURATION_PATCH_YAML,
  KNOWLEDGE_CURATION_SCENARIO_ID,
  KNOWLEDGE_ENGINEER_ROLE_ID,
  KNOWLEDGE_ENGINEER_ROLE_VERSION,
} from '../scenarios/knowledge-curation.js';
import type { Principal } from '../policy.js';
import type { PlatformControlService } from '../service.js';
import type { WorkRecord } from '../store.js';
import {
  assertTrustedCaseReplay,
  resolveTrustedCaseBinding,
  type TrustedCaseBinding,
  type TrustedCaseLookup,
} from './trusted-case-binding.js';
import {
  isCurationCaseSettled,
  type CurationCaseRef,
  type CurationCaseStatus,
  type CurationDispatchRequest,
  type KnowledgeCurationDispatchPort,
} from './knowledge-curation-job.js';

export interface KnowledgeCurationDispatchOptions {
  appId: string;
  appVersion: string;
  /** 低权限创建主体（work.create + run.create + app.read + run.read 授权即可；派发归平台调度主体）。 */
  principal: Principal;
  /** 个案终态查询端口（知识端）。缺席/查询失败/查到 PENDING 一律按未完成结算（ok=false）。 */
  caseStatus?: (caseId: string, caseRef: CurationCaseRef) => Promise<CurationCaseStatus | undefined>;
  /** M11：受信个案查询端口；缺席/查无/不符一律拒绝（创建 0）。 */
  trustedCases?: TrustedCaseLookup;
  /** 结局轮询间隔与总时限；缺省 5s / 30min（COMMAND 绑定退避 + Run 时长）。超时按未完成结算，
   *  Run 仍归平台管理。 */
  pollIntervalMs?: number;
  outcomeTimeoutMs?: number;
  /** 测试注入等待（缺省 setTimeout + unref，不持进程）；now 供时限判定。 */
  delay?: (ms: number) => Promise<void>;
  now?: () => number;
}

const LAUNCH_SHAPE = /^kcurate:[^:]+:(\d+)$/;
/** 标题回查翻页参数：页大小与页数上限（50×20=1000 行窗口）。q 为 ILIKE 子串且历史重复行可能
 *  堆积，窗口取宽；触顶 warn 留痕（见 findExistingCurationWork），不再往上放大防失控翻页。 */
const WORK_SCAN_PAGE_LIMIT = 50;
const WORK_SCAN_MAX_PAGES = 20;
// patch 白名单与场景资产同源（scenarios/knowledge-curation）：执行端投递的就是本白名单放行的契约串。
const CANONICAL_PATCH = KNOWLEDGE_CURATION_PATCH_YAML;
const TERMINAL_RUN_STATES = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'] as const;

/** 派发请求校验：launchId 形状、封闭 patch、contextFile 与个案身份/租户/区域/项目/来源一致。 */
const validateDispatchRequest = (request: CurationDispatchRequest): void => {
  if (!LAUNCH_SHAPE.test(request.launchId)) {
    throw new PlatformError('KNOWLEDGE_CURATION_LAUNCH_INVALID', request.launchId);
  }
  if (request.patchYaml !== CANONICAL_PATCH) {
    throw new PlatformError('KNOWLEDGE_CURATION_PATCH_INVALID', request.launchId);
  }
  const ref = request.case;
  // Work 级创建要求项目作用域（WorkDraft.projectId 必填）：缺 projectId 一律 fail-closed。
  for (const key of ['caseId', 'pluginId', 'orgId', 'projectId'] as const) {
    if (typeof ref[key] !== 'string' || !ref[key].trim()) {
      throw new PlatformError('KNOWLEDGE_CURATION_CASE_INVALID', `${request.launchId}:${key}`);
    }
  }
  const file = request.contextFile;
  if (file?.schemaVersion !== 1) {
    throw new PlatformError('KNOWLEDGE_CURATION_CONTEXT_INVALID', `${request.launchId}:schemaVersion`);
  }
  if (file.caseId !== ref.caseId || file.pluginId !== ref.pluginId || file.orgId !== ref.orgId) {
    throw new PlatformError('KNOWLEDGE_CURATION_CONTEXT_INVALID', `${request.launchId}:identity`);
  }
  if (file.region !== ref.region || file.projectId !== ref.projectId) {
    throw new PlatformError('KNOWLEDGE_CURATION_CONTEXT_INVALID', `${request.launchId}:scope`);
  }
  const fileSource = file.sourceEvent;
  const refSource = ref.sourceEvent;
  if ((fileSource?.eventId ?? undefined) !== (refSource?.eventId ?? undefined)
    || (fileSource?.kind ?? undefined) !== (refSource?.kind ?? undefined)
    || (fileSource?.runId ?? undefined) !== (refSource?.runId ?? undefined)) {
    throw new PlatformError('KNOWLEDGE_CURATION_CONTEXT_INVALID', `${request.launchId}:sourceEvent`);
  }
};

const defaultDelay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/** curation runner 准入（拉取个案前与每次派发前共用）：登记版本真实存在且 ACTIVE（既有
 *  app.read 授权读取），plan capabilities 声明 `ec-platform-knowledge` 能力。应用晚注册时
 *  本检查按可恢复失败处理（未登记/能力不符抛显式错误码，调用方按暂不取案/重试/死信）。 */
export function ensureCurationRunnerAdmission(
  service: PlatformControlService,
  options: KnowledgeCurationDispatchOptions,
): void {
  const app = service.getApp(options.appId, options.appVersion, options.principal);
  if (!app.plan.capabilities.some((capability) => capability.pluginId === KNOWLEDGE_BUNDLE_ID)) {
    throw new PlatformError(
      'KNOWLEDGE_CURATION_RUNNER_INVALID',
      `${options.appId}@${options.appVersion}: plan 未声明 ${KNOWLEDGE_BUNDLE_ID} 能力，不认作 curation 专用应用`,
    );
  }
}

export function createKnowledgeCurationDispatch(
  service: PlatformControlService,
  options: KnowledgeCurationDispatchOptions,
): KnowledgeCurationDispatchPort {
  const now = options.now ?? Date.now;
  const wait = options.delay ?? defaultDelay;
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const outcomeTimeoutMs = options.outcomeTimeoutMs ?? 1_800_000;

  /** 有限轮询 Run 终态；SUCCEEDED 还需知识端确认个案已离开 PENDING，否则不宣称完成。 */
  const trackOutcome = (runId: string, caseRef: CurationCaseRef): Promise<{ ok: boolean }> => {
    const startedAt = now();
    const settle = async (): Promise<{ ok: boolean }> => {
      while (now() - startedAt < outcomeTimeoutMs) {
        await wait(pollIntervalMs);
        let state: string;
        try {
          state = service.getRun(runId, options.principal).snapshot.state;
        } catch (error) {
          logger.warn('knowledge_curation.outcome_read_failed', {
            runId,
            error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
          });
          return { ok: false };
        }
        if (!TERMINAL_RUN_STATES.includes(state as (typeof TERMINAL_RUN_STATES)[number])) continue;
        if (state !== 'SUCCEEDED') {
          logger.warn('knowledge_curation.run_terminal_failed', { runId, state });
          return { ok: false };
        }
        if (options.caseStatus === undefined) {
          logger.warn('knowledge_curation.outcome_case_unconfirmed', { runId, reason: 'case_status_port_absent' });
          return { ok: false };
        }
        let status: CurationCaseStatus | undefined;
        try {
          status = await options.caseStatus(caseRef.caseId, caseRef);
        } catch (error) {
          logger.warn('knowledge_curation.outcome_case_unconfirmed', {
            runId,
            caseId: caseRef.caseId,
            reason: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
          });
          return { ok: false };
        }
        if (isCurationCaseSettled(status)) {
          logger.info('knowledge_curation.outcome_confirmed', { runId, caseId: caseRef.caseId, status });
          return { ok: true };
        }
        logger.warn('knowledge_curation.outcome_case_unconfirmed', { runId, caseId: caseRef.caseId, status: status ?? 'NOT_FOUND' });
        return { ok: false };
      }
      logger.warn('knowledge_curation.outcome_timeout', { runId, outcomeTimeoutMs });
      return { ok: false };
    };
    return settle();
  };

  /** C-46 归属核对的确定性标题回查（命中行必须逐项核对归属：项目/应用/创建人一致才可复用；
   *  不一致的行绝不冒充本案既有 Work）。q 是 ILIKE 子串匹配——title 自带版本段后互为超串的
   *  邻案标题不再命中（`@` 隔断），仍保留 filter 收窄到本项目 + 翻页扫到尽 + title 全等 +
   *  appVersion 全等判据；多个命中（历史重复行）取 createdAt 最早的：同案同版本复用锚定到
   *  第一个 Work，跨重启/跨实例选择稳定。翻页硬上限 WORK_SCAN_MAX_PAGES 防失控全表翻页，
   *  触顶 warn 留痕后按已扫内容判定。 */
  const findExistingCurationWork = (title: string, projectId: string): WorkRecord | undefined => {
    let cursor: string | null = null;
    let best: WorkRecord | undefined;
    let exhausted = false;
    for (let page = 0; page < WORK_SCAN_MAX_PAGES && !exhausted; page += 1) {
      const result = service.getStorePort()
        .workQuery({ appId: options.appId, projectId, q: title }, cursor, WORK_SCAN_PAGE_LIMIT);
      for (const work of result.items) {
        if (work.title !== title
          || work.projectId !== projectId
          || work.appVersion !== options.appVersion
          || work.appId !== options.appId
          || work.createdBy !== options.principal.actorId) continue;
        if (best === undefined || work.createdAt < best.createdAt) best = work;
      }
      if (result.nextCursor === null) exhausted = true;
      else cursor = result.nextCursor;
    }
    if (!exhausted) {
      logger.warn('knowledge_curation.work_scan_window_exhausted', { title, projectId, pages: WORK_SCAN_MAX_PAGES });
    }
    return best;
  };

  /** 个案是否已被处置（离开 PENDING）。端口缺席/查询失败/查到 PENDING 一律按未确认（false）：
   *  保守不复用 SUCCEEDED Run——重派新键至多多跑一次运行，滞留/错结才是不可自愈缺陷。 */
  const caseStatusSettled = async (caseRef: CurationCaseRef): Promise<boolean> => {
    if (options.caseStatus === undefined) return false;
    try {
      return isCurationCaseSettled(await options.caseStatus(caseRef.caseId, caseRef));
    } catch (error) {
      logger.warn('knowledge_curation.outcome_case_unconfirmed', {
        caseId: caseRef.caseId,
        reason: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
      });
      return false;
    }
  };

  /** 每案每版本一个 Work：项目作用域权威在 Work 行（R2/R3），createWorkRun 按 Work.appVersion
   *  解析 plan/artifact 摘要——Work 复用跨版本会把新 runner 拖回旧版本的 plan（旧 artifactDigest
   *  → WORKER_ARTIFACT_MISMATCH 秒失败，0.1.2→0.1.3 实证）。故 Work 幂等键与确定性标题都按
   *  runner 版本隔离：幂等键 `kcurate-work:<caseId>:<appVersion>`、标题 `kcurate:<caseId>@<appVersion>`
   *  （`@` 与 launch 标记 `kcurate:<caseId>:<attempt>` 形状区分；旧版式 `kcurate:<caseId>` 存量保留
   *  不迁移）。先按标题回查既有 Work 再创建：Work 幂等记录有 24h TTL、存量 NULL 过期行永不命中
   *  ——记录层失真不应为同一案同版本开第二个 Work；回查命中（含 appVersion 全等）即复用；未命中
   *  才 createWork，同键异体（IDEMPOTENCY_KEY_CONFLICT）再按标题回退一次，找不回按原错误上抛
   *  （fail-closed）。跨版本（如 0.1.2→0.1.3）自然新建新版本 Work：新 Run 用新版本 plan/新摘要，
   *  旧版本 Work 与其 Runs 保留作历史；旧 launchId 撞既有失败 Run 时由复用分支结算推进（该分支
   *  的 workId 漂移核对 warn 留痕，不拒绝）。 */
  const ensureCurationWork = (request: CurationDispatchRequest): string => {
    const projectId = request.case.projectId;
    if (projectId === undefined || projectId.trim().length === 0) {
      throw new PlatformError('KNOWLEDGE_CURATION_CASE_INVALID', `${request.launchId}:projectId`);
    }
    const title = `kcurate:${request.case.caseId}@${options.appVersion}`;
    const existing = findExistingCurationWork(title, projectId);
    if (existing !== undefined) {
      return existing.workId;
    }
    try {
      return service.createWork(
        {
          projectId,
          appId: options.appId,
          appVersion: options.appVersion,
          title,
        },
        options.principal,
        `kcurate-work:${request.case.caseId}:${options.appVersion}`,
      ).workId;
    } catch (error) {
      if (!(error instanceof PlatformError) || error.code !== 'IDEMPOTENCY_KEY_CONFLICT') throw error;
      const fallback = findExistingCurationWork(title, projectId);
      if (fallback === undefined) throw error;
      logger.warn('knowledge_curation.work_reused_after_idempotency_conflict', {
        launchId: request.launchId,
        workId: fallback.workId,
        workAppVersion: fallback.appVersion,
      });
      return fallback.workId;
    }
  };

  return async (request) => {
    validateDispatchRequest(request);
    ensureCurationRunnerAdmission(service, options);
    const input = {
      kind: 'knowledge-curation',
      schemaVersion: 1,
      launchId: request.launchId,
      case: request.contextFile,
      clinicalRoleSelection: {
        roles: [{ id: KNOWLEDGE_ENGINEER_ROLE_ID, version: KNOWLEDGE_ENGINEER_ROLE_VERSION }],
      },
    };
    const binding: TrustedCaseBinding = await resolveTrustedCaseBinding(request.case, options.trustedCases, request.launchId);
    const workId = ensureCurationWork(request);
    let runId: string;
    try {
      runId = service.createWorkRun(workId, input, options.principal, {
        trustedCaseBinding: binding,
        scenario: KNOWLEDGE_CURATION_SCENARIO_ID,
        idempotencyKey: request.launchId,
      }).runId;
    } catch (error) {
      // 同 Work 单活动 Run 准入（service 守卫保持原样）：该 Work 已有非终态尝试 Run（QUEUED/
      // STARTING/RUNNING/UNKNOWN）时不新建，直接挂到该 Run 上等待结局——等待不是重试，重试账本
      // 由该 Run 的结局结算推进；终态（FAILED/CANCELLED 等）旧尝试不在活动集合里，不进本分支。
      if (error instanceof PlatformError && error.code === 'WORK_ACTIVE_RUN_EXISTS') {
        const active = service.getStorePort().activeRunForWork(workId);
        if (active !== undefined) {
          // M12（CR05）：受管旧记录无受信绑定/摘要不符只明确隔离（拒绝），不静默等待、不另建新 Run。
          assertTrustedCaseReplay(active, binding, request.launchId);
          logger.warn('knowledge_curation.dispatch_active_run_wait', {
            launchId: request.launchId,
            workId,
            activeRunId: active.runId,
            state: active.snapshot.state,
          });
          return { runId: active.runId, outcome: trackOutcome(active.runId, request.case) };
        }
      }
      if (!(error instanceof PlatformError) || error.code !== 'RUN_IDEMPOTENCY_CONFLICT') throw error;
      const existing = service.getStorePort().runByIdempotencyKey(options.appId, request.launchId);
      if (existing === undefined) throw error;
      const record = service.getRun(existing.runId, options.principal);
      const prior = record.input as {
        kind?: unknown; schemaVersion?: unknown; launchId?: unknown; case?: unknown; clinicalRoleSelection?: unknown;
      };
      // 身份由封闭输入合同锁定（appId/kind/schemaVersion/launchId/case/角色逐字段一致）；登记
      // 版本不要求一致：launchId 编码 case+attempt，旧版本（如升级前的 0.1.x）Run 也是同一逻辑
      // 派发——复用并按其真实终态结算，而不是把同一失败再当新派发重撞（重启 attempt 归零场景）。
      const matches = record.appId === options.appId
        && prior?.kind === 'knowledge-curation'
        && prior?.schemaVersion === 1
        && prior?.launchId === request.launchId
        && priorInputsMatch(prior?.case as CurationDispatchRequest['contextFile'] | undefined, request.contextFile)
        && priorRoleSelectionMatches(prior?.clinicalRoleSelection);
      if (!matches) throw error;
      // CR-01：既有 SUCCEEDED 但个案未确认结算（仍 PENDING/查无/探查失败/端口缺席）→ 复用只会
      // 结算 ok=false 并在长驻进程滞留（pollOnce 不泵 failed 占位）——不复用，按原冲突上抛，
      // 编排器退避后以 attempt+1 新键重派（越过既有最高 attempt 后无键可撞）。SUCCEEDED 且已
      // 确认（正常幂等重放）与终态失败/在飞照旧复用/等待。
      if (record.snapshot.state === 'SUCCEEDED' && !(await caseStatusSettled(request.case))) {
        throw error;
      }
      if (record.appVersion !== options.appVersion) {
        logger.warn('knowledge_curation.dispatch_idempotent_cross_release', {
          launchId: request.launchId,
          runId: record.runId,
          runAppVersion: record.appVersion,
          currentAppVersion: options.appVersion,
        });
      }
      // CR-04：Run 与 Work 归属一致性核对（与 ensureCurationWork 同源）：漂移说明记录异常，
      // 复用并 warn 留痕——拒绝会让个案困在冲突循环；结局仍以该 Run 真实终态结算。
      if (record.workId !== null && record.workId !== workId) {
        logger.warn('knowledge_curation.dispatch_run_work_mismatch', {
          launchId: request.launchId,
          runId: record.runId,
          runWorkId: record.workId,
          resolvedWorkId: workId,
        });
      }
      runId = record.runId;
      logger.warn('knowledge_curation.dispatch_idempotent', { launchId: request.launchId, runId });
    }
    // M11：重放/复用核对持久内部受信绑定摘要（不依赖 deferred 后为空的 knowledge/workspace）。
    assertTrustedCaseReplay(service.getStorePort().runGet(runId), binding, request.launchId);
    return { runId, outcome: trackOutcome(runId, request.case) };
  };
}

// M12（CR05）：已删除未接入真实路径的废守卫（assertCurationTrustedScope）——真实 scope 核对由
// 受信个案解析（resolveTrustedCaseBinding）与重放摘要核对（assertTrustedCaseReplay）承担。

/** 复用既有 Run 前的输入核实：封闭 contextFile 的身份/租户/区域/项目/来源指针逐字段一致。 */
const priorInputsMatch = (prior: unknown, current: CurationDispatchRequest['contextFile']): boolean => {
  if (prior === undefined || prior === null || typeof prior !== 'object') return false;
  const file = prior as CurationDispatchRequest['contextFile'];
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

/** 复用既有 Run 前的角色选择核实：只接受冻结的 platform.knowledge-engineer@2.0.0 精确选择。 */
const priorRoleSelectionMatches = (prior: unknown): boolean => {
  if (prior === undefined || prior === null || typeof prior !== 'object' || Array.isArray(prior)) return false;
  const roles = (prior as { roles?: unknown }).roles;
  if (!Array.isArray(roles) || roles.length !== 1) return false;
  const role = roles[0] as { id?: unknown; version?: unknown } | null;
  return role !== null && typeof role === 'object'
    && role.id === KNOWLEDGE_ENGINEER_ROLE_ID
    && role.version === KNOWLEDGE_ENGINEER_ROLE_VERSION;
};
