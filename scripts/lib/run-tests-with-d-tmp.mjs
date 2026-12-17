// 裸跑测试入口包装器：先把 TMP 钉到 D 盘临时根（scripts/lib/test-temp-dir.mjs），再启动测试命令。
// 用法（cwd = 包/插件目录）：node ../../scripts/lib/run-tests-with-d-tmp.mjs <cmd> [args...]
// <cmd> 为 `tsx` 时解析 tsx 的 dist/cli.mjs 后交给 node 直跑；其余按 JS 入口路径直接交给 node。
// 经 isolated runner（EC_TEST_PG_RUN 已设）启动时 pinTestTmpEnv 原样返回 env，钉盘不生效。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pinTestTmpEnv } from './test-temp-dir.mjs';

// 依次尝试：包内依赖的 tsx/package.json → 包目录 node_modules → 仓库根 node_modules。
function resolveTsxCLI(cwd) {
  const candidates = [];
  try {
    const require = createRequire(path.join(cwd, 'package.json'));
    candidates.push(path.join(path.dirname(require.resolve('tsx/package.json')), 'dist', 'cli.mjs'));
  } catch {
    // tsx 不在依赖解析范围内，退回显式路径。
  }
  candidates.push(path.join(cwd, 'node_modules', 'tsx', 'dist', 'cli.mjs'));
  candidates.push(path.join(cwd, '..', '..', 'node_modules', 'tsx', 'dist', 'cli.mjs'));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error('用法: node ../../scripts/lib/run-tests-with-d-tmp.mjs <cmd> [args...]');
  process.exit(2);
}

let entry = cmd;
if (cmd === 'tsx') {
  const cli = resolveTsxCLI(process.cwd());
  if (!cli) {
    console.error('[run-tests-with-d-tmp] 解析不到 tsx CLI（cmd=tsx）');
    process.exit(2);
  }
  entry = cli;
}

const result = spawnSync(process.execPath, [entry, ...args], {
  cwd: process.cwd(),
  env: pinTestTmpEnv(process.env),
  stdio: 'inherit',
});
if (result.error) {
  console.error('[run-tests-with-d-tmp] spawn 失败:', result.error.message);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
