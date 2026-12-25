/** EL-09 §4.7 反馈收件箱契约（PC→PK 跨服务 outbox 投递的幂等去重语义；纯函数，无 I/O）。
 *  - PG 表 feedback_inbox 由 pg/migrations/el-09-decision-evidence.sql 建出；
 *    应用侧实现在 pg/store/decision-evidence.ts 的 applyFeedbackInboxDelivery（同一事务收账+应用）。
 *  - 同 event_id 同 payload_digest：重复投递只确认不重放（outbox 重投只应用一次）。
 *  - 同 idempotency_key 异 payload_digest：拒绝（INBOX_PAYLOAD_CONFLICT），不改既有行、不应用。
 *  - payload 摘要由服务端对规范 JSON（键排序、稳定序列化）计算，调用方不可自报摘要。 */
import { createHash } from 'node:crypto';

export const FEEDBACK_INBOX_INVALID = 'FEEDBACK_INBOX_INVALID';
export const INBOX_PAYLOAD_CONFLICT = 'INBOX_PAYLOAD_CONFLICT';
/** 收件箱随 EL-09 开关走：DECISION_EVIDENCE_V1 关闭时停收新投递（见 decision-evidence-v1.ts）。 */
export const FEEDBACK_INBOX_GATE_ENV = 'DECISION_EVIDENCE_V1';

export type FeedbackInboxState = 'RECEIVED' | 'APPLIED' | 'REJECTED';

export interface FeedbackInboxDelivery {
  eventId: string;
  idempotencyKey: string;
  sourceService: string;
  projectId?: string;
  payload: unknown;
}

/** 收件箱落账形状（与 feedback_inbox 行一一对应；payload 只留摘要，正文不入库）。 */
export interface FeedbackInboxRecord {
  eventId: string;
  idempotencyKey: string;
  sourceService: string;
  projectId?: string;
  payloadDigest: string;
}

export type InboxAction = 'APPLY' | 'CONFIRM' | 'REJECT';

export interface InboxDecision {
  action: InboxAction;
  /** true 表示该投递此前已应用/已拒收，本次只是确认，不重复应用。 */
  duplicate: boolean;
  reason: 'NEW' | 'REDELIVERY' | 'PAYLOAD_CONFLICT';
  payloadDigest: string;
  /** REJECT 时的拒绝码（PAYLOAD_CONFLICT 或既有行的 error_code）。 */
  errorCode?: string;
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const CANONICAL_MAX = 65536;

function invalid(): never {
  throw new Error(FEEDBACK_INBOX_INVALID);
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function token(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.test(value);
}

/** 规范 JSON：对象键排序、数组保序；undefined/函数/symbol/bigint/非普通对象一律拒绝。 */
function canonical(value: unknown): string {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint')
    invalid();
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? invalid();
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!isPlain(value)) invalid();
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

/** 服务端计算的投递摘要（sha256；仅摘要入库，payload 正文不落库、不打日志）。 */
export function inboxPayloadDigest(payload: unknown): string {
  const text = canonical(payload);
  if (text.length > CANONICAL_MAX) invalid();
  return createHash('sha256').update(text).digest('hex');
}

/** 封闭解析投递信封：未知键/缺必填/坏 token 一律 FEEDBACK_INBOX_INVALID。 */
export function parseFeedbackInboxDelivery(value: unknown): FeedbackInboxRecord & { payload: unknown } {
  if (!isPlain(value)) invalid();
  const own = Reflect.ownKeys(value);
  const allowed = new Set(['eventId', 'idempotencyKey', 'sourceService', 'projectId', 'payload']);
  if (own.some((key) => typeof key !== 'string' || !allowed.has(key))) invalid();
  if (!token(value.eventId) || !token(value.idempotencyKey) || !token(value.sourceService)) invalid();
  if (value.projectId !== undefined && !token(value.projectId)) invalid();
  const payload = value.payload;
  if (payload === undefined) invalid();
  return {
    eventId: value.eventId,
    idempotencyKey: value.idempotencyKey,
    sourceService: value.sourceService,
    ...(value.projectId !== undefined ? { projectId: value.projectId as string } : {}),
    payloadDigest: inboxPayloadDigest(payload),
    payload,
  };
}

/** 去重裁定：已有行同摘要 → CONFIRM（不重放）；同键异摘要 → REJECT；无行 → APPLY。 */
export function decideInboxDelivery(
  parsed: Pick<FeedbackInboxRecord, 'eventId' | 'idempotencyKey' | 'payloadDigest'>,
  existing:
    | { eventId: string; payloadDigest: string; state: FeedbackInboxState; errorCode?: string | null }
    | undefined,
): InboxDecision {
  if (existing === undefined) {
    return { action: 'APPLY', duplicate: false, reason: 'NEW', payloadDigest: parsed.payloadDigest };
  }
  if (existing.payloadDigest !== parsed.payloadDigest) {
    return {
      action: 'REJECT', duplicate: false, reason: 'PAYLOAD_CONFLICT',
      payloadDigest: parsed.payloadDigest, errorCode: INBOX_PAYLOAD_CONFLICT,
    };
  }
  if (existing.state === 'APPLIED') {
    return { action: 'CONFIRM', duplicate: true, reason: 'REDELIVERY', payloadDigest: parsed.payloadDigest };
  }
  if (existing.state === 'REJECTED') {
    return {
      action: 'REJECT', duplicate: false, reason: 'REDELIVERY',
      payloadDigest: parsed.payloadDigest,
      ...(existing.errorCode ? { errorCode: existing.errorCode } : {}),
    };
  }
  // RECEIVED：此前事务未完成应用（理论上原子收账不应残留），按重投再应用一次。
  return { action: 'APPLY', duplicate: true, reason: 'REDELIVERY', payloadDigest: parsed.payloadDigest };
}
