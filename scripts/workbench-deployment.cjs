// Generate a non-secret local workbench deployment: worker profile binding, app releases,
// and a model catalog for the provider route the worker environment actually mounts.
// It never writes credentials; provider keys stay in the execution environment.
//
// Release drafts come from the shared manifest conversion in platform-control
// (release-manifest.ts): this script does not pick descriptor fields itself. Bundle facts are
// deployment inputs (worker profile + locked DSH base) and stay computed here.
const { createHash, randomUUID } = require('node:crypto');
const { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, unlinkSync, renameSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
// DEV-03：非 --managed 产物的开发形态随产 NOTICE（控制面 config schema 白名单不允许自定义键）。
const { DEVELOPMENT_FORM_NOTICE_FILENAME, developmentFormNoticeText } = require('./lib/model-route-sync/notice.cjs');

// 控制库名。须与 packages/platform-control/src/config.ts:838 的 CONTROL_STORE_FILENAME 保持一致：
// 该常量在 TS 里，平台包只用动态 import() 读取编译产物，无法在本文件顶层同步取值，故此处复写。
// 任一侧改名时两处同时改。
const CONTROL_STORE_FILENAME = 'control.sqlite';

/** 引擎身份：只认锁定上游 DSH 自己的 checkout。`upstream/` 本身不是 git 仓库，对它执行
 *  `git rev-parse` 会静默上溯到外层公司仓库（D08 实测：返回 5e69596 而非引擎 9c2670d），
 *  因此路径必须显式指到 `upstream/deepseek-harness-git`，并要求 git HEAD 与 package.json
 *  同时可读。查询失败时拒绝生成部署；开发替身（--development-double）已在入口被明确拒绝。 */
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
        'refusing to generate a deployment. Development-double generation is not supported; repair the locked engine checkout.',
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
// EL-07/J7（CR03）：开发替身入口明确拒绝，且在任何目录/文件写入之前退出（绝不写半成）。
if (args.includes('--development-double')) {
  console.error(
    '--development-double is not supported: development-double envelopes are rejected by managed deployment '
    + 'verification (requireManaged: true) and must not publish an undispatchable release pointer. Generate a real '
    + 'deployment from a locked engine checkout, or use the platform-control executor developmentDouble test option. '
    + 'No files were written.',
  );
  process.exit(2);
}
// 入口已拒绝 --development-double；下游保持受管语义（不再生成替身封套或替身身份）。
const developmentDouble = false;
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const outDir = path.resolve(option('--out', path.join(root, '.runtime', 'workbench')));
const workerHome = path.resolve(option('--worker-home', path.join(root, '.runtime', 'worker-home')));
const runRoot = path.resolve(option('--runs', path.join(outDir, 'runs')));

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

/** 语义检索（部署数据，2026-12-27）：仓库根 knowledge-retrieval.json（--retrieval-config 可改）存在时，把检索键
 *  并入知识服务配置；与 setup-worker-profile.cjs --retrieval-config、apply-knowledge-retrieval-profile.cjs 写入
 *  的是同一组键——权威服务、worker、web 宿主的知识检索口径来自同一份部署数据。 */
const knowledgeRetrievalKeys = () => {
  const file = option('--retrieval-config', path.join(root, 'knowledge-retrieval.json'));
  if (!existsSync(file)) return {};
  const resolvedPath = path.resolve(file);
  const raw = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  const passthrough = ['hybridSearch', 'embedding', 'rerank', 'semanticMinScore'];
  for (const key of Object.keys(raw)) {
    if (!passthrough.includes(key) && key !== 'evalBaselineFile') throw new Error(`--retrieval-config unknown key: ${key}`);
  }
  return {
    ...Object.fromEntries(passthrough.filter((key) => raw[key] !== undefined).map((key) => [key, raw[key]])),
    ...(typeof raw.evalBaselineFile === 'string'
      ? { evalBaselineFile: path.resolve(path.dirname(resolvedPath), raw.evalBaselineFile).replaceAll('\\', '/') }
      : {}),
  };
};

/** 写出 knowledge-service.json（与可选的 release-policy.json + 摘要封印）。
 *  - enforceWithPolicy=true：生成签署策略文件并写 enforceReleasePolicy:true + 封印摘要；
 *  - tokenEnvRef：受管通道 token（`env:VAR` secretRef）；回环迁移不带 token（不引入启动期 env 依赖）。 */
// EL-07/J6（CR01）：关联工件写入本代不可变目录（artifactDir），不再提前写共享 outDir 路径；
// `wx` 保证不覆盖既有字节，失败时旧代工件与旧指针保持原样。
const writeKnowledgeServiceArtifacts = ({ artifactDir, storePath, port, tokenEnvRef, enforceWithPolicy }) => {
  const knowledgePort = resolveKnowledgePort();
  let releasePolicyFile;
  let releasePolicyDigest;
  if (enforceWithPolicy) {
    releasePolicyFile = path.join(artifactDir, 'release-policy.json');
    const policyBytes = Buffer.from(`${JSON.stringify(buildReleasePolicy(), null, 2)}\n`, 'utf8');
    writeFileSync(releasePolicyFile, policyBytes, { flag: 'wx' });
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
    ...knowledgeRetrievalKeys(),
  };
  writeFileSync(path.join(artifactDir, 'knowledge-service.json'), `${JSON.stringify(knowledgeServiceConfig, null, 2)}\n`, { flag: 'wx' });
  return { knowledgePort, releasePolicyFile, releasePolicyDigest };
};

/** EL-07/J6（CR01）：切指针前复核本代 knowledge 权威工件的同代包含关系与摘要封印；不符即拒绝切指针。 */
const verifyGenerationKnowledgeArtifacts = (generationDir, knowledgeServiceConfigPath, releasePolicyFile, releasePolicyDigest) => {
  const config = JSON.parse(readFileSync(knowledgeServiceConfigPath, 'utf8'));
  if (config.enforceReleasePolicy !== true) return;
  if (typeof config.releasePolicyFile !== 'string' || typeof config.releasePolicyDigest !== 'string'
      || releasePolicyFile === undefined || releasePolicyDigest === undefined
      || path.resolve(config.releasePolicyFile) !== path.resolve(releasePolicyFile)
      || path.dirname(path.resolve(config.releasePolicyFile)) !== path.resolve(generationDir)
      || config.releasePolicyDigest !== releasePolicyDigest
      || createHash('sha256').update(readFileSync(config.releasePolicyFile)).digest('hex') !== config.releasePolicyDigest) {
    throw new Error('Generation knowledge artifacts failed verification (release policy seal/containment)');
  }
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
  // EL-07/J7（CR01）：受管同代部署（deployment.json 携带 knowledgeService 代指针）拒绝 --knowledge-only
  // 根路径迁移：该迁移会回写 outDir 根工件、破坏代不可变；先判再写，旧非代部署保持兼容。
  if (deployment.knowledgeService !== undefined) {
    throw new Error('--knowledge-only 拒绝受管同代部署（deployment.json 含 knowledgeService 代指针）：不得回写 outDir 根路径；请完整重新生成部署');
  }
  // EL-07/J8b/J9（CR01）：无指针但部署引用的既有代目录已携带受管 knowledge 工件（knowledge-service.json 且
  // enforceReleasePolicy === true）时同样拒绝根路径迁移，防破坏代不可变；仅工件缺失（ENOENT）保持
  // 旧非代部署兼容，其他读取错误（权限/目录等 IO）、解析失败与非法形状一律显拒，不得伪装成未受管。
  const referencedGenerationDirs = () => {
    const candidates = [];
    const envelopePath = deployment.config.worker?.releaseEnvelope?.path;
    if (typeof envelopePath === 'string') candidates.push(path.dirname(path.resolve(outDir, envelopePath)));
    if (typeof deployment.clinicalRoleSnapshot === 'string') {
      candidates.push(path.dirname(path.resolve(outDir, deployment.clinicalRoleSnapshot)));
    }
    if (Array.isArray(deployment.applications)) {
      for (const entry of deployment.applications) {
        if (typeof entry === 'string') candidates.push(path.dirname(path.resolve(outDir, entry)));
      }
    }
    return [...new Set(candidates)];
  };
  const referencesManagedGeneration = referencedGenerationDirs().some((dir) => {
    const rel = path.relative(outDir, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const knowledgePath = path.join(dir, 'knowledge-service.json');
    let bytes;
    try {
      bytes = readFileSync(knowledgePath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return false;
      // 错误只给字段标签，不回显文件内容或底层错误详情。
      throw new Error('--knowledge-only 无法读取引用代目录的 knowledge 工件（仅文件缺失可兼容，其他读取错误拒绝迁移）');
    }
    let artifact;
    try {
      artifact = JSON.parse(bytes);
    } catch {
      throw new Error('--knowledge-only 引用代目录的 knowledge 工件损坏（JSON 无法解析），拒绝迁移');
    }
    if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) {
      throw new Error('--knowledge-only 引用代目录的 knowledge 工件形状非法，拒绝迁移');
    }
    return artifact.enforceReleasePolicy === true;
  });
  if (referencesManagedGeneration) {
    throw new Error('--knowledge-only 拒绝指向既有受管代目录的部署（引用的代目录含受管 knowledge 工件）：不得回写 outDir 根路径；请完整重新生成部署');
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
  // S-05：host 白名单无条件校验（旧 config 已存在时同样约束 deployment URL）；旧 service
  // 文件里的非回环 host 一并拒绝；127.0.0.1 固定放在 ...old 之后，防旧值覆盖回环 host。
  if (url && (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)
      || Number(new URL(url).port) !== knowledgePort)) throw new Error('Knowledge endpoint mismatch');
  if (old.host !== undefined && !['127.0.0.1', 'localhost', '[::1]'].includes(String(old.host)))
    throw new Error('Knowledge host must be loopback');
  const next = {...old, host: '127.0.0.1', port: knowledgePort, storePath, enforceReleasePolicy: true};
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
// EL-07/J7（CR01）：完整生成才创建 outDir/runRoot（--knowledge-only 分支已提前返回，拒绝路径不落任何写入）。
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
  // EL-07/J6（CR01）：knowledge 权威工件随代写入 releases/<gen>/，同一 outDir 可生成新代并原子切指针；
  // 历史遗留的 outDir 根级工件不再被新代触碰（不删除旧文件，迁移走 --knowledge-only）。
  const control = await import(
    pathToFileURL(path.join(root, 'packages', 'platform-control', 'lib', 'index.js')).href
  );
  const {
    buildAppReleaseDraft, pluginIdFrom, directoryDigest, buildReleaseEnvelope,
    readClinicalRoleManifests, assertClinicalRolesAssembled,
    buildClinicalRoleSnapshotDeclaration, verifyClinicalGuidanceProduction, requireProductionGuidance,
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
  const rolePackageRoots = [
    path.join(root, 'packages', 'platform-knowledge'),
    ...plugins.map(({ dir }) => dir),
  ];
  const clinicalRoleManifests = readClinicalRoleManifests(rolePackageRoots);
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

  // EL-07/J4（CR03）：每次发布写新一代不可变目录（相对 outDir 路径登记进 deployment.json），
  // 全部 release 文件从磁盘重读核验通过后才原子切换 deployment.json；失败时上一版引用全部保留可用。
  const generationId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const generationDir = path.join(outDir, 'releases', generationId);
  mkdirSync(generationDir, { recursive: true });
  const generationRelative = path.relative(outDir, generationDir).split(path.sep).join('/');
  const genEnvelopePath = path.join(generationDir, 'release-envelope.json');
  const dependencyLockPath = path.join(workerHome, 'profiles', 'worker', 'pnpm-lock.yaml');
  for (const [index, application] of applications.entries()) {
    writeFileSync(
      path.join(generationDir, `release-${pluginData[index].appDir}.json`),
      `${JSON.stringify(application, null, 2)}\n`,
      { flag: 'wx' },
    );
  }
  // 部署期从受信包根独立读盘重算快照并记录声明；随后重读本代实际写出的 release 文件逐跳核对。
  const declaration = buildClinicalRoleSnapshotDeclaration(rolePackageRoots);
  const guidanceVerificationRecords = applications.map((_, index) => {
    const releaseFile = path.join(generationDir, `release-${pluginData[index].appDir}.json`);
    const actualRelease = JSON.parse(readFileSync(releaseFile, 'utf8'));
    const verification = verifyClinicalGuidanceProduction({
      declaration,
      release: actualRelease,
      hops: ['manifest', 'deploymentRoles', 'releaseRoles'],
      env: process.env,
    });
    requireProductionGuidance(verification);
    return {
      app: pluginData[index].appDir,
      file: `${generationRelative}/release-${pluginData[index].appDir}.json`,
      verified: verification.verified,
      strict: verification.strict,
      differences: verification.differences,
    };
  });
  const snapshotDeclarationFile = 'clinical-role-snapshot.json';
  writeFileSync(path.join(generationDir, snapshotDeclarationFile), `${JSON.stringify({
    ...declaration,
    verification: {
      strict: guidanceVerificationRecords.some((record) => record.strict),
      verified: guidanceVerificationRecords.every((record) => record.verified),
      differences: guidanceVerificationRecords.flatMap((record) => record.differences),
    },
  }, null, 2)}\n`, { flag: 'wx' });
  console.log(
    `Clinical role snapshot declaration written to ${path.join(generationDir, snapshotDeclarationFile)} ` +
    `(guidanceDigest=${declaration.guidanceDigest}, verified=${guidanceVerificationRecords.every((record) => record.verified)})`,
  );
  const modelRoutePath = path.join(generationDir, 'model-route.patch.yml');
  writeFileSync(modelRoutePath, [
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
  ].join('\n'), { flag: 'wx' });
  // 常驻知识权威服务（D05 §3）：部署级单一权威实例，控制面经认证 HTTP 访问；Run 绑定保持
  // 同一权威库的本地只读文件口（bootstrap 混合装配：knowledgeServiceUrl + knowledgeStorePath）。
  // 凭据只以 `env:VAR` secretRef 声明，值永不落盘；开发回环（127.0.0.1）无 token = 受控开发模式。
  // 首次生成禁用自动晋级。既有部署只允许原位保留策略或走单独审批。
  const knowledgeStorePath = path.join(outDir, 'knowledge', 'knowledge.sqlite');
  const knowledgeServiceConfigPath = path.join(generationDir, 'knowledge-service.json');
  const { knowledgePort, releasePolicyFile, releasePolicyDigest } = writeKnowledgeServiceArtifacts({
    artifactDir: generationDir,
    storePath: knowledgeStorePath,
    port: resolveKnowledgePort(),
    ...(managed ? { tokenEnvRef: `env:${resolveKnowledgeTokenEnv()}` } : {}),
    enforceWithPolicy: managed,
  });
  const deploymentTemp = path.join(outDir, `.deployment.${generationId}.tmp`);
  writeFileSync(deploymentTemp, `${JSON.stringify({
    clinicalRoleSnapshot: `${generationRelative}/${snapshotDeclarationFile}`,
    // EL-07/J6（CR01）：唯一指针文件携带指向本代不可变 knowledge 工件的同代引用。
    knowledgeService: {
      config: `${generationRelative}/knowledge-service.json`,
      ...(releasePolicyFile !== undefined ? {
        releasePolicy: `${generationRelative}/release-policy.json`,
        releasePolicyDigest,
      } : {}),
    },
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
        patches: [modelRoutePath],
        runtimeBundleDigest,
        // EL-07/J5：部署显式声明同代封套与既有 verifyReleaseEnvelope 消费契约（受信路径来自部署，非自授）。
        releaseEnvelope: {
          path: genEnvelopePath,
          engineCheckout: path.join(root, 'upstream', 'deepseek-harness-git'),
          patches: { 'profile-cordis': profilePatchPath, 'model-route': modelRoutePath },
          overlays: {},
          ...(existsSync(dependencyLockPath) ? { dependenciesLock: dependencyLockPath } : {}),
        },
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
    applications: applications.map((_, index) => `${generationRelative}/release-${pluginData[index].appDir}.json`),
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
  const fileDigest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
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
  writeFileSync(genEnvelopePath, `${JSON.stringify(envelope, null, 2)}\n`, { flag: 'wx' });
  // EL-07/J5（CR04）：同代封套写盘后按既有 verifyReleaseEnvelope 契约核验成功，才原子切换唯一指针；
  // 任一步失败时 deployment.json 仍指向旧代与旧封套，旧版全部引用保持可用。
  control.verifyReleaseEnvelope(JSON.parse(readFileSync(genEnvelopePath, 'utf8')), {
    runtimeBundleDigest,
    // EL-07/J6（CR03）：部署端与受管 worker（worker.ts assertWorkerReleaseEnvelope）同样从严：
    // 开发替身封套不得切出 worker 会拒收的不可派发指针；核验失败时 deployment.json 不切换。
    requireManaged: true,
    engineCheckout: path.join(root, 'upstream', 'deepseek-harness-git'),
    patches: { 'profile-cordis': profilePatchPath, 'model-route': modelRoutePath },
    overlays: {},
    ...(existsSync(dependencyLockPath) ? { dependenciesLock: dependencyLockPath } : {}),
  });
  verifyGenerationKnowledgeArtifacts(generationDir, knowledgeServiceConfigPath, releasePolicyFile, releasePolicyDigest);
  renameSync(deploymentTemp, path.join(outDir, 'deployment.json'));
  console.log(`Release envelope written to ${genEnvelopePath}`);
  console.log(`Envelope source=${envelope.source.digest} effective=${envelope.effective.digest}`);
  console.log(`Deployment written to ${path.join(outDir, 'deployment.json')}`);
  console.log(`Provider ${provider}/${model}; credential env ${credentialEnv} (not written).`);
  if (!managed) {
    // S-06：默认（非 --managed）产物是有意为本机回环开发设计的开发工作台形态
    // （发布策略门关闭、无知识 token、Worker in-process、development-double OS 域）。
    // 必须在输出里强制标注不可用于受管派发，防止误当正式部署使用。
    // DEV-03：控制面 config schema 白名单（platform-control config.ts:840-887）不允许在
    // config 加自定义键，开发形态标记以随产 NOTICE 文件持久化，产物消费方据此识别形态。
    const noticePath = path.join(outDir, DEVELOPMENT_FORM_NOTICE_FILENAME);
    writeFileSync(noticePath, developmentFormNoticeText());
    console.log(`Development-form NOTICE written to ${noticePath}`);
    console.log(
      'WARNING: development workbench form (release policy gate OFF, no knowledge token, worker in-process, '
      + 'osDomainPolicy=development-double). NOT valid for managed dispatch or production — regenerate with --managed.',
    );
  } else if (existsSync(path.join(outDir, DEVELOPMENT_FORM_NOTICE_FILENAME))) {
    // 同一 outDir 重生成为受管形态时清掉历史开发 NOTICE，避免误导。
    unlinkSync(path.join(outDir, DEVELOPMENT_FORM_NOTICE_FILENAME));
  }
  console.log(
    `Knowledge authority: start node packages/platform-knowledge/lib/authority-cli.js --config ${knowledgeServiceConfigPath} ` +
    `(port ${knowledgePort}, store ${knowledgeStorePath}${managed ? `; token env ${resolveKnowledgeTokenEnv()} must be set; signed release policy ${releasePolicyFile} (digest ${releasePolicyDigest})` : ' (controlled loopback development mode)'})`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
