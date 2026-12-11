// WP-03 登记门禁入口：只做接线——读登记与台账、调用纯校验、执行可执行样例并写结果文件。
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeSampleRun, validateDecisionSwitches, validateInvariantSamples } from './lib/wp03-registries.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ledgerPath = path.join(repoRoot, 'evidence', 'wp-03', 'requirements-ledger.json');
const samplesPath = path.join(repoRoot, 'evidence', 'wp-03', 'invariant-samples.json');
const switchesPath = path.join(repoRoot, 'evidence', 'wp-03', 'decision-switches.json');
const resultsPath = path.join(repoRoot, 'evidence', 'wp-03', 'invariant-sample-results.json');
// 反例测试都是秒级；超时一律按失败处理，不重试。
const SAMPLE_TIMEOUT_MS = 180000;

function loadLedgerContext() {
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  return {
    slotIds: ledger.slots.map((slot) => slot.id),
    workPackageIds: ledger.workPackages.map((workPackage) => workPackage.id),
    slotWpById: Object.fromEntries(ledger.slots.map((slot) => [slot.id, slot.wp])),
  };
}

function check() {
  const context = loadLedgerContext();
  const samples = JSON.parse(readFileSync(samplesPath, 'utf8')).invariants;
  const switches = JSON.parse(readFileSync(switchesPath, 'utf8')).switches;
  const problems = [
    ...validateInvariantSamples(samples, { slotIds: context.slotIds }),
    ...validateDecisionSwitches(switches, { workPackageIds: context.workPackageIds, slotWpById: context.slotWpById }),
  ];
  if (problems.length === 0) {
    console.log(`WP-03 registries check: PASS（不变量 ${samples.length} 条、决策开关 ${switches.length} 条）`);
    return true;
  }
  for (const problem of problems) console.error(`WP-03 registries check: FAIL — ${problem}`);
  return false;
}

function executeSample(invariantId, sample) {
  const executed = spawnSync(sample.command, {
    shell: true,
    cwd: path.resolve(repoRoot, sample.package),
    encoding: 'utf8',
    timeout: SAMPLE_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  const verdict = judgeSampleRun({ exitCode: executed.status, outputText: `${executed.stdout ?? ''}${executed.stderr ?? ''}`, expectOutput: sample.expectOutput });
  return {
    sampleId: sample.sampleId,
    invariantId,
    kind: sample.kind,
    package: sample.package,
    command: sample.command,
    exitCode: executed.status,
    signal: executed.signal ?? null,
    timedOut: executed.signal === 'SIGTERM',
    matchedExpected: verdict.matched,
    status: verdict.status,
  };
}

function run() {
  const context = loadLedgerContext();
  const samples = JSON.parse(readFileSync(samplesPath, 'utf8')).invariants;
  const problems = validateInvariantSamples(samples, { slotIds: context.slotIds });
  if (problems.length > 0) {
    for (const problem of problems) console.error(`WP-03 registries run: FAIL — ${problem}`);
    return false;
  }
  const results = [];
  for (const entry of samples) {
    for (const sample of entry.samples) {
      if (sample.kind === 'not-run') {
        results.push({ sampleId: sample.sampleId, invariantId: entry.id, kind: 'not-run', batch: sample.batch, owner: sample.owner, status: 'NOT_RUN' });
      } else {
        results.push(executeSample(entry.id, sample));
      }
    }
  }
  const executableResults = results.filter((result) => result.kind !== 'not-run');
  const summary = {
    executable: executableResults.length,
    passed: executableResults.filter((result) => result.status === 'PASS').length,
    failed: executableResults.filter((result) => result.status === 'FAIL').length,
    notRun: results.length - executableResults.length,
  };
  writeFileSync(resultsPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), results, summary }, null, 2)}\n`);
  for (const result of results) {
    const detail = result.kind === 'not-run'
      ? `批次 ${result.batch}，负责人 ${result.owner}`
      : `退出码 ${result.exitCode}，${result.matchedExpected ? '命中期望输出' : '未命中期望输出'}`;
    console.log(`WP-03 registries run: ${result.status} ${result.sampleId}（${detail}）`);
  }
  console.log(`WP-03 registries run: 可执行 ${summary.executable}，PASS ${summary.passed}，FAIL ${summary.failed}，NOT_RUN ${summary.notRun}；结果写入 ${path.relative(repoRoot, resultsPath)}`);
  return summary.failed === 0;
}

const mode = process.argv[2] ?? '';
if (mode === 'check') process.exit(check() ? 0 : 1);
if (mode === 'run') process.exit(run() ? 0 : 1);
console.error('用法：node scripts/wp03-registries-check.mjs check|run');
process.exit(2);
