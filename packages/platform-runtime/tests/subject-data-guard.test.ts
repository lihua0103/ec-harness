import test from 'node:test';
import assert from 'node:assert/strict';
import { detectSubjectLevelData } from '../src/failure/subject-data-guard.js';
import type { SubjectDataGuardResult } from '../src/failure/subject-data-guard.js';

const expectQuarantined = (text: string, excerpts: readonly string[]): SubjectDataGuardResult => {
  const result = detectSubjectLevelData(text);
  assert.equal(result.clean, false, `期望命中，实际未命中：${text}`);
  if (result.clean) {
    assert.fail('探测结果应为命中');
  }
  const disposition = result.disposition;
  assert.equal(disposition.stopStep, true);
  assert.equal(disposition.alertTo, 'data-protection-owner');
  assert.equal(disposition.autonomyLevel, 'A0');
  assert.equal(disposition.audit, true);
  assert.equal(disposition.writeToArtifact, false);
  assert.equal(disposition.writeToKnowledge, false);
  assert.equal(disposition.quarantinedRanges.length, excerpts.length);
  excerpts.forEach((excerpt, index) => {
    const range = disposition.quarantinedRanges[index];
    assert.equal(text.slice(range.start, range.end), excerpt);
  });
  return result;
};

test('FAL-11 中心号-受试者号被拦下：停步、隔离、告警数据保护负责人（A0）、不写产物与知识', () => {
  const text = '随访记录：受试者 08-113 于本周完成第 2 次访视。';
  expectQuarantined(text, ['08-113']);
});

test('FAL-11 字母前缀编号被拦下：处置字段齐全且告警审计各一条', () => {
  const text = '样本标签 SUBJ-1042 已登记，另见编号 A20481 的合成示例。';
  expectQuarantined(text, ['SUBJ-1042', 'A20481']);
});

test('FAL-11 日期加特征组合被拦下：隔离片段不落产物与知识', () => {
  const text = '2024-03-01：受试者 42岁，男，完成访视。';
  const result = detectSubjectLevelData(text);
  assert.equal(result.clean, false);
  if (result.clean) {
    assert.fail('日期加特征组合应命中');
  }
  const range = result.disposition.quarantinedRanges[0];
  const quarantined = text.slice(range.start, range.end);
  assert.ok(quarantined.startsWith('2024-03-01'), `隔离片段应从日期开始，实际 ${quarantined}`);
  assert.ok(quarantined.includes('42岁'), '隔离片段应覆盖年龄特征');
  assert.ok(quarantined.includes('男'), '隔离片段应覆盖性别特征');
});

test('FAL-11 无受试者级形态的文本放行：clean 为 true，无处置对象', () => {
  const clean = detectSubjectLevelData('数据锁定于 3 月完成，进度正常，无需告警。');
  assert.deepEqual(clean, { clean: true });
  const datedOnly = detectSubjectLevelData('2024-03-01 完成数据锁定，进度正常。');
  assert.deepEqual(datedOnly, { clean: true });
  assert.equal('disposition' in datedOnly, false);
});
