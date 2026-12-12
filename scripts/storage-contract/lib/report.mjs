/** 输出：合同表打印、汇总行、--out 结果 JSON、--update-reference 参考文件写入。 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OBSERVED_LIMIT = 100;

/** 打印一个适配器的合同表（id、类别、状态、observed 截断到 100 字符）。 */
export function printAdapterTable(name, rows) {
  console.log(`== storage-contract ${name} ==`);
  for (const row of rows) {
    const observed = row.observed.length > OBSERVED_LIMIT ? `${row.observed.slice(0, OBSERVED_LIMIT - 1)}…` : row.observed;
    const note = row.note ? ` [${row.note}]` : '';
    console.log(`${row.id}  ${row.category}  ${row.status}  ${observed}${note}`);
  }
}

/** 统计四态数量。 */
export function summarizeCounts(rows) {
  const counts = { PASS: 0, GAP: 0, NOT_RUN: 0, FAIL: 0 };
  for (const row of rows) {
    if (row.status in counts) counts[row.status] += 1;
  }
  return counts;
}

/** 打印一个适配器的汇总行。 */
export function printSummary(name, counts) {
  console.log(`storage-contract ${name}: PASS=${counts.PASS} GAP=${counts.GAP} NOT_RUN=${counts.NOT_RUN} FAIL=${counts.FAIL}`);
}

/**
 * 写 --out 汇总 JSON（dsh.storage-contract-results/1）并返回文件路径。
 * payload 由入口组装；这里只负责落盘。
 */
export function writeResultsFile(outPath, payload) {
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
  return outPath;
}

/**
 * 为跑过的 SQLite 适配器写参考结果文件（dsh.storage-contract-reference/1）。
 * 只收 PASS/GAP 两种实测终态；ERROR/NOT_RUN 不入参考（跑不出结论的合同不该被冻结）。
 */
export function writeReferenceFile(referenceDir, name, rawRows, gitInfo) {
  const results = {};
  for (const row of rawRows) {
    if (row.status === 'PASS' || row.status === 'GAP') results[row.id] = row.status;
  }
  const payload = {
    schema: 'dsh.storage-contract-reference/1',
    adapter: name,
    capturedAt: new Date().toISOString(),
    capturedWith: { head: gitInfo.head, upstreamHead: gitInfo.upstreamHead },
    results,
  };
  mkdirSync(referenceDir, { recursive: true });
  const file = join(referenceDir, `${name}.json`);
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
  return file;
}

/**
 * 取主仓库与 upstream 基线仓库的 HEAD；git 不可用或目录缺失时对应项为 null（不阻塞出参考）。
 */
export function collectGitInfo(repoRoot) {
  return {
    head: gitRevParse(repoRoot, []),
    upstreamHead: gitRevParse(repoRoot, ['-C', 'upstream/deepseek-harness-git']),
  };
}

/** git rev-parse HEAD，统一带 -c core.quotepath=off；失败返回 null。 */
function gitRevParse(repoRoot, extraArgs) {
  const spawned = spawnSync('git', ['-c', 'core.quotepath=off', ...extraArgs, 'rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return spawned.status === 0 ? String(spawned.stdout).trim() : null;
}
