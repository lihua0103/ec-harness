import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareOptions, pairDesignCharts, type DesignChart } from '../src/design.js';
import { buildModel } from '../src/render.js';
import { allDatasets, bundleOf, layout, spec } from './fixtures.js';
import type { ChartSpec } from '../src/spec.js';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const base: Record<string, any> = {
  color: ['#409eff', '#67c23a'],
  xAxis: { type: 'category', data: ['S001', 'S002', 'S003'] },
  yAxis: { type: 'value' },
  series: [{ name: '页面数', type: 'bar', data: [16, 10, 5] }],
};

test('identical options produce no diffs', () => {
  assert.deepEqual(compareOptions(clone(base), clone(base)), []);
});

test('detects data differences', () => {
  const changed = clone(base);
  (changed.series as Array<{ data: number[] }>)[0]!.data = [16, 10, 4];
  const diffs = compareOptions(changed, clone(base));
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0]!.field, 'series[0].data');
});

test('detects series count and type differences', () => {
  const more = clone(base);
  (more.series as unknown[]).push({ name: '访视数', type: 'line', data: [6, 4, 5] });
  assert.ok(compareOptions(more, clone(base)).some((diff) => diff.field === 'seriesCount'));

  const other = clone(base);
  (other.series as Array<{ type: string }>)[0]!.type = 'line';
  assert.ok(compareOptions(other, clone(base)).some((diff) => diff.field === 'series[0].type'));
});

test('detects category axis orientation and values', () => {
  const flipped = clone(base);
  flipped.xAxis = { type: 'value' };
  flipped.yAxis = { type: 'category', data: ['S001', 'S002', 'S003'] };
  assert.ok(compareOptions(flipped, clone(base)).some((diff) => diff.field === 'categoryAxis'));

  const reordered = clone(base);
  (reordered.xAxis as { data: string[] }).data = ['S002', 'S001', 'S003'];
  assert.ok(compareOptions(reordered, clone(base)).some((diff) => diff.field === 'categoryValues'));
});

test('ignores ECharts default palette but compares explicit colors', () => {
  const designDefault = clone(base);
  designDefault.color = ['#5470c6', '#91cc75', '#fac858', '#ee6666', '#73c0de', '#3ba272', '#fc8452', '#9a60b4', '#ea7ccc'];
  assert.deepEqual(compareOptions(designDefault, clone(base)), []);

  const explicit = clone(base);
  explicit.color = ['#111111'];
  assert.ok(compareOptions(explicit, clone(base)).some((diff) => diff.field === 'color'));
});

test('compares pie slices by name and value', () => {
  const pie = {
    series: [{ type: 'pie', data: [{ name: 'China', value: 12 }, { name: 'Japan', value: 8 }] }],
  };
  const changed = {
    series: [{ type: 'pie', data: [{ name: 'China', value: 12 }, { name: 'Japan', value: 9 }] }],
  };
  assert.deepEqual(compareOptions(pie, clone(pie)), []);
  assert.ok(compareOptions(changed, pie).some((diff) => diff.field === 'series[0].data'));
});

test('pairs charts in order and marks match, diff and pending', () => {
  const specs: ChartSpec[] = [
    spec({ id: 's1', title: '中心', type: 'bar', datasetId: 'ds_sites', slots: { category: 'site', values: [{ column: 'pages' }] } }),
    spec({ id: 's2', title: '占比', type: 'pie', datasetId: 'ds_table', slots: { category: 'country', values: [{ column: 'sites' }] } }),
  ];
  const bundle = bundleOf(
    specs,
    layout([
      { kind: 'chart', i: 'c1', specId: 's1', x: 0, y: 0, w: 12, h: 6 },
      { kind: 'chart', i: 'c2', specId: 's2', x: 12, y: 0, w: 12, h: 6 },
    ]),
    allDatasets(),
  );
  const model = buildModel(bundle);
  const first = model.items.find((item) => item.i === 'c1')!;
  const second = model.items.find((item) => item.i === 'c2')!;
  const design: DesignChart[] = [
    { order: 0, id: 'b0p1', card: 'b0p1', title: '', option: clone(first.option!) },
    { order: 1, id: 'b0p2', card: 'b0p2', title: '', option: clone(second.option!) },
    { order: 2, id: 'b0p3', card: 'b0p3', title: '', option: clone(first.option!) },
  ];
  const result = pairDesignCharts(design, model);
  assert.deepEqual(
    result.pairs.map((pair) => pair.verdict),
    ['match', 'match', 'pending'],
  );
  assert.equal(result.pairs[0]!.renderRef, 'c1');
  assert.equal(result.pairs[2]!.knownDiffs[0], 'RENDER_ITEM_MISSING');
  assert.equal(result.details.length, 2);
});

test('heatmaps verify every category axis, point key and series binding', () => {
  const heat = {
    xAxis: { type: 'category', data: ['W4', 'W8'] },
    yAxis: [{ type: 'category', data: ['甲', '乙'] }, { type: 'category', data: ['丙', '丁'] }],
    series: [{ type: 'heatmap', yAxisIndex: 1, data: [[0, 0, 2], [0, 1, 2], [1, 1, 12]] }],
  };
  assert.deepEqual(compareOptions(heat, clone(heat)), []);
  for (const change of [
    (c: typeof heat) => c.yAxis[1]!.data.reverse(),
    (c: typeof heat) => c.yAxis[1]!.data.pop(),
    (c: typeof heat) => c.series[0]!.yAxisIndex = 0,
    (c: typeof heat) => c.series[0]!.data[1]![0] = 3,
    (c: typeof heat) => c.yAxis[1]!.data[0] = '丁',
  ]) {
    const changed = clone(heat);
    change(changed);
    assert.ok(compareOptions(heat, changed).length > 0);
  }
  const ambiguous = clone(heat);
  ambiguous.yAxis[1]!.data = ['甲', '甲'];
  assert.ok(compareOptions(ambiguous, clone(ambiguous)).length > 0);
  const outside = clone(heat);
  outside.series[0]!.data[0]![0] = 5;
  assert.ok(compareOptions(outside, clone(outside)).length > 0);
});

test('heatmaps compare resolved encode dimensions even when the sparse points lie on the diagonal', () => {
  const chart = (options: Record<string, unknown> = {}) => ({
    xAxis: { type: 'category', data: ['W4', 'W8'] },
    yAxis: { type: 'category', data: ['Site A', 'Site B'] },
    series: [{ type: 'heatmap', data: [[0, 0, 9], [1, 1, 14]], ...options }],
  });
  const dimensions = ['visit', { name: 'site' }, 'count'];
  for (const encode of [{ x: 0, y: 1 }, { x: [0], y: [1], value: [2] }, { x: 'visit', y: 'site', value: 'count' }])
    assert.deepEqual(compareOptions(chart({ encode, dimensions }), chart()), []);
  for (const encode of [{ x: 1, y: 0 }, { x: 'site', y: 'visit' }, { x: [0, 1] },
    { x: 1, y: 1 }, { value: 7 }, { x: 'absent' }, { longitude: 1 }, false]) {
    assert.ok(compareOptions(chart({ encode, dimensions }), chart()).length > 0, JSON.stringify(encode));
  }
  const ambiguous = chart({ dimensions: ['visit', 'visit', 'count'], encode: { x: 'visit' } });
  assert.ok(compareOptions(ambiguous, ambiguous).length > 0);
  const mapped = chart({ encode: { x: 1, y: 0, value: 2 }, data: [[1, 0, 3], [0, 1, 7]] });
  assert.deepEqual(compareOptions(mapped, clone(mapped)), []);
});
