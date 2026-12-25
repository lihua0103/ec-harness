#!/usr/bin/env node
// ============================================================================
// scripts/dvp-generation-round.mjs — DVP 生成轮自动驱动入口
// 按项目建工作并发起 dvp.produce 合著队形，等队形终态后，评分侧用统一对照引擎
// 把生成件与人工 DVP 比对，另存完整对照差异 Excel 并写本轮汇总；入口只接线，
// 逻辑在 scripts/lib/dvp-generation-round/。
// 用法：node scripts/dvp-generation-round.mjs --round R4 [--dry-run] [--projects a,b] [--help]
// ============================================================================
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_POLL_INTERVAL_MS,
  USAGE,
  assertConsumerRunsCoverSelection,
  parseArgs,
  resolveAppVersion,
  resolveControlSource,
  selectProjects,
} from './lib/dvp-generation-round/args.mjs';
import { loadRegistry, projectDirectoryOf } from './lib/dvp-generation-round/resolve.mjs';
import { readOperatorToken } from './lib/dvp-learning-round/token.mjs';
import { createClient } from './lib/dvp-learning-round/client.mjs';
import { effectiveConcurrency, runPool } from './lib/dvp-learning-round/limits.mjs';
import { runProject } from './lib/dvp-generation-round/project.mjs';
import { mergeRoundSummary } from './lib/dvp-generation-round/summary.mjs';
import { terminalExitCode } from './lib/dvp-generation-round/terminal-state.mjs';
import { scoringReceiptAuthorityEnabled } from './lib/delivery/authoritative-artifact.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** EL-02 入口退出码：非 COMPLETE、PARTIAL/FAILED 或存在 failureCodes 时返回非零（不得静默成功）。 */
export function exitCodeOfSummaries(summaries) {
  let code = 0;
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    if (!summary || typeof summary !== 'object') {
      code = Math.max(code, 2);
      continue;
    }
    const state = summary.terminalState ?? null;
    if (state !== null && state !== 'COMPLETE') code = Math.max(code, terminalExitCode(state));
    const hasFailures = Array.isArray(summary.failureCodes) && summary.failureCodes.length > 0;
    if (summary.status === 'FAILED') code = Math.max(code, 2);
    else if (summary.status === 'PARTIAL' || hasFailures) code = Math.max(code, 4);
  }
  return code;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    console.log(USAGE);
    return;
  }
  let controlBase;
  try {
    controlBase = resolveControlSource({ control: args.control, env: process.env });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }
  const registryPath = resolve(ROOT, args.registry);
  const registryData = loadRegistry(registryPath);
  const selected = selectProjects(registryData, { projects: args.projects, limit: args.limit });
  const projects = selected.map((entry) => ({
    ...entry,
    projectDir: projectDirectoryOf(registryPath, entry.dir),
  }));
  try {
    assertConsumerRunsCoverSelection(args.consumerRuns, projects.map((project) => project.dir));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }
  const token = args.dryRun ? null : readOperatorToken(args.tokenEnv);
  const client = args.dryRun
    ? null
    : createClient({ controlBase, knowledgeBase: '', token });
  const ctx = {
    root: ROOT,
    roundId: args.round,
    control: controlBase,
    appVersionOverride: args.appVersion,
    timeoutMin: args.timeoutMin,
    dryRun: args.dryRun,
    client,
    consumerRuns: args.consumerRuns ?? null,
    token: token ?? null,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    log: (line) => console.log(line),
  };
  if (args.consumerRuns && !scoringReceiptAuthorityEnabled(process.env)) {
    console.log('[dvp-generation-round] SCORING_RECEIPT_AUTHORITY 未开启：关态仅诊断、不写正式评分（--consumer-runs 本轮忽略）');
  }

  if (args.dryRun) {
    for (const project of projects) await runProject({ ctx, project });
    return;
  }

  const concurrency = effectiveConcurrency(args.concurrency, projects.length);
  console.log(`[dvp-generation-round] round=${args.round} 项目=${projects.length} 并发=${concurrency}：`
    + projects.map((project) => `${project.dir}@${resolveAppVersion(args.appVersion, project)}`).join(', '));
  const summaries = await runPool(projects, concurrency, async (project) => {
    const summary = await runProject({ ctx, project });
    console.log(`[${project.dir}] status=${summary.status} workId=${summary.workId ?? '-'} `
      + `generated=${summary.generatedProduced ? 'yes' : 'no'} failureCodes=${summary.failureCodes.join(',') || '-'}`);
    return summary;
  });
  const summaryPath = mergeRoundSummary({ root: ROOT, roundId: args.round, summaries });
  console.log(`[dvp-generation-round] 汇总写入 ${summaryPath}`);
  const exitCode = exitCodeOfSummaries(summaries);
  if (exitCode !== 0) {
    console.error(`[dvp-generation-round] 存在非 COMPLETE/失败项目，退出码=${exitCode}`);
    process.exitCode = exitCode;
  }
}

main().catch((error) => {
  console.error(error?.message ?? String(error));
  process.exitCode = 1;
});
