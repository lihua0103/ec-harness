/** STG-02（批次 B0）知识库 SQLite 存储合同适配器——入口只做接线。
 *  运行：cd packages/platform-knowledge && node node_modules/tsx/dist/cli.mjs <本文件绝对路径> <输出JSON绝对路径>
 *  流程：建总临时目录 → 按类别调探针（每条合同独立临时库）→ 按 contracts 清单排序补缺 → 写输出文件 → 清理。
 *  结果状态只有 PASS/GAP/ERROR；日志只走 stderr；探针看到什么报什么，不放宽判断。 */

import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTRACTS } from '../contracts/knowledge.mjs';
import type { ProbeResult } from './knowledge/support.ts';
import { runConstraintContracts } from './knowledge/constraints.ts';
import { runIdempotencyContracts } from './knowledge/idempotency.ts';
import { runOrderingContracts } from './knowledge/ordering.ts';
import { runRlsRegistryContract } from './knowledge/rls-registry.ts';
import { runTransactionContracts } from './knowledge/transactions.ts';
import { runConcurrencyContracts } from './knowledge/concurrency.ts';
import { runWriterContracts } from './knowledge/writers.ts';

async function collectResults(root: string): Promise<ProbeResult[]> {
  return [
    ...(await runConstraintContracts(root)),
    ...(await runIdempotencyContracts(root)),
    ...(await runTransactionContracts(root)),
    ...(await runOrderingContracts(root)),
    ...(await runConcurrencyContracts(root)),
    ...(await runWriterContracts(root)),
    ...(await runRlsRegistryContract(root)),
  ];
}

function missingResult(id: string): ProbeResult {
  return { id, status: 'ERROR', observed: '探针异常: 适配器没有产出该合同的探针结果', evidence: '类别运行函数未覆盖该合同' };
}

/** 原子落盘：先写同目录临时文件再改名，读侧不会读到半截 JSON。 */
function writeResults(outputPath: string, results: ProbeResult[]): void {
  const payload = `${JSON.stringify({ adapter: 'knowledge-sqlite', engine: 'sqlite', results }, null, 2)}\n`;
  const staged = `${outputPath}.staging-${process.pid}`;
  writeFileSync(staged, payload);
  try {
    renameSync(staged, outputPath);
  } catch {
    // 改名被占用时退回直接写：宁可少一层原子性，也不能让整轮合同因落盘方式失败。
    writeFileSync(outputPath, payload);
    rmSync(staged, { force: true });
  }
}

async function main(): Promise<void> {
  const outputPath = process.argv[2];
  if (!outputPath) {
    console.error('usage: node node_modules/tsx/dist/cli.mjs knowledge-sqlite.ts <output.json>');
    process.exitCode = 1;
    return;
  }
  const root = mkdtempSync(join(tmpdir(), 'dsh-stg02-knowledge-'));
  let collected: ProbeResult[];
  try {
    collected = await collectResults(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const byId = new Map(collected.map((result) => [result.id, result]));
  const results = CONTRACTS.map((contract) => {
    const found = byId.get(contract.id);
    if (found === undefined) {
      console.error(`[knowledge-sqlite] ${contract.id} 缺少探针结果`);
      return missingResult(contract.id);
    }
    console.error(`[knowledge-sqlite] ${contract.id} ${found.status} (${contract.category})`);
    return found;
  });
  writeResults(outputPath, results);
}

main().then(
  () => {
    // 缺输出路径时 main 只设了 exitCode：这里必须沿用，不能强制 0 把「没产出结果」伪装成成功。
    process.exit(process.exitCode ?? 0);
  },
  (error) => {
    console.error('[knowledge-sqlite] adapter crashed:', error);
    process.exit(1);
  },
);
