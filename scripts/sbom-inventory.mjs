#!/usr/bin/env node
// SBOM 生成器（H04-03/H06-02 供应链签署的工程侧输入）。
//
// 做什么：扫描本仓库全部工作区 package.json（根 + packages/* + plugins/*，跳过
// node_modules/.runtime/upstream），结合根 package-lock.json 解析锁定版本，输出
// CycloneDX 1.5 形态的 JSON 清单。每个组件带 name/version/license；许可证缺声明
// 一律如实记 UNDECLARED（不猜测、不洗白）。
//
// 用法：
//   node scripts/sbom-inventory.mjs [--out <file>]   # 默认打印到 stdout
//   node scripts/sbom-inventory.mjs --check          # 自检：组件数>0 且字段齐全
//
// 退出码：0=成功；1=自检失败；2=用法错误。
// 数据边界：只读 package.json/package-lock.json；不联网、不读凭据、不读项目正文。

import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';

const ROOT = dirname(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const SKIP_DIRS = new Set(['node_modules', '.runtime', 'upstream', '.git', 'dist', 'lib']);

/** 递归找 package.json（深度受限，跳过生成目录）。 */
function findManifests(dir, depth = 0, out = []) {
  if (depth > 3) return out;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    const manifest = join(full, 'package.json');
    if (existsSync(manifest)) out.push(manifest);
    findManifests(full, depth + 1, out);
  }
  return out;
}

/** 根锁文件解析：node_modules/<name> → 锁定版本（工作区链接包无版本，跳过）。 */
function loadLockVersions() {
  const lockPath = join(ROOT, 'package-lock.json');
  const versions = new Map();
  if (!existsSync(lockPath)) return versions;
  try {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    for (const [path, info] of Object.entries(lock.packages ?? {})) {
      if (!path.startsWith('node_modules/') || !info || typeof info.version !== 'string') continue;
      // 嵌套 node_modules 取最内层；同名顶层优先保留首个。
      const name = path.split('node_modules/').pop();
      if (name && !versions.has(name)) versions.set(name, info.version);
    }
  } catch { /* 锁文件损坏不阻断：版本缺省记 declared */ }
  return versions;
}

/** 从已安装依赖目录读取许可证声明；未安装/未声明返回 undefined（不猜测、不洗白）。 */
function licenseOfInstalled(dir) {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const raw = manifest.license
      ?? (Array.isArray(manifest.licenses) ? manifest.licenses.map((entry) => entry?.type).filter(Boolean).join(' OR ') : undefined);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** 解析一个声明依赖的安装目录：link: 目标 → 包内 node_modules → pnpm 虚拟store。 */
function resolveDependencyDir(pkgDir, name, range) {
  if (typeof range === 'string' && range.startsWith('link:')) {
    const linked = resolve(pkgDir, range.slice('link:'.length));
    return existsSync(join(linked, 'package.json')) ? linked : undefined;
  }
  const direct = join(pkgDir, 'node_modules', name);
  if (existsSync(join(direct, 'package.json'))) return direct;
  const store = join(pkgDir, 'node_modules', '.pnpm');
  try {
    const prefix = `${name.replace('/', '+')}@`;
    for (const entry of readdirSync(store)) {
      if (!entry.startsWith(prefix)) continue;
      const candidate = join(store, entry, 'node_modules', name);
      if (existsSync(join(candidate, 'package.json'))) return candidate;
    }
  } catch { /* 未安装依赖不阻断清单生成：许可证如实记 UNDECLARED */ }
  return undefined;
}

function componentList() {
  const lockVersions = loadLockVersions();
  const manifests = [join(ROOT, 'package.json'), ...findManifests(join(ROOT, 'packages')), ...findManifests(join(ROOT, 'plugins'))];
  const components = [];
  const seen = new Set();
  // 先收集本仓工作区包名：link: 依赖由工作区组件本身代表，避免同一包出现两种版本。
  const workspaceNames = new Set();
  for (const manifestPath of manifests) {
    try { const pkg = JSON.parse(readFileSync(manifestPath, 'utf8')); if (pkg.name) workspaceNames.add(pkg.name); } catch { /* 跳过坏清单 */ }
  }
  for (const manifestPath of manifests) {
    let pkg;
    try { pkg = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { continue; }
    const rel = manifestPath.slice(ROOT.length + 1).replaceAll('\\', '/');
    const pkgDir = dirname(manifestPath);
    // 工作区自身作为组件（name@version，许可证取声明）。
    if (pkg.name && !seen.has(`workspace:${pkg.name}`)) {
      seen.add(`workspace:${pkg.name}`);
      seen.add(`dep:${pkg.name}`);
      components.push({
        type: 'application',
        name: pkg.name,
        version: pkg.version ?? 'UNDECLARED',
        license: pkg.license ?? 'UNDECLARED',
        purl: `pkg:generic/${pkg.name}@${pkg.version ?? 'unknown'}`,
        evidence: rel,
      });
    }
    // 声明的依赖（版本优先取锁文件解析值，其次声明范围）。
    for (const field of ['dependencies', 'devDependencies']) {
      for (const [name, range] of Object.entries(pkg[field] ?? {})) {
        const key = `dep:${name}`;
        if (seen.has(key) || workspaceNames.has(name)) continue;
        seen.add(key);
        const resolved = lockVersions.get(name);
        const installedDir = resolveDependencyDir(pkgDir, name, range);
        const installedLicense = installedDir ? licenseOfInstalled(installedDir) : undefined;
        components.push({
          type: 'library',
          name,
          version: resolved ?? String(range),
          versionSource: resolved ? 'package-lock.json' : 'declared-range',
          license: installedLicense ?? 'UNDECLARED',
          ...(installedLicense ? { licenseSource: installedDir.slice(ROOT.length + 1).replaceAll('\\', '/') } : {}),
          purl: `pkg:generic/${name}@${resolved ?? range}`,
          evidence: rel,
        });
      }
    }
  }
  return components;
}

function selfCheck(components) {
  const problems = [];
  if (components.length === 0) problems.push('NO_COMPONENTS');
  for (const c of components) {
    if (!c.name || !c.version) problems.push(`INCOMPLETE:${c.name ?? '?'}`);
  }
  return problems;
}

const components = componentList();
const problems = flag('check') ? selfCheck(components) : [];
const bom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  serialNumber: `urn:uuid:${Date.now()}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    tools: [{ vendor: 'ec-clinical-dsh', name: 'sbom-inventory', version: '1.0.0' }],
    component: { type: 'application', name: 'ec-clinical-dsh', version: 'workspace' },
  },
  components,
};
const text = `${JSON.stringify(bom, null, 2)}\n`;
if (flag('check')) {
  if (problems.length) {
    console.error(`SBOM_CHECK_FAIL: ${problems.join(',')}`);
    process.exit(1);
  }
  console.log(`SBOM_CHECK_PASS components=${components.length}`);
  process.exit(0);
}
const out = value('out');
if (out) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, text, 'utf8');
  console.log(`SBOM_WRITTEN ${out} components=${components.length}`);
} else {
  process.stdout.write(text);
}
process.exit(0);