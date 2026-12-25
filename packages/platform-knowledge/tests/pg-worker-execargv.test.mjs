/** 回归：知识包 PG 同步桥的 eval worker 不得继承父进程 execArgv（Web 进程带 --import tsx/esm）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';

test('PgWorkerBridge 创建 Worker 时显式传 execArgv: []', async (t) => {
  const workerThreads = createRequire(import.meta.url)('node:worker_threads');
  const RealWorker = workerThreads.Worker;
  const captured = [];
  // tsx 加载器自身也会用 Worker（esbuild 服务），非同步桥 worker 一律交还真实 Worker。
  function FakeWorker(url, options) {
    if (options && options.eval === true && typeof url === 'string' && url.includes('unknown pg bridge op')) {
      captured.push(options);
      throw new Error('fake-worker-stop');
    }
    return new RealWorker(url, options);
  }
  t.mock.method(workerThreads, 'Worker', FakeWorker);
  // 内置模块的 ESM 具名绑定快照在首次加载时生成，重同步后目标模块才会拿到替换后的 Worker。
  syncBuiltinESMExports();
  const savedExecArgv = process.execArgv;
  process.execArgv = ['--import', 'tsx/esm'];
  try {
    const { PgWorkerBridge } = await import('../src/pg/pg-knowledge-store.ts');
    assert.throws(
      () => new PgWorkerBridge('/nonexistent/pg', 'postgres://u:p@127.0.0.1:1/db'),
      /fake-worker-stop/,
    );
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0].execArgv, []);
  } finally {
    process.execArgv = savedExecArgv;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
