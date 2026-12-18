/** STG-02（批次 B0）知识库 PostgreSQL 存储合同适配器——入口只做接线。
 *  运行：cd packages/platform-knowledge && node --import tsx <本文件绝对路径> <输出JSON绝对路径>
 *  流程：按类别跑探针（每条合同一个独立测试库 ecknwtest_<id>，跑完删除）→ 按 contracts 清单排序补缺 → 写输出文件。
 *  探针一律实例化真实 PgKnowledgeStore（packages/platform-knowledge/src/pg），不另建平行写路径。
 *  结果状态只有 PASS/GAP/ERROR；日志只走 stderr；探针看到什么报什么，不放宽判断。
 *  前置：正式隔离运行器或经核验的临时 Linux 合成集群，口令不进源码及命令行。 */

import { writeFileSync } from 'node:fs';
import { CONTRACTS } from '../contracts/knowledge.mjs';
import { checkLease, cleanupWorkers, engineeringOnly, runProbe, type ProbeResult } from './knowledge-pg/support.ts';
import { constraintProbes } from './knowledge-pg/constraints.ts';
import { idempotencyProbes } from './knowledge-pg/idempotency.ts';
import { transactionProbes } from './knowledge-pg/transactions.ts';
import { orderingProbes } from './knowledge-pg/ordering.ts';
import { concurrencyProbes } from './knowledge-pg/concurrency.ts';
import { rlsProbes, writerProbes } from './knowledge-pg/writers-rls.ts';

type Probe = [string, (db: string) => Promise<Omit<ProbeResult, 'id'>>];

/** 按类别顺序跑全部探针；每条合同独立建库、独立清理。 */
async function collectResults(probes: Probe[]): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  for (const [id, body] of probes) {
    const result = await runProbe(id, body);
    console.error(`[knowledge-pg] ${id} ${result.status}`);
    results.push(result);
  }
  return results;
}

function missingResult(id: string): ProbeResult {
  return { id, status: 'ERROR', observed: '探针异常: 适配器没有产出该合同的探针结果', evidence: '类别运行函数未覆盖该合同' };
}

async function main(): Promise<void> {
  const outputPath = process.argv[2];
  if (!outputPath) {
    console.error('usage: node --import tsx knowledge-pg.ts <output.json>');
    process.exitCode = 1;
    return;
  }
  const collected = await collectResults([
    ...constraintProbes,
    ...idempotencyProbes,
    ...transactionProbes,
    ...orderingProbes,
    ...concurrencyProbes,
    ...writerProbes,
    ...rlsProbes,
  ]);
  cleanupWorkers();
  if (engineeringOnly && (collected.length !== CONTRACTS.length || new Set(collected.map(row => row.id)).size !== CONTRACTS.length))
    throw new Error('工程知识库合同探针数量不符或重复');
  const byId = new Map(collected.map((result) => [result.id, result]));
  const results = CONTRACTS.map((contract: { id: string; category: string }) => {
    const found = byId.get(contract.id);
    if (found === undefined) {
      console.error(`[knowledge-pg] ${contract.id} 缺少探针结果`);
      return missingResult(contract.id);
    }
    return found;
  });
  checkLease();
  writeFileSync(outputPath, `${JSON.stringify({ adapter: 'knowledge-pg', engine: 'pg', results, ...(engineeringOnly ? { engineeringOnly } : {}) }, null, 2)}\n`, { flag: engineeringOnly ? 'wx' : 'w' });
}

main().then(
  () => {
    process.exit(0);
  },
  (error) => {
    cleanupWorkers();
    console.error('[knowledge-pg] adapter crashed:', error);
    process.exit(1);
  },
);
