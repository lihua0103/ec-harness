/** Local workbench server: platform-control API + static workbench assets.
 *
 *  Intended for local development and review only. It binds to loopback and installs a fixed
 *  local operator principal; production deployments must terminate identity and authorization
 *  before this server. `--seed` registers a clearly synthetic application and model catalog so
 *  the UI can be exercised without claiming a real business release or model call.
 */
import { resolve } from 'node:path';
import { PlatformControlService } from './service.js';
import { LocalOperatorPolicy, type Principal } from './policy.js';
import { devPrincipal } from './dev-accounts.js';
import { startWorkbenchServer, type Authenticator } from './http.js';
import { resolveIdentityAuthenticator } from '@ec-clinical/platform-identity';
import { resolveEnterpriseIdentityConfig } from './identity/enterprise-identity-config.js';
import { runDoctor } from './doctor.js';
import { facadePgUrlForStore, type AppReleaseDraft } from './store.js';
import { readDeployment } from './deployment.js';
import { defaultControlStorePath, resolveControlHome, resolveControlPgUrl, resolveStorePath, type Config } from './config.js';
import { configureControlService, openControlStore, startControlRuntime, type ControlStoreWiring } from './bootstrap.js';
import { TrainingLedger } from './training.js';
import { createTrainingWiring } from './wiring/training-wiring.js';
import { createIsolationEvidenceWiring } from './isolation/isolation-evidence-wiring.js';
import { createPgConnectorStore } from './integration/connector-store.js';
import { openCandidateProvenanceStore } from './delivery/candidate-provenance-store.js';
import { PersistentMembershipChannel, TenantChannelStore } from './identity/tenant-channel.js';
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
 *  缺省）定时重读并同步，定时器 unref() 不阻止进程退出。同步失败只向 log 写一行
 *  membership-directory-sync-failed，不阻止启动。 */
const attachMembershipDirectory = async (
  service: PlatformControlService,
  env: Record<string, string | undefined>,
  log: (line: string) => void,
): Promise<void> => {
  const directory = env.EC_CLINICAL_MEMBERSHIP_DIRECTORY;
  if (!directory) return;
  const store = new TenantChannelStore(service.database);
  const channel = new PersistentMembershipChannel(store);
  service.setMembershipChannel(channel);
  const syncOnce = async (): Promise<void> => {
    const snapshot: DirectorySnapshot = /^https?:\/\//i.test(directory)
      ? await fetchDirectorySnapshot(directory)
      : readDirectorySnapshotFile(resolve(directory));
    syncDirectoryMembership({ channel, snapshot, historyOf: (projectId, subjectId) => store.historyOf(projectId, subjectId) });
  };
  try {
    await syncOnce();
  } catch {
    log('membership-directory-sync-failed');
  }
  const requested = Number(env.EC_CLINICAL_MEMBERSHIP_SYNC_MS);
  const intervalMs = Number.isSafeInteger(requested) && requested >= 1000 && requested <= 600000 ? requested : 5000;
  const timer = setInterval(() => {
    void syncOnce().catch(() => log('membership-directory-sync-failed'));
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
const principal: Principal = devPrincipal(process.env.PLATFORM_DEV_ACCOUNT ?? process.env.PLATFORM_DEV_PRINCIPAL);

const RUNTIME_DIGEST = 'd'.repeat(64);
const syntheticRelease: AppReleaseDraft = {
  descriptor: {
    appId: 'ec.synthetic.probe',
    version: '1.0.0',
    displayName: '合成探针应用',
    description: '本地工作台演示用合成应用；不执行任何业务代码，不代表真实发布。',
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

// D09/F04: identity is resolved and validated BEFORE the store opens, applications register,
// startup reconciliation runs or the scheduler starts. A rejected identity configuration must not
// leave business side effects (reconciliation/dispatch) behind just because HTTP later refuses.
// Enterprise verification requires a deployment-supplied verifier (trusted keys / replay /
// revocation source) and a real directory (D03 §4.1, BLOCKED) — the JSON CLI path cannot
// fabricate those, so enterprise refuses to start here rather than downgrade. IDN-02: the
// deployment supplies audience / IdP base URL / revocation endpoint in `identity`; key discovery
// runs at assembly, so an unreachable issuer or a missing endpoint refuses the start.
// Local review keeps
// the fixed principal as an explicit development double; enterprise mode has no implicit
// fixed-principal fallback (D03 F11). Hosted entries that lack the identity dependency therefore
// fail before any business initialization.
type IdentityConfigInput = {
  mode?: 'local-operator' | 'enterprise';
  developmentDouble?: boolean;
  testAdapter?: boolean;
  audience?: string;
  idpUrl?: string;
  issuerAllowlist?: readonly string[];
  revocationUrl?: string;
};
const identityInput = (deploymentConfig as Record<string, unknown>).identity as IdentityConfigInput | undefined;
let authenticate: Authenticator;
let identityMode: 'local-operator' | 'enterprise';
try {
  if (identityInput?.mode === 'enterprise') {
    // Missing endpoints surface as '' and are rejected by the resolver (fail-closed config check).
    // The module already runs top-level-await startup steps (workbench server, deployment read).
    const enterprise = await resolveEnterpriseIdentityConfig({
      audience: identityInput.audience ?? '',
      idpUrl: identityInput.idpUrl ?? '',
      revocationUrl: identityInput.revocationUrl ?? '',
      ...(identityInput.issuerAllowlist !== undefined
        ? { issuerAllowlist: identityInput.issuerAllowlist }
        : {}),
    });
    const resolved = resolveIdentityAuthenticator(enterprise.runtime);
    authenticate = resolved.authenticate;
    identityMode = resolved.mode;
  } else {
    const resolved = resolveIdentityAuthenticator({ mode: 'local-operator', developmentDouble: principal });
    authenticate = resolved.authenticate;
    identityMode = resolved.mode;
  }
} catch (error) {
  console.error(`身份配置被拒绝（拒绝启动）：${error instanceof Error ? error.message : 'UNKNOWN'}`);
  process.exit(1);
}
// F09: the hosted entry has no local trust boundary. A fixed local principal behind a hosted
// descriptor is not enterprise authentication, so the control process refuses before the store is
// opened, runs reconciled or the scheduler starts. A deployment supplies the verifier through its
// own authenticated entry; this JSON CLI cannot fabricate trusted keys/replay/revocation.
const entry = arg('entry') ?? 'local';
if (entry !== 'local' && entry !== 'hosted') {
  console.error(`未知入口类型：${entry}（只接受 local 或 hosted）。`);
  process.exit(1);
}
if (entry === 'hosted' && identityMode !== 'enterprise') {
  console.error(
    'hosted 入口被拒绝（拒绝启动）：缺少可验证的企业身份依赖。' +
    'hosted 必须由部署的认证入口提供 enterprise 验证器（受信密钥 / replay / 撤销源），' +
    '不能使用本地开发替身 Principal。',
  );
  process.exit(1);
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

const policy = new LocalOperatorPolicy();
const service = new PlatformControlService(storePath, null, policy, {
  requireArtifacts: deploymentConfig.requireArtifacts ?? true,
  requireReleaseApproval: deploymentConfig.requireReleaseApproval ?? false,
  requireModelHealth: deploymentConfig.requireModelHealth ?? false,
  requireModelApproval: deploymentConfig.requireModelApproval ?? false,
  // REL-01：应用登记必须声明 requiredRoles；部署入口默认开启，显式 off 才兼容旧描述符。
  requireAppRequiredRoles: process.env.EC_CLINICAL_REQUIRE_APP_REQUIRED_ROLES !== 'off',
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
// IDN-03：企业项目目录成员/撤权通道。设置 EC_CLINICAL_MEMBERSHIP_DIRECTORY 才装配；目录不可达
// 或快照不合法只记一行 stderr，启动继续（已落库事件保持可判定，下一轮同步补齐）。
await attachMembershipDirectory(service, process.env, console.error);
if (deployment) {
  for (const application of deployment.applications) service.registerApp(application, principal);
  service.seedModelCatalogFromDeployment(deployment.catalog, principal);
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
    service.registerApp(syntheticRelease, principal);
    service.registerModelCatalog(syntheticCatalog, principal);
  } catch (error) {
    console.error(`Seed failed: ${error instanceof Error ? error.message : 'unknown'}`);
    service.close();
    process.exit(1);
  }
}

// D09/F04: the identity entry was resolved before the store/service/runtime above; nothing to do
// here. Keeping the validation earlier means a rejected configuration cannot have already
// reconciled runs, registered applications or started dispatch.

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
  runtime.stop();
  try {
    await running.close();
  } finally {
    service.close();
  }
  process.exit(0);
};
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void shutdown());
