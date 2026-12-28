import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DVP_SCENARIO_REUSE_FORBIDDEN,
  PLUGIN_SOURCE_CASE_GATE_FLAG,
  buildSourceCase,
  pluginSourceCaseGateEnabled,
  validateListingSourceCase,
  validateParticipantsSourceCase,
  validatePluginScenarioDeclarations,
  validateVizSourceCase,
  type ListingCore,
  type ListingReference,
  type ParticipantsCore,
  type SourceCaseTrace,
  type VizChart,
  type VizCore,
  type VizGrid,
} from '../src/scenarios/plugin-source-cases.js';
import { SCENARIOS_V1 } from '../src/scenarios/scenarios.v1.js';
import { templateScenario } from '../src/scenarios/templates.v1.js';

// EL-15：三插件来源 case 入口（来源事件/个案编号/来源版本/项目范围）与独立对照；
// 只使用合成夹具，不引用真实项目数据。

const trace: SourceCaseTrace = {
  sourceEventId: 'evt-syn-001',
  caseId: 'case-syn-001',
  sourceVersion: '2026.12.22-1',
  projectScope: 'project-syn-001',
};
const sourceCase = buildSourceCase(trace);

test('开关 PLUGIN_SOURCE_CASE_GATE 默认关，仅显式真值开启', () => {
  assert.equal(PLUGIN_SOURCE_CASE_GATE_FLAG, 'PLUGIN_SOURCE_CASE_GATE');
  assert.equal(pluginSourceCaseGateEnabled({}), false);
  assert.equal(pluginSourceCaseGateEnabled({ PLUGIN_SOURCE_CASE_GATE: '' }), false);
  assert.equal(pluginSourceCaseGateEnabled({ PLUGIN_SOURCE_CASE_GATE: '0' }), false);
  assert.equal(pluginSourceCaseGateEnabled({ PLUGIN_SOURCE_CASE_GATE: 'false' }), false);
  assert.equal(pluginSourceCaseGateEnabled({ PLUGIN_SOURCE_CASE_GATE: 'off' }), false);
  assert.equal(pluginSourceCaseGateEnabled({ PLUGIN_SOURCE_CASE_GATE: '1' }), true);
  assert.equal(pluginSourceCaseGateEnabled({ PLUGIN_SOURCE_CASE_GATE: 'YES' }), true);
});

// ── dm-listing ──────────────────────────────────────────────────────────────────────────

const listingCore: ListingCore = {
  ...trace,
  denominator: 3,
  dedupeKey: 'subjectId+visit',
  aggregationLevel: 'subject-visit',
  detailRows: [
    { subjectId: 'S1', visit: 'V1', sex: 'M' },
    { subjectId: 'S1', visit: 'V2', sex: 'M' },
    { subjectId: 'S2', visit: 'V1', sex: 'F' },
    { subjectId: 'S1', visit: 'V1', sex: 'M' },
  ],
  fieldVisitMapping: { SEX: 'V1', AGE: 'V1' },
  specVersion: 'spec-1',
};

const listingReference: ListingReference = {
  sourceVersion: trace.sourceVersion,
  denominator: 3,
  dedupeKey: 'subjectId+visit',
  aggregationLevel: 'subject-visit',
  detailRowCount: 4,
  fieldVisitMapping: { SEX: 'V1', AGE: 'V1' },
  specVersion: 'spec-1',
};

test('dm-listing 正例经独立计算与母本核对通过', () => {
  const result = validateListingSourceCase({
    core: listingCore,
    sourceCase,
    reference: listingReference,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.reasonCodes, []);
  assert.deepEqual(result.differences, []);
  assert.equal(result.independent?.denominator, 3, '独立按去重键计算分母为 3');
  assert.equal(result.independent?.detailRows, 4);
  assert.equal(result.independent?.dedupeKey, 'subjectId+visit');
});

test('dm-listing 缺少/篡改来源、来源版本变化与口径冲突被拒并给出原因码', () => {
  const missing = validateListingSourceCase({
    core: listingCore,
    sourceCase: null as never,
    reference: listingReference,
  });
  assert.equal(missing.ok, false);
  assert.ok(missing.reasonCodes.includes('SOURCE_CASE_MISSING'));

  const tampered = validateListingSourceCase({
    core: listingCore,
    sourceCase: { ...sourceCase, sourceVersion: '2026.12.22-2' },
    reference: listingReference,
  });
  assert.equal(tampered.ok, false);
  assert.ok(tampered.reasonCodes.includes('SOURCE_CASE_TAMPERED'));
  assert.ok(tampered.reasonCodes.includes('SOURCE_VERSION_MISMATCH'));

  const versionChanged = validateListingSourceCase({
    core: { ...listingCore, sourceVersion: '2026.12.22-2' },
    sourceCase,
    reference: { ...listingReference, sourceVersion: '2026.12.22-2' },
  });
  assert.equal(versionChanged.ok, false);
  assert.ok(versionChanged.reasonCodes.includes('SOURCE_VERSION_MISMATCH'));

  const conflict = validateListingSourceCase({
    core: listingCore,
    sourceCase,
    reference: { ...listingReference, specVersion: 'spec-2' },
  });
  assert.equal(conflict.ok, false);
  assert.ok(conflict.reasonCodes.includes('SPEC_CONFLICT'));

  const wrongDenominator = validateListingSourceCase({
    core: { ...listingCore, denominator: 5 },
    sourceCase,
    reference: listingReference,
  });
  assert.equal(wrongDenominator.ok, false);
  assert.ok(wrongDenominator.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  const wrongMapping = validateListingSourceCase({
    core: { ...listingCore, fieldVisitMapping: { SEX: 'V2', AGE: 'V1' } },
    sourceCase,
    reference: listingReference,
  });
  assert.equal(wrongMapping.ok, false);
  assert.ok(wrongMapping.reasonCodes.includes('FIELD_VISIT_MAPPING_MISMATCH'));
});

// ── dm-participants ─────────────────────────────────────────────────────────────────────

const participantsCore = (patch: Partial<ParticipantsCore> = {}): ParticipantsCore => ({
  ...trace,
  inventory: [
    { domainId: 'demographics', recordCount: 20 },
    { domainId: 'adverse_events', recordCount: 0, missingReason: 'EDC 未导入 AE' },
  ],
  usedDomains: ['demographics', 'adverse_events'],
  ...patch,
});

// EL15P2：产品 AC 要求 dataDomains 只允许项目来源；非项目来源与重复域在反例中单独覆盖。
const projectDomains = [
  { domainId: 'demographics', source: 'project', recordCount: 20 },
  { domainId: 'adverse_events', source: 'project', recordCount: 0, missingReason: 'EDC 未导入 AE' },
];

test('dm-participants 域不完整时如实报告缺失可通过，不借演示/外部域补齐', () => {
  const honest = validateParticipantsSourceCase({
    core: participantsCore(),
    sourceCase,
    dataDomains: projectDomains,
  });
  assert.equal(honest.ok, true);
  assert.deepEqual(honest.reasonCodes, []);
  const ae = honest.inventory.find((item) => item.domainId === 'adverse_events');
  assert.equal(ae?.missing, true);
  assert.equal(ae?.recordCount, 0);
  assert.equal(ae?.missingReason, 'EDC 未导入 AE');

  // 用演示域 12 条补齐 AE -> 借域补齐，拒绝。
  const borrowed = validateParticipantsSourceCase({
    core: participantsCore({
      inventory: [
        { domainId: 'demographics', recordCount: 20 },
        { domainId: 'adverse_events', recordCount: 12 },
      ],
    }),
    sourceCase,
    dataDomains: projectDomains,
  });
  assert.equal(borrowed.ok, false);
  assert.ok(borrowed.reasonCodes.includes('PARTICIPANT_INVENTORY_MISMATCH:adverse_events'));
  assert.ok(borrowed.reasonCodes.includes('PARTICIPANT_BORROWED_DOMAIN'));

  // 显式 filledFrom（演示来源）同样拒绝。
  const filled = validateParticipantsSourceCase({
    core: participantsCore({ filledFrom: ['demo'] }),
    sourceCase,
    dataDomains: projectDomains,
  });
  assert.equal(filled.ok, false);
  assert.ok(filled.reasonCodes.includes('PARTICIPANT_BORROWED_DOMAIN'));

  // 用了非项目域 -> 拒绝。
  const usedDemo = validateParticipantsSourceCase({
    core: participantsCore({ usedDomains: ['demographics', 'adverse_events', 'laboratory'] }),
    sourceCase,
    dataDomains: projectDomains,
  });
  assert.equal(usedDemo.ok, false);
  assert.ok(usedDemo.reasonCodes.includes('PARTICIPANT_BORROWED_DOMAIN'));

  // 缺失但未报告缺失原因 -> 拒绝。
  const hiddenMissing = validateParticipantsSourceCase({
    core: participantsCore({
      inventory: [
        { domainId: 'demographics', recordCount: 20 },
        { domainId: 'adverse_events', recordCount: 0 },
      ],
    }),
    sourceCase,
    dataDomains: projectDomains,
  });
  assert.equal(hiddenMissing.ok, false);
  assert.ok(hiddenMissing.reasonCodes.includes('PARTICIPANT_MISSING_NOT_REPORTED:adverse_events'));
});

// ── dm-viz ──────────────────────────────────────────────────────────────────────────────

const vizCore: VizCore = {
  ...trace,
  chartId: 'chart-syn-1',
  dimension: 'center',
  encode: { x: 'center', y: 'value', series: 'period' },
  points: [
    { centerId: 'c1', centerName: '中心一', x: 'c1', y: 'score', value: 10 },
    { centerId: 'c2', centerName: '中心二', x: 'c2', y: 'score', value: 20 },
  ],
};

const vizChart = (patch: Partial<VizChart> = {}): VizChart => ({
  chartId: 'chart-syn-1',
  dimension: 'center',
  encode: { x: 'center', y: 'value', series: 'period' },
  labels: { c1: '中心一', c2: '中心二' },
  points: vizCore.points.map((point) => ({ ...point })),
  ...patch,
});

const vizGrid = (patch: Partial<VizGrid> = {}): VizGrid => ({
  dimension: 'center',
  encode: { x: 'center', y: 'value', series: 'period' },
  centers: [
    { centerId: 'c1', centerName: '中心一' },
    { centerId: 'c2', centerName: '中心二' },
  ],
  cells: [
    { x: 'c1', y: 'score', value: 10 },
    { x: 'c2', y: 'score', value: 20 },
  ],
  ...patch,
});

test('dm-viz 正例：中心名称、坐标、数值与格点逐一对应通过', () => {
  const result = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart(),
    grid: vizGrid(),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.reasonCodes, []);
  assert.equal(result.checkedPoints, 2);
});

test('dm-viz 标签互换、encode 交换、不支持维度与格点不符均被拒绝', () => {
  // 标签互换
  const swappedLabels = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart({ labels: { c1: '中心二', c2: '中心一' } }),
    grid: vizGrid(),
  });
  assert.equal(swappedLabels.ok, false);
  assert.ok(swappedLabels.reasonCodes.some((code) => code.startsWith('VIZ_LABEL_SWAPPED')));

  // encode x/y 交换
  const swappedEncode = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart({ encode: { x: 'value', y: 'center', series: 'period' } }),
    grid: vizGrid(),
  });
  assert.equal(swappedEncode.ok, false);
  assert.ok(swappedEncode.reasonCodes.includes('VIZ_ENCODE_TAMPERED'));
  assert.ok(swappedEncode.differences.some((line) => line.includes('x/y 互换')));

  // 系列交换
  const seriesSwap = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart({ encode: { x: 'center', y: 'period', series: 'value' } }),
    grid: vizGrid(),
  });
  assert.equal(seriesSwap.ok, false);
  assert.ok(seriesSwap.reasonCodes.includes('VIZ_ENCODE_TAMPERED'));

  // 维度解释是开放词表（2026-12-27）：三方一致的业务维度通过；形状非法（空白）才拒。
  const openDimension = validateVizSourceCase({
    core: { ...vizCore, dimension: 'subject_private' },
    sourceCase,
    chart: vizChart({ dimension: 'subject_private' }),
    grid: vizGrid({ dimension: 'subject_private' }),
  });
  assert.equal(openDimension.ok, true, openDimension.reasonCodes.join(','));
  const malformedDimension = validateVizSourceCase({
    core: { ...vizCore, dimension: '   ' },
    sourceCase,
    chart: vizChart({ dimension: '   ' }),
    grid: vizGrid({ dimension: '   ' }),
  });
  assert.equal(malformedDimension.ok, false);
  assert.ok(malformedDimension.reasonCodes.includes('VIZ_DIMENSION_INVALID'), malformedDimension.reasonCodes.join(','));

  // 坐标交换
  const swappedCoordinates = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart({
      points: vizCore.points.map((point) => point.centerId === 'c1' ? { ...point, x: point.y, y: point.x } : point),
    }),
    grid: vizGrid(),
  });
  assert.equal(swappedCoordinates.ok, false);
  assert.ok(swappedCoordinates.reasonCodes.some((code) => code.startsWith('VIZ_COORDINATE_SWAPPED')));

  // 格点值独立复核不一致
  const gridMismatch = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart(),
    grid: vizGrid({ cells: [{ x: 'c1', y: 'score', value: 10 }, { x: 'c2', y: 'score', value: 99 }] }),
  });
  assert.equal(gridMismatch.ok, false);
  assert.ok(gridMismatch.reasonCodes.some((code) => code.startsWith('VIZ_GRID_VALUE_MISMATCH')));
});

test('dm-viz 反例：重复中心与重复数据点被拒，重复格点值冲突被格点复核拒绝', () => {
  // 重复格点三种序：同值 / 先错后对 / 先对后错；保留独立值冲突断言。
  const duplicateCenter = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart(),
    grid: vizGrid({ centers: [...vizGrid().centers, { centerId: 'c1', centerName: '中心一' }] }),
  });
  assert.equal(duplicateCenter.ok, false);
  assert.ok(duplicateCenter.reasonCodes.includes('VIZ_GRID_CENTER_DUPLICATE:c1'), duplicateCenter.reasonCodes.join(','));

  const duplicateCorePoint = validateVizSourceCase({
    core: { ...vizCore, points: [...vizCore.points, { ...vizCore.points[0] }] },
    sourceCase,
    chart: vizChart(),
    grid: vizGrid(),
  });
  assert.equal(duplicateCorePoint.ok, false);
  assert.ok(duplicateCorePoint.reasonCodes.includes('VIZ_POINT_DUPLICATE:c1'), duplicateCorePoint.reasonCodes.join(','));

  const duplicateChartPoint = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart({ points: [...vizCore.points, { ...vizCore.points[0] }] }),
    grid: vizGrid(),
  });
  assert.equal(duplicateChartPoint.ok, false);
  assert.ok(duplicateChartPoint.reasonCodes.includes('VIZ_POINT_DUPLICATE:c1'), duplicateChartPoint.reasonCodes.join(','));

  const duplicateCellSameValue = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart(),
    grid: vizGrid({
      cells: [
        { x: 'c1', y: 'score', value: 10 },
        { x: 'c1', y: 'score', value: 10 },
        { x: 'c2', y: 'score', value: 20 },
      ],
    }),
  });
  assert.equal(duplicateCellSameValue.ok, false);
  assert.ok(duplicateCellSameValue.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["c1","score"]'), duplicateCellSameValue.reasonCodes.join(','));

  // 先错后对：保留首个值 99，独立格点复核仍报值冲突（不得被后写 10 掩盖）。
  const duplicateCellWrongFirst = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart(),
    grid: vizGrid({
      cells: [
        { x: 'c1', y: 'score', value: 99 },
        { x: 'c1', y: 'score', value: 10 },
        { x: 'c2', y: 'score', value: 20 },
      ],
    }),
  });
  assert.equal(duplicateCellWrongFirst.ok, false);
  assert.ok(duplicateCellWrongFirst.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["c1","score"]'), duplicateCellWrongFirst.reasonCodes.join(','));
  assert.ok(duplicateCellWrongFirst.reasonCodes.includes('VIZ_GRID_VALUE_MISMATCH:c1'), duplicateCellWrongFirst.reasonCodes.join(','));

  // 先对后错：保留首个值 10，后写 99 被重复拒绝，独立值核对通过（无值冲突）。
  const duplicateCellRightFirst = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart(),
    grid: vizGrid({
      cells: [
        { x: 'c1', y: 'score', value: 10 },
        { x: 'c1', y: 'score', value: 99 },
        { x: 'c2', y: 'score', value: 20 },
      ],
    }),
  });
  assert.equal(duplicateCellRightFirst.ok, false);
  assert.ok(duplicateCellRightFirst.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["c1","score"]'), duplicateCellRightFirst.reasonCodes.join(','));
  assert.ok(!duplicateCellRightFirst.reasonCodes.includes('VIZ_GRID_VALUE_MISMATCH:c1'), duplicateCellRightFirst.reasonCodes.join(','));
});

// ── 三插件场景声明：不引用/复制 DVP 场景 ───────────────────────────────────────────────

const scenarioById = (id: string) => {
  const found = SCENARIOS_V1.find((item) => item.id === id);
  assert.ok(found, `builtin scenario ${id} must exist`);
  return found;
};

// viz.produce 取内建声明（不再用局部伪场景），与 listing/participants 同口径校验。
const vizScenario = scenarioById('viz.produce');

test('三插件独立场景声明不引用 DVP 场景标识且不复制 DVP 场景', () => {
  for (const [plugin, scenario] of [
    ['dm-listing', scenarioById('listing.produce')],
    ['dm-listing', scenarioById('listing.rerun-batch')],
    ['dm-participants', scenarioById('participants.produce')],
    ['dm-viz', vizScenario],
  ] as const) {
    const result = validatePluginScenarioDeclarations({ plugin, scenario });
    assert.equal(result.ok, true, `${plugin}/${scenario.id}: ${result.differences.join('; ')}`);
    assert.deepEqual(result.reasonCodes, []);
  }
});

test('引用 DVP 标识、DVP 专有步骤名或直接复制 DVP 场景被拒并返回禁止码', () => {
  // 2026-12-26：内置业务场景改为自主策略声明（无合著结构），DVP 合著结构真源在显式模板库；
  // 复制 DVP 场景的用例必须取模板库声明，才能覆盖「合著结构直接复制」护栏。
  const dvpProduce = templateScenario('dvp.produce');
  assert.ok(dvpProduce !== undefined && dvpProduce.coauthorStructure !== undefined, 'DVP 模板场景必须带合著结构');
  const copied = validatePluginScenarioDeclarations({ plugin: 'dm-listing', scenario: dvpProduce });
  assert.equal(copied.ok, false);
  assert.ok(copied.reasonCodes.includes(DVP_SCENARIO_REUSE_FORBIDDEN));

  // 改了 id 与 app，但合著结构照抄 DVP
  const copiedStructure = validatePluginScenarioDeclarations({
    plugin: 'dm-listing',
    scenario: {
      id: 'listing.copied',
      apps: ['ec.listing'],
      inputArtifacts: ['listing_output'],
      deliverables: ['Listing 结果', '检查证据'],
      coauthorStructure: dvpProduce.coauthorStructure,
    },
  });
  assert.equal(copiedStructure.ok, false);
  assert.ok(copiedStructure.reasonCodes.includes(DVP_SCENARIO_REUSE_FORBIDDEN));
  assert.ok(copiedStructure.differences.some((line) => line.includes('合著结构直接复制')));

  // 引用 DVP 工件与专有步骤名
  const tokens = validatePluginScenarioDeclarations({
    plugin: 'dm-participants',
    scenario: {
      id: 'participants.leak',
      apps: ['ec.participants'],
      inputArtifacts: ['dvp_check_sheet'],
      deliverables: ['参与者档案图表页'],
      notes: '沿用 dvp-lead 与规则诊断步骤',
    },
  });
  assert.equal(tokens.ok, false);
  assert.ok(tokens.reasonCodes.includes(DVP_SCENARIO_REUSE_FORBIDDEN));

  // 场景 app 与插件不匹配
  const wrongApp = validatePluginScenarioDeclarations({
    plugin: 'dm-viz',
    scenario: { ...vizScenario, apps: ['ec.listing'] },
  });
  assert.equal(wrongApp.ok, false);
  assert.ok(wrongApp.reasonCodes.includes('PLUGIN_SCENARIO_APP_MISMATCH'));
});

// ── EL15L1：分母类型/去重键歧义/真实零 对称行为 ─────────────────────────────────────────

test('EL15L1 dm-listing 分母缺失或非法一律拒绝，且不跳过其余可比值对照', () => {
  const missingCore = validateListingSourceCase({
    core: { ...listingCore, denominator: undefined as unknown as number },
    sourceCase,
    reference: listingReference,
  });
  assert.equal(missingCore.ok, false);
  assert.ok(missingCore.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  const wrongTypeRef = validateListingSourceCase({
    core: listingCore,
    sourceCase,
    reference: { ...listingReference, denominator: '3' as unknown as number },
  });
  assert.equal(wrongTypeRef.ok, false);
  assert.ok(wrongTypeRef.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  const negative = validateListingSourceCase({
    core: { ...listingCore, denominator: -1 },
    sourceCase,
    reference: { ...listingReference, denominator: -1 },
  });
  assert.equal(negative.ok, false);
  assert.ok(negative.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  const fractional = validateListingSourceCase({
    core: listingCore,
    sourceCase,
    reference: { ...listingReference, denominator: 3.5 },
  });
  assert.equal(fractional.ok, false);
  assert.ok(fractional.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  // 分母非法时仍执行去重键/汇总层次/明细行数/映射/独立复核，不得整段跳过。
  const otherChecks = validateListingSourceCase({
    core: { ...listingCore, denominator: undefined as unknown as number },
    sourceCase,
    reference: { ...listingReference, dedupeKey: 'subjectId', aggregationLevel: 'subject' },
  });
  assert.equal(otherChecks.ok, false);
  assert.ok(otherChecks.reasonCodes.includes('DENOMINATOR_MISMATCH'));
  assert.ok(otherChecks.reasonCodes.includes('DEDUPE_KEY_MISMATCH'));
  assert.ok(otherChecks.reasonCodes.includes('AGGREGATION_LEVEL_MISMATCH'));
});

test('EL15L1 dm-listing 去重键列混型与分隔符歧义被拒且不强造人数，同类型合法键仍通过', () => {
  const mixed = validateListingSourceCase({
    core: {
      ...listingCore,
      denominator: 1,
      detailRows: [{ subjectId: 1, visit: 'V1' }, { subjectId: '1', visit: 'V1' }],
    },
    sourceCase,
    reference: { ...listingReference, denominator: 1, detailRowCount: 2 },
  });
  assert.equal(mixed.ok, false);
  assert.ok(mixed.reasonCodes.includes('DEDUPE_KEY_AMBIGUOUS:subjectId'));
  assert.equal(mixed.independent?.denominator, -1, '混型歧义不得强造人数');

  const separator = validateListingSourceCase({
    core: {
      ...listingCore,
      denominator: 1,
      detailRows: [{ subjectId: 'S1\u001fX', visit: 'V1' }, { subjectId: 'S1', visit: 'V1' }],
    },
    sourceCase,
    reference: { ...listingReference, denominator: 1, detailRowCount: 2 },
  });
  assert.equal(separator.ok, false);
  assert.ok(separator.reasonCodes.includes('DEDUPE_KEY_AMBIGUOUS:subjectId'));

  // 同类型数值键合法，重复行正常去重为 2；不得与字符串键混并。
  const numeric = validateListingSourceCase({
    core: {
      ...listingCore,
      denominator: 2,
      detailRows: [{ subjectId: 1, visit: 1 }, { subjectId: 1, visit: 1 }, { subjectId: 2, visit: 1 }],
    },
    sourceCase,
    reference: { ...listingReference, denominator: 2, detailRowCount: 3 },
  });
  assert.equal(numeric.ok, true, numeric.reasonCodes.join(','));
  assert.equal(numeric.independent?.denominator, 2);
});

test('EL15L1 dm-listing 空明细仅真实零合法，伪零被拒', () => {
  const emptyCore: ListingCore = { ...listingCore, denominator: 0, detailRows: [] };
  const emptyRef: ListingReference = { ...listingReference, denominator: 0, detailRowCount: 0 };

  const genuine = validateListingSourceCase({ core: emptyCore, sourceCase, reference: emptyRef });
  assert.equal(genuine.ok, true, genuine.reasonCodes.join(','));
  assert.equal(genuine.independent?.denominator, 0);
  assert.equal(genuine.independent?.detailRows, 0);

  // 原契约：缺省 detailRows 按空明细处理，同样仅真实零合法。
  const absentCore: ListingCore = {
    ...listingCore,
    denominator: 0,
    detailRows: undefined as unknown as ListingCore['detailRows'],
  };
  const absent = validateListingSourceCase({ core: absentCore, sourceCase, reference: emptyRef });
  assert.equal(absent.ok, true, absent.reasonCodes.join(','));

  // 伪零：有明细却报 0。
  const fakeZero = validateListingSourceCase({
    core: { ...listingCore, denominator: 0 },
    sourceCase,
    reference: { ...listingReference, denominator: 0 },
  });
  assert.equal(fakeZero.ok, false);
  assert.ok(fakeZero.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  // 伪零：空明细却报非零分母。
  const fakeNonZero = validateListingSourceCase({
    core: { ...emptyCore, denominator: 3 },
    sourceCase,
    reference: emptyRef,
  });
  assert.equal(fakeNonZero.ok, false);
  assert.ok(fakeNonZero.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  // 伪零：空明细但母本分母非零（独立重算 0 与母本不符）。
  const fakeReference = validateListingSourceCase({
    core: emptyCore,
    sourceCase,
    reference: { ...listingReference, denominator: 3, detailRowCount: 0 },
  });
  assert.equal(fakeReference.ok, false);
  assert.ok(fakeReference.reasonCodes.includes('DENOMINATOR_MISMATCH'));
});

// ── EL15L2：非字符串/空白去重键受控拒绝 + 重复格点 JSON 元组键 ───────────────────────────

test('EL15L2 dm-listing 非字符串/空白去重键受控拒绝且不抛错，其余检查仍执行', () => {
  for (const badKey of [123, null, undefined, '', '   '] as unknown[]) {
    const empty = validateListingSourceCase({
      core: { ...listingCore, dedupeKey: badKey as string, denominator: 0, detailRows: [] },
      sourceCase,
      reference: { ...listingReference, dedupeKey: badKey as string, denominator: 0, detailRowCount: 0 },
    });
    assert.equal(empty.ok, false);
    assert.ok(empty.reasonCodes.includes('DEDUPE_KEY_INVALID'), String(badKey));

    const nonEmpty = validateListingSourceCase({
      core: { ...listingCore, dedupeKey: badKey as string },
      sourceCase,
      reference: { ...listingReference, dedupeKey: badKey as string, detailRowCount: 99 },
    });
    assert.equal(nonEmpty.ok, false);
    assert.ok(nonEmpty.reasonCodes.includes('DEDUPE_KEY_INVALID'), String(badKey));
    assert.ok(nonEmpty.reasonCodes.includes('DETAIL_ROW_COUNT_MISMATCH'), String(badKey));
  }
});

test('EL15L2 重复格点键用 JSON 坐标元组，含逗号坐标不碰撞', () => {
  const commaDuplicate = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart(),
    grid: vizGrid({
      cells: [
        { x: 'a,b', y: 'c', value: 1 },
        { x: 'a,b', y: 'c', value: 1 },
      ],
    }),
  });
  assert.equal(commaDuplicate.ok, false);
  assert.ok(commaDuplicate.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:["a,b","c"]'), commaDuplicate.reasonCodes.join(','));

  // 含逗号但不同的坐标 ('a,b','c') 与 ('a','b,c') 不得碰撞为同一格点。
  const commaDistinct = validateVizSourceCase({
    core: vizCore,
    sourceCase,
    chart: vizChart(),
    grid: vizGrid({
      cells: [
        { x: 'a,b', y: 'c', value: 1 },
        { x: 'a', y: 'b,c', value: 2 },
      ],
    }),
  });
  assert.ok(!commaDistinct.reasonCodes.some((code) => code.startsWith('VIZ_GRID_CELL_DUPLICATE')));
});

// ── EL15P2：参与方清单双端一致校验 ──────────────────────────────────────────────────────

test('EL15P2 平台 participants：零行域与额外0域合法，重复/非项目/空清单/非法计数均拒', () => {
  const dataDomains = [
    { domainId: 'participants', source: 'project', recordCount: 24 },
    { domainId: 'labs', source: 'project', recordCount: 0, missingReason: '项目未提供实验室结果' },
  ];
  const baseInventory = [
    { domainId: 'participants', recordCount: 24 },
    { domainId: 'labs', recordCount: 0, missingReason: '项目未提供实验室结果' },
  ];
  const makeCore = (inventory: unknown) => ({ ...trace, inventory }) as unknown as ParticipantsCore;

  const ok = validateParticipantsSourceCase({
    core: makeCore([...baseInventory, { domainId: 'extra-zero', recordCount: 0 }]),
    sourceCase,
    dataDomains,
  });
  assert.equal(ok.ok, true, ok.reasonCodes.join(','));
  assert.deepEqual(ok.reasonCodes, []);

  const duplicate = validateParticipantsSourceCase({
    core: makeCore(baseInventory),
    sourceCase,
    dataDomains: [...dataDomains, { domainId: 'participants', source: 'project', recordCount: 99 }],
  });
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.reasonCodes.includes('PARTICIPANT_DOMAIN_DUPLICATE:participants'), duplicate.reasonCodes.join(','));

  const nonProjectZero = validateParticipantsSourceCase({
    core: makeCore(baseInventory),
    sourceCase,
    dataDomains: [...dataDomains, { domainId: 'demo-zero', source: 'demo', recordCount: 0 }],
  });
  assert.equal(nonProjectZero.ok, false);
  assert.ok(nonProjectZero.reasonCodes.includes('PARTICIPANT_BORROWED_DOMAIN'));

  const emptyInventory = validateParticipantsSourceCase({ core: makeCore([]), sourceCase, dataDomains });
  assert.equal(emptyInventory.ok, false);
  assert.ok(emptyInventory.reasonCodes.includes('PARTICIPANT_INVENTORY_MISSING'));

  const nonArrayInventory = validateParticipantsSourceCase({ core: makeCore({}), sourceCase, dataDomains });
  assert.equal(nonArrayInventory.ok, false);
  assert.ok(nonArrayInventory.reasonCodes.includes('PARTICIPANT_INVENTORY_INVALID'));

  const badReference = validateParticipantsSourceCase({
    core: makeCore(baseInventory),
    sourceCase,
    dataDomains: [{ domainId: 'participants', source: 'project', recordCount: -1 }, dataDomains[1]],
  });
  assert.equal(badReference.ok, false);
  assert.ok(badReference.reasonCodes.includes('PARTICIPANT_DOMAIN_INVALID'));

  const badInventoryCount = validateParticipantsSourceCase({
    core: makeCore([
      { domainId: 'participants', recordCount: 24.5 },
      { domainId: 'labs', recordCount: 0, missingReason: '项目未提供实验室结果' },
      { domainId: 'extra-negative', recordCount: -1 },
    ]),
    sourceCase,
    dataDomains,
  });
  assert.equal(badInventoryCount.ok, false);
  assert.ok(badInventoryCount.reasonCodes.includes('PARTICIPANT_INVENTORY_INVALID'));

  const extraPositive = validateParticipantsSourceCase({
    core: makeCore([...baseInventory, { domainId: 'beneficiary', recordCount: 5 }]),
    sourceCase,
    dataDomains,
  });
  assert.equal(extraPositive.ok, false);
  assert.ok(extraPositive.reasonCodes.includes('PARTICIPANT_BORROWED_DOMAIN'));
  // EL15P3：额外正数域缺原因也只报借域，不得附加 PARTICIPANT_MISSING_NOT_REPORTED。
  assert.deepEqual(extraPositive.reasonCodes, ['PARTICIPANT_BORROWED_DOMAIN'], extraPositive.reasonCodes.join(','));

  const extraPositiveWithReason = validateParticipantsSourceCase({
    core: makeCore([...baseInventory, { domainId: 'beneficiary', recordCount: 5, missingReason: '项目外来源' }]),
    sourceCase,
    dataDomains,
  });
  assert.equal(extraPositiveWithReason.ok, false);
  assert.deepEqual(extraPositiveWithReason.reasonCodes, ['PARTICIPANT_BORROWED_DOMAIN'], extraPositiveWithReason.reasonCodes.join(','));

  const zeroWithoutReason = validateParticipantsSourceCase({
    core: makeCore([{ domainId: 'participants', recordCount: 24 }, { domainId: 'labs', recordCount: 0 }]),
    sourceCase,
    dataDomains,
  });
  assert.equal(zeroWithoutReason.ok, false);
  assert.ok(zeroWithoutReason.reasonCodes.includes('PARTICIPANT_MISSING_NOT_REPORTED:labs'));
  assert.deepEqual(zeroWithoutReason.reasonCodes, ['PARTICIPANT_MISSING_NOT_REPORTED:labs'], zeroWithoutReason.reasonCodes.join(','));
});

// ── EL15L3：明细坏形与口径必填（保留 undefined 真零） ───────────────────────────────────

test('EL15L3 dm-listing 显式非数组 detailRows 受控拒，undefined 真零仍通过', () => {
  const zeroReference: ListingReference = { ...listingReference, denominator: 0, detailRowCount: 0 };
  for (const badRows of [null, {}, '', 123] as unknown[]) {
    const bad = validateListingSourceCase({
      core: { ...listingCore, denominator: 0, detailRows: badRows as unknown as ListingCore['detailRows'] },
      sourceCase,
      reference: zeroReference,
    });
    assert.equal(bad.ok, false, String(badRows));
    assert.deepEqual(bad.reasonCodes, ['DETAIL_ROW_INVALID'], String(badRows));
  }
  const absent = validateListingSourceCase({
    core: { ...listingCore, denominator: 0, detailRows: undefined as unknown as ListingCore['detailRows'] },
    sourceCase,
    reference: zeroReference,
  });
  assert.equal(absent.ok, true, absent.reasonCodes.join(','));
  assert.deepEqual(absent.reasonCodes, []);
  const control = validateListingSourceCase({ core: listingCore, sourceCase, reference: listingReference });
  assert.equal(control.ok, true, control.reasonCodes.join(','));
  assert.deepEqual(control.reasonCodes, []);
});

test('EL15L3 dm-listing specVersion 须双端非空白 string 且严格相等，否则 SPEC_CONFLICT', () => {
  const badSpecCases = [
    { coreSpec: undefined, referenceSpec: listingReference.specVersion, label: 'core missing' },
    { coreSpec: listingCore.specVersion, referenceSpec: undefined, label: 'reference missing' },
    { coreSpec: undefined, referenceSpec: undefined, label: 'both missing' },
    { coreSpec: 123, referenceSpec: listingReference.specVersion, label: 'core non-string' },
    { coreSpec: listingCore.specVersion, referenceSpec: 123, label: 'reference non-string' },
    { coreSpec: '', referenceSpec: '', label: 'both blank' },
    { coreSpec: '   ', referenceSpec: '   ', label: 'both whitespace' },
    { coreSpec: '', referenceSpec: listingReference.specVersion, label: 'core blank' },
    { coreSpec: listingCore.specVersion, referenceSpec: '   ', label: 'reference blank' },
    { coreSpec: 'spec-2', referenceSpec: listingReference.specVersion, label: 'mismatch' },
  ] as const;
  for (const item of badSpecCases) {
    const result = validateListingSourceCase({
      core: { ...listingCore, specVersion: item.coreSpec as unknown as string },
      sourceCase,
      reference: { ...listingReference, specVersion: item.referenceSpec as unknown as string },
    });
    assert.equal(result.ok, false, item.label);
    assert.deepEqual(result.reasonCodes, ['SPEC_CONFLICT'], `${item.label}: ${result.reasonCodes.join(',')}`);
  }
  const equal = validateListingSourceCase({ core: listingCore, sourceCase, reference: listingReference });
  assert.equal(equal.ok, true, equal.reasonCodes.join(','));
  assert.deepEqual(equal.reasonCodes, []);
});
