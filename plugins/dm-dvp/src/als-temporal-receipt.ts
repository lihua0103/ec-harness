/** A01 r10-I4（产品/架构/QA 已决）：ALS 时间规则回执投影（纯函数，无 IO、不注册工具、不接 index）。
 *
 *  temporalReceipt(windows) 把 inputs 岗抽取的 AlsDateWindow[] 投影为模型可汇总对账的回执：
 *  每条带 CheckOID/ref、sourceRow、类别、规范谓词（结构化 spec/temporal，供模型做清单）、
 *  对应动作坐标（actionRow）/目标（actionTarget）/访视（actionEvent）/记录限定（recordNumber，
 *  取自地址第 4 段编码词形 R+正整数 [.R2]）、未核合法码；stats 汇总各类与未核码计数。
 *
 *  泄露防护：显式投影白名单，逐字段构造新对象，绝不 spread 输入（输入对象上的额外键——表达式
 *  原文、路径、原始错误等一律不进回执）；reason 只取首个冒号前的结构化码，冒号后值不传；
 *  码不在白名单（13 个固定码 + VAR_MAP_ 前缀族）归一为 UNKNOWN_REASON，不猜测不透传。
 *
 *  边界：本回执仅表示「ALS 源日期窗/时间规则已识别与未核计数」——不表示写簿放行、写簿使用或
 *  任何临床验证结论（notice 固定声明，无 status/PASS 字段）；无源提示由工具入口负责，本模块
 *  空输入返回 0 计数回执；输入形状异常（spec/temporal/reason 并存或全缺、未知 kind）fail-closed
 *  记 UNKNOWN_REASON 且不投影任何谓词，不静默、不猜形状。 */
import type { AlsDateWindow } from './als-date-window.js';
import type { DateWindowSpec } from './date-window.js';
import type { TemporalSpec } from './time-window.js';

export type TemporalReceiptCategory = 'date-window' | 'temporal' | 'unverified';

export interface TemporalReceiptEntry {
  /** Checks.OID（对账键；异常输入归一为空串，不扩写）。 */
  ref: string;
  /** 1 基行号（含表头行计数，与 ALS 单元格行号一致）；异常输入归一为 0。 */
  sourceRow: number;
  /** 类别：date-window=结构化日窗（spec）；temporal=时间语义谓词（temporal）；unverified=未核。 */
  category: TemporalReceiptCategory;
  /** 规范谓词：结构化日窗（category=date-window 时在场）。 */
  spec?: DateWindowSpec;
  /** 规范谓词：时间语义（category=temporal 时在场）。 */
  temporal?: TemporalSpec;
  /** 动作坐标：CheckActions 的 1 基行号（含表头行计数）。 */
  actionRow?: number;
  /** 动作查询目标地址（Event.Form.Item[.RN] 规范形态）。 */
  actionTarget?: string;
  /** 动作行原始 EventOID（''=真实未指定，≠UN）。 */
  actionEvent?: string;
  /** 记录限定：actionTarget 恰 4 段且末段为编码词形 R+正整数（.R2）时提取的记录号。 */
  recordNumber?: number;
  /** 未核合法码（只取首个冒号前码；白名单外归一为 UNKNOWN_REASON）。 */
  reason?: string;
}

export interface TemporalReceiptStats {
  total: number;
  dateWindows: number;
  temporal: number;
  unverified: number;
  /** 未核按码计数（含 UNKNOWN_REASON），供对账与机判。 */
  unverifiedByReason: Record<string, number>;
  /** 有动作坐标或目标（actionRow / actionTarget 至少一者在场）的条数。 */
  withAction: number;
  /** 带记录限定（recordNumber 在场）的条数。 */
  withRecordNumber: number;
}

export interface TemporalReceipt {
  /** 逐条显式投影（白名单字段，不含输入对象额外键）。 */
  entries: TemporalReceiptEntry[];
  stats: TemporalReceiptStats;
  /** 固定声明：仅表示源规则已识别，不是写簿或临床验证。 */
  notice: string;
}

/** 未核原因合法码（als-date-window.ts 实际产出；VAR_MAP_ 后接状态 tag 的前缀族单独放行）。 */
const FIXED_REASON_CODES = new Set([
  'EXTRA_CONDITION', 'WINDOW_GROUP_COUNT', 'DISJUNCT_COUNT', 'UNRECOGNIZED_WINDOW_SYNTAX',
  'DISJUNCT_PAIR_CONFLICT', 'SINGLE_FIELD', 'DISJUNCT_DIRECTION_CONFLICT', 'BOUNDS_INVERTED',
  'ACTION_MISSING', 'ACTION_AMBIGUOUS', 'ACTION_TARGET_UNRESOLVED', 'DUPLICATE_CHECK_OID',
  'ACTION_TARGET_NOT_ENDPOINT',
]);
const VAR_MAP_PREFIX = 'VAR_MAP_';
/** 白名单外码的归一 token（回执层自有，不透传源细节）。 */
export const TEMPORAL_RECEIPT_UNKNOWN_REASON = 'UNKNOWN_REASON';

const RECEIPT_NOTICE = '本回执仅表示 ALS 源日期窗/时间规则已识别与未核计数，不表示写簿放行、写簿使用或任何临床验证结论。';

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const strOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const numOf = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : Number.NaN);

/** 未核原因 → 合法码：只取首个冒号前码；VAR_MAP_ 前缀族要求状态 tag 为大写/数字/下划线。 */
function reasonCode(raw: unknown): string {
  if (typeof raw !== 'string') return TEMPORAL_RECEIPT_UNKNOWN_REASON;
  const code = raw.split(':', 1)[0]?.trim() ?? '';
  if (FIXED_REASON_CODES.has(code)) return code;
  if (code.startsWith(VAR_MAP_PREFIX) && /^VAR_MAP_[A-Z0-9_]+$/.test(code)) return code;
  return TEMPORAL_RECEIPT_UNKNOWN_REASON;
}

function projectSpec(value: unknown): DateWindowSpec | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  return {
    start: strOf(rec.start),
    end: strOf(rec.end),
    min: numOf(rec.min),
    max: numOf(rec.max),
    minInclusive: rec.minInclusive === true,
    maxInclusive: rec.maxInclusive === true,
  };
}

function projectTemporal(value: unknown): TemporalSpec | undefined {
  const rec = asRecord(value);
  if (!rec) return undefined;
  const fieldsOf = (raw: unknown): [string, string, string, string] =>
    Array.isArray(raw) && raw.length === 4 ? [strOf(raw[0]), strOf(raw[1]), strOf(raw[2]), strOf(raw[3])] : ['', '', '', ''];
  const opOf = (raw: unknown): '<' | '>' => (raw === '<' ? '<' : raw === '>' ? '>' : '<');
  const bounds = (min: unknown, max: unknown, minInclusive: unknown, maxInclusive: unknown) =>
    ({ min: numOf(min), max: numOf(max), minInclusive: minInclusive === true, maxInclusive: maxInclusive === true });
  switch (rec.kind) {
    case 'order':
      return { kind: 'order', left: strOf(rec.left), right: strOf(rec.right), op: opOf(rec.op) };
    case 'unequal':
      return { kind: 'unequal', left: strOf(rec.left), right: strOf(rec.right), op: '!=' };
    case 'minuteOrder':
      return { kind: 'minuteOrder', fields: fieldsOf(rec.fields), op: opOf(rec.op) };
    case 'minuteWindow':
      return { kind: 'minuteWindow', fields: fieldsOf(rec.fields), ...bounds(rec.min, rec.max, rec.minInclusive, rec.maxInclusive) };
    case 'clockRange':
      return { kind: 'clockRange', field: strOf(rec.field), ...bounds(rec.min, rec.max, rec.minInclusive, rec.maxInclusive) };
    default:
      return undefined;
  }
}

/** 记录限定：地址恰 4 段且末段为编码词形 R+正整数 [.R2] 时取记录号；
 *  恰 4 段的定位避免把第 3 段普通 ItemOID（如 `EV1.F1.R2`）或旧 `.2` 数字末段误判为记录段。 */
function recordNumberOf(actionTarget: unknown): number | undefined {
  if (typeof actionTarget !== 'string') return undefined;
  const segments = actionTarget.split('.');
  if (segments.length !== 4) return undefined;
  const last = segments[3] ?? '';
  if (!/^R[1-9][0-9]*$/.test(last)) return undefined;
  const recordNumber = Number(last.slice(1));
  return Number.isSafeInteger(recordNumber) ? recordNumber : undefined;
}

const positiveInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;

/** 纯函数回执投影：见模块头注释（白名单、码归一、fail-closed、只识别不验证）。 */
export function temporalReceipt(windows: readonly AlsDateWindow[]): TemporalReceipt {
  const entries: TemporalReceiptEntry[] = [];
  const stats: TemporalReceiptStats = {
    total: 0, dateWindows: 0, temporal: 0, unverified: 0,
    unverifiedByReason: {}, withAction: 0, withRecordNumber: 0,
  };
  for (const window of windows) {
    stats.total++;
    const ref = strOf(window.ref);
    const sourceRow = positiveInt(window.sourceRow) ?? 0;
    // 形状计数：spec/temporal/reason 恰好一者在场才投影对应谓词；并存或全缺 fail-closed 记 UNKNOWN_REASON。
    const projectedSpec = asRecord(window.spec) ? projectSpec(window.spec) : undefined;
    const projectedTemporal = asRecord(window.temporal) ? projectTemporal(window.temporal) : undefined;
    const reasonPresent = typeof window.reason === 'string' && window.reason.trim() !== '';
    const presentCount = (projectedSpec ? 1 : 0) + (projectedTemporal ? 1 : 0) + (reasonPresent ? 1 : 0);
    let category: TemporalReceiptCategory;
    let spec: DateWindowSpec | undefined;
    let temporal: TemporalSpec | undefined;
    let reason: string | undefined;
    if (presentCount === 1 && projectedSpec) {
      category = 'date-window';
      spec = projectedSpec;
      stats.dateWindows++;
    } else if (presentCount === 1 && projectedTemporal) {
      category = 'temporal';
      temporal = projectedTemporal;
      stats.temporal++;
    } else {
      category = 'unverified';
      reason = presentCount === 1 ? reasonCode(window.reason) : TEMPORAL_RECEIPT_UNKNOWN_REASON;
      stats.unverified++;
      stats.unverifiedByReason[reason] = (stats.unverifiedByReason[reason] ?? 0) + 1;
    }
    // 动作坐标/目标/访视/记录限定：逐字段类型守卫投影（不在场不出键，'' 访视保留为 ''）。
    const actionRow = positiveInt(window.actionRow);
    const actionTarget = typeof window.actionTarget === 'string' ? window.actionTarget : undefined;
    const actionEvent = typeof window.actionEvent === 'string' ? window.actionEvent : undefined;
    const recordNumber = recordNumberOf(actionTarget);
    if (actionRow !== undefined || actionTarget !== undefined) stats.withAction++;
    if (recordNumber !== undefined) stats.withRecordNumber++;
    entries.push({
      ref, sourceRow, category,
      ...(spec ? { spec } : {}),
      ...(temporal ? { temporal } : {}),
      ...(actionRow !== undefined ? { actionRow } : {}),
      ...(actionTarget !== undefined ? { actionTarget } : {}),
      ...(actionEvent !== undefined ? { actionEvent } : {}),
      ...(recordNumber !== undefined ? { recordNumber } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  }
  return { entries, stats, notice: RECEIPT_NOTICE };
}
