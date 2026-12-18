/** STG-02 B2 控制面 PostgreSQL 存储合同适配器（入口只做接线）。
 *
 *  运行方式：在 packages/platform-control 包根执行
 *    node --import tsx <本文件绝对路径> <输出文件绝对路径>
 *  结果 JSON 写到 argv[2]，日志只走 stderr；每条合同一个独立测试库 ecctlx_*，跑完统一 DROP。
 *  另支持子进程模式：`<本文件> --pg-worker <kind> <库名> [args...]`，结果打一行 JSON 到 stdout
 *  （并发类合同的子进程复用本入口，见 control-pg/support.ts 的 runWorkerMode）。
 *  正式入口只接受隔离运行器。Linux 工程入口另验专有临时进程与租约，绝不输出正式回执。
 */
import { writeFileSync } from 'node:fs';
import { engineeringOnly } from './control-pg/pg-fixture.ts';
import { runBaseline } from './control-pg/baseline.ts';
import { runConcurrency } from './control-pg/concurrency.ts';
import { runConstraints } from './control-pg/constraints.ts';
import { runIdempotency } from './control-pg/idempotency.ts';
import { runOrdering } from './control-pg/ordering.ts';
import { runRlsRegistry } from './control-pg/rls-registry.ts';
import { runSchema } from './control-pg/schema.ts';
import { dropTestDbs, runWorkerMode, type ContractResult } from './control-pg/support.ts';
import { runTransactions } from './control-pg/transactions.ts';
import { runWriters } from './control-pg/writers.ts';

/** 子进程模式：只跑一个 kind 的探针动作，打完一行 JSON 即退出。 */
if (process.argv[2] === '--pg-worker') {
  try {
    runWorkerMode(String(process.argv[3] ?? ''), process.argv.slice(4, engineeringOnly ? -1 : undefined));
    process.exit(0);
  } catch (error) {
    console.error(`storage-contract control-pg worker 失败: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

const outPath = process.argv[2];
if (!outPath) {
  console.error('usage: tsx control-pg.ts <输出文件绝对路径>');
  process.exit(2);
}

/** 按合同清单顺序跑完十个类别（并发、单一写者与基线含异步探针）。 */
const runAllCategories = async (): Promise<ContractResult[]> => [
  ...runConstraints(),
  ...runSchema(),
  ...runIdempotency(),
  ...runTransactions(),
  ...runOrdering(),
  ...await Promise.all(runConcurrency()),
  ...await Promise.all(runWriters()),
  ...await runBaseline(),
  ...await runRlsRegistry(),
];

runAllCategories()
  .then((results) => {
    const tally = (status: string): number => results.filter((result) => result.status === status).length;
    writeFileSync(outPath, `${JSON.stringify({ adapter: 'control-pg', engine: 'pg', results, ...(engineeringOnly ? { engineeringOnly } : {}) }, null, 2)}\n`, { flag: engineeringOnly ? 'wx' : 'w' });
    console.error(
      `storage-contract control-pg: ${results.length} contracts, PASS=${tally('PASS')} GAP=${tally('GAP')} ERROR=${tally('ERROR')}`,
    );
  })
  .catch((error: unknown) => {
    console.error(`storage-contract control-pg 适配器崩溃: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exitCode = 1;
  })
  .finally(() => {
    // 无论成败都清理本次进程建过的测试库与模板库。
    try { dropTestDbs(); } catch (error) {
      console.error(`storage-contract control-pg 测试库清理失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    process.exit(process.exitCode ?? 0);
  });
