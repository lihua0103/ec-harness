/** KNW-CONC-03 子进程（发布者）：开库 → READY → 门开 → 事务内以 expectedVersion=1 切换指针 → stdout 一行 JSON。
 *  两个发布者同 expectedVersion 同时起跑，应恰一个成功、另一个 RELEASE_VERSION_STALE。 */

import { KnowledgeStore } from '../../../packages/platform-knowledge/src/store.ts';

const [dbPath, releaseId] = process.argv.slice(2);
const TENANT = { orgId: 'acme', region: 'eu' };
const MANIFEST_DIGEST = 'f'.repeat(64);

function waitGate(): Promise<void> {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
  });
}

async function main(): Promise<void> {
  if (!dbPath || !releaseId) {
    process.stderr.write('usage: tsx knowledge-release-cas-worker.ts <dbPath> <releaseId>\n');
    process.exitCode = 1;
    return;
  }
  const store = new KnowledgeStore(dbPath);
  try {
    process.stderr.write('READY\n');
    await waitGate();
    const pointer = store.transaction(() => store.releasePointerSwitch('demo', TENANT, releaseId, MANIFEST_DIGEST, 1));
    process.stdout.write(`${JSON.stringify({ ok: true, version: pointer.version, releaseId })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, releaseId, error: error instanceof Error ? error.message : String(error) })}\n`);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}

void main();
