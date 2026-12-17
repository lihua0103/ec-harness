// ISO-01 本机取证：逐个跑 4 个既有测试文件（tsx --test），原始输出落 .log，解析 node:test
// 末尾的汇总行。子进程只在这里起；入口 scripts/iso-01-real-host-evidence.mjs 负责编排。
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 契约：TEST_FILES 是 ISO-01 要跑的 4 个既有测试文件（相对 packages/platform-control），
// 原本被合称「34 用例」的就是它们：5 + 4 + 8 + 17。
export const TEST_FILES = [
  'tests/execution-domain.test.ts',
  'tests/domain-restart.test.ts',
  'tests/hardening-close.test.ts',
  'tests/worker-isolation.test.ts',
];

// 契约：TEST_TIMEOUT_MS → 单个测试文件的上限，超时杀进程按 exitCode null 记录（如实，不改判）。
const TEST_TIMEOUT_MS = 300_000;

// 契约：parseNodeTestSummary(output) → { tests, pass, fail, skipped } 或 null。取 node:test
// 末尾汇总行：TAP 格式是 '# tests 5'，spec 格式（本机实测）是 'ℹ tests 18'，两种都认；
// 同名列出现多次（比如日志里拼了两次运行）时取最后一次，最后一次才是本次运行的结论；
// 没有 '# tests'/'ℹ tests' 行就返回 null（说明不是一次完整 node:test 运行）。
export function parseNodeTestSummary(output) {
  const pick = (name) => {
    const matches = [...output.matchAll(new RegExp(`^[#ℹ] ${name} (\\d+)\\s*$`, 'gm'))];
    return matches.length > 0 ? Number(matches[matches.length - 1][1]) : null;
  };
  const tests = pick('tests');
  if (tests === null) return null;
  return { tests, pass: pick('pass') ?? 0, fail: pick('fail') ?? 0, skipped: pick('skipped') ?? 0 };
}

// 契约：runTestFile({ packageDir, cliPath, testFile, logPath }) → Promise<{ exitCode, summary }>。
// 用 node <cliPath> --test <testFile> 在 packageDir 下跑一个文件；stdout 与 stderr 合并写进
// logPath（原始输出，不改写），并解析汇总行。超时/起不来按 exitCode null 记录。
export function runTestFile({ packageDir, cliPath, testFile, logPath }) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [cliPath, '--test', testFile], { cwd: packageDir, windowsHide: true });
    const chunks = [];
    const collect = (chunk) => chunks.push(chunk);
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, TEST_TIMEOUT_MS);
    const finish = (exitCode) => {
      clearTimeout(timer);
      const output = Buffer.concat(chunks).toString('utf8');
      writeFileSync(logPath, output);
      resolvePromise({ exitCode, summary: parseNodeTestSummary(output) });
    };
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(timedOut ? null : code));
  });
}

// 契约：runTestFiles({ packageDir, cliPath, outDir }) → Promise<数组，元素 { file, exitCode, summary }>。
// 顺序跑完 TEST_FILES，每个文件一份 <basename>.log 落在 outDir。
export async function runTestFiles({ packageDir, cliPath, outDir }) {
  const results = [];
  for (const testFile of TEST_FILES) {
    const logPath = join(outDir, `${testFile.split('/').pop()}.log`);
    process.stdout.write(`[测试] ${testFile} …\n`);
    const result = await runTestFile({ packageDir, cliPath, testFile, logPath });
    process.stdout.write(`[测试] ${testFile} → exit=${result.summary ? `${result.summary.pass} pass / ${result.summary.fail} fail` : '汇总行缺失'}\n`);
    results.push({ file: testFile, exitCode: result.exitCode, summary: result.summary });
  }
  return results;
}
