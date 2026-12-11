import test from 'node:test';
import assert from 'node:assert/strict';
import { ReadinessCounts, ReadyCondition, assessReadiness } from '../src/delivery/index.js';

const counts = (overrides: Partial<ReadinessCounts> = {}): ReadinessCounts => ({
  expected: 10,
  received: 8,
  checked: 5,
  uncovered: [],
  ...overrides,
});

const condition = (overrides: Partial<ReadyCondition> = {}): ReadyCondition => ({
  version: 'rc-1.2.0',
  required: ['signoff'],
  approvedExceptions: [],
  ...overrides,
});

test('分母未知：不显示百分比、比例为 null、就绪为假', () => {
  const report = assessReadiness(counts({ expected: null }), condition({ required: [] }));
  assert.equal(report.conditionVersion, 'rc-1.2.0');
  assert.equal(report.denominatorKnown, false);
  assert.equal(report.showPercentage, false);
  assert.equal(report.expectedRate, null);
  assert.equal(report.checkedRate, null);
  assert.equal(report.ready, false);
  assert.deepEqual([...report.unmet], []);
});

test('分母已知：给出应收率与已查率并显示百分比', () => {
  const report = assessReadiness(counts({ expected: 10, received: 8, checked: 5 }), condition({ required: [] }));
  assert.equal(report.denominatorKnown, true);
  assert.equal(report.showPercentage, true);
  assert.equal(report.expectedRate, 0.8);
  assert.equal(report.checkedRate, 0.5);
  assert.equal(report.ready, true);
});

test('就绪条件带版本并出现在报告中', () => {
  const report = assessReadiness(counts(), condition({ version: 'rc-2.0.0-rc.1', required: [] }));
  assert.equal(report.conditionVersion, 'rc-2.0.0-rc.1');
});

test('必需项不在未覆盖清单即视为满足', () => {
  const report = assessReadiness(
    counts({ uncovered: [{ item: 'other', reason: '与条件无关' }] }),
    condition({ required: ['signoff'] }),
  );
  assert.deepEqual([...report.unmet], []);
  assert.equal(report.ready, true);
});

test('未覆盖又无例外：进入 unmet 并带原因，就绪为假', () => {
  const report = assessReadiness(
    counts({ uncovered: [{ item: 'legacy-source', reason: '来源系统下线' }, { item: 'signoff', reason: '签署未完成' }] }),
    condition({ required: ['legacy-source', 'signoff'] }),
  );
  assert.deepEqual([...report.unmet], [
    { item: 'legacy-source', reason: '来源系统下线' },
    { item: 'signoff', reason: '签署未完成' },
  ]);
  assert.equal(report.ready, false);
});

test('获准例外生效：未覆盖但已获准的必需项不阻塞就绪', () => {
  const report = assessReadiness(
    counts({ uncovered: [{ item: 'legacy-source', reason: '来源系统下线' }] }),
    condition({ required: ['legacy-source', 'signoff'], approvedExceptions: ['legacy-source'] }),
  );
  assert.deepEqual([...report.unmet], []);
  assert.equal(report.ready, true);
  assert.equal(report.conditionVersion, 'rc-1.2.0');
});

test('分母已知但非正数：不显示百分比、比例为 null，分母仍算已知', () => {
  const report = assessReadiness(counts({ expected: 0 }), condition({ required: [] }));
  assert.equal(report.denominatorKnown, true);
  assert.equal(report.showPercentage, false);
  assert.equal(report.expectedRate, null);
  assert.equal(report.checkedRate, null);
});
