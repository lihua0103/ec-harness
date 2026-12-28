import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildVizSourceCase,
  PLUGIN_SOURCE_CASE_GATE_FLAG,
  pluginSourceCaseGateEnabled,
  validateVizSourceGuard,
  vizSourceCaseIntakeViolation,
  type VizEncode,
  type VizGuardChart,
  type VizGuardCore,
  type VizGuardGrid,
} from '../src/source-guard.js';

const trace = { sourceEventId: 'evt-1', caseId: 'case-1', sourceVersion: 'v3', projectScope: 'P-001' };
const sourceCase = buildVizSourceCase(trace);

const core: VizGuardCore = {
  ...trace,
  chartId: 'chart-ae',
  dimension: 'center',
  encode: { x: 'centerName', y: 'value' },
  points: [
    { centerId: 'C1', centerName: '中心一', x: '中心一', y: 'value', value: 12 },
    { centerId: 'C2', centerName: '中心二', x: '中心二', y: 'value', value: 7 },
  ],
};
const grid: VizGuardGrid = {
  dimension: 'center',
  encode: { x: 'centerName', y: 'value' },
  centers: [
    { centerId: 'C1', centerName: '中心一' },
    { centerId: 'C2', centerName: '中心二' },
  ],
  cells: [
    { x: '中心一', y: 'value', value: 12 },
    { x: '中心二', y: 'value', value: 7 },
  ],
};

const okResult = (chart: VizGuardChart) => validateVizSourceGuard({
  sourceCase,
  core,
  chart: { dimension: 'center', encode: core.encode, ...chart },
  grid,
});

test('viz 正向：名称/坐标/数值与独立格点逐一一致', () => {
  const result = okResult({ dimension: 'center', encode: core.encode, points: core.points });
  assert.equal(result.ok, true, JSON.stringify(result.reasonCodes));
  assert.equal(result.checkedPoints, 2);
});

test('viz 反向：标签互换被拒（VIZ_LABEL_SWAPPED）', () => {
  const swapped = okResult({ points: core.points, labels: { C1: '中心二', C2: '中心一' } });
  assert.equal(swapped.ok, false);
  assert.ok(swapped.reasonCodes.includes('VIZ_LABEL_SWAPPED:C1'), swapped.reasonCodes.join(','));
});

test('viz 反向：坐标互换被拒（VIZ_COORDINATE_SWAPPED）', () => {
  const swapped = okResult({
    points: [
      { centerId: 'C1', centerName: '中心一', x: '中心二', y: 'value', value: 12 },
      { centerId: 'C2', centerName: '中心二', x: '中心一', y: 'value', value: 7 },
    ],
  });
  assert.equal(swapped.ok, false);
  assert.ok(swapped.reasonCodes.includes('VIZ_COORDINATE_SWAPPED'), swapped.reasonCodes.join(','));
});

test('viz 反向：encode x/y 互换被拒（VIZ_ENCODE_TAMPERED）', () => {
  const result = okResult({ encode: { x: 'value', y: 'centerName' }, points: core.points });
  assert.equal(result.ok, false);
  assert.ok(result.reasonCodes.includes('VIZ_ENCODE_TAMPERED'), result.reasonCodes.join(','));
});

test('viz：维度解释是开放词表（业务维度三方一致即通过，形状非法或不一致才拒）；格点数值不符被拒', () => {
  // 2026-12-27 用户裁定：不再用写死的 6 值清单限制 Harness 可视化的业务维度。
  const moodCore = { ...core, dimension: 'mood' };
  const moodGrid = { ...grid, dimension: 'mood' };
  const openDimension = validateVizSourceGuard({
    sourceCase, core: moodCore, chart: { dimension: 'mood', encode: core.encode, points: core.points }, grid: moodGrid,
  });
  assert.equal(openDimension.ok, true, openDimension.reasonCodes.join(','));
  const malformed = validateVizSourceGuard({
    sourceCase, core: { ...core, dimension: '' }, chart: { dimension: '', encode: core.encode, points: core.points }, grid: { ...grid, dimension: '' },
  });
  assert.equal(malformed.ok, false);
  assert.ok(malformed.reasonCodes.includes('VIZ_DIMENSION_INVALID'), malformed.reasonCodes.join(','));
  const inconsistent = okResult({ dimension: 'mood', points: core.points });
  assert.equal(inconsistent.ok, false);
  assert.ok(inconsistent.reasonCodes.includes('VIZ_DIMENSION_MISMATCH'), inconsistent.reasonCodes.join(','));
  const wrongGrid: VizGuardGrid = { ...grid, cells: [{ x: '中心一', y: 'value', value: 99 }, { x: '中心二', y: 'value', value: 7 }] };
  const mismatch = validateVizSourceGuard({ sourceCase, core, chart: { dimension: 'center', encode: core.encode, points: core.points }, grid: wrongGrid });
  assert.ok(mismatch.reasonCodes.includes('VIZ_GRID_VALUE_MISMATCH:C1'), mismatch.reasonCodes.join(','));
  assert.equal(mismatch.ok, false);
});

test('viz 反向：错版与摘要篡改被拒；未声明中心被拒', () => {
  const wrongVersion = validateVizSourceGuard({
    sourceCase: buildVizSourceCase({ ...trace, sourceVersion: 'v2' }),
    core,
    chart: { dimension: 'center', encode: core.encode, points: core.points },
    grid,
  });
  assert.ok(wrongVersion.reasonCodes.includes('SOURCE_VERSION_MISMATCH'));
  const tampered = validateVizSourceGuard({
    sourceCase: { ...sourceCase, sourceDigest: 'deadbeef' },
    core,
    chart: { dimension: 'center', encode: core.encode, points: core.points },
    grid,
  });
  assert.ok(tampered.reasonCodes.includes('SOURCE_CASE_TAMPERED'));
  const extra = okResult({ points: [...core.points, { centerId: 'C9', centerName: '幽灵中心', x: 'g', y: 'value', value: 1 }] });
  assert.ok(extra.reasonCodes.includes('VIZ_UNEXPECTED_POINT:C9'));
});

test('viz 反向：重复中心/格点/数据点均被拒（不得静默覆盖）', () => {
  const duplicateCenters = validateVizSourceGuard({
    sourceCase,
    core,
    chart: { dimension: 'center', encode: core.encode, points: core.points },
    grid: { ...grid, centers: [...grid.centers, { centerId: 'C1', centerName: '中心一' }] },
  });
  assert.equal(duplicateCenters.ok, false);
  assert.ok(duplicateCenters.reasonCodes.includes('VIZ_GRID_CENTER_DUPLICATE:C1'), duplicateCenters.reasonCodes.join(','));

  const duplicateCells = validateVizSourceGuard({
    sourceCase,
    core,
    chart: { dimension: 'center', encode: core.encode, points: core.points },
    grid: { ...grid, cells: [...grid.cells, { x: '中心一', y: 'value', value: 12 }] },
  });
  assert.equal(duplicateCells.ok, false);
  assert.ok(duplicateCells.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["中心一","value"]'), duplicateCells.reasonCodes.join(','));

  const duplicateCorePoints = validateVizSourceGuard({
    sourceCase,
    core: { ...core, points: [...core.points, { ...core.points[0] }] },
    chart: { dimension: 'center', encode: core.encode, points: core.points },
    grid,
  });
  assert.equal(duplicateCorePoints.ok, false);
  assert.ok(duplicateCorePoints.reasonCodes.includes('VIZ_POINT_DUPLICATE:C1'), duplicateCorePoints.reasonCodes.join(','));

  const duplicateChartPoints = validateVizSourceGuard({
    sourceCase,
    core,
    chart: { dimension: 'center', encode: core.encode, points: [...core.points, { ...core.points[0] }] },
    grid,
  });
  assert.equal(duplicateChartPoints.ok, false);
  assert.ok(duplicateChartPoints.reasonCodes.includes('VIZ_POINT_DUPLICATE:C1'), duplicateChartPoints.reasonCodes.join(','));
});

test('viz 开关默认关 + 生产入口必经校验', () => {
  assert.equal(PLUGIN_SOURCE_CASE_GATE_FLAG, 'PLUGIN_SOURCE_CASE_GATE');
  assert.equal(pluginSourceCaseGateEnabled({} as NodeJS.ProcessEnv), false);
  assert.equal(pluginSourceCaseGateEnabled({ [PLUGIN_SOURCE_CASE_GATE_FLAG]: '1' } as NodeJS.ProcessEnv), true);
  assert.equal(vizSourceCaseIntakeViolation(undefined), 'SOURCE_CASE_MISSING');
  assert.equal(vizSourceCaseIntakeViolation({ ...sourceCase, sourceDigest: 'bad' }), 'SOURCE_CASE_TAMPERED');
  assert.equal(vizSourceCaseIntakeViolation(sourceCase), null);
});

test('viz 反向：按 core 中心集合拒绝未知标签与额外网格中心，合法稀疏背景格保留', () => {
  const unknownLabel = okResult({ points: core.points, labels: { C1: '中心一', C2: '中心二', C9: '幽灵中心' } });
  assert.equal(unknownLabel.ok, false);
  assert.ok(unknownLabel.reasonCodes.includes('VIZ_LABEL_UNKNOWN:C9'), unknownLabel.reasonCodes.join(','));

  const extraCenter = validateVizSourceGuard({
    sourceCase,
    core,
    chart: { dimension: 'center', encode: core.encode, points: core.points, labels: { C9: '幽灵中心' } },
    grid: { ...grid, centers: [...grid.centers, { centerId: 'C9', centerName: '幽灵中心' }] },
  });
  assert.equal(extraCenter.ok, false);
  assert.ok(extraCenter.reasonCodes.includes('VIZ_GRID_CENTER_UNEXPECTED:C9'), extraCenter.reasonCodes.join(','));
  assert.ok(extraCenter.reasonCodes.includes('VIZ_LABEL_UNKNOWN:C9'), extraCenter.reasonCodes.join(','));

  const sparse = validateVizSourceGuard({
    sourceCase,
    core,
    chart: { dimension: 'center', encode: core.encode, points: core.points },
    grid: { ...grid, cells: [...grid.cells, { x: 'bg', y: 'bg', value: 0 }] },
  });
  assert.equal(sparse.ok, true, sparse.reasonCodes.join(','));
});

test('EL15V10：单中心标签改写判 MISMATCH 不误标互换且差异不回显标签值', () => {
  const result = okResult({ points: core.points, labels: { C1: '泄露探针标签', C2: '中心二' } });
  assert.equal(result.ok, false);
  assert.deepEqual([...result.reasonCodes], ['VIZ_LABEL_MISMATCH:C1']);
  assert.ok(!result.differences.join('|').includes('泄露探针标签'), result.differences.join('|'));
  assert.ok(!result.differences.join('|').includes('中心一'), result.differences.join('|'));
});

test('viz 反向：单向坐标错位判 MISMATCH，不误标 SWAPPED', () => {
  const result = okResult({
    points: [
      { ...core.points[0]!, x: '中心二', y: 'value' },
      { ...core.points[1]! },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(result.reasonCodes.includes('VIZ_COORDINATE_MISMATCH'), result.reasonCodes.join(','));
  assert.ok(!result.reasonCodes.includes('VIZ_COORDINATE_SWAPPED'), result.reasonCodes.join(','));
});

test('viz 反向：图表数值与独立格点交叉复核', () => {
  const result = okResult({
    points: [
      { ...core.points[0]!, value: 99 },
      { ...core.points[1]! },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(result.reasonCodes.includes('VIZ_VALUE_MISMATCH:C1'), result.reasonCodes.join(','));
  assert.ok(result.reasonCodes.includes('VIZ_GRID_VALUE_MISMATCH:C1'), result.reasonCodes.join(','));
});

test('viz 正向与重复：格点键 JSON 元组无歧义，分隔符坐标不碰撞', () => {
  const sepCore: VizGuardCore = {
    ...trace,
    chartId: 'chart-sep',
    dimension: 'center',
    encode: { x: 'center', y: 'value' },
    points: [
      { centerId: 'S1', centerName: '中心甲', x: 'a\u001fb', y: 'c', value: 1 },
      { centerId: 'S2', centerName: '中心乙', x: 'a', y: 'b\u001fc', value: 2 },
    ],
  };
  const sepGrid: VizGuardGrid = {
    dimension: 'center',
    encode: { x: 'center', y: 'value' },
    centers: [{ centerId: 'S1', centerName: '中心甲' }, { centerId: 'S2', centerName: '中心乙' }],
    cells: [
      { x: 'a\u001fb', y: 'c', value: 1 },
      { x: 'a', y: 'b\u001fc', value: 2 },
    ],
  };
  const positive = validateVizSourceGuard({
    sourceCase,
    core: sepCore,
    chart: { dimension: 'center', encode: sepCore.encode, points: sepCore.points },
    grid: sepGrid,
  });
  assert.equal(positive.ok, true, positive.reasonCodes.join(','));
  assert.equal(positive.checkedPoints, 2);

  const duplicateCell = validateVizSourceGuard({
    sourceCase,
    core: sepCore,
    chart: { dimension: 'center', encode: sepCore.encode, points: sepCore.points },
    grid: { ...sepGrid, cells: [...sepGrid.cells, { x: 'a\u001fb', y: 'c', value: 1 }] },
  });
  assert.equal(duplicateCell.ok, false);
  assert.ok(duplicateCell.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["a\\u001fb","c"]'), duplicateCell.reasonCodes.join(','));
});

test('viz 反向：正式校验缺失/ null 维度与 encode 单独判缺失，不误报篡改且不抛错', () => {
  const guard = (chart: VizGuardChart) => validateVizSourceGuard({ sourceCase, core, chart, grid });
  const missingDimension = guard({ encode: core.encode, points: core.points });
  assert.equal(missingDimension.ok, false);
  assert.deepEqual([...missingDimension.reasonCodes].sort(), ['VIZ_DIMENSION_MISSING']);
  const missingEncode = guard({ dimension: 'center', points: core.points });
  assert.deepEqual([...missingEncode.reasonCodes].sort(), ['VIZ_ENCODE_MISSING']);
  const bothMissing = guard({ points: core.points });
  assert.deepEqual([...bothMissing.reasonCodes].sort(), ['VIZ_DIMENSION_MISSING', 'VIZ_ENCODE_MISSING']);
  const nullDimension = guard({ dimension: null as unknown as string, encode: core.encode, points: core.points });
  assert.deepEqual([...nullDimension.reasonCodes].sort(), ['VIZ_DIMENSION_MISSING']);
  const nullEncode = guard({ dimension: 'center', encode: null as unknown as VizEncode, points: core.points });
  assert.deepEqual([...nullEncode.reasonCodes].sort(), ['VIZ_ENCODE_MISSING']);
  const bothNull = guard({ dimension: null as unknown as string, encode: null as unknown as VizEncode, points: core.points });
  assert.deepEqual([...bothNull.reasonCodes].sort(), ['VIZ_DIMENSION_MISSING', 'VIZ_ENCODE_MISSING']);
  const explicitMismatch = guard({ dimension: 'visit', encode: core.encode, points: core.points });
  assert.deepEqual([...explicitMismatch.reasonCodes].sort(), ['VIZ_DIMENSION_MISMATCH']);
});

test('viz 反向：encode 互换标注两端一致，新增/缺 y/不完整交换不误标，可选网格 null 与非数组不抛', () => {
  const guard = (chartOverride: VizGuardChart, coreOverride: VizGuardCore = core, gridOverride: VizGuardGrid = grid) =>
    validateVizSourceGuard({ sourceCase, core: coreOverride, chart: chartOverride, grid: gridOverride });
  const addedSeries = guard({ dimension: 'center', encode: { x: 'centerName', y: 'value', series: 'centerName' }, points: core.points });
  assert.deepEqual([...addedSeries.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(addedSeries.differences.some((line) => line.includes('encode 被改写：')), addedSeries.differences.join('|'));
  assert.ok(!addedSeries.differences.some((line) => line.includes('系列互换') || line.includes('x/y 互换')), addedSeries.differences.join('|'));

  const missingY = guard({ dimension: 'center', encode: { x: 'centerName' } as unknown as VizEncode, points: core.points });
  assert.deepEqual([...missingY.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(!missingY.differences.some((line) => line.includes('互换')), missingY.differences.join('|'));

  const incompleteXy = guard({ dimension: 'center', encode: { x: 'value', y: 'value' }, points: core.points });
  assert.deepEqual([...incompleteXy.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(!incompleteXy.differences.some((line) => line.includes('x/y 互换')), incompleteXy.differences.join('|'));

  const realXy = guard({ dimension: 'center', encode: { x: 'value', y: 'centerName' }, points: core.points });
  assert.deepEqual([...realXy.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(realXy.differences.some((line) => line.includes('（x/y 互换）')), realXy.differences.join('|'));

  const seriesCore: VizGuardCore = { ...core, encode: { x: 'centerName', y: 'value', series: 'center' } };
  const seriesGrid: VizGuardGrid = { ...grid, encode: seriesCore.encode };
  const incompleteSeries = guard({ dimension: 'center', encode: { x: 'centerName', y: 'value', series: 'centerName' }, points: core.points }, seriesCore, seriesGrid);
  assert.deepEqual([...incompleteSeries.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(!incompleteSeries.differences.some((line) => line.includes('系列互换')), incompleteSeries.differences.join('|'));

  const realSeries = guard({ dimension: 'center', encode: { x: 'center', y: 'value', series: 'centerName' }, points: core.points }, seriesCore, seriesGrid);
  assert.deepEqual([...realSeries.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(realSeries.differences.some((line) => line.includes('（系列互换）')), realSeries.differences.join('|'));

  const sameAxisCore: VizGuardCore = { ...core, encode: { x: 'centerName', y: 'centerName', series: 'center' } };
  const sameAxisChanged = guard({ dimension: 'center', encode: { x: 'centerName', y: 'centerName', series: 'value' }, points: core.points }, sameAxisCore, { ...grid, encode: sameAxisCore.encode });
  assert.deepEqual([...sameAxisChanged.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(!sameAxisChanged.differences.some((line) => line.includes('x/y 互换')), sameAxisChanged.differences.join('|'));

  const nullGrid = guard({ dimension: 'center', encode: core.encode, points: core.points }, core, { ...grid, dimension: null as unknown as string, encode: null as unknown as VizEncode });
  assert.equal(nullGrid.ok, true, nullGrid.reasonCodes.join(','));
  const invalidCenters = guard({ dimension: 'center', encode: core.encode, points: core.points }, core, { ...grid, centers: {} as unknown as VizGuardGrid['centers'] });
  assert.equal(invalidCenters.ok, false);
  assert.ok(invalidCenters.reasonCodes.includes('VIZ_GRID_CENTERS_INVALID'), invalidCenters.reasonCodes.join(','));
  assert.ok(invalidCenters.differences.some((line) => line.includes('网格 centers 非数组')), invalidCenters.differences.join('|'));
  const invalidCells = guard({ dimension: 'center', encode: core.encode, points: core.points }, core, { ...grid, cells: {} as unknown as VizGuardGrid['cells'] });
  assert.equal(invalidCells.ok, false);
  assert.ok(invalidCells.reasonCodes.includes('VIZ_GRID_CELLS_INVALID'), invalidCells.reasonCodes.join(','));
  assert.ok(invalidCells.differences.some((line) => line.includes('网格 cells 非数组')), invalidCells.differences.join('|'));
});

test('viz 正向与重复：逗号坐标按 JSON 元组区分，两格共存且重复码无歧义', () => {
  const commaCore: VizGuardCore = {
    ...trace,
    chartId: 'chart-comma',
    dimension: 'center',
    encode: { x: 'center', y: 'value' },
    points: [
      { centerId: 'K1', centerName: '中心甲', x: 'a,b', y: 'c', value: 1 },
      { centerId: 'K2', centerName: '中心乙', x: 'a', y: 'b,c', value: 2 },
    ],
  };
  const commaGrid: VizGuardGrid = {
    dimension: 'center',
    encode: { x: 'center', y: 'value' },
    centers: [{ centerId: 'K1', centerName: '中心甲' }, { centerId: 'K2', centerName: '中心乙' }],
    cells: [{ x: 'a,b', y: 'c', value: 1 }, { x: 'a', y: 'b,c', value: 2 }],
  };
  const commaChart = { dimension: 'center', encode: commaCore.encode, points: commaCore.points };
  const positive = validateVizSourceGuard({ sourceCase, core: commaCore, chart: commaChart, grid: commaGrid });
  assert.equal(positive.ok, true, positive.reasonCodes.join(','));
  assert.equal(positive.checkedPoints, 2);
  const duplicate = validateVizSourceGuard({
    sourceCase,
    core: commaCore,
    chart: commaChart,
    grid: { ...commaGrid, cells: [...commaGrid.cells, { x: 'a,b', y: 'c', value: 1 }] },
  });
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["a,b","c"]'), duplicate.reasonCodes.join(','));
  assert.ok(!duplicate.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["a","b,c"]'), duplicate.reasonCodes.join(','));
});

// EL-15 两端同输入 parity 回归（plugins/dm-viz 端）：
// 与 packages/platform-control/tests/viz-source-parity.test.ts 使用逐字相同的夹具与期望原因码。
// 包边界门禁（scripts/check-development-standard.mjs 的 CROSS_PLUGIN 规则）禁止跨端 import，
// 因此两端各自用同一张共享契约表断言完整原因码集合；任一端偏离共享期望即失败。
const parityTrace = { sourceEventId: 'evt-parity', caseId: 'case-parity', sourceVersion: '2026.12.23-1', projectScope: 'project-parity' };
const paritySourceCase = buildVizSourceCase(parityTrace);

const parityCore: VizGuardCore = {
  ...parityTrace,
  chartId: 'chart-parity',
  dimension: 'center',
  encode: { x: 'center', y: 'value', series: 'period' },
  points: [
    { centerId: 'c1', centerName: '中心一', x: 'c1', y: 'score', value: 10 },
    { centerId: 'c2', centerName: '中心二', x: 'c2', y: 'score', value: 20 },
  ],
};
const parityChart = {
  chartId: 'chart-parity',
  dimension: 'center',
  encode: { x: 'center', y: 'value', series: 'period' },
  labels: { c1: '中心一', c2: '中心二' },
  points: parityCore.points.map((point) => ({ ...point })),
};
const parityGrid: VizGuardGrid = {
  dimension: 'center',
  encode: { x: 'center', y: 'value', series: 'period' },
  centers: [{ centerId: 'c1', centerName: '中心一' }, { centerId: 'c2', centerName: '中心二' }],
  cells: [{ x: 'c1', y: 'score', value: 10 }, { x: 'c2', y: 'score', value: 20 }],
};

const paritySepCore: VizGuardCore = {
  ...parityTrace,
  chartId: 'chart-sep',
  dimension: 'center',
  encode: { x: 'center', y: 'value' },
  points: [
    { centerId: 's1', centerName: '中心甲', x: 'a\u001fb', y: 'c', value: 1 },
    { centerId: 's2', centerName: '中心乙', x: 'a', y: 'b\u001fc', value: 2 },
  ],
};
const paritySepChart = {
  chartId: 'chart-sep',
  dimension: 'center',
  encode: { x: 'center', y: 'value' },
  points: paritySepCore.points.map((point) => ({ ...point })),
};
const paritySepGrid: VizGuardGrid = {
  dimension: 'center',
  encode: { x: 'center', y: 'value' },
  centers: [
    { centerId: 's1', centerName: '中心甲' },
    { centerId: 's2', centerName: '中心乙' },
  ],
  cells: [
    { x: 'a\u001fb', y: 'c', value: 1 },
    { x: 'a', y: 'b\u001fc', value: 2 },
  ],
};

const nullDimension = null as unknown as string;
const nullEncode = null as unknown as VizEncode;
const parityChartBase = {
  chartId: 'chart-parity',
  labels: { c1: '中心一', c2: '中心二' },
  points: parityChart.points.map((point) => ({ ...point })),
};

const parityCommaCore: VizGuardCore = {
  ...parityTrace,
  chartId: 'chart-comma',
  dimension: 'center',
  encode: { x: 'center', y: 'value' },
  points: [
    { centerId: 'k1', centerName: '中心甲', x: 'a,b', y: 'c', value: 1 },
    { centerId: 'k2', centerName: '中心乙', x: 'a', y: 'b,c', value: 2 },
  ],
};
const parityCommaChart = {
  chartId: 'chart-comma',
  dimension: 'center',
  encode: { x: 'center', y: 'value' },
  points: parityCommaCore.points.map((point) => ({ ...point })),
};
const parityCommaGrid: VizGuardGrid = {
  dimension: 'center',
  encode: { x: 'center', y: 'value' },
  centers: [{ centerId: 'k1', centerName: '中心甲' }, { centerId: 'k2', centerName: '中心乙' }],
  cells: [{ x: 'a,b', y: 'c', value: 1 }, { x: 'a', y: 'b,c', value: 2 }],
};

const parityCases: readonly {
  name: string;
  input: { core: VizGuardCore; chart: VizGuardChart; grid: VizGuardGrid };
  checkedPoints: number;
  ok: boolean;
  codes: readonly string[];
}[] = [
  { name: '正面：名称/坐标/数值/格点逐一一致', input: { core: parityCore, chart: parityChart, grid: parityGrid }, checkedPoints: 2, ok: true, codes: [] },
  {
    name: '合法稀疏背景格保留',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, cells: [...parityGrid.cells, { x: 'bg', y: 'bg', value: 0 }] } },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '标签互换',
    input: { core: parityCore, chart: { ...parityChart, labels: { c1: '中心二', c2: '中心一' } }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_SWAPPED:c1', 'VIZ_LABEL_SWAPPED:c2'],
  },
  {
    name: '单中心标签改写判 MISMATCH 不误标 SWAPPED',
    input: { core: parityCore, chart: { ...parityChart, labels: { c1: '被改写标签', c2: '中心二' } }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_MISMATCH:c1'],
  },
  {
    name: '缺图表数据点仍独立复核网格缺格点',
    input: { core: parityCore, chart: { ...parityChart, points: [parityChart.points[1]!] }, grid: { ...parityGrid, cells: [parityGrid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1', 'VIZ_POINT_MISSING:c1'],
  },
  {
    name: '缺图表数据点仍独立复核网格值不符',
    input: {
      core: parityCore,
      chart: { ...parityChart, points: [parityChart.points[1]!] },
      grid: { ...parityGrid, cells: [{ x: 'c1', y: 'score', value: 99 }, parityGrid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_VALUE_MISMATCH:c1', 'VIZ_POINT_MISSING:c1'],
  },
  {
    name: '网格单中心名称改写判 MISMATCH 不误标 SWAPPED',
    input: {
      core: parityCore,
      chart: { ...parityChart, labels: undefined },
      grid: { ...parityGrid, centers: [{ centerId: 'c1', centerName: '网格改名' }, parityGrid.centers[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_MISMATCH:c1'],
  },
  {
    name: '网格中心名称成对互换仍判 SWAPPED',
    input: {
      core: parityCore,
      chart: { ...parityChart, labels: undefined },
      grid: { ...parityGrid, centers: [{ centerId: 'c1', centerName: '中心二' }, { centerId: 'c2', centerName: '中心一' }] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_SWAPPED:c1', 'VIZ_LABEL_SWAPPED:c2'],
  },
  {
    name: '网格单中心改名且图表标签正确只报网格单改不误报图表',
    input: {
      core: parityCore,
      chart: parityChart,
      grid: { ...parityGrid, centers: [{ centerId: 'c1', centerName: '网格改名' }, parityGrid.centers[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_MISMATCH:c1'],
  },
  {
    name: '图表点中心名单改判 MISMATCH 不误标 SWAPPED',
    input: {
      core: parityCore,
      chart: { ...parityChart, points: [{ ...parityChart.points[0]!, centerName: '改名中心' }, parityChart.points[1]!] },
      grid: parityGrid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_MISMATCH:c1'],
  },
  {
    name: '图表点中心名成对互换判 SWAPPED',
    input: {
      core: parityCore,
      chart: {
        ...parityChart,
        points: [
          { ...parityChart.points[0]!, centerName: '中心二' },
          { ...parityChart.points[1]!, centerName: '中心一' },
        ],
      },
      grid: parityGrid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_SWAPPED:c1', 'VIZ_LABEL_SWAPPED:c2'],
  },
  {
    name: '负零与零同值通过（医学统计口径 -0=0）',
    input: {
      core: {
        ...parityCore,
        encode: { x: 'center', y: 'value' },
        points: [{ centerId: 'z1', centerName: '零值中心', x: -0, y: 0, value: -0 }],
      },
      chart: {
        ...parityChart,
        encode: { x: 'center', y: 'value' },
        labels: { z1: '零值中心' },
        points: [{ centerId: 'z1', centerName: '零值中心', x: 0, y: -0, value: 0 }],
      },
      grid: {
        ...parityGrid,
        encode: { x: 'center', y: 'value' },
        centers: [{ centerId: 'z1', centerName: '零值中心' }],
        cells: [{ x: 0, y: 0, value: 0 }, { x: 'bg', y: 0, value: 0 }],
      },
    },
    checkedPoints: 1,
    ok: true,
    codes: [],
  },
  {
    name: '未知标签按 core 中心集合拒绝',
    input: { core: parityCore, chart: { ...parityChart, labels: { c1: '中心一', c2: '中心二', c9: '幽灵中心' } }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_UNKNOWN:c9'],
  },
  {
    name: '额外网格中心拒绝',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, centers: [...parityGrid.centers, { centerId: 'c9', centerName: '幽灵中心' }] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_UNEXPECTED:c9'],
  },
  {
    name: '额外网格中心上的标签仍判未知标签',
    input: {
      core: parityCore,
      chart: { ...parityChart, labels: { c1: '中心一', c2: '中心二', c9: '幽灵中心' } },
      grid: { ...parityGrid, centers: [...parityGrid.centers, { centerId: 'c9', centerName: '幽灵中心' }] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_UNEXPECTED:c9', 'VIZ_LABEL_UNKNOWN:c9'],
  },
  {
    name: '跨中心成对坐标互换判 SWAPPED',
    input: {
      core: parityCore,
      chart: {
        ...parityChart,
        points: [
          { ...parityCore.points[0]!, x: 'c2', y: 'score' },
          { ...parityCore.points[1]!, x: 'c1', y: 'score' },
        ],
      },
      grid: parityGrid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_SWAPPED'],
  },
  {
    name: '本点坐标轴互换判 SWAPPED',
    input: {
      core: parityCore,
      chart: { ...parityChart, points: [{ ...parityCore.points[0]!, x: 'score', y: 'c1' }, { ...parityCore.points[1]! }] },
      grid: parityGrid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_SWAPPED'],
  },
  {
    name: '单向错位判 MISMATCH 不误标 SWAPPED',
    input: {
      core: parityCore,
      chart: { ...parityChart, points: [{ ...parityCore.points[0]!, x: 'c2', y: 'score' }, { ...parityCore.points[1]! }] },
      grid: parityGrid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_MISMATCH'],
  },
  {
    name: '普通坐标偏移判 MISMATCH',
    input: {
      core: parityCore,
      chart: { ...parityChart, points: [{ ...parityCore.points[0]!, x: 'c9', y: 'score' }, { ...parityCore.points[1]! }] },
      grid: parityGrid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_MISMATCH'],
  },
  {
    name: '分隔符坐标格点键不碰撞',
    input: { core: paritySepCore, chart: paritySepChart, grid: paritySepGrid },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '分隔符坐标重复格点仍拒绝',
    input: {
      core: paritySepCore,
      chart: paritySepChart,
      grid: { ...paritySepGrid, cells: [...paritySepGrid.cells, { x: 'a\u001fb', y: 'c', value: 1 }] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_DUPLICATE:["a\\u001fb","c"]'],
  },
  {
    name: '图表数值与独立格点交叉复核',
    input: { core: parityCore, chart: { ...parityChart, points: [{ ...parityCore.points[0]!, value: 99 }, { ...parityCore.points[1]! }] }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_VALUE_MISMATCH:c1', 'VIZ_GRID_VALUE_MISMATCH:c1'],
  },
  {
    name: '重复网格中心拒绝',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, centers: [...parityGrid.centers, { centerId: 'c1', centerName: '中心一' }] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_DUPLICATE:c1'],
  },
  {
    name: '重复格点拒绝',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, cells: [...parityGrid.cells, { x: 'c1', y: 'score', value: 10 }] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_DUPLICATE:["c1","score"]'],
  },
  {
    name: '重复图表数据点拒绝',
    input: { core: parityCore, chart: { ...parityChart, points: [...parityChart.points, { ...parityChart.points[0]! }] }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_POINT_DUPLICATE:c1'],
  },
  {
    name: '重复用例数据点拒绝',
    input: { core: { ...parityCore, points: [...parityCore.points, { ...parityCore.points[0]! }] }, chart: parityChart, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_POINT_DUPLICATE:c1'],
  },
  {
    name: '业务维度 subject 三方一致通过（开放词表）',
    input: { core: { ...parityCore, dimension: 'subject' }, chart: { ...parityChart, dimension: 'subject' }, grid: { ...parityGrid, dimension: 'subject' } },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '维度解释形状非法拒绝',
    input: { core: { ...parityCore, dimension: 'a'.repeat(65) }, chart: { ...parityChart, dimension: 'a'.repeat(65) }, grid: { ...parityGrid, dimension: 'a'.repeat(65) } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_INVALID'],
  },
  {
    name: 'encode 互换拒绝',
    input: { core: parityCore, chart: { ...parityChart, encode: { x: 'value', y: 'center', series: 'period' } }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: '网格缺中心拒绝',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, centers: [{ centerId: 'c2', centerName: '中心二' }] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_MISSING:c1'],
  },
  {
    name: '图表出现未声明中心拒绝',
    input: {
      core: parityCore,
      chart: { ...parityChart, points: [...parityChart.points, { centerId: 'c9', centerName: '幽灵中心', x: 'g', y: 'score', value: 1 }] },
      grid: parityGrid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_UNEXPECTED_POINT:c9'],
  },
  {
    name: '图表缺 dimension 判 VIZ_DIMENSION_MISSING',
    input: { core: parityCore, chart: { ...parityChartBase, encode: parityCore.encode }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_MISSING'],
  },
  {
    name: '图表缺 encode 判 VIZ_ENCODE_MISSING',
    input: { core: parityCore, chart: { ...parityChartBase, dimension: 'center' }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_MISSING'],
  },
  {
    name: '图表 dimension/encode 均缺判双缺失码',
    input: { core: parityCore, chart: { ...parityChartBase }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_MISSING', 'VIZ_ENCODE_MISSING'],
  },
  {
    name: '图表 dimension 为 null 判 VIZ_DIMENSION_MISSING',
    input: { core: parityCore, chart: { ...parityChartBase, dimension: nullDimension, encode: parityCore.encode }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_MISSING'],
  },
  {
    name: '图表 encode 为 null 判 VIZ_ENCODE_MISSING',
    input: { core: parityCore, chart: { ...parityChartBase, dimension: 'center', encode: nullEncode }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_MISSING'],
  },
  {
    name: '图表 dimension/encode 均为 null 判双缺失码',
    input: { core: parityCore, chart: { ...parityChartBase, dimension: nullDimension, encode: nullEncode }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_MISSING', 'VIZ_ENCODE_MISSING'],
  },
  {
    name: '图表显式不同维度保留 VIZ_DIMENSION_MISMATCH',
    input: { core: parityCore, chart: { ...parityChartBase, dimension: 'visit', encode: parityCore.encode }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_MISMATCH'],
  },
  {
    name: '逗号坐标格点键不碰撞且两格共存',
    input: { core: parityCommaCore, chart: parityCommaChart, grid: parityCommaGrid },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '逗号坐标重复格点码用 JSON 元组',
    input: {
      core: parityCommaCore,
      chart: parityCommaChart,
      grid: { ...parityCommaGrid, cells: [...parityCommaGrid.cells, { x: 'a,b', y: 'c', value: 1 }] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_DUPLICATE:["a,b","c"]'],
  },
  {
    name: 'encode 无 series 新增（撞 x）仍拒 TAMPERED 不误标系列互换',
    input: { core: { ...parityCore, encode: { x: 'center', y: 'value' } }, chart: { ...parityChart, encode: { x: 'center', y: 'value', series: 'center' } }, grid: { ...parityGrid, encode: { x: 'center', y: 'value' } } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'encode 缺 y 判 TAMPERED 不误标互换',
    input: { core: parityCore, chart: { ...parityChart, encode: { x: 'center' } as unknown as VizEncode }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'encode 不完整 x/y 交换判 TAMPERED 不误标 x/y 互换',
    input: { core: { ...parityCore, encode: { x: 'center', y: 'value' } }, chart: { ...parityChart, encode: { x: 'value', y: 'value' } }, grid: { ...parityGrid, encode: { x: 'center', y: 'value' } } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'encode 不完整系列交换判 TAMPERED 不误标系列互换',
    input: { core: parityCore, chart: { ...parityChart, encode: { x: 'center', y: 'value', series: 'center' } }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'encode 真系列交换标系列互换',
    input: { core: parityCore, chart: { ...parityChart, encode: { x: 'period', y: 'value', series: 'center' } }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'encode x/y 原相同仅改 series 不误标 x/y 互换',
    input: { core: { ...parityCore, encode: { x: 'center', y: 'center', series: 'period' } }, chart: { ...parityChart, encode: { x: 'center', y: 'center', series: 'value' } }, grid: { ...parityGrid, encode: { x: 'center', y: 'center', series: 'period' } } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: '网格可选 dimension/encode 为 null 与未提供同义',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, dimension: null as unknown as string, encode: null as unknown as VizEncode } },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '网格 centers 非数组拒绝且不抛错',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, centers: {} as unknown as VizGuardGrid['centers'] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_MISSING:c1', 'VIZ_GRID_CENTER_MISSING:c2', 'VIZ_GRID_CENTERS_INVALID'],
  },
  {
    name: '网格 cells 非数组拒绝且不抛错',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, cells: {} as unknown as VizGuardGrid['cells'] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1', 'VIZ_GRID_CELL_MISSING:c2', 'VIZ_GRID_CELLS_INVALID'],
  },
  {
    name: '用例 points 非数组拒绝不抛（42）',
    input: { core: { ...parityCore, points: 42 as unknown as VizGuardCore['points'] }, chart: parityChart, grid: parityGrid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_CORE_POINTS_INVALID', 'VIZ_GRID_CENTER_UNEXPECTED:c1', 'VIZ_GRID_CENTER_UNEXPECTED:c2', 'VIZ_LABEL_UNKNOWN:c1', 'VIZ_LABEL_UNKNOWN:c2', 'VIZ_UNEXPECTED_POINT:c1', 'VIZ_UNEXPECTED_POINT:c2'],
  },
  {
    name: '图表 points 非数组拒绝不抛（42）',
    input: { core: parityCore, chart: { ...parityChart, points: 42 as unknown as VizGuardChart['points'] }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID', 'VIZ_POINT_MISSING:c1', 'VIZ_POINT_MISSING:c2'],
  },
  {
    name: '用例 points 含 null 拒绝不抛',
    input: { core: { ...parityCore, points: [parityCore.points[0]!, null as unknown as VizGuardCore['points'][number], parityCore.points[1]!] }, chart: parityChart, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CORE_POINTS_INVALID'],
  },
  {
    name: '图表 points 含 null 拒绝不抛',
    input: { core: parityCore, chart: { ...parityChart, points: [parityChart.points[0]!, null as unknown as VizGuardChart['points'][number], parityChart.points[1]!] }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID'],
  },
  {
    name: '图表 points 含数组与非对象元素拒绝不抛',
    input: { core: parityCore, chart: { ...parityChart, points: [parityChart.points[0]!, [] as unknown as VizGuardChart['points'][number], 'bad' as unknown as VizGuardChart['points'][number], parityChart.points[1]!] }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID'],
  },
  {
    name: '用例 points 含空对象拒绝不抛',
    input: { core: { ...parityCore, points: [parityCore.points[0]!, {} as unknown as VizGuardCore['points'][number], parityCore.points[1]!] }, chart: parityChart, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CORE_POINTS_INVALID'],
  },
  {
    name: '图表 points 缺坐标 y 拒绝不抛',
    input: { core: parityCore, chart: { ...parityChart, points: [{ ...parityChart.points[0]!, y: undefined as unknown as string }, parityChart.points[1]!] }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID', 'VIZ_POINT_MISSING:c1'],
  },
  {
    name: '网格 centers 含 null 拒绝不抛',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, centers: [parityGrid.centers[0]!, null as unknown as VizGuardGrid['centers'][number], parityGrid.centers[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTERS_INVALID'],
  },
  {
    name: '网格 centers 缺中心 ID 拒绝不抛',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, centers: [{ centerName: '中心一' } as unknown as VizGuardGrid['centers'][number], parityGrid.centers[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_MISSING:c1', 'VIZ_GRID_CENTERS_INVALID'],
  },
  {
    name: '网格 cells 含 null 拒绝不抛',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, cells: [parityGrid.cells[0]!, null as unknown as VizGuardGrid['cells'][number], parityGrid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELLS_INVALID'],
  },
  {
    name: '网格 cells 含非对象元素拒绝不抛',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, cells: [42 as unknown as VizGuardGrid['cells'][number], ...parityGrid.cells] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELLS_INVALID'],
  },
  {
    name: '网格 cells 缺坐标 y 拒绝不抛',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, cells: [{ x: 'c1', value: 10 } as unknown as VizGuardGrid['cells'][number], parityGrid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1', 'VIZ_GRID_CELLS_INVALID'],
  },
  {
    name: '网格缺格点保持 VIZ_GRID_CELL_MISSING 语义',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, cells: [parityGrid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: '合法边界：0 值与数值 0 坐标、稀疏背景保持通过',
    input: {
      core: {
        ...parityCore,
        encode: { x: 'center', y: 'value' },
        points: [{ centerId: 'z1', centerName: '零值中心', x: 0, y: 0, value: 0 }],
      },
      chart: {
        ...parityChart,
        encode: { x: 'center', y: 'value' },
        labels: { z1: '零值中心' },
        points: [{ centerId: 'z1', centerName: '零值中心', x: 0, y: 0, value: 0 }],
      },
      grid: {
        ...parityGrid,
        encode: { x: 'center', y: 'value' },
        centers: [{ centerId: 'z1', centerName: '零值中心' }],
        cells: [{ x: 0, y: 0, value: 0 }, { x: 'bg', y: 0, value: 0 }],
      },
    },
    checkedPoints: 1,
    ok: true,
    codes: [],
  },
  {
    name: '动态 dimension 非字符串（数值）拒绝不抛',
    input: { core: parityCore, chart: { ...parityChart, dimension: 42 as unknown as string }, grid: parityGrid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_DIMENSION_INVALID'],
  },
  {
    name: '动态 dimension 非字符串（symbol）拒绝不抛',
    input: { core: { ...parityCore, dimension: Symbol('dim') as unknown as string }, chart: parityChart, grid: parityGrid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_DIMENSION_INVALID'],
  },
  {
    name: '动态 dimension 非字符串（对象）拒绝不抛',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, dimension: { kind: 'center' } as unknown as string } },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_DIMENSION_INVALID'],
  },
  {
    name: '顶层 chart 非普通对象（数组）拒绝不抛',
    input: { core: parityCore, chart: [] as unknown as VizGuardChart, grid: parityGrid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_INPUT_INVALID'],
  },
  {
    name: '顶层 core 非普通对象（字符串）拒绝不抛',
    input: { core: 'bad' as unknown as VizGuardCore, chart: parityChart, grid: parityGrid },
    checkedPoints: 0,
    ok: false,
    codes: ['CORE_SOURCE_MISSING', 'VIZ_INPUT_INVALID'],
  },
  {
    name: '顶层 grid 非普通对象（数组）拒绝不抛',
    input: { core: parityCore, chart: parityChart, grid: [] as unknown as VizGuardGrid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_INPUT_INVALID'],
  },
  {
    name: 'chart.labels 为 null 拒绝不抛',
    input: { core: parityCore, chart: { ...parityChart, labels: null as unknown as Record<string, string> }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_LABELS_INVALID'],
  },
  {
    name: 'chart.labels 非普通对象（数组）拒绝不抛',
    input: { core: parityCore, chart: { ...parityChart, labels: [] as unknown as Record<string, string> }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_LABELS_INVALID'],
  },
  {
    name: 'chart.labels 非普通对象（字符串）拒绝不抛',
    input: { core: parityCore, chart: { ...parityChart, labels: '中心一' as unknown as Record<string, string> }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_LABELS_INVALID'],
  },
  {
    name: 'chart.labels 值非字符串拒绝不抛',
    input: { core: parityCore, chart: { ...parityChart, labels: { c1: '中心一', c2: 42 as unknown as string } }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_LABELS_INVALID'],
  },
  {
    name: '坐标非有限（图表 point x=Infinity）拒绝不抛',
    input: { core: parityCore, chart: { ...parityChart, points: [{ ...parityChart.points[0]!, x: Infinity }, parityChart.points[1]!] }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID', 'VIZ_POINT_MISSING:c1'],
  },
  {
    name: '坐标非有限（用例 point x=NaN）拒绝不抛',
    input: { core: { ...parityCore, points: [{ ...parityCore.points[0]!, x: NaN }, parityCore.points[1]!] }, chart: parityChart, grid: parityGrid },
    checkedPoints: 1,
    ok: false,
    codes: ['VIZ_CORE_POINTS_INVALID', 'VIZ_GRID_CENTER_UNEXPECTED:c1', 'VIZ_LABEL_UNKNOWN:c1', 'VIZ_UNEXPECTED_POINT:c1'],
  },
  {
    name: '数值非有限（网格 cell value=NaN）拒绝不抛',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, cells: [{ x: 'c1', y: 'score', value: NaN }, parityGrid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELLS_INVALID', 'VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: '坐标非有限（网格 cell x=Infinity）拒绝不抛',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, cells: [{ x: Infinity, y: 'score', value: 10 }, parityGrid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELLS_INVALID', 'VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: 'core.encode 为 null 拒绝不抛',
    input: { core: { ...parityCore, encode: null as unknown as VizEncode }, chart: parityChart, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED', 'VIZ_ENCODE_UNSUPPORTED'],
  },
  {
    name: 'core.encode 缺省拒绝不抛',
    input: { core: { ...parityCore, encode: undefined as unknown as VizEncode }, chart: parityChart, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED', 'VIZ_ENCODE_UNSUPPORTED'],
  },
  {
    name: 'core.encode 非对象（symbol）拒绝不抛',
    input: { core: { ...parityCore, encode: Symbol('enc') as unknown as VizEncode }, chart: parityChart, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED', 'VIZ_ENCODE_UNSUPPORTED'],
  },
  {
    name: 'chart.encode 非对象（字符串）拒绝不抛',
    input: { core: parityCore, chart: { ...parityChart, encode: 'x' as unknown as VizEncode }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'grid.encode 非对象（symbol）拒绝不抛',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, encode: Symbol('enc') as unknown as VizEncode } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: '空图：用例 points 为空数组拒绝不抛（核心零点不得通过）',
    input: {
      core: { ...parityCore, points: [] },
      chart: { ...parityChart, labels: undefined, points: [] },
      grid: { ...parityGrid, centers: [], cells: [] },
    },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_CORE_POINTS_EMPTY'],
  },
  {
    name: '网格 x 混型：用例 "1" 与网格 1 不互相命中（拒绝）',
    input: {
      core: { ...parityCore, points: [{ ...parityCore.points[0]!, x: '1' }, parityCore.points[1]!] },
      chart: { ...parityChart, points: [{ ...parityChart.points[0]!, x: '1' }, parityChart.points[1]!] },
      grid: { ...parityGrid, cells: [{ x: 1, y: 'score', value: 10 }, parityGrid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: '网格 y 混型：用例 1 与网格 "1" 不互相命中（拒绝）',
    input: {
      core: { ...parityCore, points: [{ ...parityCore.points[0]!, y: 1 }, parityCore.points[1]!] },
      chart: { ...parityChart, points: [{ ...parityChart.points[0]!, y: 1 }, parityChart.points[1]!] },
      grid: { ...parityGrid, cells: [{ x: 'c1', y: '1', value: 10 }, parityGrid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: '图表 x 混型：用例 "1" 与图表 1 判坐标不一致（拒绝）',
    input: {
      core: { ...parityCore, points: [{ ...parityCore.points[0]!, x: '1' }, parityCore.points[1]!] },
      chart: { ...parityChart, points: [{ ...parityChart.points[0]!, x: 1 }, parityChart.points[1]!] },
      grid: { ...parityGrid, cells: [{ x: '1', y: 'score', value: 10 }, parityGrid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_MISMATCH'],
  },
  {
    name: '图表 y 混型：用例 1 与图表 "1" 判坐标不一致（拒绝）',
    input: {
      core: { ...parityCore, points: [{ ...parityCore.points[0]!, y: 1 }, parityCore.points[1]!] },
      chart: { ...parityChart, points: [{ ...parityChart.points[0]!, y: '1' }, parityChart.points[1]!] },
      grid: { ...parityGrid, cells: [{ x: 'c1', y: 1, value: 10 }, parityGrid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_MISMATCH'],
  },
  {
    name: '同型正例：数值坐标 1/2 两端与网格一致通过',
    input: {
      core: { ...parityCore, points: [{ centerId: 'c1', centerName: '中心一', x: 1, y: 2, value: 10 }, parityCore.points[1]!] },
      chart: { ...parityChart, points: [{ centerId: 'c1', centerName: '中心一', x: 1, y: 2, value: 10 }, parityChart.points[1]!] },
      grid: { ...parityGrid, cells: [{ x: 1, y: 2, value: 10 }, parityGrid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '同型正例：字符串坐标 "1"/"2" 两端与网格一致通过',
    input: {
      core: { ...parityCore, points: [{ centerId: 'c1', centerName: '中心一', x: '1', y: '2', value: 10 }, parityCore.points[1]!] },
      chart: { ...parityChart, points: [{ centerId: 'c1', centerName: '中心一', x: '1', y: '2', value: 10 }, parityChart.points[1]!] },
      grid: { ...parityGrid, cells: [{ x: '1', y: '2', value: 10 }, parityGrid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '重复格点键保留原始 JSON 类型（数值 1 与字符串 "1" 不碰撞）',
    input: {
      core: { ...parityCore, points: [{ ...parityCore.points[0]!, x: 1 }, parityCore.points[1]!] },
      chart: { ...parityChart, points: [{ ...parityChart.points[0]!, x: 1 }, parityChart.points[1]!] },
      grid: { ...parityGrid, cells: [{ x: 1, y: 'score', value: 10 }, { x: 1, y: 'score', value: 10 }, parityGrid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_DUPLICATE:[1,"score"]'],
  },
  {
    name: '畸形假值非缺失：顶层 chart=0 判结构无效而非缺失',
    input: { core: parityCore, chart: 0 as unknown as VizGuardChart, grid: parityGrid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_INPUT_INVALID'],
  },
  {
    name: '畸形假值非缺失：顶层 grid="" 判结构无效而非缺失',
    input: { core: parityCore, chart: parityChart, grid: '' as unknown as VizGuardGrid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_INPUT_INVALID'],
  },
  {
    name: '畸形假值非缺失：网格 cell value=false 判无效而非合法零值',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, cells: [{ x: 'c1', y: 'score', value: false as unknown as number }, parityGrid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELLS_INVALID', 'VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: '畸形假值非缺失：图表 point x="" 空串判无效非缺失',
    input: { core: parityCore, chart: { ...parityChart, points: [{ ...parityChart.points[0]!, x: '' }, parityChart.points[1]!] }, grid: parityGrid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID', 'VIZ_POINT_MISSING:c1'],
  },
  {
    name: '畸形假值非缺失：网格 center centerName="" 判无效非缺失',
    input: { core: parityCore, chart: parityChart, grid: { ...parityGrid, centers: [{ centerId: 'c1', centerName: '' }, parityGrid.centers[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTERS_INVALID', 'VIZ_GRID_CENTER_MISSING:c1'],
  },
];

const normalizeParityCodes = (codes: readonly string[]): string[] => [...codes].sort();

for (const parityCase of parityCases) {
  test(`viz 两端同输入 parity（插件端）：${parityCase.name}`, () => {
    const result = validateVizSourceGuard({
      sourceCase: paritySourceCase,
      core: parityCase.input.core,
      chart: parityCase.input.chart,
      grid: parityCase.input.grid,
    });
    assert.equal(result.ok, parityCase.ok, result.reasonCodes.join(','));
    assert.equal(result.checkedPoints, parityCase.checkedPoints);
    assert.deepEqual(normalizeParityCodes(result.reasonCodes), normalizeParityCodes(parityCase.codes));
  });
}

test('EL15V11：网格单中心改名且图表标签正确时只报一条网格差异，不牵连图表', () => {
  const result = validateVizSourceGuard({
    sourceCase: paritySourceCase,
    core: parityCore,
    chart: parityChart,
    grid: { ...parityGrid, centers: [{ centerId: 'c1', centerName: '网格改名' }, parityGrid.centers[1]!] },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(normalizeParityCodes(result.reasonCodes), ['VIZ_LABEL_MISMATCH:c1']);
  assert.equal(result.differences.length, 1);
  assert.ok(!result.differences.join('|').includes('网格改名'), result.differences.join('|'));
});

test('viz 反向：畸形 points/centers/cells 不抛且分源 *_INVALID，不误判为空通过', () => {
  const coreBad = validateVizSourceGuard({
    sourceCase,
    core: { ...core, points: 42 as unknown as VizGuardCore['points'] },
    chart: { dimension: 'center', encode: core.encode, points: core.points },
    grid,
  });
  assert.equal(coreBad.ok, false);
  assert.ok(coreBad.reasonCodes.includes('VIZ_CORE_POINTS_INVALID'), coreBad.reasonCodes.join(','));
  assert.ok(coreBad.reasonCodes.includes('VIZ_UNEXPECTED_POINT:C1'), coreBad.reasonCodes.join(','));
  assert.ok(coreBad.differences.some((line) => line.includes('用例 points 非数组')), coreBad.differences.join('|'));

  const chartBad = validateVizSourceGuard({
    sourceCase,
    core,
    chart: { dimension: 'center', encode: core.encode, points: 42 as unknown as VizGuardChart['points'] },
    grid,
  });
  assert.equal(chartBad.ok, false);
  assert.ok(chartBad.reasonCodes.includes('VIZ_CHART_POINTS_INVALID'), chartBad.reasonCodes.join(','));
  assert.ok(chartBad.differences.some((line) => line.includes('图表 points 非数组')), chartBad.differences.join('|'));

  const centersBad = validateVizSourceGuard({
    sourceCase,
    core,
    chart: { dimension: 'center', encode: core.encode, points: core.points },
    grid: { ...grid, centers: [null, ...grid.centers] as unknown as VizGuardGrid['centers'] },
  });
  assert.equal(centersBad.ok, false);
  assert.ok(centersBad.reasonCodes.includes('VIZ_GRID_CENTERS_INVALID'), centersBad.reasonCodes.join(','));
  assert.ok(centersBad.differences.some((line) => line.includes('网格 centers 第 0 项无效：null')), centersBad.differences.join('|'));

  const cellsBad = validateVizSourceGuard({
    sourceCase,
    core,
    chart: { dimension: 'center', encode: core.encode, points: core.points },
    grid: { ...grid, cells: [null, ...grid.cells] as unknown as VizGuardGrid['cells'] },
  });
  assert.equal(cellsBad.ok, false);
  assert.ok(cellsBad.reasonCodes.includes('VIZ_GRID_CELLS_INVALID'), cellsBad.reasonCodes.join(','));
  assert.ok(cellsBad.differences.some((line) => line.includes('网格 cells 第 0 项无效：null')), cellsBad.differences.join('|'));
});

test('viz 结构先验：顶层 input 畸形、labels 畸形与 core.encode null 均拒绝且不抛', () => {
  const chartOk: VizGuardChart = { dimension: 'center', encode: core.encode, points: core.points };
  const badInput = [] as unknown as Parameters<typeof validateVizSourceGuard>[0];
  assert.doesNotThrow(() => validateVizSourceGuard(badInput));
  const arrayInput = validateVizSourceGuard(badInput);
  assert.equal(arrayInput.ok, false);
  assert.deepEqual([...arrayInput.reasonCodes].sort(), ['VIZ_INPUT_INVALID']);
  assert.equal(arrayInput.checkedPoints, 0);

  const nullInput = validateVizSourceGuard(null as unknown as Parameters<typeof validateVizSourceGuard>[0]);
  assert.equal(nullInput.ok, false);
  assert.deepEqual([...nullInput.reasonCodes].sort(), ['SOURCE_CASE_MISSING', 'VIZ_INPUT_MISSING']);

  const labelsNull = validateVizSourceGuard({ sourceCase, core, chart: { ...chartOk, labels: null as unknown as Record<string, string> }, grid });
  assert.equal(labelsNull.ok, false);
  assert.deepEqual([...labelsNull.reasonCodes], ['VIZ_CHART_LABELS_INVALID']);
  assert.ok(labelsNull.differences.some((line) => line.includes('图表 labels 非普通对象：null')), labelsNull.differences.join('|'));

  const labelsValue = validateVizSourceGuard({ sourceCase, core, chart: { ...chartOk, labels: { C1: '中心一', C2: 7 as unknown as string } }, grid });
  assert.equal(labelsValue.ok, false);
  assert.deepEqual([...labelsValue.reasonCodes], ['VIZ_CHART_LABELS_INVALID']);
  assert.ok(labelsValue.differences.some((line) => line.includes('图表 labels 含非字符串标签值')), labelsValue.differences.join('|'));

  const encodeNull = validateVizSourceGuard({ sourceCase, core: { ...core, encode: null as unknown as VizEncode }, chart: chartOk, grid });
  assert.equal(encodeNull.ok, false);
  assert.deepEqual([...encodeNull.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED', 'VIZ_ENCODE_UNSUPPORTED']);
  assert.ok(encodeNull.differences.some((line) => line.includes('encode 维度不支持：null')), encodeNull.differences.join('|'));

  const dimensionSymbol = validateVizSourceGuard({ sourceCase, core, chart: { ...chartOk, dimension: Symbol('dim') as unknown as string }, grid });
  assert.equal(dimensionSymbol.ok, false);
  assert.deepEqual([...dimensionSymbol.reasonCodes], ['VIZ_DIMENSION_INVALID']);
  assert.equal(dimensionSymbol.checkedPoints, 0);

  const gridCellNonFinite = validateVizSourceGuard({
    sourceCase,
    core,
    chart: chartOk,
    grid: { ...grid, cells: [{ x: '中心一', y: 'value', value: Number.NaN }, { x: '中心二', y: 'value', value: 7 }] },
  });
  assert.equal(gridCellNonFinite.ok, false);
  assert.ok(gridCellNonFinite.reasonCodes.includes('VIZ_GRID_CELLS_INVALID'), gridCellNonFinite.reasonCodes.join(','));

  const emptyCore = validateVizSourceGuard({
    sourceCase,
    core: { ...core, points: [] },
    chart: { dimension: 'center', encode: core.encode, points: [] },
    grid: { ...grid, centers: [], cells: [] },
  });
  assert.equal(emptyCore.ok, false);
  assert.deepEqual([...emptyCore.reasonCodes], ['VIZ_CORE_POINTS_EMPTY']);
  assert.equal(emptyCore.checkedPoints, 0);
  assert.ok(emptyCore.differences.some((line) => line.includes('核心零点不得通过')), emptyCore.differences.join('|'));

  const mixedChartX = validateVizSourceGuard({
    sourceCase,
    core: { ...core, points: [{ ...core.points[0]!, x: '1' }, core.points[1]!] },
    chart: { dimension: 'center', encode: core.encode, points: [{ ...core.points[0]!, x: 1 }, core.points[1]!] },
    grid: { ...grid, cells: [{ x: '1', y: 'value', value: 12 }, { x: '中心二', y: 'value', value: 7 }] },
  });
  assert.equal(mixedChartX.ok, false);
  assert.deepEqual([...mixedChartX.reasonCodes], ['VIZ_COORDINATE_MISMATCH']);
  assert.ok(mixedChartX.differences.some((line) => line.includes('期望 ("1","value")，实际 (1,"value")')), mixedChartX.differences.join('|'));

  const mixedGridX = validateVizSourceGuard({
    sourceCase,
    core: { ...core, points: [{ ...core.points[0]!, x: '1' }, core.points[1]!] },
    chart: { dimension: 'center', encode: core.encode, points: [{ ...core.points[0]!, x: '1' }, core.points[1]!] },
    grid: { ...grid, cells: [{ x: 1, y: 'value', value: 12 }, { x: '中心二', y: 'value', value: 7 }] },
  });
  assert.equal(mixedGridX.ok, false);
  assert.deepEqual([...mixedGridX.reasonCodes], ['VIZ_GRID_CELL_MISSING:C1']);
  assert.ok(mixedGridX.differences.some((line) => line.includes('网格缺格点 ("1","value")')), mixedGridX.differences.join('|'));

  const falsyTop = validateVizSourceGuard({
    sourceCase,
    core,
    chart: chartOk,
    grid: 0 as unknown as VizGuardGrid,
  });
  assert.equal(falsyTop.ok, false);
  assert.deepEqual([...falsyTop.reasonCodes], ['VIZ_INPUT_INVALID']);
});
