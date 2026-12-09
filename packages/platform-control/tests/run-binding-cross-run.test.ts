/** H01-01：控制面文件回退的 runId 校验与缓存隔离（负例）。
 *
 *  合同（计划 §1/§3）：控制面 resolveRunBindingFile 带 expectedRunId 逐字校验；
 *  cordis resolveFromFile 按 runId 缓存——先热 A 文件缓存后请求 B（同 scope）→ undefined，
 *  绝不跨 Run 串用；A 文件 + B 请求 → undefined；缓存不得绕过 runId 校验。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveRunBindingFile } from '../src/knowledge-binding.js';

const bindingFile = (runId: string, pluginId = 'ec.dvp') => ({
  runId,
  context: { pluginId, projectId: 'SYN-P', orgId: 'SYN-O', region: 'CN' },
  snapshotDigest: 'a'.repeat(64),
  records: [{ knowledgeId: 'k1', revision: 1, contentDigest: 'b'.repeat(64) }],
});

test('H01-01：A 文件 + B 请求（expectedRunId 不符）→ undefined，不跨 Run 串用', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bind-cross-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'knowledge-binding.json');
  writeFileSync(file, JSON.stringify(bindingFile('run-A')));
  // 无 expectedRunId：合法解析（向后兼容）。
  assert.ok(resolveRunBindingFile(file), '无 expectedRunId 时正常解析');
  // A 文件 + B 请求 → undefined。
  assert.equal(resolveRunBindingFile(file, undefined, 'run-B'), undefined, 'runId 不符 → 拒绝');
  // A 文件 + A 请求 → 命中。
  assert.ok(resolveRunBindingFile(file, undefined, 'run-A'), 'runId 相符 → 命中');
});

test('H01-01：占位/不存在 runId → undefined（失败关闭）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bind-placeholder-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'knowledge-binding.json');
  writeFileSync(file, JSON.stringify(bindingFile('run-A')));
  assert.equal(resolveRunBindingFile(file, undefined, 'run-placeholder'), undefined);
  assert.equal(resolveRunBindingFile(join(dir, 'missing.json'), undefined, 'run-A'), undefined, '文件缺失 → 失败关闭');
});

test('H01-01：坏形状/缺字段 → undefined（结构化拒绝，零正文）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bind-shape-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'knowledge-binding.json');
  // 缺 snapshotDigest。
  writeFileSync(file, JSON.stringify({ runId: 'run-A', context: { pluginId: 'ec.dvp' }, records: [] }));
  assert.equal(resolveRunBindingFile(file, undefined, 'run-A'), undefined);
  // 坏 JSON。
  writeFileSync(file, '{not json');
  assert.equal(resolveRunBindingFile(file, undefined, 'run-A'), undefined);
  // records 非数组。
  writeFileSync(file, JSON.stringify({ runId: 'run-A', context: { pluginId: 'ec.dvp' }, snapshotDigest: 'a'.repeat(64), records: 'x' }));
  assert.equal(resolveRunBindingFile(file, undefined, 'run-A'), undefined);
});

// H01-01/REG-05：与知识包读取器共享同一组向量（fixtures/run-binding-vectors.json），
// 锁定「有效期/撤回后失败关闭」在控制面与执行端语义一致。
test('H01-01/REG-05：双解析器共享向量（expiresAt 过期/形状错误 → 拒绝；无有效期兼容）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bind-vectors-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vectors = JSON.parse(
    readFileSync(new URL('../../../fixtures/run-binding-vectors.json', import.meta.url), 'utf8'),
  ) as Array<{ id: string; file: Record<string, unknown>; expect: 'resolved' | 'rejected' }>;
  for (const vector of vectors) {
    const file = join(dir, `${vector.id}.json`);
    writeFileSync(file, JSON.stringify(vector.file));
    const resolved = resolveRunBindingFile(file, undefined, 'run-A');
    if (vector.expect === 'resolved') assert.ok(resolved, `${vector.id} 必须解析`);
    else assert.equal(resolved, undefined, `${vector.id} 必须失败关闭`);
  }
});