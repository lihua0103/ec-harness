import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DVP_SCENARIO_REUSE_FORBIDDEN,
  buildSourceCase,
  validatePluginScenarioDeclarations,
  validateVizSourceCase,
  type VizChart,
  type VizCore,
  type VizEncode,
  type VizGrid,
} from '../src/scenarios/plugin-source-cases.js';
import { SCENARIOS_V1 } from '../src/scenarios/scenarios.v1.js';
import { templateScenario } from '../src/scenarios/templates.v1.js';
import { parseScenario } from '../src/scenarios/scenario-schema.js';
import { createBuiltinScenarioRegistry, createScenarioRegistry, loadBuiltinScenarios } from '../src/scenarios/scenario-registry.js';
import { matchScenario } from '../src/scenarios/scenario-match.js';
import { PlatformError } from '../src/registry.js';

// EL-15：dm-viz 生产专属可视化场景 viz.produce 的内建声明、唯一/可选择与 DVP 防复制回归；
// 只使用合成夹具，不引用真实项目数据。

const scenarioById = (id: string) => {
  const found = SCENARIOS_V1.find((item) => item.id === id);
  assert.ok(found, `builtin scenario ${id} must exist`);
  return found;
};
const errorCode = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const KNOWN_ROLES = [
  'clinical.dm-programmer', 'clinical.dm', 'clinical.dm-lead', 'clinical.dbd',
  'clinical.stats', 'clinical.medical', 'clinical.qc', 'clinical.pm',
];

test('viz.produce 内置声明唯一、封闭解析通过且核验保持 pending', () => {
  const matches = SCENARIOS_V1.filter((item) => item.id === 'viz.produce');
  assert.equal(matches.length, 1, 'viz.produce 在内置声明中唯一');
  const viz = matches[0]!;
  assert.deepEqual(viz.apps, ['ec.viz']);
  assert.equal(viz.planningMode, 'autonomous');
  assert.equal(viz.defaultFormation, undefined);
  assert.equal(viz.requiredRoles, undefined);
  assert.equal(viz.allowedRoles, undefined);
  assert.deepEqual(viz.independenceConstraints, {
    reviewerMustDifferFromWritingRoles: true,
    reviewerMustBePeerRun: true,
  });
  assert.equal(viz.defaultAutonomy, 'A1');
  assert.equal(viz.verification.status, 'pending', '业务与 QA 核验未发生，不得写成已核验');
  assert.equal(parseScenario(viz).id, 'viz.produce');

  const registry = createScenarioRegistry({ roleExists: (roleId) => KNOWN_ROLES.includes(roleId) });
  loadBuiltinScenarios(registry);
  assert.ok(registry.has('viz.produce'));
  assert.throws(
    () => registry.register(viz, { purpose: 'evaluation' }),
    errorCode('SCENARIO_DUPLICATE'),
  );
  assert.throws(
    () => registry.register({ ...viz, id: 'viz.produce-copy' }, { purpose: 'production' }),
    errorCode('SCENARIO_UNVERIFIED'),
  );
});

test('viz.produce 可选择：按应用×工件与显式声明均唯一命中', () => {
  const registry = createBuiltinScenarioRegistry();
  const matched = matchScenario(registry, { appId: 'ec.viz', inputArtifactTypes: ['viz_trend_data'] });
  assert.equal(matched.scenario?.id, 'viz.produce');
  assert.equal(matched.match, 'matched');
  assert.equal(matched.formation, 'autonomous');
  const declared = matchScenario(registry, {
    appId: 'ec.viz',
    inputArtifactTypes: [],
    declaredScenarioId: 'viz.produce',
  });
  assert.equal(declared.scenario?.id, 'viz.produce');
  assert.equal(declared.match, 'declared');
  const unknownArtifact = matchScenario(registry, { appId: 'ec.viz', inputArtifactTypes: ['other_artifact'] });
  assert.equal(unknownArtifact.scenario, null);
  assert.equal(unknownArtifact.annotation, 'SCENARIO_FALLBACK_APP_DEFAULT');
});

test('viz.produce 过防复制校验；复制 DVP 场景、合著结构或专有标识被拒', () => {
  const viz = scenarioById('viz.produce');
  const own = validatePluginScenarioDeclarations({ plugin: 'dm-viz', scenario: viz });
  assert.equal(own.ok, true, own.differences.join('; '));
  assert.deepEqual(own.reasonCodes, []);

  const copiedScenario = validatePluginScenarioDeclarations({
    plugin: 'dm-viz',
    scenario: templateScenario('dvp.produce')!,
  });
  assert.equal(copiedScenario.ok, false);
  assert.ok(copiedScenario.reasonCodes.includes(DVP_SCENARIO_REUSE_FORBIDDEN));

  const copiedStructure = validatePluginScenarioDeclarations({
    plugin: 'dm-viz',
    scenario: { ...viz, id: 'viz.copied', coauthorStructure: templateScenario('dvp.produce')!.coauthorStructure },
  });
  assert.equal(copiedStructure.ok, false);
  assert.ok(copiedStructure.reasonCodes.includes(DVP_SCENARIO_REUSE_FORBIDDEN));
  assert.ok(copiedStructure.differences.some((line) => line.includes('合著结构直接复制')));

  const dvpTokens = validatePluginScenarioDeclarations({
    plugin: 'dm-viz',
    scenario: { ...viz, inputArtifacts: ['dvp_check_sheet'], deliverables: ['规则诊断'] },
  });
  assert.equal(dvpTokens.ok, false);
  assert.ok(dvpTokens.reasonCodes.includes(DVP_SCENARIO_REUSE_FORBIDDEN));
});

const trace = { sourceEventId: 'evt-syn-viz', caseId: 'case-syn-viz', sourceVersion: '2026.12.23-1', projectScope: 'project-syn-viz' };
const core: VizCore = {
  ...trace,
  chartId: 'chart-syn-viz',
  dimension: 'center',
  encode: { x: 'center', y: 'value', series: 'period' },
  points: [
    { centerId: 'c1', centerName: '中心一', x: 'c1', y: 'score', value: 10 },
    { centerId: 'c2', centerName: '中心二', x: 'c2', y: 'score', value: 20 },
  ],
};
const chart: VizChart = {
  chartId: 'chart-syn-viz',
  dimension: 'center',
  encode: { x: 'center', y: 'value', series: 'period' },
  labels: { c1: '中心一', c2: '中心二' },
  points: core.points.map((point) => ({ ...point })),
};
const grid: VizGrid = {
  dimension: 'center',
  encode: { x: 'center', y: 'value', series: 'period' },
  centers: [{ centerId: 'c1', centerName: '中心一' }, { centerId: 'c2', centerName: '中心二' }],
  cells: [{ x: 'c1', y: 'score', value: 10 }, { x: 'c2', y: 'score', value: 20 }],
};

test('viz.produce 交付与来源网格/标签/编码逐点核对，不支持的主体类型按缺口拒绝', () => {
  const viz = scenarioById('viz.produce');
  assert.deepEqual(viz.deliverables, ['图表配置（数据集/规格/布局）', '图表页', '验收证据']);

  const sourceCase = buildSourceCase(trace);
  const positive = validateVizSourceCase({ core, sourceCase, chart, grid });
  assert.equal(positive.ok, true, positive.reasonCodes.join(','));
  assert.equal(positive.checkedPoints, 2);

  const labelSwapped = validateVizSourceCase({
    core,
    sourceCase,
    chart: { ...chart, labels: { c1: '中心二', c2: '中心一' } },
    grid,
  });
  assert.equal(labelSwapped.ok, false);
  assert.ok(labelSwapped.reasonCodes.includes('VIZ_LABEL_SWAPPED:c1'), labelSwapped.reasonCodes.join(','));

  const encodeSwapped = validateVizSourceCase({
    core,
    sourceCase,
    chart: { ...chart, encode: { x: 'value', y: 'center', series: 'period' } },
    grid,
  });
  assert.equal(encodeSwapped.ok, false);
  assert.ok(encodeSwapped.reasonCodes.includes('VIZ_ENCODE_TAMPERED'), encodeSwapped.reasonCodes.join(','));

  // 2026-12-27：维度解释是开放词表——业务维度三方一致即通过，不再用写死清单拒绝。
  const subjectDimension = validateVizSourceCase({
    core: { ...core, dimension: 'subject' },
    sourceCase,
    chart: { ...chart, dimension: 'subject' },
    grid: { ...grid, dimension: 'subject' },
  });
  assert.equal(subjectDimension.ok, true, subjectDimension.reasonCodes.join(','));
  const malformedDimension = validateVizSourceCase({
    core: { ...core, dimension: 'a'.repeat(65) },
    sourceCase,
    chart: { ...chart, dimension: 'a'.repeat(65) },
    grid: { ...grid, dimension: 'a'.repeat(65) },
  });
  assert.equal(malformedDimension.ok, false);
  assert.ok(malformedDimension.reasonCodes.includes('VIZ_DIMENSION_INVALID'), malformedDimension.reasonCodes.join(','));
});

test('viz 来源：按 core 中心集合拒绝未知标签与额外网格中心，合法稀疏背景格保留', () => {
  const sourceCase = buildSourceCase(trace);
  const unknownLabel = validateVizSourceCase({
    core,
    sourceCase,
    chart: { ...chart, labels: { c1: '中心一', c2: '中心二', c9: '幽灵中心' } },
    grid,
  });
  assert.equal(unknownLabel.ok, false);
  assert.ok(unknownLabel.reasonCodes.includes('VIZ_LABEL_UNKNOWN:c9'), unknownLabel.reasonCodes.join(','));

  const extraCenter = validateVizSourceCase({
    core,
    sourceCase,
    chart: { ...chart, labels: { c1: '中心一', c2: '中心二', c9: '幽灵中心' } },
    grid: { ...grid, centers: [...grid.centers, { centerId: 'c9', centerName: '幽灵中心' }] },
  });
  assert.equal(extraCenter.ok, false);
  assert.ok(extraCenter.reasonCodes.includes('VIZ_GRID_CENTER_UNEXPECTED:c9'), extraCenter.reasonCodes.join(','));
  assert.ok(extraCenter.reasonCodes.includes('VIZ_LABEL_UNKNOWN:c9'), extraCenter.reasonCodes.join(','));

  const sparse = validateVizSourceCase({
    core,
    sourceCase,
    chart,
    grid: { ...grid, cells: [...grid.cells, { x: 'bg', y: 'bg', value: 0 }] },
  });
  assert.equal(sparse.ok, true, sparse.reasonCodes.join(','));
});

test('EL15V10：单中心标签改写判 MISMATCH 不误标互换且差异不回显标签值', () => {
  const sourceCase = buildSourceCase(trace);
  const result = validateVizSourceCase({
    core,
    sourceCase,
    chart: { ...chart, labels: { c1: '泄露探针标签', c2: '中心二' } },
    grid,
  });
  assert.equal(result.ok, false);
  assert.deepEqual([...result.reasonCodes], ['VIZ_LABEL_MISMATCH:c1']);
  assert.ok(!result.differences.join('|').includes('泄露探针标签'), result.differences.join('|'));
  assert.ok(!result.differences.join('|').includes('中心一'), result.differences.join('|'));
});

test('viz 来源：跨中心成对坐标互换判 SWAPPED，单向错位判 MISMATCH', () => {
  const sourceCase = buildSourceCase(trace);
  const pairSwapped = validateVizSourceCase({
    core,
    sourceCase,
    chart: {
      ...chart,
      points: [
        { ...core.points[0]!, x: 'c2', y: 'score' },
        { ...core.points[1]!, x: 'c1', y: 'score' },
      ],
    },
    grid,
  });
  assert.equal(pairSwapped.ok, false);
  assert.ok(pairSwapped.reasonCodes.includes('VIZ_COORDINATE_SWAPPED'), pairSwapped.reasonCodes.join(','));
  assert.ok(!pairSwapped.reasonCodes.includes('VIZ_COORDINATE_MISMATCH'), pairSwapped.reasonCodes.join(','));

  const oneWay = validateVizSourceCase({
    core,
    sourceCase,
    chart: {
      ...chart,
      points: [
        { ...core.points[0]!, x: 'c2', y: 'score' },
        { ...core.points[1]! },
      ],
    },
    grid,
  });
  assert.equal(oneWay.ok, false);
  assert.ok(oneWay.reasonCodes.includes('VIZ_COORDINATE_MISMATCH'), oneWay.reasonCodes.join(','));
  assert.ok(!oneWay.reasonCodes.includes('VIZ_COORDINATE_SWAPPED'), oneWay.reasonCodes.join(','));
});

test('viz 来源：图表数值与独立格点交叉复核；重复中心/格点/数据点显式拒绝', () => {
  const sourceCase = buildSourceCase(trace);
  const crossCheck = validateVizSourceCase({
    core,
    sourceCase,
    chart: { ...chart, points: [{ ...core.points[0]!, value: 99 }, { ...core.points[1]! }] },
    grid,
  });
  assert.equal(crossCheck.ok, false);
  assert.ok(crossCheck.reasonCodes.includes('VIZ_VALUE_MISMATCH:c1'), crossCheck.reasonCodes.join(','));
  assert.ok(crossCheck.reasonCodes.includes('VIZ_GRID_VALUE_MISMATCH:c1'), crossCheck.reasonCodes.join(','));

  const duplicateCenter = validateVizSourceCase({
    core,
    sourceCase,
    chart,
    grid: { ...grid, centers: [...grid.centers, { centerId: 'c1', centerName: '中心一' }] },
  });
  assert.ok(duplicateCenter.reasonCodes.includes('VIZ_GRID_CENTER_DUPLICATE:c1'), duplicateCenter.reasonCodes.join(','));

  const duplicateCell = validateVizSourceCase({
    core,
    sourceCase,
    chart,
    grid: { ...grid, cells: [...grid.cells, { x: 'c1', y: 'score', value: 10 }] },
  });
  assert.ok(duplicateCell.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["c1","score"]'), duplicateCell.reasonCodes.join(','));

  const duplicateChartPoint = validateVizSourceCase({
    core,
    sourceCase,
    chart: { ...chart, points: [...chart.points, { ...chart.points[0]! }] },
    grid,
  });
  assert.ok(duplicateChartPoint.reasonCodes.includes('VIZ_POINT_DUPLICATE:c1'), duplicateChartPoint.reasonCodes.join(','));

  const duplicateCorePoint = validateVizSourceCase({
    core: { ...core, points: [...core.points, { ...core.points[0]! }] },
    sourceCase,
    chart,
    grid,
  });
  assert.ok(duplicateCorePoint.reasonCodes.includes('VIZ_POINT_DUPLICATE:c1'), duplicateCorePoint.reasonCodes.join(','));
});

test('viz 来源：格点复合键按 JSON 元组无歧义，分隔符坐标不碰撞', () => {
  const sourceCase = buildSourceCase(trace);
  const sepCore: VizCore = {
    ...trace,
    chartId: 'chart-sep',
    dimension: 'center',
    encode: { x: 'center', y: 'value' },
    points: [
      { centerId: 's1', centerName: '中心甲', x: 'a\u001fb', y: 'c', value: 1 },
      { centerId: 's2', centerName: '中心乙', x: 'a', y: 'b\u001fc', value: 2 },
    ],
  };
  // 旧 `${x}\u001f${y}` 拼接下两格点同键（a\u001fb\u001fc）。
  const sepGrid: VizGrid = {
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
  const sepChart: VizChart = {
    chartId: 'chart-sep',
    dimension: 'center',
    encode: { x: 'center', y: 'value' },
    points: sepCore.points.map((point) => ({ ...point })),
  };
  const positive = validateVizSourceCase({ core: sepCore, sourceCase, chart: sepChart, grid: sepGrid });
  assert.equal(positive.ok, true, positive.reasonCodes.join(','));
  assert.equal(positive.checkedPoints, 2);

  const duplicateCell = validateVizSourceCase({
    core: sepCore,
    sourceCase,
    chart: sepChart,
    grid: { ...sepGrid, cells: [...sepGrid.cells, { x: 'a\u001fb', y: 'c', value: 1 }] },
  });
  assert.equal(duplicateCell.ok, false);
  assert.ok(duplicateCell.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["a\\u001fb","c"]'), duplicateCell.reasonCodes.join(','));
});

test('viz 来源：正式校验缺失/ null 维度与 encode 单独判缺失，不误报篡改且不抛错', () => {
  const sourceCase = buildSourceCase(trace);
  const missingDimension = validateVizSourceCase({ core, sourceCase, chart: { ...chart, dimension: undefined }, grid });
  assert.equal(missingDimension.ok, false);
  assert.deepEqual([...missingDimension.reasonCodes].sort(), ['VIZ_DIMENSION_MISSING']);
  const missingEncode = validateVizSourceCase({ core, sourceCase, chart: { ...chart, encode: undefined }, grid });
  assert.deepEqual([...missingEncode.reasonCodes].sort(), ['VIZ_ENCODE_MISSING']);
  const bothMissing = validateVizSourceCase({ core, sourceCase, chart: { chartId: chart.chartId, points: chart.points }, grid });
  assert.deepEqual([...bothMissing.reasonCodes].sort(), ['VIZ_DIMENSION_MISSING', 'VIZ_ENCODE_MISSING']);
  const nullDimension = validateVizSourceCase({
    core,
    sourceCase,
    chart: { ...chart, dimension: null as unknown as string },
    grid,
  });
  assert.deepEqual([...nullDimension.reasonCodes].sort(), ['VIZ_DIMENSION_MISSING']);
  const nullEncode = validateVizSourceCase({
    core,
    sourceCase,
    chart: { ...chart, encode: null as unknown as VizEncode },
    grid,
  });
  assert.deepEqual([...nullEncode.reasonCodes].sort(), ['VIZ_ENCODE_MISSING']);
  const bothNull = validateVizSourceCase({
    core,
    sourceCase,
    chart: { chartId: chart.chartId, dimension: null as unknown as string, encode: null as unknown as VizEncode, points: chart.points },
    grid,
  });
  assert.deepEqual([...bothNull.reasonCodes].sort(), ['VIZ_DIMENSION_MISSING', 'VIZ_ENCODE_MISSING']);
  const explicitMismatch = validateVizSourceCase({ core, sourceCase, chart: { ...chart, dimension: 'visit' }, grid });
  assert.deepEqual([...explicitMismatch.reasonCodes].sort(), ['VIZ_DIMENSION_MISMATCH']);
});

test('viz 来源：encode 互换标注两端一致，新增/缺 y/不完整交换不误标，可选网格 null 与非数组不抛', () => {
  const sourceCase = buildSourceCase(trace);
  const guard = (chartOverride: VizChart, coreOverride: VizCore = core, gridOverride: VizGrid = grid) =>
    validateVizSourceCase({ core: coreOverride, sourceCase, chart: chartOverride, grid: gridOverride });
  const noSeriesCore: VizCore = { ...core, encode: { x: 'center', y: 'value' } };
  const noSeriesGrid: VizGrid = { ...grid, encode: noSeriesCore.encode };
  const addedSeries = guard({ ...chart, encode: { x: 'center', y: 'value', series: 'center' } }, noSeriesCore, noSeriesGrid);
  assert.deepEqual([...addedSeries.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(addedSeries.differences.some((line) => line.includes('encode 被改写：')), addedSeries.differences.join('|'));
  assert.ok(!addedSeries.differences.some((line) => line.includes('系列互换') || line.includes('x/y 互换')), addedSeries.differences.join('|'));

  const missingY = guard({ ...chart, encode: { x: 'center' } as unknown as VizEncode });
  assert.deepEqual([...missingY.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(!missingY.differences.some((line) => line.includes('互换')), missingY.differences.join('|'));

  const incompleteXy = guard({ ...chart, encode: { x: 'value', y: 'value', series: 'period' } });
  assert.deepEqual([...incompleteXy.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(!incompleteXy.differences.some((line) => line.includes('x/y 互换')), incompleteXy.differences.join('|'));

  const realXy = guard({ ...chart, encode: { x: 'value', y: 'center', series: 'period' } });
  assert.deepEqual([...realXy.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(realXy.differences.some((line) => line.includes('（x/y 互换）')), realXy.differences.join('|'));

  const incompleteSeries = guard({ ...chart, encode: { x: 'center', y: 'value', series: 'center' } });
  assert.deepEqual([...incompleteSeries.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(!incompleteSeries.differences.some((line) => line.includes('系列互换')), incompleteSeries.differences.join('|'));

  const realSeries = guard({ ...chart, encode: { x: 'period', y: 'value', series: 'center' } });
  assert.deepEqual([...realSeries.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(realSeries.differences.some((line) => line.includes('（系列互换）')), realSeries.differences.join('|'));

  const sameAxisCore: VizCore = { ...core, encode: { x: 'center', y: 'center', series: 'period' } };
  const sameAxisChanged = guard({ ...chart, encode: { x: 'center', y: 'center', series: 'value' } }, sameAxisCore, { ...grid, encode: sameAxisCore.encode });
  assert.deepEqual([...sameAxisChanged.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED']);
  assert.ok(!sameAxisChanged.differences.some((line) => line.includes('x/y 互换')), sameAxisChanged.differences.join('|'));

  const nullGrid = guard(chart, core, { ...grid, dimension: null as unknown as string, encode: null as unknown as VizEncode });
  assert.equal(nullGrid.ok, true, nullGrid.reasonCodes.join(','));
  const invalidCenters = guard(chart, core, { ...grid, centers: {} as unknown as VizGrid['centers'] });
  assert.equal(invalidCenters.ok, false);
  assert.ok(invalidCenters.reasonCodes.includes('VIZ_GRID_CENTERS_INVALID'), invalidCenters.reasonCodes.join(','));
  assert.ok(invalidCenters.differences.some((line) => line.includes('网格 centers 非数组')), invalidCenters.differences.join('|'));
  const invalidCells = guard(chart, core, { ...grid, cells: {} as unknown as VizGrid['cells'] });
  assert.equal(invalidCells.ok, false);
  assert.ok(invalidCells.reasonCodes.includes('VIZ_GRID_CELLS_INVALID'), invalidCells.reasonCodes.join(','));
  assert.ok(invalidCells.differences.some((line) => line.includes('网格 cells 非数组')), invalidCells.differences.join('|'));
});

test('viz 来源：畸形 points/centers/cells 不抛且分源 *_INVALID，不误判为空通过', () => {
  const sourceCase = buildSourceCase(trace);
  const coreBad = validateVizSourceCase({
    core: { ...core, points: 42 as unknown as VizCore['points'] },
    sourceCase,
    chart,
    grid,
  });
  assert.equal(coreBad.ok, false);
  assert.ok(coreBad.reasonCodes.includes('VIZ_CORE_POINTS_INVALID'), coreBad.reasonCodes.join(','));
  assert.ok(coreBad.reasonCodes.includes('VIZ_UNEXPECTED_POINT:c1'), coreBad.reasonCodes.join(','));
  assert.ok(coreBad.differences.some((line) => line.includes('用例 points 非数组')), coreBad.differences.join('|'));

  const chartBad = validateVizSourceCase({
    core,
    sourceCase,
    chart: { ...chart, points: 42 as unknown as VizChart['points'] },
    grid,
  });
  assert.equal(chartBad.ok, false);
  assert.ok(chartBad.reasonCodes.includes('VIZ_CHART_POINTS_INVALID'), chartBad.reasonCodes.join(','));
  assert.ok(chartBad.differences.some((line) => line.includes('图表 points 非数组')), chartBad.differences.join('|'));

  const centersBad = validateVizSourceCase({
    core,
    sourceCase,
    chart,
    grid: { ...grid, centers: [null, ...grid.centers] as unknown as VizGrid['centers'] },
  });
  assert.equal(centersBad.ok, false);
  assert.ok(centersBad.reasonCodes.includes('VIZ_GRID_CENTERS_INVALID'), centersBad.reasonCodes.join(','));
  assert.ok(centersBad.differences.some((line) => line.includes('网格 centers 第 0 项无效：null')), centersBad.differences.join('|'));

  const cellsBad = validateVizSourceCase({
    core,
    sourceCase,
    chart,
    grid: { ...grid, cells: [null, ...grid.cells] as unknown as VizGrid['cells'] },
  });
  assert.equal(cellsBad.ok, false);
  assert.ok(cellsBad.reasonCodes.includes('VIZ_GRID_CELLS_INVALID'), cellsBad.reasonCodes.join(','));
  assert.ok(cellsBad.differences.some((line) => line.includes('网格 cells 第 0 项无效：null')), cellsBad.differences.join('|'));
});

test('viz 来源结构先验：顶层畸形、labels 畸形、非有限坐标/数值与 core.encode null 均拒绝且不抛', () => {
  const sourceCase = buildSourceCase(trace);
  const badInput = [] as unknown as Parameters<typeof validateVizSourceCase>[0];
  assert.doesNotThrow(() => validateVizSourceCase(badInput));
  const arrayInput = validateVizSourceCase(badInput);
  assert.equal(arrayInput.ok, false);
  assert.deepEqual([...arrayInput.reasonCodes].sort(), ['VIZ_INPUT_INVALID']);
  assert.equal(arrayInput.checkedPoints, 0);

  const nullInput = validateVizSourceCase(null as unknown as Parameters<typeof validateVizSourceCase>[0]);
  assert.equal(nullInput.ok, false);
  assert.deepEqual([...nullInput.reasonCodes].sort(), ['SOURCE_CASE_MISSING', 'VIZ_INPUT_MISSING']);

  const labelsNull = validateVizSourceCase({ core, sourceCase, chart: { ...chart, labels: null as unknown as Record<string, string> }, grid });
  assert.equal(labelsNull.ok, false);
  assert.deepEqual([...labelsNull.reasonCodes], ['VIZ_CHART_LABELS_INVALID']);
  assert.ok(labelsNull.differences.some((line) => line.includes('图表 labels 非普通对象：null')), labelsNull.differences.join('|'));

  const labelsValue = validateVizSourceCase({ core, sourceCase, chart: { ...chart, labels: { c1: '中心一', c2: 7 as unknown as string } }, grid });
  assert.equal(labelsValue.ok, false);
  assert.deepEqual([...labelsValue.reasonCodes], ['VIZ_CHART_LABELS_INVALID']);
  assert.ok(labelsValue.differences.some((line) => line.includes('图表 labels 含非字符串标签值')), labelsValue.differences.join('|'));

  const encodeNull = validateVizSourceCase({ core: { ...core, encode: null as unknown as VizEncode }, sourceCase, chart, grid });
  assert.equal(encodeNull.ok, false);
  assert.deepEqual([...encodeNull.reasonCodes].sort(), ['VIZ_ENCODE_TAMPERED', 'VIZ_ENCODE_UNSUPPORTED']);
  assert.ok(encodeNull.differences.some((line) => line.includes('encode 维度不支持：null')), encodeNull.differences.join('|'));

  const dimensionSymbol = validateVizSourceCase({ core, sourceCase, chart: { ...chart, dimension: Symbol('dim') as unknown as string }, grid });
  assert.equal(dimensionSymbol.ok, false);
  assert.deepEqual([...dimensionSymbol.reasonCodes], ['VIZ_DIMENSION_INVALID']);
  assert.equal(dimensionSymbol.checkedPoints, 0);

  const gridCellNonFinite = validateVizSourceCase({
    core,
    sourceCase,
    chart,
    grid: { ...grid, cells: [{ x: 'c1', y: 'score', value: Number.NaN }, { x: 'c2', y: 'score', value: 20 }] },
  });
  assert.equal(gridCellNonFinite.ok, false);
  assert.ok(gridCellNonFinite.reasonCodes.includes('VIZ_GRID_CELLS_INVALID'), gridCellNonFinite.reasonCodes.join(','));

  const emptyCore = validateVizSourceCase({
    core: { ...core, points: [] },
    sourceCase,
    chart: { ...chart, labels: undefined, points: [] },
    grid: { ...grid, centers: [], cells: [] },
  });
  assert.equal(emptyCore.ok, false);
  assert.deepEqual([...emptyCore.reasonCodes], ['VIZ_CORE_POINTS_EMPTY']);
  assert.equal(emptyCore.checkedPoints, 0);
  assert.ok(emptyCore.differences.some((line) => line.includes('核心零点不得通过')), emptyCore.differences.join('|'));

  const mixedChartX = validateVizSourceCase({
    core: { ...core, points: [{ ...core.points[0]!, x: '1' }, core.points[1]!] },
    sourceCase,
    chart: { ...chart, points: [{ ...chart.points[0]!, x: 1 }, chart.points[1]!] },
    grid: { ...grid, cells: [{ x: '1', y: 'score', value: 10 }, grid.cells[1]!] },
  });
  assert.equal(mixedChartX.ok, false);
  assert.deepEqual([...mixedChartX.reasonCodes], ['VIZ_COORDINATE_MISMATCH']);
  assert.ok(mixedChartX.differences.some((line) => line.includes('期望 ("1","score")，实际 (1,"score")')), mixedChartX.differences.join('|'));

  const mixedGridX = validateVizSourceCase({
    core: { ...core, points: [{ ...core.points[0]!, x: '1' }, core.points[1]!] },
    sourceCase,
    chart: { ...chart, points: [{ ...chart.points[0]!, x: '1' }, chart.points[1]!] },
    grid: { ...grid, cells: [{ x: 1, y: 'score', value: 10 }, grid.cells[1]!] },
  });
  assert.equal(mixedGridX.ok, false);
  assert.deepEqual([...mixedGridX.reasonCodes], ['VIZ_GRID_CELL_MISSING:c1']);
  assert.ok(mixedGridX.differences.some((line) => line.includes('网格缺格点 ("1","score")')), mixedGridX.differences.join('|'));

  const falsyTop = validateVizSourceCase({
    core,
    sourceCase,
    chart,
    grid: 0 as unknown as VizGrid,
  });
  assert.equal(falsyTop.ok, false);
  assert.deepEqual([...falsyTop.reasonCodes], ['VIZ_INPUT_INVALID']);
});

test('viz 来源：逗号坐标按 JSON 元组区分，两格共存且重复码无歧义', () => {
  const sourceCase = buildSourceCase(trace);
  const commaCore: VizCore = {
    ...trace,
    chartId: 'chart-comma',
    dimension: 'center',
    encode: { x: 'center', y: 'value' },
    points: [
      { centerId: 'k1', centerName: '中心甲', x: 'a,b', y: 'c', value: 1 },
      { centerId: 'k2', centerName: '中心乙', x: 'a', y: 'b,c', value: 2 },
    ],
  };
  const commaGrid: VizGrid = {
    dimension: 'center',
    encode: { x: 'center', y: 'value' },
    centers: [{ centerId: 'k1', centerName: '中心甲' }, { centerId: 'k2', centerName: '中心乙' }],
    cells: [{ x: 'a,b', y: 'c', value: 1 }, { x: 'a', y: 'b,c', value: 2 }],
  };
  const commaChart: VizChart = {
    chartId: 'chart-comma',
    dimension: 'center',
    encode: { x: 'center', y: 'value' },
    points: commaCore.points.map((point) => ({ ...point })),
  };
  const positive = validateVizSourceCase({ core: commaCore, sourceCase, chart: commaChart, grid: commaGrid });
  assert.equal(positive.ok, true, positive.reasonCodes.join(','));
  assert.equal(positive.checkedPoints, 2);
  const duplicate = validateVizSourceCase({
    core: commaCore,
    sourceCase,
    chart: commaChart,
    grid: { ...commaGrid, cells: [...commaGrid.cells, { x: 'a,b', y: 'c', value: 1 }] },
  });
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["a,b","c"]'), duplicate.reasonCodes.join(','));
  assert.ok(!duplicate.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["a","b,c"]'), duplicate.reasonCodes.join(','));
});
