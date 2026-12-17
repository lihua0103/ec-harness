#!/usr/bin/env node
// ISO-01 本机真实取证入口：逐个跑 4 个既有测试文件（tsx --test）+ 主机探针（完整性级别与管理员
// 组、NTFS 拒写实测、域 SID 对照），证据落盘 evidence/s6/iso-01-real-host-<yyyyMMdd>[-<tag>]。
// 只做流程编排与退出码判定；跑测试见 lib/iso-01-evidence/run-tests.mjs，主机探针见 host-probes.mjs，
// 参数/汇总/判定见 lib/iso-01-evidence/summary.mjs。
// 退出码：4 个文件全部 0 fail 且 NTFS 拒写 DENIED → 0；否则 1；环境或参数错误 → 2。
// 用法：node scripts/iso-01-real-host-evidence.mjs [--out <目录>] [--tag <后缀>]
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ArgError, buildSummary, checkOutDirUsable, determineExitCode, parseArgs } from './lib/iso-01-evidence/summary.mjs';
import { runTestFiles, TEST_FILES } from './lib/iso-01-evidence/run-tests.mjs';
import { runHostProbes } from './lib/iso-01-evidence/host-probes.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof ArgError) {
      console.error(`参数错误：${error.message}`);
      return 2;
    }
    throw error;
  }
  const resolvedOut = resolve(REPO, options.outDir);
  // 重跑不覆盖：已存在且非空就拒绝，换 --tag 或 --out 才能写新目录。
  const usage = checkOutDirUsable({ exists: existsSync(resolvedOut), entryCount: existsSync(resolvedOut) ? readdirSync(resolvedOut).length : 0 });
  if (!usage.ok) {
    console.error(`输出目录冲突：${resolvedOut}；${usage.reason}`);
    return 2;
  }
  // 预检：包目录、tsx CLI、4 个测试文件都要在，缺了按环境错误停（退出码 2）。
  const packageDir = join(REPO, 'packages', 'platform-control');
  const cliPath = join(packageDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const missing = [packageDir, cliPath, ...TEST_FILES.map((testFile) => join(packageDir, testFile))].filter((path) => !existsSync(path));
  if (missing.length > 0) {
    console.error(`环境预检失败，缺：\n- ${missing.join('\n- ')}`);
    return 2;
  }

  mkdirSync(resolvedOut, { recursive: true });
  console.log(`[输出] ${resolvedOut}`);
  const testResults = await runTestFiles({ packageDir, cliPath, outDir: resolvedOut });

  console.log('[探针] whoami /groups + whoami /user + NTFS 拒写实测 + 域 SID 对照 …');
  const hostProbes = await runHostProbes(join(resolvedOut, 'host-probes.log'));
  console.log(`[探针] 完整性级别=${hostProbes.integrityLevel?.sid ?? '未解析'} 管理员组=${hostProbes.isAdminGroup} NTFS拒写=${hostProbes.ntfsDenyWrite.writeResult} 域SID对照 icacls exit=${hostProbes.domainSidDeny.icaclsDenyExitCode}`);

  const summary = buildSummary({ now: new Date(), platform: { os: platform(), release: release(), arch: arch() }, testResults, hostProbes });
  writeFileSync(join(resolvedOut, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const totals = summary.tests.totals;
  console.log(`[合计] ${totals.files} 文件：tests=${totals.tests} pass=${totals.pass} fail=${totals.fail} skipped=${totals.skipped}（汇总行缺失 ${summary.tests.filesUnparsed}）`);
  const exit = determineExitCode(testResults, hostProbes);
  console.log(`[结论] 退出码 ${exit}（${exit === 0 ? '全部 0 fail 且 NTFS 拒写 DENIED' : '有失败或 NTFS 拒写未生效'}）`);
  return exit;
}

main().then(
  (code) => { process.exitCode = code; },
  (error) => { console.error(error); process.exitCode = 2; },
);
