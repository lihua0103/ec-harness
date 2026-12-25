/** DECOUT1 PC 真实四域短事务投递泵（未接宿主/HTTP，远端由受信组合根注入，本文件不做网络实现）：
 *  - 受信组合根 createExplicitDecisionDispatchPump 只接真实 PgPlatformStore（构造期绑定的连接与事务）、
 *    精确四域、固定 clock 与固定远端；调用面只接事件号或真 listPendingOutbox 有界派送，绝不收
 *    payload/角色/授权/快照声明，不回填任何授权或审计。
 *  - 锁内（同连接短事务）调真实 store.getOutboxEvent 经受控信封工厂构造信封与回执期望；事务结束
 *    后事务外 await 远端（绝不跨 await 持事务/锁）；远端返回后同连接新开短事务重新投影核对信封与
 *    期望逐字未变，真 verifyExplicitDecisionReceipt 匹配后才 acknowledgeOutbox。
 *  - 错回执、改件、远端异常、ACK 失败一律不 ACK 且原样上抛（事务回滚），不吞错、不静默降级；
 *    撤回父事件未确认（store 结构化等待标记）返回 wait 可重试，其余错误原样上抛。 */
import { PlatformError } from '../registry.js';
import type { PgConnection } from '../pg/pg-connection.js';
import { pgRunAuthorizationInsertBinding } from '../pg/pg-platform-store.js';
import {
  checkedScope,
  conflict,
  EXPLICIT_DECISION_EVENT_RECORDED,
  EXPLICIT_DECISION_EVENT_RETRACTED,
  invalid,
  isPlainRecord,
  nonEmptyText,
  type ExplicitDecisionOutboxEventType,
  type ExplicitDecisionScope,
} from './explicit-decision-codec.js';
import {
  createExplicitDecisionStore,
  EXPLICIT_DECISION_PARENT_WAIT_MARKER,
  type ExplicitDecisionOutboxSnapshot,
  type ExplicitDecisionStore,
} from './explicit-decision-store.js';
import {
  createExplicitDecisionEnvelopeProjector,
  EXPLICIT_DECISION_WAIT_PARENT_NOT_DELIVERED,
  verifyExplicitDecisionReceipt,
  type ExplicitDecisionDeliveryEnvelope,
  type ExplicitDecisionEnvelopeProjection,
  type ExplicitDecisionEnvelopeReady,
  type ExplicitDecisionEnvelopeWait,
} from './explicit-decision-envelope.js';

/** 与生产撤回桥同码同语义：事务内租户上下文已被设成别的租户即显式拒绝。 */
const TENANT_CONTEXT_MISMATCH = 'EXPLICIT_DECISION_TENANT_CONTEXT_MISMATCH';
/** listPendingOutbox 有界派送单次上限。 */
const DISPATCH_LIMIT_MAX = 100;
/** 有界待办读取（固定连接同四域短事务内，SQL 参数化四域 + LIMIT）：
 *  - 排序 created_at ASC → recorded 优先（同刻父先于子）→ 唯一事件号 ASC；
 *  - 待父 DELIVERED 的撤回不占 LIMIT 槽（父已 DELIVERED 才入选）；
 *  - 缺父/缺撤回引用的撤回仍入选（交由 getOutboxEvent 显式冲突上抛，不静默过滤），四域谓词不跨域。 */
const PENDING_IDS_SQL = `SELECT e.outbox_event_id AS outbox_event_id
FROM explicit_decision_outbox e
LEFT JOIN explicit_decisions r ON r.tenant_id=e.tenant_id AND r.project_id=e.project_id AND r.org_id=e.org_id
  AND r.region_id=e.region_id AND r.evidence_id=e.evidence_id AND r.state='RETRACTED'
LEFT JOIN explicit_decision_outbox p ON p.tenant_id=e.tenant_id AND p.project_id=e.project_id
  AND p.org_id=e.org_id AND p.region_id=e.region_id AND p.evidence_id=r.retracts_evidence_id
  AND p.event_type='${EXPLICIT_DECISION_EVENT_RECORDED}'
WHERE e.tenant_id=? AND e.project_id=? AND e.org_id=? AND e.region_id=? AND e.state='PENDING'
  AND (e.event_type='${EXPLICIT_DECISION_EVENT_RECORDED}'
    OR (e.event_type='${EXPLICIT_DECISION_EVENT_RETRACTED}'
      AND (r.retracts_evidence_id IS NULL OR p.outbox_event_id IS NULL OR p.state='DELIVERED')))
ORDER BY e.created_at ASC,
  CASE WHEN e.event_type='${EXPLICIT_DECISION_EVENT_RECORDED}' THEN 0 ELSE 1 END ASC,
  e.outbox_event_id ASC
LIMIT ?`;

/** 远端投递端口：只收受控信封，返回上游回执（结构由 verifyExplicitDecisionReceipt 封闭核对）。 */
export interface ExplicitDecisionDispatchRemote {
  deliver(envelope: ExplicitDecisionDeliveryEnvelope): unknown;
}

export type ExplicitDecisionDispatchOutcome =
  | {
    kind: 'acknowledged';
    outboxEventId: string;
    evidenceId: string;
    eventType: ExplicitDecisionOutboxEventType;
    duplicate: boolean;
  }
  | {
    kind: 'already-delivered';
    outboxEventId: string;
    evidenceId: string;
    eventType: ExplicitDecisionOutboxEventType;
  }
  | {
    kind: 'wait';
    outboxEventId: string;
    reason: typeof EXPLICIT_DECISION_WAIT_PARENT_NOT_DELIVERED;
    parentEvidenceId?: string;
  };

export interface ExplicitDecisionDispatchBatchResult {
  readonly outcomes: readonly ExplicitDecisionDispatchOutcome[];
}

export interface ExplicitDecisionDispatchPump {
  dispatchEvent(outboxEventId: unknown): Promise<ExplicitDecisionDispatchOutcome>;
  dispatchPending(limit?: unknown): Promise<ExplicitDecisionDispatchBatchResult>;
}

/** 受信绑定：真实构造期捕获的连接与事务函数（外部不可换）。 */
export interface ExplicitDecisionDispatchBinding {
  readonly connection: PgConnection;
  readonly transaction: <T>(action: () => T) => T;
}

interface LockedProjection {
  readonly projection: ExplicitDecisionEnvelopeProjection;
  readonly snapshot: ExplicitDecisionOutboxSnapshot | undefined;
}

const requireBinding = (input: unknown): ExplicitDecisionDispatchBinding => {
  if (!isPlainRecord(input)) throw invalid('dispatch.binding');
  const connection = (input as { connection?: unknown }).connection;
  const transaction = (input as { transaction?: unknown }).transaction;
  if (connection === null || typeof connection !== 'object') throw invalid('dispatch.binding.connection');
  if (typeof (connection as { prepare?: unknown }).prepare !== 'function') throw invalid('dispatch.binding.connection');
  if (typeof transaction !== 'function') throw invalid('dispatch.binding.transaction');
  return {
    connection: connection as PgConnection,
    transaction: transaction as <T>(action: () => T) => T,
  };
};

/** 构造期一次性捕获远端投递函数与目标对象（事后替换端口字段不改变本泵路径）。 */
const requireRemote = (input: unknown): ((envelope: ExplicitDecisionDeliveryEnvelope) => unknown) => {
  if (!isPlainRecord(input)) throw invalid('dispatch.remote');
  const deliver = (input as { deliver?: unknown }).deliver;
  if (typeof deliver !== 'function') throw invalid('dispatch.remote.deliver');
  const target = input as { deliver: (envelope: ExplicitDecisionDeliveryEnvelope) => unknown };
  const fn = deliver as (envelope: ExplicitDecisionDeliveryEnvelope) => unknown;
  return (envelope) => fn.call(target, envelope);
};

/** 构造期固定时钟（缺省取当前时刻）；每次 ACK 取值必须是非空字符串，否则显式拒。 */
const requireClock = (input: unknown): (() => string) => {
  if (input === undefined) return () => new Date().toISOString();
  if (typeof input !== 'function') throw invalid('dispatch.clock');
  const fn = input as () => unknown;
  return () => {
    const value = fn();
    if (typeof value !== 'string' || value.trim() === '') throw invalid('dispatch.clock.value');
    return value;
  };
};

const waitOutcomeOf = (
  wait: ExplicitDecisionEnvelopeWait,
): ExplicitDecisionDispatchOutcome => ({
  kind: 'wait',
  outboxEventId: wait.outboxEventId,
  reason: wait.reason,
  ...(wait.parentEvidenceId !== undefined ? { parentEvidenceId: wait.parentEvidenceId } : {}),
});

const scopeEqual = (a: ExplicitDecisionScope, b: ExplicitDecisionScope): boolean =>
  a.tenantId === b.tenantId && a.projectId === b.projectId
  && a.orgId === b.orgId && a.regionId === b.regionId;

/** 远端 await 返回后本地重验：信封与回执期望须与投递前逐字一致，任何变更显式冲突不 ACK。 */
const assertEnvelopeUnchanged = (
  first: ExplicitDecisionEnvelopeReady,
  second: ExplicitDecisionEnvelopeReady,
  outboxEventId: string,
): void => {
  const a = first.envelope;
  const b = second.envelope;
  if (a.channel !== b.channel || a.eventId !== b.eventId || a.eventType !== b.eventType
    || a.contentDigest !== b.contentDigest || a.trusted.roleId !== b.trusted.roleId
    || !scopeEqual(a.scope, b.scope)
    || JSON.stringify(a.retract ?? null) !== JSON.stringify(b.retract ?? null)) {
    throw conflict(`投递期间出站信封已变更：${outboxEventId}`);
  }
  const ea = first.expectation;
  const eb = second.expectation;
  if (ea.eventId !== eb.eventId || ea.eventType !== eb.eventType || ea.evidenceId !== eb.evidenceId
    || ea.idempotencyKey !== eb.idempotencyKey || ea.roleId !== eb.roleId
    || ea.contentDigest !== eb.contentDigest || ea.targetEvidenceId !== eb.targetEvidenceId
    || !scopeEqual(ea.scope, eb.scope)) {
    throw conflict(`投递期间回执期望已变更：${outboxEventId}`);
  }
};

/** 由受信绑定装配投递泵（供真实组合根与受信装配/测试使用）：绑定、四域、clock、远端均在构造期固定。 */
export function createExplicitDecisionDispatchPumpFromBinding(deps: unknown): ExplicitDecisionDispatchPump {
  if (!isPlainRecord(deps)) throw invalid('dispatch.deps');
  const record = deps as Record<string, unknown>;
  const binding = requireBinding(record.binding);
  const scope = checkedScope(record.scope);
  const deliver = requireRemote(record.remote);
  const clock = requireClock(record.clock);
  const connection = binding.connection;
  const transaction = binding.transaction;
  const store: ExplicitDecisionStore = createExplicitDecisionStore(connection);
  let captured: ExplicitDecisionOutboxSnapshot | undefined;
  const port = Object.freeze({
    getOutboxEvent: (scopeIn: ExplicitDecisionScope, outboxEventId: string): ExplicitDecisionOutboxSnapshot => {
      const snapshot = store.getOutboxEvent(scopeIn, outboxEventId);
      captured = snapshot;
      return snapshot;
    },
  });
  const projector = createExplicitDecisionEnvelopeProjector(port);

  /** 同连接短事务：核既有 app.org_id（异租户拒绝）后参数化 set_config 占住本事务租户上下文。 */
  const runInScopeTransaction = <T>(action: () => T): T => transaction(() => {
    const current = connection
      .prepare("SELECT current_setting('app.org_id', true) AS org_id")
      .get() as { org_id?: unknown } | undefined;
    const existing = current?.org_id === null || current?.org_id === undefined
      ? undefined : String(current.org_id);
    if (existing !== undefined && existing.length > 0 && existing !== scope.tenantId) {
      throw new PlatformError(
        TENANT_CONTEXT_MISMATCH,
        `explicit decision dispatch tenant context already ${existing}, refusing dispatch tenant ${scope.tenantId}`,
      );
    }
    connection.prepare("SELECT set_config('app.org_id', ?, true)").get(scope.tenantId);
    return action();
  });

  /** 锁内投影：只经真实 store.getOutboxEvent（受控信封工厂端口）读快照并构造信封/期望。 */
  const projectLocked = (outboxEventId: string): LockedProjection => {
    captured = undefined;
    const projection = projector.project(scope, outboxEventId);
    const snapshot: ExplicitDecisionOutboxSnapshot | undefined = captured;
    return { projection, snapshot };
  };

  const dispatchEvent = async (outboxEventIdInput: unknown): Promise<ExplicitDecisionDispatchOutcome> => {
    if (!nonEmptyText(outboxEventIdInput)) throw invalid('dispatch.outboxEventId');
    const outboxEventId = outboxEventIdInput;
    const first = runInScopeTransaction(() => projectLocked(outboxEventId));
    if (first.projection.kind === 'wait') return waitOutcomeOf(first.projection);
    const firstReady = first.projection;
    const firstSnapshot = first.snapshot;
    if (firstSnapshot === undefined) throw conflict(`出站事件快照缺失：${outboxEventId}`);
    if (firstSnapshot.event.outboxEventId !== outboxEventId) {
      throw conflict(`出站事件号不一致：${outboxEventId}`);
    }
    if (firstSnapshot.event.state === 'DELIVERED') {
      return {
        kind: 'already-delivered',
        outboxEventId,
        evidenceId: firstReady.expectation.evidenceId,
        eventType: firstReady.expectation.eventType,
      };
    }
    // 事务与锁已释放，才跨 await 调远端；异常原样上抛（不吞、不 ACK）。
    const receipt = await deliver(firstReady.envelope);
    return runInScopeTransaction(() => {
      const second = projectLocked(outboxEventId);
      if (second.projection.kind === 'wait') return waitOutcomeOf(second.projection);
      const secondReady = second.projection;
      assertEnvelopeUnchanged(firstReady, secondReady, outboxEventId);
      // 先真核对回执（错回执抛错即回滚，不 ACK）；再按当前受信时点 ACK。
      const verified = verifyExplicitDecisionReceipt(receipt, secondReady.expectation);
      if (verified.eventId !== outboxEventId || verified.evidenceId !== secondReady.expectation.evidenceId
        || verified.contentDigest !== secondReady.envelope.contentDigest) {
        throw conflict(`回执核验结果不一致：${outboxEventId}`);
      }
      const acknowledged = store.acknowledgeOutbox(scope, outboxEventId, clock());
      if (acknowledged.event.outboxEventId !== outboxEventId || acknowledged.event.state !== 'DELIVERED') {
        throw conflict(`确认后出站事件异常：${outboxEventId}`);
      }
      return {
        kind: 'acknowledged',
        outboxEventId,
        evidenceId: acknowledged.event.evidenceId,
        eventType: acknowledged.event.eventType,
        duplicate: acknowledged.duplicate,
      };
    });
  };

  /** 有界待办 ID：固定连接同四域短事务内 SQL 读取，参数化 LIMIT，不落到全量 listPendingOutbox。 */
  const pendingOutboxIds = (limit: number): string[] => {
    const rows = connection.prepare(PENDING_IDS_SQL).all(
      scope.tenantId, scope.projectId, scope.orgId, scope.regionId, limit,
    ) as unknown;
    if (!Array.isArray(rows)) throw conflict('派送待办列表形状异常');
    return rows.map((row) => {
      if (!isPlainRecord(row)) throw conflict('派送待办行形状异常');
      const outboxEventId = row.outbox_event_id;
      if (!nonEmptyText(outboxEventId)) throw conflict('派送待办事件号缺失');
      return outboxEventId;
    });
  };

  const dispatchPending = async (limitInput: unknown = 1): Promise<ExplicitDecisionDispatchBatchResult> => {
    const limit = limitInput;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > DISPATCH_LIMIT_MAX) {
      throw invalid('dispatch.limit');
    }
    const pendingIds = runInScopeTransaction(() => pendingOutboxIds(limit));
    const outcomes: ExplicitDecisionDispatchOutcome[] = [];
    for (const outboxEventId of pendingIds) {
      outcomes.push(await dispatchEvent(outboxEventId));
    }
    return { outcomes };
  };

  return Object.freeze({ dispatchEvent, dispatchPending });
}

/** 受信组合根：仅真实 PgPlatformStore（构造期已绑定连接/事务）可装配，固定连接/事务/四域/clock/远端。 */
export function createExplicitDecisionDispatchPump(deps: unknown): ExplicitDecisionDispatchPump {
  if (!isPlainRecord(deps)) throw invalid('dispatch.deps');
  const record = deps as Record<string, unknown>;
  const binding = pgRunAuthorizationInsertBinding(record.store);
  if (binding === undefined) {
    throw new Error('explicit decision dispatch pump requires a real PgPlatformStore instance bound at construction');
  }
  return createExplicitDecisionDispatchPumpFromBinding({
    binding: { connection: binding.connection, transaction: binding.transaction },
    scope: record.scope,
    remote: record.remote,
    ...(record.clock !== undefined ? { clock: record.clock } : {}),
  });
}

export { EXPLICIT_DECISION_PARENT_WAIT_MARKER };
