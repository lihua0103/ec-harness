/** STG-02 B0 控制面 SQLite 存储合同适配器（入口只做接线）。
 *
 *  运行方式（与包内测试一致）：在 packages/platform-control 包根执行
 *    node node_modules/tsx/dist/cli.mjs <本文件绝对路径> <输出文件绝对路径>
 *  职责拆分：adapters/control/ 下按类别各一个文件（support.ts 提供临时库、只读核对、
 *  子进程启动等共享辅助），workers/control-*.ts 是多进程用例的子进程脚本。
 *  每条合同一个独立临时库，只写合成数据；结果 JSON 写到 argv[2]，日志只走 stderr。
 */
import { writeFileSync } from 'node:fs';
import { runBaseline } from './control/baseline.ts';
import { runConcurrency } from './control/concurrency.ts';
import { runConstraints } from './control/constraints.ts';
import { runIdempotency } from './control/idempotency.ts';
import { runOrdering } from './control/ordering.ts';
import { runRlsRegistry } from './control/rls-registry.ts';
import { runSchema } from './control/schema.ts';
import type { ContractResult } from './control/support.ts';
import { runTransactions } from './control/transactions.ts';
import { runWriters } from './control/writers.ts';

const outPath = process.argv[2];
if (!outPath) {
  console.error('usage: tsx control-sqlite.ts <输出文件绝对路径>');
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
    writeFileSync(outPath, `${JSON.stringify({ adapter: 'control-sqlite', engine: 'sqlite', results }, null, 2)}\n`);
    console.error(
      `storage-contract control-sqlite: ${results.length} contracts, PASS=${tally('PASS')} GAP=${tally('GAP')} ERROR=${tally('ERROR')}`,
    );
    process.exit(0);
  })
  .catch((error: unknown) => {
    console.error(`storage-contract control-sqlite 适配器崩溃: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exit(1);
  });
