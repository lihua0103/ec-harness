/** F09：原生入口描述符与控制执行配置是两件事。启动器必须显式传递控制配置，不能靠继承的
 *  环境变量；workspace 声明必须接线（与控制配置的 worker.workspace 对齐），hosted 没有控制
 *  配置时在业务初始化前拒绝启动。这里只锁定拒绝路径——成功路径会真的拉起控制服务。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const starter = fileURLToPath(new URL('../../../scripts/native-workbench-start.cjs', import.meta.url));

const runStarter = async (root: string, descriptor: Record<string, unknown>, extra: string[] = []) => {
  const file = join(root, 'native-workbench.deployment.json');
  await writeFile(file, JSON.stringify(descriptor));
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PLATFORM_WORKBENCH_DEPLOYMENT;
  delete env.NATIVE_WORKBENCH_DEPLOYMENT;
  return spawnSync(process.execPath, [starter, '--deployment', file, ...extra], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
};

test('F09: hosted refuses to start without an explicit control execution config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-entry-hosted-'));
  try {
    const result = await runStarter(root, { mode: 'hosted', port: 3999 }, ['--role', 'control']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /hosted deployment must name the control execution config/);
    assert.match(result.stderr, /does not configure identity or execution/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('F09: a declared workspace that disagrees with the control config is refused, not ignored', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-entry-workspace-'));
  try {
    const home = join(root, 'home');
    const declared = join(root, 'workspace-declared');
    const configured = join(root, 'workspace-configured');
    await mkdir(home, { recursive: true });
    await mkdir(declared, { recursive: true });
    await mkdir(configured, { recursive: true });
    const control = join(root, 'control.deployment.json');
    await writeFile(control, JSON.stringify({ config: { worker: { workspace: configured } } }));
    const result = await runStarter(
      root,
      { mode: 'local', home, workspace: declared, port: 3999 },
      ['--control-deployment', control],
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /disagrees with the control config worker\.workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('F09: a workspace that does not exist is refused instead of being accepted as a label', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-entry-missing-'));
  try {
    const home = join(root, 'home');
    await mkdir(home, { recursive: true });
    const result = await runStarter(root, {
      mode: 'local',
      home,
      workspace: join(root, 'no-such-workspace'),
      port: 3999,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /workspace must be an existing absolute directory/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
