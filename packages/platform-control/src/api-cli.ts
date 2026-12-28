/** 本地工作台允许开发替身与合成演示。正式入口要求企业身份、发布审批，禁止演示数据。 */
import { resolve } from 'node:path';
import { PlatformControlService } from './service.js';
import { AuthorizationError, LocalOperatorPolicy, type Principal } from './policy.js';
import { createRoleCardAuthority } from './identity/role-card-authority.js';
import { createPlannerFromDeploymentConfig } from './scenarios/planner-config.js';
import { isProductionProcess } from './bootstrap.js';
import { devPrincipal } from './dev-accounts.js';
import { startWorkbenchServer, type Authenticator } from './http.js';
import { resolveIdentityAuthenticator } from '@ec-clinical/platform-identity';
import { enterpriseHttpPrincipal } from './identity/enterprise-http-principal.js';
import { resolveEnterpriseIdentityConfig, type ResolvedEnterpriseIdentity } from './identity/enterprise-identity-config.js';
import { runDoctor } from './doctor.js';
import { facadePgUrlForStore, type AppReleaseDraft } from './store.js';
import { readDeployment } from './deployment.js';
import { defaultControlStorePath, resolveControlHome, resolveControlPgUrl, resolveStorePath, type Config } from './config.js';
import { configureControlService, openControlStore, startControlRuntime, type ControlStoreWiring } from './bootstrap.js';
import { attachRoleEvaluationGateRuntime } from './bootstrap.js';
import { evalPreregV1Enabled } from './training/preregistration.js';
import type { PairedClusterBootstrapPort } from './training/role-evaluation-gate.js';
import { TrainingLedger } from './training.js';
import { createTrainingWiring } from './wiring/training-wiring.js';
import { createIsolationEvidenceWiring } from './isolation/isolation-evidence-wiring.js';
import { createPgConnectorStore } from './integration/connector-store.js';
import { openCandidateProvenanceStore } from './delivery/candidate-provenance-store.js';
import { runInTenantTransaction } from './tenant-transaction.js';
import { PersistentMembershipChannel, TenantChannelStore } from './identity/tenant-channel.js';
import { EnterpriseClinicalPolicy } from './identity/enterprise-clinical-policy.js';
import { fetchDirectorySnapshot, readDirectorySnapshotFile, syncDirectoryMembership, type DirectorySnapshot } from './identity/directory-membership.js';

const args = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const flag = (name: string): boolean => args.includes(`--${name}`);

/** IDN-03：企业项目目录成员/撤权通道装配。设置 EC_CLINICAL_MEMBERSHIP_DIRECTORY（文件路径或
 *  http/https 地址）才装配：成员事件经 TenantChannelStore 落库并挂为控制面撤权通道；启动时
 *  同步一次，之后按 EC_CLINICAL_MEMBERSHIP_SYNC_MS（缺省 5000，允许 1000–600000，越界用
 *  缺省）定时重读并同步，定时器 unref() 不阻止进程退出。正式环境首次失败拒绝启动，
 *  后续同步失败则在成功恢复前拒绝使用过期的成员授权。 */
const attachMembershipDirectory = async (
  service: PlatformControlService,
  env: Record<string, string | undefined>,
  log: (line: string) => void,
  control: ControlStoreWiring,
  scope: Config['knowledgeScope'],
  authority?: EnterpriseClinicalPolicy,
): Promise<void> => {
  const directory = env.EC_CLINICAL_MEMBERSHIP_DIRECTORY;
  if (!directory) {
    if (authority || production) throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED');
    return;
  }
  const tenant = scope?.mode === 'enterprise' ? scope.orgId : undefined;
  const { store: platform } = control;
  if ((production && (!authority || !tenant || !platform || platform.db !== service.database))
    || (authority && /^http:/i.test(directory))) {
    throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED');
  }
  const store = new TenantChannelStore(service.database, { migrated: production });
  const channel = new PersistentMembershipChannel(store);
  const requested = Number(env.EC_CLINICAL_MEMBERSHIP_SYNC_MS);
  const intervalMs = Number.isSafeInteger(requested) && requested >= 1000 && requested <= 600000 ? requested : 5000;
  service.setMembershipChannel(authority ? {
    subscribe: handler => channel.subscribe(handler),
    events() {
      return authority.membershipView(channel.events());
    },
  } : channel);
  const syncOnce = async (): Promise<void> => {
    const snapshot: DirectorySnapshot = /^https?:\/\//i.test(directory)
      ? await fetchDirectorySnapshot(directory)
      : readDirectorySnapshotFile(resolve(directory));
    const apply = () => syncDirectoryMembership({
      channel, snapshot, historyOf: (projectId, subjectId) => store.historyOf(projectId, subjectId),
    });
    // 目录读取先完成，历史查询和整批成员事件写入再共用一笔短事务。
    if (authority) {
      authority.sync(snapshot, () => platform && tenant ? runInTenantTransaction(platform, tenant, apply) : apply());
    } else apply();
  };
  try {
    await syncOnce();
  } catch {
    if (production || authority) throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'membership-directory-sync-failed');
    log('membership-directory-sync-failed');
  }
  let syncing = false;
  const timer = setInterval(() => {
    if (syncing) return;
    syncing = true;
    void syncOnce().catch(() => {
      authority?.invalidate();
      log('membership-directory-sync-failed');
    }).finally(() => { syncing = false; });
  }, intervalMs);
  timer.unref();
};

const port = Number(arg('port') ?? process.env.PORT ?? 3083);
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
  console.error('Invalid port.');
  process.exit(1);
}
// Retirement (2026-11-12): the old static front end is no longer served by default. The native
// DSH plugin page is the product entry; `--app <dir>` remains an explicit, reversible rollback.
const appArg = arg('app');
const appDir = appArg ? resolve(appArg) : undefined;
const home = resolveControlHome();
const production = isProductionProcess();
const entry = arg('entry') ?? (production ? 'hosted' : 'local');
if (entry !== 'local' && entry !== 'hosted') {
  console.error(`未知入口类型：${entry}（只接受 local 或 hosted）。`);
  process.exit(1);
}
if (production && flag('seed')) {
  console.error('生产入口禁止 --seed 合成演示数据。');
  process.exit(1);
}
const deploymentPath = arg('deployment') ?? process.env.PLATFORM_WORKBENCH_DEPLOYMENT;
const deployment = deploymentPath ? await readDeployment(resolve(deploymentPath)) : null;
if (deployment && flag('seed')) throw new Error('真实执行配置不能与合成演示目录同时启用。');
// F09: a declared workspace must be the one the executor actually runs in. The flag is wired by
// comparing it with the control config (a mismatch refuses the start) instead of being accepted and
// ignored; without an executor there is no workspace to wire, so the flag is refused.
const workspaceArg = arg('workspace');
if (workspaceArg) {
  const declared = resolve(workspaceArg);
  const configured = deployment?.config.worker?.workspace;
  if (!configured) {
    console.error('--workspace 被拒绝：当前部署没有配置执行器（deployment.config.worker），声明的 workspace 无法接线。');
    process.exit(1);
  }
  if (resolve(configured) !== declared) {
    console.error(`--workspace 被拒绝：${declared} 与控制配置 worker.workspace ${configured} 不一致。`);
    process.exit(1);
  }
}
// E0d: one canonical fallback store name. An old `workbench.sqlite` from before the unification
// stays on disk untouched (no data migration) — it is simply no longer the default entry point.
const storePath = resolve(arg('store') ?? (deployment ? resolveStorePath(deployment.config) : defaultControlStorePath(home)));

const RUNTIME_DIGEST = 'd'.repeat(64);
const syntheticRelease: AppReleaseDraft & { descriptor: import('./registry.js').ScenarioAwareDescriptor } = {
  descriptor: {
    appId: 'ec.synthetic.probe',
    version: '1.0.0',
    displayName: '合成探针应用',
    description: '本地工作台演示用合成应用；不执行任何业务代码，不代表真实发布。',
    requiredRoles: ['clinical.dm'],
    accountability: {
      businessOwner: '本地合成探针维护人员',
      capabilityLimits: ['仅供本地界面联调，禁止生产数据与临床交付'],
      acceptanceSamples: ['scripts/ui-live-verify.mjs --stage synthetic'],
    },
    materialRoles: ['合成资料'],
    resultTypes: ['合成结果'],
  },
  requiredCapabilities: [{ capabilityId: 'synthetic.probe', version: '1.0.0' }],
  providers: [
    {
      capabilityId: 'synthetic.probe',
      version: '1.0.0',
      pluginId: 'synthetic-probe',
      pluginVersion: '1.0.0',
      artifactDigest: 'a'.repeat(64),
      protocolVersion: '1',
      inputSchemaVersion: '1',
      outputSchemaVersion: '1',
      dependencies: [],
    },
  ],
  runtimeBundleDigest: RUNTIME_DIGEST,
};
const syntheticCatalog = {
  catalogId: 'local.development',
  runtimeBundleDigest: RUNTIME_DIGEST,
  defaultSelectionId: 'model.deepseek-flash',
  entries: [
    {
      selectionId: 'model.deepseek-flash',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      displayName: 'DeepSeek-V4.1-Flash',
      description: '锁定 DSH 0.2.2-rc.5 内置清单中的模型；本地演示不发起模型调用。',
      adapter: 'dsh-llm-deepseek',
      adapterVersion: '0.2.2-rc.5',
      enabled: true,
      verification: 'provider-declared',
      capabilities: { contextWindow: 1048576, modalities: ['text', 'image'], reasoning: 'unknown' },
      parameters: { maxTokens: true },
    },
    {
      selectionId: 'model.deepseek-pro',
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      displayName: 'DeepSeek-V4-Pro',
      description: '锁定 DSH 0.2.2-rc.5 内置清单中的模型；本地演示不发起模型调用。',
      adapter: 'dsh-llm-deepseek',
      adapterVersion: '0.2.2-rc.5',
      enabled: true,
      verification: 'provider-declared',
      capabilities: { contextWindow: 1048576, modalities: ['text'], reasoning: 'unknown' },
      parameters: { maxTokens: true },
    },
  ],
};

const deploymentConfig: Config = deployment?.config ?? {};
// 在开任何存储、启动调度或登记应用前拒绝不完整配置。生产缺省入口按 hosted 校验。
const identityInput = deploymentConfig.identity;
if ((production || entry === 'hosted') && (entry !== 'hosted' || identityInput?.mode !== 'enterprise')) {
  console.error('hosted 入口被拒绝（拒绝启动）：必须使用 enterprise 验证器，不能使用本地开发替身 Principal。');
  process.exit(1);
}
if (production && deploymentConfig.requireReleaseApproval !== true) {
  console.error('生产入口必须显式启用 requireReleaseApproval 发布审批。');
  process.exit(1);
}
let authenticate: Authenticator;
let identityMode: 'local-operator' | 'enterprise';
let enterprise: ResolvedEnterpriseIdentity | undefined;
let registration: Principal;
try {
  if (identityInput?.mode === 'enterprise') {
    enterprise = await resolveEnterpriseIdentityConfig(identityInput);
    authenticate = enterpriseHttpPrincipal(enterprise, deploymentConfig.knowledgeScope);
    identityMode = 'enterprise';
    // 仅用于启动时登记受部署配置控制的应用和目录，绝不返回给请求或用于审批。
    registration = { actorId: 'deployment:registration', kind: 'operator', role: 'admin' };
    enterprise.start();
  } else {
    // C-30：local-operator 的开发替身必须显式声明（PLATFORM_DEV_ACCOUNT / PLATFORM_DEV_PRINCIPAL），
    // 不再静默回落默认 admin；显式启用时打印告警，提醒不得用于共享网络或生产主机。
    const devAccount = process.env.PLATFORM_DEV_ACCOUNT ?? process.env.PLATFORM_DEV_PRINCIPAL;
    if (devAccount === undefined || devAccount.trim() === '') {
      console.error('local-operator 入口需要显式开发账号：设置 PLATFORM_DEV_ACCOUNT（拒绝无凭据默认 admin）。');
      process.exit(1);
    }
    console.warn('警告：local-operator 开发替身已显式启用（仅限本地开发，不得用于共享网络或生产主机）。');
    registration = devPrincipal(devAccount);
    const resolved = resolveIdentityAuthenticator({ mode: 'local-operator', developmentDouble: registration });
    authenticate = resolved.authenticate;
    identityMode = resolved.mode;
  }
} catch (error) {
  console.error(`身份配置被拒绝（拒绝启动）：${error instanceof Error ? error.message : 'UNKNOWN'}`);
  process.exit(1);
}

// H01-04：训练 OFF 臂先验授权装配。trainingLedgerPath 配置时装配 arm 只读查询；
// 缺省不装配查询，服务层仅按 experimentPolicy 允许清单校验（未配置则 required 语义拒绝任何 OFF）。
// 台账实例只建一次：既供 arm 只读查询，也交给训练接线（同一实例，不另建第二个）。
let trainingLedger: TrainingLedger | undefined;
let trainingArmLookup: ((armId: string) => { knowledgeMode: 'OFF' | 'ON'; state: string } | undefined) | undefined;
if (deploymentConfig.trainingLedgerPath) {
  const ledgerPath = resolve(home, deploymentConfig.trainingLedgerPath);
  trainingLedger = new TrainingLedger(ledgerPath);
  const ledger = trainingLedger;
  trainingArmLookup = (armId: string) => {
    const arm = ledger.armGet(armId);
    return arm ? { knowledgeMode: arm.knowledgeMode, state: arm.state } : undefined;
  };
}

// M5：控制存储装配。控制 PG URL 存在时用 PgPlatformStore；生产/部署装配缺 URL 拒绝启动，
// 只有 dev/test 允许回落 SQLite（storePath）。
let controlStore: ControlStoreWiring;
try {
  controlStore = openControlStore(deploymentConfig, { deploymentConfigured: deployment !== null });
} catch (error) {
  console.error(`控制存储配置被拒绝（拒绝启动）：${error instanceof Error ? error.message : 'UNKNOWN'}`);
  process.exit(1);
}

const grantScope = deploymentConfig.knowledgeScope;
const requestedSync = Number(process.env.EC_CLINICAL_MEMBERSHIP_SYNC_MS);
const directoryPolicy = identityMode === 'enterprise' ? new EnterpriseClinicalPolicy({
  orgId: grantScope?.mode === 'enterprise' ? grantScope.orgId ?? '' : '',
  region: grantScope?.mode === 'enterprise' ? grantScope.region ?? '' : '',
  allowedApps: deploymentConfig.allowedApps, registration,
  intervalMs: Number.isSafeInteger(requestedSync) && requestedSync >= 1000 && requestedSync <= 600000 ? requestedSync : 5000,
}) : undefined;
const policy = directoryPolicy ?? new LocalOperatorPolicy({ allowedApps: deploymentConfig.allowedApps });
// CR01-05 r2：实例闭包权威（默认部署包 loader，全 pending 生产恒拒，不代签）；授权侧经 configureRunAuthorizationWiring 同 loader 同解析器。
const roleCardAuthority = createRoleCardAuthority();
const autonomousPlanner = createPlannerFromDeploymentConfig(deploymentConfig.autonomousPlanning, process.env);
const service = new PlatformControlService(storePath, null, policy, {
  ...(autonomousPlanner === undefined ? {} : { autonomousPlanner }),
  requireArtifacts: deploymentConfig.requireArtifacts ?? true,
  requireReleaseApproval: deploymentConfig.requireReleaseApproval ?? false,
  requireModelHealth: deploymentConfig.requireModelHealth ?? false,
  requireModelApproval: deploymentConfig.requireModelApproval ?? false,
  // REL-01：应用登记必须声明 requiredRoles；部署入口默认开启，显式 off 才兼容旧描述符。
  requireAppRequiredRoles: process.env.EC_CLINICAL_REQUIRE_APP_REQUIRED_ROLES !== 'off',
  // CR01-05 r2：生产入口注入派步逐次核卡实例读口（与 Run 授权同 loader 同解析器）；共用 bootstrap isProductionProcess。
  // 演练（非 production）不伪装生产：不注入，评测路径行为不变（service:676 缺省不启用）。
  ...(production ? { roleCardVerified: roleCardAuthority.verified } : {}),
  ...(controlStore.store !== undefined ? { store: controlStore.store } : {}),
  artifactRoot: controlStore.artifactRoot,
  // ENT-04：部署级资产准入（region/allowedProviders）；缺省不启用，既有部署行为不变。
  ...(deploymentConfig.assetAdmission !== undefined
    ? { assetAdmission: deploymentConfig.assetAdmission }
    : {}),
  ...(deploymentConfig.quotas !== undefined ? { quotas: deploymentConfig.quotas } : {}),
  ...(deploymentConfig.maxConcurrentRuns !== undefined
    ? { maxConcurrentRuns: deploymentConfig.maxConcurrentRuns }
    : {}),
  // H01-04：训练 OFF 臂先验授权表（部署级）；缺省时服务层按 required 语义拒绝任何显式 OFF。
  ...(deploymentConfig.experimentPolicy !== undefined
    ? { experimentPolicy: deploymentConfig.experimentPolicy }
    : {}),
  ...(trainingArmLookup !== undefined ? { trainingArmLookup } : {}),
  ...(deploymentConfig.worker?.osDomainPolicy !== undefined
    ? { osDomainPolicy: deploymentConfig.worker.osDomainPolicy }
    : {}),
});
// WP4: shared assembly with the DSH bundle entry — executor registration, knowledge tenant scope
// and the read-only Run knowledge snapshot source are wired identically for both entries.
// QCP-03：候选修订来源在同一连接上挂接，Run 收口时按 runId 取已登记修订做绑定校验。
service.setCandidateProvenanceStore(openCandidateProvenanceStore(service.database));
configureControlService(service, deploymentConfig);
// KT-0h：部署声明的受控文件清单接入；未声明时保持 null，每个 Run 如实记录 BOUNDARY_NOT_ENFORCED。
service.setReadBoundary(deployment?.readBoundary ?? null);
// 受信机构来自部署配置，目录内容不能切换租户。
await attachMembershipDirectory(service, process.env, console.error, controlStore, deploymentConfig.knowledgeScope, directoryPolicy);
if (deployment) {
  for (const application of deployment.applications) service.registerApp(application, registration);
  service.seedModelCatalogFromDeployment(deployment.catalog, registration);
}
// 启动硬诊断：只读直查控制库两张核心表的行数——连错库 / 空库在启动行即可见，不靠事后排查。
try {
  const works = service.database.prepare('SELECT count(*)::int AS n FROM works').get()?.n;
  const projects = service.database.prepare('SELECT count(*)::int AS n FROM projects').get()?.n;
  console.log(`Control store rows: works=${works}, projects=${projects}`);
} catch (error) {
  console.error(`Control store row count failed: ${error instanceof Error ? error.message : 'UNKNOWN'}`);
}
// WP4: reconcile-before-schedule, identical to the bundle entry; scheduler-disabled or
// worker-less configurations start zero dispatch loops.
const runtime = startControlRuntime(service, deploymentConfig);
if (flag('seed')) {
  try {
    service.registerApp(syntheticRelease, registration);
    service.registerModelCatalog(syntheticCatalog, registration);
  } catch (error) {
    console.error(`Seed failed: ${error instanceof Error ? error.message : 'unknown'}`);
    service.close();
    process.exit(1);
  }
}

// D09/F04: the identity entry was resolved before the store/service/runtime above; nothing to do
// here. Keeping the validation earlier means a rejected configuration cannot have already
// reconciled runs, registered applications or started dispatch.

// EL-16（CR01）：开关开启时挂评测闸运行时（评测闸 + 预登记独立留档），评测与升档门只认服务端
// 留档判定。项目簇配对 bootstrap 统计实现来自仓库共享纯函数模块 scripts/lib/statistics
// （src 不静态依赖脚本侧模块，经此处组合根注入；esbuild bundle 入口时一并打包解析）。
// 挂载失败（模块缺失或校验拒绝）在启动期显式失败，不静默降级；开关关闭不挂载、零开销。
if (evalPreregV1Enabled()) {
  // @ts-expect-error 非包依赖的纯函数 JS 统计模块，按仓库约定只经组合根注入。
  const statistics = await import('../../../scripts/lib/statistics/cluster-bootstrap.mjs');
  attachRoleEvaluationGateRuntime({
    db: service.database,
    now: () => new Date().toISOString(),
    bootstrap: statistics.default as PairedClusterBootstrapPort,
  });
}

const running = await startWorkbenchServer({
  service,
  appDir,
  authenticate,
  // TRN-02：台账装配时挂训练族（与上方 arm 查询同一实例）；未装配则不传，训练路径回 503。
  ...(trainingLedger === undefined
    ? {}
    : {
      training: createTrainingWiring({
        ledger: trainingLedger,
        authorize: (principal, action, resource) => policy.authorize(principal, action, resource),
      }),
    }),
  // ISO-01/ISO-02：隔离取证接入。service.database（= store.db）在 SQLite 回落与 PG 注入两种
  // 装配下都恒有值，与上方候选修订来源（openCandidateProvenanceStore(service.database)）同一
  // 句柄；容器试点经它落库，拿不到 db 时装配函数返回 undefined，http 层如实拒绝。
  isolationEvidence: createIsolationEvidenceWiring({ db: service.database }),
  // ENT-07：集成连接器台账；SIEM 出口按台账裁决 kind 与获准目标；PG/SQLite 共用同一实现。
  connectors: createPgConnectorStore(service.database),
  workspace: {
    name: process.env.PLATFORM_WORKSPACE_NAME ?? '本地工作区',
    note: identityMode === 'enterprise'
      ? '企业身份模式：断言验证已接入；项目授权由部署目录决定。'
      : (deployment ? '本地操作者模式（开发替身 Principal）：使用真实 DeepSeek Harness 执行，尚未接入企业身份服务。' : '本地设置模式：尚未配置执行环境，请先完成环境配置。'),
  },
  configuration: {
    mode: identityMode,
    worker: { configured: !!deployment?.config.worker, ...(deployment?.config.worker ? {
      profile: deployment.config.worker.profile, workspace: deployment.config.worker.workspace,
    } : {}) },
    instructions: deployment ? ['运行将使用已配置的 Harness profile；实际可用性以本次执行结果为准。'] : [
      '登记项目和执行主机上可访问的工作空间。',
      '通过 --deployment 指定非秘密运行配置，绑定已安装的应用、模型目录与 Harness profile。',
      '模型凭据由执行环境提供，不需要员工在工作目标中填写密钥。',
    ],
  },
  doctor: async () => runDoctor({
    storePath,
    ...(deployment?.config.worker ? { worker: deployment.config.worker } : {}),
  }),
  port,
});

// 诊断：storePath 只是门面坐标，实际落库是派生 PG 库——启动行直接打印 host:port/database
//（不含口令），连错库一眼可见；基址解析失败只如实标注，不阻止启动。
const controlPgTarget = (() => {
  try {
    const url = new URL(facadePgUrlForStore(storePath, resolveControlPgUrl(deploymentConfig, process.env) ?? undefined));
    return `${url.host}${url.pathname}`;
  } catch {
    return '(pg-target-unresolved)';
  }
})();
console.log(`Workbench ready: ${running.url} (store: ${controlPgTarget}, app: ${appDir ?? 'api-only'})`);

const shutdown = async () => {
  enterprise?.stop();
  runtime.stop();
  try {
    await running.close();
  } finally {
    service.close();
  }
  process.exit(0);
};
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void shutdown());
