/** DECJOIN1 PC 生产可用桥接（仅本包窄结构端口，不跨包依赖 PK 私有实现）：
 *  - 固定连接原件读取器：只接精确四域+出站事件号，同连接短事务内先核/占 app.org_id，
 *    再调真实 store.getOutboxEvent（锁内读原件），原样返回快照，不接收发送信封、不硬造字段。
 *  - 受信服务委派与出站适配：可信宿主在构造期提供固定四域与服务主体（kind=service），
 *    调用面只接收 PC 受控信封；仅取信封 eventId 与固定四域转发 {scope,outboxEventId}，
 *    不转发信封 request/trusted、不接受 operator 或事件自报主体；错域/未授权显式拒绝。
 *  - 组合真 dispatcher（createExplicitDecisionDispatchPumpFromBinding）与收端端口；
 *    不替收端实现写库、不假造 ACK，失败原样上抛由泵回滚不 ACK。 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';
import type { PgConnection } from '../pg/pg-connection.js';
import { pgRunAuthorizationInsertBinding } from '../pg/pg-platform-store.js';
import {
  checkedScope,
  exactKeys,
  EXPLICIT_DECISION_EVENT_RECORDED,
  EXPLICIT_DECISION_EVENT_RETRACTED,
  invalid,
  isPlainRecord,
  nonEmptyText,
  type ExplicitDecisionScope,
} from './explicit-decision-codec.js';
import {
  createExplicitDecisionStore,
  type ExplicitDecisionOutboxSnapshot,
} from './explicit-decision-store.js';
import {
  EXPLICIT_DECISION_ENVELOPE_CHANNEL,
  type ExplicitDecisionDeliveryEnvelope,
} from './explicit-decision-envelope.js';
import {
  createExplicitDecisionDispatchPumpFromBinding,
  type ExplicitDecisionDispatchPump,
} from './explicit-decision-dispatch.js';

export const EXPLICIT_DECISION_BRIDGE_INVALID = 'EXPLICIT_DECISION_BRIDGE_INVALID';
export const EXPLICIT_DECISION_BRIDGE_FORBIDDEN = 'EXPLICIT_DECISION_BRIDGE_FORBIDDEN';
export const EXPLICIT_DECISION_BRIDGE_SCOPE_MISMATCH = 'EXPLICIT_DECISION_BRIDGE_SCOPE_MISMATCH';
export const EXPLICIT_DECISION_BRIDGE_TENANT_CONTEXT_MISMATCH = 'EXPLICIT_DECISION_TENANT_CONTEXT_MISMATCH';

const PRINCIPAL_REQUIRED = ['kind', 'actorId', 'orgId'] as const;
const PRINCIPAL_OPTIONAL = ['region', 'regionId', 'tenantId'] as const;
const SERVICE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SCOPE_FIELDS = ['tenantId', 'projectId', 'orgId', 'regionId'] as const;

export interface ExplicitDecisionBridgeServicePrincipal {
  kind: 'service';
  actorId: string;
  orgId: string;
  region?: string;
  regionId?: string;
  tenantId?: string;
}

export interface ExplicitDecisionBridgeOriginalReader {
  getOutboxEvent(scope: ExplicitDecisionScope, outboxEventId: string): unknown;
}

export interface ExplicitDecisionBridgeReceiverPort {
  receive(principal: unknown, request: unknown): unknown;
}

export interface ExplicitDecisionBridgeRemote {
  deliver(envelope: ExplicitDecisionDeliveryEnvelope): unknown;
}

export interface ExplicitDecisionBridge {
  readonly pump: ExplicitDecisionDispatchPump;
  readonly originalReader: ExplicitDecisionBridgeOriginalReader;
  readonly remote: ExplicitDecisionBridgeRemote;
}

interface BridgeBinding {
  readonly connection: PgConnection;
  readonly transaction: <T>(action: () => T) => T;
}

const requireBinding = (input: unknown): BridgeBinding => {
  if (!isPlainRecord(input)) throw invalid('bridge.binding');
  const connection = (input as { connection?: unknown }).connection;
  const transaction = (input as { transaction?: unknown }).transaction;
  if (connection === null || typeof connection !== 'object') throw invalid('bridge.binding.connection');
  if (typeof (connection as { prepare?: unknown }).prepare !== 'function') throw invalid('bridge.binding.connection');
  if (typeof transaction !== 'function') throw invalid('bridge.binding.transaction');
  return {
    connection: connection as PgConnection,
    transaction: transaction as <T>(action: () => T) => T,
  };
};

const requireReceiver = (input: unknown): ((principal: unknown, request: unknown) => unknown) => {
  if (!isPlainRecord(input)) throw new PlatformError(EXPLICIT_DECISION_BRIDGE_INVALID, 'bridge.receiver');
  const receive = (input as { receive?: unknown }).receive;
  if (typeof receive !== 'function') throw new PlatformError(EXPLICIT_DECISION_BRIDGE_INVALID, 'bridge.receiver.receive');
  const target = input as { receive: (principal: unknown, request: unknown) => unknown };
  const fn = receive as (principal: unknown, request: unknown) => unknown;
  return (principal, request) => fn.call(target, principal, request);
};

const scopeEqual = (a: ExplicitDecisionScope, b: ExplicitDecisionScope): boolean =>
  a.tenantId === b.tenantId && a.projectId === b.projectId
  && a.orgId === b.orgId && a.regionId === b.regionId;

/** 可信宿主主体：只接受 kind=service、四域逐字匹配固定 scope；operator/缺授权/错域构造期拒。 */
const requireServicePrincipal = (input: unknown, scope: ExplicitDecisionScope): ExplicitDecisionBridgeServicePrincipal => {
  if (!isPlainRecord(input)) throw new PlatformError(EXPLICIT_DECISION_BRIDGE_FORBIDDEN, 'service principal required');
  if (!exactKeys(input, PRINCIPAL_REQUIRED, PRINCIPAL_OPTIONAL)) {
    throw new PlatformError(EXPLICIT_DECISION_BRIDGE_FORBIDDEN, 'service principal keys');
  }
  const record = input as Record<string, unknown>;
  if (record.kind !== 'service') throw new PlatformError(EXPLICIT_DECISION_BRIDGE_FORBIDDEN, 'service principal kind');
  if (typeof record.actorId !== 'string' || !SERVICE_TOKEN.test(record.actorId)) {
    throw new PlatformError(EXPLICIT_DECISION_BRIDGE_FORBIDDEN, 'service principal actorId');
  }
  if (typeof record.orgId !== 'string' || !SERVICE_TOKEN.test(record.orgId) || record.orgId !== scope.orgId) {
    throw new PlatformError(EXPLICIT_DECISION_BRIDGE_FORBIDDEN, 'service principal orgId');
  }
  if (record.region !== undefined && record.regionId !== undefined && record.region !== record.regionId) {
    throw new PlatformError(EXPLICIT_DECISION_BRIDGE_FORBIDDEN, 'service principal region');
  }
  const region = record.region !== undefined ? record.region : record.regionId;
  if (typeof region !== 'string' || !SERVICE_TOKEN.test(region) || region !== scope.regionId) {
    throw new PlatformError(EXPLICIT_DECISION_BRIDGE_FORBIDDEN, 'service principal region');
  }
  if (record.tenantId !== undefined
    && (typeof record.tenantId !== 'string' || !SERVICE_TOKEN.test(record.tenantId) || record.tenantId !== scope.tenantId)) {
    throw new PlatformError(EXPLICIT_DECISION_BRIDGE_FORBIDDEN, 'service principal tenantId');
  }
  return Object.freeze({
    kind: 'service' as const,
    actorId: record.actorId,
    orgId: scope.orgId,
    region: scope.regionId,
    ...(record.tenantId !== undefined ? { tenantId: scope.tenantId } : {}),
  });
};

/** 交付线型别（与信封 channel 同属跨端线契约）：PC 内部事件型别映射为收端线型别，未知型别显式拒。 */
const deliveryEventTypeOf = (value: unknown, outboxEventId: string): string => {
  if (value === EXPLICIT_DECISION_EVENT_RECORDED) return 'RECORDED';
  if (value === EXPLICIT_DECISION_EVENT_RETRACTED) return 'RETRACTED';
  throw new PlatformError(EXPLICIT_DECISION_BRIDGE_INVALID, `bridge.reader.snapshot.eventType:${outboxEventId}`);
};

/** 读取器快照契约：原样返回 store 快照（仅映射线型别，不补字段）；缺形状/号不符/域冲突显式报。 */
const assertSnapshotContract = (
  snapshot: unknown,
  scope: ExplicitDecisionScope,
  outboxEventId: string,
): ExplicitDecisionOutboxSnapshot => {
  if (!isPlainRecord(snapshot) || !isPlainRecord(snapshot.event) || !isPlainRecord(snapshot.record)) {
    throw new PlatformError(EXPLICIT_DECISION_BRIDGE_INVALID, `bridge.reader.snapshot:${outboxEventId}`);
  }
  if (snapshot.event.outboxEventId !== outboxEventId) {
    throw new PlatformError(EXPLICIT_DECISION_BRIDGE_INVALID, `bridge.reader.snapshot.eventId:${outboxEventId}`);
  }
  for (const field of SCOPE_FIELDS) {
    for (const part of [snapshot.event, snapshot.record]) {
      const value = part[field];
      if (value !== undefined && value !== scope[field]) {
        throw new PlatformError(
          EXPLICIT_DECISION_BRIDGE_SCOPE_MISMATCH,
          `bridge.reader.snapshot.domain:${field}:${outboxEventId}`,
        );
      }
    }
  }
  const event = {
    ...snapshot.event,
    eventType: deliveryEventTypeOf(snapshot.event.eventType, outboxEventId),
  };
  const normalized: Record<string, unknown> = { ...snapshot, event };
  if (isPlainRecord(snapshot.retracts)) {
    const retracts = snapshot.retracts;
    if (!isPlainRecord(retracts.parentEvent)) {
      throw new PlatformError(EXPLICIT_DECISION_BRIDGE_INVALID, `bridge.reader.snapshot.retracts:${outboxEventId}`);
    }
    normalized.retracts = {
      ...retracts,
      parentEvent: {
        ...retracts.parentEvent,
        eventType: deliveryEventTypeOf(retracts.parentEvent.eventType, outboxEventId),
      },
    };
  }
  return normalized as unknown as ExplicitDecisionOutboxSnapshot;
};

/** 由受信绑定构造固定连接原件读取器（供可信宿主与测试装配）。 */
export function createExplicitDecisionOriginalReaderFromBinding(deps: unknown): ExplicitDecisionBridgeOriginalReader {
  if (!isPlainRecord(deps)) throw invalid('bridge.reader.deps');
  const binding = requireBinding((deps as { binding?: unknown }).binding);
  const connection = binding.connection;
  const transaction = binding.transaction;
  const store = createExplicitDecisionStore(connection);
  const getOutboxEvent = (scopeInput: unknown, outboxEventIdInput: unknown): unknown => {
    const scope = checkedScope(scopeInput);
    if (!nonEmptyText(outboxEventIdInput)) throw invalid('bridge.reader.outboxEventId');
    const outboxEventId = outboxEventIdInput;
    return transaction(() => {
      const current = connection
        .prepare("SELECT current_setting('app.org_id', true) AS org_id")
        .get() as { org_id?: unknown } | undefined;
      const existing = current?.org_id === null || current?.org_id === undefined
        ? undefined : String(current.org_id);
      if (existing !== undefined && existing.length > 0 && existing !== scope.tenantId) {
        throw new PlatformError(
          EXPLICIT_DECISION_BRIDGE_TENANT_CONTEXT_MISMATCH,
          `explicit decision bridge reader tenant context already ${existing}, refusing tenant ${scope.tenantId}`,
        );
      }
      connection.prepare("SELECT set_config('app.org_id', ?, true)").get(scope.tenantId);
      const snapshot = store.getOutboxEvent(scope, outboxEventId);
      return assertSnapshotContract(snapshot, scope, outboxEventId);
    });
  };
  return Object.freeze({ getOutboxEvent });
}

/** 生产入口：只接受真实 PgPlatformStore 构造期绑定（不绕 PG 绑定）。 */
export function createExplicitDecisionOriginalReader(store: unknown): ExplicitDecisionBridgeOriginalReader {
  const binding = pgRunAuthorizationInsertBinding(store);
  if (binding === undefined) {
    throw new Error('explicit decision original reader requires a real PgPlatformStore instance bound at construction');
  }
  return createExplicitDecisionOriginalReaderFromBinding({
    binding: { connection: binding.connection, transaction: binding.transaction },
  });
}

/** 收端线契约摘要（仅用于确认 K 回执摘要与 PC 信封同源，仅差事件型别线枚举；不替代收端验签）。 */
const deliveryDigestOf = (envelope: ExplicitDecisionDeliveryEnvelope, eventType: string): string => {
  const base: Record<string, unknown> = {
    channel: envelope.channel,
    eventId: envelope.eventId,
    eventType,
    scope: envelope.scope,
    request: envelope.request,
  };
  if (envelope.retract !== undefined) base.retract = envelope.retract;
  base.trusted = envelope.trusted;
  return createHash('sha256').update(JSON.stringify(base)).digest('hex');
};

const createRemote = (
  scope: ExplicitDecisionScope,
  principal: ExplicitDecisionBridgeServicePrincipal,
  receiver: (principal: unknown, request: unknown) => unknown,
): ExplicitDecisionBridgeRemote => {
  const deliver = (envelopeInput: unknown): unknown => {
    if (!isPlainRecord(envelopeInput)) {
      throw new PlatformError(EXPLICIT_DECISION_BRIDGE_INVALID, 'bridge.deliver.envelope');
    }
    const envelope = envelopeInput as unknown as ExplicitDecisionDeliveryEnvelope;
    if (envelope.channel !== EXPLICIT_DECISION_ENVELOPE_CHANNEL) {
      throw new PlatformError(EXPLICIT_DECISION_BRIDGE_INVALID, 'bridge.deliver.channel');
    }
    if (!nonEmptyText(envelope.eventId)) {
      throw new PlatformError(EXPLICIT_DECISION_BRIDGE_INVALID, 'bridge.deliver.eventId');
    }
    const envelopeScope = checkedScope(envelope.scope);
    if (!scopeEqual(envelopeScope, scope)) {
      throw new PlatformError(
        EXPLICIT_DECISION_BRIDGE_SCOPE_MISMATCH,
        `bridge.deliver.scope:${envelope.eventId}`,
      );
    }
    // 仅转发固定四域+事件号；不转发信封 request/trusted，原件由收端自读。
    const result = receiver(principal, { scope: { ...scope }, outboxEventId: envelope.eventId });
    if (isPlainRecord(result) && result.accepted === true && typeof result.contentDigest === 'string') {
      // 线型别枚举不同（PC 事件型别 vs 收端 RECORDED/RETRACTED）导致摘要口径差异：
      // 仅当收端摘要与 PC 信封按同一内容重算逐字一致时，才把摘要映射回 PC 信封口径；
      // 不一致/篡改/原件变更原样返回，由 PC 校验显式拒，绝不掩盖。
      const expected = deliveryDigestOf(envelope, deliveryEventTypeOf(envelope.eventType, envelope.eventId));
      if (result.contentDigest === expected) {
        return { ...result, contentDigest: envelope.contentDigest };
      }
    }
    return result;
  };
  return Object.freeze({ deliver });
};

/** 由受信绑定组合真 dispatcher + 固定连接读取器 + 服务委派远端（供可信宿主与测试装配）。 */
export function createExplicitDecisionBridgeFromBinding(deps: unknown): ExplicitDecisionBridge {
  if (!isPlainRecord(deps)) throw invalid('bridge.deps');
  const record = deps as Record<string, unknown>;
  const binding = requireBinding(record.binding);
  const scope = checkedScope(record.scope);
  const principal = requireServicePrincipal(record.principal, scope);
  const receiver = requireReceiver(record.receiver);
  const originalReader = createExplicitDecisionOriginalReaderFromBinding({ binding });
  const remote = createRemote(scope, principal, receiver);
  const pump = createExplicitDecisionDispatchPumpFromBinding({
    binding: { connection: binding.connection, transaction: binding.transaction },
    scope,
    remote,
    ...(record.clock !== undefined ? { clock: record.clock } : {}),
  });
  return Object.freeze({ pump, originalReader, remote });
}

/** 生产入口：仅真实 PgPlatformStore（构造期已绑定连接/事务）可装配，固定四域/主体/收端。 */
export function createExplicitDecisionBridge(deps: unknown): ExplicitDecisionBridge {
  if (!isPlainRecord(deps)) throw invalid('bridge.deps');
  const record = deps as Record<string, unknown>;
  const binding = pgRunAuthorizationInsertBinding(record.store);
  if (binding === undefined) {
    throw new Error('explicit decision bridge requires a real PgPlatformStore instance bound at construction');
  }
  return createExplicitDecisionBridgeFromBinding({
    binding: { connection: binding.connection, transaction: binding.transaction },
    scope: record.scope,
    principal: record.principal,
    receiver: record.receiver,
    ...(record.clock !== undefined ? { clock: record.clock } : {}),
  });
}
