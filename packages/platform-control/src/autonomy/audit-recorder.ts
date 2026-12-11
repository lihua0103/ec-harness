/** 自主审计记录器：把 runtime 的审计校验/检索内核接到控制面只追加存储端口上。
 *  只做事件 ↔ 表行映射与校验收口，不判定档位、不读系统时钟；事件全文以规范化 JSON 落在 document。 */
import { createHash } from 'node:crypto';
import {
  autonomyAuditCompleteness,
  selectAutonomyAuditEvents,
  validateAutonomyAuditEvent,
  type AutonomyAuditEvent,
  type AutonomyAuditQuery,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { AutonomyAuditRecord, AutonomyAuditRow } from '../autonomy-audit-store.js';

/** 自主审计的存储端口：append 只追加一条事实并返回库内分配的 sequence。 */
export interface AutonomyAuditPorts {
  append(record: AutonomyAuditRecord): number;
}

/** 普通对象判定，供规范化 JSON 递归使用。 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 规范化 JSON：对象键排序、丢弃 undefined，作为事件全文的确定性文本形式。 */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (!isRecord(value)) throw new PlatformError('AUTONOMY_AUDIT_EVENT_INVALID', '事件含不可序列化的值');
  const entries = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${entries.join(',')}}`;
};

/** 文本的 sha256 小写 hex，用作事件幂等键与断言原文摘要。 */
export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** 审计事件 → 表行：列取内核同名字段，全文放 document；event_id 为规范化 JSON 的 sha256。
 *  内核注释只说 assertionDigest 是断言原文摘要、用于审计关联，未声明它唯一标识一条事件，故不用它。 */
export function autonomyAuditRecordOf(event: AutonomyAuditEvent): AutonomyAuditRecord {
  const document = canonicalJson(event);
  return {
    eventId: sha256(document),
    traceId: event.traceId,
    eventType: event.type,
    tenantId: event.tenantId,
    actor: event.actor,
    action: event.action,
    autonomyLevel: event.level,
    outcome: event.outcome,
    at: event.at,
    document,
  };
}

/** 兜底留痕标记：端口层对 actor/basis/level/outcome 用了缺省值时，把要素名以该后缀并进 traceId。
 *  内核校验器只按已知字段重建事件、扩展字段会被丢弃，故留痕只能走 traceId。
 *  齐全率据此把留痕要素视为不齐全。 */
export const DEFAULTS_TRACE_MARKER = ':defaults=';

/** extras 允许的值类型：字符串、有限数字、布尔与 null；其他类型一律拒绝。 */
const isExtraValue = (value: unknown): boolean =>
  value === null || typeof value === 'string' || typeof value === 'boolean'
  || (typeof value === 'number' && Number.isFinite(value));

/** 事件对象上已被校验收口的字段名（含可选字段）：extras 不得与之同名，否则会覆盖已校验事实。 */
const EVENT_FIELDS: readonly string[] = [
  'type', 'tenantId', 'region', 'actor', 'assertionDigest', 'role', 'policyVersion', 'basis',
  'level', 'action', 'object', 'epoch', 'outcome', 'evidenceRefs', 'traceId', 'at',
];

/** 校验 extras：键与已校验事件的任一字段同名、或值类型不在白名单内，都抛 AUTONOMY_AUDIT_EXTRA_INVALID。 */
const assertExtras = (extras: Record<string, unknown>): void => {
  for (const [key, value] of Object.entries(extras)) {
    if (EVENT_FIELDS.includes(key)) {
      throw new PlatformError('AUTONOMY_AUDIT_EXTRA_INVALID', `extras 不能覆盖已校验字段 ${key}`);
    }
    if (!isExtraValue(value)) {
      throw new PlatformError('AUTONOMY_AUDIT_EXTRA_INVALID', `extras 值类型不合法 ${key}`);
    }
  }
};

/** 校验后追加一条审计事实：不合法抛 AUTONOMY_AUDIT_EVENT_INVALID（消息带 missing/invalid 原文），
 *  合法才 append 并返回 sequence；校验失败零写入。
 *  extras 是内核事件类型之外的补充事实（如解除确认人）：校验器只保留已知字段，故这类字段
 *  在校验通过后并入 document，作附带说明。
 *  幂等键口径：eventId 只按已校验的核心事件（不含 extras）计算；同一事件带 / 不带 extras 重放时
 *  event_id 相同，靠 ON CONFLICT DO NOTHING 只留第一行。
 *  extras 校验不过抛 AUTONOMY_AUDIT_EXTRA_INVALID，零写入。 */
export function recordAutonomyAudit(
  ports: AutonomyAuditPorts,
  event: unknown,
  extras?: Record<string, unknown>,
): number {
  const validated = validateAutonomyAuditEvent(event);
  if (!validated.ok) {
    throw new PlatformError(
      'AUTONOMY_AUDIT_EVENT_INVALID',
      `missing=[${validated.missing.join(',')}] invalid=[${validated.invalid.join(',')}]`,
    );
  }
  const record = autonomyAuditRecordOf(validated.event);
  if (extras === undefined || Object.keys(extras).length === 0) return ports.append(record);
  assertExtras(extras);
  return ports.append({ ...record, document: canonicalJson({ ...validated.event, ...extras }) });
}

/** 表行 → 审计事件：document 解析失败或校验不过返回 null。 */
export function autonomyAuditEventOf(row: { document: string }): AutonomyAuditEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.document);
  } catch {
    return null;
  }
  const validated = validateAutonomyAuditEvent(parsed);
  return validated.ok ? validated.event : null;
}

/** 行解码：能还原的行按原顺序给出事件，还原不了的行（document 解析失败或校验不过）只计数。 */
const decodeRows = (rows: readonly AutonomyAuditRow[]): { events: AutonomyAuditEvent[]; corrupted: number } => {
  const events: AutonomyAuditEvent[] = [];
  let corrupted = 0;
  for (const row of rows) {
    const event = autonomyAuditEventOf(row);
    if (event === null) corrupted += 1;
    else events.push(event);
  }
  return { events, corrupted };
};

/** 把行还原成事件，丢弃损坏行。 */
const eventsOfRows = (rows: readonly AutonomyAuditRow[]): AutonomyAuditEvent[] => decodeRows(rows).events;

/** 按内核检索条件筛选行内事件（时间闭区间、排序由内核决定）。 */
export function queryAutonomyAudit(rows: readonly AutonomyAuditRow[], query: AutonomyAuditQuery): AutonomyAuditEvent[] {
  return selectAutonomyAuditEvents(eventsOfRows(rows), query);
}

/** 从 traceId 解析兜底留痕的要素名（`:defaults=actor,level` 后缀）；没有留痕返回空数组。 */
export const defaultsAppliedOf = (traceId: string): string[] => {
  const index = traceId.indexOf(DEFAULTS_TRACE_MARKER);
  if (index < 0) return [];
  return traceId.slice(index + DEFAULTS_TRACE_MARKER.length).split(',').filter((name) => name !== '');
};

/** OPS-02 四要素齐全率：把行还原成事件后交给内核统计；
 *  被端口层兜底留痕的要素（traceId 带 :defaults= 后缀）不算齐全。
 *  还原不了的行不得当作不存在：计入 total、不计入 complete，条数单列在 corrupted。
 *  故 total = 可解析事件数 + corrupted；ratio 仍为 complete / total，total 为 0 时为 1。 */
export function autonomyAuditCompletenessOf(
  rows: readonly AutonomyAuditRow[],
): ReturnType<typeof autonomyAuditCompleteness> & { corrupted: number } {
  const { events, corrupted } = decodeRows(rows);
  const plain: AutonomyAuditEvent[] = [];
  const incomplete: Array<{ traceId: string; missing: string[] }> = [];
  for (const event of events) {
    const defaulted = defaultsAppliedOf(event.traceId);
    if (defaulted.length === 0) {
      plain.push(event);
      continue;
    }
    incomplete.push({ traceId: event.traceId, missing: [...new Set(defaulted)] });
  }
  const rest = autonomyAuditCompleteness(plain);
  const total = events.length + corrupted;
  incomplete.push(...rest.incomplete);
  return {
    total,
    complete: rest.complete,
    ratio: total === 0 ? 1 : Math.round((rest.complete / total) * 10000) / 10000,
    incomplete,
    corrupted,
  };
}
