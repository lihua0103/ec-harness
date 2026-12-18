// Generate a non-secret local workbench deployment: worker profile binding, app releases,
// and a model catalog for the provider route the worker environment actually mounts.
// It never writes credentials; provider keys stay in the execution environment.
//
// Release drafts come from the shared manifest conversion in platform-control
// (release-manifest.ts): this script does not pick descriptor fields itself. Bundle facts are
// deployment inputs (worker profile + locked DSH base) and stay computed here.
const { createHash } = require('node:crypto');
const { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// 控制库名。须与 packages/platform-control/src/config.ts:838 的 CONTROL_STORE_FILENAME 保持一致：
// 该常量在 TS 里，平台包只用动态 import() 读取编译产物，无法在本文件顶层同步取值，故此处复写。
// 任一侧改名时两处同时改。
const CONTROL_STORE_FILENAME = 'control.sqlite';

/** 引擎身份：只认锁定上游 DSH 自己的 checkout。`upstream/` 本身不是 git 仓库，对它执行
 *  `git rev-parse` 会静默上溯到外层公司仓库（D08 实测：返回 5e69596 而非引擎 9c2670d），
 *  因此路径必须显式指到 `upstream/deepseek-harness-git`，并要求 git HEAD 与 package.json
 *  同时可读。查询失败时拒绝生成受管部署；只有显式 `--development-double` 才允许记录
 *  `unknown` 身份，且该封套不得进入受管派发。 */
function upstreamEngineIdentity() {
  const { spawnSync } = require('node:child_process');
  const engineCheckout = path.join(root, 'upstream', 'deepseek-harness-git');
  const git = spawnSync('git', ['-C', engineCheckout, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true });
  const commit = git.status === 0 ? git.stdout.trim() : '';
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(engineCheckout, 'package.json'), 'utf8'));
  } catch {
    manifest = undefined;
  }
  const valid =
    /^[0-9a-f]{40}$/.test(commit) &&
    typeof manifest?.name === 'string' && manifest.name.length > 0 &&
    typeof manifest?.version === 'string' && manifest.version.length > 0;
  if (!valid) {
    if (!developmentDouble) {
      throw new Error(
        `upstream engine identity unavailable at ${engineCheckout} (git HEAD or package.json): ` +
        'refusing to generate a managed deployment. --development-double records an explicitly untrusted identity.',
      );
    }
    return {
      checkout: path.basename(engineCheckout),
      commit: 'unknown',
      package: typeof manifest?.name === 'string' && manifest.name ? manifest.name : 'unknown',
      version: typeof manifest?.version === 'string' && manifest.version ? manifest.version : 'unknown',
    };
  }
  return {
    checkout: path.basename(engineCheckout),
    commit,
    package: manifest.name,
    version: manifest.version,
  };
}

const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
// 显式开发替身：允许引擎身份为 unknown，仅供本地复现；受管封套核验会拒绝这种封套。
const developmentDouble = args.includes('--development-double');
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const outDir = path.resolve(option('--out', path.join(root, '.runtime', 'workbench')));
const workerHome = path.resolve(option('--worker-home', path.join(root, '.runtime', 'worker-home')));
const runRoot = path.resolve(option('--runs', path.join(outDir, 'runs')));
mkdirSync(outDir, { recursive: true });
mkdirSync(runRoot, { recursive: true });

// ================= 签署 releasePolicy 装配与知识权威工件（完整生成与 --knowledge-only 迁移共用） =================
// 受管部署的 signed releasePolicy（2026-12-07 缺陷修复）：此前受管分支写 enforceReleasePolicy:false
// 规避缺策略——策略门在所有受管部署里静默关闭。现在受管装配生成签署策略文件（组织签署主体、
// 版本、A4/A5 授权位、缩减阈值与到期日均可显式指定），并以 SHA-256 摘要在 knowledge-service.json
// 封印引用（权威启动时按文件字节复算，文件被改而封印未更新即拒绝启动）。凭据仍只走 env secretRef。
const buildReleasePolicy = () => {
  const policyApprovedBy = option('--release-policy-approved-by', 'org:platform-deployment');
  const policyVersion = option('--release-policy-version', `managed-${new Date().toISOString().slice(0, 10)}`);
  const policyExpiresAt = option('--release-policy-expires-at', new Date(Date.now() + 365 * 86400000).toISOString());
  const maxShrinkRatio = Number(option('--release-policy-max-shrink-ratio', '0.5'));
  if (!Number.isFinite(maxShrinkRatio) || maxShrinkRatio <= 0 || maxShrinkRatio > 1) {
    throw new Error(`--release-policy-max-shrink-ratio invalid: ${option('--release-policy-max-shrink-ratio', '0.5')}`);
  }
  const maxShrinkEntriesRaw = option('--release-policy-max-shrink-entries', '');
  const maxShrinkEntries = maxShrinkEntriesRaw ? Number(maxShrinkEntriesRaw) : undefined;
  if (maxShrinkEntries !== undefined && (!Number.isSafeInteger(maxShrinkEntries) || maxShrinkEntries < 1)) {
    throw new Error(`--release-policy-max-shrink-entries invalid: ${maxShrinkEntriesRaw}`);
  }
  const minObservationMsRaw = option('--release-policy-min-observation-ms', '');
  const minObservationMs = minObservationMsRaw ? Number(minObservationMsRaw) : undefined;
  if (minObservationMs !== undefined && (!Number.isFinite(minObservationMs) || minObservationMs < 0)) {
    throw new Error(`--release-policy-min-observation-ms invalid: ${minObservationMsRaw}`);
  }
  const minCanarySamplesRaw = option('--release-policy-min-canary-samples', '');
  const minCanarySamples = minCanarySamplesRaw ? Number(minCanarySamplesRaw) : undefined;
  if (minCanarySamples !== undefined && (!Number.isSafeInteger(minCanarySamples) || minCanarySamples < 1)) {
    throw new Error(`--release-policy-min-canary-samples invalid: ${minCanarySamplesRaw}`);
  }
  return {
    policyVersion,
    approvedBy: policyApprovedBy,
    // An installer cannot grant A4 or A5. A separately approved policy must replace
    // this closed bootstrap policy before any managed release is permitted.
    allowAudienceRelease: false,
    allowDefaultPromote: false,
    maxShrinkRatio,
    ...(maxShrinkEntries !== undefined ? { maxShrinkEntries } : {}),
    ...(minObservationMs !== undefined ? { minObservationMs } : {}),
    ...(minCanarySamples !== undefined ? { minCanarySamples } : {}),
    expiresAt: policyExpiresAt,
  };
};

const resolveKnowledgePort = () => {
  const raw = option('--knowledge-http-port', '4310');
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`--knowledge-http-port invalid: ${raw}`);
  }
  return port;
};

const resolveKnowledgeTokenEnv = () => {
  const name = option('--knowledge-token-env', 'DSH_KNOWLEDGE_HTTP_TOKEN');
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`--knowledge-token-env invalid: ${name}`);
  }
  return name;
};

/** 写出 knowledge-service.json（与可选的 release-policy.json + 摘要封印）。
 *  - enforceWithPolicy=true：生成签署策略文件并写 enforceReleasePolicy:true + 封印摘要；
 *  - tokenEnvRef：受管通道 token（`env:VAR` secretRef）；回环迁移不带 token（不引入启动期 env 依赖）。 */
const writeKnowledgeServiceArtifacts = ({ storePath, port, tokenEnvRef, enforceWithPolicy }) => {
  const knowledgePort = resolveKnowledgePort();
  let releasePolicyFile;
  let releasePolicyDigest;
  if (enforceWithPolicy) {
    releasePolicyFile = path.join(outDir, 'release-policy.json');
    const policyBytes = Buffer.from(`${JSON.stringify(buildReleasePolicy(), null, 2)}\n`, 'utf8');
    writeFileSync(releasePolicyFile, policyBytes);
    releasePolicyDigest = createHash('sha256').update(policyBytes).digest('hex');
  }
  const knowledgeServiceConfig = {
    storePath,
    port: knowledgePort,
    host: '127.0.0.1',
    // 受管部署必须声明通道 token（env 间接）并强制策略门（signed releasePolicy 文件 + 摘要封印）；
    // 已有部署的 token、租户和批准范围由就地迁移独立保留。
    ...(tokenEnvRef !== undefined ? { token: tokenEnvRef } : {}),
    ...(enforceWithPolicy ? {
      enforceReleasePolicy: true,
      releasePolicyFile,
      releasePolicyDigest,
    } : {}),
  };
  writeFileSync(path.join(outDir, 'knowledge-service.json'), `${JSON.stringify(knowledgeServiceConfig, null, 2)}\n`);
  return { knowledgePort, releasePolicyFile, releasePolicyDigest };
};

// --knowledge-only：就地迁移既有部署的知识面（signed releasePolicy 供给，2026-12-07 缺陷修复收口）。
// 不重写发布制品（release-*.json / model-route.patch.yml 保持登记摘要有效）、绝不挪动既有知识库，
// 只补齐 knowledge-service.json + release-policy.json + deployment.json 的 knowledge 键。
// 迁移 = 显式升级到强制策略姿态：回环权威 + enforceReleasePolicy:true + 已签策略（无需凭据 env）。
async function migrateKnowledgeArtifacts() {
  const deploymentPath = path.join(outDir, 'deployment.json');
  if (!existsSync(deploymentPath)) {
    throw new Error(`--knowledge-only 需要既有部署（${deploymentPath} 缺失）；新部署请完整生成。`);
  }
  const previous = readFileSync(deploymentPath, 'utf8');
  const deployment = JSON.parse(previous);
  if (!deployment.config || typeof deployment.config !== 'object' || Array.isArray(deployment.config)) {
    throw new Error('deployment.json 缺少 config 对象，无法就地迁移');
  }
  const { trustedDigestRef, validateReleasePolicyShape } = await import(
    pathToFileURL(path.join(root, 'packages/platform-knowledge/lib/release.js')).href);
  const configPath = path.join(outDir, 'knowledge-service.json');
  const old = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
  if (!old || typeof old !== 'object' || Array.isArray(old)) throw new Error('Invalid authority configuration');
  const url = deployment.config.knowledgeServiceUrl;
  const storePath = old.storePath ?? deployment.config.knowledgeStorePath ?? path.join(outDir, 'knowledge', 'knowledge.sqlite');
  if (deployment.config.knowledgeStorePath && path.resolve(deployment.config.knowledgeStorePath) !== path.resolve(storePath))
    throw new Error('Deployment and authority store paths disagree');
  const knowledgePort = old.port ?? (url ? Number(new URL(url).port) : resolveKnowledgePort());
  if (!Number.isSafeInteger(knowledgePort) || knowledgePort < 1 || knowledgePort > 65535 ||
      (args.includes('--knowledge-http-port') && knowledgePort !== resolveKnowledgePort()))
    throw new Error('Invalid or changed knowledge port');
  if (url && (!existsSync(configPath) && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)
      || Number(new URL(url).port) !== knowledgePort)) throw new Error('Knowledge endpoint mismatch');
  const next = {host: '127.0.0.1', ...old, port: knowledgePort, storePath, enforceReleasePolicy: true};
  let policy = old.releasePolicy;
  let bootstrap;
  if (old.releasePolicyFile !== undefined) {
    if (policy !== undefined) throw new Error('Ambiguous policy sources');
    const bytes = readFileSync(old.releasePolicyFile);
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (typeof old.releasePolicyDigest !== 'string' || trustedDigestRef(old.releasePolicyDigest) !== sha) throw new Error('Missing or invalid release policy seal');
    policy = JSON.parse(bytes.toString('utf8'));
  } else if (old.releasePolicyDigest !== undefined) {
    throw new Error('Release policy seal without file');
  }
  if (policy === undefined) {
    const file = path.join(outDir, 'release-policy.json');
    if (existsSync(file) || old.enforceReleasePolicy === true) throw new Error('Unbound or missing release policy');
    policy = buildReleasePolicy();
    bootstrap = Buffer.from(JSON.stringify(policy, null, 2) + '\n');
    next.releasePolicyFile = file;
    next.releasePolicyDigest = createHash('sha256').update(bootstrap).digest('hex');
  } else {
    // Retain both policy bytes and approval. Even a tighter change requires its own approval.
    validateReleasePolicyShape(policy, (field) => { throw new Error('Invalid release policy: ' + field); });
    const supplied = {'--release-policy-approved-by':'approvedBy','--release-policy-version':'policyVersion',
      '--release-policy-expires-at':'expiresAt','--release-policy-max-shrink-ratio':'maxShrinkRatio',
      '--release-policy-max-shrink-entries':'maxShrinkEntries','--release-policy-min-observation-ms':'minObservationMs',
      '--release-policy-min-canary-samples':'minCanarySamples'};
    for (const flag of args.filter(arg => arg.startsWith('--release-policy-'))) {
      if (!supplied[flag] || args.some((arg, index) => arg === flag && args[index + 1] !== String(policy[supplied[flag]])))
        throw new Error('Policy changes require a separately approved policy');
    }
  }
  const backupPath = path.join(outDir, `deployment.backup-${new Date().toISOString().replaceAll(':', '-')}.json`);
  writeFileSync(backupPath, previous, {flag:'wx'});
  mkdirSync(path.dirname(storePath), { recursive: true });
  if (bootstrap) writeFileSync(next.releasePolicyFile, bootstrap, {flag:'wx'});
  if (JSON.stringify(next) !== JSON.stringify(old)) writeFileSync(configPath, JSON.stringify(next, null, 2) + '\n');
  deployment.config.knowledgeServiceUrl = url ?? `http://${next.host}:${knowledgePort}`;
  deployment.config.knowledgeStorePath = storePath;
  writeFileSync(deploymentPath, `${JSON.stringify(deployment, null, 2)}\n`);
  console.log(`Knowledge artifacts migrated in place: ${outDir}`);
  console.log(`  deployment.json patched (backup: ${path.basename(backupPath)}); knowledge store preserved: ${storePath}`);
  console.log(bootstrap ? '  Release disabled until separate approval.' : '  Release policy and approval preserved.');
  console.log(`  start the authority: node packages/platform-knowledge/lib/authority-cli.js --config ${path.join(outDir, 'knowledge-service.json')} (port ${knowledgePort}, enforceReleasePolicy=true)`);
};

// --knowledge-only 在任何装配动作之前分叉：迁移只动知识面工件，不触碰发布制品。
if (args.includes('--knowledge-only')) {
  migrateKnowledgeArtifacts().catch(error => { console.error(error.message); process.exitCode = 1; });
  return;
}

// 装配所有声明了 application.json 的插件（与 verify-applications 同一扫描口径）：
// 平台面向几十到上百插件，部署面不硬编码任何具体应用。
const plugins = readdirSync(path.join(root, 'plugins'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => ({ dir: path.join(root, 'plugins', entry.name), appDir: entry.name }))
  .filter(({ dir }) => existsSync(path.join(dir, 'application.json')) && existsSync(path.join(dir, 'package.json')))
  .sort((a, b) => a.appDir.localeCompare(b.appDir));
if (plugins.length === 0) {
  console.error('No plugin declares application.json — nothing to assemble.');
  process.exit(1);
}

async function main() {
  if (['knowledge-service.json', 'release-policy.json'].some(name => existsSync(path.join(outDir, name))))
    throw new Error('Existing knowledge authority detected. Use --knowledge-only or a fresh deployment directory.');
  const control = await import(
    pathToFileURL(path.join(root, 'packages', 'platform-control', 'lib', 'index.js')).href
  );
  const {
    buildAppReleaseDraft, pluginIdFrom, directoryDigest, buildReleaseEnvelope,
    readClinicalRoleManifests, assertClinicalRolesAssembled,
  } = control;

  const profileManifest = JSON.parse(
    readFileSync(path.join(workerHome, 'profiles', 'worker', 'package.json'), 'utf8'),
  );
  // D08：profile 补丁是有效字节锁的一部分；缺失时必须在写出任何部署声明之前拒绝。
  const profilePatchPath = path.join(workerHome, 'profiles', 'worker', 'cordis.patch.yml');
  if (!existsSync(profilePatchPath)) {
    throw new Error(`worker profile patch missing: ${profilePatchPath} — run scripts/setup-worker-profile.cjs first`);
  }
  const pluginData = plugins.map(({ dir, appDir }) => {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const app = JSON.parse(readFileSync(path.join(dir, 'application.json'), 'utf8'));
    if (!existsSync(path.join(dir, 'lib', 'index.js'))) {
      throw new Error(`${appDir}: lib/index.js missing — build the plugin before assembling a deployment`);
    }
    const patchPath = path.join(dir, 'cordis.patch.yml');
    return {
      dir,
      appDir,
      pkg,
      app,
      digest: directoryDigest(path.join(dir, 'lib')),
      pluginId: pluginIdFrom(pkg, existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : undefined),
    };
  });
  const patch = readFileSync(profilePatchPath, 'utf8');
  if (args.includes('--managed') && !developmentDouble && /^\s*allProjects:\s*true\s*$/m.test(patch))
    throw new Error('Managed deployments require explicit project grants. Regenerate the worker with --knowledge-scopes.');
  for (const { pkg, app } of pluginData) {
    if (!profileManifest.dsh.profile.bundles.includes(pkg.name)
        || !patch.split(/\r?\n/).some(line => line.trim() === '- pluginId: ' + app.knowledgePluginId))
      throw new Error('Incomplete worker assembly or knowledge scope: ' + app.appId);
  }
  const engine = upstreamEngineIdentity();
  const runtimeBundleDigest = createHash('sha256')
    .update(
      JSON.stringify({
        base: engine.version,
        // P0-2：纳入引擎 commit、worker profile 实际补丁字节、业务包安装字节与 lock。
        engine: engine.commit,
        profile: profileManifest.name,
        bundles: profileManifest.dsh.profile.bundles,
        profilePatch: existsSync(path.join(workerHome, 'profiles', 'worker', 'cordis.patch.yml'))
          ? readFileSync(path.join(workerHome, 'profiles', 'worker', 'cordis.patch.yml'), 'utf8')
          : '',
        plugins: pluginData.map(({ pkg, dir }) => ({
          id: `${pkg.name}@${pkg.version}`,
          lib: directoryDigest(path.join(dir, 'lib')),
        })),
      }),
    )
    .digest('hex');

  const provider = option('--provider', process.env.PLATFORM_LLM_PROVIDER ?? 'zai-coding-cn');
  const model = option('--model', process.env.PLATFORM_LLM_MODEL ?? 'glm-5.3-flash');
  const modelName = option('--model-name', process.env.PLATFORM_LLM_MODEL_NAME ?? 'GLM-5.3-Flash');
  const credentialEnv = option('--key-env', 'ZAI_CODING_CN_API_KEY');
  const baseURL = option('--base-url', 'https://open.bigmodel.cn/api/anthropic');
  const adapter = option('--adapter', 'pi-ai');

  // 可选的第二条路由：本地 Anthropic 兼容桥接（例如 WuXi WorkMate → 127.0.0.1:8787）。
  // 只新增目录条目与 provider 路由，不改动原有条目与默认选择。
  const extraProvider = option('--extra-provider', '');
  const extraModel = option('--extra-model', '');
  const extraModelName = option('--extra-model-name', extraModel);
  const extraBaseURL = option('--extra-base-url', '');
  const extraKeyEnv = option('--extra-key-env', 'WM_BRIDGE_API_KEY');
  // reasoning effort 是显式 opt-in：桥接/代理路由是否接受 effort 参数只有部署者知道，
  // 默认不声明（2026-11-23：默认 'off,low,medium,high' 让 wuxigpt-bridge 拒绝运行——
  // 运行时按目录声明发送 effort，路由端返回 does-not-support）。
  const extraEfforts = option('--extra-reasoning-efforts', '')
    .split(',').map((item) => item.trim()).filter(Boolean);
  const extraEnabled = Boolean(extraProvider && extraModel && extraBaseURL);

  // DP06：受管部署显式选择 child-process 入口、每 Run 独立 home 与最小环境变量白名单。
  // 未指定 `--managed` 时保持既有 in-process 部署形态，部署者必须显式承担该边界。
  const managed = args.includes('--managed');
  const defaultEnv = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL'];
  const requestedEnv = option('--env-allowlist', '').split(',').map((item) => item.trim()).filter(Boolean);
  const envAllowlist = managed
    ? [...new Set([...defaultEnv, credentialEnv, extraKeyEnv, ...requestedEnv])]
    : undefined;
  if (envAllowlist !== undefined) {
    for (const name of envAllowlist) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.toUpperCase() === 'DSH_HOME') {
        throw new Error(`--env-allowlist includes an invalid or reserved name: ${name}`);
      }
    }
  }
  // 默认选中项：默认仍是主路由；可显式指定任一条目（--default-model <modelId>）。
  const defaultModel = option('--default-model', '');
  const defaultSelectionId = defaultModel ? `model.${defaultModel}` : `model.${model}`;
  if (defaultModel && defaultModel !== model && !(extraEnabled && defaultModel === extraModel)) {
    throw new Error(`--default-model ${defaultModel} 不是本部署的条目（可选：${model}${extraEnabled ? ` / ${extraModel}` : ''}）`);
  }

  const providers = {
    [provider]: {
      api: 'anthropic-messages',
      baseURL,
      apiKeyEnv: credentialEnv,
      models: [{
        id: model,
        name: modelName,
        contextWindow: 1000000,
        maxTokens: 32768,
        input: ['text'],
      }],
    },
    ...(extraEnabled ? {
      [extraProvider]: {
        api: 'anthropic-messages',
        baseURL: extraBaseURL,
        apiKeyEnv: extraKeyEnv,
        models: [{
          id: extraModel,
          name: extraModelName,
          contextWindow: 200000,
          maxTokens: 32768,
          input: ['text'],
        }],
      },
    } : {}),
  };

  // 临床角色清单：与 verify-applications 门禁完全同一来源（平台知识包 + 全部插件目录）。
  // 部署与门禁必须看到相同字节；缺失角色快照会使 plan.clinicalRoles 不存在、worker 选角
  // 整条链路静默失效（2026-12-07 缺陷），由 assertClinicalRolesAssembled 在装配期拒绝。
  const clinicalRoleManifests = readClinicalRoleManifests([
    path.join(root, 'packages', 'platform-knowledge'),
    ...plugins.map(({ dir }) => dir),
  ]);
  const applications = pluginData.map(({ pkg, app, digest, pluginId }) =>
    buildAppReleaseDraft({
      application: app,
      manifest: pkg,
      pluginId,
      artifactDigest: digest,
      runtimeBundleDigest,
      clinicalRoleManifests,
    }).draft,
  );
  assertClinicalRolesAssembled(applications, clinicalRoleManifests);

  for (const [index, application] of applications.entries()) {
    writeFileSync(path.join(outDir, `release-${pluginData[index].appDir}.json`), `${JSON.stringify(application, null, 2)}\n`);
  }
  writeFileSync(path.join(outDir, 'model-route.patch.yml'), [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    ...Object.entries(providers).flatMap(([name, route]) => [
      `      ${name}:`,
      `        api: ${route.api}`,
      `        baseURL: ${route.baseURL}`,
      `        apiKeyEnv: ${route.apiKeyEnv}`,
      '        models:',
      ...route.models.flatMap((item) => [
        `          - id: ${item.id}`,
        `            name: ${item.name}`,
        `            contextWindow: ${item.contextWindow}`,
        `            maxTokens: ${item.maxTokens}`,
        `            input: [${item.input.join(', ')}]`,
      ]),
    ]),
    '- id: agent-default-model',
    '  config:',
    `    provider: ${provider}`,
    `    model: ${model}`,
    '',
  ].join('\n'));
  // 常驻知识权威服务（D05 §3）：部署级单一权威实例，控制面经认证 HTTP 访问；Run 绑定保持
  // 同一权威库的本地只读文件口（bootstrap 混合装配：knowledgeServiceUrl + knowledgeStorePath）。
  // 凭据只以 `env:VAR` secretRef 声明，值永不落盘；开发回环（127.0.0.1）无 token = 受控开发模式。
  // 首次生成禁用自动晋级。既有部署只允许原位保留策略或走单独审批。
  const knowledgeStorePath = path.join(outDir, 'knowledge', 'knowledge.sqlite');
  const { knowledgePort, releasePolicyFile, releasePolicyDigest } = writeKnowledgeServiceArtifacts({
    storePath: knowledgeStorePath,
    port: resolveKnowledgePort(),
    ...(managed ? { tokenEnvRef: `env:${resolveKnowledgeTokenEnv()}` } : {}),
    enforceWithPolicy: managed,
  });
  writeFileSync(path.join(outDir, 'deployment.json'), `${JSON.stringify({
    config: {
      // 控制库用架构规定的规范名 control.sqlite（01-系统架构设计.md:106）。
      // 旧 workbench.sqlite 不会被自动迁移：已有部署重新生成 deployment.json 后会指向
      // 新建的空 control.sqlite，需要旧数据时由运维显式移动文件（config.ts:835-838）。
      storePath: path.join(outDir, CONTROL_STORE_FILENAME),
      requireArtifacts: false,
      scheduler: { intervalMs: 1000 },
      knowledgeStorePath,
      knowledgeServiceUrl: `http://127.0.0.1:${knowledgePort}`,
      ...(managed ? { knowledgeServiceToken: `env:${resolveKnowledgeTokenEnv()}` } : {}),
      worker: {
        profile: 'worker',
        dshHome: workerHome,
        workspace: runRoot,
        patches: [path.join(outDir, 'model-route.patch.yml')],
        runtimeBundleDigest,
        // WP1: consumption-time artifact verification — the worker re-verifies these installed
        // bytes against each plan's approved digests before consuming any business input.
        pluginArtifactPaths: Object.fromEntries(pluginData.map(({ pluginId, dir }) => [pluginId, path.join(dir, 'lib')])),
        timeoutMs: 900000,
        initializeTimeoutMs: 120000,
        ...(managed ? {
          mode: 'child-process',
          isolateRunHome: true,
          envAllowlist,
          // 生产装配：显式要求 OS 执行域（Windows Job supervisor），无域即配置拒绝。
          osDomainPolicy: 'required',
          executionDomain: { kind: 'windows-job' },
        } : {
          // 非 managed 的开发工作台明确承认 in-process 边界，不再依赖缺省放行。
          osDomainPolicy: 'development-double',
        }),
      },
    },
    applications: applications.map((_, index) => `release-${pluginData[index].appDir}.json`),
    catalog: {
      catalogId: `local.${provider}`,
      runtimeBundleDigest,
      defaultSelectionId,
      entries: [{
        selectionId: `model.${model}`,
        provider,
        model,
        displayName: modelName,
        description: '部署配置的模型路由；可用性以实际运行结果为准。',
        adapter,
        adapterVersion: engine.version,
        enabled: true,
        verification: 'provider-declared',
        capabilities: { contextWindow: 1000000, modalities: ['text'] },
        parameters: { maxTokens: true },
      },
      ...(extraEnabled ? [{
        selectionId: `model.${extraModel}`,
        provider: extraProvider,
        model: extraModel,
        displayName: extraModelName,
        description: '本机桥接路由（anthropic-messages）；可用性以实际运行结果为准。',
        adapter,
        adapterVersion: engine.version,
        enabled: true,
        verification: 'provider-declared',
        capabilities: { contextWindow: 200000, modalities: ['text'], toolUse: 'unknown', reasoning: 'yes' },
        parameters: { maxTokens: true, ...(extraEfforts.length ? { reasoningEffort: extraEfforts } : {}) },
        ...(extraEfforts.length ? { modelOptions: { reasoningEffort: extraEfforts.includes('high') ? 'high' : extraEfforts[0] } } : {}),
      }] : [])],
    },
  }, null, 2)}\n`);
  // D08：发布封套——来源身份与有效字节锁分成两段摘要，凭据只以环境变量名出现。
  const dependencyLockPath = path.join(workerHome, 'profiles', 'worker', 'pnpm-lock.yaml');
  const fileDigest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
  const modelRoutePath = path.join(outDir, 'model-route.patch.yml');
  const envelope = control.buildReleaseEnvelope({
    source: {
      engine,
      packages: profileManifest.dsh.profile.bundles
        .filter((bundle) => bundle.startsWith('@deepseek-ai/'))
        .map((bundle) => ({ name: bundle, version: engine.version })),
      generator: {
        script: 'scripts/workbench-deployment.cjs',
        // 只放非密、与安装路径无关的声明；密钥值与环境变量内容永不进入封套。
        inputs: {
          managed,
          developmentDouble,
          profile: profileManifest.name,
          plugins: pluginData.map(({ appDir, pkg }) => `${appDir}:${pkg.name}@${pkg.version}`),
          provider,
          model,
          defaultSelectionId,
          ...(extraEnabled ? { extraProvider, extraModel } : {}),
          ...(envAllowlist ? { envAllowlist } : {}),
        },
      },
      developmentDouble,
    },
    effective: {
      profile: profileManifest.name,
      runtimeBundleDigest,
      bundles: profileManifest.dsh.profile.bundles,
      // 逻辑 id + 字节摘要；实际安装路径由部署在核验时声明，封套本身与安装位置无关。
      patches: [
        { id: 'profile-cordis', digest: fileDigest(profilePatchPath) },
        { id: 'model-route', digest: fileDigest(modelRoutePath) },
      ],
      overlays: [],
      sdk: { client: '@deepseek-ai/dsh-sdk-client', version: engine.version },
      dependencies: {
        lock: existsSync(dependencyLockPath)
          ? { id: 'profiles/worker/pnpm-lock.yaml', digest: fileDigest(dependencyLockPath) }
          : null,
      },
      plugins: pluginData.map(({ pkg, digest }) => ({ packageId: `${pkg.name}@${pkg.version}`, lib: digest })),
      model: {
        defaultSelectionId,
        routes: [
          { provider, model, baseURL, apiKeyEnv: credentialEnv, adapter, adapterVersion: engine.version },
          ...(extraEnabled ? [{
            provider: extraProvider,
            model: extraModel,
            baseURL: extraBaseURL,
            apiKeyEnv: extraKeyEnv,
            adapter,
            adapterVersion: engine.version,
          }] : []),
        ],
      },
    },
  });
  writeFileSync(path.join(outDir, 'release-envelope.json'), `${JSON.stringify(envelope, null, 2)}\n`);
  console.log(`Release envelope written to ${path.join(outDir, 'release-envelope.json')}`);
  console.log(`Envelope source=${envelope.source.digest} effective=${envelope.effective.digest}`);
  console.log(`Deployment written to ${path.join(outDir, 'deployment.json')}`);
  console.log(`Provider ${provider}/${model}; credential env ${credentialEnv} (not written).`);
  console.log(
    `Knowledge authority: start node packages/platform-knowledge/lib/authority-cli.js --config ${path.join(outDir, 'knowledge-service.json')} ` +
    `(port ${knowledgePort}, store ${knowledgeStorePath}${managed ? `; token env ${resolveKnowledgeTokenEnv()} must be set; signed release policy ${releasePolicyFile} (digest ${releasePolicyDigest})` : ' (controlled loopback development mode)'})`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
