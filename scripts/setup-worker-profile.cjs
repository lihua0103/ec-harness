// Create an isolated DSH worker profile for platform-control's DshProfileExecutor.
// The worker home is separate from the control/UI home; model credentials stay in the deployment's
// environment and are not written here.
//
// Default mode writes the locked baseline profile (base + sdk-app + the repository's business
// bundles). DP04 mode (`--plan <execution-plan.json> --plugin <package-dir>...`) derives the
// profile from the resolved plan closure instead: the bundle set is exactly the closure's
// package bundles, deterministic across argument order, and a missing/mismatched provider fails
// before anything is written.
const { mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const optionAll = (name) => {
  const values = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === name && args[index + 1]) values.push(args[index + 1]);
  }
  return values;
};
const root = path.resolve(__dirname, '..');
// 批准目录是部署数据：内容在部署侧维护（本部署为仓库根的 knowledge-catalogue.json），路径随部署变化。
const knowledgeCataloguePath = path.join(root, 'knowledge-catalogue.json').replaceAll('\\', '/');
// 知识库 store 路径的唯一部署权威是 deployment.json 的 config.knowledgeStorePath（部署面由
// scripts/workbench-deployment.cjs 写为 <outDir>/knowledge/knowledge.sqlite）。生成 worker profile
// 必须显式传同值（--knowledge-store），不再内置任何不同默认：缺省或空值直接报错（fail-closed），
// 避免生成面与部署面漂移。注意 worker home（--home）与控制面 home 是两个隔离目录，store 属于
// 控制面部署数据，不随 --home 变化。
const knowledgeStoreOption = () => {
  const index = args.indexOf('--knowledge-store');
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value) throw new Error('--knowledge-store requires a path: pass the same value as deployment.json config.knowledgeStorePath (--knowledge-store <deployment.json config.knowledgeStorePath 同值>)');
  return path.resolve(value);
};
const home = path.resolve(option('--home', path.join(root, '.runtime', 'worker-home')));
const profile = path.join(home, 'profiles', 'worker');
const link = (target) => `link:${target.replaceAll('\\', '/')}`;

const BASELINE_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-sdk-app',
  '@ec-clinical/platform-knowledge',
];
// Derive eligible identities from the repository's approved application catalogue, never
// from a plugin supplied by an execution plan. A provider with no application gets no scope.
const approved = new Map();
for (const entry of readdirSync(path.join(root, 'plugins')).sort()) {
  const directory = path.join(root, 'plugins', entry);
  const appPath = path.join(directory, 'application.json');
  if (!existsSync(appPath)) continue;
  const app = JSON.parse(readFileSync(appPath, 'utf8'));
  const pkg = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
  const pluginId = app.knowledgePluginId;
  if (typeof pluginId !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]*$/.test(pluginId)
    || approved.has(pkg.name) || [...approved.values()].some(value => value.pluginId === pluginId))
    throw new Error('Missing, invalid or duplicate application knowledge identity: ' + entry);
  approved.set(pkg.name, { pluginId, directory, version: pkg.version });
}

// 语义检索配置（部署数据，可选）：--retrieval-config <knowledge-retrieval.json> 把混合检索开关、embedding
// 端点、相似度下限与评测基线注入 ec-platform-knowledge 的 config。端点由知识包自己的隐私门禁把关
// （默认仅 loopback/私网；外部端点须 allowExternal + privacyApprovalRef）。未传 = 不写任何检索键（纯词法）。
function retrievalRows() {
  const file = option('--retrieval-config');
  if (file === undefined) return [];
  const resolvedPath = path.resolve(file);
  const raw = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  const passthrough = ['hybridSearch', 'embedding', 'rerank', 'semanticMinScore'];
  for (const key of Object.keys(raw)) {
    if (!passthrough.includes(key) && key !== 'evalBaselineFile') throw new Error('--retrieval-config unknown key: ' + key);
  }
  const rows = ['    # 语义检索：部署数据（--retrieval-config 注入），基线文件路径按该配置文件所在目录解析为绝对路径。'];
  // 子集 YAML 解析器不支持流式映射/单引号，对象值按块样式写出（embedding/rerank）。
  const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  for (const key of passthrough) {
    const value = raw[key];
    if (value === undefined) continue;
    if (isPlainObject(value)) {
      rows.push(`    ${key}:`);
      for (const [innerKey, innerValue] of Object.entries(value)) {
        rows.push(`      ${innerKey}: ${innerValue !== null && typeof innerValue === 'object' ? JSON.stringify(innerValue).replaceAll("'", '') : JSON.stringify(innerValue)}`);
      }
    } else {
      rows.push(`    ${key}: ${typeof value === 'string' && !value.startsWith('env:') && !value.startsWith('http') ? JSON.stringify(value) : JSON.stringify(value)}`);
    }
  }
  if (raw.evalBaselineFile !== undefined) {
    if (typeof raw.evalBaselineFile !== 'string' || !raw.evalBaselineFile.trim()) throw new Error('--retrieval-config evalBaselineFile must be a path');
    rows.push(`    evalBaselineFile: ${JSON.stringify(path.resolve(path.dirname(resolvedPath), raw.evalBaselineFile).replaceAll('\\', '/'))}`);
  }
  return rows;
}

function governancePatch(bundles, knowledgeStorePath) {
  const grantsFile = option('--knowledge-scopes');
  if (args.includes('--knowledge-scopes') && !grantsFile) throw new Error('--knowledge-scopes requires a JSON file');
  const grants = grantsFile ? JSON.parse(readFileSync(path.resolve(grantsFile), 'utf8')) : undefined;
  if (grantsFile && !Array.isArray(grants)) throw new Error('Expected a knowledge scope array');
  const rows = [];
  for (const name of bundles) {
    const pluginId = approved.get(name)?.pluginId;
    if (!pluginId) continue;
    rows.push(`      - pluginId: ${pluginId}`);
    if (!grants) {
      // Fail-closed default (S-07): without --knowledge-scopes no project grant is written,
      // so platform-knowledge keeps matching nothing and the knowledge tools stay unavailable
      // instead of silently widening every plugin to all projects.
      rows.push('        orgId: default');
      rows.push('        region: default');
      continue;
    }
    const matches = grants.filter(grant => grant?.pluginId === pluginId);
    const grant = matches[0];
    if (matches.length !== 1 || Object.keys(grant).some(k => !['pluginId', 'orgId', 'region', 'projectIds'].includes(k))
      || !Array.isArray(grant.projectIds) || !grant.projectIds.length
      || [...grant.projectIds, ...['orgId', 'region'].filter(k => k in grant).map(k => grant[k])]
        .some(id => typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)))
      throw new Error('Missing or invalid project grant for ' + pluginId);
    for (const key of ['orgId', 'region']) rows.push(`        ${key}: ${grant[key] === undefined ? 'default' : JSON.stringify(grant[key])}`);
    rows.push('        projectIds:');
    for (const id of [...new Set(grant.projectIds)].sort()) rows.push(`          - ${JSON.stringify(id)}`);
  }
  return [
  '# Worker governance: Harness native capabilities (goal, schedule, tool-plugin-manager, hmr) are',
  '# not overridden here. Upstream bundles own their defaults: sdk-app enables tool-plugin-manager',
  '# and disables hmr itself. A deployment that must tighten a native row declares it in its own',
  '# cordis.patch.yml user layer (worker.patches), which is deployment policy, not hard-coded here.',
  '# The model/provider route and credentials are deployment inputs; add the llm',
  '# patch used by the worker environment here. Do not commit credentials.',
  '# The knowledge approved catalogue is deployment data; its path varies per deployment.',
  // 批准目录（部署数据，路径随部署变化）：给目录 bundle 写 config.path。
  '- id: ec-platform-knowledge-catalogue',
  '  config:',
  `    path: ${knowledgeCataloguePath}`,
  // M1-01 知识工具作用域（部署装配方声明）：缺这一段时 platform_knowledge_* 对所有插件
  // KNOWLEDGE_SCOPE_UNAVAILABLE 失败关闭——2026-12-02 R5 训练轮检索 0 命中的根因。
  // 本地单租户部署固定 orgId/region=default（binding.context 恒为 default/default）；orgId/region
  // 必须显式写出，否则 platform-knowledge 严格匹配会让调用全部失败。项目授权默认收紧（S-07）：
  // 缺 --knowledge-scopes 时不写 allProjects，知识工具保持不可用（fail-closed），由装配方显式授权。
  '- id: ec-platform-knowledge',
  '  config:',
  "    corpusDocPrefixes: [\"docs/\"]",
  '    storePath: "' + knowledgeStorePath.replaceAll('\\', '\\\\') + '"',
  // 生成面边界：worker 默认不暴露复盘枚举工具（learning_cases/candidates/dispose）。
  // 复盘走操作者控制面（reviewer principal）；生成任务只保留 capture_safe 与 ACTIVE 检索。
  '    reviewTools: false',
  // 部署装配方显式打开（默认严格拒绝，S-07）：本地非生产 deployment 由控制面随单投递 service 绑定
  // （knowledge-binding.json，带中心身份），worker 本地无中心登记 → 需本地完整性校验后按快照投影读取。
  ...(args.includes('--trust-delivered-service-binding') ? ['    trustDeliveredServiceBinding: true'] : []),
  ...retrievalRows(),
  // worker 不消费控制面随单投递的 service 绑定文件：默认严格拒绝（S-07 收紧）；确需随单
  // 投递的部署由装配方显式打开，不经本生成器默认放行。
  rows.length ? '    scopes:' : '    scopes: []',
  ...rows,
  '',
  ].join('\n');
}
const baselineBundles = [...BASELINE_BUNDLES, ...approved.keys()];

function writeProfile({ dependencies, bundles, assembly, knowledgeStorePath }) {
  if (existsSync(profile)) {
    throw new Error(`Profile already exists; refusing to overwrite configuration: ${profile}. Choose a new --home.`);
  }
  const patch = governancePatch(bundles, knowledgeStorePath);
  mkdirSync(profile, { recursive: true });
  const manifest = {
    name: 'dsh-profile-worker',
    private: true,
    dependencies,
    dsh: {
      profile: {
        // P0-6：基线写死为 base + sdk-app（sdk-minimal 不叠 dsh-base，行集合不同会整段空转）。
        bundles,
      },
    },
  };
  writeFileSync(path.join(profile, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(
    path.join(profile, 'pnpm-workspace.yaml'),
    'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n',
  );
  writeFileSync(
    path.join(profile, 'cordis.yml'),
    '# Worker profile root: composed from dsh.profile.bundles, cordis.patch.yml, and overlays.\n[]\n',
  );
  writeFileSync(path.join(profile, 'cordis.patch.yml'), patch);
  if (assembly) {
    // Evidence for the effective assembly; the profile bytes above carry the same facts.
    writeFileSync(
      path.join(home, 'worker-assembly.json'),
      `${JSON.stringify({
        planDigest: assembly.planDigest,
        closureDigest: assembly.closureDigest,
        bundles: assembly.bundles,
        plugins: assembly.plugins,
      }, null, 2)}\n`,
    );
  }
  console.log(`Worker profile written to ${profile}`);
}

function baselineProfile(knowledgeStorePath) {
  writeProfile({
    dependencies: {
      '@ec-clinical/platform-knowledge': link(path.join(root, 'packages', 'platform-knowledge')),
      ...Object.fromEntries([...approved].map(([name, { directory }]) => [name, link(directory)])),
    },
    bundles: baselineBundles,
    knowledgeStorePath,
  });
  console.log('Next: add the deployment model/provider patch, run pnpm install in that directory,');
  console.log('then configure platform-control worker.profile=worker, worker.dshHome=<home>,');
  console.log('worker.workspace=<absolute run workspace>, and install @deepseek-ai/dsh-sdk-client.');
}

async function closureProfile(planPath, pluginDirs, knowledgeStorePath) {
  const controlPath = path.join(root, 'packages', 'platform-control', 'lib', 'index.js');
  if (!existsSync(controlPath)) {
    throw new Error(`platform-control must be built first: ${controlPath} missing (run node build.mjs).`);
  }
  const control = await import(pathToFileURL(controlPath).href);
  const plan = JSON.parse(readFileSync(path.resolve(planPath), 'utf8'));
  const directories = new Map();
  const installed = pluginDirs.map((input) => {
    const directory = path.resolve(input);
    const manifestPath = path.join(directory, 'package.json');
    const libPath = path.join(directory, 'lib');
    if (!existsSync(manifestPath)) throw new Error(`--plugin ${directory}: package.json missing`);
    if (!existsSync(path.join(libPath, 'index.js'))) throw new Error(`--plugin ${directory}: lib/index.js missing (build the plugin first)`);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const patchPath = path.join(directory, 'cordis.patch.yml');
    const pluginId = control.pluginIdFrom(manifest, existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : undefined);
    if (directories.has(manifest.name)) throw new Error(`--plugin ${directory}: duplicate package ${manifest.name}`);
    directories.set(manifest.name, directory);
    return {
      pluginId,
      pluginVersion: manifest.version,
      artifactDigest: control.directoryDigest(libPath),
      packageName: manifest.name,
    };
  });
  const assembly = control.resolveWorkerAssembly({ plan, installed, baseBundles: BASELINE_BUNDLES });
  const dependencies = { '@ec-clinical/platform-knowledge': link(path.join(root, 'packages', 'platform-knowledge')) };
  for (const plugin of assembly.plugins) {
    const directory = directories.get(plugin.packageName);
    if (!directory) throw new Error(`assembly package ${plugin.packageName} has no --plugin directory`);
    const entry = approved.get(plugin.packageName);
    const appPath = path.join(directory, 'application.json');
    if (entry) {
      const actual = JSON.parse(readFileSync(appPath, 'utf8'));
      const patch = readFileSync(path.join(entry.directory, 'cordis.patch.yml'), 'utf8');
      if (actual.knowledgePluginId !== entry.pluginId || plugin.pluginVersion !== entry.version
        || plugin.pluginId !== control.pluginIdFrom({ name: plugin.packageName }, patch)
        || plugin.artifactDigest !== control.directoryDigest(path.join(entry.directory, 'lib')))
        throw new Error('Unapproved knowledge provider: ' + plugin.packageName);
    } else if (existsSync(appPath) && JSON.parse(readFileSync(appPath, 'utf8')).knowledgePluginId) {
      throw new Error('Unknown knowledge provider: ' + plugin.packageName);
    }
    dependencies[plugin.packageName] = link(directory);
  }
  writeProfile({ dependencies, bundles: assembly.bundles, knowledgeStorePath, assembly: { ...assembly, planDigest: plan.planDigest } });
  console.log(`Effective assembly closureDigest=${assembly.closureDigest} bundles=${assembly.bundles.join(',')}`);
}

async function main() {
  const knowledgeStorePath = knowledgeStoreOption();
  if (!knowledgeStorePath) {
    throw new Error('--knowledge-store is required: pass the same value as deployment.json config.knowledgeStorePath (--knowledge-store <deployment.json config.knowledgeStorePath 同值>)');
  }
  const planPath = option('--plan');
  const pluginDirs = optionAll('--plugin');
  if (planPath !== undefined || pluginDirs.length > 0) {
    if (!planPath || pluginDirs.length === 0) {
      throw new Error('--plan <execution-plan.json> and at least one --plugin <package-dir> are required together');
    }
    await closureProfile(planPath, pluginDirs, knowledgeStorePath);
  } else {
    baselineProfile(knowledgeStorePath);
  }
  if (args.includes('--install')) {
    const result = spawnSync('pnpm', ['install'], { cwd: profile, stdio: 'inherit', shell: true });
    if (result.status !== 0) process.exitCode = result.status ?? 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    // PlatformError codes are the contract; the message alone loses which rule refused.
    const detail = error instanceof Error
      ? (typeof error.code === 'string' ? `${error.code}: ${error.message}` : error.message)
      : String(error);
    console.error(detail);
    process.exitCode = 1;
  });
}

// GOVERNANCE_PATCH 曾经依赖内置默认 store 路径；patch 现在必须由部署声明的 --knowledge-store
// （deployment.json config.knowledgeStorePath 同值）参数化，导出改为显式传入该值的函数。
module.exports = { BASELINE_BUNDLES, baselineGovernancePatch: (knowledgeStorePath) => governancePatch(baselineBundles, knowledgeStorePath) };