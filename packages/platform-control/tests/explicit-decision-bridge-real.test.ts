/** DECREAL2 真类无库动态测试：registerHooks 把 pg-connection 精确换成内存后端，
 *  构造真实 PgPlatformStore + 真 createExplicitDecisionBridge 生产工厂 + 真泵/真读取器/真 store；
 *  只替底层连接与外部 PK 收端边界，验证独立原件重建→事务外发→短事务复核才 ACK、
 *  换连接不受污染、无事务拒、异域零 ACK、投递期原件变化零 ACK 与真实正例。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as nodeModule from 'node:module';

type Row = Record<string, unknown>;
interface Scope { tenantId: string; projectId: string; orgId: string; regionId: string }

const MOCK_PG_CONNECTION_SOURCE = `
export let backendFactory = null;
export function __setMockBackendFactory(factory) { backendFactory = factory; }
export class PgConnection {
  constructor(connectionString, options) {
    if (typeof backendFactory !== 'function') throw new Error('DECREAL2 mock backend not configured');
    this.__backend = backendFactory(connectionString, options);
    this.transactionDepth = 0;
  }
  get migratedControlSchema() { return false; }
  prepare(sql) { return this.__backend.prepare(sql); }
  exec(sql) { if (typeof this.__backend.exec === 'function') this.__backend.exec(sql); }
  transaction(action) {
    this.transactionDepth += 1;
    try { return this.__backend.transaction(action); }
    finally { this.transactionDepth -= 1; }
  }
  close() {}
}
`;
const MOCK_PG_CONNECTION_URL = `data:text/javascript,${encodeURIComponent(MOCK_PG_CONNECTION_SOURCE)}`;
const registerHooks = (nodeModule as unknown as {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (specifier: string, context: unknown) => unknown,
    ) => unknown;
    load: (url: string, context: unknown, nextLoad: (url: string, context: unknown) => unknown) => unknown;
  }) => { deregister?: () => void };
}).registerHooks;
let mockHits = 0;
const pgConnectionHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './pg-connection.js' || specifier.endsWith('/pg-connection.js')
      || specifier === './pg-connection.ts' || specifier.endsWith('/pg-connection.ts')) {
      mockHits += 1;
      return { url: MOCK_PG_CONNECTION_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MOCK_PG_CONNECTION_URL) {
      return { format: 'module', source: MOCK_PG_CONNECTION_SOURCE, shortCircuit: true };
    }
    if (/pg-connection-worker\.mjs$/.test(url)) {
      throw new Error(`DECREAL2 blocked real pg worker load: ${url}`);
    }
    return nextLoad(url, context);
  },
});

const { createExplicitDecisionBridge } = await import('../src/delivery/explicit-decision-bridge.js');
const { createExplicitDecisionStore } = await import('../src/delivery/explicit-decision-store.js');
const { pgRunAuthorizationInsertBinding, PgPlatformStore } = await import('../src/pg/pg-platform-store.js');
const {
  EXPLICIT_DECISION_CONFLICT,
  EXPLICIT_DECISION_EVENT_RECORDED,
  EXPLICIT_DECISION_NOT_FOUND,
} = await import('../src/delivery/explicit-decision-codec.js');
const { EXPLICIT_DECISION_ENVELOPE_CHANNEL } = await import('../src/delivery/explicit-decision-envelope.js');

assert.equal(mockHits >= 1, true, 'pg-connection 桩解析必须已命中');
if (typeof pgConnectionHook?.deregister !== 'function') {
  throw new Error('DECREAL2 registerHooks deregister unavailable');
}
pgConnectionHook.deregister();

const SCOPE: Scope = { tenantId: 'tenant-1', projectId: 'project-1', orgId: 'org-1', regionId: 'region-1' };
const OTHER_SCOPE: Scope = { ...SCOPE, regionId: 'region-2' };
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const APPEND_NOW = '2026-01-01T00:00:00.000Z';
const ACK_NOW = '2026-01-01T01:00:00.000Z';
const PRINCIPAL = { kind: 'service', actorId: 'svc-decision-bridge', orgId: 'org-1', region: 'region-1' };

/** 只模拟显式决策两张表与租户上下文/事务回滚；其余构造期查询走安全占位，绝不触网或发 PG 命令。 */
class MockBackend {
  decisions: Row[] = [];
  outbox: Row[] = [];
  orgId: string | null = null;

  prepare(sql: string) {
    const compact = sql.replace(/\s+/g, ' ').trim();
    const self = this;
    return {
      get(...params: unknown[]): unknown { return self.getRow(compact, params); },
      all(...params: unknown[]): unknown { return self.allRows(compact, params); },
      run(...params: unknown[]): unknown { return self.runRow(compact, params); },
    };
  }

  exec(): void { /* 构造期 DDL/种子：内存桩吞掉 */ }

  transaction<T>(action: () => T): T {
    const snapshot = {
      decisions: this.decisions.map((row) => ({ ...row })),
      outbox: this.outbox.map((row) => ({ ...row })),
      orgId: this.orgId,
    };
    try {
      return action();
    } catch (error) {
      this.decisions = snapshot.decisions;
      this.outbox = snapshot.outbox;
      throw error;
    } finally {
      this.orgId = snapshot.orgId;
    }
  }

  private getRow(compact: string, params: unknown[]): unknown {
    if (compact.startsWith('INSERT INTO ') || compact.startsWith('UPDATE ')) return this.runRow(compact, params);
    if (compact === "SELECT current_setting('app.org_id', true) AS org_id") return { org_id: this.orgId };
    if (compact.startsWith("SELECT set_config('app.org_id', ?, true)")) {
      this.orgId = String(params[0]);
      return {};
    }
    if (compact.includes('FROM explicit_decisions')) return this.selectRows(this.decisions, compact, params)[0];
    if (compact.includes('FROM explicit_decision_outbox')) return this.selectRows(this.outbox, compact, params)[0];
    return new Proxy({}, {
      get: (_target, prop) => (typeof prop === 'string' ? '{}' : undefined),
    }) as Row;
  }

  private allRows(compact: string, params: unknown[]): unknown[] {
    if (compact.includes('FROM explicit_decisions')) {
      return this.selectRows(this.decisions, compact, params).map((row) => ({ ...row }));
    }
    if (compact.includes('FROM explicit_decision_outbox')) {
      return this.selectRows(this.outbox, compact, params).map((row) => ({ ...row }));
    }
    return [];
  }

  private runRow(compact: string, params: unknown[]): unknown {
    if (compact.startsWith('INSERT INTO ')) return this.insertRow(compact, params);
    if (compact.startsWith("UPDATE explicit_decision_outbox SET state='DELIVERED', delivered_at=? WHERE ")) {
      return this.updateOutbox(compact, params);
    }
    return { changes: 1 };
  }

  private selectRows(rows: Row[], compact: string, params: unknown[]): Row[] {
    let body = compact;
    if (body.endsWith(' FOR UPDATE')) body = body.slice(0, -' FOR UPDATE'.length);
    const orderIndex = body.indexOf(' ORDER BY ');
    if (orderIndex >= 0) body = body.slice(0, orderIndex);
    const match = /^SELECT (.+?) FROM (\w+)(?: WHERE (.+))?$/.exec(body);
    if (match === null) throw new Error(`unsupported select: ${compact}`);
    const where = match[3];
    if (where === undefined) return rows.map((row) => ({ ...row }));
    let paramIndex = 0;
    const predicates = where.split(' AND ').map((part) => {
      const condition = part.trim();
      if (condition.endsWith('=?')) {
        const column = condition.slice(0, -2).trim();
        const value = params[paramIndex];
        paramIndex += 1;
        return (row: Row) => row[column] === value;
      }
      const literal = /^(\w+)='([^']*)'$/.exec(condition);
      if (literal !== null) {
        const column = literal[1] as string;
        const value = literal[2] as string;
        return (row: Row) => row[column] === value;
      }
      throw new Error(`unsupported where: ${condition}`);
    });
    return rows.filter((row) => predicates.every((predicate) => predicate(row))).map((row) => ({ ...row }));
  }

  private insertRow(compact: string, params: unknown[]): unknown {
    const match = /^INSERT INTO (\w+)\(([^)]+)\) VALUES\(/.exec(compact);
    if (match === null) throw new Error(`unsupported insert: ${compact}`);
    const table = match[1] as string;
    const columns = (match[2] as string).split(',').map((column) => column.trim());
    const row: Row = {};
    columns.forEach((column, index) => { row[column] = params[index]; });
    const sameDomain = (item: Row): boolean => item.tenant_id === row.tenant_id
      && item.project_id === row.project_id && item.org_id === row.org_id && item.region_id === row.region_id;
    if (table === 'explicit_decisions') {
      const conflict = this.decisions.some((item) => item.evidence_id === row.evidence_id)
        || this.decisions.some((item) => sameDomain(item) && item.idempotency_key === row.idempotency_key)
        || (row.retracts_evidence_id !== null && row.retracts_evidence_id !== undefined
          && this.decisions.some((item) => sameDomain(item) && item.retracts_evidence_id === row.retracts_evidence_id));
      if (conflict) {
        if (compact.includes('ON CONFLICT DO NOTHING RETURNING')) return undefined;
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      }
      this.decisions.push(row);
    } else if (table === 'explicit_decision_outbox') {
      if (!this.decisions.some((item) => sameDomain(item) && item.evidence_id === row.evidence_id)) {
        throw Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' });
      }
      const conflict = this.outbox.some((item) => sameDomain(item) && item.outbox_event_id === row.outbox_event_id)
        || this.outbox.some((item) => sameDomain(item) && item.evidence_id === row.evidence_id
          && item.event_type === row.event_type)
        || this.outbox.some((item) => sameDomain(item) && item.idempotency_key === row.idempotency_key
          && item.event_type === row.event_type);
      if (conflict) {
        if (compact.includes('ON CONFLICT DO NOTHING RETURNING')) return undefined;
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      }
      this.outbox.push(row);
    } else {
      throw new Error(`unknown table: ${table}`);
    }
    const returning = / RETURNING (\w+)$/.exec(compact);
    if (returning === null) return { changes: 1 };
    return { [returning[1] as string]: row[returning[1] as string] };
  }

  private updateOutbox(compact: string, params: unknown[]): unknown {
    const deliveredAt = params[0];
    const [tenantId, projectId, org, regionId, outboxEventId] = params.slice(1);
    const hit = this.outbox.find((row) => row.tenant_id === tenantId && row.project_id === projectId
      && row.org_id === org && row.region_id === regionId && row.outbox_event_id === outboxEventId
      && row.state === 'PENDING');
    if (hit === undefined) return { changes: 0 };
    hit.state = 'DELIVERED';
    hit.delivered_at = deliveredAt;
    return { changes: 1 };
  }
}

let activeBackend: MockBackend;
const stubModule = (await import(MOCK_PG_CONNECTION_URL)) as unknown as {
  __setMockBackendFactory: (factory: () => MockBackend) => void;
};
stubModule.__setMockBackendFactory(() => activeBackend);

type RealConnection = NonNullable<ReturnType<typeof pgRunAuthorizationInsertBinding>>['connection'];

const appendInput = (idempotencyKey: string) => ({
  schemaVersion: 'decision-evidence/v1',
  idempotencyKey,
  runId: 'run-1',
  projectId: 'project-1',
  scenarioId: 'scene-1',
  target: { objectType: 'field', businessObjectId: 'bo-1', version: 'v1.0.0', revision: 2, sha256: SHA_A },
  knowledgeRef: { entryId: 'kn-1', revision: 2, contentDigest: SHA_B, scope: 'project' },
  decision: 'ADOPTED',
  reasonCode: 'APPLICABLE',
  rationale: '依据当前项目知识采纳该制品',
  nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
  usageEvents: [{ kind: 'RETRIEVED', eventId: 'usage-1', runId: 'run-1' }],
});

const setup = () => {
  activeBackend = new MockBackend();
  const store = new PgPlatformStore('postgres://stub.invalid:5432/decreal2') as unknown as Record<string, unknown>;
  const binding = pgRunAuthorizationInsertBinding(store);
  if (binding === undefined) throw new Error('real PgPlatformStore binding missing');
  return { backend: activeBackend, store, connection: binding.connection };
};

const seedRecorded = (
  backend: MockBackend,
  connection: RealConnection,
  scope: Scope = SCOPE,
  idempotencyKey = 'idem-1',
) => {
  const store = createExplicitDecisionStore(connection);
  return connection.transaction(() => store.appendServerDecision(scope, appendInput(idempotencyKey), {
    actorId: 'actor-1', roleId: 'clinician', now: APPEND_NOW,
  }));
};

const outboxIdOf = (backend: MockBackend, eventType: string, evidenceId: string): string => {
  const row = backend.outbox.find((item) => item.event_type === eventType && item.evidence_id === evidenceId);
  if (row === undefined) throw new Error(`missing outbox ${eventType}`);
  return String(row.outbox_event_id);
};

const outboxRow = (backend: MockBackend, outboxEventId: string): Row => {
  const row = backend.outbox.find((item) => item.outbox_event_id === outboxEventId);
  if (row === undefined) throw new Error(`missing outbox row ${outboxEventId}`);
  return row;
};

/** 外部 PK 收端边界替身：只读真桥原件读取器独立重建并返回 K 口径 ACK，不写库、不伪造 PC 摘要。 */
const receiptOf = (scope: Scope, outboxEventId: string, snapshot: { event: Row; record: Row }): Row => {
  const record = snapshot.record;
  const request: Row = {
    schemaVersion: record.schemaVersion,
    evidenceId: record.evidenceId,
    idempotencyKey: record.idempotencyKey,
    runId: record.runId,
    projectId: record.projectId,
    scenarioId: record.scenarioId,
    target: record.target,
    knowledgeRef: record.knowledgeRef,
    decision: record.decision,
    reasonCode: record.reasonCode,
    rationale: record.rationale,
    nextRoundCheck: record.nextRoundCheck,
    usageEvents: record.usageEvents,
    ...(record.correctionId !== undefined ? { correctionId: record.correctionId } : {}),
    observedAt: record.observedAt,
    sourceEventId: record.sourceEventId,
    state: record.state,
  };
  const base: Row = {
    channel: EXPLICIT_DECISION_ENVELOPE_CHANNEL,
    eventId: outboxEventId,
    eventType: 'RECORDED',
    scope,
    request,
    trusted: { roleId: record.roleId },
  };
  const contentDigest = createHash('sha256').update(JSON.stringify(base)).digest('hex');
  return {
    accepted: true,
    eventId: outboxEventId,
    idempotencyKey: record.idempotencyKey,
    evidenceId: record.evidenceId,
    contentDigest,
    roleId: record.roleId,
    scope: { ...scope },
  };
};

interface ReceiverOptions {
  afterAck?: () => void;
}

const createChain = (store: Record<string, unknown>, connection: RealConnection, options: ReceiverOptions = {}) => {
  const calls: Array<{ principal: unknown; request: unknown; depth: number }> = [];
  let receiver: { receive(principal: unknown, request: unknown): unknown } | undefined;
  const port = {
    receive(principal: unknown, request: unknown): unknown {
      if (receiver === undefined) throw new Error('receiver not ready');
      return receiver.receive(principal, request);
    },
  };
  const bridge = createExplicitDecisionBridge({
    store,
    scope: SCOPE,
    principal: PRINCIPAL,
    receiver: port,
    clock: () => ACK_NOW,
  });
  receiver = {
    receive(principal: unknown, request: unknown): unknown {
      const depth = (connection as unknown as { transactionDepth?: number }).transactionDepth ?? -1;
      calls.push({ principal, request, depth });
      const req = request as { scope: Scope; outboxEventId: string };
      const snapshot = bridge.originalReader.getOutboxEvent(req.scope, req.outboxEventId) as {
        event: Row; record: Row;
      };
      const ack = receiptOf(req.scope, req.outboxEventId, snapshot);
      options.afterAck?.();
      return ack;
    },
  };
  return { bridge, calls };
};

const rejectionOf = async (action: () => Promise<unknown>): Promise<unknown> => {
  try {
    await action();
  } catch (error) {
    return error;
  }
  return undefined;
};

const codeOf = (err: unknown): string | undefined => (
  err !== null && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined
);

test('真工厂正例：真 PgPlatformStore+真桥，独立重建→事务外发→短事务复核后 ACK', async () => {
  const { backend, store, connection } = setup();
  const seeded = seedRecorded(backend, connection, SCOPE, 'idem-real-ok');
  const outboxId = outboxIdOf(backend, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { bridge, calls } = createChain(store, connection);
  const outcome = await bridge.pump.dispatchEvent(outboxId);
  assert.deepEqual(outcome, {
    kind: 'acknowledged',
    outboxEventId: outboxId,
    evidenceId: seeded.record.evidenceId,
    eventType: EXPLICIT_DECISION_EVENT_RECORDED,
    duplicate: false,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.depth, 0);
  assert.equal((calls[0]?.principal as Row).kind, 'service');
  assert.deepEqual(Object.keys(calls[0]?.request as Row).sort(), ['outboxEventId', 'scope']);
  assert.equal((calls[0]?.request as Row).outboxEventId, outboxId);
  const row = outboxRow(backend, outboxId);
  assert.equal(row.state, 'DELIVERED');
  assert.equal(row.delivered_at, ACK_NOW);
  assert.equal(backend.orgId, null);
});

test('事务租户上下文：成功提交/异常回滚均还原 orgId，成功数据保留且不继承上次租户', () => {
  const { backend, connection } = setup();
  const decisionStore = createExplicitDecisionStore(connection);
  connection.transaction(() => {
    connection.prepare("SELECT set_config('app.org_id', ?, true)").get('tenant-1');
    decisionStore.appendServerDecision(SCOPE, appendInput('idem-tx-success'), {
      actorId: 'actor-1', roleId: 'clinician', now: APPEND_NOW,
    });
    assert.equal(backend.orgId, 'tenant-1');
  });
  assert.equal(backend.orgId, null);
  assert.equal(backend.decisions.length, 1);
  assert.equal(backend.outbox.length, 1);
  assert.throws(() => connection.transaction(() => {
    connection.prepare("SELECT set_config('app.org_id', ?, true)").get('tenant-1');
    decisionStore.appendServerDecision(SCOPE, appendInput('idem-tx-fail'), {
      actorId: 'actor-1', roleId: 'clinician', now: APPEND_NOW,
    });
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(backend.orgId, null);
  assert.equal(backend.decisions.length, 1);
  assert.equal(backend.outbox.length, 1);
  connection.transaction(() => {
    const current = connection
      .prepare("SELECT current_setting('app.org_id', true) AS org_id")
      .get() as { org_id?: unknown } | undefined;
    assert.equal(current?.org_id ?? null, null);
    connection.prepare("SELECT set_config('app.org_id', ?, true)").get('tenant-2');
    assert.equal(backend.orgId, 'tenant-2');
  });
  assert.equal(backend.orgId, null);
});

test('无事务拒：直连 store 读事件/ACK 不在事务内显式拒绝，出站保持 PENDING', () => {
  const { backend, connection } = setup();
  const seeded = seedRecorded(backend, connection, SCOPE, 'idem-no-tx');
  const outboxId = outboxIdOf(backend, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const decisionStore = createExplicitDecisionStore(connection);
  assert.throws(() => decisionStore.getOutboxEvent(SCOPE, outboxId), Error);
  assert.throws(() => decisionStore.acknowledgeOutbox(SCOPE, outboxId, ACK_NOW), Error);
  const row = outboxRow(backend, outboxId);
  assert.equal(row.state, 'PENDING');
  assert.equal(row.delivered_at, null);
});

test('换连接不受污染：事后替换 store.connection/transaction 仍走构造绑定连接', async () => {
  const { backend, store, connection } = setup();
  const seeded = seedRecorded(backend, connection, SCOPE, 'idem-swap');
  const outboxId = outboxIdOf(backend, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { bridge, calls } = createChain(store, connection);
  store.connection = {
    prepare() { throw new Error('poisoned connection used'); },
    transaction() { throw new Error('poisoned transaction used'); },
  };
  store.transaction = () => { throw new Error('poisoned transaction used'); };
  const outcome = await bridge.pump.dispatchEvent(outboxId);
  assert.equal(outcome.kind, 'acknowledged');
  assert.equal(calls.length, 1);
  const row = outboxRow(backend, outboxId);
  assert.equal(row.state, 'DELIVERED');
  assert.equal(row.delivered_at, ACK_NOW);
});

test('异域零 ACK：异域事件 notFound 不调收端、出站保持 PENDING', async () => {
  const { backend, store, connection } = setup();
  const other = seedRecorded(backend, connection, OTHER_SCOPE, 'idem-other-domain');
  const otherId = outboxIdOf(backend, EXPLICIT_DECISION_EVENT_RECORDED, other.record.evidenceId);
  const { bridge, calls } = createChain(store, connection);
  const caught = await rejectionOf(() => bridge.pump.dispatchEvent(otherId));
  assert.equal(codeOf(caught), EXPLICIT_DECISION_NOT_FOUND);
  assert.equal(calls.length, 0);
  const row = outboxRow(backend, otherId);
  assert.equal(row.state, 'PENDING');
  assert.equal(row.delivered_at, null);
});

test('原件变化零 ACK：投递期改件→重投影冲突，出站保持 PENDING', async () => {
  const { backend, store, connection } = setup();
  const seeded = seedRecorded(backend, connection, SCOPE, 'idem-changed');
  const outboxId = outboxIdOf(backend, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { bridge, calls } = createChain(store, connection, {
    afterAck: () => {
      const outbox = outboxRow(backend, outboxId);
      const payload = JSON.parse(String(outbox.payload)) as Row;
      payload.rationale = '被并发篡改';
      outbox.payload = JSON.stringify(payload);
      for (const row of backend.decisions) {
        for (const key of Object.keys(row)) {
          if (row[key] === '依据当前项目知识采纳该制品') row[key] = '被并发篡改';
        }
      }
    },
  });
  const caught = await rejectionOf(() => bridge.pump.dispatchEvent(outboxId));
  assert.equal(codeOf(caught), EXPLICIT_DECISION_CONFLICT);
  assert.equal(calls.length, 1);
  const row = outboxRow(backend, outboxId);
  assert.equal(row.state, 'PENDING');
  assert.equal(row.delivered_at, null);
});

test('构造封闭：生产工厂拒收非真 PgPlatformStore，拒绝测试注入口', () => {
  assert.throws(() => createExplicitDecisionBridge({
    store: {},
    scope: SCOPE,
    principal: PRINCIPAL,
    receiver: { receive: () => ({ accepted: true }) },
  }), /real PgPlatformStore/);
  assert.throws(() => createExplicitDecisionBridge(null), /bridge.deps|invalid/i);
});
