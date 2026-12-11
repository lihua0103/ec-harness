// 备份恢复演练脚本的自测：只跑合成演练（临时目录、合成库），断言恢复代次栅栏一步存在、
// 六条断言全部出现且落在第 09 步之后、第 10 步之前。不读真实项目目录，不碰生产库。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SCRIPT = path.join(__dirname, 'drill-backup-restore.cjs');
const FENCE_STEP_PREFIXES = ['09b-a', '09b-b', '09b-c', '09b-d', '09b-e', '09b-f'];

test('演练脚本含恢复代次栅栏一步，且六条断言全绿并位于第 09 与第 10 步之间', () => {
  const result = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', windowsHide: true, timeout: 300_000 });
  assert.equal(result.status, 0, `演练退出码应为 0，实际 ${result.status}\n${result.stdout}\n${result.stderr}`);
  const output = result.stdout;
  const fenceLines = output.split('\n').filter((line) => /\[D27\] 09b-/.test(line));
  assert.equal(fenceLines.length, FENCE_STEP_PREFIXES.length, `09b 步骤数应为 ${FENCE_STEP_PREFIXES.length}`);
  for (const prefix of FENCE_STEP_PREFIXES) {
    const line = fenceLines.find((candidate) => candidate.includes(prefix));
    assert.ok(line, `缺少 ${prefix} 一步`);
    assert.ok(line.includes('✔'), `${prefix} 应为 PASS：${line}`);
  }
  // 顺序：栅栏一步在数据核对（09）之后、死信重放授权（10）之前。
  const indexOf = (needle) => output.indexOf(needle);
  assert.ok(indexOf('[D27] 09 恢复库数据行') < indexOf('[D27] 09b-a'), '09b 应在第 09 步之后');
  assert.ok(indexOf('[D27] 09b-f') < indexOf('[D27] 10 死信重放授权'), '09b 应在第 10 步之前');
  // 三条 R10 结论各自的证据行都在场。
  assert.ok(/09b-b[^\n]*"state":"REVOKED"/.test(output), '09b-b 应记录许可转 REVOKED');
  assert.ok(/09b-c[^\n]*"verdict":"RECONCILE_ONLY"/.test(output), '09b-c 应记录 RECONCILE_ONLY');
  assert.ok(/09b-d[^\n]*"code":"RECOVERY_EPOCH_REGRESSED"/.test(output), '09b-d 应记录代次倒退拒绝');
});
