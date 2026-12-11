/** B0 合同 CTL-CONC-01 子进程：对给定库做一次 outboxClaim，把认领到的消息 id 以一行 JSON 打到 stdout。
 *  启动方式与适配器相同：在 packages/platform-control 包根用 tsx 运行。全部合成数据。 */
import { PlatformStore } from '../../../packages/platform-control/src/store.ts';

const [dbPath, owner] = process.argv.slice(2);
if (!dbPath || !owner) {
  console.error('usage: tsx control-outbox-claim.ts <dbPath> <owner>');
  process.exit(2);
}
const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** 4 进程同时建库会偶发撞上构造器里无 busy_timeout 的只读身份探测，短重试吸收这种瞬态。 */
async function openStore(): Promise<PlatformStore> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return new PlatformStore(dbPath);
    } catch (error) {
      lastError = error;
      await sleep(100);
    }
  }
  throw lastError;
}

async function main(): Promise<void> {
  const store = await openStore();
  try {
    const now = new Date().toISOString();
    const claimed = store.outboxClaim(owner, now, 8, 60_000);
    console.log(JSON.stringify({ owner, claimed: claimed.map((message) => message.messageId) }));
  } finally {
    store.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
