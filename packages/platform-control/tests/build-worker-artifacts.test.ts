/** 构建产物防回归：audit-integrity-pump.ts 用 new URL('./audit-integrity-worker.mjs', import.meta.url)
 *  定位 worker；src 下解析到 src/autonomy/，esbuild 打包后 import.meta.url 在 lib 入口，必须解析到
 *  lib/audit-integrity-worker.mjs。本用例静态核对 build.mjs 清单与 pump 引用同名，并在 lib 产物存在时
 *  真正拉起该 worker 验证可响应（不连库）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

const packageRoot = new URL('../', import.meta.url);
const pumpSource = readFileSync(new URL('src/autonomy/audit-integrity-pump.ts', packageRoot), 'utf8');
const buildSource = readFileSync(new URL('build.mjs', packageRoot), 'utf8');
const workerName = /new URL\('\.\/([^']+\.mjs)'/.exec(pumpSource)?.[1];

test('build.mjs 将 pump 引用的 worker 输出到 lib 根同名文件，产物存在且可启动响应', async () => {
  assert.ok(workerName !== undefined, 'pump 源码应声明 worker 相对 URL');
  const workerSource = new URL(`src/autonomy/${workerName}`, packageRoot);
  assert.ok(existsSync(workerSource), `worker 源码存在：src/autonomy/${workerName}`);
  assert.ok(
    buildSource.includes(`['src/autonomy/${workerName}', 'lib/${workerName}']`),
    `build.mjs 缺少产物映射 src/autonomy/${workerName} → lib/${workerName}`,
  );

  const libWorker = new URL(`lib/${workerName}`, packageRoot);
  assert.ok(existsSync(libWorker), `先运行 node build.mjs 生成 lib/${workerName}`);
  assert.ok(statSync(libWorker).size > 0, `lib/${workerName} 不得为空`);

  // 真正拉起构建产物：未知 op 必须收到 worker 错误回复，证明文件可加载、消息通道可用（不连库）。
  const worker = new Worker(libWorker, {
    workerData: { connectionString: 'postgresql://invalid.invalid/none', batchSize: 2 },
    execArgv: [],
  });
  try {
    const reply = await new Promise<{ id?: number; ok?: boolean; error?: { message?: string } }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('built worker did not reply in time')), 5000);
      worker.once('message', (message) => {
        clearTimeout(timer);
        resolve(message as { id?: number; ok?: boolean; error?: { message?: string } });
      });
      worker.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      worker.postMessage({ id: 1, op: 'unknown-op' });
    });
    assert.equal(reply.id, 1);
    assert.equal(reply.ok, false);
    assert.match(String(reply.error?.message), /unknown audit integrity worker op/);
  } finally {
    await worker.terminate();
  }
});
