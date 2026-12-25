/** A01-02 r10-C：TEMPORAL 整规则用例回归（cases 岗）。
 *  依赖 time-window.ts parseTemporal 修复已复核（SHA256 37317a6c…，五 kind parseTemporal(formatTemporal)
 *  往返+开闭+镜像全通过）。用例全部为 CANDIDATE 候选，从未在任何 EDC/UAT 执行，不构成验证证据。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestCases } from '../src/cases.js';
import { formatTemporal } from '../src/time-window.js';
import type { CrossFieldRule } from '../src/rules.js';

const ruleOf = (id: string, logic: string): CrossFieldRule[] => [{
  id, changeMark: { action: 'Add', version: '1.0' }, visits: '', formName: '',
  targetField: '', relatedFields: [], queryType: 'Range', discrepancyText: '', logic, issues: [],
}];
const fields: [string, string, string, string] = ['VS2.VSDAT', 'VS2.VSTIM', 'SV1.SVSTDAT', 'SV1.SVSTTM'];

test('minuteWindow 整规则用例：窗外触发（[0,120] 测 -1/0/120/121 与跨午夜），守卫逐个负例', () => {
  const spec = { kind: 'minuteWindow', fields, min: 0, max: 120, minInclusive: true, maxInclusive: true } as const;
  const { reports } = suggestCases(ruleOf('EC-T1', formatTemporal(spec)));
  assert.equal(reports[0]!.logicStatus, 'structured');
  const candidates = reports[0]!.candidates;
  assert.ok(candidates.some((c) => c.kind === 'positive' && c.rationale.includes('-1')), '差=-1 低于下界应触发');
  assert.ok(candidates.some((c) => c.kind === 'positive' && c.rationale.includes('121')), '差=121 高于上界应触发');
  assert.ok(candidates.some((c) => c.kind === 'boundary' && c.rationale.includes('差=0')), '差=0 恰含下界，窗内不触发');
  assert.ok(candidates.some((c) => c.kind === 'boundary' && c.rationale.includes('差=120')), '差=120 恰含上界，窗内不触发');
  for (const field of fields) {
    assert.ok(candidates.some((c) => c.kind === 'negative' && c.assignments.some((a) => a.field === field && a.value === '(留空)')), `守卫字段 ${field} 缺一负例`);
  }
  assert.ok(candidates.some((c) => c.note?.includes('CROSS_MIDNIGHT') && c.assignments.some((a) => a.value.includes('跨午夜'))), '跨午夜差值口径（日期进位）留痕');
});

test('clockRange 整规则用例：AND 内触发，边界按开闭；24:00 端点不自动生成 24:01；部分日期 unresolved', () => {
  const spec = { kind: 'clockRange', field: 'VS2.VSTIM', min: 720, max: 1439, minInclusive: true, maxInclusive: true } as const;
  const candidates = suggestCases(ruleOf('EC-T2', formatTemporal(spec))).reports[0]!.candidates;
  assert.ok(candidates.some((c) => c.kind === 'positive' && c.rationale.includes('[720, 1439]')), '窗内应触发');
  assert.ok(candidates.some((c) => c.kind === 'boundary' && c.rationale.includes('720')), '恰含下界应触发');
  assert.ok(candidates.some((c) => c.kind === 'boundary' && c.rationale.includes('1439')), '恰含上界应触发');
  assert.ok(candidates.some((c) => c.kind === 'negative' && c.rationale.includes('719')), '低于下界不触发');
  assert.ok(candidates.some((c) => c.kind === 'negative' && c.rationale.includes('1440')), '高于上界（1439+1=1440）不触发');
  assert.ok(candidates.every((c) => !c.rationale.includes('1441')), '上界 1439 时窗外负例=1440，不机械生成 24:01=1441');
  assert.ok(candidates.some((c) => c.kind === 'negative' && c.assignments.some((a) => a.field === 'VS2.VSTIM' && a.value === '(留空)')), '守卫缺失不触发');
  assert.ok(candidates.some((c) => c.kind === 'unresolved' && c.rationale.includes('部分日期')), '部分日期/时刻只出待核');
  // 24:00 端点：max=1440 含上界 → boundary 触发，且不生成 1441。
  const dayEnd = suggestCases(ruleOf('EC-T2B', formatTemporal({ kind: 'clockRange', field: 'VS2.VSTIM', min: 720, max: 1440, minInclusive: true, maxInclusive: true }))).reports[0]!.candidates;
  assert.ok(dayEnd.some((c) => c.kind === 'boundary' && c.rationale.includes('1440') && c.rationale.includes('24:00')), '24:00 端点恰含上界应触发');
  assert.ok(dayEnd.every((c) => !c.rationale.includes('1441')), 'max=1440 时不机械 +1 生成 24:01');
});

test('order/unequal 相对关系用例；部分日期待核；老 DATE_ORDER 裸比较不被 TEMPORAL 分支吞掉', () => {
  const orderCases = suggestCases(ruleOf('EC-T3', formatTemporal({ kind: 'order', left: 'AE.AESTDT', right: 'AE.AEENDAT', op: '<' }))).reports[0]!.candidates;
  assert.ok(orderCases.some((c) => c.kind === 'positive' && c.rationale.includes('早于')), '左早于右触发正例');
  assert.ok(orderCases.some((c) => c.kind === 'negative' && c.rationale.includes('晚于')), '反向不触发负例');
  assert.ok(orderCases.some((c) => c.kind === 'boundary' && c.rationale.includes('同值')), '同值恰边界不触发（严格 <）');
  assert.ok(orderCases.some((c) => c.kind === 'unresolved' && c.rationale.includes('部分日期')), '部分日期只出待核');
  const unequalCases = suggestCases(ruleOf('EC-T4', formatTemporal({ kind: 'unequal', left: 'LB.LBDAT', right: 'LB.LBLDAT', op: '!=' }))).reports[0]!.candidates;
  assert.ok(unequalCases.some((c) => c.kind === 'positive' && c.rationale.includes('不一致')), '不一致触发正例');
  assert.ok(unequalCases.some((c) => c.kind === 'negative' && c.rationale.includes('一致') && c.rationale.includes('不应触发')), '一致不触发负例');
  const legacy = suggestCases(ruleOf('EC-D1', 'fire when AE.AESTDT > AE.AEENDAT')).reports[0]!.candidates;
  assert.ok(legacy.some((c) => c.caseName === 'FIELD_PAIR_NEEDS_PROJECT_DATA'), '老 DATE_ORDER 裸比较不被 TEMPORAL 分支替代');
});
