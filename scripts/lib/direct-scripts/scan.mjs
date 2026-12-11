// 直连脚本扫描：只登记受跟踪的 plugins/<组>/scripts 文件并按内容特征分类，只留布尔结论，不保留任何原文。

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

const toPosix = (file) => file.split(/[\\/]/).join('/');

/** 默认受跟踪清单来源：git ls-files 只取 plugins/<组>/scripts，返回仓库相对 posix 路径。 */
function gitListTrackedScripts(root, group) {
  const result = spawnSync('git', ['-c', 'core.quotepath=off', 'ls-files', '--', `plugins/${group}/scripts`], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`git ls-files 失败（status=${result.status}）：${String(result.stderr).trim()}`);
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '').map(toPosix);
}

/** 列出单个插件组 scripts 目录下的受跟踪脚本清单；清单来源可从入参注入，便于自测。 */
export function listTrackedScripts(root, group, { listFiles = gitListTrackedScripts } = {}) {
  return listFiles(root, group);
}

/** 按内容特征分类单个脚本：命中生产地址特征或删除语句时只给布尔值，不保留原文。 */
export function classifyScript(text) {
  const hasProductionAddress = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(text)
    || /jdbc:/i.test(text)
    || /datasource/i.test(text)
    || /server\s*=/i.test(text);
  const hasDeleteStatement = /delete\s+from\s/i.test(text);
  return { hasProductionAddress, hasDeleteStatement };
}

/** 列出 plugins 下实际存在的插件组目录名，按名称排序保证扫描结果稳定。 */
export function pluginGroups(root) {
  const pluginsDir = join(root, 'plugins');
  if (!existsSync(pluginsDir)) return [];
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/** 组合清单与分类：扫描全部插件组的 scripts 目录下受跟踪脚本，返回 file、extension 与两项布尔分类。 */
export function scanDirectScripts(root, { listScripts = listTrackedScripts } = {}) {
  const entries = [];
  for (const group of pluginGroups(root)) {
    for (const file of listScripts(root, group)) {
      const text = readFileSync(join(root, file), 'utf8');
      entries.push({ file, extension: extname(file), ...classifyScript(text) });
    }
  }
  return entries.sort((a, b) => a.file.localeCompare(b.file));
}

/** 发布白名单条目是否覆盖 scripts 目录或其中某个文件（支持 `.`、`scripts` 与 `scripts/<文件名>`）。 */
function filesEntryCovers(entry, scriptPath) {
  const normalized = String(entry).replace(/^\.\//, '').replace(/\/+$/, '');
  if (normalized === '.' || normalized === 'scripts') return true;
  return normalized === scriptPath;
}

/** 收集运行路径上的直连脚本：被发布白名单覆盖或被 build.mjs 引用的传入脚本，返回其仓库相对路径。 */
export function collectRuntimeFiles(root, scriptFiles) {
  const reachable = [];
  for (const file of scriptFiles) {
    const [, group, ...rest] = file.split('/');
    const scriptPath = rest.join('/');
    const pluginDir = join(root, 'plugins', group);
    const manifestPath = join(pluginDir, 'package.json');
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const published = Array.isArray(manifest.files) ? manifest.files : [];
      if (published.some((entry) => filesEntryCovers(entry, scriptPath))) {
        reachable.push(file);
        continue;
      }
    }
    const buildPath = join(pluginDir, 'build.mjs');
    if (existsSync(buildPath) && readFileSync(buildPath, 'utf8').includes(scriptPath)) reachable.push(file);
  }
  return reachable;
}
