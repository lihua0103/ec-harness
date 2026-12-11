/** 发现项 → 工作台问题条目映射：id 以运行 id 为前缀保证跨运行唯一，tier 由 severity 映射且始终
 *  存在，summary 缺席时结果对象上不出现该键，顺序保持输入顺序。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { issuesOfRun } from '../src/api-data/issues.js';
import type { RunFinding } from '../src/service.js';

test('each finding maps to one issue keyed by run id and finding key', () => {
  const list = issuesOfRun({
    runId: 'run-1',
    workId: 'work-1',
    revision: 3,
    findings: [{ key: 'k-1', kind: 'clarification', severity: 'info', summary: '需要澄清', fields: { a: 1 } }],
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'run-1:k-1');
  assert.equal(list[0].runId, 'run-1');
  assert.equal(list[0].workId, 'work-1');
  assert.equal(list[0].revision, 0);
  assert.equal(list[0].category, 'clarification');
  assert.equal(list[0].tier, 'A3');
  assert.equal(list[0].summary, '需要澄清');
  assert.equal('assignee' in list[0], false);
  assert.equal('answers' in list[0], false);
});

test('a finding without severity and summary leaves summary absent, tier stays A3', () => {
  const list = issuesOfRun({
    runId: 'run-1',
    workId: 'work-1',
    revision: 1,
    findings: [{ key: 'k-1', kind: 'environment-failure' }],
  });
  assert.equal(list[0].tier, 'A3');
  assert.equal('summary' in list[0], false);
});

test('multiple findings keep their input order', () => {
  const findings: RunFinding[] = [
    { key: 'k-3', kind: 'business-review' },
    { key: 'k-1', kind: 'clarification' },
    { key: 'k-2', kind: 'environment-failure' },
  ];
  const list = issuesOfRun({ runId: 'run-9', workId: 'work-1', revision: 2, findings });
  assert.deepEqual(list.map((issue) => issue.id), ['run-9:k-3', 'run-9:k-1', 'run-9:k-2']);
});

test('an empty finding list maps to an empty list', () => {
  const list = issuesOfRun({ runId: 'run-1', workId: 'work-1', revision: 1, findings: [] });
  assert.equal(list.length, 0);
});
