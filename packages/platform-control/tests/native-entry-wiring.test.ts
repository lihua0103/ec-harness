/** F09：原生入口描述符与控制执行配置是两件事。hosted 没有企业身份/控制执行配置时在业务
 *  初始化前拒绝启动；入口标签必须显式声明，不得默认落本地 operator。旧的
 *  native-workbench-start.cjs 启动器已随 SQLite 退役移除（scripts/native-workbench-deploy.cjs
 *  注明保留为校验过的部署清单），依赖该启动器的三例拒绝用例随之摘除。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('F09: the control process refuses a hosted entry without enterprise identity, before opening the store', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-entry-hosted-refuse-'));
  try {
    const packageRoot = fileURLToPath(new URL('..', import.meta.url));
    const apiCli = join(packageRoot, 'src', 'api-cli.ts');
    const store = join(root, 'control.sqlite');
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.PLATFORM_WORKBENCH_DEPLOYMENT;
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx/esm', apiCli, '--entry', 'hosted', '--store', store, '--port', '3999'],
      { cwd: packageRoot, env, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /hosted 入口被拒绝/);
    assert.match(result.stderr, /enterprise 验证器/);
    assert.equal(existsSync(store), false, 'identity refusal happens before the store is created');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('F09: an unknown entry label is refused instead of defaulting to the local operator', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-entry-label-'));
  try {
    const packageRoot = fileURLToPath(new URL('..', import.meta.url));
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx/esm', join(packageRoot, 'src', 'api-cli.ts'), '--entry', 'internet', '--store', join(root, 'control.sqlite'), '--port', '3999'],
      { cwd: packageRoot, env: { ...process.env }, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /未知入口类型/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
