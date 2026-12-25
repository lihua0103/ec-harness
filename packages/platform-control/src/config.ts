/** Bundle configuration: deployment-varying paths, worker launch and local policy are validated at assembly. */
import { isAbsolute, resolve } from 'node:path';
import { PlatformError } from './registry.js';
import type { WorkerConfig, WorkerReleaseEnvelopeConfig } from './worker.js';
import type { KnowledgeDeploymentScope, PlatformRole } from './policy.js';
import type { ServiceIdentityConfig } from './run-command/bind-knowledge-wiring.js';
import { validatePostDirectoryConfig } from './autonomy/post-directory.js';
import { validateProjectDirectoryConfig } from './autonomy/project-directory.js';
import { validateRelayDirectoryConfig } from './scenarios/relay-directory.js';
import { validateReleaseTierConfig, validateSpotCheckConfig, validateUsageConfig, type ReleaseTierConfig, type UsageConfig } from './config-autonomy.js';
import { validateDataSecurityConfig, type DataSecurityConfig } from './security/data-security.js';
import type { KnowledgeRetrievalGateMode } from './knowledge-retrieval-gate.js';
import type { KnowledgeCaptureGateMode } from './knowledge-capture-gate.js';
import type { SpotCheckPolicy } from '@ec-clinical/platform-runtime';

/** WP-03 决策开关的封闭清单：七个部署级开关，缺省全部 off（与
 *  `evidence/wp-03/decision-switches.json` 的 default 一致）。开关值由决策门
 *  （`decision-gate.ts`）按动作与部署事实执行；未配置按关闭语义处理。 */
export const DECISION_SWITCH_NAMES = [
  'knowledge.auto-adoption',
  'knowledge.binding-service-mode',
  'run.multi-step-mode',
  'tenant.region-keys',
  'domain.namespace-dictionary',
  'release.stop-propagation',
  'plugin.shared-controlled-channel',
] as const;

export type DecisionSwitchName = (typeof DECISION_SWITCH_NAMES)[number];

export type DecisionSwitches = Record<DecisionSwitchName, boolean>;

/** 缺省开关状态：七个全 off；配置只写需要打开的那几项，其余沿用此处。 */
export const DEFAULT_DECISION_SWITCHES: DecisionSwitches = {
  'knowledge.auto-adoption': false,
  'knowledge.binding-service-mode': false,
  'run.multi-step-mode': false,
  'tenant.region-keys': false,
  'domain.namespace-dictionary': false,
  'release.stop-propagation': false,
  'plugin.shared-controlled-channel': false,
};

export interface EnterpriseHttpIdentity {
  mode: 'enterprise';
  audience: string;
  idpUrl: string;
  revocationUrl: string;
  issuerAllowlist: readonly string[];
}

export interface Config {
  /** 仅允许数据形式的企业鉴权发现配置，密钥、替身或预制 Principal 不得由 JSON 提供。 */
  identity?: EnterpriseHttpIdentity;
  /** Absolute, or relative to `DSH_HOME`. Defaults to `platform/control.sqlite`. */
  storePath?: string;
  /** 控制存储 PostgreSQL 连接串（M5：控制面唯一存储）。设置时入口构造 PgPlatformStore 并注入
   *  service；未设置时 dev/test 保持 SQLite（storePath）。生产/部署装配缺此项拒绝启动，
   *  缺省回落到 `EC_CLINICAL_PG_URL`。 */
  controlPgUrl?: string;
  /** Local policy allow-list; absent means every registered app is visible to the operator. */
  allowedApps?: string[];
  /** When present, dispatch launches a DSH SDK/profile worker; absent keeps EXECUTOR_NOT_CONFIGURED. */
  worker?: WorkerConfig;
  /** Whether a successful worker must declare at least one artifact before the run can finish. */
  requireArtifacts?: boolean;
  /** Require an ACTIVE release approval matching each run's release digest. */
  requireReleaseApproval?: boolean;
  /** Treat a recorded `unavailable` model health fact as a dispatch blocker. */
  requireModelHealth?: boolean;
  /** Require an ACTIVE model approval for every run's resolved model selection (E2-4). */
  requireModelApproval?: boolean;
  /** ENT-04：模型路由的资产准入（部署级）。region 声明后，解析出的模型路由必须是资产目录中
   *  APPROVED、同区域、供应方在 allowedProviders 内的资产；缺省不启用。 */
  assetAdmission?: { region?: string; allowedProviders?: string[] };
  /** Per-project run quotas (E2-3); absent/0 for a cap means it is not enforced. */
  quotas?: { maxConcurrentRunsPerProject?: number; maxRunsPerDayPerProject?: number };
  /** Global cap on concurrently open launches; absent/0 means no cap. */
  maxConcurrentRuns?: number;
  /** Platform-owned QUEUED run scheduling; enabled by default when a worker executor exists. */
  scheduler?: { enabled?: boolean; intervalMs?: number };
  /** Formation execution (first batch, explicit entry points); disabled by default. */
  formation?: { enabled?: boolean };
  /** Fail STARTING/RUNNING runs left by a previous control process; disabled by default. */
  reconcileOnStartup?: boolean;
  /** Knowledge store path (absolute, or relative to DSH_HOME). When set, Run creation binds a
   *  read-only knowledge snapshot digest for apps that declare descriptor.knowledgePluginId (KA11). */
  knowledgeStorePath?: string;
  /** 知识库 PostgreSQL 连接串（控制面只读快照源）。设置后 Run 绑定走 PG 版快照读取
   *  （与知识服务同一权威库）；未设置时保留 knowledgeStorePath 的 SQLite 只读文件口。 */
  knowledgePgUrl?: string;
  /** Trusted knowledge tenant scope (WP2): `local` binds explicit standalone snapshots without
   *  tenant filtering; `enterprise` declares the deployment org/region ceiling and demands a
   *  trusted scope at run creation. Absent defaults to `local` for existing deployments. */
  knowledgeScope?: KnowledgeDeploymentScope;
  /** L1 权威服务（开发设计 §3）：控制面分进程部署时经认证 HTTP 访问同一知识服务实例。
   *  token 只校验通道；主体/租户由上游认证方转发（x-dsh-subject 头），合同见 ADR-0004。 */
  knowledgeServiceUrl?: string;
  knowledgeServiceToken?: string;
  /** 服务间路由凭据（DSH-006）：/binding/*、发布写、/receipt/issue|outcome 走该凭据，
   *  不再使用员工通道 token；主体来自服务端凭据映射。必须与 knowledgeServiceToken 不同值。 */
  knowledgeServiceRouteToken?: string;
  /** /receipt/apply 凭据（DSH-006/007）：必须是签发时分配的 validator 执行实例
   *  （issuedTo 匹配由服务端裁决）。必须与 knowledgeServiceToken/routeToken 不同值。 */
  knowledgeServiceValidatorToken?: string;
  /** ADR-0005 D2/T04：学习个案投递面（分进程部署）。控制面 outbox 泵经该地址把学习个案
   *  开到权威知识服务（/learning/cases/open）。只装配投递访问面，不改变 Run 知识绑定策略
   *  （绑定仍由 knowledgeServiceUrl / knowledgeStorePath 裁决）；凭据回落 knowledgeServiceToken。 */
  knowledgeCaptureServiceUrl?: string;
  /** (i) 执行端 Run 绑定文件：dispatch 把本 Run 的知识绑定（只含标识与摘要）写进 job 目录，
   *  经 per-run cordis patch 把该路径注入 worker 宿主的 `ec-platform-knowledge` bundle（worker
   *  profile 中真实存在、承载快照解析器的实体）——快照解析器本地未命中（worker-home 控制
   *  存储刻意分离）时同步读文件还原绑定，与对话路径同源。缺省不启用（web 宿主本地即可
   *  解析，行为不变）。 */
  runBindingFile?: string;
  // REG-06：曾有一个 `runBindingTargetId` 配置项，文档声称「配置成 profile 里不存在的 id 会在派发时以
  // KNOWLEDGE_BINDING_TARGET_MISMATCH 拒绝」——实际全仓没有任何读取方（per-run patch 的目标 bundle
  // 固定为 worker profile 中的 `ec-platform-knowledge`）。死配置已删除：再出现在配置里会按未知键拒绝启动，
  // 不再「配了没用」。
  /** H01-04：训练 OFF 臂先验授权表（部署级，员工请求体不参与）。`mode:'required'` 时，
   *  普通 Run 创建带 `knowledgeMode='OFF'` 必须同时满足：请求声明的 `trainingArmId` 在
   *  `trainingArmIds` 已批准清单内，且该 arm 在训练台账中存在、为 OFF 臂、状态 PLANNED。
   *  任一不满足 → `TRAINING_ARM_AUTH_REQUIRED`（403）/`TRAINING_ARM_STATE_INVALID`（400），
   *  零 Run、零派发。缺省（未配置）时按 required 语义处理：任何显式 OFF 均拒绝。 */
  experimentPolicy?: { mode?: 'required'; trainingArmIds?: readonly string[] };
  /** H01-04：训练台账 JSON 路径（绝对或相对 DSH_HOME）。配置时装配 arm 只读查询，
   *  供 OFF 臂先验授权校验存在性/模式/状态；缺省时不装配查询（仅按允许清单校验）。 */
  trainingLedgerPath?: string;
  /** 绑定命令的本方服务身份：service 策略下 run.bind-knowledge 命令经身份内核校验后才触碰
   *  绑定服务；delegation 是内核硬要求，部署必须给出。缺省不装配——命令按服务不可用重试。 */
  serviceIdentity?: ServiceIdentityConfig;
  /** 岗位现任的受控过渡映射文件（身份包 schema `dsh.post-mapping/1`），绝对路径或相对 DSH_HOME；
   *  缺省时不装配过渡岗位来源。 */
  postDirectory?: { file: string };
  /** 项目成员/负责人的过渡项目目录（schema `dsh.project-directory/1`），绝对路径或相对 DSH_HOME；
   *  缺省时不装配过渡项目来源。 */
  projectDirectory?: { file: string };
  /** 接力注册来源的部署配置文件（schema `dsh.relay-registrations/1`），绝对路径或相对 DSH_HOME；
   *  缺省时不装配接力登记。 */
  relayDirectory?: { file: string };
  /** 放行档位判定的部署级入参（环境、数据类别、是否受监管、租户上限、签署规则是否已知）；
   *  独立性与战绩由接线时计算，不从配置取。缺省时不提供部署级判定入参。 */
  releaseTier?: ReleaseTierConfig;
  /** 用量报告应到齐的来源清单；缺省时不校验来源齐全性。 */
  usage?: UsageConfig;
  /** 抽检策略：A2/A3 各档位的抽检比例与确定性抽样种子；缺省时不提供抽检策略。 */
  spotCheck?: SpotCheckPolicy;
  /** ENG-04 / REG-15：出口侧脱敏开关（日志、审计、导出）。缺省关闭；只作用于出口，
   *  业务数据本身不脱敏。开关形态与替换规则见 `security/data-security.ts`。 */
  dataSecurity?: DataSecurityConfig;
  /** WP-03 决策开关（部署级，键封闭）；缺省不配置时按 `DEFAULT_DECISION_SWITCHES`
   *  （全部 off）执行。只允许声明清单内的七个键，值必须是布尔。 */
  decisionSwitches?: DecisionSwitches;
  /** 生成类 Run 完成前的知识检索门禁：off 关闭 / observe 只记审计 / enforce 不满足即失败收口；
   *  缺省（未声明）按 observe 执行。 */
  knowledgeRetrievalGate?: KnowledgeRetrievalGateMode;
  /** 学习类供稿 Run 完成前的知识沉淀回执门禁：off 关闭 / observe 只记审计 / enforce 无沉淀即失败收口；
   *  缺省 off。 */
  knowledgeCaptureGate?: KnowledgeCaptureGateMode;
  /** WP-C：学习个案自动复盘（部署级，默认关闭）。开启后控制面按拍轮询 PENDING 个案并派发
   *  独立复盘运行（per-run patch 开 reviewTools）；重试退避/死信/组织预算/递归护栏在
   *  `learning/review-job.ts`。 */
  knowledgeReview?: KnowledgeAutomationDeploymentConfig;
  /** 系统 AI 知识库经验自动沉淀（knowledge.curate，部署级，默认关闭）。开启后控制面按拍轮询
   *  PENDING 个案并派发独立 curation 运行（platform.knowledge-engineer 角色指引 + reviewTools patch）。
   *  与 knowledgeReview 互斥（同一 PENDING 个案不得被两套编排重复派发，配置校验拒绝同时 enabled）。 */
  knowledgeCuration?: KnowledgeAutomationDeploymentConfig;
}

/** 知识学习自动编排（review / curation）共用部署配置形状（同一组校验与默认值口径）。 */
export interface KnowledgeAutomationDeploymentConfig {
  enabled?: boolean;
  maxAttemptsPerCase?: number;
  maxConcurrentPerOrg?: number;
  retryBaseMs?: number;
  pollLimit?: number;
  contextDirectory?: string;
  scopes?: Array<{ pluginId: string; projectId?: string; orgId?: string; region?: string }>;
  /** 派发 runner：专用应用版本 + 低权限主体引用（开启时的硬前提，见校验函数）。
   *  派发动作本身由平台调度拍的既有服务主体执行。 */
  runner?: KnowledgeReviewRunnerConfig;
}

/** WP-C：复盘派发 runner（封闭形状）。主体沿用现有 Principal 形状与策略解析（生产由企业
 *  身份服务映射同名角色）：kind='operator' 必须显式声明非 admin 角色（run.create+run.read
 *  的低权限角色，如 pilot）；service 主体按既有服务动作集解析（无 run.create，创建会被
 *  策略如实拒绝——派发归调度主体，职责分离与人工通道一致）。禁止自造管理权限。 */
export interface KnowledgeReviewRunnerConfig {
  appId: string;
  appVersion: string;
  principal: {
    actorId: string;
    kind: 'operator' | 'service';
    role?: PlatformRole;
    orgId?: string;
    region?: string;
  };
}

const validateReleaseEnvelope = (value: unknown): WorkerReleaseEnvelopeConfig | undefined => {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.releaseEnvelope');
  }
  const spec = value as Record<string, unknown>;
  for (const key of Object.keys(spec)) {
    if (!['path', 'engineCheckout', 'patches', 'overlays', 'dependenciesLock'].includes(key)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `worker.releaseEnvelope.${key}`);
    }
  }
  if (typeof spec.path !== 'string' || !isAbsolute(spec.path)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.releaseEnvelope.path');
  }
  for (const key of ['engineCheckout', 'dependenciesLock'] as const) {
    if (spec[key] !== undefined && (typeof spec[key] !== 'string' || !isAbsolute(spec[key] as string))) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `worker.releaseEnvelope.${key}`);
    }
  }
  const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
  const maps: Partial<Record<'patches' | 'overlays', Record<string, string>>> = {};
  for (const key of ['patches', 'overlays'] as const) {
    const map = spec[key];
    if (map === undefined) continue;
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `worker.releaseEnvelope.${key}`);
    }
    const out: Record<string, string> = {};
    for (const [id, file] of Object.entries(map as Record<string, unknown>)) {
      if (!idPattern.test(id) || typeof file !== 'string' || !isAbsolute(file)) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `worker.releaseEnvelope.${key}.${id}`);
      }
      out[id] = file;
    }
    maps[key] = out;
  }
  return {
    path: spec.path,
    ...(spec.engineCheckout !== undefined ? { engineCheckout: String(spec.engineCheckout) } : {}),
    ...(spec.dependenciesLock !== undefined ? { dependenciesLock: String(spec.dependenciesLock) } : {}),
    ...(maps.patches !== undefined ? { patches: maps.patches } : {}),
    ...(maps.overlays !== undefined ? { overlays: maps.overlays } : {}),
  };
};

const validateWorker = (value: unknown): WorkerConfig => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker');
  }
  const worker = value as Record<string, unknown>;
  for (const key of Object.keys(worker)) {
      if (
        ![
          'profile',
          'dshHome',
          'workspace',
          'patches',
          'provider',
          'model',
          'adapter',
          'maxTokens',
          'timeoutMs',
          'initializeTimeoutMs',
          'shutdownTimeoutMs',
          'runtimeBundleDigest',
          'mode',
          'runnerPath',
          'killTimeoutMs',
          'pluginArtifactPaths',
          'deploymentPath',
          'isolateRunHome',
          'envAllowlist',
          'releaseEnvelope',
          'executionDomain',
          'osDomainPolicy',
          'workspaceAclGuard',
          'egressAllowlist',
          'credentialLease',
        ].includes(key)
      ) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `worker.${key}`);
      }
  }
  if (typeof worker.profile !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(worker.profile)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.profile');
  }
  if (worker.deploymentPath !== undefined && (typeof worker.deploymentPath !== 'string' || !isAbsolute(worker.deploymentPath))) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.deploymentPath');
  }
  if (typeof worker.dshHome !== 'string' || !isAbsolute(worker.dshHome)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.dshHome');
  }
  if (typeof worker.workspace !== 'string' || !isAbsolute(worker.workspace)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.workspace');
  }
  if (typeof worker.runtimeBundleDigest !== 'string' || !/^[a-f0-9]{64}$/.test(worker.runtimeBundleDigest)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.runtimeBundleDigest');
  }
  let patches: string[] | undefined;
  if (worker.patches !== undefined) {
    if (
      !Array.isArray(worker.patches) ||
      worker.patches.length > 20 ||
      worker.patches.some((patch) => typeof patch !== 'string' || !patch.trim())
    ) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.patches');
    }
    patches = worker.patches.map((patch) => String(patch).trim());
  }
  for (const key of ['provider', 'model', 'adapter'] as const) {
    if (
      worker[key] !== undefined &&
      (typeof worker[key] !== 'string' || !worker[key].trim() || worker[key].length > 200)
    ) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `worker.${key}`);
    }
  }
  for (const key of ['maxTokens', 'timeoutMs', 'initializeTimeoutMs', 'shutdownTimeoutMs'] as const) {
    if (worker[key] !== undefined && (!Number.isSafeInteger(worker[key]) || Number(worker[key]) <= 0)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `worker.${key}`);
    }
  }
  if (worker.mode !== undefined && worker.mode !== 'in-process' && worker.mode !== 'child-process') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.mode');
  }
  if (worker.runnerPath !== undefined && (typeof worker.runnerPath !== 'string' || !worker.runnerPath.trim())) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.runnerPath');
  }
  if (worker.killTimeoutMs !== undefined && (!Number.isSafeInteger(worker.killTimeoutMs) || Number(worker.killTimeoutMs) < 100)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.killTimeoutMs');
  }
  if (worker.isolateRunHome !== undefined && typeof worker.isolateRunHome !== 'boolean') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.isolateRunHome');
  }
  let envAllowlist: string[] | undefined;
  if (worker.envAllowlist !== undefined) {
    if (!Array.isArray(worker.envAllowlist) || worker.envAllowlist.some((name) =>
      typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.toUpperCase() === 'DSH_HOME')) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.envAllowlist');
    }
    envAllowlist = [...worker.envAllowlist];
  }
  // D15：受管 child-process 部署必须显式收口——每 Run 独立 home 与最小环境白名单缺一不可，
  // 未声明即配置拒绝。开发替身 developmentDouble 不走 validateConfig（不在允许键内），故部署
  // 数据无法把它混进受管放行链路。
  if (worker.mode === 'child-process') {
    if (worker.isolateRunHome !== true) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.isolateRunHome: 受管 child-process 部署必须显式 isolateRunHome=true');
    }
    if (envAllowlist === undefined) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.envAllowlist: 受管 child-process 部署必须显式声明环境白名单（可为空数组）');
    }
  } else if (envAllowlist !== undefined || worker.isolateRunHome === true) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.mode: isolation options require child-process');
  }
  const releaseEnvelope = validateReleaseEnvelope(worker.releaseEnvelope);
  // D15/R2: a declared OS execution domain binds a native supervisor before the runner starts.
  // Only the Windows Job Object supervisor exists; a missing helper is a fail-closed launch refusal,
  // never an "assume it stopped" fallback.
  let executionDomain: WorkerConfig['executionDomain'];
  if (worker.executionDomain !== undefined) {
    if (worker.mode !== 'child-process') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.executionDomain: 仅 child-process 模式可声明执行域');
    }
    const spec = worker.executionDomain;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.executionDomain');
    }
    const domain = spec as Record<string, unknown>;
    for (const key of Object.keys(domain)) {
      if (!['kind', 'helperPath', 'startTimeoutMs'].includes(key)) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `worker.executionDomain.${key}`);
      }
    }
    if (domain.kind !== 'windows-job' && domain.kind !== 'posix-process-group') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.executionDomain.kind');
    }
    if (domain.kind === 'windows-job') {
      if (domain.helperPath !== undefined && (typeof domain.helperPath !== 'string' || !isAbsolute(domain.helperPath))) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.executionDomain.helperPath');
      }
      if (domain.startTimeoutMs !== undefined &&
          (!Number.isSafeInteger(domain.startTimeoutMs) || Number(domain.startTimeoutMs) <= 0)) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.executionDomain.startTimeoutMs');
      }
      executionDomain = {
        kind: 'windows-job',
        ...(domain.helperPath !== undefined ? { helperPath: String(domain.helperPath) } : {}),
        ...(domain.startTimeoutMs !== undefined ? { startTimeoutMs: Number(domain.startTimeoutMs) } : {}),
      };
    } else {
      // posix-process-group: no helper, no extra options; the host must be POSIX.
      for (const key of Object.keys(domain)) {
        if (key !== 'kind') throw new PlatformError('PLATFORM_CONFIG_INVALID', `worker.executionDomain.${key}`);
      }
      executionDomain = { kind: 'posix-process-group' };
    }
  }
  // D15/R2：OS 执行域策略必须显式声明（无默认）。required 只接受 child-process + executionDomain；
  // development-double 明确承认 in-process/无域仅用于开发与测试。缺失即配置拒绝，避免静默放行。
  const osDomainPolicy = worker.osDomainPolicy;
  if (osDomainPolicy !== 'required' && osDomainPolicy !== 'development-double') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.osDomainPolicy: 必须显式声明 required 或 development-double');
  }
  let egressAllowlist: string[] | undefined;
  if (worker.egressAllowlist !== undefined) {
    if (!Array.isArray(worker.egressAllowlist) || !worker.egressAllowlist.length ||
        worker.egressAllowlist.some((host) => typeof host !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]+)?$/.test(host))) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.egressAllowlist');
    }
    egressAllowlist = [...worker.egressAllowlist];
  }
  if (worker.workspaceAclGuard !== undefined && typeof worker.workspaceAclGuard !== 'boolean') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.workspaceAclGuard');
  }
  let credentialLease: { envVar: string; ttlMs: number } | undefined;
  if (worker.credentialLease !== undefined) {
    const lease = worker.credentialLease;
    const envVar = (lease as { envVar?: unknown })?.envVar;
    const ttlMs = (lease as { ttlMs?: unknown })?.ttlMs;
    if (!lease || typeof lease !== 'object' || Array.isArray(lease) ||
        typeof envVar !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar) || envVar.toUpperCase() === 'DSH_HOME' ||
        !Number.isSafeInteger(ttlMs) || Number(ttlMs) < 1000) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.credentialLease');
    }
    credentialLease = { envVar, ttlMs: Number(ttlMs) };
  }
  if (osDomainPolicy === 'required') {
    if (worker.mode !== 'child-process') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.osDomainPolicy=required 需要 mode=child-process');
    }
    if (executionDomain === undefined) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.osDomainPolicy=required 需要 executionDomain');
    }
  }
  let pluginArtifactPaths: Record<string, string> | undefined;
  if (worker.pluginArtifactPaths !== undefined) {
    if (!worker.pluginArtifactPaths || typeof worker.pluginArtifactPaths !== 'object' || Array.isArray(worker.pluginArtifactPaths)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.pluginArtifactPaths');
    }
    const entries = Object.entries(worker.pluginArtifactPaths as Record<string, unknown>);
    // A declaration is a coverage contract; an empty map would look configured while verifying nothing.
    if (entries.length === 0) throw new PlatformError('PLATFORM_CONFIG_INVALID', 'worker.pluginArtifactPaths');
    pluginArtifactPaths = {};
    for (const [pluginId, path] of entries) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(pluginId) || typeof path !== 'string' || !isAbsolute(path)) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `worker.pluginArtifactPaths.${pluginId}`);
      }
      pluginArtifactPaths[pluginId] = path;
    }
  }
  return {
    profile: worker.profile,
    dshHome: worker.dshHome,
    workspace: worker.workspace,
    runtimeBundleDigest: worker.runtimeBundleDigest,
    ...(patches !== undefined ? { patches } : {}),
    ...(worker.provider !== undefined ? { provider: String(worker.provider) } : {}),
    ...(worker.model !== undefined ? { model: String(worker.model) } : {}),
    ...(worker.adapter !== undefined ? { adapter: String(worker.adapter) } : {}),
    ...(worker.maxTokens !== undefined ? { maxTokens: Number(worker.maxTokens) } : {}),
    ...(worker.timeoutMs !== undefined ? { timeoutMs: Number(worker.timeoutMs) } : {}),
    ...(worker.initializeTimeoutMs !== undefined ? { initializeTimeoutMs: Number(worker.initializeTimeoutMs) } : {}),
    ...(worker.shutdownTimeoutMs !== undefined ? { shutdownTimeoutMs: Number(worker.shutdownTimeoutMs) } : {}),
    ...(worker.mode !== undefined ? { mode: worker.mode as 'in-process' | 'child-process' } : {}),
    ...(worker.runnerPath !== undefined ? { runnerPath: String(worker.runnerPath) } : {}),
    ...(worker.killTimeoutMs !== undefined ? { killTimeoutMs: Number(worker.killTimeoutMs) } : {}),
    ...(pluginArtifactPaths !== undefined ? { pluginArtifactPaths } : {}),
    ...(worker.deploymentPath !== undefined ? { deploymentPath: String(worker.deploymentPath) } : {}),
    ...(worker.isolateRunHome !== undefined ? { isolateRunHome: worker.isolateRunHome } : {}),
    ...(envAllowlist !== undefined ? { envAllowlist } : {}),
    ...(releaseEnvelope !== undefined ? { releaseEnvelope } : {}),
    ...(executionDomain !== undefined ? { executionDomain } : {}),
    osDomainPolicy,
    ...(worker.workspaceAclGuard !== undefined ? { workspaceAclGuard: worker.workspaceAclGuard } : {}),
    ...(egressAllowlist !== undefined ? { egressAllowlist } : {}),
    ...(credentialLease !== undefined ? { credentialLease } : {}),
  };
};

const validateScheduler = (value: unknown): { enabled?: boolean; intervalMs?: number } => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'scheduler');
  }
  const scheduler = value as Record<string, unknown>;
  for (const key of Object.keys(scheduler)) {
    if (key !== 'enabled' && key !== 'intervalMs') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `scheduler.${key}`);
    }
  }
  if (scheduler.enabled !== undefined && typeof scheduler.enabled !== 'boolean') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'scheduler.enabled');
  }
  if (
    scheduler.intervalMs !== undefined &&
    (!Number.isSafeInteger(scheduler.intervalMs) ||
      Number(scheduler.intervalMs) < 100 ||
      Number(scheduler.intervalMs) > 3_600_000)
  ) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'scheduler.intervalMs');
  }
  return {
    ...(scheduler.enabled !== undefined ? { enabled: scheduler.enabled } : {}),
    ...(scheduler.intervalMs !== undefined ? { intervalMs: Number(scheduler.intervalMs) } : {}),
  };
};

/** 学习个案自动编排（review / curation）的共用部署配置校验：默认关闭；`enabled: true` 时
 *  控制面按拍轮询 PENDING 个案并派发独立运行（重试退避/死信/组织预算/递归护栏见对应 job）。
 *  `scopes` 声明轮询的知识租户 scope（learningCases 按插件过滤）；缺省时轮询拉不到个案，
 *  事件驱动入口（capture sink）仍可用。错误路径按 section 前缀（knowledgeReview / knowledgeCuration）。 */
const validateKnowledgeAutomationConfig = (
  value: unknown,
  section: 'knowledgeReview' | 'knowledgeCuration',
): KnowledgeAutomationDeploymentConfig => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', section);
  }
  const entrySpec = value as Record<string, unknown>;
  const allowed = ['enabled', 'maxAttemptsPerCase', 'maxConcurrentPerOrg', 'retryBaseMs', 'pollLimit', 'contextDirectory', 'scopes', 'runner'];
  for (const key of Object.keys(entrySpec)) {
    if (!allowed.includes(key)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.${key}`);
    }
  }
  if (entrySpec.enabled !== undefined && typeof entrySpec.enabled !== 'boolean') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.enabled`);
  }
  for (const key of ['maxAttemptsPerCase', 'maxConcurrentPerOrg', 'retryBaseMs', 'pollLimit'] as const) {
    if (entrySpec[key] !== undefined && (!Number.isSafeInteger(entrySpec[key]) || Number(entrySpec[key]) < 1)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.${key}`);
    }
  }
  if (entrySpec.contextDirectory !== undefined
    && (typeof entrySpec.contextDirectory !== 'string' || !entrySpec.contextDirectory.trim())) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.contextDirectory`);
  }
  if (entrySpec.scopes !== undefined) {
    if (!Array.isArray(entrySpec.scopes) || entrySpec.scopes.length > 100) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.scopes`);
    }
    for (const scope of entrySpec.scopes) {
      if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.scopes`);
      }
      const entry = scope as Record<string, unknown>;
      for (const key of Object.keys(entry)) {
        if (key !== 'pluginId' && key !== 'projectId' && key !== 'orgId' && key !== 'region') {
          throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.scopes.${key}`);
        }
      }
      if (typeof entry.pluginId !== 'string' || !entry.pluginId.trim()) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.scopes.pluginId`);
      }
      for (const key of ['projectId', 'orgId', 'region'] as const) {
        if (entry[key] !== undefined && (typeof entry[key] !== 'string' || !entry[key].trim())) {
          throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.scopes.${key}`);
        }
      }
    }
  }
  if (entrySpec.runner !== undefined) validateKnowledgeAutomationRunnerConfig(entrySpec.runner, section);
  const scopeOf = (entry: Record<string, unknown>) => ({
    pluginId: String(entry.pluginId),
    ...(entry.projectId !== undefined ? { projectId: String(entry.projectId) } : {}),
    ...(entry.orgId !== undefined ? { orgId: String(entry.orgId) } : {}),
    ...(entry.region !== undefined ? { region: String(entry.region) } : {}),
  });
  return {
    ...(entrySpec.enabled !== undefined ? { enabled: entrySpec.enabled } : {}),
    ...(entrySpec.maxAttemptsPerCase !== undefined ? { maxAttemptsPerCase: Number(entrySpec.maxAttemptsPerCase) } : {}),
    ...(entrySpec.maxConcurrentPerOrg !== undefined ? { maxConcurrentPerOrg: Number(entrySpec.maxConcurrentPerOrg) } : {}),
    ...(entrySpec.retryBaseMs !== undefined ? { retryBaseMs: Number(entrySpec.retryBaseMs) } : {}),
    ...(entrySpec.pollLimit !== undefined ? { pollLimit: Number(entrySpec.pollLimit) } : {}),
    ...(entrySpec.contextDirectory !== undefined ? { contextDirectory: String(entrySpec.contextDirectory) } : {}),
    ...(entrySpec.scopes !== undefined
      ? { scopes: (entrySpec.scopes as Record<string, unknown>[]).map(scopeOf) }
      : {}),
    ...(entrySpec.runner !== undefined ? { runner: entrySpec.runner as KnowledgeReviewRunnerConfig } : {}),
  };
};

const validateKnowledgeReviewConfig = (value: unknown): KnowledgeAutomationDeploymentConfig =>
  validateKnowledgeAutomationConfig(value, 'knowledgeReview');

const validateKnowledgeCurationConfig = (value: unknown): KnowledgeAutomationDeploymentConfig =>
  validateKnowledgeAutomationConfig(value, 'knowledgeCuration');

/** 自动编排派发 runner 的封闭校验：应用版本 + 低权限主体引用。admin 角色显式拒绝（低权限前提）；
 *  kind='operator' 必须带显式角色（否则兼容路径是全量操作员，等于自造管理权限）。 */
const validateKnowledgeAutomationRunnerConfig = (value: unknown, section: 'knowledgeReview' | 'knowledgeCuration'): void => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.runner`);
  }
  const runner = value as Record<string, unknown>;
  for (const key of Object.keys(runner)) {
    if (!['appId', 'appVersion', 'principal'].includes(key)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.runner.${key}`);
    }
  }
  for (const key of ['appId', 'appVersion'] as const) {
    if (typeof runner[key] !== 'string' || !(runner[key] as string).trim()) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.runner.${key}`);
    }
  }
  const principal = runner.principal;
  if (!principal || typeof principal !== 'object' || Array.isArray(principal)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.runner.principal`);
  }
  const principalSpec = principal as Record<string, unknown>;
  for (const key of Object.keys(principalSpec)) {
    if (!['actorId', 'kind', 'role', 'orgId', 'region'].includes(key)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.runner.principal.${key}`);
    }
  }
  if (typeof principalSpec.actorId !== 'string' || !principalSpec.actorId.trim()) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.runner.principal.actorId`);
  }
  if (principalSpec.kind !== 'operator' && principalSpec.kind !== 'service') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.runner.principal.kind`);
  }
  const platformRoles: readonly string[] = ['admin', 'ops', 'publisher', 'reviewer', 'qa', 'qc', 'pilot', 'employee', 'legal', 'supply'];
  if (principalSpec.role !== undefined) {
    if (typeof principalSpec.role !== 'string' || !platformRoles.includes(principalSpec.role) || principalSpec.role === 'admin') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.runner.principal.role`);
    }
  }
  if (principalSpec.kind === 'operator' && principalSpec.role === undefined) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.runner.principal.role`);
  }
  for (const key of ['orgId', 'region'] as const) {
    if (principalSpec[key] !== undefined && (typeof principalSpec[key] !== 'string' || !(principalSpec[key] as string).trim())) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `${section}.runner.principal.${key}`);
    }
  }
};

const validateFormation = (value: unknown): { enabled: boolean } => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'formation');
  }
  const formation = value as Record<string, unknown>;
  for (const key of Object.keys(formation)) {
    if (key !== 'enabled') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `formation.${key}`);
    }
  }
  if (formation.enabled !== undefined && typeof formation.enabled !== 'boolean') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'formation.enabled');
  }
  // formation.enabled 默认开启（未声明即 true）；显式 false 仍可关闭。
  return {
    enabled: formation.enabled ?? true,
  };
};

/** WP-03 决策开关解析：键必须落在封闭清单内、值必须是布尔；未声明的开关补缺省 off。
 *  未知键与坏值都以 PLATFORM_CONFIG_INVALID 指明 `decisionSwitches.<键>`，零静默放行。 */
const validateDecisionSwitches = (value: unknown): DecisionSwitches => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'decisionSwitches');
  }
  const switches = value as Record<string, unknown>;
  for (const key of Object.keys(switches)) {
    if (!(DECISION_SWITCH_NAMES as readonly string[]).includes(key)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `decisionSwitches.${key}`);
    }
    if (typeof switches[key] !== 'boolean') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `decisionSwitches.${key}`);
    }
  }
  return {
    ...DEFAULT_DECISION_SWITCHES,
    ...(switches as Partial<DecisionSwitches>),
  };
};

/** 生成类 Run 完成前知识检索门禁的模式解析：只收 off / observe / enforce 封闭枚举，缺省 observe。 */
const validateKnowledgeRetrievalGate = (value: unknown): KnowledgeRetrievalGateMode => {
  if (value === undefined) return 'observe';
  if (value === 'off' || value === 'observe' || value === 'enforce') return value;
  throw new PlatformError('PLATFORM_CONFIG_INVALID', 'knowledgeRetrievalGate');
};

/** 学习类供稿 Run 完成前知识沉淀回执门禁的模式解析：只收 off / observe / enforce 封闭枚举，缺省 off。 */
const validateKnowledgeCaptureGate = (value: unknown): KnowledgeCaptureGateMode => {
  if (value === undefined) return 'off';
  if (value === 'off' || value === 'observe' || value === 'enforce') return value;
  throw new PlatformError('PLATFORM_CONFIG_INVALID', 'knowledgeCaptureGate');
};

const validateKnowledgeScope = (value: unknown): KnowledgeDeploymentScope => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'knowledgeScope');
  }
  const scope = value as Record<string, unknown>;
  if (scope.mode !== 'local' && scope.mode !== 'enterprise') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'knowledgeScope.mode');
  }
  if (scope.mode === 'local') {
    for (const key of Object.keys(scope)) {
      if (key !== 'mode') throw new PlatformError('PLATFORM_CONFIG_INVALID', `knowledgeScope.${key}`);
    }
    return { mode: 'local' };
  }
  for (const key of Object.keys(scope)) {
    if (key !== 'mode' && key !== 'orgId' && key !== 'region') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `knowledgeScope.${key}`);
    }
  }
  const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
  for (const key of ['orgId', 'region'] as const) {
    const tenant = scope[key];
    if (tenant === undefined) continue;
    if (typeof tenant !== 'string' || !identifierPattern.test(tenant)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `knowledgeScope.${key}`);
    }
  }
  return {
    mode: 'enterprise',
    ...(scope.orgId !== undefined ? { orgId: String(scope.orgId) } : {}),
    ...(scope.region !== undefined ? { region: String(scope.region) } : {}),
  };
};

/** 绑定命令的本方服务身份校验：键封闭、主体/受众/密钥必填、列表非空、时间窗可解析且有序、
 *  delegation 形状封闭。未知键与坏值都以 PLATFORM_CONFIG_INVALID 指明 path，返回规范化后的对象。 */
const validateServiceIdentity = (value: unknown): ServiceIdentityConfig => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'serviceIdentity');
  }
  const identity = value as Record<string, unknown>;
  for (const key of Object.keys(identity)) {
    if (
      ![
        'subjectService',
        'audience',
        'keyId',
        'purposes',
        'notBefore',
        'notAfter',
        'trustedUpstreams',
        'acceptedPurposes',
        'delegation',
      ].includes(key)
    ) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `serviceIdentity.${key}`);
    }
  }
  for (const key of ['subjectService', 'audience', 'keyId'] as const) {
    if (typeof identity[key] !== 'string' || !(identity[key] as string).trim()) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `serviceIdentity.${key}`);
    }
  }
  const stringListOf = (key: string): readonly string[] | undefined => {
    const list = identity[key];
    if (list === undefined) return undefined;
    if (
      !Array.isArray(list) ||
      list.length === 0 ||
      list.some((item) => typeof item !== 'string' || !item.trim())
    ) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `serviceIdentity.${key}`);
    }
    return [...(list as string[])];
  };
  const purposes = stringListOf('purposes');
  const acceptedPurposes = stringListOf('acceptedPurposes');
  const trustedUpstreams = stringListOf('trustedUpstreams');
  for (const key of ['notBefore', 'notAfter'] as const) {
    const at = identity[key];
    if (at === undefined) continue;
    if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `serviceIdentity.${key}`);
    }
  }
  if (
    identity.notBefore !== undefined &&
    identity.notAfter !== undefined &&
    Date.parse(String(identity.notBefore)) >= Date.parse(String(identity.notAfter))
  ) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'serviceIdentity.notBefore');
  }
  let delegation: ServiceIdentityConfig['delegation'];
  if (identity.delegation !== undefined) {
    const spec = identity.delegation;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'serviceIdentity.delegation');
    }
    const fields = spec as Record<string, unknown>;
    for (const key of Object.keys(fields)) {
      if (!['subject', 'kind', 'projectId'].includes(key)) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `serviceIdentity.delegation.${key}`);
      }
    }
    if (typeof fields.subject !== 'string' || !fields.subject.trim()) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'serviceIdentity.delegation.subject');
    }
    if (fields.kind !== 'operator' && fields.kind !== 'service') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'serviceIdentity.delegation.kind');
    }
    if (fields.projectId !== undefined && (typeof fields.projectId !== 'string' || !fields.projectId.trim())) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'serviceIdentity.delegation.projectId');
    }
    delegation = {
      subject: fields.subject,
      kind: fields.kind,
      ...(fields.projectId !== undefined ? { projectId: fields.projectId } : {}),
    };
  }
  return {
    subjectService: String(identity.subjectService),
    audience: String(identity.audience),
    keyId: String(identity.keyId),
    ...(purposes !== undefined ? { purposes } : {}),
    ...(acceptedPurposes !== undefined ? { acceptedPurposes } : {}),
    ...(trustedUpstreams !== undefined ? { trustedUpstreams } : {}),
    ...(identity.notBefore !== undefined ? { notBefore: String(identity.notBefore) } : {}),
    ...(identity.notAfter !== undefined ? { notAfter: String(identity.notAfter) } : {}),
    ...(delegation !== undefined ? { delegation } : {}),
  };
};

function validateHttpIdentity(value: unknown): EnterpriseHttpIdentity {
  const invalid = () => new PlatformError('PLATFORM_CONFIG_INVALID', 'identity');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const fields = ['mode', 'audience', 'idpUrl', 'revocationUrl', 'issuerAllowlist'];
  if (Object.keys(value).some(key => !fields.includes(key))) throw invalid();
  const { mode, audience, idpUrl, revocationUrl, issuerAllowlist } = value as Record<string, unknown>;
  const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v === v.trim();
  const endpoint = (v: unknown): v is string => {
    if (!text(v) || !URL.canParse(v)) return false;
    const url = new URL(v);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.search;
  };
  if (mode !== 'enterprise' || !text(audience) || !endpoint(idpUrl) || !endpoint(revocationUrl) ||
      !Array.isArray(issuerAllowlist) || !issuerAllowlist.length || !Array.from(issuerAllowlist).every(text) ||
      new Set(issuerAllowlist).size !== issuerAllowlist.length) throw invalid();
  return { mode, audience, idpUrl, revocationUrl, issuerAllowlist: [...issuerAllowlist] };
}

export function validateConfig(value: unknown): Config {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID');
  }
  const config = value as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (
      ![
        'storePath',
        'controlPgUrl',
        'identity',
        'allowedApps',
        'worker',
        'requireArtifacts',
        'requireReleaseApproval',
        'requireModelHealth',
        'requireModelApproval',
        'assetAdmission',
        'quotas',
        'maxConcurrentRuns',
        'scheduler',
        'formation',
        'reconcileOnStartup',
        'knowledgeStorePath',
        'knowledgePgUrl',
        'knowledgeScope',
        'knowledgeServiceUrl',
        'knowledgeServiceToken',
        'knowledgeServiceRouteToken',
        'knowledgeServiceValidatorToken',
        'knowledgeCaptureServiceUrl',
        'runBindingFile',
        'experimentPolicy',
        'trainingLedgerPath',
        'serviceIdentity',
        'postDirectory',
        'projectDirectory',
        'relayDirectory',
        'releaseTier',
        'usage',
        'spotCheck',
        'dataSecurity',
        'decisionSwitches',
        'knowledgeRetrievalGate',
        'knowledgeCaptureGate',
        'knowledgeReview',
        'knowledgeCuration',
      ].includes(key)
    ) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', key);
    }
  }
  for (const key of ['storePath', 'controlPgUrl', 'knowledgeStorePath', 'knowledgePgUrl'] as const) {
    if (config[key] !== undefined && (typeof config[key] !== 'string' || !config[key].trim())) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', key);
    }
  }
  if (config.allowedApps !== undefined) {
    if (!Array.isArray(config.allowedApps) || config.allowedApps.length > 100) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'allowedApps');
    }
    for (const appId of config.allowedApps) {
      if (typeof appId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(appId)) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', 'allowedApps');
      }
    }
  }
  if (config.requireArtifacts !== undefined && typeof config.requireArtifacts !== 'boolean') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'requireArtifacts');
  }
  for (const key of ['requireReleaseApproval', 'requireModelHealth', 'requireModelApproval'] as const) {
    if (config[key] !== undefined && typeof config[key] !== 'boolean') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', key);
    }
  }
  if (config.assetAdmission !== undefined) {
    if (!config.assetAdmission || typeof config.assetAdmission !== 'object' || Array.isArray(config.assetAdmission)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'assetAdmission');
    }
    const admission = config.assetAdmission as Record<string, unknown>;
    for (const key of Object.keys(admission)) {
      if (key !== 'region' && key !== 'allowedProviders') {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `assetAdmission.${key}`);
      }
    }
    if (admission.region !== undefined && (typeof admission.region !== 'string' || !admission.region.trim())) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'assetAdmission.region');
    }
    if (admission.allowedProviders !== undefined) {
      if (!Array.isArray(admission.allowedProviders)) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', 'assetAdmission.allowedProviders');
      }
      for (const provider of admission.allowedProviders) {
        if (typeof provider !== 'string' || !provider.trim()) {
          throw new PlatformError('PLATFORM_CONFIG_INVALID', 'assetAdmission.allowedProviders');
        }
      }
    }
  }
  if (config.quotas !== undefined) {
    if (!config.quotas || typeof config.quotas !== 'object' || Array.isArray(config.quotas)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'quotas');
    }
    const quotas = config.quotas as Record<string, unknown>;
    for (const key of Object.keys(quotas)) {
      if (key !== 'maxConcurrentRunsPerProject' && key !== 'maxRunsPerDayPerProject') {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `quotas.${key}`);
      }
    }
    for (const key of ['maxConcurrentRunsPerProject', 'maxRunsPerDayPerProject'] as const) {
      if (quotas[key] !== undefined && (!Number.isSafeInteger(quotas[key]) || Number(quotas[key]) < 0 || Number(quotas[key]) > 10_000)) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `quotas.${key}`);
      }
    }
  }
  if (
    config.maxConcurrentRuns !== undefined &&
    (!Number.isSafeInteger(config.maxConcurrentRuns) || (config.maxConcurrentRuns as number) < 0 ||
      (config.maxConcurrentRuns as number) > 100)
  ) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'maxConcurrentRuns');
  }
  if (config.reconcileOnStartup !== undefined && typeof config.reconcileOnStartup !== 'boolean') {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'reconcileOnStartup');
  }
  if (config.knowledgeServiceUrl !== undefined) {
    const url = String(config.knowledgeServiceUrl);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'knowledgeServiceUrl');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'knowledgeServiceUrl');
    }
    // 拒绝带凭据/查询串的目标（与工作台代理同规则）：凭据经 token 配置，不经 URL。
    if (parsed.username || parsed.password || parsed.search) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'knowledgeServiceUrl');
    }
  }
  if (config.knowledgeCaptureServiceUrl !== undefined) {
    const url = String(config.knowledgeCaptureServiceUrl);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'knowledgeCaptureServiceUrl');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'knowledgeCaptureServiceUrl');
    }
    if (parsed.username || parsed.password || parsed.search) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'knowledgeCaptureServiceUrl');
    }
  }
  if (config.knowledgeServiceToken !== undefined && (typeof config.knowledgeServiceToken !== 'string' || !config.knowledgeServiceToken)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'knowledgeServiceToken');
  }
  // 知识服务凭据支持 `env:VAR` secretRef（与知识服务端 resolveHttpConfig 同一形态）：
  // deployment.json 不落凭据，仅声明环境变量名；解析失败/变量缺失在配置校验期拒绝。
  // 架构裁定：受管/生产部署（NODE_ENV=production）凭据一律 `env:VAR` secretRef，
  // 明文值在配置校验期拒绝（与生成侧 model-route-sync requireSecretRef 同口径）；
  // 非生产/本地开发保持兼容，允许明文以便本地装配。
  const resolveKnowledgeSecret = (value: unknown, field: string): string | undefined => {
    if (value === undefined) return undefined;
    const raw = String(value);
    if (!raw.startsWith('env:')) {
      if (process.env.NODE_ENV === 'production') {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `${field}: 生产部署凭据必须声明为 env:VAR secretRef，禁止明文值`);
      }
      return raw;
    }
    const name = raw.slice('env:'.length);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new PlatformError('PLATFORM_CONFIG_INVALID', `${field} (${raw})`);
    const actual = process.env[name];
    if (actual === undefined || actual === '') throw new PlatformError('PLATFORM_CONFIG_INVALID', `${field} (env:${name} 未设置)`);
    return actual;
  };
  const resolvedKnowledgeTokens = {
    knowledgeServiceToken: resolveKnowledgeSecret(config.knowledgeServiceToken, 'knowledgeServiceToken'),
    knowledgeServiceRouteToken: resolveKnowledgeSecret(config.knowledgeServiceRouteToken, 'knowledgeServiceRouteToken'),
    knowledgeServiceValidatorToken: resolveKnowledgeSecret(config.knowledgeServiceValidatorToken, 'knowledgeServiceValidatorToken'),
  };
  // DSH-006/007：通道隔离在装配时强制——员工通道 token 与服务/验证凭据同值会让普通 token
  // 进入服务专属路由，与知识服务端 resolveHttpConfig 的封闭校验一致地拒绝。
  const knowledgeTokens: Array<[keyof Config, unknown]> = [
    ['knowledgeServiceRouteToken', resolvedKnowledgeTokens.knowledgeServiceRouteToken],
    ['knowledgeServiceValidatorToken', resolvedKnowledgeTokens.knowledgeServiceValidatorToken],
  ];
  for (const [key, value] of knowledgeTokens) {
    if (value !== undefined && (typeof value !== 'string' || !value)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', key);
    }
  }
  {
    const employee = resolvedKnowledgeTokens.knowledgeServiceToken;
    const route = resolvedKnowledgeTokens.knowledgeServiceRouteToken;
    const validator = resolvedKnowledgeTokens.knowledgeServiceValidatorToken;
    const shared: Array<[string, string | undefined, string | undefined]> = [
      ['knowledgeServiceRouteToken', employee, route],
      ['knowledgeServiceValidatorToken', employee, validator],
      ['knowledgeServiceValidatorToken', route, validator],
    ];
    for (const [key, left, right] of shared) {
      if (left !== undefined && right !== undefined && left === right) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', `${key}: 必须与员工/其他服务通道凭据不同值`);
      }
    }
  }
  if (config.experimentPolicy !== undefined) {
    const ep = config.experimentPolicy;
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'experimentPolicy');
    }
    const mode = (ep as Record<string, unknown>).mode;
    const trainingArmIds = (ep as Record<string, unknown>).trainingArmIds;
    if (mode !== undefined && mode !== 'required') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', 'experimentPolicy.mode');
    }
    if (trainingArmIds !== undefined) {
      if (!Array.isArray(trainingArmIds) || trainingArmIds.some((id) => typeof id !== 'string' || !id.trim())) {
        throw new PlatformError('PLATFORM_CONFIG_INVALID', 'experimentPolicy.trainingArmIds');
      }
    }
  }
  const allowedApps = Array.isArray(config.allowedApps) ? [...config.allowedApps] : undefined;
  const knowledgeReview = config.knowledgeReview !== undefined
    ? validateKnowledgeReviewConfig(config.knowledgeReview)
    : undefined;
  const knowledgeCuration = config.knowledgeCuration !== undefined
    ? validateKnowledgeCurationConfig(config.knowledgeCuration)
    : undefined;
  // 同一 PENDING 个案不得被 review 与 curation 两套编排重复派发：同时 enabled 属部署配置冲突。
  if (knowledgeReview?.enabled === true && knowledgeCuration?.enabled === true) {
    throw new PlatformError(
      'PLATFORM_CONFIG_INVALID',
      'knowledgeCuration: 不可与 knowledgeReview 同时启用（同一 PENDING 个案只允许一套自动编排）',
    );
  }
  return {
    ...(config.knowledgeStorePath !== undefined ? { knowledgeStorePath: String(config.knowledgeStorePath) } : {}),
    ...(config.storePath !== undefined ? { storePath: String(config.storePath) } : {}),
    ...(config.identity !== undefined ? { identity: validateHttpIdentity(config.identity) } : {}),
    ...(config.controlPgUrl !== undefined ? { controlPgUrl: String(config.controlPgUrl) } : {}),
    ...(allowedApps !== undefined ? { allowedApps } : {}),
    ...(config.worker !== undefined ? { worker: validateWorker(config.worker) } : {}),
    ...((config.requireArtifacts as boolean | undefined) !== undefined
      ? { requireArtifacts: config.requireArtifacts as boolean }
      : {}),
    ...((config.requireReleaseApproval as boolean | undefined) !== undefined
      ? { requireReleaseApproval: config.requireReleaseApproval as boolean }
      : {}),
    ...((config.requireModelHealth as boolean | undefined) !== undefined
      ? { requireModelHealth: config.requireModelHealth as boolean }
      : {}),
    ...((config.requireModelApproval as boolean | undefined) !== undefined
      ? { requireModelApproval: config.requireModelApproval as boolean }
      : {}),
    ...(config.assetAdmission !== undefined
      ? {
          assetAdmission: {
            ...((config.assetAdmission as Record<string, unknown>).region !== undefined
              ? { region: String((config.assetAdmission as Record<string, unknown>).region) }
              : {}),
            ...((config.assetAdmission as Record<string, unknown>).allowedProviders !== undefined
              ? { allowedProviders: [...((config.assetAdmission as Record<string, unknown>).allowedProviders as string[])] }
              : {}),
          },
        }
      : {}),
    ...(config.quotas !== undefined
      ? {
          quotas: {
            ...((config.quotas as Record<string, unknown>).maxConcurrentRunsPerProject !== undefined
              ? { maxConcurrentRunsPerProject: Number((config.quotas as Record<string, unknown>).maxConcurrentRunsPerProject) }
              : {}),
            ...((config.quotas as Record<string, unknown>).maxRunsPerDayPerProject !== undefined
              ? { maxRunsPerDayPerProject: Number((config.quotas as Record<string, unknown>).maxRunsPerDayPerProject) }
              : {}),
          },
        }
      : {}),
    ...(config.maxConcurrentRuns !== undefined
      ? { maxConcurrentRuns: Number(config.maxConcurrentRuns) }
      : {}),
    ...(config.scheduler !== undefined ? { scheduler: validateScheduler(config.scheduler) } : {}),
    ...(config.serviceIdentity !== undefined
      ? { serviceIdentity: validateServiceIdentity(config.serviceIdentity) }
      : {}),
    ...(config.postDirectory !== undefined
      ? { postDirectory: validatePostDirectoryConfig(config.postDirectory) }
      : {}),
    ...(config.projectDirectory !== undefined
      ? { projectDirectory: validateProjectDirectoryConfig(config.projectDirectory) }
      : {}),
    ...(config.relayDirectory !== undefined
      ? { relayDirectory: validateRelayDirectoryConfig(config.relayDirectory) }
      : {}),
    ...(config.releaseTier !== undefined
      ? { releaseTier: validateReleaseTierConfig(config.releaseTier) }
      : {}),
    ...(config.usage !== undefined ? { usage: validateUsageConfig(config.usage) } : {}),
    ...(config.spotCheck !== undefined ? { spotCheck: validateSpotCheckConfig(config.spotCheck) } : {}),
    ...(config.dataSecurity !== undefined
      ? { dataSecurity: validateDataSecurityConfig(config.dataSecurity) }
      : {}),
    ...(config.decisionSwitches !== undefined
      ? { decisionSwitches: validateDecisionSwitches(config.decisionSwitches) }
      : {}),
    knowledgeRetrievalGate: validateKnowledgeRetrievalGate(config.knowledgeRetrievalGate),
    knowledgeCaptureGate: validateKnowledgeCaptureGate(config.knowledgeCaptureGate),
    ...(knowledgeReview !== undefined ? { knowledgeReview } : {}),
    ...(knowledgeCuration !== undefined ? { knowledgeCuration } : {}),
    formation: validateFormation(config.formation ?? {}),
    ...(config.reconcileOnStartup !== undefined ? { reconcileOnStartup: config.reconcileOnStartup } : {}),
    ...(config.knowledgeScope !== undefined ? { knowledgeScope: validateKnowledgeScope(config.knowledgeScope) } : {}),
    ...(config.knowledgeStorePath !== undefined ? { knowledgeStorePath: String(config.knowledgeStorePath) } : {}),
    ...(config.knowledgePgUrl !== undefined ? { knowledgePgUrl: String(config.knowledgePgUrl) } : {}),
    ...(config.knowledgeServiceUrl !== undefined ? { knowledgeServiceUrl: String(config.knowledgeServiceUrl) } : {}),
    // token 字段输出 envRef 解析后的实际值（进程内使用）；绝不回写配置文件或日志。
    ...(resolvedKnowledgeTokens.knowledgeServiceToken !== undefined
      ? { knowledgeServiceToken: resolvedKnowledgeTokens.knowledgeServiceToken }
      : {}),
    ...(resolvedKnowledgeTokens.knowledgeServiceRouteToken !== undefined
      ? { knowledgeServiceRouteToken: resolvedKnowledgeTokens.knowledgeServiceRouteToken }
      : {}),
    ...(resolvedKnowledgeTokens.knowledgeServiceValidatorToken !== undefined
      ? { knowledgeServiceValidatorToken: resolvedKnowledgeTokens.knowledgeServiceValidatorToken }
      : {}),
    ...(config.knowledgeCaptureServiceUrl !== undefined
      ? { knowledgeCaptureServiceUrl: String(config.knowledgeCaptureServiceUrl) }
      : {}),
    ...(config.runBindingFile !== undefined ? { runBindingFile: String(config.runBindingFile) } : {}),
    ...(config.experimentPolicy !== undefined && typeof config.experimentPolicy === 'object' && !Array.isArray(config.experimentPolicy)
      ? {
          experimentPolicy: {
            ...((config.experimentPolicy as { mode?: 'required'; trainingArmIds?: readonly string[] }).mode !== undefined
              ? {
                  mode: (config.experimentPolicy as { mode?: 'required'; trainingArmIds?: readonly string[] }).mode,
                }
              : {}),
            ...((config.experimentPolicy as { mode?: 'required'; trainingArmIds?: readonly string[] }).trainingArmIds !==
            undefined
              ? {
                  trainingArmIds: [
                    ...((config.experimentPolicy as { mode?: 'required'; trainingArmIds?: readonly string[] })
                      .trainingArmIds as readonly string[]),
                  ],
                }
              : {}),
          },
        }
      : {}),
    ...(config.trainingLedgerPath !== undefined ? { trainingLedgerPath: String(config.trainingLedgerPath) } : {}),
  };
}

/** The one control-plane home (E0d): `DSH_HOME` when set, else the checked-out default. Every
 *  entrypoint resolves fallback paths through this helper so no two defaults can silently drift. */
export function resolveControlHome(): string {
  return resolve(process.env.DSH_HOME ?? '.runtime/dsh-home');
}

/** The canonical control-plane store filename. `workbench.sqlite` was a divergent api-cli default;
 *  the E0d fallback unifies the entry point by naming and leaves any old file untouched — there is
 *  no data migration, and an operator with an old `workbench.sqlite` must move it explicitly. */
export const CONTROL_STORE_FILENAME = 'control.sqlite';

export function defaultControlStorePath(home: string = resolveControlHome()): string {
  return resolve(home, 'platform', CONTROL_STORE_FILENAME);
}

export function resolveStorePath(config: Config): string {
  const home = resolveControlHome();
  return config.storePath ? resolve(home, config.storePath) : defaultControlStorePath(home);
}

/** 控制存储 PG 连接解析：显式 controlPgUrl 优先，其次 `EC_CLINICAL_PG_URL`；都没有返回
 *  undefined（dev/test 走 SQLite）。生产/部署装配的强制由入口在装配时裁决。 */
export function resolveControlPgUrl(config: Config, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = config.controlPgUrl ?? env.EC_CLINICAL_PG_URL;
  return url === undefined || url.trim() === '' ? undefined : url;
}

/** Knowledge store path resolution mirrors storePath: absolute, or relative to DSH_HOME. */
export function resolveKnowledgeStorePath(config: Config): string | undefined {
  if (config.knowledgeStorePath === undefined) return undefined;
  return resolve(resolveControlHome(), config.knowledgeStorePath);
}
