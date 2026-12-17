#!/usr/bin/env node
// ENT-02/ENT-06 权威切换演练入口：本机真实 PG + 真实子进程（真杀进程、真冻结、真计时）。
// 为 ENT-02（切换时长、无双写、回执无重复）与 ENT-06（只报观测值）取证：
// evidenceLevel=LOCAL_REAL_PROCESSES_REAL_PG，阈值未批准，verdict 由 checks 推导。
// 临时库 ent0206_<8位hex> 演练结束即删；连接串只经环境变量传给子进程。
// 用法：node scripts/ent-02-06-failover-timing-drill.mjs [--out <json>] [--selftest]
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import { OwnedDirError, prepareOwnedDir } from './lib/owned-dir.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const opt = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : undefined;
};
const selftest = process.argv.includes('--selftest');
const outPath = opt('--out')
  ? resolve(process.cwd(), opt('--out'))
  : join(REPO, 'evidence', 's6', 'ent-02-06-failover-timing-20261213.json');
// selftest 用短租约快速跑通（1 轮 owner-crash）；默认用产品默认租约 30s/10s（3 轮 owner-crash）。
const ttlMs = selftest ? 2000 : 30_000;
const heartbeatMs = selftest ? 500 : 10_000;
const ownerCrashRounds = selftest ? 1 : 3;
// 日志目录由 --out 文件名派生（去掉 .json）：selftest 与默认运行各用各的目录，互不覆盖。
const LOG_DIR = outPath.replace(/\.json$/, '');
// 守卫要求 --out 指向 .json 文件：否则 replace 不生效、LOG_DIR === outPath，会拿输出文件当目录。
if (LOG_DIR === outPath) {
  console.error('--out 必须以 .json 结尾');
  process.exit(2);
}
const AT = '2026-12-13';

const scratch = await import(pathToFileURL(join(REPO, 'scripts', 'ent-02-06-drill-scratch-db.mjs')).href);
const scenariosModule = await import(pathToFileURL(join(REPO, 'scripts', 'ent-02-06-drill-scenarios.mjs')).href);
const report = await import(pathToFileURL(join(REPO, 'scripts', 'ent-02-06-drill-report.mjs')).href);

let db = null;
try {
  // 只清空本次运行自己的日志目录：重跑不残留上一轮的 NDJSON（子进程日志是 append 语义，残留会污染判定），
  // 别的运行（selftest/默认）留下的目录一律不动；守卫见 scripts/lib/owned-dir.mjs，无标记/他人目录直接拒绝。
  try {
    prepareOwnedDir(LOG_DIR, { owner: 'scripts/ent-02-06-failover-timing-drill.mjs' });
  } catch (error) {
    if (error instanceof OwnedDirError) {
      console.error(error.message);
      process.exit(2);
    }
    throw error;
  }
  const created = scratch.createScratchDb();
  db = created.db;
  const pgVersion = scratch.adminQuery('postgres', 'SELECT version() AS v')[0].v;
  const scenarios = await scenariosModule.runScenarios({
    db, dbUrl: created.dbUrl, logDir: LOG_DIR, logPrefix: selftest ? 'selftest-' : '',
    ttlMs, heartbeatMs, ownerCrashRounds,
  });
  const evidence = report.buildEvidence({
    at: AT,
    environment: {
      os: `${os.platform()} ${os.release()}`,
      hostname: os.hostname(),
      node: process.version,
      postgres: pgVersion,
      lease: { ttlMs, heartbeatMs },
      selftest,
    },
    scenarios,
  });
  mkdirSync(resolve(dirname(outPath)), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
  for (const scenario of scenarios) {
    console.log(`${scenario.name}: ${JSON.stringify(scenario.observations)}`);
  }
  console.log(`verdict=${evidence.verdict} out=${outPath}`);
  process.exitCode = evidence.verdict === 'PASS' ? 0 : 1;
} finally {
  // 收尾两件事：停掉任何还活着的子进程；删临时库并核查无残留。
  await scenariosModule.stopAllNodes();
  scratch.dropScratchDb(db);
  const leftover = scratch.adminQuery('postgres', "SELECT datname FROM pg_database WHERE datname LIKE 'ent0206_%'");
  console.log(`leftoverScratchDbs=${leftover.length}`);
}
