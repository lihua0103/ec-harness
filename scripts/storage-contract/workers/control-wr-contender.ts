/** B0 合同 CTL-WR-01 乙进程：测试代码，用裸连接探测引擎文件锁（不走业务表）。
 *  第一次 BEGIN IMMEDIATE 应被甲进程的写锁拒绝（busy_timeout 压到 300ms）；随后循环重试，
 *  甲提交后应能取得写事务并提交。过程以多行 JSON 打到 stdout。 */
import { DatabaseSync } from 'node:sqlite';

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('usage: tsx control-wr-contender.ts <dbPath>');
  process.exit(2);
}
// tsx 把无 package.json 的目录下的 .ts 按 CJS 转译，不能用顶层 await；全部收进 main()。
const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

async function main(): Promise<void> {
  const db = new DatabaseSync(dbPath, { allowExtension: false });
  db.exec('PRAGMA busy_timeout=300');
  // 第一次尝试：甲持锁期间必须被拒或阻塞（此处以 300ms 超时表现为拒绝）。
  let firstError = '';
  try {
    db.exec('BEGIN IMMEDIATE');
    console.log(JSON.stringify({ event: 'first', blocked: false }));
  } catch (error) {
    firstError = error instanceof Error ? error.message : String(error);
    console.log(JSON.stringify({ event: 'first', blocked: true, error: firstError.slice(0, 200) }));
  }
  // 循环重试：甲提交后应成功（20 秒兜底）。
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec('COMMIT');
      console.log(JSON.stringify({ event: 'acquired', firstError: firstError.slice(0, 200) }));
      db.close();
      process.exit(0);
    } catch {
      await sleep(50);
    }
  }
  console.log(JSON.stringify({ event: 'timeout', firstError: firstError.slice(0, 200) }));
  db.close();
  process.exit(1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
