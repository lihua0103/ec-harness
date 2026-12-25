/** DECJOIN1 PC 桥接测试：固定连接原件读取、受信服务委派、错域/operator 拒、摘要线型别适配、
 *  泵组合与失败不 ACK；底层仅内存假连接模拟存储与宿主信任，不启 PG、不联网、不跨包导入。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { PlatformError } from '../src/registry.js';
import {
  EXPLICIT_DECISION_CONFLICT,
  EXPLICIT_DECISION_EVENT_RECORDED,
  EXPLICIT_DECISION_EVENT_RETRACTED,
  EXPLICIT_DECISION_INVALID,
  EXPLICIT_DECISION_NOT_FOUND,
  type ExplicitDecisionScope,
} from '../src/delivery/explicit-decision-codec.js';
import { createExplicitDecisionStore } from '../src/delivery/explicit-decision-store.js';
import {
  createExplicitDecisionEnvelopeProjector,
  EXPLICIT_DECISION_ENVELOPE_CHANNEL,
  EXPLICIT_DECISION_RECEIPT_INVALID,
  type ExplicitDecisionDeliveryEnvelope,
} from '../src/delivery/explicit-decision-envelope.js';
import {
  createExplicitDecisionBridge,
  createExplicitDecisionBridgeFromBinding,
  createExplicitDecisionOriginalReader,
  createExplicitDecisionOriginalReaderFromBinding,
  EXPLICIT_DECISION_BRIDGE_FORBIDDEN,
  EXPLICIT_DECISION_BRIDGE_INVALID,
  EXPLICIT_DECISION_BRIDGE_SCOPE_MISMATCH,
} from '../src/delivery/explicit-decision-bridge.js';

type Row = Record<string, unknown>;
interface FakeCall { sql: string; params: unknown[] }
type FakeDb = PgConnection & { transaction<T>(fn: () => T): T };

const createFakeDb = () => {
  let tables: Record<string, Row[]> = { explicit_decisions: [], explicit_decision_outbox: [] };
  let orgId: string | null = null;
  const calls: FakeCall[] = [];
  const foreign23503 = () => Object.assign(
    new Error('insert or update violates foreign key constraint'), { code: '23503' },
  );

  const insertRow = (sql: string, params: unknown[]): Row | undefined => {
    const match = /^INSERT INTO (\w+)\(([^)]+)\) VALUES\(/.exec(sql);
    if (!match) throw new Error(`unsupported insert: ${sql}`);
    const table = match[1] as string;
    const columns = (match[2] as string).split(',').map((column) => column.trim());
    const row: Row = {};
    columns.forEach((column, index) => { row[column] = params[index]; });
    const rows = tables[table];
    if (rows === undefined) throw new Error(`unknown table: ${table}`);
    if (table === 'explicit_decision_outbox') {
      if (!(tables.explicit_decisions as Row[]).some((item) => item.tenant_id === row.tenant_id
        && item.project_id === row.project_id && item.org_id === row.org_id && item.region_id === row.region_id
        && item.evidence_id === row.evidence_id)) throw foreign23503();
    }
    rows.push(row);
    const returningMatch = / RETURNING (\w+)$/.exec(sql);
    if (returningMatch === null) return { changes: 1 };
    return { [returningMatch[1] as string]: row[returningMatch[1] as string] };
  };

  const selectRows = (sql: string, params: unknown[]): Row[] => {
    if (sql.startsWith('SELECT e.outbox_event_id AS outbox_event_id')) {
      const [tenantId, projectId, org, regionId, limit] = params;
      const same = (row: Row) => row.tenant_id === tenantId && row.project_id === projectId
        && row.org_id === org && row.region_id === regionId;
      const outboxRows = tables.explicit_decision_outbox as Row[];
      const decisionRows = tables.explicit_decisions as Row[];
      const eligible = outboxRows.filter((e) => {
        if (!same(e) || e.state !== 'PENDING') return false;
        if (e.event_type === EXPLICIT_DECISION_EVENT_RECORDED) return true;
        if (e.event_type !== EXPLICIT_DECISION_EVENT_RETRACTED) return false;
        const r = decisionRows.find((d) => same(d) && d.evidence_id === e.evidence_id && d.state === 'RETRACTED');
        const target = r?.retracts_evidence_id;
        if (typeof target !== 'string' || target === '') return true;
        const p = outboxRows.find((o) => same(o) && o.evidence_id === target
          && o.event_type === EXPLICIT_DECISION_EVENT_RECORDED);
        if (p === undefined) return true;
        return p.state === 'DELIVERED';
      });
      const rank = (e: Row) => (e.event_type === EXPLICIT_DECISION_EVENT_RECORDED ? 0 : 1);
      eligible.sort((a, b) => {
        const ta = String(a.created_at);
        const tb = String(b.created_at);
        if (ta !== tb) return ta < tb ? -1 : 1;
        if (rank(a) !== rank(b)) return rank(a) - rank(b);
        const ia = String(a.outbox_event_id);
        const ib = String(b.outbox_event_id);
        return ia < ib ? -1 : ia > ib ? 1 : 0;
      });
      return eligible.slice(0, Number(limit)).map((e) => ({ outbox_event_id: e.outbox_event_id }));
    }
    const from = /FROM (\w+)/.exec(sql);
    if (!from) throw new Error(`unsupported select: ${sql}`);
    const table = from[1] as string;
    let rest = sql.slice(sql.indexOf(' WHERE ') + 7);
    rest = rest.replace(/ FOR UPDATE$/, '');
    const orderIndex = rest.indexOf(' ORDER BY ');
    if (orderIndex >= 0) rest = rest.slice(0, orderIndex);
    let paramIndex = 0;
    const predicates = rest.split(' AND ').map((part) => {
      const condition = part.trim();
      if (condition.endsWith('=?')) {
        const column = condition.slice(0, -2).trim();
        const value = params[paramIndex];
        paramIndex += 1;
        return (row: Row) => row[column] === value;
      }
      const literal = /^(\w+)='([^']*)'$/.exec(condition);
      if (literal) {
        const column = literal[1] as string;
        const value = literal[2] as string;
        return (row: Row) => row[column] === value;
      }
      throw new Error(`unsupported where: ${condition}`);
    });
    return (tables[table] ?? []).filter((row) => predicates.every((predicate) => predicate(row)));
  };

  const updateRow = (sql: string, params: unknown[]): { changes: number } => {
    if (sql.startsWith("UPDATE explicit_decision_outbox SET state='DELIVERED', delivered_at=? WHERE ")) {
      const deliveredAt = params[0];
      const [tenantId, projectId, org, regionId, outboxEventId] = params.slice(1);
      const rows = tables.explicit_decision_outbox as Row[];
      const hit = rows.find((row) => row.tenant_id === tenantId && row.project_id === projectId
        && row.org_id === org && row.region_id === regionId && row.outbox_event_id === outboxEventId
        && row.state === 'PENDING');
      if (hit === undefined) return { changes: 0 };
      hit.state = 'DELIVERED';
      hit.delivered_at = deliveredAt;
      return { changes: 1 };
    }
    throw new Error(`unsupported update: ${sql}`);
  };

  const db = {
    transactionDepth: 0,
    transaction<T>(fn: () => T): T {
      const snapshot = JSON.parse(JSON.stringify(tables)) as Record<string, Row[]>;
      const snapshotOrg = orgId;
      db.transactionDepth += 1;
      try {
        const result = fn();
        db.transactionDepth -= 1;
        return result;
      } catch (error) {
        tables = snapshot;
        orgId = snapshotOrg;
        db.transactionDepth -= 1;
        throw error;
      }
    },
    prepare(sql: string) {
      const compact = sql.replace(/\s+/g, ' ').trim();
      return {
        run(...params: unknown[]) {
          calls.push({ sql: compact, params });
          if (compact.startsWith('INSERT INTO ')) return insertRow(compact, params) ?? { changes: 0 };
          if (compact.startsWith('UPDATE ')) return updateRow(compact, params);
          throw new Error(`unsupported run: ${compact}`);
        },
        get(...params: unknown[]) {
          calls.push({ sql: compact, params });
          if (compact === "SELECT current_setting('app.org_id', true) AS org_id") return { org_id: orgId };
          if (compact.startsWith("SELECT set_config('app.org_id', ?, true)")) {
            orgId = String(params[0]);
            return {};
          }
          if (compact.startsWith('INSERT INTO ')) return insertRow(compact, params);
          if (compact.startsWith('UPDATE ')) return updateRow(compact, params);
          return selectRows(compact, params)[0];
        },
        all(...params: unknown[]) {
          calls.push({ sql: compact, params });
          return selectRows(compact, params);
        },
      };
    },
  };
  return {
    db: db as unknown as FakeDb,
    get tables() { return tables; },
    setOrgId(value: string | null) { orgId = value; },
    calls,
  };
};

const SCOPE: ExplicitDecisionScope = { tenantId: 'tenant-1', projectId: 'project-1', orgId: 'org-1', regionId: 'region-1' };
const OTHER_SCOPE: ExplicitDecisionScope = { ...SCOPE, regionId: 'region-2' };
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const APPEND_NOW = '2026-01-01T00:00:00.000Z';
const RETRACT_NOW = '2026-01-01T00:30:00.000Z';
const ACK_NOW = '2026-01-01T01:00:00.000Z';
const PRINCIPAL = { kind: 'service', actorId: 'svc-decision-bridge', orgId: 'org-1', region: 'region-1' };

const appendInput = (idempotencyKey: string) => ({
  schemaVersion: 'decision-evidence/v1',
  idempotencyKey,
  runId: 'run-1',
  projectId: 'project-1',
  scenarioId: 'scene-1',
  target: {
    objectType: 'field', businessObjectId: 'bo-1', version: 'v1.0.0', revision: 2,
    sha256: SHA_A, formId: 'form-1', fieldName: 'lab-value',
  },
  knowledgeRef: { entryId: 'kn-1', revision: 2, contentDigest: SHA_B, scope: 'project' },
  decision: 'ADOPTED',
  reasonCode: 'APPLICABLE',
  rationale: '依据当前项目知识采纳该制品',
  nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' },
  usageEvents: [{ kind: 'RETRIEVED', eventId: 'usage-1', runId: 'run-1' }],
});

const seedRecorded = (
  fake: ReturnType<typeof createFakeDb>,
  idempotencyKey = 'idem-1',
  scope: ExplicitDecisionScope = SCOPE,
) => {
  const store = createExplicitDecisionStore(fake.db);
  return fake.db.transaction(() => store.appendServerDecision(scope, appendInput(idempotencyKey), {
    actorId: 'actor-1', roleId: 'clinician', now: APPEND_NOW,
  }));
};

const seedRetract = (
  fake: ReturnType<typeof createFakeDb>,
  retractsEvidenceId: string,
  idempotencyKey = 'idem-retract-1',
) => {
  const store = createExplicitDecisionStore(fake.db);
  return fake.db.transaction(() => store.retractServerDecision(SCOPE, {
    idempotencyKey, retractsEvidenceId, rationale: '撤回理由',
  }, { actorId: 'actor-1', roleId: 'clinician', now: RETRACT_NOW }));
};

const outboxIdOf = (
  fake: ReturnType<typeof createFakeDb>,
  eventType: string,
  evidenceId: string,
): string => {
  const row = (fake.tables.explicit_decision_outbox as Row[]).find(
    (item) => item.event_type === eventType && item.evidence_id === evidenceId,
  );
  if (row === undefined) throw new Error(`missing outbox ${eventType}`);
  return String(row.outbox_event_id);
};

const outboxRow = (fake: ReturnType<typeof createFakeDb>, outboxEventId: string): Row => {
  const row = (fake.tables.explicit_decision_outbox as Row[]).find(
    (item) => item.outbox_event_id === outboxEventId,
  );
  if (row === undefined) throw new Error(`missing outbox row ${outboxEventId}`);
  return row;
};

const bindingOf = (fake: ReturnType<typeof createFakeDb>) => ({
  connection: fake.db,
  transaction: fake.db.transaction,
});

const projectionOf = (
  fake: ReturnType<typeof createFakeDb>,
  outboxId: string,
) => {
  const store = createExplicitDecisionStore(fake.db);
  const projector = createExplicitDecisionEnvelopeProjector({
    getOutboxEvent: (scope: ExplicitDecisionScope, id: string) => fake.db.transaction(() => store.getOutboxEvent(scope, id)),
  });
  const projection = projector.project(SCOPE, outboxId);
  assert.equal(projection.kind, 'ready');
  if (projection.kind !== 'ready') throw new Error('projection not ready');
  return projection;
};

const receiptOf = (
  envelope: ExplicitDecisionDeliveryEnvelope,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  accepted: true,
  eventId: envelope.eventId,
  idempotencyKey: envelope.request.idempotencyKey,
  evidenceId: envelope.eventType === EXPLICIT_DECISION_EVENT_RETRACTED
    ? envelope.retract?.retractEvidenceId
    : envelope.request.evidenceId,
  contentDigest: envelope.contentDigest,
  roleId: envelope.trusted.roleId,
  scope: { ...envelope.scope },
  ...(envelope.retract !== undefined ? { targetEvidenceId: envelope.retract.targetEvidenceId } : {}),
  ...extra,
});

const deliveryDigestOf = (
  envelope: ExplicitDecisionDeliveryEnvelope,
  eventType: string,
): string => {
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

const rejectionOf = async (action: () => Promise<unknown>): Promise<unknown> => {
  try {
    await action();
  } catch (err) {
    return err;
  }
  return undefined;
};

const platformCodeOf = (err: unknown): string | undefined => (err instanceof PlatformError ? err.code : undefined);

test('固定连接读取器：事务内真 getOutboxEvent、线型别映射、跨域/租户上下文拒且不改原件', () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake, 'idem-reader-1');
  const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const reader = createExplicitDecisionOriginalReaderFromBinding({ binding: bindingOf(fake) });
  const before = fake.calls.length;
  const snapshot = reader.getOutboxEvent(SCOPE, outboxId) as { event: Row; record: Row };
  assert.equal(snapshot.event.outboxEventId, outboxId);
  assert.equal(snapshot.event.eventType, 'RECORDED');
  assert.equal(snapshot.record.evidenceId, seeded.record.evidenceId);
  const readerCalls = fake.calls.slice(before);
  assert.equal(readerCalls.some((call) => call.sql.includes('FOR UPDATE')), true);
  assert.equal(readerCalls.some((call) => /^(INSERT|UPDATE|DELETE)/i.test(call.sql)), false);
  assert.equal(outboxRow(fake, outboxId).state, 'PENDING');

  const other = seedRecorded(fake, 'idem-reader-other', OTHER_SCOPE);
  const otherId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, other.record.evidenceId);
  assert.throws(
    () => reader.getOutboxEvent(SCOPE, otherId),
    (err) => platformCodeOf(err) === EXPLICIT_DECISION_NOT_FOUND,
  );
  fake.setOrgId('tenant-2');
  assert.throws(
    () => reader.getOutboxEvent(SCOPE, outboxId),
    (err) => platformCodeOf(err) === 'EXPLICIT_DECISION_TENANT_CONTEXT_MISMATCH',
  );
  fake.setOrgId(null);
});

test('撤回读取：父已 DELIVERED 后快照线型别映射为 RETRACTED/RECORDED 且不改出站', () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake, 'idem-reader-parent');
  const parentId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, parentId, ACK_NOW));
  const retracted = seedRetract(fake, seeded.record.evidenceId);
  const retractId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RETRACTED, retracted.record.evidenceId);
  const reader = createExplicitDecisionOriginalReaderFromBinding({ binding: bindingOf(fake) });
  const snapshot = reader.getOutboxEvent(SCOPE, retractId) as {
    event: Row; record: Row; retracts: { record: Row; parentEvent: Row };
  };
  assert.equal(snapshot.event.eventType, 'RETRACTED');
  assert.equal(snapshot.retracts.parentEvent.eventType, 'RECORDED');
  assert.equal(snapshot.retracts.record.evidenceId, seeded.record.evidenceId);
  assert.equal(outboxRow(fake, retractId).state, 'PENDING');
});

test('服务主体与构造期封闭：operator/错域/错键/非真 store/坏端口均显式拒', () => {
  const fake = createFakeDb();
  const binding = bindingOf(fake);
  const receiver = { receive: () => ({ accepted: true }) };
  const forbidden = (err: unknown) => platformCodeOf(err) === EXPLICIT_DECISION_BRIDGE_FORBIDDEN;
  const principalCases: unknown[] = [
    undefined,
    {},
    { ...PRINCIPAL, kind: 'operator' },
    { ...PRINCIPAL, actorId: '' },
    { ...PRINCIPAL, orgId: 'org-2' },
    { ...PRINCIPAL, region: 'region-2' },
    { ...PRINCIPAL, tenantId: 'tenant-2' },
    { ...PRINCIPAL, region: 'region-1', regionId: 'region-2' },
    { ...PRINCIPAL, roleId: 'clinician' },
  ];
  for (const principal of principalCases) {
    assert.throws(() => createExplicitDecisionBridgeFromBinding({
      binding, scope: SCOPE, principal, receiver,
    }), forbidden);
  }
  assert.throws(() => createExplicitDecisionBridgeFromBinding({
    binding, scope: SCOPE, principal: PRINCIPAL, receiver: {},
  }), (err) => platformCodeOf(err) === EXPLICIT_DECISION_BRIDGE_INVALID);
  assert.throws(() => createExplicitDecisionBridgeFromBinding({
    binding: null, scope: SCOPE, principal: PRINCIPAL, receiver,
  }), (err) => platformCodeOf(err) === EXPLICIT_DECISION_INVALID);
  assert.throws(() => createExplicitDecisionBridge({
    store: fake.db, scope: SCOPE, principal: PRINCIPAL, receiver,
  }), /real PgPlatformStore/);
  assert.throws(() => createExplicitDecisionOriginalReader(fake.db), /real PgPlatformStore/);
});

test('远端委派：只转发固定四域+事件号，错域拒且不调收端，信封业务字段不参与', () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake, 'idem-deliver-1');
  const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const calls: Array<{ principal: unknown; request: unknown }> = [];
  const receiver = {
    receive(principal: unknown, request: unknown) {
      calls.push({ principal, request });
      return { accepted: true, contentDigest: 'not-a-k-digest' };
    },
  };
  const bridge = createExplicitDecisionBridgeFromBinding({
    binding: bindingOf(fake), scope: SCOPE, principal: PRINCIPAL, receiver, clock: () => ACK_NOW,
  });
  const forged = {
    channel: EXPLICIT_DECISION_ENVELOPE_CHANNEL,
    eventId: outboxId,
    eventType: EXPLICIT_DECISION_EVENT_RECORDED,
    scope: { ...SCOPE },
    request: { evidenceId: 'forged-evidence' },
    trusted: { roleId: 'operator' },
    contentDigest: 'd'.repeat(64),
  } as unknown as ExplicitDecisionDeliveryEnvelope;
  bridge.remote.deliver(forged);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.principal, PRINCIPAL);
  assert.deepEqual(Object.keys(calls[0]?.request as Row).sort(), ['outboxEventId', 'scope']);
  assert.deepEqual((calls[0]?.request as Row).scope, SCOPE);
  assert.equal((calls[0]?.request as Row).outboxEventId, outboxId);

  const mismatched = { ...forged, scope: { ...OTHER_SCOPE } } as unknown as ExplicitDecisionDeliveryEnvelope;
  assert.throws(
    () => bridge.remote.deliver(mismatched),
    (err) => platformCodeOf(err) === EXPLICIT_DECISION_BRIDGE_SCOPE_MISMATCH,
  );
  assert.equal(calls.length, 1);
});

test('摘要线型别适配：收端摘要与 PC 信封同源才映射，篡改原样返回不掩盖', () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake, 'idem-digest-1');
  const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { envelope } = projectionOf(fake, outboxId);
  const kDigest = deliveryDigestOf(envelope, 'RECORDED');
  assert.notEqual(kDigest, envelope.contentDigest);
  let returned: unknown = receiptOf(envelope, { contentDigest: kDigest });
  const receiver = { receive: () => returned };
  const bridge = createExplicitDecisionBridgeFromBinding({
    binding: bindingOf(fake), scope: SCOPE, principal: PRINCIPAL, receiver, clock: () => ACK_NOW,
  });
  const translated = bridge.remote.deliver(envelope) as Row;
  assert.equal(translated.contentDigest, envelope.contentDigest);
  assert.equal(translated.accepted, true);
  returned = receiptOf(envelope, { contentDigest: 'c'.repeat(64) });
  const untouched = bridge.remote.deliver(envelope) as Row;
  assert.equal(untouched.contentDigest, 'c'.repeat(64));
});

test('泵组合：桩收端回执通过 PC 验 ACK；错回执/失败不 ACK 且出站保持 PENDING', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake, 'idem-pump-1');
  const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { envelope } = projectionOf(fake, outboxId);
  let ack: unknown = receiptOf(envelope);
  const bridge = createExplicitDecisionBridgeFromBinding({
    binding: bindingOf(fake), scope: SCOPE, principal: PRINCIPAL,
    receiver: { receive: () => ack }, clock: () => ACK_NOW,
  });
  const outcome = await bridge.pump.dispatchEvent(outboxId);
  assert.deepEqual(outcome, {
    kind: 'acknowledged',
    outboxEventId: outboxId,
    evidenceId: seeded.record.evidenceId,
    eventType: EXPLICIT_DECISION_EVENT_RECORDED,
    duplicate: false,
  });
  assert.equal(outboxRow(fake, outboxId).state, 'DELIVERED');
  assert.equal(outboxRow(fake, outboxId).delivered_at, ACK_NOW);

  const cases: Array<{ name: string; impl: () => unknown; check: (err: unknown) => void }> = [
    {
      name: 'accepted-false',
      impl: () => receiptOf(envelope, { accepted: false, errorCode: 'INBOX_PAYLOAD_CONFLICT' }),
      check: (err) => assert.equal(
        (err as Error).message,
        `${EXPLICIT_DECISION_RECEIPT_INVALID}:INBOX_PAYLOAD_CONFLICT`,
      ),
    },
    {
      name: 'digest',
      impl: () => receiptOf(envelope, { contentDigest: 'c'.repeat(64) }),
      check: (err) => assert.equal(platformCodeOf(err), EXPLICIT_DECISION_INVALID),
    },
    {
      name: 'unknown-key',
      impl: () => ({ ...receiptOf(envelope), ok: true }),
      check: (err) => assert.equal(platformCodeOf(err), EXPLICIT_DECISION_INVALID),
    },
  ];
  for (const item of cases) {
    const failing = createFakeDb();
    const seededFailing = seedRecorded(failing, 'idem-pump-fail');
    const failingId = outboxIdOf(failing, EXPLICIT_DECISION_EVENT_RECORDED, seededFailing.record.evidenceId);
    const { envelope: failingEnvelope } = projectionOf(failing, failingId);
    const failingBridge = createExplicitDecisionBridgeFromBinding({
      binding: bindingOf(failing), scope: SCOPE, principal: PRINCIPAL,
      receiver: { receive: () => (item.name === 'accepted-false'
        ? receiptOf(failingEnvelope, { accepted: false, errorCode: 'INBOX_PAYLOAD_CONFLICT' })
        : item.name === 'digest'
          ? receiptOf(failingEnvelope, { contentDigest: 'c'.repeat(64) })
          : { ...receiptOf(failingEnvelope), ok: true }) },
      clock: () => ACK_NOW,
    });
    const caught = await rejectionOf(() => failingBridge.pump.dispatchEvent(failingId));
    assert.ok(caught instanceof Error, item.name);
    item.check(caught);
    assert.equal(outboxRow(failing, failingId).state, 'PENDING', item.name);
    assert.equal(outboxRow(failing, failingId).delivered_at, null, item.name);
  }
  void ack;
});

test('父未送：撤回返回 wait 可重试、不调收端不 ACK', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake, 'idem-wait-parent');
  const retracted = seedRetract(fake, seeded.record.evidenceId);
  const retractId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RETRACTED, retracted.record.evidenceId);
  let calls = 0;
  const bridge = createExplicitDecisionBridgeFromBinding({
    binding: bindingOf(fake), scope: SCOPE, principal: PRINCIPAL,
    receiver: { receive: () => { calls += 1; return {}; } }, clock: () => ACK_NOW,
  });
  const wait = await bridge.pump.dispatchEvent(retractId);
  assert.equal(wait.kind, 'wait');
  assert.equal(calls, 0);
  assert.equal(outboxRow(fake, retractId).state, 'PENDING');
});

test('原件变更：投递期原件被改，重投影冲突不 ACK', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake, 'idem-changed-1');
  const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { envelope } = projectionOf(fake, outboxId);
  const bridge = createExplicitDecisionBridgeFromBinding({
    binding: bindingOf(fake), scope: SCOPE, principal: PRINCIPAL,
    receiver: {
      receive: () => {
        const outbox = outboxRow(fake, outboxId);
        const payload = JSON.parse(String(outbox.payload)) as Row;
        payload.rationale = '被并发篡改';
        outbox.payload = JSON.stringify(payload);
        for (const row of fake.tables.explicit_decisions as Row[]) {
          for (const key of Object.keys(row)) {
            if (row[key] === '依据当前项目知识采纳该制品') row[key] = '被并发篡改';
          }
        }
        return receiptOf(envelope);
      },
    },
    clock: () => ACK_NOW,
  });
  const caught = await rejectionOf(() => bridge.pump.dispatchEvent(outboxId));
  assert.equal(platformCodeOf(caught), EXPLICIT_DECISION_CONFLICT);
  assert.equal(outboxRow(fake, outboxId).state, 'PENDING');
  assert.equal(outboxRow(fake, outboxId).delivered_at, null);
});
