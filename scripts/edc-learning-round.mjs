#!/usr/bin/env node
// ============================================================================
// scripts/edc-learning-round.mjs — EDC-Build 学习轮自动驱动入口
// 按项目登记人工 ALS 基线、把生成轮草稿复制进工作区，建工作并发起 edc.distill 队形；
// 等队形终态后读 QC 角色判断，只对 endorse 的 [ENDORSE] 候选走 operator 验收激活，
// 写单项目与汇总摘要。入口只接线，逻辑在 scripts/lib/edc-learning-round/。
// 用法：node scripts/edc-learning-round.mjs --round E1 [--build-round E1] [--dry-run] [--help]
// ============================================================================
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_POLL_INTERVAL_MS,
  EDC_TOPICS,
  USAGE,
  parseArgs,
  resolveAppVersion,
  selectProjects,
} from './lib/edc-learning-round/args.mjs';
import { loadRegistry, projectDirectoryOf } from './lib/edc-learning-round/resolve.mjs';
import { readOperatorToken } from './lib/dvp-learning-round/token.mjs';
import { effectiveConcurrency, runPool } from './lib/dvp-learning-round/limits.mjs';
import { createClient } from './lib/edc-learning-round/client.mjs';
import { runProject } from './lib/edc-learning-round/project.mjs';
import { mergeRoundSummary } from './lib/edc-learning-round/summary.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** EL-02 入口退出码（与 DVP 对齐）：FAILED→2，PARTIAL/存在 failureCodes→4；全部 SUCCEEDED 才为 0。 */
export function exitCodeOfSummaries(summaries) {
  let code = 0;
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    if (!summary || typeof summary !== 'object') {
      code = Math.max(code, 2);
      continue;
    }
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
  const registryPath = resolve(ROOT, args.registry);
  const registryData = loadRegistry(registryPath);
  const selected = selectProjects(registryData, { projects: args.projects, limit: args.limit });
  const projects = selected.map((entry) => ({
    ...entry,
    projectDir: projectDirectoryOf(registryPath, entry.dir),
  }));
  const token = args.dryRun ? null : readOperatorToken(args.tokenEnv);
  const client = args.dryRun
    ? null
    : createClient({ controlBase: args.control, knowledgeBase: args.knowledge, token });
  const ctx = {
    root: ROOT,
    roundId: args.round,
    buildRound: args.buildRound,
    appVersionOverride: args.appVersion,
    timeoutMin: args.timeoutMin,
    dryRun: args.dryRun,
    topics: EDC_TOPICS,
    client,
    token: token ?? null,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    log: (line) => console.log(line),
  };

  if (args.dryRun) {
    for (const project of projects) await runProject({ ctx, project });
    return;
  }

  const concurrency = effectiveConcurrency(args.concurrency, projects.length);
  console.log(`[edc-learning-round] round=${args.round} buildRound=${args.buildRound} 项目=${projects.length} 并发=${concurrency}：`
    + projects.map((project) => `${project.dir}@${resolveAppVersion(args.appVersion, project)}`).join(', '));
  const summaries = await runPool(projects, concurrency, async (project) => {
    const summary = await runProject({ ctx, project });
    console.log(`[${project.dir}] status=${summary.status} workId=${summary.workId ?? '-'} `
      + `reviewRunId=${summary.reviewRunId ?? '-'} failureCodes=${summary.failureCodes.join(',') || '-'}`);
    return summary;
  });
  const summaryPath = mergeRoundSummary({ root: ROOT, roundId: args.round, summaries });
  console.log(`[edc-learning-round] 汇总写入 ${summaryPath}`);
  const exitCode = exitCodeOfSummaries(summaries);
  if (exitCode !== 0) {
    console.error(`[edc-learning-round] 存在失败/未完成项目，退出码=${exitCode}`);
    process.exitCode = exitCode;
  }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  });
}
