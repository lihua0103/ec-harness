/** KNW-CONC-01 子进程：开库 → stderr READY → 等 stdin 关闭（门开）→ 连续追加 count 条审计事件 → stdout 一行 JSON。
 *  启动方式与适配器相同：cd packages/platform-knowledge && node node_modules/tsx/dist/cli.mjs <本文件> <库路径> <前缀> <条数> */

import { KnowledgeStore } from '../../../packages/platform-knowledge/src/store.ts';

const [dbPath, prefix, countText] = process.argv.slice(2);
const count = Number(countText);

/** 门：等父进程关闭 stdin（所有子进程同时收到 EOF）。 */
function waitGate(): Promise<void> {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
  });
}

async function main(): Promise<void> {
  if (!dbPath || !prefix || !Number.isFinite(count)) {
    process.stderr.write('usage: tsx knowledge-audit-race-worker.ts <dbPath> <prefix> <count>\n');
    process.exitCode = 1;
    return;
  }
  const store = new KnowledgeStore(dbPath);
  try {
    process.stderr.write('READY\n');
    await waitGate();
    for (let i = 0; i < count; i += 1) {
      store.event(`${prefix}-${i}`, 1, 'CONCURRENT_WRITE', { prefix, index: i });
    }
    process.stdout.write(`${JSON.stringify({ ok: true, count })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}

void main();
