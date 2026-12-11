/** KNW-WR-01 子进程（乙）：开库 → READY → 门开 → 立即尝试 store.transaction 写事件并计量等待时长 → stdout 一行 JSON。
 *  乙在甲（父进程裸连接 BEGIN IMMEDIATE）持锁期间应被引擎文件锁阻塞，甲提交后写成功。 */

import { KnowledgeStore } from '../../../packages/platform-knowledge/src/store.ts';

const [dbPath] = process.argv.slice(2);

function waitGate(): Promise<void> {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
  });
}

async function main(): Promise<void> {
  if (!dbPath) {
    process.stderr.write('usage: tsx knowledge-writer-block-worker.ts <dbPath>\n');
    process.exitCode = 1;
    return;
  }
  const store = new KnowledgeStore(dbPath);
  try {
    process.stderr.write('READY\n');
    await waitGate();
    const startedAt = Date.now();
    let ok = true;
    let error: string | undefined;
    try {
      store.transaction(() => store.event('wr01.writer-b', 1, 'WRITER_B', { probe: 'blocked-writer' }));
    } catch (caught) {
      ok = false;
      error = caught instanceof Error ? caught.message : String(caught);
    }
    process.stdout.write(`${JSON.stringify({ ok, waitMs: Date.now() - startedAt, error })}\n`);
  } finally {
    store.close();
  }
}

void main();
