#!/usr/bin/env node
// ============================================================================
// scripts/edc-build-round.mjs — EDC-Build 生成轮自动驱动入口
// 为每个项目准备不含人工 ALS 的独立工作区，建工作并发起 edc.build 队形；评分侧
// 找最新草稿 xml 与人工 ALS 调 alsDiffRound 对照，写单项目与汇总摘要。
// 用法：node scripts/edc-build-round.mjs --round E1 [--dry-run] [--projects a,b] [--help]
// ============================================================================
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_POLL_INTERVAL_MS,
  EDC_TOPICS,
  USAGE,
  assertConsumerRunsCoverSelection,
  parseArgs,
  resolveAppVersion,
  resolveControlSource,
  selectProjects,
} from './lib/edc-build-round/args.mjs';
import { loadRegistry, projectDirectoryOf } from './lib/edc-build-round/resolve.mjs';
import { createClient } from './lib/edc-build-round/client.mjs';
import { readOperatorToken } from './lib/dvp-learning-round/token.mjs';
import { effectiveConcurrency, runPool } from './lib/dvp-learning-round/limits.mjs';
import { runProject } from './lib/edc-build-round/project.mjs';
import { mergeRoundSummary } from './lib/edc-build-round/summary.mjs';
import { scoringReceiptAuthorityEnabled } from './lib/delivery/authoritative-artifact.mjs';
import { terminalExitCode } from './lib/dvp-generation-round/terminal-state.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** A6/CR06：入口退出码——非 COMPLETE、PARTIAL/FAILED 或存在 failureCodes 时返回非零（不得静默成功）。 */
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
    : createClient({ controlBase, knowledgeBase: args.knowledge, token });
  const ctx = {
    root: ROOT,
    roundId: args.round,
    control: controlBase,
    appVersionOverride: args.appVersion,
    timeoutMin: args.timeoutMin,
    dryRun: args.dryRun,
    topics: EDC_TOPICS,
    client,
    consumerRuns: args.consumerRuns ?? null,
    token: token ?? null,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    log: (line) => console.log(line),
  };
  if (args.consumerRuns && !scoringReceiptAuthorityEnabled(process.env)) {
    console.log('[edc-build-round] SCORING_RECEIPT_AUTHORITY 未开启：关态仅诊断、不写正式评分（--consumer-runs 本轮忽略）');
  }

  if (args.dryRun) {
    for (const project of projects) await runProject({ ctx, project });
    return;
  }

  const concurrency = effectiveConcurrency(args.concurrency, projects.length);
  console.log(`[edc-build-round] round=${args.round} 项目=${projects.length} 并发=${concurrency}：`
    + projects.map((project) => `${project.dir}@${resolveAppVersion(args.appVersion, project)}`).join(', '));
  const summaries = await runPool(projects, concurrency, async (project) => {
    const summary = await runProject({ ctx, project });
    console.log(`[${project.dir}] status=${summary.status} workId=${summary.workId ?? '-'} `
      + `draft=${summary.draft?.produced ? 'yes' : 'no'} diffTotal=${summary.diffTotal ?? '-'} `
      + `failureCodes=${summary.failureCodes.join(',') || '-'}`);
    return summary;
  });
  const summaryPath = mergeRoundSummary({ root: ROOT, roundId: args.round, summaries });
  console.log(`[edc-build-round] 汇总写入 ${summaryPath}`);
  const exitCode = exitCodeOfSummaries(summaries);
  if (exitCode !== 0) {
    console.error(`[edc-build-round] 存在非 COMPLETE/失败项目，退出码=${exitCode}`);
    process.exitCode = exitCode;
  }
}

main().catch((error) => {
  console.error(error?.message ?? String(error));
  process.exitCode = 1;
});
