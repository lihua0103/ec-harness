// 重建步骤表：单元清单从 packages/、plugins/、apps/ 的目录与其 package.json 的 scripts.build
// 现场读出（不写死单元名），再接上上游两条构建步骤，形成固定顺序的可重放步骤表。
// 本模块只读清单，不执行任何构建；对上游只声明 cwd 与构建命令，不做任何目录遍历。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const UPSTREAM_RELATIVE = ['upstream', 'deepseek-harness-git'];
const UPSTREAM_PACKAGE_MANAGER = 'pnpm@11.28.5';
const UPSTREAM_TIMEOUT_MS = 30 * 60_000;
const UNIT_TIMEOUT_MS = 10 * 60_000;
const UNIT_GROUPS = ['packages', 'plugins', 'apps'];
const toPosix = (value) => value.split(/[\\/]/).join('/');

// 契约：resolveLauncher(name, entryRelative) 把逻辑命令名解析成可直接 spawn 的 argv 前缀：
// 同版本 Node 自带的 JS 入口存在时用 `node <入口>` 启动（Windows 的 .cmd 垫片无法无 shell 直接 spawn），否则退回裸命令名。
function resolveLauncher(name, entryRelative) {
  const entry = join(dirname(process.execPath), 'node_modules', entryRelative);
  return existsSync(entry) ? [process.execPath, entry] : [name];
}

// 契约：manifestOutputDirs(manifest) 从 main/exports 指向的编译产物路径收集顶层目录名作为产物目录；
// 只认 .js/.mjs/.cjs/.d.ts 结尾的值，./src/* 通配与 ./package.json、./locale/*.json 之类的源条目自然被排除。
function manifestOutputDirs(manifest) {
  const values = [];
  const collect = (value) => {
    if (typeof value === 'string') values.push(value);
    else if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) collect(value[key]);
    }
  };
  if (typeof manifest.main === 'string') collect(manifest.main);
  if (typeof manifest.exports === 'string') collect(manifest.exports);
  else if (manifest.exports && typeof manifest.exports === 'object') {
    for (const key of Object.keys(manifest.exports)) collect(manifest.exports[key]);
  }
  const directories = new Set();
  for (const value of values) {
    if (!/\.(js|mjs|cjs|d\.ts)$/.test(value)) continue;
    const firstSegment = value.replace(/^\.\//, '').split('/')[0];
    if (firstSegment && firstSegment !== '.') directories.add(firstSegment);
  }
  return [...directories].sort();
}

// 契约：unitSteps(repoRoot) 按固定组顺序（packages → plugins → apps）读出各单元清单：
// 有 scripts.build 的单元生成一条 npm run build 步骤，没有的生成带 skipReason 的跳过步骤。
function unitSteps(repoRoot) {
  const steps = [];
  for (const group of UNIT_GROUPS) {
    const groupRoot = join(repoRoot, group);
    if (!existsSync(groupRoot)) continue;
    for (const name of readdirSync(groupRoot).sort()) {
      const directory = join(groupRoot, name);
      if (!statSync(directory).isDirectory()) continue;
      const manifestPath = join(directory, 'package.json');
      if (!existsSync(manifestPath)) continue;
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      } catch (error) {
        throw new Error(`无法读取 ${toPosix(relative(repoRoot, manifestPath))}：${error.message}`);
      }
      if (typeof manifest.scripts?.build !== 'string') {
        steps.push({
          id: `skip:${group}/${name}`,
          cwd: directory,
          outputs: [],
          skipReason: 'package.json 未定义 scripts.build，该单元无可重放的构建步骤',
        });
        continue;
      }
      steps.push({
        id: `build:${group}/${name}`,
        cwd: directory,
        command: [...resolveLauncher('npm', join('npm', 'bin', 'npm-cli.js')), 'run', 'build'],
        env: {},
        timeoutMs: UNIT_TIMEOUT_MS,
        outputs: manifestOutputDirs(manifest),
      });
    }
  }
  return steps;
}

// 契约：rebuildSteps(repoRoot) 返回固定顺序的步骤表 [{ id, cwd, command, env, timeoutMs, outputs, skipReason? }]：
// 上游 build:lib → 上游 build:web（cwd 为上游根，env 带 COREPACK_ENABLE_DOWNLOAD_PROMPT=0）→
// packages/* → plugins/* → apps/*；上游步骤的 outputs 只声明相对路径（build:lib 的各包 lib 为上游内部
// 中间产物，运行期对上游只允许 git 观测与构建命令，无法也不应枚举）。
export function rebuildSteps(repoRoot) {
  const upstreamRoot = join(repoRoot, ...UPSTREAM_RELATIVE);
  const upstreamSteps = [
    {
      id: 'upstream:build-lib',
      cwd: upstreamRoot,
      command: [...resolveLauncher('corepack', join('corepack', 'dist', 'corepack.js')), UPSTREAM_PACKAGE_MANAGER, 'run', 'build:lib'],
      env: { COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
      timeoutMs: UPSTREAM_TIMEOUT_MS,
      outputs: [],
    },
    {
      id: 'upstream:build-web',
      cwd: upstreamRoot,
      command: [...resolveLauncher('corepack', join('corepack', 'dist', 'corepack.js')), UPSTREAM_PACKAGE_MANAGER, 'run', 'build:web'],
      env: { COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
      timeoutMs: UPSTREAM_TIMEOUT_MS,
      outputs: ['apps/web/dist'],
    },
  ];
  return [...upstreamSteps, ...unitSteps(repoRoot)];
}
