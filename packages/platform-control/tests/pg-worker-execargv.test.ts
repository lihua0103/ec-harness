/** 回归：PG 同步桥 worker 不得继承父进程 execArgv。
 *  Web 进程以 `node --import tsx/esm ...` 启动，启动器 chdir 到仓库根（解析不到 tsx）；
 *  worker 若继承 execArgv 会在加载阶段因找不到 tsx 退出，同步等待只能耗尽调用超时。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

test('SyncBridge 创建 Worker 时显式传 execArgv: []，不继承父进程 execArgv', async (t: TestContext) => {
  const workerThreads = createRequire(import.meta.url)('node:worker_threads') as {
    Worker: (...args: unknown[]) => unknown;
  };
  const RealWorker = workerThreads.Worker as unknown as new (...args: unknown[]) => unknown;
  const captured: Array<Record<string, unknown> | undefined> = [];
  // tsx 加载器自身也会用 Worker（esbuild 服务），非同步桥 worker 一律交还真实 Worker。
  function FakeWorker(this: unknown, url: unknown, options?: Record<string, unknown>): unknown {
    if (typeof url === 'string' || url instanceof URL) {
      if (String(url).endsWith('pg-connection-worker.mjs')) {
        captured.push(options);
        const stub = new EventEmitter() as EventEmitter & { unref(): void; terminate(): Promise<number> };
        stub.unref = () => {};
        stub.terminate = () => Promise.resolve(0);
        return stub;
      }
    }
    return Reflect.construct(RealWorker, [url, options]);
  }
  t.mock.method(workerThreads, 'Worker', FakeWorker);
  // 内置模块的 ESM 具名绑定快照在首次加载时生成，重同步后目标模块才会拿到替换后的 Worker。
  syncBuiltinESMExports();
  const savedExecArgv = process.execArgv;
  process.execArgv = ['--import', 'tsx/esm'];
  try {
    assert.ok(process.execArgv.length > 0);
    const { SyncBridge } = await import('../src/pg/pg-sync-bridge.js');
    const bridge = new SyncBridge(new URL('../src/pg/pg-connection-worker.mjs', import.meta.url));
    try {
      assert.equal(captured.length, 1);
      assert.deepEqual(captured[0]?.execArgv, []);
    } finally {
      bridge.close();
    }
  } finally {
    process.execArgv = savedExecArgv;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('子进程带 --import tsx/esm 且 chdir 到仓库根后，PgConnection 仍能执行 select 1', async (t: TestContext) => {
  const { openFixtureSchemaUrl } = await import('./pg-fixture.js');
  const url = openFixtureSchemaUrl(t, 'execargv', { schemaFiles: [] });
  const dir = await mkdtemp(join(tmpdir(), 'pg-execargv-'));
  try {
    const script = join(dir, 'probe.mjs');
    const pgConnectionUrl = pathToFileURL(join(PACKAGE_ROOT, 'src', 'pg', 'pg-connection.ts')).href;
    await writeFile(script, [
      `import { PgConnection } from ${JSON.stringify(pgConnectionUrl)};`,
      `process.chdir(${JSON.stringify(REPO_ROOT)});`,
      'const conn = new PgConnection(process.env.PG_EXECARGV_URL);',
      'try {',
      "  const row = conn.prepare('select 1 as one').get();",
      '  process.stdout.write(String(row?.one));',
      '} finally {',
      '  conn.close();',
      '}',
      '',
    ].join('\n'));
    const result = await new Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }>(
      (resolvePromise, reject) => {
        // 父进程须先在能解析 tsx 的包目录启动（仓库根无 tsx，--import tsx/esm 会直接启动失败），
        // 再由脚本 chdir 到仓库根，复现启动器 process.chdir(projectRoot) 后的运行态。
        const child = spawn(process.execPath, ['--import', 'tsx/esm', script], {
          cwd: PACKAGE_ROOT,
          env: { ...process.env, PG_EXECARGV_URL: url, PG_BRIDGE_TIMEOUT_MS: '5000' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill();
        }, 30000);
        child.stdout.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on('close', (status) => {
          clearTimeout(timer);
          resolvePromise({ status, stdout, stderr, timedOut });
        });
      },
    );
    assert.equal(result.timedOut, false, 'child must exit within 30s');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
