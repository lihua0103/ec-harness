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
  const control = await import(
    pathToFileURL(path.join(root, 'packages', 'platform-control', 'lib', 'index.js')).href
  );
  const { buildAppReleaseDraft, pluginIdFrom, directoryDigest, buildReleaseEnvelope } = control;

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

  const applications = pluginData.map(({ pkg, app, digest, pluginId }) =>
    buildAppReleaseDraft({
      application: app,
      manifest: pkg,
      pluginId,
      artifactDigest: digest,
      runtimeBundleDigest,
    }).draft,
  );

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
  writeFileSync(path.join(outDir, 'deployment.json'), `${JSON.stringify({
    config: {
      storePath: path.join(outDir, 'workbench.sqlite'),
      requireArtifacts: false,
      scheduler: { intervalMs: 1000 },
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
        adapterVersion: '0.2.2-rc.5',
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
        adapterVersion: '0.2.2-rc.5',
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
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
