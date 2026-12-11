// manifest.mjs —— 夹具清单（MANIFEST.json）访问声明检查：
// 凡含评阅侧资产的夹具目录，其清单必须声明生成 Agent 的访问边界，
// 且明确受众、盲测隔离与「不含真实患者数据」。缺一项就报一项。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 契约：访问声明字段取自 MANIFEST.json 的 boundary；没有 boundary 时取清单根对象。 */
function boundaryOf(manifest) {
  if (!manifest || typeof manifest !== 'object') return {};
  if (manifest.boundary && typeof manifest.boundary === 'object') return manifest.boundary;
  return manifest;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** 契约：检查一个夹具目录的 MANIFEST.json，返回该目录的声明问题列表（{ file, field, detail }）。 */
function checkOneManifest(fixtureDir, manifestRelativePath) {
  const manifestPath = join(fixtureDir, 'MANIFEST.json');
  if (!existsSync(manifestPath)) {
    return [{ file: manifestRelativePath, field: 'MANIFEST.json', detail: '含评阅侧资产的夹具目录缺少 MANIFEST.json' }];
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return [{ file: manifestRelativePath, field: 'MANIFEST.json', detail: `JSON 解析失败：${error.message}` }];
  }
  const boundary = boundaryOf(manifest);
  const problems = [];

  const access = boundary.generationAgentAccess;
  if (access === 'denied') {
    // 生成 Agent 一律不可读：最严格、最常见，直接通过。
  } else if (access === 'allowed') {
    if (!isNonEmptyString(boundary.allowedReason)) {
      problems.push({ file: manifestRelativePath, field: 'allowedReason', detail: 'generationAgentAccess 为 allowed 时必须给非空 allowedReason' });
    }
  } else {
    problems.push({ file: manifestRelativePath, field: 'generationAgentAccess', detail: '必须是 "denied"，或 "allowed" 且带非空 allowedReason' });
  }

  if (!Array.isArray(boundary.audience) || boundary.audience.length === 0) {
    problems.push({ file: manifestRelativePath, field: 'audience', detail: '必须是非空数组' });
  }
  if (!isNonEmptyString(boundary.blindIsolation)) {
    problems.push({ file: manifestRelativePath, field: 'blindIsolation', detail: '必须是非空字符串声明' });
  }
  if (boundary.containsRealPatientData !== false) {
    problems.push({ file: manifestRelativePath, field: 'containsRealPatientData', detail: '必须为 false' });
  }
  return problems;
}

/** 契约：对每个含评阅侧资产的夹具目录（assets 按首段目录归组）检查 MANIFEST.json，汇总返回问题列表。 */
export function checkManifests(fixturesRoot, assets) {
  const fixtureSets = new Set();
  for (const asset of assets) {
    fixtureSets.add(asset.split('/')[0]);
  }
  const problems = [];
  for (const fixtureSet of [...fixtureSets].sort()) {
    problems.push(...checkOneManifest(join(fixturesRoot, fixtureSet), `fixtures/${fixtureSet}/MANIFEST.json`));
  }
  return problems;
}
