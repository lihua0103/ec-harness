// npm test 的入口 runner：读取 EC_TEST_CONCURRENCY（正整数、上限 6、缺省 6）后拼接
// --test-concurrency=<n>，以 node + tsx cli 派发真正的测试命令（不经 shell，跨平台）。
// scripts/verify-all.cjs 注入 EC_TEST_CONCURRENCY=1 时由这里吃到该值；未注入时命令与
// 旧硬编码 --test-concurrency=6 等价。
// `node scripts/run-tests.mjs --print-args` 只打印将使用的命令与参数（接线验证用），不执行测试。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireIsolatedPgEnv } from '../../../scripts/lib/isolated-pg-env.cjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_TEST_CONCURRENCY = 6;
const DEFAULT_TEST_CONCURRENCY = 6;
const TSX_CLI = path.join(packageRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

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

/** 与旧 npm test 等价的参数，仅并发值来自 resolveTestConcurrency；files 缺省全量 tests/*.test.ts。 */
export function buildTestArgs(concurrency, files = ['tests/*.test.ts']) {
  return ['--test', `--test-concurrency=${concurrency}`, '--test-timeout=180000', '--test-force-exit', ...files];
}

function main(argv) {
  const printOnly = argv.includes('--print-args');
  const patterns = argv.filter((arg) => arg !== '--print-args');
  const files = patterns.length > 0 ? patterns : ['tests/*.test.ts'];
  let concurrency;
  try {
    concurrency = resolveTestConcurrency();
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  if (printOnly) {
    console.log(JSON.stringify({ command: process.execPath, args: [TSX_CLI, ...buildTestArgs(concurrency, files)] }));
    return 0;
  }
  if (!existsSync(TSX_CLI)) {
    console.error(`tsx cli not found: ${TSX_CLI}（先安装依赖）`);
    return 1;
  }
  // 派发测试子进程前必须验证环境确为本轮隔离实例注入：普通门面（未包 scripts/lib/isolated-pg.cjs）在此拒绝。
  try {
    requireIsolatedPgEnv(process.env);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  const result = spawnSync(process.execPath, [TSX_CLI, ...buildTestArgs(concurrency, files)], {
    cwd: packageRoot,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`failed to spawn tests: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

// 直接执行时跑 main；被 import 时只导出（供最小验证复用）。非 0 退出码即时终止，0 走自然退出。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = main(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
