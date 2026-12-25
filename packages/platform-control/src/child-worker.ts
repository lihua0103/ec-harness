/** Child-process worker executor.
 *
 *  The in-process executor keeps the SDK harness inside the control process, so an OS cannot prove
 *  or stop a separate process tree. This executor launches the same SDK harness in a dedicated
 *  Node child process and speaks a small NDJSON protocol over stdio:
 *
 *    child → parent  {"type":"notification","notification":{method,params}}
 *                    {"type":"question","request":{requestId,sessionId,questions}}
 *                    {"type":"result","result":{sessionId,finalResponse,finishReason,events}}
 *                    {"type":"error","error":"..."}
 *    parent → child  {"type":"answer","requestId":"...","result":{answers:[...]}}
 *                    {"type":"answer","requestId":"...","result":{"cancelled":true}}
 *                    {"type":"cancel"}
 *
 *  The parent records the real PID + instance identity on the launch attempt, and a cancel or
 *  timeout requests tree termination (taskkill /T on Windows, process group on POSIX).
 *  Parent close is not complete-domain teardown; missing supervisor proof stays unknown.
 *
 *  D15 SCOPE (NOT_RUN): this file wires the synthetic slice of per-Run identity/authorization,
 *  short-lived credential injection and process-tree residue detection. It does NOT provide real OS
 *  isolation. Windows dedicated execution-account + NTFS ACL, Job Object limits, and firewall/
 *  egress control are all NOT_RUN (target environment belongs to S4/IT). A junction/symlink and a
 *  separate Node child process are path/supervision constructs, not a sandbox — never claim these
 *  runs are "isolated" on that basis. Real STS/model-gateway short-lived tokens are also NOT_RUN;
 *  the credential source here is a synthetic injection point for tests.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExecutionPlan } from '@ec-clinical/platform-runtime';
import { extractClinicalRoleJudgments } from '@ec-clinical/platform-knowledge';
import type { InputCommit, RunRecord } from './store.js';
import { PlatformError, WorkerNotStartedError, asWorkerNotStartedRefusal, isWorkerLaunchUncertain } from './registry.js';
import { logger } from './observability.js';
import { schedulerProgressV2Enabled } from './scheduling/progress-lease.js';
import { progressOwnerOf } from './scheduling/progress-dispatch.js';
import {
  childProgressHeartbeatMs,
  createChildProgressLifecycle,
  type ChildProgressLifecycle,
} from './scheduling/progress-child.js';
import { verifyInstalledArtifacts } from './artifact-verify.js';
import { knowledgeBindingArtifact } from './knowledge-binding.js';
import { isKnowledgeReviewRun, KNOWLEDGE_REVIEW_PATCH_FILE, KNOWLEDGE_REVIEW_PATCH_YAML } from './scenarios/knowledge-review.js';
import {
  isKnowledgeCurationRun,
  KNOWLEDGE_CURATION_PATCH_FILE,
  KNOWLEDGE_CURATION_PATCH_YAML,
} from './scenarios/knowledge-curation.js';
import {
  DOMAIN_CONTROL_FILE,
  PosixProcessGroupSupervisor,
  WindowsJobSupervisor,
  type DomainLaunch,
  type DomainProof,
  type ExecutionDomainConfig,
} from './execution-domain.js';
import type {
  RunActivity,
  RunExecutor,
  RunLaunch,
  RunOutcome,
  UserQuestionRequest,
  UserQuestionResult,
} from './service.js';
import type { ModelConfigSnapshot } from './models.js';
import { workerModelSnapshot } from './model-use-policy.js';
import { executionDirectoryOf, outputDirectoryOf } from './projects.js';
import {
  assertWorkerReleaseEnvelope,
  createChildReleaseBinding,
  loadWorkerGuidanceEvidence,
  promptWasConsumed,
  WorkerLaunchGuard,
  observeWithin,
  readWorkerManifest,
  sessionActivities,
  workerPrompt,
  type ExitEvidenceStore,
  type WorkerConfig,
  type WorkerNotification,
} from './worker.js';

/** D15: short-lived per-Run credentials. Values enter the child ONLY through the environment
 *  allowlist — never the job file, logs, result manifest or release envelope. A real STS/model-
 *  gateway short-lived-token exchange is NOT_RUN; the trusted supervisor supplies this source
 *  (never deployment.json), so secrets and logic cannot be smuggled in through configuration data. */
export type RunCredentials = Record<string, string>;
export interface RunCredentialLease {
  values: RunCredentials;
  /** Epoch ms when this lease expires; an already-expired lease is refused before spawn. */
  expiresAt?: number;
}
export interface RunCredentialRequest {
  runId: string;
  launchId: string;
  model?: ModelConfigSnapshot | null;
}
export interface RunCredentialSource {
  resolve(request: RunCredentialRequest): RunCredentialLease | Promise<RunCredentialLease>;
}

/** D15: pre-dispatch process-tree residue probe. A managed deployment wires an OS-level probe
 *  (Windows process enumeration / Job Object accounting); that real OS observation is NOT_RUN. The
 *  synthetic slice falls back to this executor's own live launches for the run. */
export interface ProcessResidualReport {
  /** True when a previous launch for this run is (or may be) still alive. */
  active: boolean;
  /** Identity of the leftover launch, when the probe knows it. */
  launchId?: string;
  /** PIDs of the leftover processes, when the probe knows them. */
  pids?: number[];
}
export type ProcessResidualProbe = (runId: string) => ProcessResidualReport | Promise<ProcessResidualReport>;

export interface ChildWorkerConfig extends WorkerConfig {
  /** Runner script; defaults to the packaged `scripts/worker-runner.mjs`. */
  runnerPath?: string;
  /** Grace period between tree termination attempts. */
  killTimeoutMs?: number;
  /** Explicit development-double marker. A managed child-process entrance refuses to start
   *  without a complete `pluginArtifactPaths` declaration for the plan; only an in-repo test or
   *  synthetic harness may set this flag, and `validateConfig` never accepts it from deployment
   *  data, so a deployment cannot smuggle the opt-out into the managed release chain. A development
   *  double must NOT enter a managed release/放行: it is a synthetic stand-in only. */
  developmentDouble?: boolean;
  /** D15: per-Run short-lived credential injection point (env-only, allowlist-gated). */
  credentialSource?: RunCredentialSource;
  /** D15: pre-dispatch residue probe; defaults to this executor's live launches for the run. */
  residualProbe?: ProcessResidualProbe;
  /** Trusted supervisor evidence for the complete launch domain, established before spawn.
   * PID alone, parent close and an empty local map are NOT sufficient. Not deployment JSON.
   * Missing, mismatched, rejected or timed-out evidence never proves teardown. */
  verifyTreeStopped?: (identity: { runId: string; launchId: string; pid: number }) =>
    { launchId: string; stopped: boolean } | Promise<{ launchId: string; stopped: boolean }>;
  /** D15/R2: OS execution-domain supervision for the child tree. When declared, a Windows Job
   *  Object supervisor is bound BEFORE the runner starts and its drained accounting is the only
   *  accepted proof that the complete domain stopped. A missing helper, an unconfirmed start or
   *  missing accounting fails closed (UNKNOWN); it never falls back to "assume it stopped". */
  executionDomain?: ExecutionDomainConfig;
}

const RESULT_FILE = 'platform-result.json';

// W6：launch 拒绝/UNKNOWN 路径的可观测性——控制面日志只记事件码与原因类，不携业务数据。
const warnLaunchUnknown = (code: string, reason: string): void => {
  logger.warn('worker_launch_unknown', { code, reason });
};

// ── C1: workspace ACL guard ────────────────────────────────────────────────────────────────────
// A managed child-process worker must run in a directory the CONTROL identity cannot write.
// Enterprise deployments run the control plane under a different account than the worker; with
// `workspaceAclGuard` enabled, a project directory the control process CAN write to is refused
// before spawn (the separation the ACL exists for is absent). Dev single-account setups keep the
// guard off explicitly. The probe never deletes pre-existing data: it creates a unique file with
// `wx`, then removes it.
export async function workspaceWritableByControlIdentity(directory: string): Promise<boolean> {
  const probePath = join(directory, `.acl-probe-${randomUUID()}`);
  try {
    const handle = await open(probePath, 'wx');
    await handle.close();
    await rm(probePath, { force: true });
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EPERM')) return false;
    throw error;
  }
}

// ── C2: egress allowlist (declared endpoints only) ────────────────────────────────────────────
// The worker's model endpoints come from the profile patch files. With `egressAllowlist` set, the
// control plane parses every declared `baseURL:` host out of those files and refuses the launch
// when one of them is not explicitly allowed. This is a fail-closed declaration check at spawn
// time, NOT an OS firewall — network-level egress control stays a deployment responsibility.
const BASE_URL_PATTERN = /baseURL:\s*<?"?(https?:\/\/[^\/"'\s>]+)/g;
export function declaredEgressHosts(patchTexts: ReadonlyArray<string>): string[] {
  const hosts = new Set<string>();
  for (const text of patchTexts) {
    for (const match of text.matchAll(BASE_URL_PATTERN)) {
      try { hosts.add(new URL(match[1]).host.toLowerCase()); } catch { /* malformed URL: ignore here */ }
    }
  }
  return [...hosts];
}
/** 出网白名单：fail-closed。未配置（空数组）时**拒绝任何已声明出网主机**，而不是放行全部——
 *  否则「忘了配 allowlist」就等于「没有任何出网限制」，与 worker.ts 里「未配置即拒绝」的承诺相反。
 *  需要放开时显式写 `['*']`（部署方签署的显式决定），而不是靠遗漏配置。 */
export function assertEgressAllowlist(patchTexts: ReadonlyArray<string>, allowlist: ReadonlyArray<string>): void {
  const declared = declaredEgressHosts(patchTexts);
  if (declared.length === 0) return; // 没有任何出网声明，无需校验
  if (!allowlist.length) {
    throw new PlatformError('WORKER_EGRESS_NOT_ALLOWLISTED', `allowlist unset; declared hosts: ${declared.join(',')}`);
  }
  if (allowlist.includes('*')) return; // 显式全放行（须部署方书面批准）
  const allowed = new Set(allowlist.map((host) => host.toLowerCase()));
  const offenders = declared.filter((host) => !allowed.has(host));
  if (offenders.length) {
    throw new PlatformError('WORKER_EGRESS_NOT_ALLOWLISTED', offenders.join(','));
  }
}

// ── C3: static-env short-lived credential lease (local STS-shaped lease) ───────────────────────
// Resolves a per-Run lease carrying exactly one allowlisted env var, with an explicit expiry. The
// child worker refuses expired leases (WORKER_CREDENTIAL_EXPIRED) and non-allowlisted names
// (WORKER_CREDENTIAL_NOT_ALLOWLISTED), so a lease can never widen the environment boundary.
export interface StaticEnvCredentialSourceOptions {
  envVar: string;
  ttlMs: number;
  now?: () => number;
}
export function staticEnvCredentialSource(options: StaticEnvCredentialSourceOptions): RunCredentialSource {
  const now = options.now ?? Date.now;
  return {
    async resolve(): Promise<{ values: Record<string, string>; expiresAt: number }> {
      const value = process.env[options.envVar];
      if (typeof value !== 'string' || value.length === 0) {
        throw new PlatformError('WORKER_CREDENTIAL_INVALID', `${options.envVar}: 环境变量缺失`);
      }
      return { values: { [options.envVar]: value }, expiresAt: now() + options.ttlMs };
    },
  };
}

interface ChildMessage {
  type?: string;
  notification?: WorkerNotification;
  request?: UserQuestionRequest;
  result?: { sessionId: string; finalResponse: string; finishReason?: string | null; events?: unknown[] };
  error?: string;
}

interface ActiveChild {
  launchId: string;
  runId: string;
  pid: number;
  child: ChildProcess;
  exited: Promise<number | null>;
  stop: () => Promise<boolean>;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const inside = (root: string, target: string): boolean => {
  const relativePath = relative(root, target);
  return relativePath === '' ||
    (!relativePath.startsWith('..') && !relativePath.includes(`..${sep}`) && !isAbsolute(relativePath));
};

const delay = (ms: number): Promise<void> => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

/** 目标 §6 回退提取：与 worker.ts 同口径。解析器对超过 40k 字符的文本直接放弃，此时用末尾
 *  40k 切片重试；解析失败的原始字符串原样返回，交由控制面拒绝。 */
function extractClinicalRoleJudgmentsFromText(text: string | undefined): ReturnType<typeof extractClinicalRoleJudgments> {
  if (typeof text !== 'string') return undefined;
  const direct = extractClinicalRoleJudgments(text);
  if (direct !== undefined) return direct;
  return text.length > 40_000 ? extractClinicalRoleJudgments(text.slice(-40_000)) : undefined;
}

export class ChildProcessWorkerExecutor implements RunExecutor {
  readonly kind = 'dsh-child-process';
  readonly requiresModelSnapshot = true;
  private readonly production = process.env.NODE_ENV === 'production';
  private readonly active = new Map<string, ActiveChild>();
  private readonly launches = new WorkerLaunchGuard();
  private readonly evidence: Map<string, boolean>;
  constructor(
    private readonly config: ChildWorkerConfig,
    private readonly exitEvidence?: ExitEvidenceStore,
  ) {
    if (!isAbsolute(config.dshHome) || !isAbsolute(config.workspace)) {
      throw new PlatformError('WORKER_CONFIG_INVALID', 'dshHome/workspace 必须是绝对路径');
    }
    this.evidence = new Map();
  }

  private recordEvidence(launchId: string, proven: boolean): void {
    this.evidence.set(launchId, proven);
    this.exitEvidence?.record(launchId, proven);
  }

  private readEvidence(launchId: string): boolean | null {
    return this.exitEvidence?.read(launchId) ?? this.evidence.get(launchId) ?? null;
  }

  /** D15: detect a live leftover launch for this run before starting a new one. Uses the injected
   *  OS-level probe when present, else this executor's own live launches. Returns a descriptor of
   *  the residue (for the UNKNOWN reason) or null. Never terminates or restarts anything here. */
  private async detectResidual(runId: string): Promise<string | null> {
    const probe = this.config.residualProbe;
    if (probe) {
      const report = await probe(runId);
      if (report?.active) {
        const pids = report.pids?.length ? ` pids=${report.pids.join(',')}` : '';
        return `${report.launchId ?? 'unknown-launch'}${pids}`;
      }
    }
    for (const active of this.active.values()) {
      if (active.runId === runId) return active.launchId;
    }
    return null;
  }

  private runnerPath(): string {
    if (this.config.runnerPath) return resolve(this.config.runnerPath);
    return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'worker-runner.mjs');
  }

  /** A DSH home only boots with its selected profile. The deployed profile is shared read-only
   *  state (packages, patches), so an isolated run home receives a directory junction/symlink —
   *  never a copy of executable bytes that could drift from the approved bundle. */
  private async linkProfile(runHome: string): Promise<void> {
    const profileDir = join(this.config.dshHome, 'profiles', this.config.profile);
    const info = await stat(profileDir).catch(() => null);
    if (!info?.isDirectory()) throw new PlatformError('WORKER_PROFILE_MISSING', profileDir);
    const target = join(runHome, 'profiles', this.config.profile);
    await mkdir(dirname(target), { recursive: true });
    if (await lstat(target).then(() => true).catch(() => false)) {
      // A dangling link or a non-directory object must not be silently reused as the profile.
      const usable = await stat(target).then((item) => item.isDirectory()).catch(() => false);
      if (usable) return;
      throw new PlatformError('WORKER_PROFILE_LINK_FAILED', `existing profile path is not a directory: ${target}`);
    }
    try {
      await symlink(profileDir, target, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      throw new PlatformError(
        'WORKER_PROFILE_LINK_FAILED',
        error instanceof Error ? error.message.slice(0, 300) : 'unknown',
      );
    }
  }

  /** Terminate the whole tree. A bound job supervisor terminates the complete OS domain; without
   *  one, Windows uses taskkill /T and POSIX kills the process group.
   *
   *  `killDirect` terminates the owned child handle itself and is the last resort: taskkill has to
   *  spawn another process, and under load that spawn can exceed the whole kill budget (the call
   *  above then returns without having killed anything — its callback carries no usable reason).
   *  REG-08 实证：两例「子进程不理会 cancel」的用例在满载下各留下一个永不退出的孤儿，把整个
   *  测试套件挂到门禁硬超时。树杀先走（要趁根进程还活着才能遍历后代），回调一到或超时，只要子进程
   *  仍归本执行器所有，就对句柄兜底终止——worker 绝不比它的执行器活得更久。 */
  private async killTree(
    pid: number,
    stillOwned: () => boolean,
    domain?: DomainLaunch,
    killDirect?: () => void,
  ): Promise<void> {
    if (pid <= 0 || !stillOwned()) return;
    if (domain) {
      // Job-wide termination; the supervisor proves the drain (ActiveProcesses == 0) itself.
      domain.terminate();
      return;
    }
    const timeout = this.config.killTimeoutMs ?? 5000;
    if (process.platform === 'win32') {
      // taskkill 只拿半个预算：必须给句柄兜底留出在预算内生效的时间。
      await new Promise<void>((resolveKill) => {
        execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: Math.max(200, timeout >> 1) }, () => resolveKill());
      });
    } else {
      try { process.kill(-pid, 'SIGTERM') } catch { /* already gone */ }
      await delay(Math.min(timeout, 2000));
      if (!stillOwned()) { if (killDirect) killDirect(); return; }
      try { process.kill(-pid, 'SIGKILL') } catch { /* already gone */ }
    }
    if (stillOwned() && killDirect) killDirect();
  }

  async dispatch(input: Parameters<RunExecutor['dispatch']>[0]): Promise<RunLaunch> {
    const launchId = input.launchId ?? `worker-${input.run.runId}-${randomUUID()}`;
    const controller = this.launches.reserve(launchId, input.run.runId, this.readEvidence(launchId));
    try {
      return await this.dispatchReserved({ ...input, launchId }, controller);
    } catch (error) {
      if (!this.active.has(launchId)) this.launches.release(launchId);
      throw error;
    }
  }

  private async dispatchReserved(input: {
    run: RunRecord;
    plan: ExecutionPlan;
    inputs?: InputCommit[];
    model?: ModelConfigSnapshot | null;
    launchId?: string;
    fencingToken?: number;
    onUserQuestion?: (request: UserQuestionRequest, context: { signal: AbortSignal }) => Promise<UserQuestionResult>;
    onStarted?: () => void;
    onActivity?: (activity: RunActivity) => void;
  }, controller: AbortController): Promise<RunLaunch> {
    // Everything before the OS confirms a live target is a PROVABLE "not started" refusal: no
    // worker process exists, so the control plane may settle a diagnostic failure instead of
    // UNKNOWN. Once `processStarted` flips, every error keeps the conservative UNKNOWN path.
    const lifecycle = { processStarted: false };
    try {
      return await this.launchReserved(input, controller, lifecycle);
    } catch (error) {
      // An uncertain launch (e.g. the supervisor could not confirm or deny the start) must keep the
      // conservative UNKNOWN path: only a provable pre-start refusal may become diagnostic failure.
      if (!lifecycle.processStarted && !isWorkerLaunchUncertain(error)) throw asWorkerNotStartedRefusal(error);
      // W6：不确定的 launch 保持 UNKNOWN 路径，同时把原因类写入控制面日志。
      warnLaunchUnknown(
        error instanceof PlatformError ? error.code : 'WORKER_LAUNCH_UNCERTAIN',
        lifecycle.processStarted ? 'process-started' : 'launch-uncertain',
      );
      throw error;
    }
  }

  private async launchReserved({
    run,
    plan,
    inputs = [],
    model = null,
    launchId,
    fencingToken,
    onUserQuestion,
    onStarted,
    onActivity,
  }: {
    run: RunRecord;
    plan: ExecutionPlan;
    inputs?: InputCommit[];
    model?: ModelConfigSnapshot | null;
    launchId?: string;
    fencingToken?: number;
    onUserQuestion?: (request: UserQuestionRequest, context: { signal: AbortSignal }) => Promise<UserQuestionResult>;
    onStarted?: () => void;
    onActivity?: (activity: RunActivity) => void;
  }, controller: AbortController, lifecycle: { processStarted: boolean }): Promise<RunLaunch> {
    model = workerModelSnapshot(run.model, model, this.production || process.env.NODE_ENV === 'production');
    // C2/C-27: declared-endpoint allowlist — refuse before anything runs when a patch declares a host
    // outside the deployment's egress allowlist. A declaration check at spawn, not a firewall.
    // Runs INSIDE the provable-refusal window: no target exists yet, so a refusal is terminal.
    // fail-closed 无条件校验（C-27）：allowlist 未配置（空）即拒绝任何已声明出网主机——
    // 「忘了配」不再等于「没有任何限制」；没有声明主机时 assertEgressAllowlist 直接通过。
    const deploymentPatchTexts = await Promise.all(
      (this.config.patches ?? []).map((patchPath) => readFile(patchPath, 'utf8')),
    );
    assertEgressAllowlist(deploymentPatchTexts, this.config.egressAllowlist ?? []);
    // v1/v2 plans pin the exact approved bundle. v3 plans carry the bundle digest as environment
    // metadata only — the byte gate for them is the per-plugin installed-artifact verification
    // immediately below, so unrelated plugin rebuilds cannot strand this plan.
    if (plan.planContractVersion !== '3' && this.config.runtimeBundleDigest !== plan.runtimeBundleDigest) {
      throw new PlatformError('WORKER_RUNTIME_MISMATCH', `config=${this.config.runtimeBundleDigest} plan=${plan.runtimeBundleDigest}`);
    }
    if (model) {
      if (model.runtimeBundleDigest !== this.config.runtimeBundleDigest) {
        throw new PlatformError('WORKER_MODEL_ROUTE_MISMATCH', `model=${model.runtimeBundleDigest} worker=${this.config.runtimeBundleDigest}`);
      }
      if (this.config.adapter && model.adapter !== this.config.adapter) {
        throw new PlatformError('WORKER_MODEL_ROUTE_MISMATCH', `model=${model.adapter} worker=${this.config.adapter}`);
      }
    }
    // FR-004：OFF 臂结构化禁用知识消费——Run 的 knowledge.declaration 必须为 'declared-none'
    // 且 records 为空；否则拒绝派发（防止 OFF 臂静默绑定已发布知识快照）。
    const knowledge = (run as RunRecord & { knowledge?: { declaration?: string; records?: unknown[] } }).knowledge;
    if (knowledge?.declaration === 'declared-none') {
      if (!Array.isArray(knowledge.records) || knowledge.records.length > 0) {
        throw new PlatformError(
          'WORKER_KNOWLEDGE_OFF_ARM_INVALID',
          `run=${run.runId}: OFF 臂 knowledge.records 必须为空数组`,
        );
      }
    }
    // WP1: same installed-byte rule as the in-process entrance, before any input is consumed.
    // DP03: the managed entrance additionally requires a complete path declaration; a partial
    // map would otherwise let unlisted capabilities run on unverified bytes.
    verifyInstalledArtifacts(plan, this.config.pluginArtifactPaths, {
      requirePaths: this.config.developmentDouble !== true,
    });
    // D15: re-verify the sealed release envelope (recomputed effective bytes vs. sealed digest)
    // before any input is consumed. Structural failures keep their D08 code; a byte/envelope
    // divergence is reported as WORKER_ENVELOPE_MISMATCH by the shared helper (digest math is never
    // re-implemented here).
    const verifiedReleaseEnvelope = await assertWorkerReleaseEnvelope(this.config);
    const resolvedLaunchId = launchId ?? `worker-${run.runId}-${randomUUID()}`;
    const resolvedFencing = fencingToken ?? run.snapshot.fencingToken + 1;
    // EL-06 M7/M8b：进度会话延后到真实 child spawn 确认（且 residual 探测通过）后才建，避免
    // STARTING/残留拒派时留下孤儿认领；V2 关闭为 no-op（零写）。不传活对象进子进程/不写 job 文件。
    let progressHandle: ChildProgressLifecycle | undefined;

    // D15: pre-dispatch process-tree residue probe. A leftover launch for this run (a prior crash/
    // cancel that never proved exit) means we must NOT start a second writer. Decision-1 R1–R3:
    // report UNKNOWN and refuse the new launch; never kill, never auto-recover. Returning an outcome
    // with `exitProven:false` makes the control plane record UNKNOWN (never a retryable FAILED).
    const residual = await this.detectResidual(run.runId);
    if (residual) {
      warnLaunchUnknown('WORKER_PROCESS_TREE_RESIDUAL', 'residual-launch');
      return {
        launchId: resolvedLaunchId,
        fencingToken: resolvedFencing,
        outcome: Promise.resolve<RunOutcome>({
          status: 'failed',
          error: `WORKER_PROCESS_TREE_RESIDUAL:${residual}`.slice(0, 2000),
          exitProven: false,
          cleanedUp: false,
        }),
      };
    }

    // P0-4：每个 Run 独立 home，作业/会话/凭据按 Run 隔离。A DSH home without its selected
    // profile cannot boot, so an isolated home gets a read-only view (junction/symlink) of the
    // deployed profile instead of silently falling back to the shared home.
    const runHome = this.config.isolateRunHome
      ? join(this.config.dshHome, 'run-home', run.runId)
      : this.config.dshHome;
    if (this.config.isolateRunHome) {
      await mkdir(runHome, { recursive: true });
      await this.linkProfile(runHome);
    }

    let cwd = resolve(this.config.workspace, run.runId);
    if (!inside(this.config.workspace, cwd)) throw new PlatformError('WORKER_WORKSPACE_INVALID');
    if (run.workspace) {
      const projectDirectory = await realpath(executionDirectoryOf(run.workspace)).catch(() => {
        throw new PlatformError('WORKSPACE_DIRECTORY_UNAVAILABLE', '执行主机无法访问工作目录，请检查实际路径映射。');
      });
      if (!(await stat(projectDirectory)).isDirectory()) throw new PlatformError('WORKSPACE_DIRECTORY_CHANGED');
      cwd = projectDirectory;
    }
    const workspace = run.workspace ? join(outputDirectoryOf(run.workspace), run.runId) : cwd;
    if (!inside(cwd, workspace)) {
      throw new PlatformError('WORKSPACE_OUTPUT_OUTSIDE', '产物目录不在执行工作目录内，DSH 文件沙箱无法写入。');
    }
    await mkdir(workspace, { recursive: true }).catch(() => {
      throw new PlatformError('WORKSPACE_NOT_WRITABLE', '工作空间目录不可写；请为该项目的执行身份提供可写目录。');
    });
    // C1: managed deployments may require that the CONTROL identity cannot write into the project
    // directory (account separation between control plane and worker). With the guard on, a
    // directory the control process CAN write to is refused before spawn — the ACL separation the
    // deployment claims is absent. Probe uses a unique wx file; pre-existing data is never touched.
    if (this.config.workspaceAclGuard === true) {
      const writable = await workspaceWritableByControlIdentity(cwd);
      if (writable) {
        throw new PlatformError('WORKER_WORKSPACE_ACL_UNSAFE', `${cwd}: 控制面身份可写执行目录（要求账号分离）`);
      }
    }

    const jobDir = join(runHome, 'platform-jobs', resolvedLaunchId);
    await mkdir(jobDir, { recursive: true });
    const jobPath = join(jobDir, 'job.json');
    // EL-07/J5（QA02）：child 入口与 in-process 同源消费权威 deploymentPath 指引证据；缺证据严格拒。
    const guidanceEvidence = await loadWorkerGuidanceEvidence(plan, this.config);
    const prompt = workerPrompt(run, plan, workspace, inputs, guidanceEvidence);
    // (i) Run 知识绑定随单投递（child-process 模式同款）：绑定文件 + per-run patch 进 job 目录，
    // worker 宿主快照解析器本地未命中（worker-home 存储分离）时读文件还原，与对话路径同源。
    const harnessPatches = [...(this.config.patches ?? [])];
    const bindingArtifact = knowledgeBindingArtifact(run, join(jobDir, 'knowledge-binding.json'));
    if (bindingArtifact) {
      await writeFile(join(jobDir, 'knowledge-binding.json'), JSON.stringify(bindingArtifact.file, null, 2), { mode: 0o600 });
      await writeFile(join(jobDir, 'knowledge-binding.patch.yml'), bindingArtifact.patchYaml, { mode: 0o600 });
      harnessPatches.push(join(jobDir, 'knowledge-binding.patch.yml'));
    }
    // WP-C 复盘派发腿（child-process 模式同款）：复盘 Run 随单投递 reviewTools patch 进 job 目录，
    // worker 宿主的 ec-platform-knowledge bundle 据此注册复盘技能；非复盘 Run 不投递。
    if (isKnowledgeReviewRun(run)) {
      const reviewPatchPath = join(jobDir, KNOWLEDGE_REVIEW_PATCH_FILE);
      await writeFile(reviewPatchPath, KNOWLEDGE_REVIEW_PATCH_YAML, { mode: 0o600 });
      harnessPatches.push(reviewPatchPath);
    }
    // 系统知识沉淀派发腿（child-process 同款）：curation Run 随单投递 reviewTools patch 进 job 目录。
    if (isKnowledgeCurationRun(run)) {
      const curationPatchPath = join(jobDir, KNOWLEDGE_CURATION_PATCH_FILE);
      await writeFile(curationPatchPath, KNOWLEDGE_CURATION_PATCH_YAML, { mode: 0o600 });
      harnessPatches.push(curationPatchPath);
    }
    // EL-07/J6（CR04）：父侧核验后的同代封套/入口绑定随 job 下发；child 启动 harness 前按真实字节复核。
    const releaseBinding = verifiedReleaseEnvelope === undefined
      ? undefined
      : await createChildReleaseBinding(this.config, verifiedReleaseEnvelope, {
          runId: run.runId,
          launchId: resolvedLaunchId,
          appId: plan.appId,
          appVersion: plan.appVersion,
        });
    await writeFile(jobPath, JSON.stringify({
      runId: run.runId,
      appId: plan.appId,
      appVersion: plan.appVersion,
      prompt,
      cwd,
      workspace,
      // 明确透传受信部署路径（job 配置值），不放宽环境白名单。
      ...(this.config.deploymentPath !== undefined ? { deploymentPath: this.config.deploymentPath } : {}),
      ...(releaseBinding !== undefined ? { releaseBinding } : {}),
      harness: {
        profile: this.config.profile,
        dshHome: runHome,
        ...(harnessPatches.length ? { patches: harnessPatches } : {}),
        ...(model ? { provider: model.provider } : this.config.provider ? { provider: this.config.provider } : {}),
        ...(model ? { model: model.model } : this.config.model ? { model: this.config.model } : {}),
        ...(model?.options.reasoningEffort ? { reasoningEffort: model.options.reasoningEffort } : {}),
        ...(model ? (model.options.maxTokens ? { maxTokens: model.options.maxTokens } : {})
          : (this.config.maxTokens ? { maxTokens: this.config.maxTokens } : {})),
        ...(this.config.initializeTimeoutMs ? { initializeTimeoutMs: this.config.initializeTimeoutMs } : {}),
        ...(this.config.shutdownTimeoutMs ? { shutdownTimeoutMs: this.config.shutdownTimeoutMs } : {}),
      },
    }, null, 2), { mode: 0o600 });

    const runner = this.runnerPath();
    const runnerFile = await stat(runner).then((info) => info.isFile()).catch(() => false);
    if (!runnerFile) throw new PlatformError('WORKER_RUNNER_MISSING', runner);
    // P0-3：子进程环境白名单——只透传运行必需的变量，绝不展开控制面 process.env。
    // H01-05：直接构造入口（未显式声明 envAllowlist）默认最小白名单，而非全量继承；
    //  合成红标 env / 兄弟目录凭据不可见。受管 child-process 部署由 validateConfig 强制
    //  显式 envAllowlist（可为空数组），此处默认白名单是开发替身的失败关闭兜底。
    //  显式 developmentDouble 豁免：开发替身不强制 OS 域隔离，保持全量继承（仅测试用）。
    const DEFAULT_ENV_ALLOWLIST = [
      'PATH', 'Path', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'USERPROFILE',
      'HOMEDRIVE', 'HOMEPATH', 'ComSpec', 'PATHEXT',
      'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
    ];
    const envAllowlist = this.config.envAllowlist
      ?? (this.config.developmentDouble === true ? undefined : DEFAULT_ENV_ALLOWLIST);
    const env: NodeJS.ProcessEnv =
      envAllowlist === undefined ? { ...process.env, DSH_HOME: runHome } : { DSH_HOME: runHome };
    if (envAllowlist) {
      for (const name of envAllowlist) {
        // Defense at spawn as well as configuration parsing: direct executor callers must
        // not override the job's home. Windows treats environment keys case-insensitively.
        if (name.toUpperCase() === 'DSH_HOME') continue;
        const value = process.env[name];
        if (value !== undefined) env[name] = value;
      }
    }
    // Remove inherited case aliases too; Node sorts Windows env keys before spawning.
    for (const name of Object.keys(env)) {
      if (name !== 'DSH_HOME' && name.toUpperCase() === 'DSH_HOME') delete env[name];
    }
    env.DSH_HOME = runHome;
    // D15: inject short-lived per-Run credentials ONLY through the declared env allowlist. Values
    // never touch the job file, logs, result manifest or release envelope. `secrets` feeds the
    // redactor that scrubs any credential echoed back on stderr before it can reach an error surface.
    const secrets: string[] = [];
    if (this.config.credentialSource) {
      const lease = await this.config.credentialSource.resolve({ runId: run.runId, launchId: resolvedLaunchId, model });
      if (lease.expiresAt !== undefined && Number(lease.expiresAt) <= Date.now()) {
        throw new PlatformError('WORKER_CREDENTIAL_EXPIRED', `run=${run.runId}`);
      }
      for (const [name, value] of Object.entries(lease.values ?? {})) {
        if (name.toUpperCase() === 'DSH_HOME') throw new PlatformError('WORKER_CREDENTIAL_INVALID', name);
        // A credential may enter the child environment only when the deployment already
        // allowlisted that name; otherwise it would silently widen the boundary.
        if (!this.config.envAllowlist || !this.config.envAllowlist.includes(name)) {
          throw new PlatformError('WORKER_CREDENTIAL_NOT_ALLOWLISTED', name);
        }
        if (typeof value !== 'string' || value.length === 0) {
          throw new PlatformError('WORKER_CREDENTIAL_INVALID', name);
        }
        env[name] = value;
        secrets.push(value);
      }
    }
    const redact = (text: string): string => {
      let out = text;
      for (const secret of secrets) if (secret) out = out.split(secret).join('[REDACTED]');
      return out;
    };
    if (controller.signal.aborted) {
      this.recordEvidence(resolvedLaunchId, true); // This permit was revoked before spawn.
      this.launches.release(resolvedLaunchId);
      return { launchId: resolvedLaunchId, fencingToken: resolvedFencing,
        outcome: Promise.resolve({ status: 'cancelled', exitProven: true, cleanedUp: true }) };
    }
    const domain = this.config.executionDomain
      ? (this.config.executionDomain.kind === 'posix-process-group'
        ? (process.platform === 'win32'
          // A POSIX domain cannot exist on Windows: refuse before anything starts.
          ? await (async () => { throw new WorkerNotStartedError('WORKER_DOMAIN_SUPERVISOR_UNSUPPORTED', 'posix-process-group 只在 POSIX 上可用'); })()
          : new PosixProcessGroupSupervisor())
        : new WindowsJobSupervisor(this.config.executionDomain))
      : null;
    const posixLaunch = domain instanceof PosixProcessGroupSupervisor ? await (domain as PosixProcessGroupSupervisor).launch(process.execPath, [runner, jobPath], { cwd, env }) : undefined;
    const winLaunch = posixLaunch ? undefined : domain ? await (domain as WindowsJobSupervisor).launch(process.execPath, [runner, jobPath], { cwd, env, controlDir: jobDir }) : undefined;
    const domainLaunch: DomainLaunch | undefined = posixLaunch ?? winLaunch;
    const child: ChildProcess = domainLaunch
      ? domainLaunch.child
      : spawn(process.execPath, [runner, jobPath], {
          cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        });
    // Install close/error/stdio observation before yielding, including failed or very fast spawn.
    let parentExited = false;
    child.once('exit', () => { parentExited = true; });
    const exited = new Promise<number | null>((resolveExit) => {
      child.once('close', (code) => { parentExited = true; resolveExit(code); });
    });
    const started = domainLaunch
      ? Promise.resolve() // the supervisor already reported a live target inside the job
      : new Promise<void>((resolveSpawn, rejectSpawn) => {
          child.once('spawn', () => resolveSpawn());
          child.once('error', (error) => rejectSpawn(new PlatformError('WORKER_SPAWN_FAILED', error.message.slice(0, 500))));
        });
    child.stdin?.on('error', () => { /* EPIPE is not exit evidence. */ });
    const pid = domainLaunch ? domainLaunch.pid : (child.pid ?? 0);

    const descendants = new Map<string, { parent: string; done: boolean }>();
    let invalidDescendantEvidence = false;
    const toolCallNames = new Map<string, string>();
    const collect = (notification: WorkerNotification): void => {
      progressHandle?.onActivity(notification);
      for (const activity of sessionActivities(notification, toolCallNames)) onActivity?.(activity);
      if (notification.method !== 'subagent.started' && notification.method !== 'subagent.finished') return;
      const { parentSessionId: parent, childSessionId: childId } = notification.params;
      if (typeof parent !== 'string' || !parent || typeof childId !== 'string' || !childId || parent === childId) {
        invalidDescendantEvidence = true;
        return;
      }
      const existing = descendants.get(childId);
      if (notification.method === 'subagent.started') {
        if (existing) invalidDescendantEvidence = true;
        else descendants.set(childId, { parent, done: false });
      } else if (!existing || existing.parent !== parent || existing.done) invalidDescendantEvidence = true;
      else existing.done = true;
    };

    let result: ChildMessage['result'];
    let childError = '';
    const write = (message: unknown): void => {
      try { child.stdin?.write(`${JSON.stringify(message)}\n`) } catch { /* child may be gone */ }
    };
    const lines = createInterface({ input: child.stdout! });
    lines.on('line', (line) => {
      let message: ChildMessage;
      try {
        message = JSON.parse(line) as ChildMessage;
      } catch {
        return;
      }
      if (message.type === 'notification' && message.notification) {
        collect(message.notification);
        return;
      }
      if (message.type === 'question' && message.request) {
        const request = message.request;
        if (!onUserQuestion) {
          write({ type: 'answer', requestId: request.requestId, result: { cancelled: true } });
          return;
        }
        void Promise.resolve().then(() => controller.signal.aborted ? { cancelled: true as const } :
          onUserQuestion(request, { signal: controller.signal }))
          .then((answer) => { if (!controller.signal.aborted) write({ type: 'answer', requestId: request.requestId, result: answer }); })
          .catch(() => write({ type: 'answer', requestId: request.requestId, result: { cancelled: true } }));
        return;
      }
      if (message.type === 'result') {
        result = message.result;
        return;
      }
      if (message.type === 'error') childError = typeof message.error === 'string' ? message.error : 'WORKER_CHILD_ERROR';
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      // Keep a bounded tail for failure diagnosis; never forward raw worker logs to the UI.
      childError = `${childError}${chunk.toString('utf8')}`.slice(-4000);
    });

    let cancelled = false;
    let timedOut = false;
    const killTimeout = this.config.killTimeoutMs ?? 5000;
    let signalStop!: () => void;
    const stopping = new Promise<void>((resolveStop) => { signalStop = resolveStop; });
    let lastDomainProof: DomainProof | undefined;
    const settle = async (): Promise<boolean> => {
      // Parent close proves only that process and drained stdio, not arbitrary descendants.
      // Teardown is proven by the declared OS domain supervisor (job ActiveProcesses == 0) and/or a
      // trusted external supervisor bound before spawn; with neither, nothing is proven.
      const proven = await observeWithin(Promise.resolve().then(async () => {
        let domainProven = true;
        if (domainLaunch) {
          lastDomainProof = await domainLaunch.proof();
          domainProven = lastDomainProof.drained;
        }
        let externalProven = true;
        if (this.config.verifyTreeStopped) {
          const report = await this.config.verifyTreeStopped({ runId: run.runId, launchId: resolvedLaunchId, pid });
          externalProven = report?.launchId === resolvedLaunchId && report.stopped === true;
        }
        const hasEvidence = domainLaunch !== undefined || this.config.verifyTreeStopped !== undefined;
        return hasEvidence && domainProven && externalProven;
      }).catch(() => false), killTimeout, false);
      this.recordEvidence(resolvedLaunchId, proven);
      if (!proven) {
        // W6：域记账/外部监督未证明即控制面 UNKNOWN，这里留下可诊断的原因类。
        warnLaunchUnknown(
          'WORKER_TEARDOWN_UNPROVEN',
          domainLaunch !== undefined && lastDomainProof?.drained !== true ? 'domain-drain-unproven' : 'teardown-unproven',
        );
      }
      if (proven) {
        this.active.delete(resolvedLaunchId);
        this.launches.release(resolvedLaunchId);
      }
      return proven;
    };
    const settled = exited.then(async () => {
      controller.abort(); // Invalidate any outstanding question callbacks.
      lines.close();
      // Read the domain proof BEFORE the job directory (and its control record) is removed.
      const proven = await settle();
      void rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
      return proven;
    });
    let killing: Promise<void> | undefined;
    const stop = async (): Promise<boolean> => {
      cancelled = true;
      signalStop();
      controller.abort();
      if (!parentExited) {
        write({ type: 'cancel' });
        // Never issue a kill against a PID after its owned handle has exited.
        killing ??= this.killTree(pid, () => !parentExited, domainLaunch, () => {
          // 对句柄本身终止：不派生新进程，满载下也能在预算内生效（见 killTree）。
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }).catch(() => {});
      }
      const observed = await observeWithin(exited.then(() => true), killTimeout, false);
      return observed ? settle() : false;
    };
    this.active.set(resolvedLaunchId, { launchId: resolvedLaunchId, runId: run.runId, pid, child, exited, stop });
    try {
      await started;
    } catch (error) {
      this.active.delete(resolvedLaunchId);
      progressHandle?.onExit({ ok: false, contributions: 0 });
      throw error;
    }
    // The OS confirmed a live target: from here on an error is an uncertain launch, never "not started".
    lifecycle.processStarted = true;
    if (pid <= 0) throw new PlatformError('WORKER_SPAWN_FAILED', 'no pid');
    if (schedulerProgressV2Enabled(process.env)) {
      try {
        const orgId = typeof run.knowledge?.orgId === 'string' ? run.knowledge.orgId.trim() : '';
        const projectId = typeof run.workspace?.projectId === 'string' ? run.workspace.projectId.trim() : '';
        const runScope = orgId !== '' && projectId !== '' ? { tenantId: orgId, projectId } : undefined;
        const bridge = this.config.schedulerProgress;
        progressHandle = createChildProgressLifecycle({
          env: process.env,
          jobId: run.runId,
          attemptKey: resolvedLaunchId,
          owner: progressOwnerOf('worker', resolvedLaunchId),
          ...(bridge !== undefined ? { bridge } : {}),
          ...(runScope !== undefined ? { scope: runScope } : {}),
          onLeaseLost: () => { controller.abort(); },
        });
      } catch (error) {
        // 启用而缺端口/scope：先真实停止已启动 child，再上抛（全路径不留未释放会话/孤儿进程）。
        controller.abort();
        await stop().catch(() => false);
        throw error;
      }
    }
    if (controller.signal.aborted) void stop();
    try { onStarted?.(); } catch { /* projection only */ }
    const timer = this.config.timeoutMs && this.config.timeoutMs > 0
      ? setTimeout(() => { timedOut = true; void stop(); }, this.config.timeoutMs)
      : undefined;
    timer?.unref?.();
    // 控制进程心跳（只续租保活；lease 丢失即中止子进程，终态按 CAS 拒不再写）。
    const progressTimer = progressHandle?.enabled
      ? setInterval(() => {
          if (!progressHandle!.heartbeat()) {
            controller.abort();
            void stop();
          }
        }, childProgressHeartbeatMs(this.config.schedulerProgress?.leaseTtlMs))
      : undefined;
    progressTimer?.unref?.();

    const outcome: Promise<RunOutcome> = (async () => {
      const NO_EXIT: unique symbol = Symbol('no-exit');
      // Cancellation may arrive after outcome observation has already started.
      const code = await Promise.race([exited,
        stopping.then(() => observeWithin<number | null | typeof NO_EXIT>(exited, killTimeout, NO_EXIT))]);
      if (timer) clearTimeout(timer);
      if (code === NO_EXIT) {
        this.recordEvidence(resolvedLaunchId, false);
        warnLaunchUnknown('WORKER_EXIT_UNPROVEN', 'exit-unobserved-within-kill-timeout');
        // Keep ownership and reservation until a late, proven settlement.
        return { status: 'failed', error: 'WORKER_EXIT_UNPROVEN', exitProven: false, cleanedUp: false };
      }
      const cleanedUp = await settled;
      if (!cleanedUp) {
        return { status: 'failed', error: 'WORKER_TREE_EXIT_UNPROVEN', exitProven: true, cleanedUp: false };
      }
      // In domain mode `code` is the supervisor's exit code; the worker target's code comes from
      // the OS drain record the supervisor wrote.
      const exitCode = lastDomainProof?.exitCode ?? code;
      const finalResponse = result?.finalResponse ?? '';
      if (timedOut) return { status: 'failed', error: 'WORKER_TIMEOUT', exitProven: true, cleanedUp: true };
      if (cancelled) {
        return {
          status: 'cancelled', exitProven: true, cleanedUp: true,
          sessionId: result?.sessionId,
        };
      }
      if (!result || exitCode !== 0) {
        const detail = redact(childError.trim()).slice(0, 1800);
        return {
          status: 'failed',
          error: `WORKER_EXIT_${exitCode ?? 'UNKNOWN'}${detail ? `:${detail}` : ''}`.slice(0, 2000),
          exitProven: true,
          cleanedUp: true,
        };
      }
      const finishReason = typeof result.finishReason === 'string' && result.finishReason ? result.finishReason : 'unrecorded';
      if (finishReason !== 'completed') {
        return {
          status: 'failed',
          error: `WORKER_FINISH_${finishReason.toUpperCase().replaceAll('-', '_')}`,
          finishReason,
          exitProven: true,
          cleanedUp: true,
        };
      }
      const consumedThrough = promptWasConsumed(result.events, prompt) ? inputs.at(-1)?.sequence : undefined;
      // Lineage must lead back to the actual root session.
      for (const [childId, entry] of descendants) {
        const seen = new Set([childId]);
        let parent = entry.parent;
        while (parent !== result.sessionId) {
          if (seen.has(parent) || !descendants.has(parent)) { invalidDescendantEvidence = true; break }
          seen.add(parent);
          parent = descendants.get(parent)!.parent;
        }
      }
      const modelSelections: NonNullable<RunOutcome['modelSelections']> = [];
      for (const event of result.events ?? []) {
        if (!record(event)) continue;
        if (event.type === 'request/header' && record(event.data)) {
          const header = record(event.data.header) ? event.data.header : undefined;
          const config = header && record(header.config) ? header.config : undefined;
          if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
            modelSelections.push({ provider: config.provider, model: config.model,
              ...(typeof config.reasoningEffort === 'string' ? { reasoningEffort: config.reasoningEffort } : {}) });
          }
          continue;
        }
        if (event.type !== 'model/selection' || !record(event.data)) continue;
        const { provider, model: modelId, reasoningEffort } = event.data;
        if (typeof provider !== 'string' || typeof modelId !== 'string') continue;
        modelSelections.push({ provider, model: modelId,
          ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}) });
      }
      const distinct = [...new Map(modelSelections.map((item) =>
        [`${item.provider}\u0000${item.model}\u0000${item.reasoningEffort ?? ''}`, item])).values()];
      const manifest = await readWorkerManifest(workspace, finalResponse, cwd);
      // 无 manifest 时按目标 §6 从最终回复回退提取角色判断（与 worker.ts 无 manifest 分支同口径）。
      const manifestlessJudgments = manifest ? undefined : extractClinicalRoleJudgmentsFromText(finalResponse);
      const base: RunOutcome = manifest
        ? {
            status: manifest.status,
            finalResponse: manifest.summary,
            sessionId: result.sessionId,
            artifacts: manifest.artifacts,
            ...(manifest.clinicalRoleJudgments !== undefined ? { clinicalRoleJudgments: manifest.clinicalRoleJudgments } : {}),
            finishReason,
            ...(manifest.status === 'failed' ? { error: manifest.summary || 'WORKER_REPORTED_FAILURE' } : {}),
          }
        : {
            status: 'succeeded',
            finalResponse,
            sessionId: result.sessionId,
            artifacts: [],
            ...(manifestlessJudgments !== undefined ? { clinicalRoleJudgments: manifestlessJudgments } : {}),
            finishReason,
          };
      return {
        ...base,
        exitProven: true,
        cleanedUp: true,
        ...(consumedThrough !== undefined ? { consumedThrough } : {}),
        modelSelections: distinct,
        descendantsDone: !invalidDescendantEvidence && [...descendants.values()].every((entry) => entry.done),
      };
    })();

    if (progressHandle !== undefined) {
      void outcome.then((finished) => {
        progressHandle?.onExit({
          ok: finished.status === 'succeeded',
          contributions: Array.isArray(finished.artifacts) ? finished.artifacts.length : 0,
        });
      }, () => progressHandle?.onExit({ ok: false, contributions: 0 }))
        .catch(() => undefined)
        .finally(() => { if (progressTimer !== undefined) clearInterval(progressTimer); });
    }
    return {
      launchId: resolvedLaunchId,
      fencingToken: resolvedFencing,
      outcome,
      process: {
        pid,
        identity: `${pid}:${resolvedLaunchId}`,
        mode: 'child-process',
        // A2: the supervisor's control file is the cross-restart read model. Persisting its path
        // lets a restarted control plane read live accounting / drain records without an OS handle.
        ...(winLaunch ? { domainControlPath: join(jobDir, DOMAIN_CONTROL_FILE) } : {}),
      },
    };
  }

  async cancel(launchId: string): Promise<boolean> {
    const preparing = this.launches.cancel(launchId);
    const active = this.active.get(launchId);
    if (active) return active.stop();
    if (preparing) return false;
    return this.readEvidence(launchId) ?? false;
  }

  /** 确定性收尾：直接终止本执行器拥有的每一个子进程句柄，不等杀树预算、也不要求停树证明。
   *  `cancel()` 给不出「绝无残留」的保证——它只等一个预算，退出未被证明时保留所有权；而进程关闭
   *  与测试收尾必须能保证「没有 worker 比执行器活得更久」（REG-08：孤儿持有 stdio 管道，会让宿主
   *  进程的事件循环排不空）。收尾不是证据：退出证明仍只由正常的 settle() 路径记录。 */
  async close(): Promise<void> {
    const owned = [...this.active.values()];
    for (const entry of owned) {
      try { entry.child.kill('SIGKILL'); } catch { /* already gone */ }
    }
    await Promise.all(owned.map((entry) =>
      observeWithin(entry.exited.then(() => undefined), this.config.killTimeoutMs ?? 5000, undefined)));
  }
}

export { RESULT_FILE };