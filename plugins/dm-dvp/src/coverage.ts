/** 锚点驱动的「应写清单」与对账门禁（缺陷 f；口径见 docs/DVP-RULE-COUNTING-SPEC.md）。
 *
 *  评判标准 = 锚点覆盖率，不是绝对条数：生成前先产出应写清单（锚点工件），写簿前对账——
 *  锚漏写（清单有、簿上无）/ 锚外写（簿上有、清单无）/ 漏锚（ALS 消化不足，清单侧看管）三分账；
 *  量级护栏先于逐条对账：写簿条数 vs 锚点数比率低于下限（0.95）直接 FAIL，分窗缩水不得以低水位自限。
 *  T1 统一规则 = 固定模式（pattern）锚点由插件确定性物化成规则 IR（带 anchorRef），不经模型判断。
 *
 *  纪律：锚点内容来自方案/ALS 消化（模型读输入产出结构化工件），插件只做封闭形状校验与机械对账，
 *  不代锚点内容做判断；物化只覆盖声明的固定模式，未声明 pattern 的锚点一律视为需模型编写。 */
import { DvpError } from './parse.js';
import type { CrossFieldRule, DynamicSpec, ManualReviewRule } from './rules.js';
import { formatDateWindow, parseDateWindow, sameDateWindow, type DateWindowSpec } from './date-window.js';
import { formatTemporal, parseTemporal, sameTemporal, type TemporalSpec } from './time-window.js';
import type { AlsDateWindow } from './als-date-window.js';

/** DATE_WINDOW 窗口结构与转换由 date-window 模块供契（§9 分层）；coverage 转出便于清单调用方同源引用。 */
export { formatDateWindow, parseDateWindow, sameDateWindow };
export type { DateWindowSpec } from './date-window.js';
export type { TemporalSpec } from './time-window.js';

export type CoveragePage = 'EditChecks' | 'FieldEditChecks' | 'ManualReview' | 'Dynamic';
export type AnchorSource = 'ALS' | 'PROTOCOL' | 'FORM_VISIT' | 'UNIVERSAL';

/** T1 固定模式：插件可确定性物化为规则 IR 的统一规则模式。
 *  TEMPORAL（r10-C 主控裁决）：时间规则独立模式，既有 DATE_ORDER/DATE_WINDOW 不改、不互相替代；
 *  时间语义全收 pattern.temporal（TemporalSpec，time-window.ts 契约），外层沿用通用字段与 visits。 */
export type UniversalPatternKind = 'MISSING_REQUIRED' | 'DATE_ORDER' | 'FUTURE_DATE' | 'RANGE_NUMERIC' | 'DATE_WINDOW' | 'TEMPORAL';

export interface UniversalPattern {
  kind: UniversalPatternKind;
  /** 目标字段（域.变量 记法）。 */
  field: string;
  /** DATE_ORDER：先后字段对中的另一字段；operator 为其与 field 的比较关系（默认 '<='）。 */
  secondField?: string;
  operator?: string;
  /** RANGE_NUMERIC：闭区间。 */
  min?: number;
  max?: number;
  /** DATE_WINDOW：起止字段对（与 field/secondField/operator 互斥；严格全键，start≠end）。 */
  start?: string;
  end?: string;
  /** DATE_WINDOW：端点开闭必须显式布尔，不允许缺省推断。 */
  minInclusive?: boolean;
  maxInclusive?: boolean;
  /** DATE_WINDOW：适用访视原文透传（物化规则 visits 列取真值，不留空）。
   *  TEMPORAL 同口径：visits 非空或省略，不得自动 All；产品 UN 原字面透传。 */
  visits?: string;
  /** TEMPORAL：时间规范载荷（唯一时间语义入口；外层不得夹带 field/secondField/operator/start/end/min/max）。 */
  temporal?: TemporalSpec;
}

export interface CoverageAnchor {
  anchorId: string;
  page: CoveragePage;
  source: AnchorSource;
  /** 锚点出处引用：ALS 检查 id / 方案章节号 / 矩阵格 / 统一规则模式 id。 */
  ref: string;
  title: string;
  /** T1 固定模式声明；缺省 = 需模型编写（T2/T3 空间）。 */
  pattern?: UniversalPattern;
}

export interface CoverageManifest {
  schemaVersion: 1;
  kind: 'dvp-coverage-manifest';
  roundId?: string;
  anchors: CoverageAnchor[];
}

export const COVERAGE_MANIFEST_KIND = 'dvp-coverage-manifest';

const PAGE_SET: ReadonlySet<string> = new Set(['EditChecks', 'FieldEditChecks', 'ManualReview', 'Dynamic']);
const SOURCE_SET: ReadonlySet<string> = new Set(['ALS', 'PROTOCOL', 'FORM_VISIT', 'UNIVERSAL']);
const PATTERN_KIND_SET: ReadonlySet<string> = new Set(['MISSING_REQUIRED', 'DATE_ORDER', 'FUTURE_DATE', 'RANGE_NUMERIC', 'DATE_WINDOW', 'TEMPORAL']);
const MANIFEST_KEYS = new Set(['schemaVersion', 'kind', 'roundId', 'anchors']);
const ANCHOR_KEYS = new Set(['anchorId', 'page', 'source', 'ref', 'title', 'pattern']);
const PATTERN_KEYS = new Set(['kind', 'field', 'secondField', 'operator', 'min', 'max', 'start', 'end', 'minInclusive', 'maxInclusive', 'visits', 'temporal']);
/** DATE_WINDOW 严格全键：六键缺一即拒（含显式布尔），且不得携带 field/secondField/operator。 */
const DATE_WINDOW_REQUIRED_KEYS = ['start', 'end', 'min', 'max', 'minInclusive', 'maxInclusive'] as const;
/** TEMPORAL 外层禁止键：时间语义全收 pattern.temporal；受质疑字段只用外层 field 显式声明（源动作填写，不默认首字段）。 */
const TEMPORAL_OUTER_FORBIDDEN_KEYS = ['secondField', 'operator', 'start', 'end', 'min', 'max', 'minInclusive', 'maxInclusive'] as const;
/** TEMPORAL 各 kind 严格封闭键：缺一/多一即拒（锚点工件是门禁依据，宽容归一会掩盖锚点缺口）。 */
const TEMPORAL_REQUIRED_KEYS: Record<string, readonly string[]> = {
  order: ['kind', 'left', 'right', 'op'],
  unequal: ['kind', 'left', 'right', 'op'],
  minuteOrder: ['kind', 'fields', 'op'],
  minuteWindow: ['kind', 'fields', 'min', 'max', 'minInclusive', 'maxInclusive'],
  clockRange: ['kind', 'field', 'min', 'max', 'minInclusive', 'maxInclusive'],
};
const DATE_ORDER_VIOLATION = new Map([
  ['<', '>='], ['<=', '>'], ['>', '<='], ['>=', '<'], ['=', '!='], ['!=', '='],
]);
const MAX_ANCHORS = 5000;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim();
}

/** 窗口/锚点 ref 与动作目标归一（与 als-date-window 的 normKey 同口径：trim+lowercase）。 */
const normKey = (value: unknown): string => String(value ?? '').trim().toLowerCase();

/** r10-I4C（主控裁决）：ALS 来源锚点 → 唯一匹配窗口（ref 归一相等）。缺窗/歧义/未核（reason 或
 *  缺 actionTarget）一律结构化拒——plan 侧沿用登记码 COVERAGE_MANIFEST_INVALID + 独立 reason
 *  ALS_TARGET_*（与 write 侧 COVERAGE_ALS_WINDOW_BLOCKED 区分），不准默认、不静默修错。
 *  仅 ALS 锚点进本函数：PROTOCOL/FORM_VISIT/UNIVERSAL 与历史无源调用（第二参缺省）不匹配、不串。 */
function alsMatchedWindow(anchor: CoverageAnchor, alsWindows: readonly AlsDateWindow[]): AlsDateWindow {
  const hits = alsWindows.filter((w) => normKey(w.ref) === normKey(anchor.ref));
  if (hits.length === 0)
    throw new DvpError('COVERAGE_MANIFEST_INVALID',
      `COVERAGE_MANIFEST_INVALID reason=ALS_TARGET_NO_WINDOW：锚点 ${anchor.anchorId}（source=ALS，ref=${anchor.ref}）在 ALS 日期窗证据中无对应窗口（该检查无 OpenQuery 动作或非日期窗检查），物化目标不得默认 start，请核对 ALS 后修正锚点`);
  if (hits.length > 1)
    throw new DvpError('COVERAGE_MANIFEST_INVALID',
      `COVERAGE_MANIFEST_INVALID reason=ALS_TARGET_AMBIGUOUS：锚点 ${anchor.anchorId}（ref=${anchor.ref}）命中 ${hits.length} 个同 ref 窗口（rows ${hits.map((w) => w.sourceRow).join(',')}），无法唯一定位动作目标`);
  const w = hits[0]!;
  if (w.reason !== undefined || w.actionTarget === undefined)
    throw new DvpError('COVERAGE_MANIFEST_INVALID',
      `COVERAGE_MANIFEST_INVALID reason=ALS_TARGET_UNVERIFIED：锚点 ${anchor.anchorId}（ref=${anchor.ref}）对应窗口未核（row=${w.sourceRow}，reason=${w.reason ?? 'ACTION_TARGET_MISSING'}），不准默认、不静默修错`);
  return w;
}

/** TEMPORAL 谓词涉及字段（relatedFields 的全集；目标由外层 field 从中显式指认，不得默认首字段）。 */
function temporalPredicateFields(t: TemporalSpec): string[] {
  switch (t.kind) {
    case 'order':
    case 'unequal':
      return [t.left, t.right];
    case 'minuteOrder':
    case 'minuteWindow':
      return [...t.fields];
    case 'clockRange':
      return [t.field];
  }
}

/** 分钟差/时刻窗界校验（§9 小函数）：安全整数、min<=max、双开空窗拒——越界恒真（minuteWindow）或恒假
 *  （clockRange）皆死规则，不给清单放行。 */
function temporalBounds(rec: Record<string, unknown>, anchorId: string, kind: string): { min: number; max: number; minInclusive: boolean; maxInclusive: boolean } {
  const out: { min: number; max: number; minInclusive: boolean; maxInclusive: boolean } = { min: 0, max: 0, minInclusive: false, maxInclusive: false };
  for (const bound of ['min', 'max'] as const) {
    const value = rec[bound];
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 的 ${bound} 必须是安全整数`);
    out[bound] = value;
  }
  if (out.min > out.max) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 的 min 大于 max`);
  for (const flag of ['minInclusive', 'maxInclusive'] as const) {
    if (typeof rec[flag] !== 'boolean') throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 的 ${flag} 必须是布尔`);
    out[flag] = rec[flag] as boolean;
  }
  if (!out.minInclusive && !out.maxInclusive && out.min === out.max)
    throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 的窗口为空（min=max 且两端均不含）`);
  return out;
}

/** TEMPORAL 规范载荷闭形校验：按 kind 精确键集、字段/操作符/界合法性；不识别即抛、不静默归一。
 *  字段 token 保真（Form.Item / UN.Form.Item / UNSPECIFIED.Form.Item.R2 等前缀原样参与比较，不做归一）。 */
function coerceTemporal(raw: unknown, anchorId: string): TemporalSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL 的 temporal 必须是对象`);
  const rec = raw as Record<string, unknown>;
  const kind = text(rec.kind);
  const required = TEMPORAL_REQUIRED_KEYS[kind];
  if (!required) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL temporal.kind 不在时间规范枚举：${kind}`);
  for (const k of Object.keys(rec)) if (!required.includes(k)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 未识别键：${k}`);
  for (const k of required) if (rec[k] === undefined) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 严格全键：缺少 ${k}`);
  const fieldOf = (value: unknown, name: string): string => {
    const t = text(value);
    if (!t) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 的 ${name} 必须是非空字段名`);
    return t;
  };
  if (kind === 'order' || kind === 'unequal') {
    const left = fieldOf(rec.left, 'left');
    const right = fieldOf(rec.right, 'right');
    if (left === right) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 的 left 与 right 不得为同一字段`);
    const op = text(rec.op);
    const opAllowed = kind === 'unequal' ? '"!="' : '"<" 或 ">"';
    if (kind === 'unequal' ? op !== '!=' : op !== '<' && op !== '>')
      throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 的 op 仅允许 ${opAllowed}：${op}`);
    return kind === 'unequal' ? { kind: 'unequal', left, right, op: '!=' } : { kind: 'order', left, right, op: op as '<' | '>' };
  }
  if (kind === 'minuteOrder' || kind === 'minuteWindow') {
    if (!Array.isArray(rec.fields) || rec.fields.length !== 4)
      throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 的 fields 必须是恰好 4 个字段（结束日, 结束时, 锚日, 锚时）`);
    const tuple = rec.fields.map((f) => fieldOf(f, 'fields'));
    if (new Set(tuple).size !== 4) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 的 fields 不得重复`);
    if (kind === 'minuteOrder') {
      const op = text(rec.op);
      if (op !== '<' && op !== '>') throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL minuteOrder 的 op 仅允许 "<" 或 ">"：${op}`);
      return { kind: 'minuteOrder', fields: tuple as [string, string, string, string], op: op as '<' | '>' };
    }
    const bounds = temporalBounds(rec, anchorId, kind);
    return { kind: 'minuteWindow', fields: tuple as [string, string, string, string], min: bounds.min, max: bounds.max, minInclusive: bounds.minInclusive, maxInclusive: bounds.maxInclusive };
  }
  const bounds = temporalBounds(rec, anchorId, kind);
  // 时刻窗专用值域（医统口径）：MinuteOfDay 取值域 [0, 1440]，1440=24:00 端点合法；越域即死规则，拒。
  if (bounds.min < 0 || bounds.max > 1440)
    throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL ${kind} 的时刻窗界须在 [0, 1440]（1440=24:00 端点）：min=${bounds.min}, max=${bounds.max}`);
  return { kind: 'clockRange', field: fieldOf(rec.field, 'field'), min: bounds.min, max: bounds.max, minInclusive: bounds.minInclusive, maxInclusive: bounds.maxInclusive };
}

/** TEMPORAL 锚点 pattern：外层 field=受质疑字段（源动作显式填写，必须落在谓词涉及字段内，禁止默认首字段）；
 *  temporal=时间规范载荷；visits 非空或省略（不得自动 All）。 */
function temporalPattern(rec: Record<string, unknown>, anchorId: string, field: string): UniversalPattern {
  for (const k of TEMPORAL_OUTER_FORBIDDEN_KEYS)
    if (rec[k] !== undefined) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL 不接受外层 ${k}（时间语义收在 pattern.temporal，受质疑字段用外层 field 显式声明）`);
  if (rec.temporal === undefined) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL 需要 temporal 规范对象`);
  const temporal = coerceTemporal(rec.temporal, anchorId);
  if (!temporalPredicateFields(temporal).includes(field))
    throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL 的 field（${field}）不在谓词涉及字段中——受质疑字段必须显式取自规则涉及变量`);
  const pattern: UniversalPattern = { kind: 'TEMPORAL', field };
  if (rec.visits !== undefined) {
    const visits = text(rec.visits);
    if (!visits) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} TEMPORAL 的 visits 若提供必须非空`);
    pattern.visits = visits;
  }
  pattern.temporal = temporal;
  return pattern;
}

function coercePattern(raw: unknown, anchorId: string): UniversalPattern {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} 的 pattern 必须是对象`);
  const rec = raw as Record<string, unknown>;
  for (const k of Object.keys(rec)) if (!PATTERN_KEYS.has(k)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId}.pattern 未识别键：${k}`);
  const kind = text(rec.kind);
  if (!PATTERN_KIND_SET.has(kind)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.kind 不在固定模式枚举：${kind}`);
  const field = text(rec.field);
  // DATE_WINDOW 用 start/end 对，不带 field（由下方窗口分支校验全键）；
  // TEMPORAL 的 field=受质疑字段必填（temporalPattern 内校验其落在谓词涉及字段中）。
  if (!field && kind !== 'DATE_WINDOW') throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.field 必填`);
  if (kind === 'TEMPORAL') return temporalPattern(rec, anchorId, field);
  const pattern: UniversalPattern = { kind: kind as UniversalPattern['kind'], field };
  if (rec.secondField !== undefined) {
    const secondField = text(rec.secondField);
    if (!secondField) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.secondField 非空字符串`);
    pattern.secondField = secondField;
  }
  if (rec.operator !== undefined) {
    const operator = text(rec.operator);
    if (!operator) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.operator 非空字符串`);
    pattern.operator = operator;
  }
  for (const bound of ['min', 'max'] as const) {
    if (rec[bound] !== undefined) {
      if (typeof rec[bound] !== 'number' || !Number.isFinite(rec[bound])) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.${bound} 必须是数字`);
      pattern[bound] = rec[bound] as number;
    }
  }
  for (const flag of ['minInclusive', 'maxInclusive'] as const) {
    if (rec[flag] !== undefined) {
      if (typeof rec[flag] !== 'boolean') throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.${flag} 必须是布尔`);
      pattern[flag] = rec[flag];
    }
  }
  if (kind === 'DATE_ORDER' && !pattern.secondField) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_ORDER 需要 secondField`);
  if (kind === 'DATE_ORDER' && pattern.operator && !DATE_ORDER_VIOLATION.has(pattern.operator))
    throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_ORDER 比较符无效`);
  if (kind === 'RANGE_NUMERIC' && pattern.min === undefined && pattern.max === undefined) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} RANGE_NUMERIC 需要 min/max`);
  if (kind === 'RANGE_NUMERIC' && pattern.min !== undefined && pattern.max !== undefined && pattern.min > pattern.max)
    throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} RANGE_NUMERIC 的 min 大于 max`);
  if (kind !== 'TEMPORAL' && rec.temporal !== undefined)
    throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.temporal 仅 TEMPORAL 支持`);
  if (kind === 'DATE_WINDOW') {
    // 拒降级：窗口语义只用 start/end 对，不得夹带单字段（field/secondField）或多余 operator。
    for (const k of ['field', 'secondField', 'operator'] as const)
      if (rec[k] !== undefined) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_WINDOW 不接受 ${k}（窗口语义用 start/end 对，比较方向由窗口推导）`);
    for (const k of DATE_WINDOW_REQUIRED_KEYS)
      if (rec[k] === undefined) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_WINDOW 严格全键：缺少 ${k}`);
    const start = text(rec.start);
    const end = text(rec.end);
    if (!start || !end) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_WINDOW 的 start/end 必须是非空字段名`);
    if (start === end) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_WINDOW 的 start 与 end 不得为同一字段`);
    pattern.start = start;
    pattern.end = end;
    for (const bound of ['min', 'max'] as const) {
      const value = pattern[bound];
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_WINDOW 的 ${bound} 必须是安全整数`);
    }
    if (pattern.min! > pattern.max!) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_WINDOW 的 min 大于 max`);
    if (!pattern.minInclusive && !pattern.maxInclusive && pattern.min === pattern.max)
      throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_WINDOW 的开区间为空（min=max 且两端均不含）`);
    if (rec.visits !== undefined && !text(rec.visits)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} DATE_WINDOW 的 visits 若提供必须非空`);
    if (rec.visits !== undefined) pattern.visits = text(rec.visits);
  } else if (rec.visits !== undefined) {
    // 不放宽既有 pattern：visits 透传仅 DATE_WINDOW 声明。
    throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} pattern.visits 仅 DATE_WINDOW 支持`);
  }
  return pattern;
}

/** 封闭形状解析应写清单：未知键硬拒（锚点工件是门禁依据，宽容归一会掩盖锚点缺口）。 */
export function parseCoverageManifest(raw: unknown): CoverageManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new DvpError('COVERAGE_MANIFEST_INVALID', '清单必须是对象');
  const rec = raw as Record<string, unknown>;
  for (const k of Object.keys(rec)) if (!MANIFEST_KEYS.has(k)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `清单未识别键：${k}`);
  if (rec.schemaVersion !== 1) throw new DvpError('COVERAGE_MANIFEST_INVALID', `schemaVersion 必须 1（收到 ${String(rec.schemaVersion)}）`);
  if (rec.kind !== COVERAGE_MANIFEST_KIND) throw new DvpError('COVERAGE_MANIFEST_INVALID', `kind 必须 ${COVERAGE_MANIFEST_KIND}`);
  if (!Array.isArray(rec.anchors) || rec.anchors.length === 0) throw new DvpError('COVERAGE_MANIFEST_INVALID', 'anchors 必须是非空数组');
  if (rec.anchors.length > MAX_ANCHORS) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点数超上限 ${MAX_ANCHORS}`);
  const seen = new Set<string>();
  const anchors = rec.anchors.map((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `anchors[${i}] 必须是对象`);
    const a = item as Record<string, unknown>;
    for (const k of Object.keys(a)) if (!ANCHOR_KEYS.has(k)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `anchors[${i}] 未识别键：${k}`);
    const anchorId = text(a.anchorId);
    if (!anchorId) throw new DvpError('COVERAGE_MANIFEST_INVALID', `anchors[${i}] anchorId 必填`);
    if (seen.has(anchorId)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `anchorId 重复：${anchorId}`);
    seen.add(anchorId);
    const page = text(a.page);
    if (!PAGE_SET.has(page)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} page 不在枚举：${page}`);
    const source = text(a.source);
    if (!SOURCE_SET.has(source)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} source 不在枚举：${source}`);
    const ref = text(a.ref);
    if (!ref) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} ref 必填`);
    const title = text(a.title);
    if (!title) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} title 必填`);
    if (a.pattern !== undefined && page !== 'EditChecks')
      throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchorId} 的 T1 固定模式只生成 EditChecks`);
    return {
      anchorId,
      page: page as CoveragePage,
      source: source as AnchorSource,
      ref,
      title,
      ...(a.pattern !== undefined ? { pattern: coercePattern(a.pattern, anchorId) } : {}),
    };
  });
  return {
    schemaVersion: 1,
    kind: COVERAGE_MANIFEST_KIND,
    ...(text(rec.roundId) ? { roundId: text(rec.roundId) } : {}),
    anchors,
  };
}

/** 对账输入：每页的已写规则（id + anchorRef）。锚点匹配规则两条路：规则 anchorRef=锚点 anchorId，
 *  或规则 id=锚点 ref（显式编号对齐）。 */
/** 对账规则行：id + anchorRef 命中；logic 供 DATE_WINDOW 窗口对账（缺失/错向/少守卫/错界即拒），其余页不填不判。 */
export interface CoverageRuleRow { id: string; anchorRef?: string; logic?: string }

export interface PageRules {
  EditChecks?: CoverageRuleRow[];
  FieldEditChecks?: CoverageRuleRow[];
  ManualReview?: CoverageRuleRow[];
  Dynamic?: CoverageRuleRow[];
}

export interface ReconcileRow {
  page: CoveragePage;
  anchors: number;
  written: number;
  matched: number;
  /** 锚漏写：清单有、簿上无（执行缺陷）。 */
  anchorMissing: string[];
  /** 锚外写：簿上有、清单无对应锚点（过度生成/编造，需说明来源或剔除）。 */
  uncovered: string[];
  ratio: number | null;
  guardrail: 'PASS' | 'FAIL' | 'NA';
  /** 护栏拒绝原因码（R14 防控）：COVERAGE_UNDERCOVERAGE / COVERAGE_EXCESS_ROWS /
   *  COVERAGE_UNCOVERED_ROWS / COVERAGE_ANCHOR_DUP；R8 窗口语义：COVERAGE_WINDOW_MISSING /
   *  COVERAGE_WINDOW_MISMATCH（DATE_WINDOW 锚点命中行逻辑缺失或窗口不合，一条即拒），
   *  COVERAGE_FIELD_ANCHOR_MISSING（字段级页有适用锚点缺一即拒，不靠比例）；
   *  COVERAGE_PAGE_NA_NO_ANCHORS（NA=未对账非通过，reasons 带原因、行内带可核计数）。PASS 为空数组。 */
  reasons: string[];
}

export interface ReconcileResult {
  rows: ReconcileRow[];
  guardrailFail: boolean;
  totals: { anchors: number; written: number; matched: number; anchorMissing: number; uncovered: number; materialized: number };
  notices: string[];
}

/** 从写簿各区 IR 抽取对账规则行（id + anchorRef）。 */
export function pageRulesFromSections(sections: {
  crossField?: CrossFieldRule[];
  fieldLevel?: Array<{ fieldOid: string; formOid?: string; anchorRef?: string }>;
  manualReview?: ManualReviewRule[];
  manualReviewProgramming?: ManualReviewRule[];
  dynamic?: DynamicSpec[];
}): PageRules {
  return {
    // logic 仅当可解析为规范日期窗口或时间规范时随行携带（对账窗口/时间语义用）；非窗口/时间逻辑不附行，
    // DATE_WINDOW/TEMPORAL 锚点命中无 logic 行按 COVERAGE_WINDOW_MISSING 拒——fail-closed 不变。
    EditChecks: (sections.crossField ?? []).map((r) => ({ id: r.id, ...(r.anchorRef !== undefined ? { anchorRef: r.anchorRef } : {}), ...(r.logic !== undefined && (parseDateWindow(r.logic) !== null || parseTemporal(r.logic) !== null) ? { logic: r.logic } : {}) })),
    // 字段级页行身份=ALS active 字段 id（formOid.fieldOid，与锚点 ref 同一口径）：同一 fieldOid 可跨表单
    // 复用（如 VS/VS2/VS3 均有 TEMP），只用裸 fieldOid 会被 duplicateIds 误判 COVERAGE_ANCHOR_DUP。
    // 调用方只给裸 fieldOid（无 formOid）时保持原 id，兼容无表单前缀的历史行。
    FieldEditChecks: (sections.fieldLevel ?? []).map((s) => ({ id: s.formOid ? `${s.formOid}.${s.fieldOid}` : s.fieldOid, ...(s.anchorRef !== undefined ? { anchorRef: s.anchorRef } : {}) })),
    ManualReview: [...(sections.manualReview ?? []), ...(sections.manualReviewProgramming ?? [])].map((r) => ({ id: r.id, ...(r.anchorRef !== undefined ? { anchorRef: r.anchorRef } : {}) })),
    Dynamic: (sections.dynamic ?? []).map((r) => ({ id: r.id, ...(r.anchorRef !== undefined ? { anchorRef: r.anchorRef } : {}) })),
  };
}

/** 写簿量级护栏下限：某页 已写/锚点 低于该比率直接 FAIL（R13 教训：0.5 水位让分窗缩水自限——
 *  208/394 式「过半即过」会被拒；字段级页必须覆盖全部锚点。显式传 guardrailRatio 可覆盖）。 */
export const COVERAGE_GUARDRAIL_RATIO = 0.95;

/** 写簿量级护栏上限：某页 已写/锚点 超过该比率直接 FAIL（R14 教训：Dynamic 822 行补 178 锚点=462%
 *  仍 PASS——过量写入不可用「多写不算错」放行；确需过量须显式传 maxRatio 作为理由通道）。 */
export const COVERAGE_MAX_RATIO = 1.5;

/** 锚点对账 + 量级护栏（先护栏后逐条）。ratio=written/anchors；anchors=0 的页 NA 不对账。
 *  R14 防控（P0-3）：uncovered>0、重复 anchorRef/id、ratio>maxRatio 均 guardrailFail=true，
 *  并在 row.reasons 记录原因码（COVERAGE_UNCOVERED_ROWS / COVERAGE_ANCHOR_DUP / COVERAGE_EXCESS_ROWS /
 *  COVERAGE_UNDERCOVERAGE）；anchors=0 但有写入行按锚外写 FAIL（不再静默 NA）。 */
export function reconcileCoverage(
  manifest: CoverageManifest,
  rules: PageRules,
  options: { guardrailRatio?: number; maxRatio?: number } = {},
): ReconcileResult {
  const guardrailRatio = options.guardrailRatio ?? COVERAGE_GUARDRAIL_RATIO;
  const maxRatio = options.maxRatio ?? COVERAGE_MAX_RATIO;
  const notices: string[] = [];
  const pages: CoveragePage[] = ['EditChecks', 'FieldEditChecks', 'ManualReview', 'Dynamic'];
  const duplicateIds = (written: Array<{ id: string; anchorRef?: string }>): boolean => {
    const ids = new Set<string>();
    const anchorRefs = new Set<string>();
    for (const rule of written) {
      if (ids.has(rule.id)) return true;
      ids.add(rule.id);
      if (rule.anchorRef !== undefined) {
        if (anchorRefs.has(rule.anchorRef)) return true;
        anchorRefs.add(rule.anchorRef);
      }
    }
    return false;
  };
  const rows: ReconcileRow[] = pages.map((page) => {
    const anchors = manifest.anchors.filter((a) => a.page === page);
    const written = rules[page] ?? [];
    if (anchors.length === 0) {
      if (written.length > 0) {
        notices.push(`COVERAGE_NO_ANCHORS:${page}（清单未声明该页锚点，本页 ${written.length} 行全部按锚外写拒绝——确认是有意不锚定，还是 ALS 消化漏锚）`);
        return {
          page, anchors: 0, written: written.length, matched: 0, anchorMissing: [],
          uncovered: written.map((r) => r.id), ratio: null, guardrail: 'FAIL',
          reasons: ['COVERAGE_UNCOVERED_ROWS'],
        };
      }
      // NA 不假绿：原因码 + 行内可核计数（anchors=0/written=0/ratio=null），并以 notice 留痕。
      notices.push(`COVERAGE_PAGE_NA:${page}（anchors=0 written=0，无可对账锚点；NA=未对账，非通过）`);
      return { page, anchors: 0, written: 0, matched: 0, anchorMissing: [], uncovered: [], ratio: null, guardrail: 'NA', reasons: ['COVERAGE_PAGE_NA_NO_ANCHORS'] };
    }
    const anchorIds = new Set(anchors.map((a) => a.anchorId));
    const refs = new Set(anchors.map((a) => a.ref));
    const matchedRules = new Set<string>();
    const anchorMissing: string[] = [];
    const windowMissing: string[] = [];
    const windowMismatch: string[] = [];
    for (const anchor of anchors) {
      const hit = written.find((r) => (r.anchorRef !== undefined && r.anchorRef === anchor.anchorId) || r.id === anchor.ref);
      if (!hit) {
        anchorMissing.push(anchor.anchorId);
        continue;
      }
      matchedRules.add(anchor.anchorId);
      // 对账不只比 ref：DATE_WINDOW/TEMPORAL 命中行的逻辑必须能严格解析且窗口/时间规范逐键一致。
      if (anchor.pattern?.kind !== 'DATE_WINDOW' && anchor.pattern?.kind !== 'TEMPORAL') continue;
      if (anchor.pattern.kind === 'DATE_WINDOW') {
        const parsed = hit.logic !== undefined ? parseDateWindow(hit.logic) : null;
        if (parsed === null) {
          windowMissing.push(anchor.anchorId);
          continue;
        }
        const spec: DateWindowSpec = {
          start: anchor.pattern.start as string, end: anchor.pattern.end as string,
          min: anchor.pattern.min as number, max: anchor.pattern.max as number,
          minInclusive: anchor.pattern.minInclusive as boolean, maxInclusive: anchor.pattern.maxInclusive as boolean,
        };
        if (!sameDateWindow(parsed, spec)) windowMismatch.push(anchor.anchorId);
      } else {
        const parsed = hit.logic !== undefined ? parseTemporal(hit.logic) : null;
        if (parsed === null) {
          windowMissing.push(anchor.anchorId);
          continue;
        }
        const spec = anchor.pattern.temporal;
        if (!spec) {
          windowMissing.push(anchor.anchorId);
          continue;
        }
        if (!sameTemporal(parsed, spec)) windowMismatch.push(anchor.anchorId);
      }
    }
    const uncovered = written.filter((r) => {
      if (r.anchorRef !== undefined && anchorIds.has(r.anchorRef)) return false;
      return !refs.has(r.id);
    }).map((r) => r.id);
    const ratio = written.length / anchors.length;
    const reasons: string[] = [];
    if (ratio < guardrailRatio) reasons.push('COVERAGE_UNDERCOVERAGE');
    if (ratio > maxRatio) reasons.push('COVERAGE_EXCESS_ROWS');
    if (uncovered.length > 0) reasons.push('COVERAGE_UNCOVERED_ROWS');
    if (duplicateIds(written)) reasons.push('COVERAGE_ANCHOR_DUP');
    // 字段级页有适用锚点就不得缺：缺一即拒，不得仅靠比例放行（锚漏写 1 条即 FAIL）。
    if (page === 'FieldEditChecks' && anchorMissing.length > 0) reasons.push('COVERAGE_FIELD_ANCHOR_MISSING');
    if (windowMissing.length > 0) reasons.push('COVERAGE_WINDOW_MISSING');
    if (windowMismatch.length > 0) reasons.push('COVERAGE_WINDOW_MISMATCH');
    return {
      page,
      anchors: anchors.length,
      written: written.length,
      matched: matchedRules.size,
      anchorMissing,
      uncovered,
      ratio,
      guardrail: reasons.length ? 'FAIL' : 'PASS',
      reasons,
    };
  });
  const guardrailFail = rows.some((r) => r.guardrail === 'FAIL');
  const totals = {
    anchors: rows.reduce((s, r) => s + r.anchors, 0),
    written: rows.reduce((s, r) => s + r.written, 0),
    matched: rows.reduce((s, r) => s + r.matched, 0),
    anchorMissing: rows.reduce((s, r) => s + r.anchorMissing.length, 0),
    uncovered: rows.reduce((s, r) => s + r.uncovered.length, 0),
    materialized: manifest.anchors.filter((a) => a.pattern !== undefined).length,
  };
  return { rows, guardrailFail, totals, notices };
}

/** T1 物化：pattern 锚点 → 确定性规则 IR（fire-when 方言 Logic，带 anchorRef）。
 *  只物化声明了固定模式的锚点；未声明 pattern 的锚点一律留在 unmaterialized（模型编写空间）。
 *  r10-I4C（主控裁决）：第二参可选传 ALS 独立抽取的日期窗证据（deriveAlsInputExpectation.dateWindows）；
 *  仅 source='ALS' 的 DATE_WINDOW 锚点按归一 ref 匹配唯一窗口并用其真实 actionTarget 定物化目标
 *  （start/end 任一端点合法、方向不动），relatedFields 取另一端；TEMPORAL 显式 field 不被自动替换，
 *  仅校验 ALS 动作目标一致，不符即拒。非 ALS 锚点或第二参缺省（历史模式）保持默认 start，不串匹配。 */
export function materializeUniversalRules(manifest: CoverageManifest, alsWindows?: readonly AlsDateWindow[]): {
  rules: Array<CrossFieldRule & { anchorRef: string }>;
  unmaterialized: string[];
} {
  const rules: Array<CrossFieldRule & { anchorRef: string }> = [];
  const unmaterialized: string[] = [];
  for (const anchor of manifest.anchors) {
    if (!anchor.pattern) {
      unmaterialized.push(anchor.anchorId);
      continue;
    }
    const p = anchor.pattern;
    let logic = '';
    let queryType: CrossFieldRule['queryType'] = 'Custom';
    let discrepancy = '';
    let temporalRelated: string[] | undefined;
    // r10-I4C：ALS 实际动作目标物化（仅 DATE_WINDOW 锚点改写 target/related；TEMPORAL 只校验不改写）。
    let alsTargetField: string | undefined;
    let alsTargetRelated: string[] | undefined;
    switch (p.kind) {
      case 'MISSING_REQUIRED':
        logic = `${p.field} is missing`;
        queryType = 'Missing';
        discrepancy = `${p.field} 为必填项但缺失，请核查`;
        break;
      case 'DATE_ORDER': {
        const violation = DATE_ORDER_VIOLATION.get(p.operator ?? '<=');
        if (!violation) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchor.anchorId} DATE_ORDER 比较符无效`);
        logic = `${p.field} ${violation} ${p.secondField}`;
        queryType = 'Date';
        discrepancy = `${p.field} 与 ${p.secondField} 日期先后不符合要求，请核查`;
        break;
      }
      case 'DATE_WINDOW': {
        // 完整物化：双守卫 + 越界 OR 的完整逻辑与字段引用；visits 取锚点声明真值，不留空。
        if (p.start === undefined || p.end === undefined || p.min === undefined || p.max === undefined
          || p.minInclusive === undefined || p.maxInclusive === undefined)
          throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchor.anchorId} DATE_WINDOW 缺少窗口全键`);
        const spec: DateWindowSpec = { start: p.start, end: p.end, min: p.min, max: p.max, minInclusive: p.minInclusive, maxInclusive: p.maxInclusive };
        // r10-I4C：ALS 锚点物化目标取窗口真实 actionTarget（start/end 任一合法，方向不动）；
        // 端点不符/未核/缺窗/歧义已在 alsMatchedWindow 或此处结构化拒，不默认、不静默修错。
        if (anchor.source === 'ALS' && alsWindows !== undefined) {
          const w = alsMatchedWindow(anchor, alsWindows);
          const target = normKey(w.actionTarget);
          if (target !== normKey(p.start) && target !== normKey(p.end))
            throw new DvpError('COVERAGE_MANIFEST_INVALID',
              `COVERAGE_MANIFEST_INVALID reason=ALS_TARGET_MISMATCH：锚点 ${anchor.anchorId}（ref=${anchor.ref}）ALS 动作目标 ${w.actionTarget} 不是窗口端点 ${p.start}/${p.end}（row=${w.sourceRow}），不得改写方向或静默改目标`);
          if (target === normKey(p.start)) { alsTargetField = p.start!; alsTargetRelated = [p.end!]; }
          else { alsTargetField = p.end!; alsTargetRelated = [p.start!]; }
        }
        logic = formatDateWindow(spec);
        queryType = 'Range';
        discrepancy = `${spec.start} 与 ${spec.end} 间隔不在允许窗口 [${spec.min}, ${spec.max}] 内，请核查`;
        break;
      }
      case 'TEMPORAL': {
        // r10-C：受质疑字段=外层 pattern.field（源动作显式填写，不默认首字段）；
        // relatedFields=谓词涉及字段排除目标；logic 由 time-window 契约生成，与锚点同源。
        if (!p.temporal) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchor.anchorId} TEMPORAL 缺少 temporal 规范`);
        const t: TemporalSpec = p.temporal;
        const involved = temporalPredicateFields(t);
        if (!involved.includes(p.field)) throw new DvpError('COVERAGE_MANIFEST_INVALID', `锚点 ${anchor.anchorId} TEMPORAL 的 field（${p.field}）不在谓词涉及字段中`);
        temporalRelated = involved.filter((f) => f !== p.field);
        // r10-I4C：TEMPORAL 显式 field 不被自动替换——仅当锚点为 ALS 且有窗口证据时校验
        // ALS 实际动作目标与显式 field 一致，不符/未核/缺窗/歧义即拒（复用 alsMatchedWindow）。
        if (anchor.source === 'ALS' && alsWindows !== undefined) {
          const w = alsMatchedWindow(anchor, alsWindows);
          if (normKey(w.actionTarget) !== normKey(p.field))
            throw new DvpError('COVERAGE_MANIFEST_INVALID',
              `COVERAGE_MANIFEST_INVALID reason=ALS_TARGET_MISMATCH：锚点 ${anchor.anchorId}（ref=${anchor.ref}）ALS 动作目标 ${w.actionTarget} 与显式受质疑字段 ${p.field} 不符（row=${w.sourceRow}）；显式 field 不被自动替换，请修正锚点或目标`);
        }
        logic = formatTemporal(t);
        if (t.kind === 'clockRange') {
          queryType = 'Range';
          discrepancy = `${t.field} 时刻落入受限时段 [${t.min}, ${t.max}] 分钟，请核查`;
        } else if (t.kind === 'minuteWindow') {
          queryType = 'Range';
          discrepancy = `${p.field} 分钟差不在允许窗口 [${t.min}, ${t.max}] 分钟内，请核查`;
        } else if (t.kind === 'minuteOrder') {
          queryType = 'Date';
          discrepancy = `${p.field} 相关时间先后不符合要求（分钟差 ${t.op} 0），请核查`;
        } else {
          queryType = 'Date';
          discrepancy = t.kind === 'order' ? `${t.left} 与 ${t.right} 日期先后不符合要求，请核查` : `${t.left} 与 ${t.right} 取值不一致，请核查`;
        }
        break;
      }
      case 'FUTURE_DATE':
        logic = `${p.field} > TODAY()`;
        queryType = 'Range';
        discrepancy = `${p.field} 晚于当前日期，请核查`;
        break;
      case 'RANGE_NUMERIC': {
        const parts: string[] = [];
        if (p.min !== undefined) parts.push(`${p.field} < ${p.min}`);
        if (p.max !== undefined) parts.push(`${p.field} > ${p.max}`);
        logic = parts.join(' OR ');
        queryType = 'Range';
        discrepancy = `${p.field} 超出合理区间 [${p.min ?? '-∞'}, ${p.max ?? '+∞'}]，请核查`;
        break;
      }
    }
    rules.push({
      id: `U-${anchor.anchorId}`,
      changeMark: { action: 'Add', version: '1.0' },
      visits: p.visits ?? '',
      formName: '',
      targetField: alsTargetField ?? (p.kind === 'DATE_WINDOW' ? p.start as string : p.field),
      relatedFields: alsTargetRelated ?? (p.kind === 'DATE_WINDOW' ? [p.end as string] : p.kind === 'TEMPORAL' ? temporalRelated as string[] : p.secondField !== undefined ? [p.secondField] : []),
      queryType,
      discrepancyText: discrepancy,
      logic,
      anchorRef: anchor.anchorId,
      issues: ['UNIVERSAL_TEMPLATE:在并入正式规则前需按项目补齐 formName/visits/差异文本口径'],
    });
  }
  return { rules, unmaterialized };
}


/** R8 防缩水：ALS 独立计数（由 inputs.deriveAlsInputExpectation 从 ALS 工作簿读取，不接受模型自报）。
 *  P0-4：fieldIds/checkIds/derivationIds 为 ALS active 真实 id 集（字段=formOid.fieldOid、检查=checkName、
 *  派生=derivationName），供 source:'ALS' 锚点 ref 命中校验；缺省（旧直调夹具）时不做 ref 命中校验。 */
export interface InputCoverageExpectation {
  activeFields?: number;
  activeChecks?: number;
  activeDerivations?: number;
  activeForms?: number;
  sources?: string[];
  fieldIds?: string[];
  checkIds?: string[];
  derivationIds?: string[];
}

/** 锚点/输入预期的最低比率（与写簿量级护栏同口径 0.95：清单锚点必须基本覆盖 ALS active 量级，
 *  细粒度仍由逐条对账与独立验收负责）。 */
export const INPUT_COVERAGE_MIN_RATIO = 0.95;

/** 单页锚点相对规则总量预期的上限倍数（R14：Dynamic 822 行补 178 锚点=462% 反 PASS；
 *  单页锚点超过 expectedRules×1.5 视为凑数，拒绝）。 */
export const INPUT_COVERAGE_PAGE_MAX_MULTIPLIER = 1.5;

/** 覆盖护栏的部署可调口径（2026-12-27 用户裁定：阈值不在提示词与代码里写死，由部署配置提供；
 *  上列常量只是内置缺省）。四个比率逐键可覆盖，提示词文案从同一份取值渲染。 */
export interface CoverageGuardrailSettings {
  /** 写簿：某页 已写/锚点 的下限（低于即 FAIL）。 */
  minRatio: number;
  /** 写簿：某页 已写/锚点 的上限（高于即 FAIL）。 */
  maxRatio: number;
  /** 应写清单：锚点数相对 ALS active 量级的下限。 */
  inputMinRatio: number;
  /** 应写清单：单页锚点相对规则总量预期的上限倍数。 */
  pageMaxMultiplier: number;
}

export const DEFAULT_COVERAGE_GUARDRAIL: Readonly<CoverageGuardrailSettings> = {
  minRatio: COVERAGE_GUARDRAIL_RATIO,
  maxRatio: COVERAGE_MAX_RATIO,
  inputMinRatio: INPUT_COVERAGE_MIN_RATIO,
  pageMaxMultiplier: INPUT_COVERAGE_PAGE_MAX_MULTIPLIER,
};

const GUARDRAIL_BOUNDS: Record<keyof CoverageGuardrailSettings, readonly [number, number]> = {
  // 下限比率允许 0（部署显式关闭该下限）；上限与倍数自 1 起，保证 minRatio ≤ maxRatio 有意义。
  minRatio: [0, 1],
  maxRatio: [1, 100],
  inputMinRatio: [0, 1],
  pageMaxMultiplier: [1, 100],
};

/** 解析部署配置的 coverageGuardrail：逐键覆盖内置缺省；未知键、非有限数或越界一律抛
 *  DVP_COVERAGE_GUARDRAIL_INVALID（fail-closed，不静默回落缺省）。 */
export function resolveCoverageGuardrail(raw: unknown): CoverageGuardrailSettings {
  const resolved: CoverageGuardrailSettings = { ...DEFAULT_COVERAGE_GUARDRAIL };
  if (raw === undefined || raw === null) return resolved;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new DvpError('DVP_COVERAGE_GUARDRAIL_INVALID', 'coverageGuardrail 须为对象');
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!(key in GUARDRAIL_BOUNDS)) throw new DvpError('DVP_COVERAGE_GUARDRAIL_INVALID', `coverageGuardrail 未知键：${key}`);
    const [low, high] = GUARDRAIL_BOUNDS[key as keyof CoverageGuardrailSettings];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high) {
      throw new DvpError('DVP_COVERAGE_GUARDRAIL_INVALID', `coverageGuardrail.${key} 须为 [${low}, ${high}] 内的数值`);
    }
    resolved[key as keyof CoverageGuardrailSettings] = value;
  }
  if (resolved.minRatio > resolved.maxRatio) {
    throw new DvpError('DVP_COVERAGE_GUARDRAIL_INVALID', 'coverageGuardrail.minRatio 不得大于 maxRatio');
  }
  return resolved;
}

export interface InputCoverageCheckRow {
  bucket: string;
  anchors: number;
  expected: number;
  ratio: number | null;
  guardrail: 'PASS' | 'FAIL' | 'NA';
  reasons?: string[];
}

export interface InputCoverageCheck {
  ok: boolean;
  rows: InputCoverageCheckRow[];
  detail: string;
}

/** 独立防缩水校验：覆盖清单锚点数相对 ALS active 字段/检查量级明显偏低即拒绝（拒绝「写 331=锚 331」恒等自证）。
 *  R14 分桶口径（P0-2）：
 *  - 桶 1 `FieldEditChecks/ALS_active_fields`：字段级页锚点对 ALS active 字段（语义一一对应，ALS Fields active 行）。
 *  - 桶 2 `EditChecks+ManualReview+Dynamic/ALS_active_checks_derivations`：三规则页锚点合计对 ALS active 检查+派生
 *    （ALS 不区分一条 check 落在 EC/MR/Dynamic 哪页，且 Dynamic 含派生/自动填充等多类，真实基线 Dynamic 461 行
 *    远超 derivations 9——因此无法按页对绝对数做分母；改为两重防凑数：①三页各自锚点必须为正（
 *    规则页不得缺席）；②单页锚点 ≤ expectedRules×1.5（防止 Dynamic 一家独大补 EC/MR 缺口）；
 *    ③anchor.ref 必须命中真实 ALS id 集（unknownAlsAnchorRefs，P0-4）；④written/anchors∈[0.95,1.5] 与
 *    uncovered=0 由 reconcileCoverage（P0-3）在写簿时把关。
 *  预期为 0/缺省时对应桶 NA 不判（不硬编码项目数字）。 */
export function checkCoverageAgainstInputExpectation(
  manifest: CoverageManifest,
  expectation: InputCoverageExpectation,
  options: { minRatio?: number; pageMaxMultiplier?: number } = {},
): InputCoverageCheck {
  const minRatio = options.minRatio ?? INPUT_COVERAGE_MIN_RATIO;
  const pageMaxMultiplier = options.pageMaxMultiplier ?? INPUT_COVERAGE_PAGE_MAX_MULTIPLIER;
  const positive = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0);
  const expectedFields = positive(expectation.activeFields);
  const expectedRules = positive(expectation.activeChecks) + positive(expectation.activeDerivations);
  const countOf = (page: CoveragePage): number => manifest.anchors.filter((a) => a.page === page).length;
  const fieldAnchors = countOf('FieldEditChecks');
  const pageCounts: Record<'EditChecks' | 'ManualReview' | 'Dynamic', number> = {
    EditChecks: countOf('EditChecks'),
    ManualReview: countOf('ManualReview'),
    Dynamic: countOf('Dynamic'),
  };
  const ruleAnchors = pageCounts.EditChecks + pageCounts.ManualReview + pageCounts.Dynamic;
  const row = (bucket: string, anchors: number, expected: number): InputCoverageCheckRow => {
    if (expected <= 0) return { bucket, anchors, expected, ratio: null, guardrail: 'NA', reasons: [] };
    const ratio = anchors / expected;
    const reasons = ratio < minRatio ? ['COVERAGE_UNDERCOVERAGE'] : [];
    return { bucket, anchors, expected, ratio, guardrail: reasons.length ? 'FAIL' : 'PASS', reasons };
  };
  const rows: InputCoverageCheckRow[] = [
    row('FieldEditChecks/ALS_active_fields', fieldAnchors, expectedFields),
    row('EditChecks+ManualReview+Dynamic/ALS_active_checks_derivations', ruleAnchors, expectedRules),
  ];
  if (expectedRules > 0) {
    // 规则页逐页正数 + 上限：任一页缺席或单页爆量凑数都 FAIL（JSON 形状不因分母语义而放水）。
    const maxPerPage = expectedRules * pageMaxMultiplier;
    for (const page of ['EditChecks', 'ManualReview', 'Dynamic'] as const) {
      const anchors = pageCounts[page];
      const reasons: string[] = [];
      if (anchors === 0) reasons.push('COVERAGE_PAGE_ANCHORS_MISSING');
      if (anchors > maxPerPage) reasons.push('COVERAGE_PAGE_ANCHORS_EXCESS');
      rows.push({
        bucket: `${page}/page_anchors_bounds`,
        anchors,
        expected: 0,
        ratio: maxPerPage > 0 ? anchors / maxPerPage : null,
        guardrail: reasons.length ? 'FAIL' : 'PASS',
        reasons,
      });
    }
  }
  const failed = rows.filter((r) => r.guardrail === 'FAIL');
  const detail = failed
    .map((r) => {
      if (r.bucket.endsWith('/page_anchors_bounds')) {
        return `${r.bucket}: 页锚点 ${r.anchors}（须 >0 且 ≤ 规则预期×${pageMaxMultiplier}）[${(r.reasons ?? []).join('/')}]`;
      }
      return `${r.bucket}: 锚点 ${r.anchors} / 输入预期 ${r.expected}（${Math.round((r.ratio ?? 0) * 100)}% < 下限 ${Math.round(minRatio * 100)}%）`;
    })
    .join('；');
  return { ok: failed.length === 0, rows, detail };
}

/** P0-4：source:'ALS' 锚点的 ref 必须命中 ALS active 真实 id 集——FieldEditChecks 命中 formOid.fieldOid；
 *  EditChecks/ManualReview/Dynamic 命中 checkName 或 derivationName。预期未带 ALS id 集（ALS 不可解析/旧夹具）
 *  或 id 集为空（ALS 表头键列未识别/零 active 行——此时量级桶本身 NA）时不判；非空 id 集就逐条硬校验
 *  （不因简化夹具弱化真实 ALS 校验）。返回未命中的诊断列表（空=通过）。 */
export function unknownAlsAnchorRefs(manifest: CoverageManifest, expectation: InputCoverageExpectation): string[] {
  // CR-02：按「非空」判定是否具备 ALS id 集——空数组（schema 未识别/零 active 行）按 NA 降级，
  // 不把全部 source:'ALS' 锚点误报 UNKNOWN。
  const hasIds = (expectation.fieldIds?.length ?? 0) > 0
    || (expectation.checkIds?.length ?? 0) > 0
    || (expectation.derivationIds?.length ?? 0) > 0;
  if (!hasIds) return [];
  const fields = new Set(expectation.fieldIds ?? []);
  const rules = new Set([...(expectation.checkIds ?? []), ...(expectation.derivationIds ?? [])]);
  const out: string[] = [];
  for (const anchor of manifest.anchors) {
    if (anchor.source !== 'ALS') continue;
    const hit = anchor.page === 'FieldEditChecks' ? fields.has(anchor.ref) : rules.has(anchor.ref);
    if (!hit) {
      out.push(`锚点 ${anchor.anchorId}（${anchor.page}）ref "${anchor.ref}" 不在 ALS active ${anchor.page === 'FieldEditChecks' ? '字段(formOid.fieldOid)' : '检查/派生(checkName/derivationName)'} 集合`);
    }
  }
  return out;
}
