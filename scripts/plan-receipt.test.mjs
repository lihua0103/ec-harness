// plan-receipt 自测：用 node:test 包装 scripts/plan-receipt.mjs 导出的同一组断言
// （--selftest 命令行入口跑的就是这组 SELF_TEST_CASES）。所有临时 root 与回执
// 都落在 os.tmpdir() 下并在用例内清理，不污染仓库 evidence/。
import test from 'node:test';
import assert from 'node:assert/strict';
import { SELF_TEST_CASES, runSelfTests } from './plan-receipt.mjs';

test('自测套件覆盖必需场景（PASS/FAIL/NOT_RUN/covers 校验/重复与 --replace/list）', () => {
  const names = SELF_TEST_CASES.map((item) => item.name).join('\n');
  for (const keyword of ['PASS', 'FAIL', 'NOT_RUN', 'covers', '--replace', 'list']) {
    assert.ok(names.includes(keyword), `自测套件应覆盖 ${keyword}`);
  }
  assert.ok(SELF_TEST_CASES.length >= 8, `自测用例数应不少于 8，实际 ${SELF_TEST_CASES.length}`);
});

for (const { name, fn } of SELF_TEST_CASES) {
  test(name, () => fn());
}

test('runSelfTests 汇总入口逐用例结果一致且全部通过', () => {
  const results = runSelfTests(() => {});
  assert.deepEqual(results.filter((item) => !item.ok), [], `失败用例：${JSON.stringify(results.filter((item) => !item.ok))}`);
  assert.equal(results.length, SELF_TEST_CASES.length);
});
