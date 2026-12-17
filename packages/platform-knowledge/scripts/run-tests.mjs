#!/usr/bin/env node
/** Runs this package's tests against the TypeScript sources.
 *
 *  The tests import `src/*.ts` directly and `../lib/*.js` where the source layout
 *  still mirrors the built layout; `tests/src-loader.mjs` remaps the latter to the
 *  matching source file. Both loaders therefore need absolute file URLs: a relative
 *  `--loader ./tests/src-loader.mjs` is resolved against the process working
 *  directory and fails with ERR_INVALID_FILE_URL_PATH on Windows.
 *
 *  `tsx` is a declared devDependency of this package, so the TypeScript loader is
 *  resolved from the package itself instead of a sibling package's node_modules.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { requireIsolatedPgEnv } from '../../../scripts/lib/isolated-pg-env.cjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireFromPackage = createRequire(import.meta.url);

const sourceLoader = pathToFileURL(join(packageRoot, 'tests', 'src-loader.mjs')).href;
const MAX_TEST_CONCURRENCY = 6;
const DEFAULT_TEST_CONCURRENCY = 6;

/** EC_TEST_CONCURRENCY → 正整数且 ≤ 上限；未设置（或空白）用缺省 6；非法值抛错（CLI 侧打印并 exit(1)）。 */
export function resolveTestConcurrency(env = process.env) {
  const raw = env.EC_TEST_CONCURRENCY;
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  if (text === '') return DEFAULT_TEST_CONCURRENCY;
  const parsed = Number(text);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > MAX_TEST_CONCURRENCY) {
    throw new Error(`EC_TEST_CONCURRENCY must be an integer in [1, ${MAX_TEST_CONCURRENCY}], got: ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function main(argv) {
  // tsx 解析放在 main 内实际运行前：顶层解析失败会直接杀掉导入方进程，import 必须无副作用
  let tsxLoader;
  try {
    tsxLoader = requireFromPackage.resolve('tsx');
  } catch {
    console.error('tsx is not installed for this package. Run `pnpm install` in packages/platform-knowledge.');
    return 1;
  }
  const printOnly = argv.includes('--print-args');
  let concurrency;
  try {
    concurrency = resolveTestConcurrency();
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  const patterns = argv.filter((arg) => arg !== '--print-args');
  const files = patterns.length > 0 ? patterns : ['tests/*.test.mjs'];
  const args = ['--import', pathToFileURL(tsxLoader).href, '--loader', sourceLoader, '--test', `--test-concurrency=${concurrency}`, ...files];
  if (printOnly) {
    console.log(JSON.stringify({ command: process.execPath, args }));
    return 0;
  }
  // 派发测试子进程前必须验证环境确为本轮隔离实例注入：普通门面（未包 scripts/lib/isolated-pg.cjs）在此拒绝。
  try {
    requireIsolatedPgEnv(process.env);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  const result = spawnSync(process.execPath, args, { cwd: packageRoot, stdio: 'inherit', env: process.env });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

// 直接执行时跑 main；被 import 时只导出（无副作用）。非 0 退出码即时终止，0 走自然退出。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = main(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
