/** EL-15 dm-viz 来源 case 入口守卫（生产接线）。
 *
 *  中心名称、坐标、数值与独立格点逐一对应；标签互换、encode 交换、维度解释形状非法/三方不一致与格点不符一律拒绝；
 *  来源 case 必须可追溯（来源事件、个案编号、来源版本、项目范围 + 服务端摘要），错版与篡改拒绝。
 *
 *  REV-DSH r3-C：格点复合键用无歧义序列化，重复格点显式拒绝（不得静默覆盖）；
 *  来源摘要必须绑定服务端实读数据（dataDigest 参与摘要计算），模型自报 trace + 自算摘要不构成凭据。
 *
 *  开关 `PLUGIN_SOURCE_CASE_GATE` 默认关（与平台 scenarios/plugin-source-cases.ts 同名同义）；
 *  关闭时守卫工具 fail-closed 返回 PLUGIN_SOURCE_CASE_GATE_OFF，旧图表路径不受影响。
 *  本模块为纯函数：不写盘、不联网，只做输入校验与独立格点复核。
 */
import { createHash } from 'node:crypto';

export const PLUGIN_SOURCE_CASE_GATE_FLAG = 'PLUGIN_SOURCE_CASE_GATE';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 一律关闭。 */
export function pluginSourceCaseGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[PLUGIN_SOURCE_CASE_GATE_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

export interface VizSourceTrace {
  sourceEventId: string;
  caseId: string;
  sourceVersion: string;
  projectScope: string;
}

export interface VizSourceCase extends VizSourceTrace {
  /** 服务端记录的规范摘要；任何来源字段被改动都会失配。 */
  sourceDigest: string;
}

/** 服务端实读绑定：由插件生产接线在实读数据集后记录，模型不可自报。 */
export interface VizTrustedBinding {
  /** 服务端实读数据的版本标识（实读数据集 sha256）。 */
  sourceVersion: string;
  /** 服务端实读数据摘要，参与来源摘要计算；模型不持有原文即无法伪造。 */
  dataDigest: string;
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return '';
}

/** 来源 case 规范摘要（sha256，稳定键序）。 */
export function vizSourceCaseDigestOf(trace: VizSourceTrace): string {
  return createHash('sha256').update(canonical({
    sourceEventId: trace.sourceEventId,
    caseId: trace.caseId,
    sourceVersion: trace.sourceVersion,
    projectScope: trace.projectScope,
  })).digest('hex');
}

/** 绑定摘要：trace + 服务端 dataDigest/boundSourceVersion 一并入摘要（CR03 反自证）。 */
export function vizBoundDigestOf(trace: VizSourceTrace, trusted: VizTrustedBinding): string {
  return createHash('sha256').update(canonical({
    sourceEventId: trace.sourceEventId,
    caseId: trace.caseId,
    sourceVersion: trace.sourceVersion,
    projectScope: trace.projectScope,
    boundSourceVersion: trusted.sourceVersion,
    dataDigest: trusted.dataDigest,
  })).digest('hex');
}

/** 构造带摘要的来源 case（调用方装配用；有服务端绑定时必须用绑定摘要）。 */
export function buildVizSourceCase(trace: VizSourceTrace, trusted?: VizTrustedBinding): VizSourceCase {
  return { ...trace, sourceDigest: trusted ? vizBoundDigestOf(trace, trusted) : vizSourceCaseDigestOf(trace) };
}

/** CR03 反自证校验：来源 case 必须绑定服务端实读数据；缺失/错版/摘要不绑返回原因码，通过返回 null。 */
export function vizTrustedBindingViolation(
  sourceCase: VizSourceCase | null | undefined,
  trusted: VizTrustedBinding | null | undefined,
): string | null {
  if (!trusted || typeof trusted.sourceVersion !== 'string' || trusted.sourceVersion === ''
    || typeof trusted.dataDigest !== 'string' || trusted.dataDigest === '') return 'SOURCE_BINDING_MISSING';
  if (!traceFieldsPresent(sourceCase)) return 'SOURCE_CASE_MISSING';
  if (sourceCase.sourceVersion !== trusted.sourceVersion) return 'SOURCE_VERSION_UNBOUND';
  if (sourceCase.sourceDigest !== vizBoundDigestOf(sourceCase, trusted)) return 'SOURCE_CASE_UNBOUND';
  return null;
}

/** REV-DSH r6-C6 CR01：run 身份只取 worker reader 经 ctx.clinicalKnowledge.runId 注入的真实 run
 *  （宿主 pipeline.js:109 每次调用 rootCallId=callId、不是 run；禁止 callId 回退与模型自报）。
 *  空串/非字符串一律视为缺源（fail-closed）。 */
export function vizRunIdOf(knowledge: unknown): string | null {
  const runId = (knowledge as { runId?: unknown } | null | undefined)?.runId;
  return typeof runId === 'string' && runId.trim() !== '' ? runId.trim() : null;
}

/** 会话作用域：exec.agent.session 对象（宿主合同）；缺失返回 null（fail-closed）。 */
export function vizSessionOf(exec: unknown): object | null {
  const session = (exec as { agent?: { session?: unknown } } | null | undefined)?.agent?.session;
  return session !== null && typeof session === 'object' ? (session as object) : null;
}

/** CR03：可信绑定只来自服务端实读导入（dm_viz_import_xlsx）；dm_viz_define_dataset 的模型自报 rowsJson 不构成实读。 */
export interface VizImportedDataset {
  datasetId: string;
  dataDigest: string;
  sheet?: string;
}

/** CR03：来源 case 按版本精确绑定本 session 本 run 实读导入的数据集（不用 datasets[0] 顶替）。
 *  返回 violation（null=通过）与匹配到的 trusted/datasetId 供签发 check 凭据。 */
export function vizImportedBindingViolation(
  sourceCase: VizSourceCase | null | undefined,
  imported: readonly VizImportedDataset[] | null | undefined,
): { violation: string | null; trusted: VizTrustedBinding | null; datasetId: string | null } {
  if (!imported || imported.length === 0) return { violation: 'SOURCE_BINDING_MISSING', trusted: null, datasetId: null };
  if (!traceFieldsPresent(sourceCase)) return { violation: 'SOURCE_CASE_MISSING', trusted: null, datasetId: null };
  const matched = imported.find((entry) => entry.dataDigest === sourceCase.sourceVersion);
  if (!matched) return { violation: 'SOURCE_VERSION_UNBOUND', trusted: null, datasetId: null };
  const trusted: VizTrustedBinding = { sourceVersion: matched.dataDigest, dataDigest: matched.dataDigest };
  return { violation: vizTrustedBindingViolation(sourceCase, trusted), trusted, datasetId: matched.datasetId };
}

/** CR03：check 成功凭据（dm_viz_build 消费）；绑定 session+真实 run+datasetId+当版实读摘要，防漏 check/跨 run/数据变更/篡改。 */
export interface VizCheckCredential {
  datasetId: string;
  dataDigest: string;
  checkDigest: string;
}

export function vizCheckDigestOf(input: { datasetId: string; dataDigest: string; sessionKey: string; runId: string }): string {
  return createHash('sha256').update(canonical({
    datasetId: input.datasetId,
    dataDigest: input.dataDigest,
    sessionKey: input.sessionKey,
    runId: input.runId,
  })).digest('hex');
}

export function buildVizCheckCredential(input: { datasetId: string; dataDigest: string; sessionKey: string; runId: string }): VizCheckCredential {
  return {
    datasetId: input.datasetId,
    dataDigest: input.dataDigest,
    checkDigest: vizCheckDigestOf(input),
  };
}

/** CR03：dm_viz_build 消费凭据校验：先验凭据确由本 session+真实 run 服务端签发
 *  （自算/跨 session/跨 run/篡改一律 → SOURCE_CHECK_CROSS_RUN），再验 datasetId 与当版实读摘要
 *  （datasetId 不符或数据变更 → SOURCE_CHECK_DATA_CHANGED）；缺失/残缺 → SOURCE_CHECK_CREDENTIAL_MISSING；
 *  缺 runId → SOURCE_RUN_MISSING。 */
export function vizCheckCredentialViolation(
  credential: unknown,
  expected: { datasetId: string; dataDigest: string; sessionKey: string; runId: string },
): string | null {
  if (typeof expected.runId !== 'string' || expected.runId.trim() === '') return 'SOURCE_RUN_MISSING';
  if (!credential || typeof credential !== 'object') return 'SOURCE_CHECK_CREDENTIAL_MISSING';
  const record = credential as Record<string, unknown>;
  if (typeof record.datasetId !== 'string' || typeof record.dataDigest !== 'string' || typeof record.checkDigest !== 'string') {
    return 'SOURCE_CHECK_CREDENTIAL_MISSING';
  }
  if (record.datasetId !== expected.datasetId) return 'SOURCE_CHECK_DATA_CHANGED';
  const issuedHere = vizCheckDigestOf({
    datasetId: record.datasetId,
    dataDigest: record.dataDigest,
    sessionKey: expected.sessionKey,
    runId: expected.runId,
  }) === record.checkDigest;
  if (!issuedHere) return 'SOURCE_CHECK_CROSS_RUN';
  if (record.dataDigest !== expected.dataDigest) return 'SOURCE_CHECK_DATA_CHANGED';
  return null;
}

export interface VizEncode {
  x: string;
  y: string;
  series?: string;
}

export interface VizGuardPoint {
  centerId: string;
  centerName: string;
  x: string | number;
  y: string | number;
  value: number;
}

export interface VizGuardCore extends VizSourceTrace {
  chartId: string;
  dimension: string;
  encode: VizEncode;
  points: readonly VizGuardPoint[];
}

export interface VizGuardChart {
  dimension?: string;
  encode?: VizEncode;
  labels?: Readonly<Record<string, string>>;
  points: readonly VizGuardPoint[];
}

/** 独立格点复核基准（独立母本）。 */
export interface VizGuardGrid {
  dimension?: string;
  encode?: VizEncode;
  centers: readonly { centerId: string; centerName: string }[];
  cells: readonly { x: string | number; y: string | number; value: number }[];
}

export interface VizGuardResult {
  ok: boolean;
  reasonCodes: readonly string[];
  differences: readonly string[];
  checkedPoints: number;
}

/** 维度解释与 encode 字段的形状规则（开放词表，2026-12-27 用户裁定：不以写死清单限制 Harness 可视化的
 *  业务维度）。维度解释是 Harness 对图表维度的命名——中心、访视、表单、期段、数值之外可以是任何业务维度；
 *  守卫只要求它是有界、无控制字符的非空字符串，并在用例/图表/网格三方一致。完整性不靠词表：
 *  来源可追溯、服务端摘要绑定与格点逐一比对才是凭据。 */
export const VIZ_DIMENSION_MAX_LENGTH = 64;
export const vizDimensionWellFormed = (value: unknown): value is string =>
  typeof value === 'string'
  && value.trim() !== ''
  && value.length <= VIZ_DIMENSION_MAX_LENGTH
  && !/[\u0000-\u001f\u007f]/.test(value);

const traceFieldsPresent = (value: unknown): value is VizSourceTrace => {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return ['sourceEventId', 'caseId', 'sourceVersion', 'projectScope']
    .every((key) => typeof record[key] === 'string' && String(record[key]).trim() !== '');
};

const digestOk = (sourceCase: VizSourceCase, trusted?: VizTrustedBinding): boolean =>
  typeof sourceCase?.sourceDigest === 'string'
  && (sourceCase.sourceDigest === vizSourceCaseDigestOf(sourceCase)
    || (trusted !== undefined && sourceCase.sourceDigest === vizBoundDigestOf(sourceCase, trusted)));

/** 生产入口必经校验：来源 case 缺失或摘要失配时返回原因码；通过返回 null。
 *  REV-DSH r5-C5 CR03：有服务端实读绑定时必须传 trusted —— 绑定摘要（bound digest）才算已验证，
 *  仅凭模型自算摘要不得通过生产入口。 */
export function vizSourceCaseIntakeViolation(
  sourceCase: VizSourceCase | null | undefined,
  trusted?: VizTrustedBinding,
): string | null {
  if (!traceFieldsPresent(sourceCase)) return 'SOURCE_CASE_MISSING';
  if (!digestOk(sourceCase, trusted)) return 'SOURCE_CASE_TAMPERED';
  return null;
}

const axisSupported = (encode: VizEncode): boolean =>
  !!encode
  && vizDimensionWellFormed(encode.x)
  && vizDimensionWellFormed(encode.y)
  && (encode.series === undefined || vizDimensionWellFormed(encode.series));

const sameEncode = (left: VizEncode | null | undefined, right: VizEncode | null | undefined): boolean =>
  left !== null && left !== undefined && right !== null && right !== undefined
  && typeof left === 'object' && typeof right === 'object'
  && left.x === right.x && left.y === right.y && (left.series ?? null) === (right.series ?? null);

/** CR02：格点复合键用原始 JSON 元组（无歧义，数值 1 与字符串 '1' 严格区分），与平台 control 端同口径。 */
const cellKey = (x: string | number, y: string | number): string => JSON.stringify([x, y]);

/** 坐标差异文案用显示串（JSON 字面量保留数值/字符串类型），与格点键分离。 */
const coordText = (x: string | number, y: string | number): string => `${JSON.stringify(x)},${JSON.stringify(y)}`;

/** 差异文案用非抛序列化（与平台 control 端同口径）：动态值（symbol/undefined/非有限数/异常 getter）降级为可读文本，不抛。 */
const describeEncode = (value: unknown, depth = 0): string => {
  if (depth > 6) return '…';
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : String(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return String(value);
  if (typeof value === 'undefined') return 'undefined';
  if (typeof value === 'function') return 'function';
  if (Array.isArray(value)) return `[${value.map((item) => describeEncode(item, depth + 1)).join(',')}]`;
  if (typeof value === 'object') {
    try {
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${describeEncode(record[key], depth + 1)}`).join(',')}}`;
    } catch {
      return 'object';
    }
  }
  return typeof value;
};

/** 来源入口校验 + 图表/网格独立复核：标签互换、encode 交换、维度解释形状非法/不一致与格点不符一律拒绝。 */
export function validateVizSourceGuard(input: {
  sourceCase: VizSourceCase;
  core: VizGuardCore;
  chart: VizGuardChart;
  grid: VizGuardGrid;
  /** 服务端实读绑定：由生产接线传入后，绑定摘要（bound digest）同样视为已验证摘要。 */
  trusted?: VizTrustedBinding;
}): VizGuardResult {
  const reasonCodes: string[] = [];
  const differences: string[] = [];
  // 结构先验（两端一致）：顶层与动态属性类型先验；畸形直接拒绝，不进入后续字段访问、不抛错。
  const shapeRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  const shapePlainRecord = (value: unknown): value is Record<string, unknown> => {
    if (!shapeRecord(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  };
  const shapeId = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  const shapeCoord = (value: unknown): value is string | number =>
    (typeof value === 'string' && value.trim() !== '') || (typeof value === 'number' && Number.isFinite(value));
  const shapeValue = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  const shapeDimension = (value: unknown): value is string | null | undefined =>
    value === undefined || value === null || typeof value === 'string';
  const shapeReason = (value: unknown): string => {
    if (value === null) return 'null';
    if (Array.isArray(value)) return '数组';
    if (typeof value !== 'object') return typeof value;
    return '关键字段缺失或类型不符';
  };
  const inputRaw: unknown = input;
  if (inputRaw !== null && inputRaw !== undefined && !shapePlainRecord(inputRaw)) {
    return {
      ok: false,
      reasonCodes: ['VIZ_INPUT_INVALID'],
      differences: [`输入顶层结构无效：input 非普通对象（${shapeReason(inputRaw)}）`],
      checkedPoints: 0,
    };
  }
  const sourceCase = input?.sourceCase;
  const core = input?.core;
  const chart = input?.chart;
  const grid = input?.grid;
  if (!traceFieldsPresent(sourceCase)) reasonCodes.push('SOURCE_CASE_MISSING');
  else if (!digestOk(sourceCase, input?.trusted)) reasonCodes.push('SOURCE_CASE_TAMPERED');
  if (traceFieldsPresent(sourceCase) && traceFieldsPresent(core)) {
    if (core.sourceEventId !== sourceCase.sourceEventId || core.caseId !== sourceCase.caseId) reasonCodes.push('SOURCE_CASE_MISMATCH');
    if (core.sourceVersion !== sourceCase.sourceVersion) reasonCodes.push('SOURCE_VERSION_MISMATCH');
    if (core.projectScope !== sourceCase.projectScope) reasonCodes.push('SOURCE_PROJECT_MISMATCH');
  } else if (traceFieldsPresent(sourceCase)) {
    reasonCodes.push('CORE_SOURCE_MISSING');
  }
  // 缺失只认 undefined/null；其余假值（0、''、false、NaN）属畸形，交给结构先验判 VIZ_INPUT_INVALID。
  const hasMissingInput = [core, chart, grid].some((value: unknown) => value === undefined || value === null);
  if (hasMissingInput) {
    return { ok: false, reasonCodes: [...new Set([...reasonCodes, 'VIZ_INPUT_MISSING'])], differences, checkedPoints: 0 };
  }
  const invalidTop: string[] = [];
  if (!shapePlainRecord(core)) invalidTop.push('core');
  if (!shapePlainRecord(chart)) invalidTop.push('chart');
  if (!shapePlainRecord(grid)) invalidTop.push('grid');
  if (invalidTop.length > 0) {
    reasonCodes.push('VIZ_INPUT_INVALID');
    differences.push(`输入顶层结构无效：${invalidTop.join('、')} 非普通对象`);
    return { ok: false, reasonCodes: [...new Set(reasonCodes)], differences, checkedPoints: 0 };
  }
  const invalidDimensions: string[] = [];
  if (!shapeDimension(core.dimension)) invalidDimensions.push('core');
  if (!shapeDimension(chart.dimension)) invalidDimensions.push('chart');
  if (!shapeDimension(grid.dimension)) invalidDimensions.push('grid');
  if (invalidDimensions.length > 0) {
    reasonCodes.push('VIZ_DIMENSION_INVALID');
    differences.push(`dimension 非字符串：${invalidDimensions.join('、')}`);
    return { ok: false, reasonCodes: [...new Set(reasonCodes)], differences, checkedPoints: 0 };
  }
  const chartDimension = chart.dimension;
  const dimensions = [core.dimension, chartDimension, grid.dimension].filter(
    (dimension): dimension is string => dimension !== undefined && dimension !== null,
  );
  for (const dimension of dimensions) {
    if (!vizDimensionWellFormed(dimension)) {
      reasonCodes.push('VIZ_DIMENSION_INVALID');
      differences.push(`维度解释形状非法（须为 1–${VIZ_DIMENSION_MAX_LENGTH} 字符、无控制字符的非空字符串）：${dimension}`);
    }
  }
  // 正式校验强制要求图表维度解释：省略或 null 单独判缺失，不判不一致；显式不同值保留 VIZ_DIMENSION_MISMATCH。
  if (chartDimension === undefined || chartDimension === null) {
    reasonCodes.push('VIZ_DIMENSION_MISSING');
    differences.push('图表缺少维度解释');
  } else if (chartDimension !== core.dimension) {
    reasonCodes.push('VIZ_DIMENSION_MISMATCH');
    differences.push(`维度解释不一致：用例 ${core.dimension}，图表 ${chartDimension}`);
  }
  // 可选网格维度：null 与 undefined 同为未提供，不判不一致。
  if (grid.dimension !== undefined && grid.dimension !== null && grid.dimension !== core.dimension) {
    reasonCodes.push('VIZ_DIMENSION_MISMATCH');
    differences.push(`网格维度不一致：用例 ${core.dimension}，网格 ${grid.dimension}`);
  }
  if (!axisSupported(core.encode)) {
    reasonCodes.push('VIZ_ENCODE_UNSUPPORTED');
    differences.push(`encode 维度不支持：${describeEncode(core.encode)}`);
  }
  // 正式校验强制要求图表 encode：省略或 null 单独判缺失，不误报篡改也不抛 TypeError；
  // 显式不同值保留旧拒码 VIZ_ENCODE_TAMPERED（x/y 互换、系列互换或任意改写）。
  const chartEncode = chart.encode;
  if (chartEncode === undefined || chartEncode === null) {
    reasonCodes.push('VIZ_ENCODE_MISSING');
    differences.push('图表缺少 encode');
  } else if (!sameEncode(chartEncode, core.encode)) {
    reasonCodes.push('VIZ_ENCODE_TAMPERED');
    // 两端一致：仅双方相应维度实际存在、原不同且双向对调才标 x/y 互换或系列互换；
    // 新增维度或单向改写仍判 VIZ_ENCODE_TAMPERED，但不得误标互换。
    const coreX = core.encode?.x;
    const coreY = core.encode?.y;
    const coreSeries = core.encode?.series;
    const swapped = typeof coreX === 'string' && typeof coreY === 'string'
      && coreX !== coreY
      && chartEncode.x === coreY && chartEncode.y === coreX;
    const seriesSwapped = chartEncode.series !== undefined
      && coreSeries !== undefined
      && chartEncode.series !== coreSeries
      && ((chartEncode.series === coreX && chartEncode.x === coreSeries)
        || (chartEncode.series === coreY && chartEncode.y === coreSeries));
    differences.push(`encode 被改写${swapped ? '（x/y 互换）' : seriesSwapped ? '（系列互换）' : ''}：${describeEncode(chartEncode)}`);
  }
  if (grid.encode !== undefined && grid.encode !== null && !sameEncode(grid.encode, core.encode)) {
    reasonCodes.push('VIZ_ENCODE_TAMPERED');
    differences.push(`网格 encode 与用例不一致：${describeEncode(grid.encode)}`);
  }

  // 两端一致：先校验必需数组与每个图元结构；无效判分源 *_INVALID，不抛、不把畸形当空通过；
  // 坐标与 value 必须为有限数值（或字符串坐标）；合法 0 值、稀疏背景格与真实缺失（缺中心/缺格点）语义保持不变。
  const centerShapeValid = (value: unknown): boolean =>
    shapeRecord(value) && shapeId(value.centerId) && shapeId(value.centerName);
  const cellShapeValid = (value: unknown): boolean =>
    shapeRecord(value) && shapeCoord(value.x) && shapeCoord(value.y) && shapeValue(value.value);
  const pointShapeValid = (value: unknown): boolean =>
    shapeRecord(value) && shapeId(value.centerId) && shapeId(value.centerName)
    && shapeCoord(value.x) && shapeCoord(value.y) && shapeValue(value.value);

  const gridCenters = new Map<string, string>();
  if (!Array.isArray(grid.centers)) {
    reasonCodes.push('VIZ_GRID_CENTERS_INVALID');
    differences.push('网格 centers 非数组');
  }
  for (const [index, center] of (Array.isArray(grid.centers) ? grid.centers : []).entries()) {
    if (!centerShapeValid(center)) {
      reasonCodes.push('VIZ_GRID_CENTERS_INVALID');
      differences.push(`网格 centers 第 ${index} 项无效：${shapeReason(center)}`);
      continue;
    }
    if (gridCenters.has(center.centerId)) {
      reasonCodes.push(`VIZ_GRID_CENTER_DUPLICATE:${center.centerId}`);
      continue;
    }
    gridCenters.set(center.centerId, center.centerName);
  }
  const gridCells = new Map<string, number>();
  if (!Array.isArray(grid.cells)) {
    reasonCodes.push('VIZ_GRID_CELLS_INVALID');
    differences.push('网格 cells 非数组');
  }
  for (const [index, cell] of (Array.isArray(grid.cells) ? grid.cells : []).entries()) {
    if (!cellShapeValid(cell)) {
      reasonCodes.push('VIZ_GRID_CELLS_INVALID');
      differences.push(`网格 cells 第 ${index} 项无效：${shapeReason(cell)}`);
      continue;
    }
    const key = cellKey(cell.x, cell.y);
    // CR02：重复格点显式拒绝，不得静默覆盖（后写覆盖先写会掩盖独立复核矛盾）。
    if (gridCells.has(key)) {
      // 重复格点原因码用 JSON 元组键，坐标含逗号时仍无歧义。
      reasonCodes.push(`VIZ_GRID_CELL_DUPLICATE:${key}`);
      differences.push(`重复格点 ${key} 出现多次（值 ${gridCells.get(key)} 与 ${cell.value}），已拒绝`);
      continue;
    }
    gridCells.set(key, cell.value);
  }
  const corePoints = new Map<string, VizGuardPoint>();
  if (!Array.isArray(core.points)) {
    reasonCodes.push('VIZ_CORE_POINTS_INVALID');
    differences.push('用例 points 非数组');
  }
  for (const [index, point] of (Array.isArray(core.points) ? core.points : []).entries()) {
    if (!pointShapeValid(point)) {
      reasonCodes.push('VIZ_CORE_POINTS_INVALID');
      differences.push(`用例 points 第 ${index} 项无效：${shapeReason(point)}`);
      continue;
    }
    if (corePoints.has(point.centerId)) {
      reasonCodes.push(`VIZ_POINT_DUPLICATE:${point.centerId}`);
      continue;
    }
    corePoints.set(point.centerId, point);
  }
  // 核心零点不得通过：空图/全无效核心点显式拒绝（checkedPoints 以核心中心为分母）。
  if (Array.isArray(core.points) && corePoints.size === 0) {
    reasonCodes.push('VIZ_CORE_POINTS_EMPTY');
    differences.push('用例 points 无有效中心点（核心零点不得通过）');
  }
  const chartPoints = new Map<string, VizGuardPoint>();
  if (!Array.isArray(chart.points)) {
    reasonCodes.push('VIZ_CHART_POINTS_INVALID');
    differences.push('图表 points 非数组');
  }
  for (const [index, point] of (Array.isArray(chart.points) ? chart.points : []).entries()) {
    if (!pointShapeValid(point)) {
      reasonCodes.push('VIZ_CHART_POINTS_INVALID');
      differences.push(`图表 points 第 ${index} 项无效：${shapeReason(point)}`);
      continue;
    }
    if (chartPoints.has(point.centerId)) {
      reasonCodes.push(`VIZ_POINT_DUPLICATE:${point.centerId}`);
      continue;
    }
    chartPoints.set(point.centerId, point);
  }

  // 网格中心集合按 core 中心集合校验：额外网格中心拒绝；合法稀疏背景格（不入 core 的格点）不拒绝。
  for (const centerId of gridCenters.keys()) {
    if (!corePoints.has(centerId)) {
      reasonCodes.push(`VIZ_GRID_CENTER_UNEXPECTED:${centerId}`);
      differences.push(`网格出现用例未声明的中心：${centerId}`);
    }
  }

  // 标签映射（中心 id → 名称）：先结构校验（普通对象 + 字符串值），畸形判 VIZ_CHART_LABELS_INVALID 不抛；
  // 合法映射按 core 中心集合拒绝未知标签；仅两个不同中心确为双向互换才判 SWAPPED，其余单改判 MISMATCH 且不回显标签值。
  const expectedLabelOf = (centerId: string): string | undefined =>
    corePoints.get(centerId)?.centerName ?? gridCenters.get(centerId);
  const chartLabels = chart.labels;
  if (chartLabels !== undefined) {
    if (!shapePlainRecord(chartLabels)) {
      reasonCodes.push('VIZ_CHART_LABELS_INVALID');
      differences.push(`图表 labels 非普通对象：${shapeReason(chartLabels)}`);
    } else if (Object.values(chartLabels).some((label) => typeof label !== 'string')) {
      reasonCodes.push('VIZ_CHART_LABELS_INVALID');
      differences.push('图表 labels 含非字符串标签值');
    } else {
      const labelSwapPair = (centerId: string, label: string, expected: string): boolean =>
        [...corePoints.keys()].some((otherId) => {
          if (otherId === centerId) return false;
          const otherExpected = expectedLabelOf(otherId);
          return otherExpected !== undefined && otherExpected !== expected
            && chartLabels[otherId] === expected && otherExpected === label;
        });
      for (const [centerId, label] of Object.entries(chartLabels)) {
        if (!corePoints.has(centerId)) {
          reasonCodes.push(`VIZ_LABEL_UNKNOWN:${centerId}`);
          differences.push(`图表标签引用用例未声明的中心：${centerId}`);
          continue;
        }
        const expectedName = expectedLabelOf(centerId);
        if (expectedName !== undefined && label !== expectedName) {
          const swapped = labelSwapPair(centerId, label, expectedName);
          reasonCodes.push(`${swapped ? 'VIZ_LABEL_SWAPPED' : 'VIZ_LABEL_MISMATCH'}:${centerId}`);
          differences.push(swapped ? `中心 ${centerId} 标签与其他中心互换` : `中心 ${centerId} 标签被改写（非互换）`);
        }
      }
    }
  }

  // checkedPoints 以 core（用例）中心为唯一分母；图表/网格额外项不计入。
  // EL15V10：缺图表数据点时仍独立复核网格中心与格点（不因 continue 漏检），同一格点错误不重复上报。
  const gridNameSwappedPair = (centerId: string, gridName: string, coreName: string): boolean =>
    [...corePoints.keys()].some((otherId) => {
      if (otherId === centerId) return false;
      const otherCoreName = corePoints.get(otherId)?.centerName;
      return otherCoreName !== undefined && otherCoreName !== coreName
        && gridCenters.get(otherId) === coreName && gridName === otherCoreName;
    });
  const pointNameSwappedPair = (centerId: string, chartName: string, coreName: string): boolean =>
    [...corePoints.keys()].some((otherId) => {
      if (otherId === centerId) return false;
      const otherCoreName = corePoints.get(otherId)?.centerName;
      return otherCoreName !== undefined && otherCoreName !== coreName
        && chartPoints.get(otherId)?.centerName === coreName && chartName === otherCoreName;
    });
  let checkedPoints = 0;
  for (const [centerId, corePoint] of corePoints) {
    checkedPoints += 1;
    const gridName = gridCenters.get(centerId);
    if (gridName === undefined) {
      reasonCodes.push(`VIZ_GRID_CENTER_MISSING:${centerId}`);
      differences.push(`网格缺少中心：${centerId}`);
    } else if (gridName !== corePoint.centerName) {
      const swapped = gridNameSwappedPair(centerId, gridName, corePoint.centerName);
      reasonCodes.push(`${swapped ? 'VIZ_LABEL_SWAPPED' : 'VIZ_LABEL_MISMATCH'}:${centerId}`);
      differences.push(swapped ? `中心 ${centerId} 名称与其他中心互换` : `中心 ${centerId} 名称与用例不一致（非互换）`);
    }
    const gridValue = gridCells.get(cellKey(corePoint.x, corePoint.y));
    if (gridValue === undefined) {
      reasonCodes.push(`VIZ_GRID_CELL_MISSING:${centerId}`);
      differences.push(`网格缺格点 (${coordText(corePoint.x, corePoint.y)})`);
    } else if (gridValue !== corePoint.value) {
      reasonCodes.push(`VIZ_GRID_VALUE_MISMATCH:${centerId}`);
      differences.push(`格点 (${coordText(corePoint.x, corePoint.y)}) 独立复核不一致：用例 ${corePoint.value}，网格 ${gridValue}`);
    }
    const chartPoint = chartPoints.get(centerId);
    if (chartPoint === undefined) {
      reasonCodes.push(`VIZ_POINT_MISSING:${centerId}`);
      differences.push(`图表缺少中心数据点：${centerId}`);
      continue;
    }
    if (chartPoint.centerName !== corePoint.centerName) {
      const swapped = pointNameSwappedPair(centerId, chartPoint.centerName, corePoint.centerName);
      reasonCodes.push(`${swapped ? 'VIZ_LABEL_SWAPPED' : 'VIZ_LABEL_MISMATCH'}:${centerId}`);
      differences.push(swapped ? `中心 ${centerId} 图表名称与其他中心互换` : `中心 ${centerId} 图表名称与用例不一致（非互换）`);
    }
    if (chartPoint.x !== corePoint.x || chartPoint.y !== corePoint.y) {
      // 互换识破：与本点轴互换，或与其他中心的坐标对互换（双方互为对方坐标对），都判 VIZ_COORDINATE_SWAPPED；
      // 单向错位不构成成对互换，判 VIZ_COORDINATE_MISMATCH。
      const axisSwapped = chartPoint.x === corePoint.y && chartPoint.y === corePoint.x;
      const pairSwapped = [...corePoints.keys()].some((otherId) =>
        otherId !== centerId
        && chartPoint.x === corePoints.get(otherId)?.x && chartPoint.y === corePoints.get(otherId)?.y
        && chartPoints.get(otherId)?.x === corePoint.x && chartPoints.get(otherId)?.y === corePoint.y);
      reasonCodes.push(axisSwapped || pairSwapped ? 'VIZ_COORDINATE_SWAPPED' : 'VIZ_COORDINATE_MISMATCH');
      differences.push(`中心 ${centerId} 坐标不一致：期望 (${coordText(corePoint.x, corePoint.y)})，实际 (${coordText(chartPoint.x, chartPoint.y)})`);
    }
    if (chartPoint.value !== corePoint.value) {
      reasonCodes.push(`VIZ_VALUE_MISMATCH:${centerId}`);
      differences.push(`中心 ${centerId} 数值不一致：期望 ${corePoint.value}，实际 ${chartPoint.value}`);
    }
    if (gridValue !== undefined && gridValue === corePoint.value && chartPoint.value !== gridValue) {
      reasonCodes.push(`VIZ_GRID_VALUE_MISMATCH:${centerId}`);
      differences.push(`图表数值与格点不一致：中心 ${centerId} 图表 ${chartPoint.value}，网格 ${gridValue}`);
    }
  }
  for (const centerId of chartPoints.keys()) {
    if (!corePoints.has(centerId)) {
      reasonCodes.push(`VIZ_UNEXPECTED_POINT:${centerId}`);
      differences.push(`图表出现用例未声明的中心：${centerId}`);
    }
  }
  const uniqueCodes = [...new Set(reasonCodes)];
  return { ok: uniqueCodes.length === 0, reasonCodes: uniqueCodes, differences, checkedPoints };
}
