/** WP-C：学习个案自动复盘任务编排（控制面）。
 *
 *  学习个案开启（PENDING）后自动派发独立复盘运行：worker 侧 `ec-platform-knowledge` bundle
 *  拿到 per-run patch（reviewTools=true）后注册 knowledge-review 技能（三工具 + capture_safe
 *  sourceCaseId），把个案提炼成候选或如实记无需复用。本模块只做编排——轮询/去重/重试退避/
 *  死信/组织预算/递归护栏——全部经注入端口，不直接触碰知识服务与执行器（可整桩替换测试）。
 *
 *  通道事实（镜像 knowledge-binding.ts 的做法，但不重复其 patch 键）：
 *  - `ec-platform-knowledge` 的 bundle 配置键是封闭集合（KNOWLEDGE_CONFIG_INVALID），本任务的
 *    per-run patch 只带 `reviewTools: true`；个案上下文 JSON 的落盘路径经 dispatchRun 端口
 *    交给派发适配器进运行记录（prompt/inputs），不进 bundle 配置。
 *  - 去重键 = caseId（内存 registry；进程重启后经 restoreLaunches 按派发标记
 *    `kreview:<caseId>:<attempt>` 重建，防在飞个案重派）。
 *  - 递归护栏：复盘运行自身失败会经投影开出新个案（run.failed），按派发适配器回报的 runId
 *    识别「来源就是复盘运行」的个案并跳过，绝不自我续派。
 *  - 组织预算：同 orgId 在飞复盘运行数达上限时暂存不派发，等下一次 poll()/handleCaseOpened 再试。
 *  - 派发失败按 retryBaseMs 指数退避重试，超 maxAttemptsPerCase 转死信（计数器 + 日志）。
 *
 *  默认关闭（enabled=false），部署配置显式开启；关闭时两个入口都如实返回零派发。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logger, metrics } from '../observability.js';
import { KNOWLEDGE_BUNDLE_ID } from '../knowledge-binding.js';
import type { RunState } from '@ec-clinical/platform-runtime';
import type { RunRecord } from '../store.js';

/** 复盘个案的封闭引用：只含标识与来源指针，无正文（KA 纪律：正文不进控制面通道）。 */
import {
  createJobProgressSession,
  progressOwnerOf,
  startLeaseKeepalive,
  type SchedulerProgressBridge,
} from '../scheduling/progress-dispatch.js';

export interface ReviewCaseRef {
  caseId: string;
  pluginId: string;
  /** '' = 未声明租户（本地部署），预算键照常成立。 */
  orgId: string;
  region?: string;
  projectId?: string;
  sourceEvent?: { eventId: string; kind: string; runId: string };
}

/** 个案上下文工件：镜像 KnowledgeBindingFile 的封闭形状——只含标识与来源指针。 */
export interface ReviewCaseContextFile {
  schemaVersion: 1;
  caseId: string;
  pluginId: string;
  orgId: string;
  region?: string;
  projectId?: string;
  sourceEvent?: { eventId: string; kind: string; runId: string };
  generatedAt: string;
}

/** 交给派发适配器的一次复盘派发请求：patch 只带 reviewTools=true；上下文文件由适配器
 *  落盘并把 contextPath 写进运行记录（路径不进 bundle 配置——键封闭，见文件头）。 */
export interface ReviewDispatchRequest {
  /** 约定 `kreview:<caseId>:<attempt>`：启动重建与递归识别都按该前缀/形状解析。 */
  launchId: string;
  case: ReviewCaseRef;
  patchYaml: string;
  contextPath: string;
  contextFile: ReviewCaseContextFile;
}

export interface ReviewDispatchHandle {
  /** 派发适配器实际创建的运行标识（存在时用于递归护栏识别）。 */
  runId?: string;
  /** 复盘运行的结局；缺席表示适配器不追踪结局（预算占用按在飞保守计）。 */
  outcome?: Promise<{ ok: boolean }>;
}

export type KnowledgeReviewDispatchPort = (request: ReviewDispatchRequest) => Promise<ReviewDispatchHandle>;

/** 学习个案读取端口：bootstrap 侧绑定部署租户 scope 与服务主体后注入（镜像
 *  KnowledgeAccess.learningCases 的 PENDING 子集）；测试注入合成替身。 */
export interface KnowledgeReviewCaseSource {
  pendingCases(limit: number): Promise<ReviewCaseRef[]>;
}

export interface KnowledgeReviewJobConfig {
  enabled: boolean;
  /** 同一个案的最大派发尝试次数（含首次）；超限转死信。缺省 3。 */
  maxAttemptsPerCase?: number;
  /** 同 org 在飞复盘运行上限；达到即暂存不派发。缺省 2。 */
  maxConcurrentPerOrg?: number;
  /** 派发失败重试的指数退避基值（ms）：第 n 次失败后等 retryBaseMs * 2^(n-1)。缺省 2000。 */
  retryBaseMs?: number;
  /** 每拍拉取的 PENDING 个案上限。缺省 10。 */
  pollLimit?: number;
  /** 个案上下文 JSON 的落盘目录；缺省不落盘，适配器自定持久化位置。 */
  contextDirectory?: string;
}

export interface KnowledgeReviewJob {
  /** 个案开启入口（capture sink 接线点）；同步返回派发计数，派发内部失败走重试不外抛。 */
  handleCaseOpened(caseRef: ReviewCaseRef): Promise<{ dispatched: number }>;
  /** 轮询入口：拉取 PENDING 个案 + 泵到期重试与预算暂存个案。 */
  poll(): Promise<{ scanned: number; dispatched: number }>;
  /** 启动重建：按既有派发标记（`kreview:<caseId>:<attempt>`）恢复去重 registry，
   *  防止重启后对在飞个案重复派发。标记形状不符的条目跳过（如实不猜）。
   *  restoredRun/runState 接线在场时占位升级为 watching（保存权威 runId，poll 按权威 Run
   *  终态结算：SUCCEEDED+caseStatus 确认→done，FAILED/CANCELLED→限次退避重试，UNKNOWN/
   *  在飞→保守等待）；接线缺席时维持 failed 占位（只防重派）。 */
  restoreLaunches(launchIds: readonly string[]): void;
  /** 观测计数（死信/去重/递归拦截等），供诊断与测试断言。 */
  stats(): Readonly<Record<string, number>>;
}

const DEFAULTS = { maxAttemptsPerCase: 3, maxConcurrentPerOrg: 2, retryBaseMs: 2000, pollLimit: 10 } as const;

/** 知识端个案状态本地镜像（与 review-dispatch 的 ReviewCaseTerminalStatus 同口径，避免反向依赖）。 */
export type ReviewCaseStatus = 'PENDING' | 'NO_REUSABLE' | 'PROPOSED' | 'CONFLICT';

/** SUCCEEDED 复盘 Run 的个案确认态集合（与 review-dispatch 的 CONFIRMED_CASE_STATUSES 同口径）：
 *  成功只在查到个案已离开 PENDING 时承认。 */
const CONFIRMED_CASE_STATUSES = new Set<ReviewCaseStatus>(['NO_REUSABLE', 'PROPOSED', 'CONFLICT']);

/** 复盘派发标记前缀：递归识别与启动重建共用同一形状。 */
export const REVIEW_LAUNCH_PREFIX = 'kreview';

/** C-07：个案 id 白名单——仅文件名安全字符 `[A-Za-z0-9._-]` 且不含 `..`（fail-closed）。
 *  上下文文件名按 `kreview-case-<caseId>.json` 拼接，含路径分隔符或 `..` 的 id 可能把上下文
 *  文件写出 contextDirectory 之外；先验形状再落盘，非法 id 直接死信、绝不派发。 */
export const isValidReviewCaseId = (caseId: string): boolean =>
  /^[A-Za-z0-9._-]+$/.test(caseId) && !caseId.includes('..');

/** 启动重建回查结果（restoredRun 端口返回值）：权威 runId + 从 Run input 还原的个案引用。
 *  caseRef 缺席或与标记中的 caseId 不符时按占位身份退化（如实保守，结算只按 runId）。 */
export interface ReviewRestoredRun {
  runId: string;
  caseRef?: ReviewCaseRef;
}

type CaseState = 'queued' | 'inflight' | 'watching' | 'retrying' | 'done' | 'failed' | 'dead';

interface CaseEntry {
  case: ReviewCaseRef;
  attempt: number;
  nextAttemptAt: number;
  state: CaseState;
  /** 权威 Run 标识（重建占位经 restoredRun 接线回查得到）：poll 按它的终态结算。 */
  runId?: string;
}

export function createKnowledgeReviewJob(ports: {
  access: KnowledgeReviewCaseSource;
  dispatchRun: KnowledgeReviewDispatchPort;
  /** 权威 Run 状态只读端口（部署接线传 store.runGet 的实现）：重建占位按它的终态结算。
   *  缺席或读不到（含 UNKNOWN / 仍在飞）一律保守等待——不重派、不结算。 */
  runState?: (runId: string) => RunState | undefined;
  /** 知识端个案终态查询端口（口径同派发适配器）：SUCCEEDED 只有查到个案已离开 PENDING 才
   *  承认 done；缺席/查询失败/PENDING 一律按未确认结算（不宣称成功，落 failed 占去重键）。 */
  caseStatus?: (caseId: string, caseRef: ReviewCaseRef) => Promise<ReviewCaseStatus | undefined>;
  /** 启动重建的权威回查端口（部署接线）：按派发标记回查真实 Run。返回的 runId 使重建占位
   *  升级为 watching（poll 按权威终态结算）；缺席或查不到时维持既有 failed 占位（只防重派）。 */
  restoredRun?: (launchId: string) => ReviewRestoredRun | undefined;
  /** EL-06 M2：SCHEDULER_PROGRESS_V2 启用时注入的 PG 持久租约/进展账端口（PgSchedulerProgressStore
   *  + scope）；缺省时开关开启在派发点显式阻断（SCHEDULER_PROGRESS_NOT_WIRED），关闭时旧路径不变。 */
  schedulerProgress?: SchedulerProgressBridge;
  now?: () => number;
  config: KnowledgeReviewJobConfig;
}): KnowledgeReviewJob {
  const config = {
    ...DEFAULTS,
    ...ports.config,
  };
  const now = ports.now ?? Date.now;
  const registry = new Map<string, CaseEntry>();
  /** 复盘运行 runId → 个案 id：递归护栏按它识别「来源就是复盘运行」的新个案。 */
  const reviewRunSources = new Map<string, string>();
  const inflightByOrg = new Map<string, number>();
  const counters: Record<string, number> = {};
  /** C-09：在飞的 poll 拍（串行互斥）——handleCaseOpened 与 poll 并发、poll 自身重入时复用同一结果。 */
  let pollInFlight: Promise<{ scanned: number; dispatched: number }> | undefined;
  const bump = (name: string, by = 1) => {
    counters[name] = (counters[name] ?? 0) + by;
    metrics.counter('platform_knowledge_review_job', { kind: name }, by);
  };

  const contextPathOf = (caseId: string): string =>
    config.contextDirectory === undefined ? '' : join(config.contextDirectory, `kreview-case-${caseId}.json`);

  const tryDispatch = async (caseId: string): Promise<number> => {
    const entry = registry.get(caseId);
    if (!entry || (entry.state !== 'queued' && entry.state !== 'retrying')) return 0;
    if (!isValidReviewCaseId(caseId)) {
      // C-07：路径不安全的个案 id 直接死信（fail-closed），绝不落盘或派发。
      entry.state = 'dead';
      bump('case_id_rejected');
      logger.error('knowledge_review.case_id_rejected', { caseId });
      return 0;
    }
    if (entry.nextAttemptAt > now()) return 0;
    const inflight = inflightByOrg.get(entry.case.orgId) ?? 0;
    if (inflight >= config.maxConcurrentPerOrg) {
      // 组织预算占满：保持 queued，等下一次 poll()/handleCaseOpened 再试（不丢、不占尝试次数）。
      bump('budget_deferred');
      return 0;
    }
    entry.attempt += 1;
    // C-09：在任何 await 之前同步占用状态与组织预算——handleCaseOpened（事件投递）与 poll()
    // 并发时，后到者看到 inflight 即跳过，不再重复派发同一 caseId 或突破 maxConcurrentPerOrg；
    // 派发失败在 catch 里回滚占用。
    entry.state = 'inflight';
    inflightByOrg.set(entry.case.orgId, inflight + 1);
    const launchId = `${REVIEW_LAUNCH_PREFIX}:${caseId}:${entry.attempt}`;
    // patch 只带 reviewTools=true（bundle 配置键封闭）；上下文路径由适配器进运行记录。
    const { file: contextFile, patchYaml } = reviewCaseArtifact(entry.case, new Date(now()).toISOString());
    const contextPath = contextPathOf(caseId);
    try {
      if (contextPath !== '') {
        await mkdir(config.contextDirectory as string, { recursive: true });
        await writeFile(contextPath, JSON.stringify(contextFile, null, 2), { mode: 0o600 });
      }
      // EL-06 M2/M4：派发尝试以真实 launchId 为 job/幂等键接入 PG 持久账；scope 优先取个案
      // 真实 tenant/project（orgId+projectId，逐案不混用），缺时回落注入的 bridge.scope；
      // V2 关闭则 no-op（旧路径）。启用而 scope 都缺时由会话构造显式阻断。
      const caseScope = typeof entry.case.orgId === 'string' && entry.case.orgId.trim() !== ''
        && typeof entry.case.projectId === 'string' && entry.case.projectId.trim() !== ''
        ? { tenantId: entry.case.orgId.trim(), projectId: entry.case.projectId.trim() }
        : undefined;
      const progress = createJobProgressSession({
        env: process.env,
        ...(ports.schedulerProgress !== undefined ? { bridge: ports.schedulerProgress } : {}),
        ...(caseScope !== undefined ? { scope: caseScope } : {}),
        jobId: launchId,
        attemptKey: launchId,
        owner: progressOwnerOf('review', launchId),
      });
      let handle: ReviewDispatchHandle;
      try {
        handle = await ports.dispatchRun({ launchId, case: entry.case, patchYaml, contextPath, contextFile });
      } catch (dispatchError) {
        try {
          progress.fail(dispatchError instanceof Error && 'code' in dispatchError
            ? String((dispatchError as { code?: unknown }).code)
            : 'REVIEW_DISPATCH_FAILED');
        } catch {
          // 账本失败不掩盖原派发异常（原异常继续上抛由外层 catch 回滚占用）。
        }
        throw dispatchError;
      }
      // EL-06 M4：领取≠完成——带 runId 的 Run 只是入队（不代表贡献），不在派发时写成功；
      // 真实结算在终态回调 settle 里（run 结局 ok 才计 1 贡献；否则只记终态 FAILED，
      // 由本 job 既有退避续派，不在账本重复调度，不双发）。
      bump('dispatched');
      if (handle.runId !== undefined && handle.runId !== '') {
        reviewRunSources.set(handle.runId, caseId);
      }
      // 结局不追踪或追踪拒绝都按失败结算（保守释放预算，不触发新复盘）。
      let stopKeepalive: (() => void) | undefined;
      const settle = (ok: boolean) => {
        stopKeepalive?.();
        inflightByOrg.set(entry.case.orgId, Math.max((inflightByOrg.get(entry.case.orgId) ?? 1) - 1, 0));
        // 结算只关预算与状态；同 caseId 已在 registry，poll 不会重派（终态占用去重键）。
        entry.state = ok ? 'done' : 'failed';
        bump(ok ? 'completed' : 'run_failed');
        // EL-06 M4：终态回调才结算账本——run 结局 ok（真实完成事实）才计 1 贡献成功；
        // 失败只记终态 FAILED（abandon：不调度重试/死信，避免与本 job 既有退避双发）。
        try {
          if (ok) progress.succeed(1);
          else progress.abandon('REVIEW_RUN_OUTCOME_FAILED');
        } catch (error) {
          logger.warn('knowledge_review.progress_settle_failed', {
            caseId,
            error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
          });
        }
      };
      if (handle.outcome !== undefined) {
        // 异步等待真实终态期间仅续租保活（心跳不推进进展）；settle 首行即停止保活。
        stopKeepalive = startLeaseKeepalive(progress, ports.schedulerProgress?.leaseTtlMs);
        handle.outcome.then((result) => settle(result?.ok === true), () => settle(false)).catch(() => {});
      } else {
        // 无结局追踪：不写成功也不写终态——不启动保活，租约到期由调度拍回收并留耐久待恢复记录，
        // 预算无法自动释放（记账并保持 inflight，保守，宁可少派不多派）。
        bump('outcome_untracked');
      }
      return 1;
    } catch (error) {
      // C-09：派发未成，先回滚预算占用，再进入退避/死信（状态由下方覆盖）。
      inflightByOrg.set(entry.case.orgId, Math.max((inflightByOrg.get(entry.case.orgId) ?? 1) - 1, 0));
      if (entry.attempt >= config.maxAttemptsPerCase) {
        entry.state = 'dead';
        bump('dead_lettered');
        logger.error('knowledge_review.dead_letter', {
          caseId,
          launchId,
          attempts: entry.attempt,
          error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
        });
      } else {
        entry.state = 'retrying';
        entry.nextAttemptAt = now() + config.retryBaseMs * 2 ** (entry.attempt - 1);
        bump('retry_scheduled');
        logger.warn('knowledge_review.retry_scheduled', {
          caseId,
          launchId,
          attempt: entry.attempt,
          nextAttemptAt: new Date(entry.nextAttemptAt).toISOString(),
        });
      }
      return 0;
    }
  };

  /** 去重 + 递归护栏 + 入队；返回本次真正发起的派发数。 */
  const admit = async (caseRef: ReviewCaseRef): Promise<number> => {
    const sourceRunId = caseRef.sourceEvent?.runId;
    if (sourceRunId !== undefined && reviewRunSources.has(sourceRunId)) {
      // 递归护栏：来源 runId 是本编排派出的复盘运行 → 绝不自我续派。
      bump('recursion_blocked');
      return 0;
    }
    if (registry.has(caseRef.caseId)) {
      bump('deduped');
      return 0;
    }
    registry.set(caseRef.caseId, { case: caseRef, attempt: 0, nextAttemptAt: 0, state: 'queued' });
    return tryDispatch(caseRef.caseId);
  };

  /** 重建占位的权威结算（poll 拍内）：按权威 Run 终态结算——SUCCEEDED 须经 caseStatus 确认
   *  个案已离开 PENDING 才 done（缺席/失败/PENDING 按未确认落 failed，与首轮 outcome 结算同
   *  口径）；FAILED/CANCELLED 沿既有 attempt 上限与指数退避重试；QUEUED/STARTING/RUNNING/
   *  UNKNOWN 或读不到权威证据一律保守等待（不重派、不结算，等下一拍）。 */
  const settleRestored = async (caseId: string): Promise<void> => {
    const entry = registry.get(caseId);
    if (!entry || entry.state !== 'watching' || entry.runId === undefined) return;
    let state: RunState | undefined;
    try {
      state = ports.runState?.(entry.runId);
    } catch {
      bump('restore_probe_failed');
      logger.warn('knowledge_review.restore_probe_failed', { caseId, runId: entry.runId });
      return;
    }
    if (state === undefined) return; // 权威证据缺失：保守等待
    if (state === 'SUCCEEDED') {
      let status: ReviewCaseStatus | undefined;
      try {
        status = ports.caseStatus === undefined ? undefined : await ports.caseStatus(caseId, entry.case);
      } catch (error) {
        entry.state = 'failed';
        bump('restore_unconfirmed');
        logger.warn('knowledge_review.restore_case_unconfirmed', {
          caseId,
          runId: entry.runId,
          reason: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
        });
        return;
      }
      if (status !== undefined && CONFIRMED_CASE_STATUSES.has(status)) {
        entry.state = 'done';
        bump('restore_completed');
        logger.info('knowledge_review.restore_settled', { caseId, runId: entry.runId, status });
      } else {
        entry.state = 'failed';
        bump('restore_unconfirmed');
        logger.warn('knowledge_review.restore_case_unconfirmed', { caseId, runId: entry.runId, status: status ?? 'NOT_FOUND' });
      }
      return;
    }
    if (state === 'FAILED' || state === 'CANCELLED') {
      if (entry.attempt >= config.maxAttemptsPerCase) {
        entry.state = 'dead';
        bump('restore_dead_lettered');
        logger.warn('knowledge_review.restore_dead_letter', { caseId, runId: entry.runId, state, attempts: entry.attempt });
      } else {
        entry.state = 'retrying';
        entry.nextAttemptAt = now() + config.retryBaseMs * 2 ** (entry.attempt - 1);
        bump('restore_retry_scheduled');
        logger.warn('knowledge_review.restore_retry_scheduled', {
          caseId,
          runId: entry.runId,
          state,
          attempt: entry.attempt,
          nextAttemptAt: new Date(entry.nextAttemptAt).toISOString(),
        });
      }
      return;
    }
    // QUEUED/STARTING/RUNNING/UNKNOWN：在飞或证据缺失——保守等待，绝不重派。
  };

  /** poll 拍内逻辑（C-09 串行互斥的执行体）：先结算重建占位，再泵既有队列，最后拉新个案。 */
  const pollOnce = async (): Promise<{ scanned: number; dispatched: number }> => {
    if (!config.enabled) {
      bump('skipped_disabled');
      return { scanned: 0, dispatched: 0 };
    }
    // 先结算重建占位（按权威 Run 终态），再泵既有队列（到期重试 + 预算暂存），最后拉新个案
    // ——旧个案优先，不因新事件饿死。
    let dispatched = 0;
    for (const [caseId, entry] of registry) {
      if (entry.state === 'watching') {
        await settleRestored(caseId);
      } else if (entry.state === 'queued' || entry.state === 'retrying') {
        dispatched += await tryDispatch(caseId);
      }
    }
    let scanned = 0;
    let pending: ReviewCaseRef[];
    try {
      pending = await ports.access.pendingCases(config.pollLimit);
    } catch (error) {
      bump('poll_failed');
      logger.warn('knowledge_review.poll_failed', {
        error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
      });
      return { scanned: 0, dispatched };
    }
    for (const caseRef of pending) {
      scanned += 1;
      dispatched += await admit(caseRef);
    }
    return { scanned, dispatched };
  };

  return {
    async handleCaseOpened(caseRef) {
      if (!config.enabled) {
        bump('skipped_disabled');
        return { dispatched: 0 };
      }
      return { dispatched: await admit(caseRef) };
    },
    async poll() {
      // C-09：poll 串行互斥——上一拍未返回时本拍复用同一结果，不重复扫描或派发。
      if (pollInFlight !== undefined) return pollInFlight;
      const task = pollOnce();
      pollInFlight = task;
      try {
        return await task;
      } finally {
        if (pollInFlight === task) pollInFlight = undefined;
      }
    },
    restoreLaunches(launchIds) {
      for (const launchId of launchIds) {
        const mark = /^kreview:([^:]+):(\d+)$/.exec(launchId);
        if (!mark) continue;
        const [, caseId, attempt] = mark;
        if (registry.has(caseId)) continue;
        // 权威回查接线在场时按派发标记取真实 Run：占位升级为 watching + 权威 runId + 真实个案
        // 引用（递归护栏同时恢复该 runId 的识别），poll 按权威终态结算。接线缺席或查不到时
        // 维持既有 failed 占位（只防重派，不计预算）——结局不可考，如实保守。
        const restored = ports.restoredRun?.(launchId);
        const runId = restored?.runId;
        const watchable = typeof runId === 'string' && runId !== '' && ports.runState !== undefined;
        const ref = restored?.caseRef;
        registry.set(caseId, {
          case: ref !== undefined && ref.caseId === caseId ? ref : { caseId, pluginId: '', orgId: '' },
          attempt: Number(attempt),
          nextAttemptAt: 0,
          state: watchable ? 'watching' : 'failed',
          ...(watchable ? { runId } : {}),
        });
        if (watchable) reviewRunSources.set(runId as string, caseId);
        bump('restored');
      }
    },
    stats: () => {
      // restore_backlog 是活值（watching 占位数），与单调计数并列供积压监控与回归断言。
      let restoreBacklog = 0;
      for (const entry of registry.values()) if (entry.state === 'watching') restoreBacklog += 1;
      return { ...counters, restore_backlog: restoreBacklog };
    },
  };
}

/** 启动重建候选的 Run 状态集合：未到终态才占去重键——终态 Run 的个案已结算，回灌只会造成
 *  永久假占用；UNKNOWN 是证据缺失，按在飞保守回灌。 */
const REVIEW_RESTORE_STATES = new Set<RunState>(['QUEUED', 'STARTING', 'RUNNING', 'UNKNOWN']);
/** 派发标记形状（与 restoreLaunches 的解析同一约定）：`kreview:<caseId>:<attempt>`。 */
const REVIEW_LAUNCH_MARK = /^kreview:[^:]+:\d+$/;

/** 启动重建候选提取（纯函数）：只认本编排派出的复盘 Run（input.kind='knowledge-review'），
 *  且未到终态。launchId 优先取 input.launchId（字符串非空），否则回落 run.snapshot.launchId；
 *  再按派发标记形状校验，形状不符的标记如实跳过（不猜）。 */
export function reviewLaunchIdsOf(runs: readonly RunRecord[]): string[] {
  const launchIds = new Set<string>();
  for (const run of runs) {
    if (!REVIEW_RESTORE_STATES.has(run.snapshot.state)) continue;
    const input = run.input as { kind?: unknown; launchId?: unknown } | undefined;
    if (input?.kind !== 'knowledge-review') continue;
    const launchId = typeof input.launchId === 'string' && input.launchId !== ''
      ? input.launchId
      : run.snapshot.launchId;
    if (launchId === undefined || !REVIEW_LAUNCH_MARK.test(launchId)) continue;
    launchIds.add(launchId);
  }
  return [...launchIds];
}

/** 个案上下文工件（导出供派发适配器复用）：镜像 knowledgeBindingArtifact 的封闭形状，
 *  只含标识与来源指针，绝无个案正文。patch 的 target 固定为 worker profile 中真实存在的
 *  `ec-platform-knowledge` bundle（与知识绑定同一 patch 目标）。 */
export function reviewCaseArtifact(
  caseRef: ReviewCaseRef,
  generatedAt: string,
): { file: ReviewCaseContextFile; patchYaml: string } {
  const file: ReviewCaseContextFile = {
    schemaVersion: 1,
    caseId: caseRef.caseId,
    pluginId: caseRef.pluginId,
    orgId: caseRef.orgId,
    ...(caseRef.region !== undefined ? { region: caseRef.region } : {}),
    ...(caseRef.projectId !== undefined ? { projectId: caseRef.projectId } : {}),
    ...(caseRef.sourceEvent !== undefined ? { sourceEvent: caseRef.sourceEvent } : {}),
    generatedAt,
  };
  const patchYaml = `- id: ${KNOWLEDGE_BUNDLE_ID}\n  config:\n    reviewTools: true\n`;
  return { file, patchYaml };
}
