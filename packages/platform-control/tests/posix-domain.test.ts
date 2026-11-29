// C4：POSIX process-group 执行域。Windows 宿主上显式 SKIP（不假装验证）；
// POSIX 宿主上验证：detached 会话首进程 → 整组终止 → ESRCH 证明 drained。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PosixProcessGroupSupervisor } from '../src/execution-domain.js';

const skipReason = process.platform === 'win32'
  ? 'POSIX process-group domain requires a POSIX host; Windows gate declares SKIP, never a fake PASS'
  : false;

test('POSIX process-group domain: teardown drains the whole group', { skip: skipReason }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'posix-domain-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const supervisor = new PosixProcessGroupSupervisor();
  const launch = await supervisor.launch(
    process.execPath,
    ['-e', 'setTimeout(()=>{},60000)'],
    { cwd: root, env: process.env },
  );
  assert.ok(launch.pid > 0);
  // 组还活着：liveness 检查不应报告 drained。
  const alive = await launch.proof();
  assert.equal(alive.drained, false, '活进程组不能谎报 drained');
  launch.terminate();
  const proof = await launch.proof();
  assert.equal(proof.drained, true, '终止 + ESRCH 是 OS 级停止证明');
  assert.equal(proof.activeProcesses, 0);
  launch.child.kill('SIGKILL');
});