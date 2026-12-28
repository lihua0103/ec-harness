/** EL-15 dm-listing / dm-participants / dm-viz 独立场景来源入口与对照校验。
 *
 *  每个插件只接受可追溯的来源 case（来源事件、个案编号、来源版本、项目范围 + 服务端摘要），
 *  并对照独立母本/数据域/格点做独立核对；缺口、篡改、口径冲突与借域补齐一律拒绝并给出原因码。
 *  三插件场景声明不得引用或复制 DVP 场景标识、专有步骤名与 DVP 场景结构。
 *
 *  开关 `PLUGIN_SOURCE_CASE_GATE` 默认关；纯函数、只处理合成夹具，不写盘、不联网。
 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';
import { SCENARIOS_V1 } from './scenarios.v1.js';
import { SCENARIO_TEMPLATES_V1 } from './templates.v1.js';

export const PLUGIN_SOURCE_CASE_GATE_FLAG = 'PLUGIN_SOURCE_CASE_GATE';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 一律关闭。 */
export function pluginSourceCaseGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[PLUGIN_SOURCE_CASE_GATE_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  throw new PlatformError('PLUGIN_SOURCE_CASE_INVALID', 'non-json-value');
}

const stableDigest = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');

// ── 来源 case 入口（三插件共用） ──────────────────────────────────────────────────────

export interface SourceCaseTrace {
  sourceEventId: string;
  caseId: string;
  sourceVersion: string;
  projectScope: string;
}

export interface SourceCaseRecord extends SourceCaseTrace {
  /** 服务端记录的规范摘要；任何来源字段被改动都会失配。 */
  sourceDigest: string;
}

/** 来源 case 规范摘要（sha256，稳定键序）。 */
export function sourceCaseDigestOf(trace: SourceCaseTrace): string {
  return stableDigest({
    sourceEventId: trace.sourceEventId,
    caseId: trace.caseId,
    sourceVersion: trace.sourceVersion,
    projectScope: trace.projectScope,
  });
}

/** 构造带摘要的来源 case（测试与调用方装配用）。 */
export function buildSourceCase(trace: SourceCaseTrace): SourceCaseRecord {
  return { ...trace, sourceDigest: sourceCaseDigestOf(trace) };
}

const traceFieldsPresent = (value: unknown): value is SourceCaseTrace => {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return ['sourceEventId', 'caseId', 'sourceVersion', 'projectScope']
    .every((key) => typeof record[key] === 'string' && String(record[key]).trim() !== '');
};

/** 来源入口校验：缺失、篡改、与 core 不一致都返回原因码。 */
function checkSourceCase(
  sourceCase: SourceCaseRecord | null | undefined,
  core: SourceCaseTrace | null | undefined,
): string[] {
  const reasons: string[] = [];
  if (!traceFieldsPresent(sourceCase)) return ['SOURCE_CASE_MISSING'];
  if (typeof sourceCase.sourceDigest !== 'string'
    || sourceCase.sourceDigest !== sourceCaseDigestOf(sourceCase)) {
    reasons.push('SOURCE_CASE_TAMPERED');
  }
  if (!traceFieldsPresent(core)) {
    reasons.push('CORE_SOURCE_MISSING');
    return reasons;
  }
  if (core.sourceEventId !== sourceCase.sourceEventId || core.caseId !== sourceCase.caseId) {
    reasons.push('SOURCE_CASE_MISMATCH');
  }
  if (core.sourceVersion !== sourceCase.sourceVersion) reasons.push('SOURCE_VERSION_MISMATCH');
  if (core.projectScope !== sourceCase.projectScope) reasons.push('SOURCE_PROJECT_MISMATCH');
  return reasons;
}

// ── 1. dm-listing 来源 case 校验 ──────────────────────────────────────────────────────

export interface ListingCore extends SourceCaseTrace {
  denominator: number;
  dedupeKey: string;
  aggregationLevel: string;
  detailRows: readonly Record<string, unknown>[];
  fieldVisitMapping: Readonly<Record<string, string>>;
  specVersion: string;
}

export interface ListingReference {
  sourceVersion: string;
  denominator: number;
  dedupeKey: string;
  aggregationLevel: string;
  detailRowCount: number;
  fieldVisitMapping: Readonly<Record<string, string>>;
  specVersion: string;
}

export interface ListingSourceCaseResult {
  ok: boolean;
  reasonCodes: readonly string[];
  differences: readonly string[];
  independent: { denominator: number; detailRows: number; dedupeKey: string } | null;
}

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 去重键值按原始类型归一：1 与 '1' 类型不同，不得混并；非原始值返回 null（歧义）。 */
function dedupeKeyValueOf(value: unknown): { type: string; text: string } | null {
  if (typeof value === 'string') return { type: 'string', text: value };
  if (typeof value === 'number') return Number.isFinite(value) ? { type: 'number', text: String(value) } : null;
  if (typeof value === 'boolean') return { type: 'boolean', text: String(value) };
  if (typeof value === 'bigint') return { type: 'bigint', text: value.toString() };
  return null;
}

/** 按去重键从明细行独立计算分母；缺键/缺字段/键值含分隔符/键列混型返回原因。 */
function independentDenominator(
  detailRows: readonly Record<string, unknown>[],
  dedupeKey: string,
): { denominator: number | null; reason: string | null } {
  // 非字符串/空白键受控拒绝（DEDUPE_KEY_INVALID），不得在 split 时抛 TypeError。
  if (typeof dedupeKey !== 'string' || dedupeKey.trim() === '') {
    return { denominator: null, reason: 'DEDUPE_KEY_INVALID' };
  }
  const fields = dedupeKey.split('+').map((part) => part.trim()).filter((part) => part !== '');
  if (fields.length === 0 || fields.join('+') !== dedupeKey.replace(/\s+/g, '')) {
    return { denominator: null, reason: 'DEDUPE_KEY_INVALID' };
  }
  const keys = new Set<string>();
  const fieldTypes = new Map<string, string>();
  for (const row of detailRows) {
    if (!row || typeof row !== 'object') return { denominator: null, reason: 'DETAIL_ROW_INVALID' };
    const parts: string[] = [];
    for (const field of fields) {
      if (!(field in row) || row[field] === null || row[field] === undefined) {
        return { denominator: null, reason: `DEDUPE_FIELD_MISSING:${field}` };
      }
      const keyed = dedupeKeyValueOf(row[field]);
      // 键值含单元分隔符或非原始类型会使复合键歧义，显式拒绝（fail-closed）。
      if (keyed === null || keyed.text.includes('\u001f')) {
        return { denominator: null, reason: `DEDUPE_KEY_AMBIGUOUS:${field}` };
      }
      // 同一键列类型混杂（如 1 与 '1'）报告歧义，禁止 String 强转混并，也不强造人数。
      const seenType = fieldTypes.get(field);
      if (seenType === undefined) fieldTypes.set(field, keyed.type);
      else if (seenType !== keyed.type) return { denominator: null, reason: `DEDUPE_KEY_AMBIGUOUS:${field}` };
      parts.push(keyed.text);
    }
    keys.add(parts.join('\u001f'));
  }
  return { denominator: keys.size, reason: null };
}

/** dm-listing：来源可追溯 + 独立母本对照（分母/去重键/汇总层次/明细行数/字段访视冻结映射）。 */
export function validateListingSourceCase(input: {
  core: ListingCore;
  sourceCase: SourceCaseRecord;
  reference: ListingReference;
}): ListingSourceCaseResult {
  const core = input?.core;
  const sourceCase = input?.sourceCase;
  const reference = input?.reference;
  const reasonCodes: string[] = [];
  const differences: string[] = [];

  reasonCodes.push(...checkSourceCase(sourceCase, core));
  if (!reference || typeof reference !== 'object') {
    return {
      ok: false,
      reasonCodes: [...new Set([...reasonCodes, 'REFERENCE_MISSING'])],
      differences,
      independent: null,
    };
  }
  if (traceFieldsPresent(sourceCase) && reference.sourceVersion !== sourceCase.sourceVersion) {
    reasonCodes.push('SOURCE_VERSION_MISMATCH');
    differences.push(`来源版本不一致：来源 ${sourceCase.sourceVersion}，母本 ${reference.sourceVersion}`);
  }
  // EL15L3：口径版本双端必填非空白 string 且原值严格相等，缺/错型/空白/不等同拒。
  const coreSpec = core?.specVersion;
  const referenceSpec = reference.specVersion;
  const coreSpecValid = typeof coreSpec === 'string' && coreSpec.trim() !== '';
  const referenceSpecValid = typeof referenceSpec === 'string' && referenceSpec.trim() !== '';
  if (!coreSpecValid || !referenceSpecValid || coreSpec !== referenceSpec) {
    reasonCodes.push('SPEC_CONFLICT');
    differences.push(`口径冲突：用例 ${String(coreSpec)}，母本 ${String(referenceSpec)}`);
  }
  const rawDetailRows: unknown = core?.detailRows;
  const detailRowsInvalid = rawDetailRows !== undefined && !Array.isArray(rawDetailRows);
  const detailRows = Array.isArray(rawDetailRows) ? rawDetailRows : [];
  // EL15L3：仅 undefined 按旧约定回退空明细；显式非数组受控拒，不跳过后续复核。
  if (detailRowsInvalid) {
    reasonCodes.push('DETAIL_ROW_INVALID');
    differences.push('明细行非数组');
  }
  if (traceFieldsPresent(core)) {
    // 独立母本核对：去重键、汇总层次、明细行数、字段/访视冻结映射；缺/坏分母不得跳过任一项。
    if (reference.dedupeKey !== core.dedupeKey) {
      reasonCodes.push('DEDUPE_KEY_MISMATCH');
      differences.push(`去重键不一致：用例 ${core.dedupeKey}，母本 ${reference.dedupeKey}`);
    }
    if (reference.aggregationLevel !== core.aggregationLevel) {
      reasonCodes.push('AGGREGATION_LEVEL_MISMATCH');
      differences.push(`汇总层次不一致：用例 ${core.aggregationLevel}，母本 ${reference.aggregationLevel}`);
    }
    if (detailRows.length !== reference.detailRowCount) {
      reasonCodes.push('DETAIL_ROW_COUNT_MISMATCH');
      differences.push(`明细行数不一致：用例 ${detailRows.length}，母本 ${reference.detailRowCount}`);
    }
    const mappingCore = canonical(Object.fromEntries(
      Object.entries(core.fieldVisitMapping ?? {}).sort(([left], [right]) => left.localeCompare(right)),
    ));
    const mappingRef = canonical(Object.fromEntries(
      Object.entries(reference.fieldVisitMapping ?? {}).sort(([left], [right]) => left.localeCompare(right)),
    ));
    if (mappingCore !== mappingRef) {
      reasonCodes.push('FIELD_VISIT_MAPPING_MISMATCH');
      differences.push('字段/访视冻结映射与独立母本不一致');
    }
    // 分母两端须为非负安全整数；缺失/非数/越界一律同拒（DENOMINATOR_MISMATCH），非数字不得跳过对照。
    const coreDenominatorValid = isNonNegativeSafeInteger(core.denominator);
    const referenceDenominatorValid = isNonNegativeSafeInteger(reference.denominator);
    if (!coreDenominatorValid || !referenceDenominatorValid) {
      reasonCodes.push('DENOMINATOR_MISMATCH');
      differences.push('分母缺失或非法：须为非负安全整数');
    } else if (core.denominator !== reference.denominator) {
      reasonCodes.push('DENOMINATOR_MISMATCH');
      differences.push(`分母与母本不一致：用例 ${core.denominator}，母本 ${reference.denominator}`);
    }
    const independent = independentDenominator(detailRows, core.dedupeKey);
    if (independent.reason !== null) {
      reasonCodes.push(independent.reason);
    } else if (independent.denominator !== null && referenceDenominatorValid
      && independent.denominator !== reference.denominator) {
      reasonCodes.push('DENOMINATOR_MISMATCH');
      differences.push(`分母独立复核不一致：独立计算 ${independent.denominator}，母本 ${reference.denominator}`);
    }
  }
  const uniqueCodes = [...new Set(reasonCodes)];
  return {
    ok: uniqueCodes.length === 0,
    reasonCodes: uniqueCodes,
    differences,
    independent: traceFieldsPresent(core) && typeof core.dedupeKey === 'string'
      ? {
        denominator: independentDenominator(detailRows, core.dedupeKey).denominator ?? -1,
        detailRows: detailRows.length,
        dedupeKey: core.dedupeKey,
      }
      : null,
  };
}

// ── 2. dm-participants 来源 case 校验 ─────────────────────────────────────────────────

export interface ParticipantsDomainRecord {
  domainId: string;
  source: 'project' | 'demo' | 'external' | string;
  recordCount: number;
  missingReason?: string | null;
}

export interface ParticipantsInventoryItem {
  domainId: string;
  recordCount: number;
  missingReason?: string | null;
}

export interface ParticipantsCore extends SourceCaseTrace {
  inventory: readonly ParticipantsInventoryItem[];
  filledFrom?: readonly string[];
  usedDomains?: readonly string[];
}

export interface ParticipantsSourceCaseResult {
  ok: boolean;
  reasonCodes: readonly string[];
  differences: readonly string[];
  inventory: readonly {
    domainId: string;
    source: string;
    recordCount: number;
    missing: boolean;
    missingReason: string | null;
  }[];
}

const isParticipantCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** dm-participants：只能用项目数据域，完整清点记录数与缺失原因，禁止借演示/其他域补齐。 */
export function validateParticipantsSourceCase(input: {
  core: ParticipantsCore;
  sourceCase: SourceCaseRecord;
  dataDomains: readonly ParticipantsDomainRecord[];
}): ParticipantsSourceCaseResult {
  const core = input?.core;
  const sourceCase = input?.sourceCase;
  const dataDomains = input?.dataDomains;
  const reasonCodes: string[] = [];
  const differences: string[] = [];
  reasonCodes.push(...checkSourceCase(sourceCase, core));
  if (!Array.isArray(dataDomains)) {
    throw new PlatformError('PLUGIN_SOURCE_CASE_INVALID', 'dataDomains');
  }
  const domains = dataDomains.filter((item) => item && typeof item.domainId === 'string' && item.domainId.trim() !== '');
  if (domains.length !== dataDomains.length) reasonCodes.push('PARTICIPANT_DOMAIN_INVALID');
  const projectDomains = new Map<string, ParticipantsDomainRecord>();
  const nonProjectDomains = new Map<string, ParticipantsDomainRecord>();
  const seenDomainIds = new Set<string>();
  for (const domain of domains) {
    if (seenDomainIds.has(domain.domainId)) {
      reasonCodes.push(`PARTICIPANT_DOMAIN_DUPLICATE:${domain.domainId}`);
      differences.push(`数据域重复：${domain.domainId}（拒绝覆盖）`);
      continue;
    }
    seenDomainIds.add(domain.domainId);
    if (domain.source === 'project') projectDomains.set(domain.domainId, domain);
    else nonProjectDomains.set(domain.domainId, domain);
  }
  if (nonProjectDomains.size > 0) {
    reasonCodes.push('PARTICIPANT_BORROWED_DOMAIN');
    differences.push(`数据域清单含非项目来源：${[...nonProjectDomains.keys()].join('、')}（演示人口/AE/实验室结果等不得用于补齐）`);
  }

  if (!Array.isArray(core?.inventory)) reasonCodes.push('PARTICIPANT_INVENTORY_INVALID');
  const inventoryItems = Array.isArray(core?.inventory) ? core.inventory : [];
  if (inventoryItems.length === 0) reasonCodes.push('PARTICIPANT_INVENTORY_MISSING');
  const reported = new Map<string, ParticipantsInventoryItem>();
  for (const item of inventoryItems) {
    if (!item || typeof item.domainId !== 'string' || item.domainId.trim() === '') {
      reasonCodes.push('PARTICIPANT_INVENTORY_INVALID');
      continue;
    }
    if (reported.has(item.domainId)) {
      reasonCodes.push(`PARTICIPANT_INVENTORY_DUPLICATE:${item.domainId}`);
      continue;
    }
    if (!isParticipantCount(item.recordCount)) {
      reasonCodes.push('PARTICIPANT_INVENTORY_INVALID');
      differences.push(`清点域 ${item.domainId} 记录数非法：${String(item.recordCount)}`);
    }
    reported.set(item.domainId, item);
  }

  if (Array.isArray(core?.filledFrom) && core.filledFrom.length > 0) {
    reasonCodes.push('PARTICIPANT_BORROWED_DOMAIN');
    differences.push(`使用非项目来源补齐：${core.filledFrom.join('、')}`);
  }
  if (Array.isArray(core?.usedDomains)) {
    for (const domainId of core.usedDomains) {
      if (!projectDomains.has(domainId)) {
        reasonCodes.push('PARTICIPANT_BORROWED_DOMAIN');
        differences.push(`使用非项目数据域：${domainId}`);
      }
    }
  }

  const inventory: ParticipantsSourceCaseResult['inventory'][number][] = [];
  for (const [domainId, domain] of projectDomains) {
    const referenceValid = isParticipantCount(domain.recordCount);
    if (!referenceValid) {
      reasonCodes.push('PARTICIPANT_DOMAIN_INVALID');
      differences.push(`项目数据域 ${domainId} 记录数非法：${String(domain.recordCount)}`);
    }
    const actualCount = referenceValid ? domain.recordCount : Number.NaN;
    const domainMissing = referenceValid
      ? (actualCount === 0 || (typeof domain.missingReason === 'string' && domain.missingReason.trim() !== ''))
      : true;
    const item = reported.get(domainId);
    const itemCountValid = item !== undefined && isParticipantCount(item.recordCount);
    inventory.push({
      domainId,
      source: domain.source,
      recordCount: actualCount,
      missing: domainMissing,
      missingReason: typeof item?.missingReason === 'string' ? item.missingReason : null,
    });
    if (item === undefined) {
      reasonCodes.push(`PARTICIPANT_INVENTORY_MISSING:${domainId}`);
      differences.push(`清点缺少项目数据域：${domainId}`);
      if (domainMissing) reasonCodes.push(`PARTICIPANT_MISSING_NOT_REPORTED:${domainId}`);
      continue;
    }
    if (referenceValid && itemCountValid && item.recordCount !== actualCount) {
      reasonCodes.push(`PARTICIPANT_INVENTORY_MISMATCH:${domainId}`);
      differences.push(`域 ${domainId} 记录数不一致：清点 ${item.recordCount}，项目实际 ${actualCount}`);
      if (item.recordCount > actualCount) {
        reasonCodes.push('PARTICIPANT_BORROWED_DOMAIN');
        differences.push(`域 ${domainId} 疑似借其他来源补齐`);
      }
    }
    if (domainMissing && (typeof item.missingReason !== 'string' || item.missingReason.trim() === '')) {
      reasonCodes.push(`PARTICIPANT_MISSING_NOT_REPORTED:${domainId}`);
      differences.push(`域 ${domainId} 缺失但未报告缺失原因`);
    }
  }
  // 清点里出现非项目来源的记录数 -> 视为借域补齐；额外域显式 0 保留，非法计数已在前面拒绝。
  for (const [domainId, item] of reported) {
    if (projectDomains.has(domainId)) continue;
    if (!isParticipantCount(item.recordCount)) continue;
    if (item.recordCount > 0) {
      reasonCodes.push('PARTICIPANT_BORROWED_DOMAIN');
      differences.push(nonProjectDomains.has(domainId)
        ? `清点使用了非项目来源域：${domainId}`
        : `清点包含项目未提供的数据域：${domainId}`);
    }
  }
  const uniqueCodes = [...new Set(reasonCodes)];
  return { ok: uniqueCodes.length === 0, reasonCodes: uniqueCodes, differences, inventory };
}

// ── 3. dm-viz 来源 case 校验 ──────────────────────────────────────────────────────────

export interface VizEncode {
  x: string;
  y: string;
  series?: string;
}

export interface VizPoint {
  centerId: string;
  centerName: string;
  x: string | number;
  y: string | number;
  value: number;
}

export interface VizChart {
  chartId: string;
  dimension?: string;
  encode?: VizEncode;
  labels?: Readonly<Record<string, string>>;
  points: readonly VizPoint[];
}

export interface VizGrid {
  dimension?: string;
  encode?: VizEncode;
  centers: readonly { centerId: string; centerName: string }[];
  cells: readonly { x: string | number; y: string | number; value: number }[];
}

export interface VizCore extends SourceCaseTrace {
  chartId: string;
  dimension: string;
  encode: VizEncode;
  points: readonly VizPoint[];
}

export interface VizSourceCaseResult {
  ok: boolean;
  reasonCodes: readonly string[];
  differences: readonly string[];
  checkedPoints: number;
}

/** 维度解释与 encode 字段的形状规则（开放词表，2026-12-27 用户裁定：不以写死清单限制 Harness 可视化的
 *  业务维度；与 plugins/dm-viz/src/source-guard.ts 同口径，由 viz-source-parity 测试钉住）。守卫只要求
 *  它是有界、无控制字符的非空字符串并在用例/图表/网格三方一致；完整性靠来源可追溯、摘要绑定与格点比对。 */
export const VIZ_DIMENSION_MAX_LENGTH = 64;
export const vizDimensionWellFormed = (value: unknown): value is string =>
  typeof value === 'string'
  && value.trim() !== ''
  && value.length <= VIZ_DIMENSION_MAX_LENGTH
  && !/[\u0000-\u001f\u007f]/.test(value);

const axisSupported = (encode: VizEncode): boolean =>
  vizDimensionWellFormed(encode?.x)
  && vizDimensionWellFormed(encode?.y)
  && (encode?.series === undefined || vizDimensionWellFormed(encode.series));

const sameEncode = (left: VizEncode | null | undefined, right: VizEncode | null | undefined): boolean =>
  left !== null && left !== undefined && right !== null && right !== undefined
  && typeof left === 'object' && typeof right === 'object'
  && left.x === right.x && left.y === right.y && (left.series ?? null) === (right.series ?? null);

/** 格点复合键用原始 JSON 元组（无歧义，数值 1 与字符串 '1' 严格区分），与插件 source-guard 同口径。 */
const cellKey = (x: string | number, y: string | number): string => JSON.stringify([x, y]);

/** 坐标差异文案用显示串（JSON 字面量保留数值/字符串类型），与格点键分离。 */
const coordText = (x: string | number, y: string | number): string => `${JSON.stringify(x)},${JSON.stringify(y)}`;

/** 差异文案用非抛序列化（与插件 source-guard 同口径）：动态值（symbol/undefined/非有限数/异常 getter）降级为可读文本，不抛。 */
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

/** dm-viz：中心名称、坐标、数值逐一对应；标签互换、encode 交换、维度解释形状非法/不一致与格点不符一律拒绝。 */
export function validateVizSourceCase(input: {
  core: VizCore;
  sourceCase: SourceCaseRecord;
  chart: VizChart;
  grid: VizGrid;
}): VizSourceCaseResult {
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
  const core = input?.core;
  const sourceCase = input?.sourceCase;
  const chart = input?.chart;
  const grid = input?.grid;
  reasonCodes.push(...checkSourceCase(sourceCase, core));
  // 缺失只认 undefined/null；其余假值（0、''、false、NaN）属畸形，交给结构先验判 VIZ_INPUT_INVALID。
  const hasMissingInput = [core, chart, grid].some((value: unknown) => value === undefined || value === null);
  if (hasMissingInput) {
    return {
      ok: false,
      reasonCodes: [...new Set([...reasonCodes, 'VIZ_INPUT_MISSING'])],
      differences,
      checkedPoints: 0,
    };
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
    // CR02：重复格点显式拒绝，不得静默覆盖（后写覆盖先写会掩盖独立复核矛盾），与插件 source-guard 同口径。
    if (gridCells.has(key)) {
      // 重复格点原因码用 JSON 元组键，坐标含逗号时仍无歧义。
      reasonCodes.push(`VIZ_GRID_CELL_DUPLICATE:${key}`);
      differences.push(`重复格点 ${key} 出现多次（值 ${gridCells.get(key)} 与 ${cell.value}），已拒绝`);
      continue;
    }
    gridCells.set(key, cell.value);
  }

  const corePoints = new Map<string, VizPoint>();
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
  const chartPoints = new Map<string, VizPoint>();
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
  return {
    ok: uniqueCodes.length === 0,
    reasonCodes: uniqueCodes,
    differences,
    checkedPoints,
  };
}

// ── 4. 三插件场景声明不得引用/复制 DVP 场景 ──────────────────────────────────────────

export type PluginId = 'dm-listing' | 'dm-participants' | 'dm-viz';

/** DVP 场景复用禁止码（EL-15 反向验收）。 */
export const DVP_SCENARIO_REUSE_FORBIDDEN = 'DVP_SCENARIO_REUSE_FORBIDDEN';
export const DVP_SCENARIO_ID_PREFIX = 'dvp.';

const PLUGIN_APP: Record<PluginId, string> = {
  'dm-listing': 'ec.listing',
  'dm-participants': 'ec.participants',
  'dm-viz': 'ec.viz',
};

/** DVP 专有步骤名/工件名/交付物标识：插件场景不得复用。 */
export const DVP_SPECIFIC_TOKENS: readonly string[] = [
  'dvp.',
  'dvp_check_sheet',
  'check_rule_sheet',
  'dvp-lead',
  'dvp-contribute',
  'dvp-integrate',
  'dvp-review',
  'dvp 候选工作簿',
  '规则诊断',
  '用例候选',
];

export interface PluginScenarioDeclaration {
  id?: string;
  apps?: readonly string[];
  inputArtifacts?: readonly string[];
  deliverables?: readonly string[];
  notes?: string;
  coauthorStructure?: unknown;
}

export interface PluginScenarioValidationResult {
  ok: boolean;
  plugin: PluginId;
  reasonCodes: readonly string[];
  differences: readonly string[];
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item, out, depth + 1);
  }
}

/** 校验一个插件场景声明：不得引用 DVP 场景标识/专有步骤名，也不得直接复制 DVP 场景。 */
export function validatePluginScenarioDeclarations(input: {
  plugin: PluginId;
  scenario: PluginScenarioDeclaration;
}): PluginScenarioValidationResult {
  const plugin = input?.plugin;
  if (!(plugin in PLUGIN_APP)) throw new PlatformError('PLUGIN_SOURCE_CASE_INVALID', `plugin:${String(plugin)}`);
  const scenario = input?.scenario;
  const reasonCodes: string[] = [];
  const differences: string[] = [];
  if (!scenario || typeof scenario !== 'object') {
    return { ok: false, plugin, reasonCodes: ['PLUGIN_SCENARIO_MISSING'], differences };
  }
  const scenarioId = typeof scenario.id === 'string' ? scenario.id.trim() : '';
  if (scenarioId === '') reasonCodes.push('PLUGIN_SCENARIO_ID_MISSING');
  if (scenarioId.startsWith(DVP_SCENARIO_ID_PREFIX)
    || SCENARIOS_V1.some((entry) => entry.id.startsWith(DVP_SCENARIO_ID_PREFIX) && entry.id === scenarioId)) {
    reasonCodes.push(DVP_SCENARIO_REUSE_FORBIDDEN);
    differences.push(`场景标识引用 DVP 前缀：${scenarioId}`);
  }
  const apps = Array.isArray(scenario.apps) ? scenario.apps : [];
  if (apps.includes('ec.dvp')) {
    reasonCodes.push(DVP_SCENARIO_REUSE_FORBIDDEN);
    differences.push('场景 apps 引用了 DVP 应用 ec.dvp');
  }
  if (!apps.includes(PLUGIN_APP[plugin])) {
    reasonCodes.push('PLUGIN_SCENARIO_APP_MISMATCH');
    differences.push(`场景 apps 未包含插件应用 ${PLUGIN_APP[plugin]}`);
  }
  // 扫描场景内全部字符串：出现 DVP 专有标识/步骤名即拒绝。
  const strings: string[] = [];
  collectStrings(scenario, strings);
  const haystack = strings.map((item) => item.toLowerCase());
  for (const token of DVP_SPECIFIC_TOKENS) {
    const needle = token.toLowerCase();
    if (haystack.some((item) => item.includes(needle))) {
      reasonCodes.push(DVP_SCENARIO_REUSE_FORBIDDEN);
      differences.push(`场景引用 DVP 专有标识/步骤名：${token}`);
    }
  }
  // 直接复制 DVP 场景：合著结构或输入/交付物与任一 DVP 场景逐项相同。
  const dvpScenarios = SCENARIO_TEMPLATES_V1.filter((entry) => entry.id.startsWith(DVP_SCENARIO_ID_PREFIX));
  if (scenario.coauthorStructure !== undefined) {
    const structure = canonical(scenario.coauthorStructure);
    for (const dvp of dvpScenarios) {
      if (dvp.coauthorStructure !== undefined && canonical(dvp.coauthorStructure) === structure) {
        reasonCodes.push(DVP_SCENARIO_REUSE_FORBIDDEN);
        differences.push(`合著结构直接复制自 ${dvp.id}`);
      }
    }
  }
  for (const dvp of dvpScenarios) {
    if (canonical(scenario.inputArtifacts ?? []) === canonical(dvp.inputArtifacts)
      && canonical(scenario.deliverables ?? []) === canonical(dvp.deliverables)) {
      reasonCodes.push(DVP_SCENARIO_REUSE_FORBIDDEN);
      differences.push(`输入与交付物直接复制自 ${dvp.id}`);
    }
  }
  const uniqueCodes = [...new Set(reasonCodes)];
  return { ok: uniqueCodes.length === 0, plugin, reasonCodes: uniqueCodes, differences };
}
