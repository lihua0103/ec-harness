/** 系统 AI 知识库经验自动沉淀任务编排（控制面，knowledge.curate）。
 *
 *  学习个案开启（PENDING）后自动派发独立 curation 运行：worker 侧 `ec-platform-knowledge`
 *  bundle 拿到 per-run patch（reviewTools=true）后注册 knowledge-engineer 技能，凭
 *  clinicalRoleSelection 拿到 platform.knowledge-engineer 角色指引，把个案提炼成候选
 *  （capture_safe + sourceCaseId；平台自动验收激活）或如实记处置结局。本模块只做编排——
 *  轮询/去重/重试退避/死信/组织预算/递归护栏——全部经注入端口，不直接触碰知识服务与执行器。
 *
 *  与 learning/review-job.ts 同构但独立封闭合同：
 *  - 派发标记 `kcurate:<caseId>:<attempt>`，上下文文件 `kcurate-case-<caseId>.json`；
 *  - 去重键 = caseId（重启经 restoreLaunches 按派发标记重建，在飞与失败尝试一并回灌并恢复
 *    已用掉的最高 attempt——重试键不与既有 Run 幂等键相撞，失败尝试按现状预查/重试/死信推进）；
 *  - 递归护栏：curation 运行自身失败会经投影开出新个案（run.failed），按派发适配器回报的
 *    runId 识别「来源就是 curation 运行」的个案并跳过，绝不自我续派；
 *  - 组织预算、指数退避重试、超限死信、默认关闭语义与 review-job 逐项一致。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logger, metrics } from '../observability.js';
import { PlatformError } from '../registry.js';
import { KNOWLEDGE_BUNDLE_ID } from '../knowledge-binding.js';
import type { RunState } from '@ec-clinical/platform-runtime';
import type { RunRecord } from '../store.js';

/** 重试/死信日志的错误码字段：有码记码，无码记 UNCODED（异常正文可能只是标识符，见 dead_letter 诊断）。 */
const errorCodeOf = (error: unknown): string => (error instanceof PlatformError ? error.code : 'UNCODED');

/** curation 个案的封闭引用：只含标识与来源指针，无正文（KA 纪律：正文不进控制面通道）。 */
import {
  createJobProgressSession,
  progressOwnerOf,
  startLeaseKeepalive,
  type SchedulerProgressBridge,
} from '../scheduling/progress-dispatch.js';

export interface CurationCaseRef {
  caseId: string;
  pluginId: string;
  /** '' = 未声明租户（本地部署），预算键照常成立。 */
  orgId: string;
  region?: string;
  projectId?: string;
  sourceEvent?: { eventId: string; kind: string; runId: string };
}

/** 个案上下文工件：镜像 KnowledgeBindingFile / ReviewCaseContextFile 的封闭形状——只含标识与来源指针。 */
export interface CurationCaseContextFile {
  schemaVersion: 1;
  caseId: string;
  pluginId: string;
  orgId: string;
  region?: string;
  projectId?: string;
  sourceEvent?: { eventId: string; kind: string; runId: string };
  generatedAt: string;
}

/** 交给派发适配器的一次 curation 派发请求：patch 只带 reviewTools=true；上下文文件由适配器
 *  落盘并把 contextPath 写进运行记录（路径不进 bundle 配置——键封闭）。 */
export interface CurationDispatchRequest {
  /** 约定 `kcurate:<caseId>:<attempt>`：启动重建与递归识别都按该前缀/形状解析。 */
  launchId: string;
  case: CurationCaseRef;
  patchYaml: string;
  contextPath: string;
  contextFile: CurationCaseContextFile;
}

export interface CurationDispatchHandle {
  /** 派发适配器实际创建的运行标识（存在时用于递归护栏识别）。 */
  runId?: string;
  /** curation 运行的结局；缺席表示适配器不追踪结局（预算占用按在飞保守计）。 */
  outcome?: Promise<{ ok: boolean }>;
}

export type KnowledgeCurationDispatchPort = (request: CurationDispatchRequest) => Promise<CurationDispatchHandle>;

/** 学习个案读取端口：bootstrap 侧绑定部署租户 scope 与服务主体后注入（镜像
 *  KnowledgeAccess.learningCases 的 PENDING 子集）；测试注入合成替身。 */
export interface KnowledgeCurationCaseSource {
  pendingCases(limit: number): Promise<CurationCaseRef[]>;
}

export interface KnowledgeCurationJobConfig {
  enabled: boolean;
  /** 同一个案的最大派发尝试次数（含首次）；超限转死信。缺省 3。 */
  maxAttemptsPerCase?: number;
  /** 同 org 在飞 curation 运行上限；达到即暂存不派发。缺省 2。 */
  maxConcurrentPerOrg?: number;
  /** 派发失败重试的指数退避基值（ms）：第 n 次失败后等 retryBaseMs * 2^(n-1)。缺省 2000。 */
  retryBaseMs?: number;
  /** 每拍拉取的 PENDING 个案上限。缺省 10。 */
  pollLimit?: number;
  /** 个案上下文 JSON 的落盘目录；缺省不落盘，适配器自定持久化位置。 */
  contextDirectory?: string;
  /** A01-K-REC：未关联恢复项每拍最多重查数；缺省 5。 */
  restoreRelinkLimitPerPoll?: number;
  /** A01-K-REC：未关联恢复项重查最小间隔（ms）；缺省 2000。 */
  restoreRelinkIntervalMs?: number;
}

export interface KnowledgeCurationJob {
  /** 个案开启入口（capture sink 接线点）；同步返回派发计数，派发内部失败走重试不外抛。 */
  handleCaseOpened(caseRef: CurationCaseRef): Promise<{ dispatched: number }>;
  /** 轮询入口：拉取 PENDING 个案 + 泵到期重试与预算暂存个案。 */
  poll(): Promise<{ scanned: number; dispatched: number }>;
  /** 启动重建：按既有派发标记（`kcurate:<caseId>:<attempt>`）恢复去重 registry，
   *  防止重启后对在飞个案重复派发。标记形状不符的条目跳过（如实不猜）。 */
  restoreLaunches(launchIds: readonly string[]): void;
  /** 观测计数（死信/去重/递归拦截等），供诊断与测试断言。 */
  stats(): Readonly<Record<string, number>>;
}

const DEFAULTS = { maxAttemptsPerCase: 3, maxConcurrentPerOrg: 2, retryBaseMs: 2000, pollLimit: 10, restoreRelinkLimitPerPoll: 5, restoreRelinkIntervalMs: 2000 } as const;

/** 知识端个案状态本地镜像（保守字符串：新状态只需非 PENDING 即视为已被 worker 处理）。 */
export type CurationCaseStatus = 'PENDING' | 'NO_REUSABLE' | 'PROPOSED' | 'CONFLICT' | (string & {});

/** 个案已被 worker 处理（离开 PENDING）的判定：任何非 PENDING 且非空状态。 */
export const isCurationCaseSettled = (status: string | undefined): boolean =>
  typeof status === 'string' && status.trim() !== '' && status !== 'PENDING';

/** curation 派发标记前缀：递归识别与启动重建共用同一形状。 */
export const CURATION_LAUNCH_PREFIX = 'kcurate';

/** 派发标记形状：`kcurate:<caseId>:<attempt>`（执行端识别、启动重建与场景判定同源）。 */
export const CURATION_LAUNCH_MARK = /^kcurate:[^:]+:\d+$/;

/** C-07：个案 id 白名单——仅文件名安全字符 `[A-Za-z0-9._-]` 且不含 `..`（fail-closed）。
 *  上下文文件名按 `kcurate-case-<caseId>.json` 拼接，含路径分隔符或 `..` 的 id 可能把上下文
 *  文件写出 contextDirectory 之外；先验形状再落盘，非法 id 直接死信、绝不派发。 */
export const isValidCurationCaseId = (caseId: string): boolean =>
  /^[A-Za-z0-9._-]+$/.test(caseId) && !caseId.includes('..');

/** 启动重建回查结果（restoredRun 端口返回值）：权威 runId + 从 Run input 还原的个案引用。 */
export interface CurationRestoredRun {
  runId: string;
  caseRef?: CurationCaseRef;
}

type CaseState = 'queued' | 'inflight' | 'watching' | 'unlinked' | 'retrying' | 'done' | 'failed' | 'dead';

interface CaseEntry {
  case: CurationCaseRef;
  attempt: number;
  nextAttemptAt: number;
  state: CaseState;
  runId?: string;
  /** A01-K-REC：caseRef 是否来自恢复端口且与 caseId 匹配（占位引用不得构造新派发）。 */
  caseRefRestored?: boolean;
  /** A01-K-REC：unlinked 状态下一次允许重查恢复端口的时间点。 */
  relinkNextAt?: number;
}

export function createKnowledgeCurationJob(ports: {
  access: KnowledgeCurationCaseSource;
  dispatchRun: KnowledgeCurationDispatchPort;
  runState?: (runId: string) => RunState | undefined;
  caseStatus?: (caseId: string, caseRef: CurationCaseRef) => Promise<CurationCaseStatus | undefined>;
  restoredRun?: (launchId: string) => CurationRestoredRun | undefined;
  /** EL-06 M2：SCHEDULER_PROGRESS_V2 启用时注入的 PG 持久租约/进展账端口（PgSchedulerProgressStore
   *  + scope）；缺省时开关开启在派发点显式阻断（SCHEDULER_PROGRESS_NOT_WIRED），关闭时旧路径不变。 */
  schedulerProgress?: SchedulerProgressBridge;
  now?: () => number;
  config: KnowledgeCurationJobConfig;
}): KnowledgeCurationJob {
  const config = {
    ...DEFAULTS,
    ...ports.config,
  };
  const now = ports.now ?? Date.now;
  const registry = new Map<string, CaseEntry>();
  /** curation 运行 runId → 个案 id：递归护栏按它识别「来源就是 curation 运行」的新个案。 */
  const curationRunSources = new Map<string, string>();
  const inflightByOrg = new Map<string, number>();
  const counters: Record<string, number> = {};
  /** C-09：在飞的 poll 拍（串行互斥）——handleCaseOpened 与 poll 并发、poll 自身重入时复用同一结果。 */
  let pollInFlight: Promise<{ scanned: number; dispatched: number }> | undefined;
  const bump = (name: string, by = 1) => {
    counters[name] = (counters[name] ?? 0) + by;
    metrics.counter('platform_knowledge_curation_job', { kind: name }, by);
  };

  const contextPathOf = (caseId: string): string =>
    config.contextDirectory === undefined ? '' : join(config.contextDirectory, `kcurate-case-${caseId}.json`);

  const tryDispatch = async (caseId: string): Promise<number> => {
    const entry = registry.get(caseId);
    if (!entry || (entry.state !== 'queued' && entry.state !== 'retrying')) return 0;
    if (!isValidCurationCaseId(caseId)) {
      // C-07：路径不安全的个案 id 直接死信（fail-closed），绝不落盘或派发。
      entry.state = 'dead';
      bump('case_id_rejected');
      logger.error('knowledge_curation.case_id_rejected', { caseId });
      return 0;
    }
    if (entry.nextAttemptAt > now()) return 0;
    const inflight = inflightByOrg.get(entry.case.orgId) ?? 0;
    if (inflight >= config.maxConcurrentPerOrg) {
      bump('budget_deferred');
      return 0;
    }
    entry.attempt += 1;
    // C-09：在任何 await 之前同步占用状态与组织预算——handleCaseOpened（事件投递）与 poll()
    // 并发时，后到者看到 inflight 即跳过，不再重复派发同一 caseId 或突破 maxConcurrentPerOrg；
    // 派发失败在 catch 里回滚占用。
    entry.state = 'inflight';
    inflightByOrg.set(entry.case.orgId, inflight + 1);
    const launchId = `${CURATION_LAUNCH_PREFIX}:${caseId}:${entry.attempt}`;
    const { file: contextFile, patchYaml } = curationCaseArtifact(entry.case, new Date(now()).toISOString());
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
        owner: progressOwnerOf('curation', launchId),
      });
      let handle: CurationDispatchHandle;
      try {
        handle = await ports.dispatchRun({ launchId, case: entry.case, patchYaml, contextPath, contextFile });
      } catch (dispatchError) {
        try {
          progress.fail(dispatchError instanceof Error && 'code' in dispatchError
            ? String((dispatchError as { code?: unknown }).code)
            : 'CURATION_DISPATCH_FAILED');
        } catch {
          // 账本失败不掩盖原派发异常（原异常继续上抛由外层 catch 回滚占用）。
        }
        throw dispatchError;
      }
      // EL-06 M4：领取≠完成——带 runId 的 Run 只是入队（不代表贡献），不在派发时写成功；
      // 真实结算在终态回调 settle 里（run 结局 ok 或个案已处置完才计 1 贡献；失败只记终态
      // FAILED，由本 job 既有退避续派，不在账本重复调度，不双发）。
      bump('dispatched');
      if (handle.runId !== undefined && handle.runId !== '') {
        curationRunSources.set(handle.runId, caseId);
      }
      // EL-06 M4：终态回调才结算账本——ok（或个案已处置完）才计 1 贡献成功；失败只记终态
      // FAILED（abandon：不调度重试/死信，避免与本 job 既有退避双发）。
      let stopKeepalive: (() => void) | undefined;
      const settleProgress = (ok: boolean): void => {
        try {
          if (ok) progress.succeed(1);
          else progress.abandon('RUN_OUTCOME_FAILED');
        } catch (error) {
          logger.warn('knowledge_curation.progress_settle_failed', {
            caseId,
            error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
          });
        }
      };
      const settle = async (ok: boolean): Promise<void> => {
        if (entry.state !== 'inflight') return;
        stopKeepalive?.();
        inflightByOrg.set(entry.case.orgId, Math.max((inflightByOrg.get(entry.case.orgId) ?? 1) - 1, 0));
        bump(ok ? 'completed' : 'run_failed');
        if (ok) {
          entry.state = 'done';
          settleProgress(true);
          return;
        }
        // run 终态失败也先核对个案现状（与 settleRestored 同口径）：run 可能因收尾守卫（如
        // subject-data-guard）被判 FAILED，但 worker 已把个案处置完（PROPOSED/NO_REUSABLE 等
        // 离开 PENDING）——按 done 收口，不再退避重放已完成的个案；探查失败/仍 PENDING 才走
        // 既有退避/上限。
        if (ports.caseStatus !== undefined) {
          let status: CurationCaseStatus | undefined;
          try {
            status = await ports.caseStatus(caseId, entry.case);
          } catch (error) {
            bump('outcome_case_probe_failed');
            logger.warn('knowledge_curation.outcome_case_probe_failed', {
              caseId,
              reason: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
            });
          }
          if (isCurationCaseSettled(status)) {
            entry.state = 'done';
            settleProgress(true);
            bump('outcome_case_settled');
            logger.info('knowledge_curation.outcome_case_settled', { caseId, status });
            return;
          }
        }
        // 结局失败与 restore 路径对齐：转既有退避/上限推进，绝不滞留 'failed'——pollOnce 只泵
        // queued/retrying/watching，'failed' 占位在长驻进程里既不重试也不死信，个案会永久滞留。
        // 重试键 = attempt+1 新键，不与本次失败 Run 的幂等键相撞；递归护栏照常挡投影新个案。
        if (entry.attempt >= config.maxAttemptsPerCase) {
          entry.state = 'dead';
          bump('dead_lettered');
          logger.warn('knowledge_curation.outcome_dead_letter', {
            caseId,
            launchId: `${CURATION_LAUNCH_PREFIX}:${caseId}:${entry.attempt}`,
            attempts: entry.attempt,
            code: 'RUN_OUTCOME_FAILED',
          });
        } else {
          entry.state = 'retrying';
          entry.nextAttemptAt = now() + config.retryBaseMs * 2 ** (entry.attempt - 1);
          bump('retry_scheduled');
          logger.warn('knowledge_curation.retry_scheduled', {
            caseId,
            launchId: `${CURATION_LAUNCH_PREFIX}:${caseId}:${entry.attempt}`,
            attempt: entry.attempt,
            code: 'RUN_OUTCOME_FAILED',
            nextAttemptAt: new Date(entry.nextAttemptAt).toISOString(),
          });
        }
        settleProgress(false);
      };
      if (handle.outcome !== undefined) {
        // 异步等待真实终态期间仅续租保活（心跳不推进进展）；settle 首行即停止保活。
        stopKeepalive = startLeaseKeepalive(progress, ports.schedulerProgress?.leaseTtlMs);
        handle.outcome
          .then((result) => settle(result?.ok === true), () => settle(false))
          .catch((error) => logger.warn('knowledge_curation.settle_failed', {
            caseId,
            error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
          }));
      } else {
        bump('outcome_untracked');
      }
      return 1;
    } catch (error) {
      // C-09：派发未成，先回滚预算占用，再进入退避/死信（状态由下方覆盖）。
      inflightByOrg.set(entry.case.orgId, Math.max((inflightByOrg.get(entry.case.orgId) ?? 1) - 1, 0));
      if (entry.attempt >= config.maxAttemptsPerCase) {
        entry.state = 'dead';
        bump('dead_lettered');
        logger.error('knowledge_curation.dead_letter', {
          caseId,
          launchId,
          attempts: entry.attempt,
          code: errorCodeOf(error),
          error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
        });
      } else {
        entry.state = 'retrying';
        entry.nextAttemptAt = now() + config.retryBaseMs * 2 ** (entry.attempt - 1);
        bump('retry_scheduled');
        logger.warn('knowledge_curation.retry_scheduled', {
          caseId,
          launchId,
          attempt: entry.attempt,
          code: errorCodeOf(error),
          nextAttemptAt: new Date(entry.nextAttemptAt).toISOString(),
        });
      }
      return 0;
    }
  };

  /** 去重 + 递归护栏 + 入队；返回本次真正发起的派发数。 */
  const admit = async (caseRef: CurationCaseRef): Promise<number> => {
    const sourceRunId = caseRef.sourceEvent?.runId;
    if (sourceRunId !== undefined && curationRunSources.has(sourceRunId)) {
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

  /** 恢复占位失败/未确认的统一推进：按既有 attempt 上限与指数退避转 retrying 或死信。
   *  重试键 = attempt+1（restoreLaunches 已恢复最大 attempt），不与既有 Run 幂等键相撞；
   *  绝不置 'failed' 滞留——pollOnce 不泵 'failed'，滞留即该案在长驻进程里永不推进。 */
  const resumeRestored = (entry: CaseEntry, caseId: string, runId: string, state: string): void => {
    if (entry.caseRefRestored !== true) {
      // A01-K-REC：无可用 caseRef 不得构造新派发——保留旧 attempt 转可观察等待。
      entry.state = 'unlinked';
      entry.runId = undefined;
      entry.relinkNextAt = now() + config.restoreRelinkIntervalMs;
      bump('restore_case_ref_missing');
      logger.warn('knowledge_curation.restore_case_ref_missing', {
        caseId, runId, state, attempts: entry.attempt,
      });
      return;
    }
    if (entry.attempt >= config.maxAttemptsPerCase) {
      entry.state = 'dead';
      bump('restore_dead_lettered');
      logger.warn('knowledge_curation.restore_dead_letter', { caseId, runId, state, attempts: entry.attempt });
    } else {
      entry.state = 'retrying';
      entry.nextAttemptAt = now() + config.retryBaseMs * 2 ** (entry.attempt - 1);
      bump('restore_retry_scheduled');
      logger.warn('knowledge_curation.restore_retry_scheduled', {
        caseId,
        runId,
        state,
        attempt: entry.attempt,
        nextAttemptAt: new Date(entry.nextAttemptAt).toISOString(),
      });
    }
  };

  /** 重建占位的权威结算（poll 拍内）：SUCCEEDED 须经 caseStatus 确认个案已离开 PENDING
   *  才 done；FAILED/CANCELLED 沿既有 attempt 上限与指数退避重试；在飞/UNKNOWN 保守等待。 */
  const settleRestored = async (caseId: string): Promise<void> => {
    const entry = registry.get(caseId);
    if (!entry || entry.state !== 'watching' || entry.runId === undefined) return;
    let state: RunState | undefined;
    try {
      state = ports.runState?.(entry.runId);
    } catch {
      bump('restore_probe_failed');
      logger.warn('knowledge_curation.restore_probe_failed', { caseId, runId: entry.runId });
      return;
    }
    if (state === undefined) return;
    if (state === 'SUCCEEDED') {
      let status: CurationCaseStatus | undefined;
      let probeError: string | undefined;
      try {
        status = ports.caseStatus === undefined ? undefined : await ports.caseStatus(caseId, entry.case);
      } catch (error) {
        probeError = error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN';
      }
      if (isCurationCaseSettled(status)) {
        entry.state = 'done';
        bump('restore_completed');
        logger.info('knowledge_curation.restore_settled', { caseId, runId: entry.runId, status });
        return;
      }
      // 未确认（个案仍 PENDING / 查无 / 探查失败）：与 FAILED 分支同口径转退避/上限——
      // 重试键 attempt+1 新键，不与本次 SUCCEEDED Run 的幂等键相撞，绝不滞留 'failed'。
      bump('restore_unconfirmed');
      logger.warn('knowledge_curation.restore_case_unconfirmed',
        probeError !== undefined
          ? { caseId, runId: entry.runId, reason: probeError }
          : { caseId, runId: entry.runId, status: status ?? 'NOT_FOUND' });
      resumeRestored(entry, caseId, entry.runId, state);
      return;
    }
    if (state === 'FAILED' || state === 'CANCELLED') {
      // 恢复的失败尝试先核对个案现状：已被 worker 处置（离开 PENDING）就按已结算收口，不再重派
      // 一个已经有人管的案子。探查失败/仍 PENDING 才进入既有重试或死信。
      if (ports.caseStatus !== undefined) {
        let status: CurationCaseStatus | undefined;
        try {
          status = await ports.caseStatus(caseId, entry.case);
        } catch (error) {
          bump('restore_case_probe_failed');
          logger.warn('knowledge_curation.restore_case_probe_failed', {
            caseId,
            runId: entry.runId,
            reason: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
          });
        }
        if (isCurationCaseSettled(status)) {
          entry.state = 'done';
          bump('restore_case_settled');
          logger.info('knowledge_curation.restore_case_settled', { caseId, runId: entry.runId, status });
          return;
        }
      }
      resumeRestored(entry, caseId, entry.runId, state);
      return;
    }
    // QUEUED/STARTING/RUNNING/UNKNOWN：在飞或证据缺失——保守等待，绝不重派。
  };

  /** A01-K-REC：未关联恢复项的限频重查（poll 拍内）。按该案恢复的最高 attempt 的 launchId
   *  重问恢复端口；迟到关联补齐 runId 与匹配 caseRef、登记递归来源映射，再交现有
   *  settleRestored 按真实终态推进；仍不可关联则保持 unlinked 可观察等待，绝不派发。 */
  const relinkRestored = (caseId: string): boolean => {
    const entry = registry.get(caseId);
    if (!entry || entry.state !== 'unlinked') return false;
    entry.relinkNextAt = now() + config.restoreRelinkIntervalMs;
    const launchId = `${CURATION_LAUNCH_PREFIX}:${caseId}:${entry.attempt}`;
    let restored: CurationRestoredRun | undefined;
    let reason: string | undefined;
    try {
      restored = ports.restoredRun?.(launchId);
      if (ports.restoredRun === undefined) reason = 'PORT_MISSING';
      else if (restored === undefined) reason = 'LOOKUP_EMPTY';
      else if (typeof restored.runId !== 'string' || restored.runId === '') reason = 'RUN_ID_EMPTY';
      else if (ports.runState === undefined) reason = 'RUN_STATE_PORT_MISSING';
      else if (!(restored.caseRef !== undefined && restored.caseRef.caseId === caseId)) reason = 'CASE_REF_MISSING';
    } catch (error) {
      bump('restore_relink_failed');
      logger.warn('knowledge_curation.restore_relink_failed', {
        caseId, launchId, attempt: entry.attempt, reason: 'LOOKUP_THREW', code: errorCodeOf(error),
      });
      return false;
    }
    const ref = restored?.caseRef;
    if (ref !== undefined && ref.caseId === caseId) {
      entry.case = ref;
      entry.caseRefRestored = true;
    }
    if (reason !== undefined) {
      bump('restore_relink_pending');
      logger.warn('knowledge_curation.restore_relink_pending', {
        caseId, launchId, attempt: entry.attempt, reason,
      });
      return false;
    }
    const runId = restored?.runId as string;
    entry.runId = runId;
    entry.state = 'watching';
    curationRunSources.set(runId, caseId);
    bump('restore_relinked');
    logger.info('knowledge_curation.restore_relinked', {
      caseId, launchId, runId, attempt: entry.attempt,
    });
    return true;
  };

  /** poll 拍内逻辑（C-09 串行互斥的执行体）：先泵既有队列（结算/重试/预算暂存），再拉新个案。 */
  const pollOnce = async (): Promise<{ scanned: number; dispatched: number }> => {
    if (!config.enabled) {
      bump('skipped_disabled');
      return { scanned: 0, dispatched: 0 };
    }
    let dispatched = 0;
    let relinkBudget = config.restoreRelinkLimitPerPoll;
    for (const [caseId, entry] of registry) {
      if (entry.state === 'watching') {
        await settleRestored(caseId);
      } else if (entry.state === 'unlinked') {
        if ((entry.relinkNextAt ?? 0) > now()) {
          bump('restore_relink_throttled');
          logger.info('knowledge_curation.restore_relink_throttled', {
            caseId, attempt: entry.attempt, reason: 'INTERVAL_NOT_ELAPSED',
          });
        } else if (relinkBudget <= 0) {
          bump('restore_relink_deferred');
          logger.info('knowledge_curation.restore_relink_deferred', {
            caseId, attempt: entry.attempt, reason: 'PER_POLL_LIMIT',
          });
        } else {
          relinkBudget -= 1;
          if (relinkRestored(caseId)) await settleRestored(caseId);
        }
      } else if (entry.state === 'queued' || entry.state === 'retrying') {
        dispatched += await tryDispatch(caseId);
      }
    }
    let scanned = 0;
    let pending: CurationCaseRef[];
    try {
      pending = await ports.access.pendingCases(config.pollLimit);
    } catch (error) {
      bump('poll_failed');
      logger.warn('knowledge_curation.poll_failed', {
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
      // 同 caseId 先聚合取最大 attempt：runList 分页顺序不定，恢复账本必须以该案已用掉的最高
      // 尝试为准，否则重试键（attempt+1 起）可能与更高次尝试的既有 Run 幂等键相撞。
      const attemptsByCase = new Map<string, number>();
      for (const launchId of launchIds) {
        const mark = /^kcurate:([^:]+):(\d+)$/.exec(launchId);
        if (!mark) continue;
        const [, caseId, attempt] = mark;
        const value = Number(attempt);
        const prior = attemptsByCase.get(caseId);
        if (prior === undefined || value > prior) attemptsByCase.set(caseId, value);
      }
      for (const [caseId, attempt] of attemptsByCase) {
        if (registry.has(caseId)) continue;
        const launchId = `${CURATION_LAUNCH_PREFIX}:${caseId}:${attempt}`;
        // A01-K-REC：恢复查询同步执行，单项端口缺失/抛错/空值不得中止整批恢复或吞错；
        // 未关联项进入可观察的安全等待（unlinked），每拍限频重查，绝不置不可泵的 'failed'。
        let restored: CurationRestoredRun | undefined;
        let reason: string | undefined;
        try {
          restored = ports.restoredRun?.(launchId);
          if (ports.restoredRun === undefined) reason = 'PORT_MISSING';
          else if (restored === undefined) reason = 'LOOKUP_EMPTY';
          else if (typeof restored.runId !== 'string' || restored.runId === '') reason = 'RUN_ID_EMPTY';
          else if (ports.runState === undefined) reason = 'RUN_STATE_PORT_MISSING';
          else if (!(restored.caseRef !== undefined && restored.caseRef.caseId === caseId)) reason = 'CASE_REF_MISSING';
        } catch (error) {
          reason = 'LOOKUP_THREW';
          logger.warn('knowledge_curation.restore_lookup_failed', {
            caseId, launchId, attempt, reason, code: errorCodeOf(error),
          });
        }
        const runId = restored?.runId;
        const ref = restored?.caseRef;
        const caseRefRestored = ref !== undefined && ref.caseId === caseId;
        const watchable = reason === undefined;
        registry.set(caseId, {
          case: caseRefRestored ? (ref as CurationCaseRef) : { caseId, pluginId: '', orgId: '' },
          attempt,
          nextAttemptAt: 0,
          state: watchable ? 'watching' : 'unlinked',
          caseRefRestored,
          relinkNextAt: 0,
          ...(watchable ? { runId } : {}),
        });
        if (watchable) {
          curationRunSources.set(runId as string, caseId);
          bump('restored');
        } else {
          bump('restored');
          bump('restore_unlinked');
          logger.warn('knowledge_curation.restore_unlinked', {
            caseId, launchId, attempt, reason: reason ?? 'UNKNOWN',
          });
        }
      }
    },
    stats: () => {
      let restoreBacklog = 0;
      for (const entry of registry.values()) {
        if (entry.state === 'watching' || entry.state === 'unlinked') restoreBacklog += 1;
      }
      return { ...counters, restore_backlog: restoreBacklog };
    },
  };
}

/** 启动重建候选的 Run 状态集合：在飞（QUEUED/STARTING/RUNNING/UNKNOWN）+ 终态失败
 *  （FAILED/CANCELLED）。失败尝试一并回灌，attempt 账本才跨重启成立：重启后从既有派发标记
 *  恢复该案已用掉的最高 attempt，重试沿用不碰撞的新键、上限到点直接死信——否则 attempt 从 1
 *  重来会撞既有失败 Run 的幂等键（RUN_IDEMPOTENCY_CONFLICT，每次重启循环重撞）。SUCCEEDED
 *  不回灌：成功个案按既有口径由知识端确认，个案仍 PENDING 的未确认成功允许重派新尝试。 */
const CURATION_RESTORE_STATES = new Set<RunState>(['QUEUED', 'STARTING', 'RUNNING', 'UNKNOWN', 'FAILED', 'CANCELLED']);

/** 启动重建候选提取（纯函数）：只认本编排派出的 curation Run（input.kind='knowledge-curation'），
 *  状态在 CURATION_RESTORE_STATES 内（在飞 + 终态失败；SUCCEEDED 不回灌）。launchId 优先取
 *  input.launchId，否则回落 run.snapshot.launchId；形状不符跳过。 */
export function curationLaunchIdsOf(runs: readonly RunRecord[]): string[] {
  const launchIds = new Set<string>();
  for (const run of runs) {
    if (!CURATION_RESTORE_STATES.has(run.snapshot.state)) continue;
    const input = run.input as { kind?: unknown; launchId?: unknown } | undefined;
    if (input?.kind !== 'knowledge-curation') continue;
    const launchId = typeof input.launchId === 'string' && input.launchId !== ''
      ? input.launchId
      : run.snapshot.launchId;
    if (launchId === undefined || !CURATION_LAUNCH_MARK.test(launchId)) continue;
    launchIds.add(launchId);
  }
  return [...launchIds];
}

/** 个案上下文工件（导出供派发适配器复用）：只含标识与来源指针，绝无个案正文。
 *  patch 的 target 固定为 worker profile 中真实存在的 `ec-platform-knowledge` bundle。 */
export function curationCaseArtifact(
  caseRef: CurationCaseRef,
  generatedAt: string,
): { file: CurationCaseContextFile; patchYaml: string } {
  const file: CurationCaseContextFile = {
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
