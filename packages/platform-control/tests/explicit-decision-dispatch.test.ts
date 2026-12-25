/** DECOUT1 PC 真实四域短事务投递泵测试：假连接（模拟事务/回滚/租户上下文/outbox 读写）+ 假远端，
 *  不启 PG、不联网、不接宿主。覆盖正反例、重放、跨域、回执错、父未送等待、并发已送、改件、异常回滚。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  EXPLICIT_DECISION_RECEIPT_INVALID,
  EXPLICIT_DECISION_WAIT_PARENT_NOT_DELIVERED,
  type ExplicitDecisionDeliveryEnvelope,
} from '../src/delivery/explicit-decision-envelope.js';
import {
  createExplicitDecisionDispatchPump,
  createExplicitDecisionDispatchPumpFromBinding,
  type ExplicitDecisionDispatchPump,
} from '../src/delivery/explicit-decision-dispatch.js';

type Row = Record<string, unknown>;
interface FakeCall { sql: string; params: unknown[] }
type FakeDb = PgConnection & {
  transaction<T>(fn: () => T): T;
};
const depthOf = (db: FakeDb): number => (db as unknown as { transactionDepth: number }).transactionDepth;

const createFakeDb = () => {
  let tables: Record<string, Row[]> = {
    explicit_decisions: [],
    explicit_decision_outbox: [],
  };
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
const OTHER_SCOPE: ExplicitDecisionScope = { ...SCOPE, tenantId: 'tenant-2' };
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const APPEND_NOW = '2026-12-23T01:00:00.000Z';
const RETRACT_NOW = '2026-12-23T01:30:00.000Z';
const ACK_NOW = '2026-12-23T02:00:00.000Z';

const appendInput = (idempotencyKey: string) => ({
  schemaVersion: 'decision-evidence/v1',
  idempotencyKey,
  runId: 'run-1',
  projectId: 'project-1',
  scenarioId: 'scene-1',
  target: { objectType: 'artifact', businessObjectId: 'artifact-1', version: 'v1', revision: 3, sha256: SHA_A },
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

const createRemote = (impl?: (envelope: ExplicitDecisionDeliveryEnvelope) => unknown) => {
  const calls: ExplicitDecisionDeliveryEnvelope[] = [];
  const remote = {
    deliver: async (envelope: ExplicitDecisionDeliveryEnvelope): Promise<unknown> => {
      calls.push(envelope);
      return impl === undefined ? receiptOf(envelope) : impl(envelope);
    },
  };
  return { remote, calls };
};

const createPump = (
  fake: ReturnType<typeof createFakeDb>,
  remote: { deliver: (envelope: ExplicitDecisionDeliveryEnvelope) => unknown },
  scope: ExplicitDecisionScope = SCOPE,
): ExplicitDecisionDispatchPump => createExplicitDecisionDispatchPumpFromBinding({
  binding: { connection: fake.db, transaction: fake.db.transaction },
  scope,
  remote,
  clock: () => ACK_NOW,
});

const rejectionOf = async (action: () => Promise<unknown>): Promise<unknown> => {
  try {
    await action();
  } catch (err) {
    return err;
  }
  return undefined;
};

const platformCodeOf = (err: unknown): string | undefined => (err instanceof PlatformError ? err.code : undefined);

test('RECORDED 正例：锁内投影→事务外远端(depth=0)→新事务重验→真 ACK，仅写 outbox', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake);
  const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  let depthAtDeliver = -1;
  let stateAtDeliver = '';
  const { remote, calls } = createRemote((envelope) => {
    depthAtDeliver = depthOf(fake.db);
    stateAtDeliver = String(outboxRow(fake, outboxId).state);
    return receiptOf(envelope);
  });
  const pump = createPump(fake, remote);
  const before = fake.calls.length;
  const outcome = await pump.dispatchEvent(outboxId);
  assert.equal(calls.length, 1);
  assert.equal(depthAtDeliver, 0);
  assert.equal(stateAtDeliver, 'PENDING');
  assert.deepEqual(outcome, {
    kind: 'acknowledged',
    outboxEventId: outboxId,
    evidenceId: seeded.record.evidenceId,
    eventType: EXPLICIT_DECISION_EVENT_RECORDED,
    duplicate: false,
  });
  const envelope = calls[0] as ExplicitDecisionDeliveryEnvelope;
  assert.equal(envelope.eventId, outboxId);
  assert.equal(envelope.trusted.roleId, 'clinician');
  assert.match(envelope.contentDigest, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(envelope).includes('actor-1'));
  const row = outboxRow(fake, outboxId);
  assert.equal(row.state, 'DELIVERED');
  assert.equal(row.delivered_at, ACK_NOW);
  const dispatchCalls = fake.calls.slice(before);
  assert.equal(dispatchCalls.some((call) => /^(INSERT|DELETE)/i.test(call.sql)), false);
  assert.equal(dispatchCalls.some((call) => call.sql.startsWith('UPDATE ')), true);
  assert.equal(dispatchCalls.every((call) => !call.sql.includes('audit')), true);
});

test('RETRACT 正例：父已 DELIVERED 后撤回可投递并 ACK，重放不再调远端', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake);
  const retracted = seedRetract(fake, seeded.record.evidenceId);
  const parentId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const retractId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RETRACTED, retracted.record.evidenceId);
  const { remote, calls } = createRemote();
  const pump = createPump(fake, remote);
  const first = await pump.dispatchEvent(parentId);
  assert.equal(first.kind, 'acknowledged');
  const second = await pump.dispatchEvent(retractId);
  assert.equal(second.kind, 'acknowledged');
  if (second.kind === 'acknowledged') assert.equal(second.duplicate, false);
  assert.equal(calls.length, 2);
  const retractEnvelope = calls[1] as ExplicitDecisionDeliveryEnvelope;
  assert.deepEqual(retractEnvelope.retract, {
    targetEvidenceId: seeded.record.evidenceId,
    retractEvidenceId: retracted.record.evidenceId,
  });
  assert.equal(retractEnvelope.trusted.roleId, 'clinician');
  assert.equal(outboxRow(fake, retractId).state, 'DELIVERED');
  const replay = await pump.dispatchEvent(retractId);
  assert.equal(replay.kind, 'already-delivered');
  assert.equal(calls.length, 2);
});

test('父未送：撤回返回 wait 可重试、不调远端不 ACK；有界派送先父后撤回', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake);
  const retracted = seedRetract(fake, seeded.record.evidenceId);
  const parentId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const retractId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RETRACTED, retracted.record.evidenceId);
  const { remote, calls } = createRemote();
  const pump = createPump(fake, remote);
  const wait1 = await pump.dispatchEvent(retractId);
  const wait2 = await pump.dispatchEvent(retractId);
  const expectedWait = {
    kind: 'wait',
    outboxEventId: retractId,
    reason: EXPLICIT_DECISION_WAIT_PARENT_NOT_DELIVERED,
    parentEvidenceId: seeded.record.evidenceId,
  };
  assert.deepEqual(wait1, expectedWait);
  assert.deepEqual(wait2, expectedWait);
  assert.equal(calls.length, 0);
  assert.equal(outboxRow(fake, retractId).state, 'PENDING');
  const batch = await pump.dispatchPending(5);
  assert.equal(batch.outcomes.length, 1);
  assert.equal(batch.outcomes[0]?.kind, 'acknowledged');
  assert.equal(batch.outcomes[0]?.outboxEventId, parentId);
  const next = await pump.dispatchPending(5);
  assert.equal(next.outcomes.length, 1);
  assert.equal(next.outcomes[0]?.outboxEventId, retractId);
  assert.equal(calls.length, 2);
});

test('错回执不可 ACK：失败回执/摘要不符/仅ok 均上抛且出站保持 PENDING', async () => {
  const cases: Array<{
    name: string;
    impl: (envelope: ExplicitDecisionDeliveryEnvelope) => unknown;
    check: (err: unknown) => void;
  }> = [
    {
      name: 'accepted:false',
      impl: (envelope) => receiptOf(envelope, { accepted: false, errorCode: 'INBOX_PAYLOAD_CONFLICT' }),
      check: (err) => assert.equal(
        (err as Error).message, `${EXPLICIT_DECISION_RECEIPT_INVALID}:INBOX_PAYLOAD_CONFLICT`,
      ),
    },
    {
      name: 'digest',
      impl: (envelope) => receiptOf(envelope, { contentDigest: 'c'.repeat(64) }),
      check: (err) => assert.equal(platformCodeOf(err), EXPLICIT_DECISION_INVALID),
    },
    {
      name: 'ok-only',
      impl: () => ({ ok: true }),
      check: (err) => assert.equal(platformCodeOf(err), EXPLICIT_DECISION_INVALID),
    },
  ];
  for (const item of cases) {
    const fake = createFakeDb();
    const seeded = seedRecorded(fake);
    const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
    const { remote, calls } = createRemote(item.impl);
    const pump = createPump(fake, remote);
    const caught = await rejectionOf(() => pump.dispatchEvent(outboxId));
    assert.ok(caught instanceof Error, `${item.name} must throw`);
    item.check(caught);
    assert.equal(calls.length, 1);
    assert.equal(outboxRow(fake, outboxId).state, 'PENDING');
    assert.equal(outboxRow(fake, outboxId).delivered_at, null);
  }
});

test('await 期间改件：重投影摘要变化→conflict 不 ACK', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake);
  const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { remote } = createRemote((envelope) => {
    const recordRow = (fake.tables.explicit_decisions as Row[])[0] as Row;
    for (const key of Object.keys(recordRow)) {
      if (recordRow[key] === '依据当前项目知识采纳该制品') recordRow[key] = '被并发篡改';
    }
    const outbox = outboxRow(fake, outboxId);
    const payload = JSON.parse(String(outbox.payload)) as Record<string, unknown>;
    payload.rationale = '被并发篡改';
    outbox.payload = JSON.stringify(payload);
    return receiptOf(envelope);
  });
  const pump = createPump(fake, remote);
  const caught = await rejectionOf(() => pump.dispatchEvent(outboxId));
  assert.equal(platformCodeOf(caught), EXPLICIT_DECISION_CONFLICT);
  assert.equal(outboxRow(fake, outboxId).state, 'PENDING');
  assert.equal(outboxRow(fake, outboxId).delivered_at, null);
});

test('并发已送：await 期间他事务 ACK，重验回执后幂等 duplicate=true 且不改时点', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake);
  const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const concurrentAt = '2026-12-23T01:45:00.000Z';
  const { remote, calls } = createRemote((envelope) => {
    const store = createExplicitDecisionStore(fake.db);
    fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, outboxId, concurrentAt));
    return receiptOf(envelope);
  });
  const outcome = await createPump(fake, remote).dispatchEvent(outboxId);
  assert.equal(outcome.kind, 'acknowledged');
  if (outcome.kind === 'acknowledged') assert.equal(outcome.duplicate, true);
  assert.equal(calls.length, 1);
  assert.equal(outboxRow(fake, outboxId).state, 'DELIVERED');
  assert.equal(outboxRow(fake, outboxId).delivered_at, concurrentAt);
});

test('远端异常：原样上抛、零 ACK、出站仍 PENDING', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake);
  const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const boom = new Error('remote unreachable');
  const { remote } = createRemote(() => { throw boom; });
  const caught = await rejectionOf(() => createPump(fake, remote).dispatchEvent(outboxId));
  assert.equal(caught, boom);
  assert.equal(outboxRow(fake, outboxId).state, 'PENDING');
  assert.equal(outboxRow(fake, outboxId).delivered_at, null);
});

test('ACK 失败回滚：时钟早于事件创建→invalid 且事务回滚零 ACK', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake);
  const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { remote, calls } = createRemote();
  const pump = createExplicitDecisionDispatchPumpFromBinding({
    binding: { connection: fake.db, transaction: fake.db.transaction },
    scope: SCOPE,
    remote,
    clock: () => '2020-01-01T00:00:00.000Z',
  });
  const caught = await rejectionOf(() => pump.dispatchEvent(outboxId));
  assert.equal(platformCodeOf(caught), EXPLICIT_DECISION_INVALID);
  assert.equal(calls.length, 1);
  assert.equal(outboxRow(fake, outboxId).state, 'PENDING');
  assert.equal(outboxRow(fake, outboxId).delivered_at, null);
});

test('跨域与租户上下文：异域事件 notFound、异租户上下文拒，零远端零 ACK', async () => {
  const fake = createFakeDb();
  const own = seedRecorded(fake, 'idem-own', SCOPE);
  const other = seedRecorded(fake, 'idem-other', OTHER_SCOPE);
  const ownId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, own.record.evidenceId);
  const otherId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, other.record.evidenceId);
  const { remote, calls } = createRemote();
  const pump = createPump(fake, remote);
  const cross = await rejectionOf(() => pump.dispatchEvent(otherId));
  assert.equal(platformCodeOf(cross), EXPLICIT_DECISION_NOT_FOUND);
  assert.equal(calls.length, 0);
  assert.equal(outboxRow(fake, otherId).state, 'PENDING');
  fake.setOrgId('tenant-2');
  const tenant = await rejectionOf(() => pump.dispatchEvent(ownId));
  assert.equal(platformCodeOf(tenant), 'EXPLICIT_DECISION_TENANT_CONTEXT_MISMATCH');
  assert.equal(calls.length, 0);
  assert.equal(outboxRow(fake, ownId).state, 'PENDING');
});

test('已送幂等与有界派送：已 DELIVERED 不调远端，limit 越界/入参封闭显式拒', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake);
  const outboxId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, seeded.record.evidenceId);
  const { remote, calls } = createRemote();
  const pump = createPump(fake, remote);
  const first = await pump.dispatchEvent(outboxId);
  assert.equal(first.kind, 'acknowledged');
  const second = await pump.dispatchEvent(outboxId);
  assert.deepEqual(second, {
    kind: 'already-delivered',
    outboxEventId: outboxId,
    evidenceId: seeded.record.evidenceId,
    eventType: EXPLICIT_DECISION_EVENT_RECORDED,
  });
  assert.equal(calls.length, 1);
  const empty = await pump.dispatchPending(10);
  assert.equal(empty.outcomes.length, 0);
  const boundedFake = createFakeDb();
  seedRecorded(boundedFake, 'idem-1');
  seedRecorded(boundedFake, 'idem-2');
  seedRecorded(boundedFake, 'idem-3');
  const boundedRemote = createRemote();
  const boundedPump = createPump(boundedFake, boundedRemote.remote);
  for (const badLimit of [0, 101, '2', 1.5]) {
    const caught = await rejectionOf(() => boundedPump.dispatchPending(badLimit));
    assert.equal(platformCodeOf(caught), EXPLICIT_DECISION_INVALID);
  }
  for (const badId of ['', 42, null]) {
    const caught = await rejectionOf(() => boundedPump.dispatchEvent(badId));
    assert.equal(platformCodeOf(caught), EXPLICIT_DECISION_INVALID);
  }
  assert.equal(boundedFake.calls.some((call) => call.sql.startsWith('SELECT e.outbox_event_id AS outbox_event_id')), false);
  const two = await boundedPump.dispatchPending(2);
  assert.equal(two.outcomes.length, 2);
  assert.equal(boundedRemote.calls.length, 2);
  const one = await boundedPump.dispatchPending();
  assert.equal(one.outcomes.length, 1);
  assert.equal(boundedRemote.calls.length, 3);
  const pending = (boundedFake.tables.explicit_decision_outbox as Row[])
    .filter((row) => row.state === 'PENDING');
  assert.equal(pending.length, 0);
});

test('有界读取：固定四域 SQL 参数化 LIMIT、有序且不落全量 listPendingOutbox', async () => {
  const fake = createFakeDb();
  seedRecorded(fake, 'idem-1');
  seedRecorded(fake, 'idem-2');
  const { remote, calls } = createRemote();
  const pump = createPump(fake, remote);
  const before = fake.calls.length;
  const batch = await pump.dispatchPending(1);
  assert.equal(batch.outcomes.length, 1);
  const dispatchCalls = fake.calls.slice(before);
  const pendingSqlCall = dispatchCalls.find(
    (call) => call.sql.startsWith('SELECT e.outbox_event_id AS outbox_event_id'),
  );
  assert.ok(pendingSqlCall !== undefined);
  assert.deepEqual(pendingSqlCall.params, [SCOPE.tenantId, SCOPE.projectId, SCOPE.orgId, SCOPE.regionId, 1]);
  assert.ok(pendingSqlCall.sql.includes("e.tenant_id=? AND e.project_id=? AND e.org_id=? AND e.region_id=? AND e.state='PENDING'"));
  assert.ok(pendingSqlCall.sql.includes('ORDER BY e.created_at ASC'));
  assert.ok(pendingSqlCall.sql.includes("THEN 0 ELSE 1 END ASC, e.outbox_event_id ASC LIMIT ?"));
  assert.equal(dispatchCalls.some((call) => call.sql.includes("state='PENDING' ORDER BY created_at ASC, outbox_event_id ASC")), false);
  assert.equal(calls.length, 1);
});

test('同刻 limit1：待父撤回不占槽、recorded 父/同刻优先不饥饿', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake, 'idem-parent');
  seedRetract(fake, seeded.record.evidenceId);
  const rows = fake.tables.explicit_decision_outbox as Row[];
  const parentRow = rows.find((row) => row.event_type === EXPLICIT_DECISION_EVENT_RECORDED) as Row;
  const retractRow = rows.find((row) => row.event_type === EXPLICIT_DECISION_EVENT_RETRACTED) as Row;
  const sameCreatedAt = '2026-12-23T01:10:00.000Z';
  parentRow.created_at = sameCreatedAt;
  retractRow.created_at = sameCreatedAt;
  parentRow.outbox_event_id = 'z-parent';
  retractRow.outbox_event_id = 'a-child';
  const { remote, calls } = createRemote();
  const pump = createPump(fake, remote);
  const first = await pump.dispatchPending(1);
  assert.equal(first.outcomes.length, 1);
  assert.equal(first.outcomes[0]?.outboxEventId, 'z-parent');
  assert.equal(first.outcomes[0]?.kind, 'acknowledged');
  const later = seedRecorded(fake, 'idem-later');
  const laterRow = (fake.tables.explicit_decision_outbox as Row[]).find(
    (row) => row.evidence_id === later.record.evidenceId && row.event_type === EXPLICIT_DECISION_EVENT_RECORDED,
  ) as Row;
  laterRow.created_at = sameCreatedAt;
  laterRow.outbox_event_id = 'z-later';
  const second = await pump.dispatchPending(1);
  assert.equal(second.outcomes.length, 1);
  assert.equal(second.outcomes[0]?.outboxEventId, 'z-later');
  const third = await pump.dispatchPending(1);
  assert.equal(third.outcomes.length, 1);
  assert.equal(third.outcomes[0]?.outboxEventId, 'a-child');
  assert.equal(third.outcomes[0]?.kind, 'acknowledged');
  assert.equal(calls.length, 3);
});

test('缺父/错域不静默：缺父撤回显式冲突上抛，异域 pending 不入本域', async () => {
  const fake = createFakeDb();
  const seeded = seedRecorded(fake, 'idem-parent');
  seedRetract(fake, seeded.record.evidenceId);
  const rows = fake.tables.explicit_decision_outbox as Row[];
  const parentIndex = rows.findIndex((row) => row.event_type === EXPLICIT_DECISION_EVENT_RECORDED);
  rows.splice(parentIndex, 1);
  const { remote, calls } = createRemote();
  const caught = await rejectionOf(() => createPump(fake, remote).dispatchPending(1));
  assert.equal(platformCodeOf(caught), EXPLICIT_DECISION_CONFLICT);
  assert.equal(calls.length, 0);
  const otherFake = createFakeDb();
  seedRecorded(otherFake, 'idem-other', OTHER_SCOPE);
  const otherRemote = createRemote();
  const empty = await createPump(otherFake, otherRemote.remote).dispatchPending(5);
  assert.equal(empty.outcomes.length, 0);
  assert.equal(otherRemote.calls.length, 0);
  assert.equal((otherFake.tables.explicit_decision_outbox as Row[])[0]?.state, 'PENDING');
});

test('批次异常回滚：前件已 ACK 保留、错回执件 PENDING 且错误上抛', async () => {
  const fake = createFakeDb();
  const first = seedRecorded(fake, 'idem-1');
  const second = seedRecorded(fake, 'idem-2');
  const firstId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, first.record.evidenceId);
  const secondId = outboxIdOf(fake, EXPLICIT_DECISION_EVENT_RECORDED, second.record.evidenceId);
  outboxRow(fake, firstId).outbox_event_id = 'a-first';
  outboxRow(fake, secondId).outbox_event_id = 'b-second';
  const { remote, calls } = createRemote((envelope) => (
    envelope.eventId === 'b-second' ? receiptOf(envelope, { accepted: false, errorCode: 'X' }) : receiptOf(envelope)
  ));
  const caught = await rejectionOf(() => createPump(fake, remote).dispatchPending(5));
  assert.equal((caught as Error).message, `${EXPLICIT_DECISION_RECEIPT_INVALID}:X`);
  assert.equal(calls.length, 2);
  assert.equal(outboxRow(fake, 'a-first').state, 'DELIVERED');
  assert.equal(outboxRow(fake, 'b-second').state, 'PENDING');
});

test('构造期封闭：非真 store 拒、坏绑定/坏四域/坏远端/坏时钟均拒', () => {
  const fake = createFakeDb();
  const { remote } = createRemote();
  assert.throws(() => createExplicitDecisionDispatchPump({ store: fake.db, scope: SCOPE, remote }));
  assert.throws(() => createExplicitDecisionDispatchPump({ store: fake.db, scope: SCOPE, remote, clock: () => ACK_NOW }));
  assert.throws(() => createExplicitDecisionDispatchPumpFromBinding({ binding: null, scope: SCOPE, remote }));
  assert.throws(() => createExplicitDecisionDispatchPumpFromBinding({
    binding: { connection: fake.db, transaction: fake.db.transaction }, scope: { ...SCOPE, orgId: '' }, remote,
  }));
  assert.throws(() => createExplicitDecisionDispatchPumpFromBinding({
    binding: { connection: fake.db, transaction: fake.db.transaction }, scope: SCOPE, remote: {},
  }));
  assert.throws(() => createExplicitDecisionDispatchPumpFromBinding({
    binding: { connection: fake.db, transaction: fake.db.transaction }, scope: SCOPE, remote, clock: 'now',
  }));
});
