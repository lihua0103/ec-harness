/** B0 合同 CTL-WR-01 甲进程：测试代码，用裸连接执行 BEGIN IMMEDIATE 持有引擎写锁（不走业务表），
 *  锁好后在 stdout 打一行 JSON，等 stdin 收到 {"cmd":"release"} 再提交并退出。
 *  启动方式与适配器相同：在 packages/platform-control 包根用 tsx 运行。 */
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('usage: tsx control-wr-holder.ts <dbPath>');
  process.exit(2);
}
const db = new DatabaseSync(dbPath, { allowExtension: false });
// 安全兜底：父进程失联时 30 秒后自动提交退出，避免把探测卡死。
const watchdog = setTimeout(() => {
  try { db.exec('COMMIT'); } catch { /* already closed */ }
  process.exit(3);
}, 30_000);
db.exec('BEGIN IMMEDIATE');
console.log(JSON.stringify({ event: 'locked' }));
createInterface({ input: process.stdin }).on('line', (line) => {
  let command: unknown;
  try { command = JSON.parse(line); } catch { return; }
  if ((command as { cmd?: string } | null)?.cmd !== 'release') return;
  clearTimeout(watchdog);
  try { db.exec('COMMIT'); } finally { db.close(); }
  console.log(JSON.stringify({ event: 'released' }));
  process.exit(0);
});
