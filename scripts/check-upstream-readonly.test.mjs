// 上游只读判定的合成自测：不触碰真实 upstream 检出，全部使用构造的 git 观测结果。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeUpstreamState } from './lib/upstream-readonly.mjs';

test('干净检出且 HEAD 等于钉住提交：只读成立', () => {
  const verdict = judgeUpstreamState({ porcelainText: '', head: 'da0d9842537f4ce472691d53ad9467eaa5a0b0a8', pinnedCommit: 'da0d9842537f4ce472691d53ad9467eaa5a0b0a8' });
  assert.equal(verdict.clean, true);
  assert.deepEqual(verdict.problems, []);
});

test('porcelain 出现未跟踪 ?? 行：判为改动', () => {
  const verdict = judgeUpstreamState({ porcelainText: '?? scratch-notes.txt\n', head: 'a'.repeat(40), pinnedCommit: 'a'.repeat(40) });
  assert.equal(verdict.clean, false);
  assert.equal(verdict.problems.length, 1);
  assert.ok(verdict.problems[0].includes('?? scratch-notes.txt'), verdict.problems[0]);
});

test('porcelain 出现被跟踪文件修改 M 行：判为改动', () => {
  const verdict = judgeUpstreamState({ porcelainText: ' M src/harness.py\n', head: 'a'.repeat(40), pinnedCommit: 'a'.repeat(40) });
  assert.equal(verdict.clean, false);
  assert.ok(verdict.problems[0].includes('M src/harness.py'), verdict.problems[0]);
});

test('HEAD 与钉住提交不一致：判为偏移', () => {
  const verdict = judgeUpstreamState({ porcelainText: '', head: 'b'.repeat(40), pinnedCommit: 'a'.repeat(40) });
  assert.equal(verdict.clean, false);
  assert.ok(verdict.problems[0].includes('钉住提交'), verdict.problems[0]);
});

test('既脏又偏移：两个问题都列出', () => {
  const verdict = judgeUpstreamState({ porcelainText: '?? tmp.txt\n', head: 'b', pinnedCommit: 'a' });
  assert.equal(verdict.problems.length, 2);
});
