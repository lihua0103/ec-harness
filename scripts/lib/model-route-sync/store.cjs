// 产物存储：写三个目标文件，写前把现有文件备份为 <file>.bak-sync；读写同步状态。
const { readFileSync, writeFileSync, existsSync, copyFileSync } = require('node:fs');
const path = require('node:path');

function cordisPatchPath(root) {
  return path.join(root, '.runtime', 'nw-platform-web', 'profiles', 'web', 'cordis.patch.yml');
}

function statePath(root) {
  return path.join(root, '.runtime', 'model-routes.sync-state.json');
}

function readLiveWebPatch(root) {
  const file = cordisPatchPath(root);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

function readState(root) {
  const file = statePath(root);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

// 状态记录上次同步时源的默认：live 默认等于它表示用户没改过，跟随源；不等于它表示用户改过，保留。
function writeState(root, lastSourceDefault) {
  const state = {
    lastSourceDefault: { provider: lastSourceDefault.provider, model: lastSourceDefault.model },
    syncedAt: new Date().toISOString(),
  };
  writeFileSync(statePath(root), `${JSON.stringify(state, null, 2)}\n`);
}

// 数据安全开关不在这里生成：它是用户手动维护的 .runtime/data-boundary.json（node .runtime/data-boundary.cjs on|off），
// 与模型目录无关——换模型不该悄悄改变数据边界。
function buildTargets(root, { workerPatch, webPatch, deployment, skipWeb = false }) {
  return [
    [path.join(root, '.runtime', 'platform-live', 'model-route.patch.yml'), workerPatch],
    ...(skipWeb ? [] : [[cordisPatchPath(root), webPatch]]),
    [path.join(root, '.runtime', 'platform-live', 'deployment.json'), `${JSON.stringify(deployment, null, 2)}\n`],
  ];
}

function writeTargets(targets, { dry = false } = {}) {
  for (const [file, content] of targets) {
    if (dry) { console.log(`[dry] ${file} (${content.length} 字节)`); continue; }
    if (existsSync(file)) copyFileSync(file, `${file}.bak-sync`);
    writeFileSync(file, content);
    console.log(`写入 ${file}`);
  }
}

module.exports = {
  cordisPatchPath,
  statePath,
  readLiveWebPatch,
  readState,
  writeState,
  buildTargets,
  writeTargets,
};
