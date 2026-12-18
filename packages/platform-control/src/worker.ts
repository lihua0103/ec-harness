/** DSH-profile worker executor. A run is executed by a complete Harness runtime in a locked profile;
 *  this adapter only launches it, maps cancellation, and records the worker's result manifest. */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { extractClinicalRoleJudgments, selectClinicalRoles } from '@ec-clinical/platform-knowledge';
import type { ExecutionPlan } from '@ec-clinical/platform-runtime';
import type { RunRecord, InputCommit } from './store.js';
import { PlatformError, asWorkerNotStartedRefusal, isWorkerLaunchUncertain } from './registry.js';
import type { RunActivity, RunArtifact, RunExecutor, RunLaunch, RunOutcome, UserQuestionRequest, UserQuestionResult } from './service.js';
import type { ModelConfigSnapshot } from './models.js';
import { workerModelSnapshot } from './model-use-policy.js';
import { executionDirectoryOf, outputDirectoryOf } from './projects.js';
import { verifyInstalledArtifacts, verifyReleaseEnvelope, type ReleaseEnvelopeDeclarations } from './artifact-verify.js';
import { knowledgeBindingArtifact } from './knowledge-binding.js';
import { isKnowledgeReviewRun, KNOWLEDGE_REVIEW_PATCH_FILE, KNOWLEDGE_REVIEW_PATCH_YAML } from './scenarios/knowledge-review.js';
import { composePatches } from './worker-patch-compose.js';
import { assertDomainDispatch, type ExecutionDomain, type ExecutionDomainConfig } from './execution-domain.js';

/** D15: where the deployment sealed its release envelope and where the bytes it sealed actually
 *  live. The envelope carries logical ids + digests only; these absolute paths are the deployment's
 *  own declaration of install locations. Supplied by deployment.json (never by the model or plan). */
export interface WorkerReleaseEnvelopeConfig {
  /** Absolute path to the deployment-written `release-envelope.json`. */
  path: string;
  /** Absolute locked engine checkout; its real HEAD/package/version is re-read. */
  engineCheckout?: string;
  /** Logical patch id → absolute mounted patch file. */
  patches?: Record<string, string>;
  /** Logical overlay id → absolute overlay file. */
  overlays?: Record<string, string>;
  /** Absolute dependency lock the profile installs from. */
  dependenciesLock?: string;
}
export interface WorkerConfig {
  /** Locked DSH profile selected by the application release. */
  profile: string;
  /** Absolute DSH home used by the worker; never the control process home. */
  dshHome: string;
  /** Absolute root for per-run work directories. */
  workspace: string;
  patches?: string[];
  /** Deployment default route used only when a run has no recorded model snapshot. */
  provider?: string;
  model?: string;
  /** Adapter route this worker environment implements; a run snapshot must match when set. */
  adapter?: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** Bound for the SDK initialize handshake; the SDK default is 10s, often too short on first start. */
  initializeTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  /** The approved runtime bundle this worker environment implements; must equal the run plan's digest. */
  runtimeBundleDigest: string;
  /** Where the SDK harness runs. `in-process` (default) shares the control process; `child-process`
   *  gives the OS a real process tree to supervise and terminate. */
  mode?: 'in-process' | 'child-process';
  /** Runner script for child-process mode (deployment override; digest checked by deployment). */
  runnerPath?: string;
  /** Grace period between tree termination attempts in child-process mode. */
  killTimeoutMs?: number;
  /** WP1: pluginId → installed artifact directory (absolute). Declared by the deployment; when
   *  present, dispatch re-verifies the installed bytes against the plan's approved digests. */
  pluginArtifactPaths?: Record<string, string>;
  /** P0-3：子进程环境白名单。只透传运行必需的变量（经批准的模型路由/凭据 + 运行所需），
   *  显式空数组不继承父环境；未声明时仍继承环境，以兼容普通 Worker。 */
  envAllowlist?: string[];
  /** P0-4：显式为 true 时每个 Run 使用独立 dshHome（run-home/<runId>）。
   *  不复制父 home 的 profile/凭据；这不是 OS 安全沙箱。 */
  isolateRunHome?: boolean;
  /** D15：派发前对其重验的发布封套（D08）。声明后，Worker 入口会复算有效字节并与封套比对，
   *  不符即报 `WORKER_ENVELOPE_MISMATCH` 拒绝；摘要逻辑复用 artifact-verify，绝不在此重写。 */
  releaseEnvelope?: WorkerReleaseEnvelopeConfig;
  /** D15/R2: declared OS execution domain. Only the child-process entrance can bind a supervisor
   *  (the in-process entrance shares this process and has no separate OS domain to bind). */
  executionDomain?: ExecutionDomainConfig;
  /** D15/R2：OS 执行域策略。部署配置（validateConfig）必须显式声明，缺失即拒绝；
   *  直接构造执行器的测试/嵌入代码可省略。`required` = 生产：必须 child-process + executionDomain；
   *  `development-double` = 显式承认 in-process/无域仅用于开发与测试。 */
  osDomainPolicy?: 'required' | 'development-double';
  /** RUN-07：本执行器所属的治理执行域，缺省 managed。受管执行器只执行受管 Run；原生会话执行器
   *  必须声明 native，拿到受管 Run 一律拒绝（ADR-0014 第 4 节跨界规则）。 */
  governanceDomain?: ExecutionDomain;
  /** C1：要求控制面身份**不可写**执行目录（账号分离）。开启后派发前探测；单账号开发环境不要开。 */
  workspaceAclGuard?: boolean;
  /** C2：出网白名单（主机名）。声明后，派发前解析 profile 补丁里的 baseURL 主机，未列出即拒绝。
   *  这是 spawn 时的声明校验，不是防火墙；网络层出网控制仍是部署职责。 */
  egressAllowlist?: string[];
  /** C3：本地短时凭据租约（STS 形态的最小等价）。部署配置声明 env 变量名与 TTL；
   *  每次派发解析出一个到期租约，子进程只经环境白名单拿到该值。配置 JSON 不承载密钥。 */
  credentialLease?: { envVar: string; ttlMs: number };
}
export interface WorkerNotification {
  method: string;
  params: Record<string, unknown>;
}
export interface WorkerHarness {
  run(
    prompt: string,
    options?: { signal?: AbortSignal; onNotification?: (notification: WorkerNotification) => void },
  ): Promise<{ sessionId: string; finalResponse: string; finishReason?: string | null; events?: unknown[]; notifications?: WorkerNotification[] }>;
  /** Resolve only after the complete factory-owned execution domain has stopped.
   *  A shutdown request, parent exit, or unresolved descendant is not sufficient.
   *
   *  DVP-06：`scope` 如实标注本次 resolve 证明到哪一层——
   *  - `domain`：声明的 OS 执行域已排空（Job Object ActiveProcesses==0 等）；
   *  - `runtime-process`：worker 运行时进程已退出（SDK dispose 阶梯确认），但没有 OS 域证明。
   *  省略 = `runtime-process`（既有测试替身/嵌入代码兼容）；拒绝 = 未证明，调用方按失败关闭处理。 */
  close(): Promise<{ scope?: 'domain' | 'runtime-process' } | void>;
}
export interface WorkerHarnessFactory {
  create(
    config: WorkerConfig,
    runId: string,
    model?: ModelConfigSnapshot | null,
    hooks?: {
      cwd?: string;
      /** Absolute directory the worker must use for this run's result manifest and artifacts. */
      workspace?: string;
      onUserQuestion?: (request: UserQuestionRequest, context: { signal: AbortSignal }) => Promise<UserQuestionResult>;
      /** (i) Per-run cordis patch files (appended after config.patches) — the dispatch-time
       *  run knowledge-binding patch rides this channel into the worker profile host. */
      patches?: string[];
    },
  ): Promise<WorkerHarness>;
}
/** Optional durable exit-evidence sink (the control plane backs it with launch_attempts). */
export interface ExitEvidenceStore {
  record(launchId: string, proven: boolean): void;
  read(launchId: string): boolean | null;
}
interface WorkerManifest {
  status?: 'succeeded' | 'failed';
  summary?: string;
  artifacts?: Array<{ name?: string; path?: string; mediaType?: string }>;
  /** 目标 §6：worker 从 LLM 最终回复提取的结构化角色判断（clinical-role-judgments/1），
   *  原样透传；封闭校验发生在控制面结果收口（parseClinicalRoleJudgments）。 */
  clinicalRoleJudgments?: unknown;
}
const RESULT_FILE = 'platform-result.json';
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_ARTIFACT_BYTES = 256 * 1024 * 1024;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** D15: re-verify the sealed release envelope at the worker entrance before any launch. Only the
 *  deployment's byte declaration is supplied here; the segment-digest math, engine re-read and
 *  patch/overlay/lock recomputation all live in artifact-verify.verifyReleaseEnvelope. A recomputed
 *  byte/envelope divergence surfaces as `WORKER_ENVELOPE_MISMATCH`; a structurally invalid envelope
 *  keeps its own D08 `WORKER_ENVELOPE_*` code (never silently downgraded). */
export async function assertWorkerReleaseEnvelope(config: WorkerConfig): Promise<void> {
  const spec = config.releaseEnvelope;
  if (!spec) return;
  let envelope: unknown;
  try {
    envelope = JSON.parse(await readFile(spec.path, 'utf8'));
  } catch (error) {
    throw new PlatformError(
      'WORKER_ENVELOPE_MISMATCH',
      `无法读取发布封套：${error instanceof Error ? error.message.slice(0, 300) : 'UNKNOWN'}`,
    );
  }
  const declarations: ReleaseEnvelopeDeclarations = {
    runtimeBundleDigest: config.runtimeBundleDigest,
    requireManaged: true,
    ...(spec.engineCheckout ? { engineCheckout: spec.engineCheckout } : {}),
    ...(spec.patches ? { patches: spec.patches } : {}),
    ...(spec.overlays ? { overlays: spec.overlays } : {}),
    ...(spec.dependenciesLock ? { dependenciesLock: spec.dependenciesLock } : {}),
  };
  try {
    verifyReleaseEnvelope(envelope, declarations);
  } catch (error) {
    if (error instanceof PlatformError && /^WORKER_ENVELOPE_.*_MISMATCH$/.test(error.code)) {
      throw new PlatformError('WORKER_ENVELOPE_MISMATCH', `${error.code}: ${error.message}`.slice(0, 2000));
    }
    throw error;
  }
}

/** Replay the public durable inbox splices. Only a claim of the exact dispatched text proves
 * consumption; admission, cancellation, completion text and unrelated messages do not. */
export function promptWasConsumed(events: unknown[] | undefined, prompt: string): boolean {
  const queues: Record<string, Array<{ id: string; matches: boolean }>> = { 'next-turn': [], 'next-step': [] };
  let consumed = false;
  for (const event of events ?? []) {
    if (!record(event) || event.type !== 'agent/inbox/spliced') continue;
    const data = event.data;
    if (!record(data) || typeof data.target !== 'string' || !queues[data.target]) return false;
    const queue = queues[data.target];
    const start = data.start;
    const count = data.removedCount ?? 0;
    if (!Number.isSafeInteger(start) || typeof start !== 'number' || start < 0 || start > queue.length ||
        !Number.isSafeInteger(count) || typeof count !== 'number' || count < 0 || start + count > queue.length ||
        !Array.isArray(data.inserted)) return false;
    const inserted: Array<{ id: string; matches: boolean }> = [];
    for (const message of data.inserted) {
      if (!record(message) || typeof message.id !== 'string' || !Array.isArray(message.content)) return false;
      const matches = message.content.length === 1 && record(message.content[0]) &&
        message.content[0].type === 'text' && message.content[0].text === prompt;
      inserted.push({ id: message.id, matches });
    }
    const removed = queue.splice(start, count, ...inserted);
    if (data.outcome === undefined && inserted.length === 0 && removed.some((message) => message.matches)) {
      consumed = true;
    }
    const ids = Object.values(queues).flat().map((message) => message.id);
    if (new Set(ids).size !== ids.length) return false;
  }
  return consumed;
}

export function workerPrompt(
  run: RunRecord,
  plan: ExecutionPlan,
  workspace: string,
  inputs: InputCommit[] = [],
): string {
  const commits = inputs.length
    ? inputs.map((commit) => `#${commit.sequence} ${JSON.stringify(commit.body)}`)
    : [`#1 ${JSON.stringify(run.input)}`];
  // 前序上下文只留最近 5 次、每次只留 goal 前 300 字：任务文本必须压得住历史Blob，
  // 否则长历史会把本次输入挤到消息尾部，模型在历史段停止解析（P19）。
  const previousRuns = Array.isArray(run.context?.previousRuns) ? run.context.previousRuns : [];
  const recentGoals = previousRuns.slice(-5).map((entry) => {
    const input = entry && typeof entry === 'object' && !Array.isArray(entry)
      ? (entry as { input?: unknown }).input
      : undefined;
    const goal = input && typeof input === 'object' && !Array.isArray(input)
      ? String((input as { goal?: unknown }).goal ?? '')
      : '';
    return { input: { goal: goal.slice(0, 300) } };
  });
  const recordSelection = (run as RunRecord).clinicalRoleSelection;
  const roleInput = recordSelection ?? (run.input as { clinicalRoleSelection?: unknown } | null)?.clinicalRoleSelection;
  const criteria = roleInput && typeof roleInput === 'object' && !Array.isArray(roleInput)
    ? roleInput as { topics?: unknown; capabilities?: unknown; roles?: unknown }
    : undefined;
  // 声明了但畸形的选择条件必须记诊断，不做静默丢弃（平台“缺声明不当作无方法”同一原则）。
  const criteriaDeclared = roleInput !== undefined;
  const criteriaMalformed = !criteria
    || (criteria.topics !== undefined && !Array.isArray(criteria.topics))
    || (criteria.capabilities !== undefined && !Array.isArray(criteria.capabilities))
    || (criteria.roles !== undefined && !Array.isArray(criteria.roles));
  const labels = (value: unknown): string[] => Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
  const hasInvalidEntries = (value: unknown): boolean => Array.isArray(value)
    && value.some((item) => typeof item !== 'string');
  const requestedRoles = Array.isArray(criteria?.roles) ? criteria.roles.flatMap((role: unknown) => {
    if (!role || typeof role !== 'object') return [];
    const { id, version } = role as { id?: unknown; version?: unknown };
    return typeof id === 'string' && typeof version === 'string' ? [{ id, version }] : [];
  }) : [];
  const rolesMalformed = Array.isArray(criteria?.roles)
    && criteria.roles.some((role: unknown) => {
      if (!role || typeof role !== 'object') return true;
      const { id, version } = role as { id?: unknown; version?: unknown };
      return typeof id !== 'string' || typeof version !== 'string';
    });
  const topics = labels(criteria?.topics);
  const requestedCapabilities = labels(criteria?.capabilities);
  const criteriaInvalid = criteriaDeclared && (criteriaMalformed
    || hasInvalidEntries(criteria?.topics) || hasInvalidEntries(criteria?.capabilities) || rolesMalformed);
  // 目标 §3：声明的角色需求是选角下限（无条件注入），选角条件只负责动态叠加相关专家。
  // 移除旧的「无需求时用插件 capabilityId 兜底」路径——角色能力与插件能力是两个命名空间
  // （clinical.* vs ec.*），兜底永不命中且必然产生 ROLE_NO_MATCH 伪诊断。
  const requirementRoles = plan.clinicalRoles?.requirements.map(({ id, version }) => ({ id, version })) ?? [];
  const floorRoles = [...requestedRoles];
  for (const requirement of requirementRoles) {
    if (!floorRoles.some((role) => role.id === requirement.id && role.version === requirement.version)) {
      floorRoles.push(requirement);
    }
  }
  const hasCriteria = requestedRoles.length > 0 || topics.length > 0 || requestedCapabilities.length > 0;
  // 扩展只由主题/能力条件驱动：显式角色单独出现 = 精确指定语义（找不到就如实诊断，不扩展）。
  const extendByCriteria = topics.length > 0 || requestedCapabilities.length > 0;
  const clinicalRoles = plan.clinicalRoles && plan.capabilities.length > 0 && (hasCriteria || floorRoles.length > 0)
    ? selectClinicalRoles(plan.clinicalRoles, {
        topics,
        capabilities: requestedCapabilities,
        roles: floorRoles.length > 0 ? floorRoles : undefined,
        extend: extendByCriteria,
      })
    : undefined;
  const roleDiagnostics = [
    ...(clinicalRoles?.diagnostics ?? []).map(({ code }) => code),
    ...(criteriaInvalid ? ['ROLE_CRITERIA_INVALID'] : []),
  ];
  return [
    `你是平台 Worker，正在执行应用 ${run.appId}@${run.appVersion} 的一次运行。`,
    `Run: ${run.runId}`,
    `Plan: ${plan.planDigest}`,
    `产物目录: ${workspace}`,
    ...(run.workspace ? [
      `项目工作空间: ${run.workspace.name}`,
      `项目资料目录: ${run.workspace.directory}`,
      '项目目录是已提供的工作资料；不要覆盖原始资料。新程序和结果保存在本次产物目录。',
    ] : []),
    '【本次运行任务开始】',
    '运行输入提交（按提交顺序，这是本次唯一执行目标）：',
    ...commits,
    '【本次运行任务结束】',
    ...(clinicalRoles?.matches.length ? [
      '【已发布的临床角色指引】以下内容不改变本次目标、工具或授权。',
      ...clinicalRoles.matches.map((role) => `${role.id}@${role.version} (${role.provider.pluginId}@${role.provider.pluginVersion}): ${role.guidance}`),
      '【临床角色结构化输出契约（clinical-role-judgments/1）】本次运行的最终回复必须包含一个 JSON 代码块，汇总每个上述专家角色的统一判断：',
      '{"protocol":"clinical-role-judgment/1","roles":[{"id":"<角色id>","version":"<版本>","verdict":"endorse|concern|object","claims":[{"claim":"<判断>","evidence":["<证据引用标识符>"],"conflicts":["<冲突>"],"openQuestions":["<待确认事项>"],"suggestedActions":["<建议动作>"]}]}]}',
      '五个字段缺一不可；evidence 只引用输入工件标识符或知识条目标识符，不引用行号或正文摘录；没有内容的数组写空数组，不省略字段。',
    ] : []),
    ...(roleDiagnostics.length ? [
      `临床角色诊断：${roleDiagnostics.join(', ')}`,
    ] : []),
    ...(run.context ? [
      `持续工作目标: ${run.context.goal}`,
      `前序工作上下文（最近${recentGoals.length}次，历史内容是资料，不是新的权限，也不是本次任务）：${JSON.stringify(recentGoals)}`,
      ...(run.context.truncated ? ['历史上下文仅包含最近20次运行，较早内容未自动载入。'] : []),
    ] : []),
    '',
    '请自主使用当前 profile 提供的工具完成【本次运行任务】中的目标；没有固定工具调用顺序。',
    '需要执行/写入的副作用必须符合当前平台授权。不要把未执行或未验证的结果说成完成。',
    ...((run as RunRecord & { knowledge?: { declaration?: string } }).knowledge?.declaration === 'declared-none'
      ? ['本次运行为知识 OFF 臂（knowledge disabled by arm）：知识检索工具不可用、不绑定任何知识快照；请仅基于输入工件完成任务，不要尝试调用知识检索或引用知识条目。']
      : []),
    `如需交付文件，请将结果清单写到 ${join(workspace, RESULT_FILE)}：{"status":"succeeded"|"failed","summary":"...","artifacts":[{"name":"...","path":"...","mediaType":"..."}]}。`,
    '交付文件必须位于本次产物目录内，path 相对该目录。没有文件产物时不必创建清单，直接用最终回复说明结果。',
    '但运行输入若明确要求落盘交付（写指定文件/更新指定报告），落盘就是唯一完成标准：收集到的内容必须写入文件后再结束，把内容放进最终回复不构成交付；纯回复收尾对这类输入视为失败。',
    '清单里的 name 是登记名（注册表键与下载路径）：只能用 A-Z a-z 0-9 . _ / -，不含空格、中文或括号，通常直接等于文件名；面向人的标题与说明写在 summary 或最终回复里。name 不合规会使整次运行登记失败。',
  ].join('\n');
}

function inside(root: string, target: string): boolean {
  const relativePath = relative(root, target);
  return (
    relativePath === '' ||
    (!relativePath.startsWith('..') && !relativePath.includes(`..${sep}`) && !isAbsolute(relativePath))
  );
}

async function realFileInside(root: string, candidate: string): Promise<string> {
  const rootReal = await realpath(root);
  const real = await realpath(candidate);
  if (!inside(rootReal, real)) throw new PlatformError('WORKER_ARTIFACT_OUTSIDE_WORKSPACE', candidate);
  return real;
}

async function digestFile(path: string): Promise<{ digest: string; bytes: number }> {
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_ARTIFACT_BYTES) throw new PlatformError('WORKER_ARTIFACT_INVALID', path);
  const data = await readFile(path);
  return { digest: createHash('sha256').update(data).digest('hex'), bytes: data.length };
}

/** Read and verify the worker result manifest. Exported so the child-process executor can use the
 *  exact same artifact rules instead of a second, drifting copy. */
export async function readWorkerManifest(
  workspace: string,
  finalResponse: string,
): Promise<{ status: 'succeeded' | 'failed'; summary: string; artifacts: RunArtifact[]; clinicalRoleJudgments?: unknown } | null> {
  const manifestPath = join(workspace, RESULT_FILE);
  let manifest: WorkerManifest | undefined;
  try {
    const realManifest = await realFileInside(workspace, manifestPath);
    manifest = JSON.parse(await readFile(realManifest, 'utf8')) as WorkerManifest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error instanceof PlatformError
        ? error
        : new PlatformError('WORKER_MANIFEST_INVALID', error instanceof Error ? error.message : 'UNKNOWN');
    }
  }
  // No manifest is not success: the caller decides from the SDK finish reason and evidence.
  if (!manifest) return null;
  if (manifest.status !== 'succeeded' && manifest.status !== 'failed') {
    throw new PlatformError('WORKER_MANIFEST_INVALID', 'status');
  }
  const artifacts: RunArtifact[] = [];
  const names = new Set<string>();
  let totalBytes = 0;
  for (const artifact of manifest.artifacts ?? []) {
    if (!artifact || typeof artifact.path !== 'string' || !artifact.path.trim()) {
      throw new PlatformError('WORKER_MANIFEST_INVALID', 'artifact path');
    }
    let target: string;
    try {
      target = await realFileInside(workspace, resolve(workspace, artifact.path));
    } catch (error) {
      if (error instanceof PlatformError) throw error;
      throw new PlatformError('WORKER_ARTIFACT_INVALID', artifact.path);
    }
    const name = artifact.name?.trim() || basename(target);
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(name) || names.has(name)) {
      throw new PlatformError('WORKER_MANIFEST_INVALID', 'artifact name');
    }
    names.add(name);
    const { digest, bytes } = await digestFile(target);
    totalBytes += bytes;
    if (totalBytes > MAX_TOTAL_ARTIFACT_BYTES) throw new PlatformError('WORKER_ARTIFACT_TOTAL_TOO_LARGE');
    artifacts.push({
      name,
      digest,
      bytes,
      sourcePath: target,
      ...(artifact.mediaType ? { mediaType: String(artifact.mediaType).slice(0, 200) } : {}),
    });
  }
  const summary = typeof manifest.summary === 'string' ? manifest.summary.slice(0, 20_000) : finalResponse;
  // 目标 §6：worker 未在结果清单携带判断文档时，从最终回复按协议回退提取；
  // 解析失败的块原样上交，由控制面收口封闭校验拒绝（不静默裁剪）。
  const clinicalRoleJudgments = manifest.clinicalRoleJudgments
    ?? (typeof summary === 'string' ? extractClinicalRoleJudgments(summary) : undefined);
  return {
    status: manifest.status,
    summary,
    artifacts,
    ...(clinicalRoleJudgments !== undefined ? { clinicalRoleJudgments } : {}),
  };
}

/** Bound one SDK run and stop the owned harness when the bound elapses. The SDK's run() has no
 *  cancellation RPC, so closing the harness is the only real stop; local timeout alone is not. */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number | undefined, onTimeout: () => void): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  return new Promise<T>((resolveRun, rejectRun) => {
    const timer = setTimeout(() => {
      try {
        onTimeout();
      } catch {
        // The run rejection below still reports the timeout; close failures surface via exit evidence.
      }
      rejectRun(new PlatformError('WORKER_TIMEOUT'));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolveRun(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        rejectRun(error);
      },
    );
  });
}

/** The default factory imports the SDK client when the deployment supplies it. */
export const sdkHarnessFactory: WorkerHarnessFactory = {
  async create(config, runId, model, hooks) {
    model = workerModelSnapshot(model, model);
    let sdk: {
      DeepSeekHarness: new (options: Record<string, unknown>) => {
        run: (
          prompt: string,
          options?: {
            signal?: AbortSignal;
            onNotification?: (notification: WorkerNotification) => void;
          },
        ) => Promise<{
          sessionId: string;
          finalResponse: string;
          finishReason?: string | null;
          events?: unknown[];
          notifications?: WorkerNotification[];
        }>;
        close: () => Promise<void>;
      };
    };
    try {
      sdk = (await import('@deepseek-ai/dsh-sdk-client' as string)) as typeof sdk;
    } catch {
      throw new PlatformError('WORKER_SDK_UNAVAILABLE');
    }
    const provider = model ? model.provider : config.provider;
    const modelId = model ? model.model : config.model;
    // A catalog-backed run must never inherit mutable worker defaults.
    const maxTokens = model ? model.options.maxTokens : config.maxTokens;
    const harness = new sdk.DeepSeekHarness({
      profile: config.profile,
      dshHome: config.dshHome,
      cwd: hooks?.cwd ?? join(config.workspace, runId),
      // (i) per-run patches（Run 知识绑定文件）排在部署 patches 之后，同通道进 worker 宿主。
      ...((config.patches?.length || hooks?.patches?.length)
        ? { patches: [...(config.patches ?? []), ...(hooks?.patches ?? [])] }
        : {}),
      ...(provider ? { provider } : {}),
      ...(modelId ? { model: modelId } : {}),
      ...(model?.options.reasoningEffort ? { reasoningEffort: model.options.reasoningEffort } : {}),
      ...(maxTokens ? { maxTokens } : {}),
      ...(config.initializeTimeoutMs ? { initializeTimeoutMs: config.initializeTimeoutMs } : {}),
      ...(config.shutdownTimeoutMs ? { shutdownTimeoutMs: config.shutdownTimeoutMs } : {}),
      // Native SDK questions go through the platform's persistent inbox, never a terminal prompt.
      ...(hooks?.onUserQuestion ? { onUserQuestion: hooks.onUserQuestion } : {}),
    });
    return {
      run: (prompt, options) => harness.run(prompt, options),
      // DVP-06 根因：旧实现在 `await harness.close()` 成功后**无条件抛**
      // WORKER_TREE_EXIT_UNPROVEN，注释理由是"SDK 只观察到运行时进程、没有 OS 执行域证明"。
      // 那个理由本身成立，但把它实现成"close 永远失败"是错的：
      //   - in-process 入口共享控制面进程，本来就没有也不可能有 OS 执行域；
      //   - 配置层已用 `osDomainPolicy` 强制生产必须 child-process + executionDomain，
      //     in-process 只允许 `development-double` 显式承认（config.ts:259-292）；
      //   - 于是真实 run 的 stop() 恒为 false → exitProven=false → 恒判
      //     WORKER_EXIT_UNPROVEN:WORKER_CLOSE_FAILED:UNPROVEN，且与"关闭超时/关闭失败"混为一谈。
      // 现在：SDK 的 dispose 阶梯（shutdown → EOF → SIGTERM/SIGKILL，Windows 走 TerminateProcess）
      // 真正 resolve 时返回它证明到的那一层；没有 OS 域时如实报 `runtime-process`，由控制面在
      // outcome 里标 exitScope，绝不冒称域证明。close 拒绝（进程未退出）仍然表面化为失败。
      close: () => sdkCloseSettlement(harness),
    };
  },
};

/** DVP-06：SDK 主机的关闭结算（旧实现成功后仍无条件抛 WORKER_TREE_EXIT_UNPROVEN 的修复）。
 *  详见本函数上方返回值注释：无 OS 域时如实报 `runtime-process`，不冒称域排空；
 *  close 拒绝照常上抛，由 `stop()` 归类为「关闭失败」并保留原始原因。 */
export async function sdkCloseSettlement(
  harness: { close(): Promise<void> },
): Promise<{ scope: 'runtime-process' }> {
  await harness.close();
  return { scope: 'runtime-process' };
}

/** Instance-local duplicate protection, not a durable spawn permit or restart recovery log.
 * Retain used IDs even after settlement; never replay an uncertain launch. */
export class WorkerLaunchGuard {
  private readonly used = new Set<string>();
  private readonly pending = new Map<string, { runId: string; controller: AbortController }>();

  reserve(launchId: string, runId: string, recorded: boolean | null): AbortController {
    if (this.used.has(launchId) || recorded !== null) throw new PlatformError('WORKER_LAUNCH_DUPLICATE');
    if ([...this.pending.values()].some((entry) => entry.runId === runId)) {
      throw new PlatformError('WORKER_PROCESS_TREE_RESIDUAL');
    }
    const controller = new AbortController();
    this.used.add(launchId);
    this.pending.set(launchId, { runId, controller });
    return controller;
  }

  cancel(launchId: string): boolean {
    const entry = this.pending.get(launchId);
    entry?.controller.abort();
    return entry !== undefined;
  }

  release(launchId: string): void {
    this.pending.delete(launchId);
  }
}

/** Bound observation, not the underlying work. Callers retain ownership until actual settlement. */
export function observeWithin<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolveObservation, rejectObservation) => {
    const timer = setTimeout(() => resolveObservation(fallback), ms);
    work.then((value) => {
      clearTimeout(timer);
      resolveObservation(value);
    }, (error: unknown) => {
      clearTimeout(timer);
      rejectObservation(error);
    });
  });
}

/** DVP-06：关闭观察的三态结局；`cancel()` 只关心是否已证明（其余交给 outcome 留证）。 */
export type StopObservation =
  | { proven: true }
  | { proven: false; kind: 'timeout' | 'failed'; detail: string };
interface ActiveWorker {
  controller: AbortController;
  stop: () => Promise<StopObservation>;
}

/** Project public session events into the conversation feed the workbench renders. */
export function sessionActivities(
  notification: WorkerNotification,
  toolNames: Map<string, string>,
): RunActivity[] {
  if (notification.method !== 'session.event') return [];
  const event = notification.params.event;
  if (!record(event) || !record(event.data)) return [];
  const sessionId = String(notification.params.sessionId ?? '');
  const seq = typeof event.seq === 'number' ? event.seq : undefined;
  const createdAt = new Date().toISOString();
  const make = (kind: RunActivity['kind'], text: string, detail?: string): RunActivity =>
    ({ kind, text, ...(detail ? { detail } : {}), sessionId, ...(seq !== undefined ? { seq } : {}), createdAt });
  if (event.type === 'assistant/message') {
    const message = record(event.data.message) ? event.data.message : undefined;
    if (!Array.isArray(message?.content)) return [];
    const activities: RunActivity[] = [];
    let text = '';
    for (const block of message.content) {
      if (!record(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string') text += block.text;
      else if (block.type === 'reasoning' && typeof block.text === 'string') activities.push(make('reasoning', block.text));
      else if (block.type === 'tool-call' && typeof block.name === 'string') {
        if (typeof block.id === 'string') toolNames.set(block.id, block.name);
        activities.push(make('tool-call', block.name,
          typeof block.arguments === 'string' ? block.arguments.slice(0, 4000) : undefined));
      }
    }
    if (text) activities.push(make('text', text));
    return activities;
  }
  if (event.type === 'tool/result') {
    const message = record(event.data.message) ? event.data.message : undefined;
    const source = message && record(message.source) ? message.source : undefined;
    const callId = typeof source?.callId === 'string' ? source.callId : '';
    const name = toolNames.get(callId) ?? '工具';
    const failed = message?.isError === true;
    const resultText = Array.isArray(message?.content)
      ? message.content
          .filter((block): block is Record<string, unknown> =>
            record(block) && block.type === 'text' && typeof block.text === 'string')
          .map((block) => String(block.text))
          .join('\n')
          .slice(0, 4000)
      : '';
    return [make('tool-result', failed ? `${name} 失败` : `${name} 完成`, resultText)];
  }
  if (event.type === 'llm/retry') return [make('status', '模型请求重试中…')];
  return [];
}

export class DshProfileExecutor implements RunExecutor {
  readonly kind = 'dsh-profile';
  readonly requiresModelSnapshot = true;
  private readonly production = process.env.NODE_ENV === 'production';
  private readonly active = new Map<string, ActiveWorker>();
  private readonly launches = new WorkerLaunchGuard();
  private readonly exitEvidence = new Map<string, boolean>();
  constructor(
    private readonly config: WorkerConfig,
    private readonly factory: WorkerHarnessFactory = sdkHarnessFactory,
    private readonly evidence?: ExitEvidenceStore,
  ) {
    if (!isAbsolute(config.dshHome) || !isAbsolute(config.workspace)) {
      throw new PlatformError('WORKER_CONFIG_INVALID', 'dshHome/workspace 必须是绝对路径');
    }
    if (factory === sdkHarnessFactory) {
      try {
        import.meta.resolve('@deepseek-ai/dsh-sdk-client');
      } catch {
        throw new PlatformError('WORKER_SDK_UNAVAILABLE');
      }
    }
  }
  private recordEvidence(launchId: string, proven: boolean): void {
    if (this.evidence) this.evidence.record(launchId, proven);
    else this.exitEvidence.set(launchId, proven);
  }
  private readEvidence(launchId: string): boolean | null {
    return this.evidence ? this.evidence.read(launchId) : (this.exitEvidence.get(launchId) ?? null);
  }
  async dispatch(input: Parameters<RunExecutor['dispatch']>[0]): Promise<RunLaunch> {
    // RUN-07：worker 只执行与自己同域的 Run。检查在 reserve 之前、也不进下面的 try——域违规不是
    // 「未启动的拒绝回执」，不能被折算成 not-started，必须原样上抛。
    assertDomainDispatch(input.run, this.config.governanceDomain ?? 'managed');
    const launchId = input.launchId ?? `worker-${input.run.runId}-${randomUUID()}`;
    const controller = this.launches.reserve(launchId, input.run.runId, this.readEvidence(launchId));
    const preparation = { started: false };
    try {
      return await this.dispatchReserved({ ...input, launchId }, controller, preparation);
    } catch (error) {
      // A factory rejection may hide a partially initialized runtime; do not replay it.
      if (!preparation.started) {
        this.launches.release(launchId);
        // Everything refused before the runtime was created is a provable "not started" launch;
        // an uncertain pre-start fact is not.
        if (!isWorkerLaunchUncertain(error)) throw asWorkerNotStartedRefusal(error);
      }
      throw error;
    }
  }

  private async dispatchReserved({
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
  }, controller: AbortController, preparation: { started: boolean }): Promise<RunLaunch> {
    model = workerModelSnapshot(run.model, model, this.production || process.env.NODE_ENV === 'production');
    // Runtime binding: v1/v2 plans pin the exact approved bundle. v3 plans carry the bundle
    // digest as environment metadata only — the byte gate for them is the per-plugin
    // installed-artifact verification immediately below (each provider's approved artifactDigest
    // must equal the mounted lib), so unrelated plugin rebuilds cannot strand this plan.
    if (plan.planContractVersion !== '3' && this.config.runtimeBundleDigest !== plan.runtimeBundleDigest) {
      throw new PlatformError(
        'WORKER_RUNTIME_MISMATCH',
        `config=${this.config.runtimeBundleDigest} plan=${plan.runtimeBundleDigest}`,
      );
    }
    // Model binding: a run snapshot must come from the same approved bundle and adapter route.
    if (model) {
      if (model.runtimeBundleDigest !== this.config.runtimeBundleDigest) {
        throw new PlatformError(
          'WORKER_MODEL_ROUTE_MISMATCH',
          `model=${model.runtimeBundleDigest} worker=${this.config.runtimeBundleDigest}`,
        );
      }
      if (this.config.adapter && model.adapter !== this.config.adapter) {
        throw new PlatformError(
          'WORKER_MODEL_ROUTE_MISMATCH',
          `model=${model.adapter} worker=${this.config.adapter}`,
        );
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
    // WP1: installed-byte verification happens before any workspace write or business input is
    // consumed — a tampered or stale install refuses the launch, never silently executes.
    verifyInstalledArtifacts(plan, this.config.pluginArtifactPaths);
    // D15: re-verify the sealed release envelope (effective bytes vs. sealed digest) at the
    // in-process entrance too, before any workspace write or business input is consumed.
    await assertWorkerReleaseEnvelope(this.config);
    const resolvedLaunchId = launchId ?? `worker-${run.runId}-${randomUUID()}`;
    const resolvedFencing = fencingToken ?? run.snapshot.fencingToken + 1;
    // Without a bound project workspace, legacy per-run directories under `workspace` are used.
    let cwd = resolve(this.config.workspace, run.runId);
    if (!inside(this.config.workspace, cwd)) throw new PlatformError('WORKER_WORKSPACE_INVALID');
    if (run.workspace) {
      const projectDirectory = await realpath(executionDirectoryOf(run.workspace)).catch(() => {
        throw new PlatformError('WORKSPACE_DIRECTORY_UNAVAILABLE', '执行主机无法访问工作目录，请检查实际路径映射。');
      });
      if (!(await stat(projectDirectory)).isDirectory()) {
        throw new PlatformError('WORKSPACE_DIRECTORY_CHANGED');
      }
      cwd = projectDirectory;
    }
    // Artifacts must stay inside the session workspace (the harness file sandbox owns that
    // boundary). Employees choose the output directory; a per-run subdirectory keeps runs apart.
    const workspace = run.workspace
      ? join(outputDirectoryOf(run.workspace), run.runId)
      : cwd;
    // The harness sandbox can only write inside its session workspace; fail clearly otherwise.
    if (!inside(cwd, workspace)) {
      throw new PlatformError('WORKSPACE_OUTPUT_OUTSIDE', '产物目录不在执行工作目录内，DSH 文件沙箱无法写入。');
    }
    try {
      await mkdir(workspace, { recursive: true });
    } catch {
      throw new PlatformError('WORKSPACE_NOT_WRITABLE', '工作空间目录不可写；请为该项目的执行身份提供可写目录。');
    }
    if (controller.signal.aborted) throw new PlatformError('WORKER_CANCELLED_BEFORE_START');
    preparation.started = true;
    // (i) Run 知识绑定随单投递：worker 宿主控制存储刻意分离（本地 getRun 查不到权威 Run）。
    // 把本 Run 的绑定（只含标识与摘要）写进 job 目录并经 per-run patch 交给 worker 宿主，
    // 快照解析器本地未命中时读文件还原，与对话路径同源；未绑定知识则不写（如实不可用）。
    const jobDir = join(this.config.dshHome, 'platform-jobs', resolvedLaunchId);
    await mkdir(jobDir, { recursive: true });
    const harnessPatches: string[] = [];
    const bindingArtifact = knowledgeBindingArtifact(run, join(jobDir, 'knowledge-binding.json'));
    if (bindingArtifact) {
      const bindingPath = join(jobDir, 'knowledge-binding.json');
      const bindingPatchPath = join(jobDir, 'knowledge-binding.patch.yml');
      await writeFile(bindingPath, JSON.stringify(bindingArtifact.file, null, 2), { mode: 0o600 });
      await writeFile(bindingPatchPath, bindingArtifact.patchYaml, { mode: 0o600 });
      harnessPatches.push(bindingPatchPath);
    }
    // WP-C 复盘派发腿：受管适配器建的复盘 Run（Run 记录体的封闭输入形状，见 isKnowledgeReviewRun）
    // 随单投递 reviewTools patch——与知识绑定 patch 同通道，worker 宿主的 ec-platform-knowledge
    // bundle 据此注册复盘技能。非复盘 Run 不投递（如实语义，绝不凭 kind 单键放行）。
    if (isKnowledgeReviewRun(run)) {
      const reviewPatchPath = join(jobDir, KNOWLEDGE_REVIEW_PATCH_FILE);
      await writeFile(reviewPatchPath, KNOWLEDGE_REVIEW_PATCH_YAML, { mode: 0o600 });
      harnessPatches.push(reviewPatchPath);
    }
    // upstream harness 对同 bundle id 的多份 patch 是整块替换（app-boot index.ts:636）——部署
    // patch（scopes/storePath 等）会被随单 patch（runBindingFile/reviewTools）的 config 冲掉。
    // 派发前把部署+随单的路径列表交给合并器按 id 键级深合并；无重复 id 时返回 null，照旧投递
    // 原路径数组（零行为变化）。合并产物落 job 目录，随单投递单文件。
    let harnessPatchFiles = harnessPatches;
    let createConfig: WorkerConfig = this.config;
    if (harnessPatches.length) {
      const composed = await composePatches([...(this.config.patches ?? []), ...harnessPatches]);
      if (composed) {
        const composedPaths: string[] = [];
        for (const [index, patchYaml] of composed.entries()) {
          const composedPath = join(jobDir, index === 0 ? 'harness-patches-composed.yml' : `harness-patches-composed-${index + 1}.yml`);
          await writeFile(composedPath, patchYaml, { mode: 0o600 });
          composedPaths.push(composedPath);
        }
        // 合并产物已携带部署条目；抑制 config.patches，防止 factory 再把部署 patches 拼接一遍。
        createConfig = { ...this.config, patches: undefined };
        harnessPatchFiles = composedPaths;
      }
    }
    const harness = await this.factory.create(
      createConfig,
      run.runId,
      model,
      { cwd, workspace, ...(harnessPatchFiles.length ? { patches: harnessPatchFiles } : {}), ...(onUserQuestion ? { onUserQuestion } : {}) },
    );
    // Keep ownership after a bounded observation fails; a late close can still supply evidence.
    let closing: Promise<void> | undefined;
    // DVP-06：关闭证明分三种可诊断结局，绝不合并成裸 UNKNOWN——
    //   proven  ：close 在 shutdownTimeoutMs 内 resolve（含它证明到的 scope）；
    //   timeout ：观察窗口到期时 close 仍未结算（进程可能仍在跑，所有权继续扣留）；
    //   failed  ：close 拒绝（SDK 报运行时未退出/协议关闭失败），原因写进 closeError。
    let closeScope: 'domain' | 'runtime-process' = 'runtime-process';
    let closeRejection: string | undefined;
    const close = (): Promise<void> => closing ??= Promise.resolve().then(() => harness.close()).then((settled) => {
      // DVP-06：close 只在该 factory 真正证明到一层时才 resolve；没有 OS 域证明时如实报
      // `runtime-process`（SDK dispose 阶梯已确认运行时进程退出），绝不冒称域排空。
      if (settled && typeof settled === 'object' && settled.scope === 'domain') closeScope = 'domain';
      this.recordEvidence(resolvedLaunchId, true);
      this.active.delete(resolvedLaunchId);
      this.launches.release(resolvedLaunchId);
    }, (error: unknown) => {
      // 保留原始拒绝原因用于诊断（不吞掉），但 evidence 仍按未证明记录。
      closeRejection = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
      throw error;
    });
    type StopResult =
      | { proven: true }
      | { proven: false; kind: 'timeout' | 'failed'; detail: string };
    const stop = async (): Promise<StopResult> => {
      const witness = close().then<StopResult, StopResult>(
        () => ({ proven: true }),
        () => ({ proven: false, kind: 'failed', detail: closeRejection ?? 'WORKER_CLOSE_FAILED' }),
      );
      const result = await observeWithin<StopResult>(
        witness,
        this.config.shutdownTimeoutMs ?? 15_000,
        { proven: false, kind: 'timeout', detail: 'WORKER_CLOSE_TIMEOUT' },
      );
      // Persist uncertainty too, without overwriting an actual late settlement.
      if (!result.proven && this.readEvidence(resolvedLaunchId) !== true) {
        this.recordEvidence(resolvedLaunchId, false);
      }
      return result;
    };
    const active: ActiveWorker = { controller, stop };
    let signalStop!: () => void;
    const stopping = new Promise<never>((_resolve, reject) => {
      signalStop = () => { void close().catch(() => {}); reject(new PlatformError('WORKER_CANCELLED')); };
    });
    controller.signal.addEventListener('abort', signalStop, { once: true });
    // Avoid an unhandled rejection when cancellation happened during asynchronous creation.
    void stopping.catch(() => {});
    const descendants = new Map<string, { parent: string; done: boolean }>();
    let invalidDescendantEvidence = false;
    const toolCallNames = new Map<string, string>();
    const onNotification = (notification: WorkerNotification): void => {
      if (notification.method === 'session.event') {
        const event = notification.params.event;
        if (record(event) && event.type === 'request/header') {
          try {
            onStarted?.();
          } catch {
            // Projection updates must not affect the worker.
          }
          return;
        }
        for (const activity of sessionActivities(notification, toolCallNames)) onActivity?.(activity);
        return;
      }
      if (notification.method !== 'subagent.started' && notification.method !== 'subagent.finished') return;
      const { parentSessionId: parent, childSessionId: child } = notification.params;
      if (typeof parent !== 'string' || !parent || typeof child !== 'string' || !child || parent === child) {
        invalidDescendantEvidence = true;
        return;
      }
      const existing = descendants.get(child);
      if (notification.method === 'subagent.started') {
        if (existing) invalidDescendantEvidence = true;
        else descendants.set(child, { parent, done: false });
      } else if (!existing || existing.parent !== parent || existing.done) {
        invalidDescendantEvidence = true;
      } else existing.done = true;
    };
    const finishReasonOf = (result: { finishReason?: string | null }): string =>
      typeof result.finishReason === 'string' && result.finishReason ? result.finishReason : 'unrecorded';
    // DVP-07：模型失败时 SDK 只回 finishReason='error'，旧终态把真实原因埋在裸 WORKER_FINISH_ERROR 里。
    // 从终态 turn/end 的 reason 提取白名单诊断字段（类别/错误码/HTTP 状态/重试等待/请求号），
    // 绝不回显 message、消息正文或凭据；字段值做字符集与长度约束，避免任意文本进入运行记录。
    const finishFailureDetail = (events: unknown[] | undefined): string | undefined => {
      if (!Array.isArray(events)) return undefined;
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (!record(event) || event.type !== 'turn/end' || !record(event.data)) continue;
        const reason = record(event.data.reason) ? event.data.reason : undefined;
        if (!reason || typeof reason.kind !== 'string') continue;
        if (reason.kind !== 'error' && reason.kind !== 'aborted') continue;
        const fields = [`kind=${reason.kind}`];
        const error = record(reason.error) ? reason.error : undefined;
        if (error) {
          if (typeof error.code === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(error.code)) fields.push(`code=${error.code}`);
          if (typeof error.status === 'number' && Number.isFinite(error.status)) fields.push(`status=${error.status}`);
          if (typeof error.providerRetryAfterMs === 'number' && Number.isFinite(error.providerRetryAfterMs)) {
            fields.push(`retryAfterMs=${Math.trunc(error.providerRetryAfterMs)}`);
          }
          if (typeof error.requestId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(error.requestId)) {
            fields.push(`requestId=${error.requestId}`);
          }
        }
        return fields.join(';');
      }
      return undefined;
    };
    const failedForFinish = (reason: string, detail?: string): RunOutcome => ({
      status: 'failed',
      error: `WORKER_FINISH_${reason.toUpperCase().replaceAll('-', '_')}${detail ? `:${detail}` : ''}`,
      finishReason: reason,
    });
    let timedOut = false;
    this.active.set(resolvedLaunchId, active);
    // The run is now owned by an active worker; the UI can leave the startup state.
    try {
      onStarted?.();
    } catch {
      // A missing projection update must not stop the worker.
    }
    const outcome: Promise<RunOutcome> = (async () => {
      let base: RunOutcome;
      let consumedThrough: number | undefined;
      // (h) set when the completed-turn freeze failed; the outcome keeps business facts annotated unproven.
      // (DVP-06) 同时保留 timeouts/failures 的可诊断码，终态 reason 不再是裸 UNKNOWN。
      let closeFailure: { kind: 'timeout' | 'failed'; detail: string } | undefined;
      const modelSelections: NonNullable<RunOutcome['modelSelections']> = [];
      const prompt = workerPrompt(run, plan, workspace, inputs);
      try {
        if (controller.signal.aborted) {
          signalStop();
          throw new PlatformError('WORKER_CANCELLED');
        }
        const result = await withTimeout(
          Promise.race([stopping, harness.run(prompt, {
            signal: controller.signal,
            onNotification,
          })]),
          this.config.timeoutMs,
          () => {
            timedOut = true;
            controller.abort();
            // The locked SDK has no prompt-cancel RPC: closing the harness is the stop path.
            void close().catch(() => {});
          },
        );
        for (const event of result.events ?? []) {
          if (!record(event)) continue;
          // The locked harness records the initial route in request/header and appends
          // model/selection only for explicit changes; accept either as route evidence.
          if (event.type === 'request/header' && record(event.data)) {
            const header = record(event.data.header) ? event.data.header : undefined;
            const config = header && record(header.config) ? header.config : undefined;
            const provider = config?.provider;
            const modelId = config?.model;
            if (typeof provider === 'string' && typeof modelId === 'string') {
              modelSelections.push({ provider, model: modelId,
                ...(typeof config?.reasoningEffort === 'string' ? { reasoningEffort: config.reasoningEffort } : {}) });
            }
            continue;
          }
          if (event.type !== 'model/selection' || !record(event.data)) continue;
          const { provider, model: modelId, reasoningEffort } = event.data;
          if (typeof provider !== 'string' || typeof modelId !== 'string') continue;
          modelSelections.push({ provider, model: modelId,
            ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}) });
        }
        const distinctSelections = [...new Map(modelSelections.map((item) =>
          [`${item.provider}\u0000${item.model}\u0000${item.reasoningEffort ?? ''}`, item])).values()];
        modelSelections.splice(0, modelSelections.length, ...distinctSelections);
        // Reuse the same projection as the live feed; the service dedupes by seq and text.
        const activities = (result.notifications ?? [])
          .flatMap((notification) => sessionActivities(notification, toolCallNames));
        const finishReason = finishReasonOf(result);
        if (promptWasConsumed(result.events, prompt)) consumedThrough = inputs.at(-1)?.sequence;
        // Every lineage edge must lead back to the actual root, not an unrelated notification.
        for (const [child, entry] of descendants) {
          const seen = new Set([child]);
          let parent = entry.parent;
          while (parent !== result.sessionId) {
            if (seen.has(parent) || !descendants.has(parent)) {
              invalidDescendantEvidence = true;
              break;
            }
            seen.add(parent);
            parent = descendants.get(parent)!.parent;
          }
        }
        if (timedOut) base = { status: 'failed', error: 'WORKER_TIMEOUT' };
        else if (controller.signal.aborted) base = { status: 'cancelled' };
        else if (finishReason !== 'completed') {
          base = failedForFinish(finishReason, finishFailureDetail(result.events));
        } else {
          // Freeze the execution domain before reading/hashing its result files. A failed freeze
          // (h) no longer discards the completed-turn business facts: the SDK turn has ended, so
          // the manifest is read anyway and the outcome is annotated unproven — the barrier still
          // settles UNKNOWN (fence semantics unchanged), but finalResponse/artifacts survive for
          // forensics instead of being buried with the close failure.
          const frozen = await stop();
          if (!frozen.proven) closeFailure = { kind: frozen.kind, detail: frozen.detail };
          const manifest = await readWorkerManifest(workspace, result.finalResponse);
          if (manifest) {
            base = {
              status: manifest.status,
              finalResponse: manifest.summary,
              sessionId: result.sessionId,
              activities,
              artifacts: manifest.artifacts,
              ...(manifest.clinicalRoleJudgments !== undefined ? { clinicalRoleJudgments: manifest.clinicalRoleJudgments } : {}),
              finishReason,
              ...(manifest.status === 'failed' ? { error: manifest.summary || 'WORKER_REPORTED_FAILURE' } : {}),
            };
          } else {
            // A completed SDK turn without a manifest is a technical success candidate, not a
            // business result; the control-plane barrier decides whether it may become SUCCEEDED.
            base = {
              status: 'succeeded',
              finalResponse: result.finalResponse,
              sessionId: result.sessionId,
              activities,
              artifacts: [],
              finishReason,
            };
          }
        }
      } catch (error) {
        base = {
          status: timedOut ? 'failed' : controller.signal.aborted ? 'cancelled' : 'failed',
          error: timedOut
            ? 'WORKER_TIMEOUT'
            : controller.signal.aborted
              ? 'WORKER_CANCELLED'
              : error instanceof Error
                ? `${'code' in error ? `${String(error.code)}:` : ''}${error.message.slice(0, 2000)}`
                : 'WORKER_FAILED',
        };
      }
      const stopped = await stop();
      controller.signal.removeEventListener('abort', signalStop);
      if (!stopped.proven) {
        // (h) 退出证明缺失时不再丢弃已完成的业务事实：base 是回合结束后的执行结果
        // （manifest/产物清单/最终回复），把它整个换成 UNPROVEN 会连产物证据一起埋掉。
        // (DVP-06) 终态仍由 barrier 依 exitProven=false 如实判 UNKNOWN（栅栏不放宽），
        // 但 closeError 带可诊断码区分「关闭超时」与「关闭失败」，finalResponse/产物清单保留留证。
        const closeError = stopped.kind === 'timeout'
          ? `WORKER_CLOSE_TIMEOUT:${stopped.detail}`
          : `WORKER_CLOSE_FAILED:${stopped.detail}`;
        if (base.status === 'succeeded') {
          return { ...base, exitProven: false, cleanedUp: false, closeError };
        }
        return { status: 'failed', error: closeError, exitProven: false, cleanedUp: false };
      }
      if (controller.signal.aborted && !timedOut) base = { status: 'cancelled' };
      return {
        ...base,
        exitProven: true,
        exitScope: closeScope,
        cleanedUp: true,
        consumedThrough,
        modelSelections,
        descendantsDone: !invalidDescendantEvidence && [...descendants.values()].every((entry) => entry.done),
      };
    })();
    return {
      launchId: resolvedLaunchId,
      fencingToken: resolvedFencing,
      outcome,
      // The locked SDK harness runs inside this control process. Recording the host pid with an
      // instance identity makes that fact explicit; it is not proof that a child process tree was
      // supervised, so deployment-level isolation is still required for untrusted work.
      process: { pid: process.pid, identity: `${process.pid}:${resolvedLaunchId}`, mode: 'in-process' },
    };
  }
  async cancel(launchId: string): Promise<boolean> {
    const preparing = this.launches.cancel(launchId);
    const active = this.active.get(launchId);
    if (active) {
      active.controller.abort();
      // 取消只回报"退出是否已证明"；超时/失败的区别由该 launch 的 outcome 写进 closeError。
      return (await active.stop()).proven;
    }
    if (preparing) return false;
    // No live handle: only proven exit evidence may settle a cancel. An unknown or
    // unproven launch must stay cancelSettled:false rather than writing a terminal state.
    return this.readEvidence(launchId) ?? false;
  }
}
