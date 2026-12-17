/** 自主决定的专门审计（AUT-10）：自动放行、自动激活、自动升档、自动降级四类事件类型与写入器。
 *  事件正文沿用 runtime 的自治审计合同（autonomy-audit.ts），落库复用 autonomy_audit_events
 *  只追加表（autonomy-audit-store.ts），因此四类事件与既有审计同表、同检索口径，可按类型筛出。
 *  本文件不判定档位、不读系统时钟：写入时刻与档位由调用方给出。 */
import type { PgConnection } from '../pg/pg-connection.js';
import {
  AUTONOMY_AUDIT_TYPES,
  validateAutonomyAuditEvent,
  type AutonomyAuditEvent,
  type AutonomyAuditType,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import { autonomyAuditAppend, autonomyAuditList, type AutonomyAuditRecord, type AutonomyAuditRow } from '../autonomy-audit-store.js';
import { canonicalJson, recordAutonomyAudit, sha256 } from './audit-recorder.js';

/** 四类自主决定事件（AUT-10）：自动放行、自动激活、自动升档、自动降级。 */
export const AUTONOMY_DECISION_EVENT_TYPES = [
  'AUTO_RELEASE',
  'AUTO_ACTIVATION',
  'AUTO_UPGRADE',
  'AUTO_DOWNGRADE',
] as const;

/** 四类事件类型之一的字面量联合。 */
export type AutonomyDecisionEventType = (typeof AUTONOMY_DECISION_EVENT_TYPES)[number];

/** 判定一个值是否为四类自主决定事件之一。 */
export const isAutonomyDecisionEventType = (value: unknown): value is AutonomyDecisionEventType =>
  typeof value === 'string' && AUTONOMY_DECISION_EVENT_TYPES.some((type) => type === value);

/** 写入一条专门事件所需的调用方事实；缺省字段（tenantId/epoch/assertionDigest）由写入器补齐。
 *  basis 必须带策略条款与证据引用，evidenceRefs 是证据引用清单（AUT-10 验收要求可定位依据）。 */
export interface AutonomyDecisionEventInput {
  type: AutonomyDecisionEventType;
  actor: string;
  role: string;
  level: AutonomyAuditEvent['level'];
  action: string;
  outcome: string;
  basis: string[];
  evidenceRefs: string[];
  traceId: string;
  at: string;
  object: AutonomyAuditEvent['object'];
  tenantId?: string;
  policyVersion?: number;
  epoch?: number;
  /** 断言原文摘要；缺省时按 object 的规范化 JSON 计算，保证同一对象同一摘要。 */
  assertionDigest?: string;
}

/** 组装一条可校验的事件：缺省字段补齐、断言摘要缺省按 object 计算。 */
export function buildAutonomyDecisionEvent(input: AutonomyDecisionEventInput): AutonomyAuditEvent {
  if (!isAutonomyDecisionEventType(input.type)) {
    throw new PlatformError('AUTONOMY_DECISION_EVENT_INVALID', `type: ${String(input.type)}`);
  }
  return {
    type: input.type,
    tenantId: input.tenantId ?? 'default',
    actor: input.actor,
    assertionDigest: input.assertionDigest ?? sha256(canonicalJson(input.object)),
    role: input.role,
    ...(input.policyVersion === undefined ? {} : { policyVersion: input.policyVersion }),
    basis: input.basis,
    level: input.level,
    action: input.action,
    object: input.object,
    epoch: input.epoch ?? 0,
    outcome: input.outcome,
    evidenceRefs: input.evidenceRefs,
    traceId: input.traceId,
    at: input.at,
  };
}

/** 写入一条专门事件：先经 runtime 校验（不合法抛 AUTONOMY_AUDIT_EVENT_INVALID、零写入），
 *  再按 event_id 幂等追加，返回库内分配的 sequence。不自带事务。副作用：至多插一行。 */
export function recordAutonomyDecisionEvent(db: PgConnection, input: AutonomyDecisionEventInput): number {
  const event = buildAutonomyDecisionEvent(input);
  return recordAutonomyAudit({ append: (record: AutonomyAuditRecord) => autonomyAuditAppend(db, record) }, event);
}

/** 统一写入器的事件正文：除 type 与 actor 外的全部事实，缺省字段由 buildAutonomyDecisionEvent 补齐。 */
export type AutonomyEventPayload = Omit<AutonomyDecisionEventInput, 'type' | 'actor'>;

/** 按 type + payload + actor 写入一条四类自主决定事件（AUT-10）：type 不在四类内抛
 *  AUTONOMY_DECISION_EVENT_INVALID（零写入），合法时复用 recordAutonomyDecisionEvent 的校验与幂等追加。 */
export function recordAutonomyEvent(
  db: PgConnection,
  type: AutonomyAuditType,
  payload: AutonomyEventPayload,
  actor: string,
): number {
  if (!isAutonomyDecisionEventType(type)) {
    throw new PlatformError('AUTONOMY_DECISION_EVENT_INVALID', `type: ${String(type)}`);
  }
  return recordAutonomyDecisionEvent(db, { ...payload, type, actor });
}

/** 读回形态：能还原的事件加库内 sequence；损坏行（解析或校验失败）只计数。 */
export interface AutonomyDecisionEventRow {
  sequence: number;
  event: AutonomyAuditEvent;
}

/** 从行还原四类专门事件；行内事件类型不在四类内或还原失败返回 undefined。 */
const decisionEventOfRow = (row: AutonomyAuditRow): AutonomyDecisionEventRow | undefined => {
  if (!isAutonomyDecisionEventType(row.eventType)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.document);
  } catch {
    return undefined;
  }
  const validated = validateAutonomyAuditEvent(parsed);
  return validated.ok ? { sequence: row.sequence, event: validated.event } : undefined;
};

/** 按类型检索专门事件（AUT-10「可按类型检索」）：type 给定时只取该类型，缺省取四类全部；
 *  按 sequence 倒序（新到旧），可跳 offset 条。只读。 */
export function listAutonomyDecisionEvents(
  db: PgConnection,
  options: { type?: AutonomyDecisionEventType; limit?: number; offset?: number } = {},
): AutonomyDecisionEventRow[] {
  const types = options.type === undefined ? AUTONOMY_DECISION_EVENT_TYPES : [options.type];
  const rows = autonomyAuditList(db, { eventTypes: types, limit: options.limit ?? 200, offset: options.offset ?? 0 });
  return rows.flatMap((row) => {
    const decoded = decisionEventOfRow(row);
    return decoded === undefined ? [] : [decoded];
  });
}

/** 统计专门事件条数（可按类型过滤），与列表同口径。只读。 */
export function countAutonomyDecisionEvents(
  db: PgConnection,
  type?: AutonomyDecisionEventType,
): number {
  const types = type === undefined ? AUTONOMY_DECISION_EVENT_TYPES : [type];
  const rows = autonomyAuditList(db, { eventTypes: types, limit: Number.MAX_SAFE_INTEGER });
  return rows.length;
}

/** 事件类型是否在 runtime 的合法枚举内（写审计导出时的兜底校验，供调用方复用）。 */
export const isKnownAutonomyAuditType = (value: string): value is AutonomyAuditType =>
  AUTONOMY_AUDIT_TYPES.some((type) => type === value);
