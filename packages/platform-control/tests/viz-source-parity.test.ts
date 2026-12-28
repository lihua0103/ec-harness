import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSourceCase,
  validateVizSourceCase,
  type VizChart,
  type VizCore,
  type VizEncode,
  type VizGrid,
} from '../src/scenarios/plugin-source-cases.js';

// EL-15 两端同输入 parity 回归（packages/platform-control 端）：
// 与 plugins/dm-viz/tests/source-guard.test.ts 的「两端同输入 parity」用例使用逐字相同的夹具与期望原因码。
// 包边界门禁（scripts/check-development-standard.mjs 的 CROSS_PLUGIN 规则）禁止 packages 导入 plugins，
// 因此两端各自用同一张共享契约表断言完整原因码集合；任一端偏离共享期望即失败。
// 只使用合成夹具，不引用真实项目数据。

const trace = { sourceEventId: 'evt-parity', caseId: 'case-parity', sourceVersion: '2026.12.23-1', projectScope: 'project-parity' };
const sourceCase = buildSourceCase(trace);

const core: VizCore = {
  ...trace,
  chartId: 'chart-parity',
  dimension: 'center',
  encode: { x: 'center', y: 'value', series: 'period' },
  points: [
    { centerId: 'c1', centerName: '中心一', x: 'c1', y: 'score', value: 10 },
    { centerId: 'c2', centerName: '中心二', x: 'c2', y: 'score', value: 20 },
  ],
};
const chart: VizChart = {
  chartId: 'chart-parity',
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
const sepChart: VizChart = {
  chartId: 'chart-sep',
  dimension: 'center',
  encode: { x: 'center', y: 'value' },
  points: sepCore.points.map((point) => ({ ...point })),
};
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

const nullDimension = null as unknown as string;
const nullEncode = null as unknown as VizEncode;
const chartBase = {
  chartId: 'chart-parity',
  labels: { c1: '中心一', c2: '中心二' },
  points: chart.points.map((point) => ({ ...point })),
};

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
const commaChart: VizChart = {
  chartId: 'chart-comma',
  dimension: 'center',
  encode: { x: 'center', y: 'value' },
  points: commaCore.points.map((point) => ({ ...point })),
};
const commaGrid: VizGrid = {
  dimension: 'center',
  encode: { x: 'center', y: 'value' },
  centers: [{ centerId: 'k1', centerName: '中心甲' }, { centerId: 'k2', centerName: '中心乙' }],
  cells: [{ x: 'a,b', y: 'c', value: 1 }, { x: 'a', y: 'b,c', value: 2 }],
};

interface ParityCase {
  name: string;
  input: { core: VizCore; chart: VizChart; grid: VizGrid };
  checkedPoints: number;
  ok: boolean;
  codes: readonly string[];
}

const parityCases: readonly ParityCase[] = [
  { name: '正面：名称/坐标/数值/格点逐一一致', input: { core, chart, grid }, checkedPoints: 2, ok: true, codes: [] },
  {
    name: '合法稀疏背景格保留',
    input: { core, chart, grid: { ...grid, cells: [...grid.cells, { x: 'bg', y: 'bg', value: 0 }] } },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '标签互换',
    input: { core, chart: { ...chart, labels: { c1: '中心二', c2: '中心一' } }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_SWAPPED:c1', 'VIZ_LABEL_SWAPPED:c2'],
  },
  {
    name: '单中心标签改写判 MISMATCH 不误标 SWAPPED',
    input: { core, chart: { ...chart, labels: { c1: '被改写标签', c2: '中心二' } }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_MISMATCH:c1'],
  },
  {
    name: '缺图表数据点仍独立复核网格缺格点',
    input: { core, chart: { ...chart, points: [chart.points[1]!] }, grid: { ...grid, cells: [grid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1', 'VIZ_POINT_MISSING:c1'],
  },
  {
    name: '缺图表数据点仍独立复核网格值不符',
    input: {
      core,
      chart: { ...chart, points: [chart.points[1]!] },
      grid: { ...grid, cells: [{ x: 'c1', y: 'score', value: 99 }, grid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_VALUE_MISMATCH:c1', 'VIZ_POINT_MISSING:c1'],
  },
  {
    name: '网格单中心名称改写判 MISMATCH 不误标 SWAPPED',
    input: {
      core,
      chart: { ...chart, labels: undefined },
      grid: { ...grid, centers: [{ centerId: 'c1', centerName: '网格改名' }, grid.centers[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_MISMATCH:c1'],
  },
  {
    name: '网格中心名称成对互换仍判 SWAPPED',
    input: {
      core,
      chart: { ...chart, labels: undefined },
      grid: { ...grid, centers: [{ centerId: 'c1', centerName: '中心二' }, { centerId: 'c2', centerName: '中心一' }] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_SWAPPED:c1', 'VIZ_LABEL_SWAPPED:c2'],
  },
  {
    name: '网格单中心改名且图表标签正确只报网格单改不误报图表',
    input: {
      core,
      chart,
      grid: { ...grid, centers: [{ centerId: 'c1', centerName: '网格改名' }, grid.centers[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_MISMATCH:c1'],
  },
  {
    name: '图表点中心名单改判 MISMATCH 不误标 SWAPPED',
    input: {
      core,
      chart: { ...chart, points: [{ ...chart.points[0]!, centerName: '改名中心' }, chart.points[1]!] },
      grid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_MISMATCH:c1'],
  },
  {
    name: '图表点中心名成对互换判 SWAPPED',
    input: {
      core,
      chart: {
        ...chart,
        points: [
          { ...chart.points[0]!, centerName: '中心二' },
          { ...chart.points[1]!, centerName: '中心一' },
        ],
      },
      grid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_SWAPPED:c1', 'VIZ_LABEL_SWAPPED:c2'],
  },
  {
    name: '负零与零同值通过（医学统计口径 -0=0）',
    input: {
      core: {
        ...core,
        encode: { x: 'center', y: 'value' },
        points: [{ centerId: 'z1', centerName: '零值中心', x: -0, y: 0, value: -0 }],
      },
      chart: {
        ...chart,
        encode: { x: 'center', y: 'value' },
        labels: { z1: '零值中心' },
        points: [{ centerId: 'z1', centerName: '零值中心', x: 0, y: -0, value: 0 }],
      },
      grid: {
        ...grid,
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
    input: { core, chart: { ...chart, labels: { c1: '中心一', c2: '中心二', c9: '幽灵中心' } }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_LABEL_UNKNOWN:c9'],
  },
  {
    name: '额外网格中心拒绝',
    input: { core, chart, grid: { ...grid, centers: [...grid.centers, { centerId: 'c9', centerName: '幽灵中心' }] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_UNEXPECTED:c9'],
  },
  {
    name: '额外网格中心上的标签仍判未知标签',
    input: {
      core,
      chart: { ...chart, labels: { c1: '中心一', c2: '中心二', c9: '幽灵中心' } },
      grid: { ...grid, centers: [...grid.centers, { centerId: 'c9', centerName: '幽灵中心' }] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_UNEXPECTED:c9', 'VIZ_LABEL_UNKNOWN:c9'],
  },
  {
    name: '跨中心成对坐标互换判 SWAPPED',
    input: {
      core,
      chart: {
        ...chart,
        points: [
          { ...core.points[0]!, x: 'c2', y: 'score' },
          { ...core.points[1]!, x: 'c1', y: 'score' },
        ],
      },
      grid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_SWAPPED'],
  },
  {
    name: '本点坐标轴互换判 SWAPPED',
    input: {
      core,
      chart: { ...chart, points: [{ ...core.points[0]!, x: 'score', y: 'c1' }, { ...core.points[1]! }] },
      grid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_SWAPPED'],
  },
  {
    name: '单向错位判 MISMATCH 不误标 SWAPPED',
    input: {
      core,
      chart: { ...chart, points: [{ ...core.points[0]!, x: 'c2', y: 'score' }, { ...core.points[1]! }] },
      grid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_MISMATCH'],
  },
  {
    name: '普通坐标偏移判 MISMATCH',
    input: {
      core,
      chart: { ...chart, points: [{ ...core.points[0]!, x: 'c9', y: 'score' }, { ...core.points[1]! }] },
      grid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_MISMATCH'],
  },
  {
    name: '分隔符坐标格点键不碰撞',
    input: { core: sepCore, chart: sepChart, grid: sepGrid },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '分隔符坐标重复格点仍拒绝',
    input: {
      core: sepCore,
      chart: sepChart,
      grid: { ...sepGrid, cells: [...sepGrid.cells, { x: 'a\u001fb', y: 'c', value: 1 }] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_DUPLICATE:["a\\u001fb","c"]'],
  },
  {
    name: '图表数值与独立格点交叉复核',
    input: { core, chart: { ...chart, points: [{ ...core.points[0]!, value: 99 }, { ...core.points[1]! }] }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_VALUE_MISMATCH:c1', 'VIZ_GRID_VALUE_MISMATCH:c1'],
  },
  {
    name: '重复网格中心拒绝',
    input: { core, chart, grid: { ...grid, centers: [...grid.centers, { centerId: 'c1', centerName: '中心一' }] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_DUPLICATE:c1'],
  },
  {
    name: '重复格点拒绝',
    input: { core, chart, grid: { ...grid, cells: [...grid.cells, { x: 'c1', y: 'score', value: 10 }] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_DUPLICATE:["c1","score"]'],
  },
  {
    name: '重复图表数据点拒绝',
    input: { core, chart: { ...chart, points: [...chart.points, { ...chart.points[0]! }] }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_POINT_DUPLICATE:c1'],
  },
  {
    name: '重复用例数据点拒绝',
    input: { core: { ...core, points: [...core.points, { ...core.points[0]! }] }, chart, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_POINT_DUPLICATE:c1'],
  },
  {
    name: '业务维度 subject 三方一致通过（开放词表）',
    input: { core: { ...core, dimension: 'subject' }, chart: { ...chart, dimension: 'subject' }, grid: { ...grid, dimension: 'subject' } },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '维度解释形状非法拒绝',
    input: { core: { ...core, dimension: 'a'.repeat(65) }, chart: { ...chart, dimension: 'a'.repeat(65) }, grid: { ...grid, dimension: 'a'.repeat(65) } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_INVALID'],
  },
  {
    name: 'encode 互换拒绝',
    input: { core, chart: { ...chart, encode: { x: 'value', y: 'center', series: 'period' } }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: '网格缺中心拒绝',
    input: { core, chart, grid: { ...grid, centers: [{ centerId: 'c2', centerName: '中心二' }] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_MISSING:c1'],
  },
  {
    name: '图表出现未声明中心拒绝',
    input: {
      core,
      chart: { ...chart, points: [...chart.points, { centerId: 'c9', centerName: '幽灵中心', x: 'g', y: 'score', value: 1 }] },
      grid,
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_UNEXPECTED_POINT:c9'],
  },
  {
    name: '图表缺 dimension 判 VIZ_DIMENSION_MISSING',
    input: { core, chart: { ...chartBase, encode: core.encode }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_MISSING'],
  },
  {
    name: '图表缺 encode 判 VIZ_ENCODE_MISSING',
    input: { core, chart: { ...chartBase, dimension: 'center' }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_MISSING'],
  },
  {
    name: '图表 dimension/encode 均缺判双缺失码',
    input: { core, chart: { ...chartBase }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_MISSING', 'VIZ_ENCODE_MISSING'],
  },
  {
    name: '图表 dimension 为 null 判 VIZ_DIMENSION_MISSING',
    input: { core, chart: { ...chartBase, dimension: nullDimension, encode: core.encode }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_MISSING'],
  },
  {
    name: '图表 encode 为 null 判 VIZ_ENCODE_MISSING',
    input: { core, chart: { ...chartBase, dimension: 'center', encode: nullEncode }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_MISSING'],
  },
  {
    name: '图表 dimension/encode 均为 null 判双缺失码',
    input: { core, chart: { ...chartBase, dimension: nullDimension, encode: nullEncode }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_MISSING', 'VIZ_ENCODE_MISSING'],
  },
  {
    name: '图表显式不同维度保留 VIZ_DIMENSION_MISMATCH',
    input: { core, chart: { ...chartBase, dimension: 'visit', encode: core.encode }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_DIMENSION_MISMATCH'],
  },
  {
    name: '逗号坐标格点键不碰撞且两格共存',
    input: { core: commaCore, chart: commaChart, grid: commaGrid },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '逗号坐标重复格点码用 JSON 元组',
    input: {
      core: commaCore,
      chart: commaChart,
      grid: { ...commaGrid, cells: [...commaGrid.cells, { x: 'a,b', y: 'c', value: 1 }] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_DUPLICATE:["a,b","c"]'],
  },
  {
    name: 'encode 无 series 新增（撞 x）仍拒 TAMPERED 不误标系列互换',
    input: { core: { ...core, encode: { x: 'center', y: 'value' } }, chart: { ...chart, encode: { x: 'center', y: 'value', series: 'center' } }, grid: { ...grid, encode: { x: 'center', y: 'value' } } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'encode 缺 y 判 TAMPERED 不误标互换',
    input: { core, chart: { ...chart, encode: { x: 'center' } as unknown as VizEncode }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'encode 不完整 x/y 交换判 TAMPERED 不误标 x/y 互换',
    input: { core: { ...core, encode: { x: 'center', y: 'value' } }, chart: { ...chart, encode: { x: 'value', y: 'value' } }, grid: { ...grid, encode: { x: 'center', y: 'value' } } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'encode 不完整系列交换判 TAMPERED 不误标系列互换',
    input: { core, chart: { ...chart, encode: { x: 'center', y: 'value', series: 'center' } }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'encode 真系列交换标系列互换',
    input: { core, chart: { ...chart, encode: { x: 'period', y: 'value', series: 'center' } }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'encode x/y 原相同仅改 series 不误标 x/y 互换',
    input: { core: { ...core, encode: { x: 'center', y: 'center', series: 'period' } }, chart: { ...chart, encode: { x: 'center', y: 'center', series: 'value' } }, grid: { ...grid, encode: { x: 'center', y: 'center', series: 'period' } } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: '网格可选 dimension/encode 为 null 与未提供同义',
    input: { core, chart, grid: { ...grid, dimension: null as unknown as string, encode: null as unknown as VizEncode } },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '网格 centers 非数组拒绝且不抛错',
    input: { core, chart, grid: { ...grid, centers: {} as unknown as VizGrid['centers'] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_MISSING:c1', 'VIZ_GRID_CENTER_MISSING:c2', 'VIZ_GRID_CENTERS_INVALID'],
  },
  {
    name: '网格 cells 非数组拒绝且不抛错',
    input: { core, chart, grid: { ...grid, cells: {} as unknown as VizGrid['cells'] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1', 'VIZ_GRID_CELL_MISSING:c2', 'VIZ_GRID_CELLS_INVALID'],
  },
  {
    name: '用例 points 非数组拒绝不抛（42）',
    input: { core: { ...core, points: 42 as unknown as VizCore['points'] }, chart, grid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_CORE_POINTS_INVALID', 'VIZ_GRID_CENTER_UNEXPECTED:c1', 'VIZ_GRID_CENTER_UNEXPECTED:c2', 'VIZ_LABEL_UNKNOWN:c1', 'VIZ_LABEL_UNKNOWN:c2', 'VIZ_UNEXPECTED_POINT:c1', 'VIZ_UNEXPECTED_POINT:c2'],
  },
  {
    name: '图表 points 非数组拒绝不抛（42）',
    input: { core, chart: { ...chart, points: 42 as unknown as VizChart['points'] }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID', 'VIZ_POINT_MISSING:c1', 'VIZ_POINT_MISSING:c2'],
  },
  {
    name: '用例 points 含 null 拒绝不抛',
    input: { core: { ...core, points: [core.points[0]!, null as unknown as VizCore['points'][number], core.points[1]!] }, chart, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CORE_POINTS_INVALID'],
  },
  {
    name: '图表 points 含 null 拒绝不抛',
    input: { core, chart: { ...chart, points: [chart.points[0]!, null as unknown as VizChart['points'][number], chart.points[1]!] }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID'],
  },
  {
    name: '图表 points 含数组与非对象元素拒绝不抛',
    input: { core, chart: { ...chart, points: [chart.points[0]!, [] as unknown as VizChart['points'][number], 'bad' as unknown as VizChart['points'][number], chart.points[1]!] }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID'],
  },
  {
    name: '用例 points 含空对象拒绝不抛',
    input: { core: { ...core, points: [core.points[0]!, {} as unknown as VizCore['points'][number], core.points[1]!] }, chart, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CORE_POINTS_INVALID'],
  },
  {
    name: '图表 points 缺坐标 y 拒绝不抛',
    input: { core, chart: { ...chart, points: [{ ...chart.points[0]!, y: undefined as unknown as string }, chart.points[1]!] }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID', 'VIZ_POINT_MISSING:c1'],
  },
  {
    name: '网格 centers 含 null 拒绝不抛',
    input: { core, chart, grid: { ...grid, centers: [grid.centers[0]!, null as unknown as VizGrid['centers'][number], grid.centers[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTERS_INVALID'],
  },
  {
    name: '网格 centers 缺中心 ID 拒绝不抛',
    input: { core, chart, grid: { ...grid, centers: [{ centerName: '中心一' } as unknown as VizGrid['centers'][number], grid.centers[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTER_MISSING:c1', 'VIZ_GRID_CENTERS_INVALID'],
  },
  {
    name: '网格 cells 含 null 拒绝不抛',
    input: { core, chart, grid: { ...grid, cells: [grid.cells[0]!, null as unknown as VizGrid['cells'][number], grid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELLS_INVALID'],
  },
  {
    name: '网格 cells 含非对象元素拒绝不抛',
    input: { core, chart, grid: { ...grid, cells: [42 as unknown as VizGrid['cells'][number], ...grid.cells] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELLS_INVALID'],
  },
  {
    name: '网格 cells 缺坐标 y 拒绝不抛',
    input: { core, chart, grid: { ...grid, cells: [{ x: 'c1', value: 10 } as unknown as VizGrid['cells'][number], grid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1', 'VIZ_GRID_CELLS_INVALID'],
  },
  {
    name: '网格缺格点保持 VIZ_GRID_CELL_MISSING 语义',
    input: { core, chart, grid: { ...grid, cells: [grid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: '合法边界：0 值与数值 0 坐标、稀疏背景保持通过',
    input: {
      core: {
        ...core,
        encode: { x: 'center', y: 'value' },
        points: [{ centerId: 'z1', centerName: '零值中心', x: 0, y: 0, value: 0 }],
      },
      chart: {
        ...chart,
        encode: { x: 'center', y: 'value' },
        labels: { z1: '零值中心' },
        points: [{ centerId: 'z1', centerName: '零值中心', x: 0, y: 0, value: 0 }],
      },
      grid: {
        ...grid,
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
    input: { core, chart: { ...chart, dimension: 42 as unknown as string }, grid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_DIMENSION_INVALID'],
  },
  {
    name: '动态 dimension 非字符串（symbol）拒绝不抛',
    input: { core: { ...core, dimension: Symbol('dim') as unknown as string }, chart, grid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_DIMENSION_INVALID'],
  },
  {
    name: '动态 dimension 非字符串（对象）拒绝不抛',
    input: { core, chart, grid: { ...grid, dimension: { kind: 'center' } as unknown as string } },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_DIMENSION_INVALID'],
  },
  {
    name: '顶层 chart 非普通对象（数组）拒绝不抛',
    input: { core, chart: [] as unknown as VizChart, grid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_INPUT_INVALID'],
  },
  {
    name: '顶层 core 非普通对象（字符串）拒绝不抛',
    input: { core: 'bad' as unknown as VizCore, chart, grid },
    checkedPoints: 0,
    ok: false,
    codes: ['CORE_SOURCE_MISSING', 'VIZ_INPUT_INVALID'],
  },
  {
    name: '顶层 grid 非普通对象（数组）拒绝不抛',
    input: { core, chart, grid: [] as unknown as VizGrid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_INPUT_INVALID'],
  },
  {
    name: 'chart.labels 为 null 拒绝不抛',
    input: { core, chart: { ...chart, labels: null as unknown as Record<string, string> }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_LABELS_INVALID'],
  },
  {
    name: 'chart.labels 非普通对象（数组）拒绝不抛',
    input: { core, chart: { ...chart, labels: [] as unknown as Record<string, string> }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_LABELS_INVALID'],
  },
  {
    name: 'chart.labels 非普通对象（字符串）拒绝不抛',
    input: { core, chart: { ...chart, labels: '中心一' as unknown as Record<string, string> }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_LABELS_INVALID'],
  },
  {
    name: 'chart.labels 值非字符串拒绝不抛',
    input: { core, chart: { ...chart, labels: { c1: '中心一', c2: 42 as unknown as string } }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_LABELS_INVALID'],
  },
  {
    name: '坐标非有限（图表 point x=Infinity）拒绝不抛',
    input: { core, chart: { ...chart, points: [{ ...chart.points[0]!, x: Infinity }, chart.points[1]!] }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID', 'VIZ_POINT_MISSING:c1'],
  },
  {
    name: '坐标非有限（用例 point x=NaN）拒绝不抛',
    input: { core: { ...core, points: [{ ...core.points[0]!, x: NaN }, core.points[1]!] }, chart, grid },
    checkedPoints: 1,
    ok: false,
    codes: ['VIZ_CORE_POINTS_INVALID', 'VIZ_GRID_CENTER_UNEXPECTED:c1', 'VIZ_LABEL_UNKNOWN:c1', 'VIZ_UNEXPECTED_POINT:c1'],
  },
  {
    name: '数值非有限（网格 cell value=NaN）拒绝不抛',
    input: { core, chart, grid: { ...grid, cells: [{ x: 'c1', y: 'score', value: NaN }, grid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELLS_INVALID', 'VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: '坐标非有限（网格 cell x=Infinity）拒绝不抛',
    input: { core, chart, grid: { ...grid, cells: [{ x: Infinity, y: 'score', value: 10 }, grid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELLS_INVALID', 'VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: 'core.encode 为 null 拒绝不抛',
    input: { core: { ...core, encode: null as unknown as VizEncode }, chart, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED', 'VIZ_ENCODE_UNSUPPORTED'],
  },
  {
    name: 'core.encode 缺省拒绝不抛',
    input: { core: { ...core, encode: undefined as unknown as VizEncode }, chart, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED', 'VIZ_ENCODE_UNSUPPORTED'],
  },
  {
    name: 'core.encode 非对象（symbol）拒绝不抛',
    input: { core: { ...core, encode: Symbol('enc') as unknown as VizEncode }, chart, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED', 'VIZ_ENCODE_UNSUPPORTED'],
  },
  {
    name: 'chart.encode 非对象（字符串）拒绝不抛',
    input: { core, chart: { ...chart, encode: 'x' as unknown as VizEncode }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: 'grid.encode 非对象（symbol）拒绝不抛',
    input: { core, chart, grid: { ...grid, encode: Symbol('enc') as unknown as VizEncode } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_ENCODE_TAMPERED'],
  },
  {
    name: '空图：用例 points 为空数组拒绝不抛（核心零点不得通过）',
    input: {
      core: { ...core, points: [] },
      chart: { ...chart, labels: undefined, points: [] },
      grid: { ...grid, centers: [], cells: [] },
    },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_CORE_POINTS_EMPTY'],
  },
  {
    name: '网格 x 混型：用例 "1" 与网格 1 不互相命中（拒绝）',
    input: {
      core: { ...core, points: [{ ...core.points[0]!, x: '1' }, core.points[1]!] },
      chart: { ...chart, points: [{ ...chart.points[0]!, x: '1' }, chart.points[1]!] },
      grid: { ...grid, cells: [{ x: 1, y: 'score', value: 10 }, grid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: '网格 y 混型：用例 1 与网格 "1" 不互相命中（拒绝）',
    input: {
      core: { ...core, points: [{ ...core.points[0]!, y: 1 }, core.points[1]!] },
      chart: { ...chart, points: [{ ...chart.points[0]!, y: 1 }, chart.points[1]!] },
      grid: { ...grid, cells: [{ x: 'c1', y: '1', value: 10 }, grid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: '图表 x 混型：用例 "1" 与图表 1 判坐标不一致（拒绝）',
    input: {
      core: { ...core, points: [{ ...core.points[0]!, x: '1' }, core.points[1]!] },
      chart: { ...chart, points: [{ ...chart.points[0]!, x: 1 }, chart.points[1]!] },
      grid: { ...grid, cells: [{ x: '1', y: 'score', value: 10 }, grid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_MISMATCH'],
  },
  {
    name: '图表 y 混型：用例 1 与图表 "1" 判坐标不一致（拒绝）',
    input: {
      core: { ...core, points: [{ ...core.points[0]!, y: 1 }, core.points[1]!] },
      chart: { ...chart, points: [{ ...chart.points[0]!, y: '1' }, chart.points[1]!] },
      grid: { ...grid, cells: [{ x: 'c1', y: 1, value: 10 }, grid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_COORDINATE_MISMATCH'],
  },
  {
    name: '同型正例：数值坐标 1/2 两端与网格一致通过',
    input: {
      core: { ...core, points: [{ centerId: 'c1', centerName: '中心一', x: 1, y: 2, value: 10 }, core.points[1]!] },
      chart: { ...chart, points: [{ centerId: 'c1', centerName: '中心一', x: 1, y: 2, value: 10 }, chart.points[1]!] },
      grid: { ...grid, cells: [{ x: 1, y: 2, value: 10 }, grid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '同型正例：字符串坐标 "1"/"2" 两端与网格一致通过',
    input: {
      core: { ...core, points: [{ centerId: 'c1', centerName: '中心一', x: '1', y: '2', value: 10 }, core.points[1]!] },
      chart: { ...chart, points: [{ centerId: 'c1', centerName: '中心一', x: '1', y: '2', value: 10 }, chart.points[1]!] },
      grid: { ...grid, cells: [{ x: '1', y: '2', value: 10 }, grid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: true,
    codes: [],
  },
  {
    name: '重复格点键保留原始 JSON 类型（数值 1 与字符串 "1" 不碰撞）',
    input: {
      core: { ...core, points: [{ ...core.points[0]!, x: 1 }, core.points[1]!] },
      chart: { ...chart, points: [{ ...chart.points[0]!, x: 1 }, chart.points[1]!] },
      grid: { ...grid, cells: [{ x: 1, y: 'score', value: 10 }, { x: 1, y: 'score', value: 10 }, grid.cells[1]!] },
    },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELL_DUPLICATE:[1,"score"]'],
  },
  {
    name: '畸形假值非缺失：顶层 chart=0 判结构无效而非缺失',
    input: { core, chart: 0 as unknown as VizChart, grid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_INPUT_INVALID'],
  },
  {
    name: '畸形假值非缺失：顶层 grid="" 判结构无效而非缺失',
    input: { core, chart, grid: '' as unknown as VizGrid },
    checkedPoints: 0,
    ok: false,
    codes: ['VIZ_INPUT_INVALID'],
  },
  {
    name: '畸形假值非缺失：网格 cell value=false 判无效而非合法零值',
    input: { core, chart, grid: { ...grid, cells: [{ x: 'c1', y: 'score', value: false as unknown as number }, grid.cells[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CELLS_INVALID', 'VIZ_GRID_CELL_MISSING:c1'],
  },
  {
    name: '畸形假值非缺失：图表 point x="" 空串判无效非缺失',
    input: { core, chart: { ...chart, points: [{ ...chart.points[0]!, x: '' }, chart.points[1]!] }, grid },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_CHART_POINTS_INVALID', 'VIZ_POINT_MISSING:c1'],
  },
  {
    name: '畸形假值非缺失：网格 center centerName="" 判无效非缺失',
    input: { core, chart, grid: { ...grid, centers: [{ centerId: 'c1', centerName: '' }, grid.centers[1]!] } },
    checkedPoints: 2,
    ok: false,
    codes: ['VIZ_GRID_CENTERS_INVALID', 'VIZ_GRID_CENTER_MISSING:c1'],
  },
];

const normalize = (codes: readonly string[]): string[] => [...codes].sort();

for (const parityCase of parityCases) {
  test(`viz 两端同输入 parity（PC 端）：${parityCase.name}`, () => {
    const result = validateVizSourceCase({
      core: parityCase.input.core,
      sourceCase,
      chart: parityCase.input.chart,
      grid: parityCase.input.grid,
    });
    assert.equal(result.ok, parityCase.ok, result.reasonCodes.join(','));
    assert.equal(result.checkedPoints, parityCase.checkedPoints);
    assert.deepEqual(normalize(result.reasonCodes), normalize(parityCase.codes));
  });
}

test('EL15V11：网格单中心改名且图表标签正确时只报一条网格差异，不牵连图表', () => {
  const result = validateVizSourceCase({
    core,
    sourceCase,
    chart,
    grid: { ...grid, centers: [{ centerId: 'c1', centerName: '网格改名' }, grid.centers[1]!] },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(normalize(result.reasonCodes), ['VIZ_LABEL_MISMATCH:c1']);
  assert.equal(result.differences.length, 1);
  assert.ok(!result.differences.join('|').includes('网格改名'), result.differences.join('|'));
});
