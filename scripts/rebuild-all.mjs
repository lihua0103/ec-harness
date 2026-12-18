// 可重放构建记录入口：只做接线——解析参数、取步骤表、逐条执行并记录。
// 用法：node scripts/rebuild-all.mjs [--plan] [--skip-upstream]
//   --plan           只打印步骤表，不执行任何构建
//   --skip-upstream  只重建本仓库单元（跳过上游两条构建步骤，也不做上游 porcelain 观测）
// 默认按固定顺序执行全部步骤；任一步失败、产物摘要出错或上游出现被跟踪改动即停，退出码 1，
// 记录始终写入 evidence/wp-01/rebuild-record.json。
import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rebuildSteps } from './lib/rebuild/steps.mjs';
import { executeSteps, isUpstreamStep } from './lib/rebuild/run.mjs';
import { buildRecord, writeRecord } from './lib/rebuild/record.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const recordFile = join(repoRoot, 'evidence', 'wp-01', 'rebuild-record.json');
const toPosix = (value) => value.split(/[\\/]/).join('/');
const displayCwd = (step) => toPosix(relative(repoRoot, step.cwd)) || '.';

// 打印步骤表：每行一条步骤（序号、id、cwd、命令或跳过原因、超时、产物目录），末尾给汇总行。
function printPlan(steps) {
  steps.forEach((step, index) => {
    const action = step.skipReason ? `跳过（${step.skipReason}）` : step.command.join(' ');
    const outputs = step.outputs.length > 0 ? step.outputs.join(' ') : '-';
    console.log(`${String(index + 1).padStart(2, '0')}. ${step.id} | cwd=${displayCwd(step)} | ${action} | timeout=${step.timeoutMs ?? '-'} | outputs=${outputs}`);
  });
  const executable = steps.filter((step) => !step.skipReason).length;
  console.log(`共 ${steps.length} 条步骤：执行 ${executable}，跳过 ${steps.length - executable}。`);
}

// 执行与记录装配在 ./lib/rebuild/run.mjs（executeSteps）。
function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((value) => value !== '--plan' && value !== '--skip-upstream');
  if (unknown.length > 0) {
    console.error(`未知参数 ${unknown.join(' ')}；用法：node scripts/rebuild-all.mjs [--plan] [--skip-upstream]`);
    return 1;
  }
  const skipUpstream = args.includes('--skip-upstream');
  const steps = rebuildSteps(repoRoot);
  if (args.includes('--plan')) {
    printPlan(steps);
    return 0;
  }
  const upstreamStep = steps.find(isUpstreamStep);
  if (!skipUpstream && upstreamStep && !existsSync(upstreamStep.cwd)) {
    console.error(`上游检出不存在：${upstreamStep.cwd}；如只需重建本仓库单元，加 --skip-upstream`);
    return 1;
  }
  const startedAt = new Date().toISOString();
  const { results } = executeSteps(steps, { repoRoot, skipUpstream });
  const record = buildRecord(results, {
    repoRoot: toPosix(repoRoot),
    upstream: skipUpstream ? 'skipped' : toPosix(relative(repoRoot, upstreamStep.cwd)),
    skipUpstream,
    startedAt,
    finishedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    // 上游目录运行期只允许 git 观测与两条构建命令：其 outputs 只声明路径不取摘要（digest 为 null）。
    upstreamOutputsDigestPolicy: 'declared-only',
  });
  const written = writeRecord(recordFile, record);
  const failed = results.find((step) => step.status === 'failed');
  const skipped = results.filter((step) => step.status === 'skipped').length;
  if (failed) {
    console.error(`重建失败于 ${failed.id}（exit ${failed.exitCode ?? '-'}）；已写记录 ${toPosix(relative(repoRoot, recordFile))}（${written} 字节）`);
    if (failed.upstreamProblem) console.error(failed.upstreamProblem);
    if (failed.outputTail) console.error(failed.outputTail);
    return 1;
  }
  console.log(`重建完成：执行 ${results.length - skipped} 步、跳过 ${skipped} 步；记录 ${toPosix(relative(repoRoot, recordFile))}（${written} 字节）`);
  return 0;
}

process.exit(main());
