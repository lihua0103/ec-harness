/** EL-11 L2：PC 纠错决策 outbox → PK 受信收件箱（POST /knowledge/feedback/inbox）投递适配与调度拍步骤。
 *
 *  - 只经已装配的受信服务通道（HttpKnowledgeAccess.feedbackInboxDeliver，走服务凭据）投递，
 *    不绕服务直写 PK 库；访问面缺失或不具备投递能力时诚实地返回 undefined（调度拍不传 deliver），
 *    由泵如实返回 pending/dead 与 deliverConfigured=false，绝不伪造投递成功。
 *  - 信封固定 { eventId: messageId, idempotencyKey, sourceService: 'platform-control', projectId,
 *    payload: 原 PC 消息 payload }；payload 原样透传，缺显式 decision 时绝不推断/补造字段。
 *  - 回执封闭核实：只接受 accepted===true、eventId/idempotencyKey 与本条精确回显、
 *    effect==='NOT_PROVEN'（重投确认可带 duplicate===true）；accepted:false/错回显/非法 effect/
 *    未知键一律抛错交由既有泵按退避重试与死信处置，不把确认当采用。
 *  - 真实开关 CLINICAL_CORRECTION_V1 默认关：关闭时不投递（保留 pending 可查，重开后续投）。
 */
import type {
  CorrectionDecisionOutboxDelivery,
  CorrectionDecisionOutboxDrainResult,
} from './correction-outbox.js';
import type { CorrectionDecisionOutboxMessage } from './correction-pg.js';
import { clinicalCorrectionV1Enabled } from './correction-preview.js';

export const CORRECTION_OUTBOX_RECEIPT_INVALID = 'CORRECTION_OUTBOX_RECEIPT_INVALID';
export const CORRECTION_OUTBOX_PAYLOAD_INVALID = 'CORRECTION_OUTBOX_PAYLOAD_INVALID';

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const ACK_KEYS = ['accepted', 'eventId', 'idempotencyKey', 'effect', 'duplicate', 'errorCode'];
const ACK_REQUIRED = ['accepted', 'eventId', 'idempotencyKey', 'effect'];

function isPlain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function token(value: unknown): value is string {
  return typeof value === 'string' && TOKEN.test(value);
}

/** PK 受信收件箱信封（与 feedback/feedback-inbox.ts 封闭字段一致）。 */
export interface CorrectionOutboxFeedbackInboxMessage {
  eventId: string;
  idempotencyKey: string;
  sourceService: 'platform-control';
  projectId: string;
  payload: unknown;
}

/** 受信访问面的投递能力（结构探测；生产为 HttpKnowledgeAccess.feedbackInboxDeliver）。 */
export interface CorrectionOutboxFeedbackInboxClient {
  feedbackInboxDeliver(input: CorrectionOutboxFeedbackInboxMessage): Promise<unknown>;
}

/** 调度拍用到的服务面（结构子集）：泵端口与知识访问面均按实例动态取，不缓存装配态。 */
export interface ClinicalCorrectionOutboxPumpService {
  getKnowledgeAccess?: () => unknown;
  clinicalCorrectionDecisionOutboxDrainV1?: (options: {
    deliver?: CorrectionDecisionOutboxDelivery;
    limit?: number;
  }) => Promise<CorrectionDecisionOutboxDrainResult>;
}

export interface ClinicalCorrectionOutboxPumpOptions {
  /** 缺省读真实开关 CLINICAL_CORRECTION_V1（每拍现读，开关切换即时生效）。 */
  enabled?: () => boolean;
  limit?: number;
}

export interface VerifiedCorrectionOutboxReceipt {
  accepted: true;
  eventId: string;
  idempotencyKey: string;
  effect: 'NOT_PROVEN';
  duplicate?: true;
}

/** 原 PC 消息 → PK 收件箱信封。payload 原样透传（不补 decision/knowledgeRef/effect）；
 *  projectId 只取原 payload 的显式字段，缺失/非法即拒（不推断归属项目）。 */
export function correctionOutboxEnvelope(message: CorrectionDecisionOutboxMessage): CorrectionOutboxFeedbackInboxMessage {
  const raw: unknown = message;
  if (!isPlain(raw)) throw new Error(CORRECTION_OUTBOX_PAYLOAD_INVALID);
  if (!token(raw.messageId) || !token(raw.idempotencyKey)) throw new Error(CORRECTION_OUTBOX_PAYLOAD_INVALID);
  const payload: unknown = raw.payload;
  if (!isPlain(payload) || !token(payload.projectId)) throw new Error(CORRECTION_OUTBOX_PAYLOAD_INVALID);
  return {
    eventId: raw.messageId,
    idempotencyKey: raw.idempotencyKey,
    sourceService: 'platform-control',
    projectId: payload.projectId,
    payload,
  };
}

/** 回执封闭核实（导出供测试与泵复用）：只接受 L1 完全核实确认。
 *  accepted:false 保留上游拒绝码后缀（如 :INBOX_PAYLOAD_CONFLICT）便于排障；错回显/非法 effect/
 *  未知键/非法 duplicate 一律 CORRECTION_OUTBOX_RECEIPT_INVALID，绝不把确认当采用或静默放行。 */
export function verifyCorrectionOutboxReceipt(
  ack: unknown,
  expected: { eventId: string; idempotencyKey: string },
): VerifiedCorrectionOutboxReceipt {
  if (!isPlain(ack)) throw new Error(CORRECTION_OUTBOX_RECEIPT_INVALID);
  const keys = Reflect.ownKeys(ack);
  if (keys.some((key) => typeof key !== 'string' || !ACK_KEYS.includes(key))) throw new Error(CORRECTION_OUTBOX_RECEIPT_INVALID);
  for (const key of ACK_REQUIRED) {
    if (!Object.prototype.hasOwnProperty.call(ack, key)) throw new Error(CORRECTION_OUTBOX_RECEIPT_INVALID);
  }
  if (ack.accepted !== true) {
    const errorCode = ack.errorCode;
    const suffix = typeof errorCode === 'string' && TOKEN.test(errorCode) ? `:${errorCode}` : '';
    throw new Error(`${CORRECTION_OUTBOX_RECEIPT_INVALID}${suffix}`);
  }
  if (Object.prototype.hasOwnProperty.call(ack, 'errorCode')) throw new Error(CORRECTION_OUTBOX_RECEIPT_INVALID);
  if (ack.eventId !== expected.eventId || ack.idempotencyKey !== expected.idempotencyKey) {
    throw new Error(CORRECTION_OUTBOX_RECEIPT_INVALID);
  }
  if (ack.effect !== 'NOT_PROVEN') throw new Error(CORRECTION_OUTBOX_RECEIPT_INVALID);
  if (Object.prototype.hasOwnProperty.call(ack, 'duplicate') && ack.duplicate !== true) {
    throw new Error(CORRECTION_OUTBOX_RECEIPT_INVALID);
  }
  return {
    accepted: true,
    eventId: expected.eventId,
    idempotencyKey: expected.idempotencyKey,
    effect: 'NOT_PROVEN',
    ...(ack.duplicate === true ? { duplicate: true as const } : {}),
  };
}

/** 结构探测受信访问面的投递能力并构造 deliver 回调：未装配/不具备 feedbackInboxDeliver（如
 *  同进程访问面或旧构建）返回 undefined，调用方据此不传 deliver，绝不拿空回调冒充成功。
 *  方法调用保留接收者（access），以复用 HttpKnowledgeAccess 凭据路由与错误码透出。 */
export function createCorrectionOutboxDelivery(access: unknown): CorrectionDecisionOutboxDelivery | undefined {
  if ((typeof access !== 'object' && typeof access !== 'function') || access === null) return undefined;
  const deliver = (access as { feedbackInboxDeliver?: unknown }).feedbackInboxDeliver;
  if (typeof deliver !== 'function') return undefined;
  return async (message) => {
    const envelope = correctionOutboxEnvelope(message);
    const ack = await (deliver as (input: CorrectionOutboxFeedbackInboxMessage) => unknown).call(access, envelope);
    verifyCorrectionOutboxReceipt(ack, { eventId: envelope.eventId, idempotencyKey: envelope.idempotencyKey });
  };
}

/** EL-11 L6：同进程访问面（InProcessKnowledgeAccess）默认不具备投递能力；若部署已配置受信 HTTP
 *  知识通道（configureControlService 按 knowledgeServiceUrl / knowledgeCaptureServiceUrl 装配的
 *  HttpKnowledgeAccess）被同进程访问面优先遮蔽，则仅把该已配置客户端已有的 feedbackInboxDeliver
 *  按接口委派到主访问面（保留其接收者，复用其服务凭据通道）。不新建主体、不读凭据映射、不改权限：
 *  主面已有投递、配置面不可投递或两者同一对象时原样返回——无受信通道时主面仍无该方法，
 *  createCorrectionOutboxDelivery 返回 undefined，outbox 如实保留 pending（不假成功）。 */
export function delegateConfiguredFeedbackInboxDelivery<T extends object>(primary: T, configured: unknown): T {
  if (configured === null || (typeof configured !== 'object' && typeof configured !== 'function')) return primary;
  const deliver = (configured as { feedbackInboxDeliver?: unknown }).feedbackInboxDeliver;
  if (typeof deliver !== 'function' || configured === primary) return primary;
  const target = primary as T & { feedbackInboxDeliver?: unknown };
  if (typeof target.feedbackInboxDeliver === 'function') return primary;
  target.feedbackInboxDeliver = (input: unknown) => (deliver as (this: unknown, input: unknown) => unknown).call(configured, input);
  return primary;
}

/** 调度拍步骤：真实开关关闭或服务面泵未装配（非 PG 存储/替身）→ 无操作返回 undefined；
 *  开关开启但受信访问面未装配投递能力 → 以无 deliver 调泵，如实返回 pending/dead 与
 *  deliverConfigured=false（不投递、不假成功）。泵/投递异常原样上抛，由调度器记账并留待下拍恢复。 */
export async function runClinicalCorrectionOutboxPump(
  service: ClinicalCorrectionOutboxPumpService,
  options: ClinicalCorrectionOutboxPumpOptions = {},
): Promise<CorrectionDecisionOutboxDrainResult | undefined> {
  const drain = service.clinicalCorrectionDecisionOutboxDrainV1;
  if (typeof drain !== 'function') return undefined;
  const enabled = options.enabled ?? (() => clinicalCorrectionV1Enabled());
  if (!enabled()) return undefined;
  const access = typeof service.getKnowledgeAccess === 'function' ? service.getKnowledgeAccess() : undefined;
  const deliver = createCorrectionOutboxDelivery(access);
  const drainOptions: { deliver?: CorrectionDecisionOutboxDelivery; limit?: number } = {
    ...(deliver !== undefined ? { deliver } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  };
  return drain.call(service, drainOptions);
}
