// 单一模型配置源 → 三处产物同步（入口只做接线）。
// 源：.runtime/model-routes.json
// 产物：① worker 路由补丁 ② WebUI profile 补丁 ③ 平台模型目录（deployment.json）
// 用法：node scripts/sync-model-routes.cjs [--root <目录>] [--dry]
const path = require('node:path');
const { loadSource } = require('./lib/model-route-sync/source.cjs');
const { workerPatch, webPatch } = require('./lib/model-route-sync/render.cjs');
const { loadDeployment, mergeDeployment } = require('./lib/model-route-sync/deployment.cjs');
const { mergeWebPatch } = require('./lib/model-route-sync/merge.cjs');
const {
  buildTargets,
  writeTargets,
  readLiveWebPatch,
  readState,
  writeState,
} = require('./lib/model-route-sync/store.cjs');

const args = process.argv.slice(2);
const rootFlag = args.indexOf('--root');
if (rootFlag >= 0 && !args[rootFlag + 1]) {
  console.error('Usage: node scripts/sync-model-routes.cjs [--root <目录>] [--dry]');
  process.exit(1);
}
const root = rootFlag >= 0 ? path.resolve(args[rootFlag + 1]) : path.resolve(__dirname, '..');
const dry = args.includes('--dry');

const source = loadSource(root);
// S-15：webPatch 渲染可能拒绝（如 enforceReleasePolicy 非布尔/缺失）——与 live 合并失败
// 同路处理：保留现有 cordis.patch.yml、写另两个产物、退出码 2，不让未捕获异常崩掉同步。
const patches = { workerPatch: workerPatch(source), webPatch: undefined };
const deployment = loadDeployment(root);
// S-03：mergeDeployment 用 --root 派生 knowledgeStorePath 回退值；派生失败直接拒绝同步。
const entries = mergeDeployment(source, deployment, root);
const state = readState(root);

let webResult;
let webFailure;
try {
  patches.webPatch = webPatch(source);
  const liveText = readLiveWebPatch(root);
  webResult = mergeWebPatch({
    renderedText: patches.webPatch,
    liveText,
    source,
    lastSourceDefault: state?.lastSourceDefault,
  });
} catch (error) {
  webFailure = error;
}

const targets = buildTargets(root, {
  workerPatch: patches.workerPatch,
  webPatch: webResult?.text,
  deployment,
  skipWeb: webFailure !== undefined,
});
writeTargets(targets, { dry });
if (webFailure) {
  const reason = String(webFailure?.message ?? webFailure).replace(/\s+/g, ' ').trim();
  console.log(`web 补丁未写入：${reason}，已保留现有文件`);
} else if (!dry) {
  // 记录本次同步时源的默认：live 默认等于它=用户没改过，跟随源；不等于它=用户改过，保留。
  writeState(root, source.routes.default);
}

const effectiveDefault = webResult?.default ?? source.routes.default;
const kept = webResult?.kept ?? { providers: [], models: [] };
const defaultSource = webResult?.defaultSource ?? 'source';
console.log(`默认模型: ${effectiveDefault.provider}/${effectiveDefault.model} (${effectiveDefault.reasoningEffort})`);
console.log(`目录条目: ${entries.map((e) => e.selectionId).join(', ')}`);
console.log(`保留运行期新增: providers=[${kept.providers.join(', ')}], models=[${kept.models.join(', ')}]`);
console.log(`默认模型来源: ${defaultSource === 'runtime' ? '运行期选择' : '单一源'}`);
if (webFailure) process.exitCode = 2;
