// ISO-02 容器运行时探测超时可配置：EC_CLINICAL_CONTAINER_EXEC_TIMEOUT_MS ≥1000 才生效，
// 缺省、非数字、<1000 一律回落 5000。用真实子进程（node -e 定时输出）验证掐断时机，
// 不依赖本机容器运行时；模块的 run 注入口子会整体替换默认 runner（含超时逻辑），
// 因此这里直接测 defaultContainerRuntimeRunner 本身。用例结束恢复环境变量。
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultContainerRuntimeRunner } from '../src/isolation/container-runtime.js';

const ENV = 'EC_CLINICAL_CONTAINER_EXEC_TIMEOUT_MS';

/** 真实子进程：静默 sleep 指定毫秒后输出 ok；被掐断则返回 undefined，由 runner 返回值体现。 */
function slowCommand(ms: number): { file: string; args: string[] } {
  return {
    file: process.execPath,
    args: ['-e', `setTimeout(()=>{console.log('ok')},${String(ms)})`],
  };
}

test('设 1000：耗时 2 秒的命令在约 1 秒被掐断，返回 undefined', () => {
  process.env[ENV] = '1000';
  const started = Date.now();
  try {
    const { file, args } = slowCommand(2000);
    const output = defaultContainerRuntimeRunner(file, args);
    assert.equal(output, undefined, '1000ms 超时应掐断 2 秒的命令');
    assert.ok(Date.now() - started < 4500, `应在约 1 秒掐断，实际 ${String(Date.now() - started)}ms`);
  } finally {
    delete process.env[ENV];
  }
});

test('不设环境变量：默认超时不掐 2 秒的命令（说明缺省不是 1000）', () => {
  delete process.env[ENV];
  const started = Date.now();
  const { file, args } = slowCommand(2000);
  const output = defaultContainerRuntimeRunner(file, args);
  assert.equal(output?.trim(), 'ok', '缺省超时下 2 秒命令应正常完成');
  assert.ok(Date.now() - started >= 2000, `命令应真的跑了约 2 秒，实际 ${String(Date.now() - started)}ms`);
});

test('不设环境变量：默认 5000 掐断耗时 5.5 秒的命令', () => {
  delete process.env[ENV];
  const started = Date.now();
  const { file, args } = slowCommand(5500);
  const output = defaultContainerRuntimeRunner(file, args);
  assert.equal(output, undefined, '缺省 5000ms 应掐断 5.5 秒的命令');
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 5000, `应到 5 秒才掐断，实际 ${String(elapsed)}ms`);
});
