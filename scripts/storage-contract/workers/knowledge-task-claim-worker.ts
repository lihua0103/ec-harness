/** KNW-CONC-02 子进程（认领者）：开库 → READY → 门开 → validationTaskClaim（短租约）→ stdout 一行 JSON。
 *  两个认领者同时起跑，应恰一个拿到任务、另一个空手（互斥）。 */

import { KnowledgeStore } from '../../../packages/platform-knowledge/src/store.ts';

const [dbPath, executorId, leaseMsText] = process.argv.slice(2);
const leaseMs = Number(leaseMsText);

function waitGate(): Promise<void> {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
  });
}

async function main(): Promise<void> {
  if (!dbPath || !executorId || !Number.isFinite(leaseMs)) {
    process.stderr.write('usage: tsx knowledge-task-claim-worker.ts <dbPath> <executorId> <leaseMs>\n');
    process.exitCode = 1;
    return;
  }
  const store = new KnowledgeStore(dbPath);
  try {
    process.stderr.write('READY\n');
    await waitGate();
    const now = new Date().toISOString();
    const leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString();
    const task = store.validationTaskClaim(executorId, now, leaseExpiresAt);
    process.stdout.write(
      `${JSON.stringify({ claimed: task !== undefined, executorId, taskId: task?.taskId, executionEpoch: task?.executionEpoch })}\n`,
    );
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ claimed: false, executorId, error: error instanceof Error ? error.message : String(error) })}\n`);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}

void main();
