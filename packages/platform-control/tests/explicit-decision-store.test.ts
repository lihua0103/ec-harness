/** EL-09/DEC1A 普通决策显式账：无库合同正反例（假 db 记录 SQL/参数、模拟事务回滚/ON CONFLICT/唯一约束）
 *  + 迁移与就绪哨兵断言。覆盖：事务缺失拒、失败回滚、同键竞争、域隔离、撤回锁原件、真实 receipt 绑定、
 *  动态核撤回、ack 时序、原子失败不吞。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { PlatformError } from '../src/registry.js';
import {
  createExplicitDecisionStore,
  explicitDecisionOutboxIdOf,
  EXPLICIT_DECISION_CONFLICT,
  EXPLICIT_DECISION_INVALID,
  EXPLICIT_DECISION_NOT_ELIGIBLE,
  EXPLICIT_DECISION_NOT_FOUND,
  EXPLICIT_DECISION_PARENT_WAIT_MARKER,
  EXPLICIT_DECISION_ROW_INVALID,
  type BindExplicitDecisionReceiptInput,
  type ExplicitDecisionInput,
  type ExplicitDecisionScope,
  type ExplicitDecisionTrusted,
  type RetractExplicitDecisionInput,
  type ServerExplicitDecisionAppendInput,
  type ServerExplicitDecisionRetractInput,
} from '../src/delivery/explicit-decision-store.js';
import { EXPLICIT_DECISION_DELIVERY_INVALID } from '../src/delivery/explicit-decision-transport.js';

type Row = Record<string, unknown>;
interface FakeCall { sql: string; params: unknown[] }
interface FakeOptions {
  failInsertOn?: string;
  onForUpdateSelect?: (sql: string, params: unknown[], tables: Record<string, Row[]>) => void;
}

const createFakeDb = (options: FakeOptions = {}) => {
  let tables: Record<string, Row[]> = {
    explicit_decisions: [],
    explicit_decision_outbox: [],
    explicit_decision_receipt_links: [],
    delivery_final_receipts: [],
  };
  const calls: FakeCall[] = [];
  const unique23505 = () => Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
  const foreign23503 = () => Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' });

  const insertRow = (sql: string, params: unknown[]): Row | undefined => {
    const match = /^INSERT INTO (\w+)\(([^)]+)\) VALUES\(/.exec(sql);
    if (!match) throw new Error(`unsupported insert: ${sql}`);
    const table = match[1] as string;
    const columns = (match[2] as string).split(',').map((column) => column.trim());
    const onConflict = sql.includes('ON CONFLICT DO NOTHING RETURNING');
    const returningMatch = / RETURNING (\w+)$/.exec(sql);
    if (options.failInsertOn === table) throw new Error(`simulated insert failure: ${table}`);
    const row: Row = {};
    columns.forEach((column, index) => { row[column] = params[index]; });
    const rows = tables[table] as Row[];
    let conflict = false;
    if (table === 'explicit_decisions') {
      conflict = rows.some((item) => item.evidence_id === row.evidence_id)
        || rows.some((item) => item.tenant_id === row.tenant_id && item.project_id === row.project_id
          && item.org_id === row.org_id && item.region_id === row.region_id
          && item.idempotency_key === row.idempotency_key)
        || (row.retracts_evidence_id !== null && rows.some((item) => item.tenant_id === row.tenant_id
          && item.project_id === row.project_id && item.org_id === row.org_id && item.region_id === row.region_id
          && item.retracts_evidence_id === row.retracts_evidence_id));
    } else if (table === 'explicit_decision_outbox') {
      if (!(tables.explicit_decisions as Row[]).some((item) => item.tenant_id === row.tenant_id
        && item.project_id === row.project_id && item.org_id === row.org_id && item.region_id === row.region_id
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => item.tenant_id === row.tenant_id && item.project_id === row.project_id
        && item.org_id === row.org_id && item.region_id === row.region_id
        && item.outbox_event_id === row.outbox_event_id)
        || rows.some((item) => item.tenant_id === row.tenant_id && item.project_id === row.project_id
          && item.org_id === row.org_id && item.region_id === row.region_id
          && item.evidence_id === row.evidence_id && item.event_type === row.event_type)
        || rows.some((item) => item.tenant_id === row.tenant_id && item.project_id === row.project_id
          && item.org_id === row.org_id && item.region_id === row.region_id
          && item.idempotency_key === row.idempotency_key && item.event_type === row.event_type);
    } else if (table === 'explicit_decision_receipt_links') {
      if (!(tables.explicit_decisions as Row[]).some((item) => item.tenant_id === row.tenant_id
        && item.project_id === row.project_id && item.org_id === row.org_id && item.region_id === row.region_id
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => item.tenant_id === row.tenant_id && item.project_id === row.project_id
        && item.org_id === row.org_id && item.region_id === row.region_id
        && item.evidence_id === row.evidence_id)
        || rows.some((item) => item.receipt_id === row.receipt_id);
    } else {
      throw new Error(`unknown table: ${table}`);
    }
    if (conflict) {
      if (onConflict) return undefined;
      throw unique23505();
    }
    rows.push(row);
    if (returningMatch === null) return { changes: 1 };
    return { [returningMatch[1] as string]: row[returningMatch[1] as string] };
  };

  const selectRows = (sql: string, params: unknown[]): Row[] => {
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
      const [tenantId, projectId, orgId, regionId, outboxEventId] = params.slice(1);
      const rows = tables.explicit_decision_outbox as Row[];
      const hit = rows.find((row) => row.tenant_id === tenantId && row.project_id === projectId
        && row.org_id === orgId && row.region_id === regionId && row.outbox_event_id === outboxEventId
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
      db.transactionDepth += 1;
      try {
        const result = fn();
        db.transactionDepth -= 1;
        return result;
      } catch (error) {
        tables = snapshot;
        db.transactionDepth -= 1;
        throw error;
      }
    },
    prepare(sql: string) {
      const compact = sql.replace(/\s+/g, ' ').trim();
      return {
        run(...params: unknown[]) {
          calls.push({ sql: compact, params });
          if (compact.startsWith('INSERT INTO ')) {
            const result = insertRow(compact, params);
            return result ?? { changes: 0 };
          }
          if (compact.startsWith('UPDATE ')) return updateRow(compact, params);
          throw new Error(`unsupported run: ${compact}`);
        },
        get(...params: unknown[]) {
          calls.push({ sql: compact, params });
          if (compact.startsWith('INSERT INTO ')) return insertRow(compact, params);
          if (compact.startsWith('UPDATE ')) return updateRow(compact, params);
          if (compact.endsWith(' FOR UPDATE')) options.onForUpdateSelect?.(compact, params, tables);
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
    db: db as unknown as PgConnection & { transaction<T>(fn: () => T): T },
    get tables() { return tables; },
    calls,
  };
};

const SCOPE: ExplicitDecisionScope = {
  tenantId: 'tenant-1',
  projectId: 'project-1',
  orgId: 'org-1',
  regionId: 'region-1',
};
const OTHER_SCOPE: ExplicitDecisionScope = { ...SCOPE, tenantId: 'tenant-2' };
const NOW = '2026-12-23T01:00:00.000Z';
const TRUSTED: ExplicitDecisionTrusted = { actorId: 'actor-1', roleId: 'clinician', now: NOW };
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const decisionInput = (overrides: Partial<ExplicitDecisionInput> = {}): ExplicitDecisionInput => ({
  schemaVersion: 'decision-evidence/v1',
  evidenceId: 'ev-1',
  idempotencyKey: 'idem-1',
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
  observedAt: '2026-12-23T00:00:00.000Z',
  sourceEventId: 'src-1',
  state: 'ACTIVE',
  ...overrides,
});

const retractInput = (overrides: Partial<RetractExplicitDecisionInput> = {}): RetractExplicitDecisionInput => ({
  evidenceId: 'ev-2',
  idempotencyKey: 'idem-2',
  retractsEvidenceId: 'ev-1',
  observedAt: '2026-12-23T00:30:00.000Z',
  sourceEventId: 'src-2',
  ...overrides,
});

const bindInput = (overrides: Record<string, unknown> = {}) => ({
  evidenceId: 'ev-1',
  receiptId: 'rcpt-1',
  runId: 'run-1',
  artifactId: 'artifact-1',
  version: 'v1',
  revision: 3,
  sha256: SHA_A,
  boundAt: '2026-12-23T01:30:00.000Z',
  ...overrides,
});

const receiptPayload = (overrides: Record<string, unknown> = {}) => ({
  receiptId: 'rcpt-1',
  receiptType: 'final',
  state: 'ACTIVE',
  producerRunId: 'run-1',
  artifactId: 'artifact-1',
  revision: 7,
  identity: { tenantId: 'tenant-1', projectId: 'project-1', artifactId: 'artifact-1', revision: 7 },
  artifact: { path: 'out/final.json', sha256: SHA_A, sizeBytes: 10, mediaType: 'application/json' },
  scope: { orgId: 'org-1', regionId: 'region-1', projectId: 'project-1', sceneId: 'scene-1', formationVersion: '1' },
  createdAt: '2026-12-23T01:30:00.000Z',
  ...overrides,
});

const seedReceipt = (
  fake: ReturnType<typeof createFakeDb>,
  overrides: Row = {},
  payloadOverrides: Record<string, unknown> = {},
) => {
  (fake.tables.delivery_final_receipts as Row[]).push({
    receipt_id: 'rcpt-1',
    tenant_id: SCOPE.tenantId,
    project_id: SCOPE.projectId,
    artifact_id: 'artifact-1',
    revision: 7,
    state: 'ACTIVE',
    producer_run_id: 'run-1',
    artifact_sha256: SHA_A,
    created_at: '2026-12-23T01:30:00.000Z',
    payload: JSON.stringify(receiptPayload(payloadOverrides)),
    ...overrides,
  });
};

const expectPlatformError = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof PlatformError);
    assert.equal(error.code, code);
    return true;
  });
};

test('append 正例：事务内原件 + 同连接独立 PENDING outbox，不混签发队列、不自开事务', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const result = fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  assert.equal(result.duplicate, false);
  assert.equal(result.record.evidenceId, 'ev-1');
  assert.equal(result.record.actorId, 'actor-1');
  assert.equal(result.record.roleId, 'clinician');
  assert.equal(result.record.state, 'ACTIVE');
  assert.equal(fake.tables.explicit_decisions?.length, 1);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 1);
  const outboxRow = fake.tables.explicit_decision_outbox?.[0] as Row;
  assert.equal(outboxRow.outbox_event_id, explicitDecisionOutboxIdOf('ev-1'));
  assert.equal(outboxRow.event_type, 'explicit-decision.recorded.v1');
  assert.equal(outboxRow.state, 'PENDING');
  assert.equal(outboxRow.delivered_at, null);
  assert.equal(outboxRow.idempotency_key, 'idem-1');
  assert.deepEqual(JSON.parse(String(outboxRow.payload)), result.record);
  const insertCalls = fake.calls.filter((call) => call.sql.startsWith('INSERT INTO '));
  assert.equal(insertCalls.length, 2);
  assert.equal(insertCalls[0]?.sql.includes('INSERT INTO explicit_decisions('), true);
  assert.equal(insertCalls[0]?.sql.endsWith('ON CONFLICT DO NOTHING RETURNING evidence_id'), true);
  assert.equal(insertCalls[1]?.sql.includes('INSERT INTO explicit_decision_outbox('), true);
  assert.equal(insertCalls[1]?.sql.endsWith('ON CONFLICT DO NOTHING RETURNING outbox_event_id'), true);
  assert.equal(fake.calls.some((call) => /^(BEGIN|COMMIT|ROLLBACK)/i.test(call.sql)), false);
  assert.equal(fake.calls.some((call) => call.sql.includes('delivery_outbox')), false);
  assert.equal(fake.calls.some((call) => /^(UPDATE|DELETE)\b/i.test(call.sql)), false);
  const pending = store.listPendingOutbox(SCOPE);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.outboxEventId, explicitDecisionOutboxIdOf('ev-1'));
  assert.equal(store.listPendingOutbox(OTHER_SCOPE).length, 0);
  assert.equal(store.getDecision(OTHER_SCOPE, 'ev-1'), undefined);
  assert.deepEqual(store.listDecisions(OTHER_SCOPE), []);
  assert.equal(store.getDecision(SCOPE, 'ev-1')?.decision, 'ADOPTED');
});

test('事务缺失拒：未开事务时 append/retract/ack/bind 均 fail-closed 且零 SQL 写入', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  expectPlatformError(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED), EXPLICIT_DECISION_INVALID);
  expectPlatformError(() => store.retractDecision(SCOPE, retractInput(), TRUSTED), EXPLICIT_DECISION_INVALID);
  expectPlatformError(
    () => store.acknowledgeOutbox(SCOPE, explicitDecisionOutboxIdOf('ev-1'), '2026-12-23T02:00:00.000Z'),
    EXPLICIT_DECISION_INVALID,
  );
  seedReceipt(fake);
  expectPlatformError(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' }), EXPLICIT_DECISION_INVALID);
  assert.equal(fake.calls.some((call) => call.sql.startsWith('INSERT INTO ')), false);
  assert.equal(fake.tables.explicit_decisions?.length, 0);
  assert.equal(fake.tables.explicit_decision_receipt_links?.length, 0);
});

test('失败回滚：事务内出站/绑定插入失败原样上抛、回滚不留半成品，无自开事务', () => {
  const failFake = createFakeDb({ failInsertOn: 'explicit_decision_outbox' });
  const failStore = createExplicitDecisionStore(failFake.db);
  assert.throws(
    () => failFake.db.transaction(() => failStore.appendDecision(SCOPE, decisionInput(), TRUSTED)),
    /simulated insert failure/,
  );
  const insertSqls = failFake.calls.map((call) => call.sql).filter((sql) => sql.startsWith('INSERT INTO '));
  assert.equal(insertSqls[0]?.startsWith('INSERT INTO explicit_decisions('), true);
  assert.equal(insertSqls[1]?.startsWith('INSERT INTO explicit_decision_outbox('), true);
  assert.equal(failFake.calls.some((call) => /^(BEGIN|COMMIT|ROLLBACK)/i.test(call.sql)), false);
  assert.equal(failFake.tables.explicit_decisions?.length, 0);
  assert.equal(failFake.tables.explicit_decision_outbox?.length, 0);
  const linkFake = createFakeDb({ failInsertOn: 'explicit_decision_receipt_links' });
  const linkStore = createExplicitDecisionStore(linkFake.db);
  seedReceipt(linkFake);
  assert.throws(
    () => linkFake.db.transaction(() => {
      linkStore.appendDecision(SCOPE, decisionInput(), TRUSTED);
      linkStore.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' });
    }),
    /simulated insert failure/,
  );
  assert.equal(linkFake.tables.explicit_decision_receipt_links?.length, 0);
  assert.equal(linkFake.tables.explicit_decisions?.length, 0);
});

test('同键竞争/幂等：同键同内容回原件（含换 evidenceId），异内容/撞 evidenceId 泛化冲突不泄露他域', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const first = fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  const replay = fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput({ evidenceId: 'ev-other' }), TRUSTED));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.evidenceId, first.record.evidenceId);
  assert.equal(replay.record.evidenceId, 'ev-1');
  assert.equal(fake.tables.explicit_decisions?.length, 1);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 1);
  expectPlatformError(
    () => fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput({ rationale: '内容不同的改写' }), TRUSTED)),
    EXPLICIT_DECISION_CONFLICT,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput({ idempotencyKey: 'idem-other' }), TRUSTED)),
    EXPLICIT_DECISION_CONFLICT,
  );
  // 他域同 evidenceId：域内查重无结果 → 泛化冲突，不暴露他域存在
  expectPlatformError(
    () => fake.db.transaction(() => store.appendDecision(OTHER_SCOPE, decisionInput({ idempotencyKey: 'idem-2' }), TRUSTED)),
    EXPLICIT_DECISION_CONFLICT,
  );
  assert.equal(fake.tables.explicit_decisions?.length, 1);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 1);
  const scoped = fake.calls.filter((call) => call.sql.includes('WHERE evidence_id=?'));
  assert.equal(scoped.length, 0);
});

test('撤回：事务内锁原件、另插 RETRACTED 行、原点不改、幂等重放与同域冲突', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  const originalRowBefore = { ...(fake.tables.explicit_decisions?.[0] as Row) };
  const retracted = fake.db.transaction(() => store.retractDecision(SCOPE, retractInput({ correctionId: 'corr-1' }), TRUSTED));
  assert.equal(retracted.duplicate, false);
  assert.equal(retracted.record.state, 'RETRACTED');
  assert.equal(retracted.record.decision, 'ADOPTED');
  assert.equal(retracted.record.retractsEvidenceId, 'ev-1');
  assert.equal(retracted.record.correctionId, 'corr-1');
  assert.deepEqual(fake.tables.explicit_decisions?.[0], originalRowBefore);
  assert.equal(fake.tables.explicit_decisions?.length, 2);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 2);
  const lockCall = fake.calls.find((call) => call.sql.includes('FROM explicit_decisions WHERE')
    && call.sql.endsWith('FOR UPDATE') && call.sql.includes('evidence_id=?')
    && call.params[4] === 'ev-1' && call.params[0] === SCOPE.tenantId && call.params[3] === SCOPE.regionId);
  assert.ok(lockCall);
  assert.equal(store.isRetracted(SCOPE, 'ev-1'), true);
  assert.equal(store.isRetracted(SCOPE, 'ev-2'), false);
  assert.equal(store.isRetracted(OTHER_SCOPE, 'ev-1'), false);
  const replay = fake.db.transaction(() => store.retractDecision(SCOPE, retractInput({ correctionId: 'corr-1' }), TRUSTED));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.evidenceId, 'ev-2');
  assert.equal(fake.tables.explicit_decisions?.length, 2);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 2);
  expectPlatformError(
    () => fake.db.transaction(() => store.retractDecision(
      SCOPE, retractInput({ evidenceId: 'ev-3', idempotencyKey: 'idem-3', sourceEventId: 'src-3' }), TRUSTED,
    )),
    EXPLICIT_DECISION_CONFLICT,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.retractDecision(
      SCOPE, retractInput({ idempotencyKey: 'idem-2', rationale: '内容不同的改写' }), TRUSTED,
    )),
    EXPLICIT_DECISION_CONFLICT,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.retractDecision(OTHER_SCOPE, retractInput({ idempotencyKey: 'idem-x' }), TRUSTED)),
    EXPLICIT_DECISION_NOT_FOUND,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.retractDecision(
      SCOPE, retractInput({ evidenceId: 'ev-9', idempotencyKey: 'idem-9' }), { ...TRUSTED, roleId: 'other-role' },
    )),
    EXPLICIT_DECISION_INVALID,
  );
});

test('撤回严格晚于原件观察时刻；原件缺同域 recorded outbox 拒；重放不新增', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  // 同时点/更早一律拒
  expectPlatformError(
    () => fake.db.transaction(() => store.retractDecision(
      SCOPE, retractInput({ observedAt: '2026-12-23T00:00:00.000Z' }), TRUSTED,
    )),
    EXPLICIT_DECISION_INVALID,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.retractDecision(
      SCOPE, retractInput({ observedAt: '2026-12-22T23:59:59.999Z' }), TRUSTED,
    )),
    EXPLICIT_DECISION_INVALID,
  );
  // 原件同域 recorded outbox 缺失拒（不造孤儿撤回）
  const noParent = createFakeDb();
  const noParentStore = createExplicitDecisionStore(noParent.db);
  noParent.db.transaction(() => noParentStore.appendDecision(SCOPE, decisionInput(), TRUSTED));
  const outboxRows = noParent.tables.explicit_decision_outbox as Row[];
  outboxRows.splice(0, outboxRows.length);
  expectPlatformError(
    () => noParent.db.transaction(() => noParentStore.retractDecision(SCOPE, retractInput(), TRUSTED)),
    EXPLICIT_DECISION_CONFLICT,
  );
  assert.equal(noParent.tables.explicit_decisions?.length, 1);
  assert.equal(noParent.tables.explicit_decision_outbox?.length, 0);
  // 正常撤回与重放
  const ok = fake.db.transaction(() => store.retractDecision(SCOPE, retractInput(), TRUSTED));
  assert.equal(ok.duplicate, false);
  const replay = fake.db.transaction(() => store.retractDecision(SCOPE, retractInput(), TRUSTED));
  assert.equal(replay.duplicate, true);
  assert.equal(fake.tables.explicit_decisions?.length, 2);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 2);
});

test('作用域：四项非空的域隔离读写；未知键/外部伪造角色/非初态一律拒', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  assert.equal(store.getDecision(SCOPE, 'ev-1')?.evidenceId, 'ev-1');
  assert.equal(store.getDecision({ ...SCOPE, regionId: 'region-2' }, 'ev-1'), undefined);
  for (const field of ['tenantId', 'projectId', 'orgId', 'regionId'] as const) {
    const broken = { ...SCOPE, [field]: '  ' };
    expectPlatformError(() => store.appendDecision(broken, decisionInput({ evidenceId: 'ev-bad' }), TRUSTED), EXPLICIT_DECISION_INVALID);
    expectPlatformError(() => store.listDecisions(broken), EXPLICIT_DECISION_INVALID);
    expectPlatformError(() => store.listPendingOutbox(broken), EXPLICIT_DECISION_INVALID);
  }
  const withPayload = { ...decisionInput({ evidenceId: 'ev-x', idempotencyKey: 'idem-x' }), payload: '任意' } as unknown as ExplicitDecisionInput;
  expectPlatformError(() => store.appendDecision(SCOPE, withPayload, TRUSTED), EXPLICIT_DECISION_INVALID);
  const withRole = { ...decisionInput({ evidenceId: 'ev-x', idempotencyKey: 'idem-x' }), roleId: 'forged' } as unknown as ExplicitDecisionInput;
  expectPlatformError(() => store.appendDecision(SCOPE, withRole, TRUSTED), EXPLICIT_DECISION_INVALID);
  expectPlatformError(
    () => store.appendDecision(SCOPE, decisionInput({ evidenceId: 'ev-x', idempotencyKey: 'idem-x', state: 'RETRACTED' }), TRUSTED),
    EXPLICIT_DECISION_INVALID,
  );
  expectPlatformError(
    () => store.appendDecision(SCOPE, decisionInput({
      evidenceId: 'ev-x', idempotencyKey: 'idem-x',
      nextRoundCheck: { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PASSED' },
    }), TRUSTED),
    EXPLICIT_DECISION_INVALID,
  );
  expectPlatformError(
    () => store.appendDecision(SCOPE, decisionInput({ evidenceId: 'ev-x', idempotencyKey: 'idem-x', projectId: 'project-2' }), TRUSTED),
    EXPLICIT_DECISION_INVALID,
  );
  expectPlatformError(
    () => store.appendDecision(SCOPE, decisionInput({ evidenceId: 'ev-x', idempotencyKey: 'idem-x', observedAt: '2026-12-23T02:00:00.000Z' }), TRUSTED),
    EXPLICIT_DECISION_INVALID,
  );
  expectPlatformError(
    () => store.appendDecision(SCOPE, decisionInput({ evidenceId: 'ev-x', idempotencyKey: 'idem-x', rationale: '见 /home/user/secret' }), TRUSTED),
    EXPLICIT_DECISION_INVALID,
  );
  expectPlatformError(
    () => store.appendDecision(SCOPE, decisionInput({ evidenceId: 'ev-x', idempotencyKey: 'idem-x' }), { ...TRUSTED, actorId: '' }),
    EXPLICIT_DECISION_INVALID,
  );
});

test('出站：按域读 PENDING、同事件 ID 确认幂等、ack 倒序拒、错域不命中', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  const eventId = explicitDecisionOutboxIdOf('ev-1');
  assert.equal(store.listPendingOutbox(SCOPE).length, 1);
  expectPlatformError(
    () => fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, 'missing-event', '2026-12-23T02:00:00.000Z')),
    EXPLICIT_DECISION_NOT_FOUND,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.acknowledgeOutbox(OTHER_SCOPE, eventId, '2026-12-23T02:00:00.000Z')),
    EXPLICIT_DECISION_NOT_FOUND,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, eventId, '2026-12-22T23:59:59.999Z')),
    EXPLICIT_DECISION_INVALID,
  );
  assert.equal(store.listPendingOutbox(SCOPE).length, 1);
  const ack = fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, eventId, '2026-12-23T02:00:00.000Z'));
  assert.equal(ack.duplicate, false);
  assert.equal(ack.event.state, 'DELIVERED');
  assert.equal(ack.event.deliveredAt, '2026-12-23T02:00:00.000Z');
  assert.equal(ack.event.outboxEventId, eventId);
  assert.equal(store.listPendingOutbox(SCOPE).length, 0);
  const again = fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, eventId, '2026-12-23T03:00:00.000Z'));
  assert.equal(again.duplicate, true);
  assert.equal(again.event.deliveredAt, '2026-12-23T02:00:00.000Z');
});

test('撤回出站因果：同刻同域父ACK前不可取/不可ACK，父ACK后放行，子ACK不早于父ACK，重复ACK不改时刻', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const T = '2026-12-23T01:00:00.000Z';
  const trusted = { ...TRUSTED, now: T };
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), trusted));
  // 撤回 evidenceId 故意字典序小于原件（ev-0 < ev-1），且服务端入账毫秒相同
  fake.db.transaction(() => store.retractDecision(SCOPE, retractInput({ evidenceId: 'ev-0' }), trusted));
  const parentEventId = explicitDecisionOutboxIdOf('ev-1');
  const childEventId = explicitDecisionOutboxIdOf('ev-0');
  assert.equal(childEventId < parentEventId, true);
  // 父未ACK：即使同刻且子ID字典序更小，子事件不可取
  const pending1 = store.listPendingOutbox(SCOPE);
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0]?.outboxEventId, parentEventId);
  assert.equal(pending1[0]?.eventType, 'explicit-decision.recorded.v1');
  // 逆序ACK拒
  expectPlatformError(
    () => fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, childEventId, '2026-12-23T02:00:00.000Z')),
    EXPLICIT_DECISION_CONFLICT,
  );
  const parentAck = fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, parentEventId, '2026-12-23T01:30:00.000Z'));
  assert.equal(parentAck.event.state, 'DELIVERED');
  // 父ACK后撤回才可取
  const pending2 = store.listPendingOutbox(SCOPE);
  assert.equal(pending2.length, 1);
  assert.equal(pending2[0]?.outboxEventId, childEventId);
  assert.equal(pending2[0]?.eventType, 'explicit-decision.retracted.v1');
  // 子ACK早于服务端入账/父ACK时刻拒；等于父ACK时刻可ACK
  expectPlatformError(
    () => fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, childEventId, '2026-12-23T01:29:59.999Z')),
    EXPLICIT_DECISION_INVALID,
  );
  const childAck = fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, childEventId, '2026-12-23T01:30:00.000Z'));
  assert.equal(childAck.event.state, 'DELIVERED');
  assert.equal(childAck.event.deliveredAt, '2026-12-23T01:30:00.000Z');
  // 重复ACK不改时刻
  const again = fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, childEventId, '2026-12-23T03:00:00.000Z'));
  assert.equal(again.duplicate, true);
  assert.equal(again.event.deliveredAt, '2026-12-23T01:30:00.000Z');
  assert.equal(store.listPendingOutbox(SCOPE).length, 0);
});

test('撤回出站隔域/缺域：父 recorded 行错域或空域=缺父映射非未投递，listPending/读层/ACK 一律显式冲突', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const trusted = { ...TRUSTED, now: '2026-12-23T01:00:00.000Z' };
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), trusted));
  fake.db.transaction(() => store.retractDecision(SCOPE, retractInput({ evidenceId: 'ev-0' }), trusted));
  const parentRow = (fake.tables.explicit_decision_outbox as Row[]).find((row) => row.evidence_id === 'ev-1') as Row;
  const childId = explicitDecisionOutboxIdOf('ev-0');
  parentRow.region_id = 'region-2';
  // DEC1C4B1A：缺父（错域/缺行/错绑）不是正常未投递——不再静默跳过，逐入口显式冲突。
  expectPlatformError(() => store.listPendingOutbox(SCOPE), EXPLICIT_DECISION_CONFLICT);
  expectPlatformError(
    () => fake.db.transaction(() => store.getOutboxEvent(SCOPE, childId)),
    EXPLICIT_DECISION_CONFLICT,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, childId, '2026-12-23T02:00:00.000Z')),
    EXPLICIT_DECISION_CONFLICT,
  );
  parentRow.region_id = SCOPE.regionId;
  parentRow.org_id = '';
  expectPlatformError(() => store.listPendingOutbox(SCOPE), EXPLICIT_DECISION_CONFLICT);
  expectPlatformError(
    () => fake.db.transaction(() => store.getOutboxEvent(SCOPE, childId)),
    EXPLICIT_DECISION_CONFLICT,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, childId, '2026-12-23T02:00:00.000Z')),
    EXPLICIT_DECISION_CONFLICT,
  );
});

test('DEC1C4B1A 读层：两类事件锁内还原真实原件，只读幂等、缺事务拒、父未ACK不放行', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  expectPlatformError(
    () => store.getOutboxEvent(SCOPE, explicitDecisionOutboxIdOf('ev-1')),
    EXPLICIT_DECISION_INVALID,
  );
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  const parentEventId = explicitDecisionOutboxIdOf('ev-1');
  const recorded = fake.db.transaction(() => store.getOutboxEvent(SCOPE, parentEventId));
  assert.equal(recorded.event.eventType, 'explicit-decision.recorded.v1');
  assert.equal(recorded.record.evidenceId, 'ev-1');
  assert.equal(recorded.record.roleId, 'clinician');
  assert.equal(recorded.retracts, undefined);
  // 只读幂等：同事务重复读结果一致，无写 SQL、表状态不变
  const before = JSON.stringify(fake.tables);
  const callsBefore = fake.calls.length;
  const again = fake.db.transaction(() => store.getOutboxEvent(SCOPE, parentEventId));
  assert.deepEqual(again, recorded);
  assert.equal(JSON.stringify(fake.tables), before);
  assert.equal(fake.calls.slice(callsBefore).some((call) => /^(INSERT INTO|UPDATE) /.test(call.sql)), false);
  // 父未 DELIVERED：撤回子事件不放行（父在而未确认=未投递，listPending 留待）
  fake.db.transaction(() => store.retractDecision(SCOPE, retractInput(), TRUSTED));
  const childEventId = explicitDecisionOutboxIdOf('ev-2');
  expectPlatformError(
    () => fake.db.transaction(() => store.getOutboxEvent(SCOPE, childEventId)),
    EXPLICIT_DECISION_CONFLICT,
  );
  assert.equal(store.listPendingOutbox(SCOPE).some((event) => event.outboxEventId === childEventId), false);
  // 父 ACK 后：读层连同被撤回原件与已 DELIVERED 父事件一并还原
  fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, parentEventId, '2026-12-23T02:00:00.000Z'));
  const retracted = fake.db.transaction(() => store.getOutboxEvent(SCOPE, childEventId));
  assert.equal(retracted.event.eventType, 'explicit-decision.retracted.v1');
  assert.equal(retracted.record.evidenceId, 'ev-2');
  assert.equal(retracted.record.retractsEvidenceId, 'ev-1');
  assert.equal(retracted.retracts?.record.evidenceId, 'ev-1');
  assert.equal(retracted.retracts?.parentEvent.state, 'DELIVERED');
  assert.equal(retracted.retracts?.parentEvent.outboxEventId, parentEventId);
});

test('DEC1C4B1A 读层反例：错域/缺事件/损坏/错绑/缺原件/缺父显式冲突，不回填不改状态', () => {
  // 每例全新账本（失败事务会以快照重指 tables，不跨失败事务复用行引用）
  const seed = () => {
    const fake = createFakeDb();
    const store = createExplicitDecisionStore(fake.db);
    fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
    fake.db.transaction(() => store.retractDecision(SCOPE, retractInput(), TRUSTED));
    fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, explicitDecisionOutboxIdOf('ev-1'), '2026-12-23T02:00:00.000Z'));
    return { fake, store };
  };
  const assertReadRejected = (
    mutate: (fake: ReturnType<typeof createFakeDb>) => void,
    act: (store: ReturnType<typeof createExplicitDecisionStore>, fake: ReturnType<typeof createFakeDb>) => unknown,
    code: string,
  ): void => {
    const { fake, store } = seed();
    mutate(fake);
    const before = JSON.stringify(fake.tables);
    expectPlatformError(() => act(store, fake), code);
    assert.equal(JSON.stringify(fake.tables), before);
  };
  assertReadRejected(
    () => {},
    (store, fake) => fake.db.transaction(() => store.getOutboxEvent(OTHER_SCOPE, explicitDecisionOutboxIdOf('ev-1'))),
    EXPLICIT_DECISION_NOT_FOUND,
  );
  assertReadRejected(
    () => {},
    (store, fake) => fake.db.transaction(() => store.getOutboxEvent(SCOPE, 'missing-event')),
    EXPLICIT_DECISION_NOT_FOUND,
  );
  // 损坏：出站 payload 与同域原件不一致拒
  assertReadRejected(
    (fake) => { ((fake.tables.explicit_decision_outbox as Row[]).find((row) => row.evidence_id === 'ev-1') as Row).payload = '{"evidenceId":"ev-1"}'; },
    (store, fake) => fake.db.transaction(() => store.getOutboxEvent(SCOPE, explicitDecisionOutboxIdOf('ev-1'))),
    EXPLICIT_DECISION_CONFLICT,
  );
  // 错绑：出站幂等键与原件不一致拒
  assertReadRejected(
    (fake) => { ((fake.tables.explicit_decision_outbox as Row[]).find((row) => row.evidence_id === 'ev-1') as Row).idempotency_key = 'idem-other'; },
    (store, fake) => fake.db.transaction(() => store.getOutboxEvent(SCOPE, explicitDecisionOutboxIdOf('ev-1'))),
    EXPLICIT_DECISION_CONFLICT,
  );
  // 缺决策原件拒
  assertReadRejected(
    (fake) => {
      const rows = fake.tables.explicit_decisions as Row[];
      rows.splice(rows.findIndex((row) => row.evidence_id === 'ev-1'), 1);
    },
    (store, fake) => fake.db.transaction(() => store.getOutboxEvent(SCOPE, explicitDecisionOutboxIdOf('ev-1'))),
    EXPLICIT_DECISION_CONFLICT,
  );
  // 缺父（父 recorded 行缺失）非未投递：listPending 与读层均显式冲突
  assertReadRejected(
    (fake) => {
      const rows = fake.tables.explicit_decision_outbox as Row[];
      rows.splice(rows.findIndex((row) => row.evidence_id === 'ev-1'), 1);
    },
    (store) => store.listPendingOutbox(SCOPE),
    EXPLICIT_DECISION_CONFLICT,
  );
  assertReadRejected(
    (fake) => {
      const rows = fake.tables.explicit_decision_outbox as Row[];
      rows.splice(rows.findIndex((row) => row.evidence_id === 'ev-1'), 1);
    },
    (store, fake) => fake.db.transaction(() => store.getOutboxEvent(SCOPE, explicitDecisionOutboxIdOf('ev-2'))),
    EXPLICIT_DECISION_CONFLICT,
  );
  // 还原对照：父已 DELIVERED、子 PENDING——listPending 只含子事件，读层放行
  const { fake, store } = seed();
  const pending = store.listPendingOutbox(SCOPE);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.outboxEventId, explicitDecisionOutboxIdOf('ev-2'));
  assert.equal(fake.db.transaction(() => store.getOutboxEvent(SCOPE, explicitDecisionOutboxIdOf('ev-2'))).event.outboxEventId, explicitDecisionOutboxIdOf('ev-2'));
});

test('签发绑定：事务内 issue 后核真实 ACTIVE receipt + 锁原件；唯一精确绑定、重放同对、异对冲突', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  expectPlatformError(
    () => fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' })),
    EXPLICIT_DECISION_NOT_FOUND,
  );
  seedReceipt(fake);
  const bound = fake.db.transaction(() => {
    const result = store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' });
    // 提交前链接已存在
    assert.equal((fake.tables.explicit_decision_receipt_links ?? []).length, 1);
    return result;
  });
  assert.equal(bound.duplicate, false);
  assert.equal(bound.link.receiptId, 'rcpt-1');
  assert.equal(bound.link.boundBy, 'issuer-1');
  const receiptSelect = fake.calls.find((call) => call.sql.includes('FROM delivery_final_receipts WHERE')
    && call.sql.includes('receipt_id=? AND tenant_id=? AND project_id=?'));
  assert.ok(receiptSelect);
  const lockCall = fake.calls.find((call) => call.sql.includes('FROM explicit_decisions WHERE')
    && call.sql.endsWith('FOR UPDATE') && call.sql.includes('evidence_id=?') && call.params[4] === 'ev-1');
  assert.ok(lockCall);
  assert.equal(fake.calls.some((call) => call.sql.includes('FROM explicit_decision_receipt_links WHERE')
    && !call.sql.includes('tenant_id=? AND project_id=? AND org_id=? AND region_id=?')), false);
  assert.equal(store.getReceiptLinkByEvidence(SCOPE, 'ev-1')?.receiptId, 'rcpt-1');
  assert.equal(store.getReceiptLinkByEvidence(OTHER_SCOPE, 'ev-1'), undefined);
  const replay = fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' }));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.link.receiptId, 'rcpt-1');
  assert.equal(fake.tables.explicit_decision_receipt_links?.length, 1);
  expectPlatformError(
    () => fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput({ receiptId: 'rcpt-2' }), { actorId: 'issuer-1' })),
    EXPLICIT_DECISION_NOT_FOUND,
  );
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput({ evidenceId: 'ev-9', idempotencyKey: 'idem-9' }), TRUSTED));
  expectPlatformError(
    () => fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput({ evidenceId: 'ev-9' }), { actorId: 'issuer-1' })),
    EXPLICIT_DECISION_CONFLICT,
  );
});

test('签发资格与真实回执校验：非 ADOPTED/键不符/非 ACTIVE/错域拒；绑定后撤回动态返回 undefined', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  seedReceipt(fake);
  fake.db.transaction(() => store.appendDecision(
    SCOPE, decisionInput({ evidenceId: 'ev-rej', idempotencyKey: 'idem-rej', decision: 'REJECTED' }), TRUSTED,
  ));
  expectPlatformError(
    () => fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput({ evidenceId: 'ev-rej' }), { actorId: 'issuer-1' })),
    EXPLICIT_DECISION_NOT_ELIGIBLE,
  );
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  for (const mismatch of [
    { runId: 'run-2' }, { artifactId: 'artifact-2' }, { version: 'v2' }, { revision: 4 }, { sha256: SHA_B },
  ]) {
    expectPlatformError(
      () => fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(mismatch), { actorId: 'issuer-1' })),
      EXPLICIT_DECISION_NOT_ELIGIBLE,
    );
  }
  expectPlatformError(
    () => fake.db.transaction(() => store.bindReceipt(OTHER_SCOPE, bindInput(), { actorId: 'issuer-1' })),
    EXPLICIT_DECISION_NOT_FOUND,
  );
  assert.equal(fake.tables.explicit_decision_receipt_links?.length, 0);
  // 真实回执状态/摘要/run/域不符均拒
  (fake.tables.delivery_final_receipts?.[0] as Row).state = 'REVOKED';
  expectPlatformError(
    () => fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' })),
    EXPLICIT_DECISION_NOT_ELIGIBLE,
  );
  (fake.tables.delivery_final_receipts?.[0] as Row).state = 'ACTIVE';
  (fake.tables.delivery_final_receipts?.[0] as Row).artifact_sha256 = SHA_B;
  expectPlatformError(
    () => fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' })),
    EXPLICIT_DECISION_NOT_ELIGIBLE,
  );
  (fake.tables.delivery_final_receipts?.[0] as Row).artifact_sha256 = SHA_A;
  (fake.tables.delivery_final_receipts?.[0] as Row).payload = JSON.stringify(receiptPayload({
    scope: { orgId: 'org-1', regionId: 'region-2', projectId: 'project-1', sceneId: 'scene-1', formationVersion: '1' },
  }));
  expectPlatformError(
    () => fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' })),
    EXPLICIT_DECISION_NOT_ELIGIBLE,
  );
  (fake.tables.delivery_final_receipts?.[0] as Row).payload = JSON.stringify(receiptPayload());
  fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' }));
  assert.equal(store.getReceiptLinkByEvidence(SCOPE, 'ev-1')?.receiptId, 'rcpt-1');
  fake.db.transaction(() => store.retractDecision(SCOPE, retractInput(), TRUSTED));
  assert.equal(store.getReceiptLinkByEvidence(SCOPE, 'ev-1'), undefined);
  expectPlatformError(
    () => fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' })),
    EXPLICIT_DECISION_NOT_ELIGIBLE,
  );
});

test('签发绑定流水交叉核对：三轴不同合法，SQL/顶层/identity 流水逐处篡改拒', () => {
  const assertTamperRejected = (mutate: (fake: ReturnType<typeof createFakeDb>) => void): void => {
    const fake = createFakeDb();
    const store = createExplicitDecisionStore(fake.db);
    fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
    seedReceipt(fake);
    mutate(fake);
    expectPlatformError(
      () => fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' })),
      EXPLICIT_DECISION_NOT_ELIGIBLE,
    );
    assert.equal(fake.tables.explicit_decision_receipt_links?.length, 0);
  };
  // 三轴不同合法：decision.target.revision=3、知识 revision=2、回执流水=7
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  seedReceipt(fake);
  const bound = fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' }));
  assert.equal(bound.link.revision, 3);
  assert.equal(bound.link.boundAt, '2026-12-23T01:30:00.000Z');
  const payload = JSON.parse(String((fake.tables.delivery_final_receipts?.[0] as Row).payload)) as Row;
  assert.equal(payload.revision, 7);
  assert.equal((payload.identity as Row).revision, 7);
  // 三处流水分别篡改均拒
  assertTamperRejected((f) => { (f.tables.delivery_final_receipts?.[0] as Row).revision = 8; });
  assertTamperRejected((f) => {
    (f.tables.delivery_final_receipts?.[0] as Row).payload = JSON.stringify(receiptPayload({ revision: 8 }));
  });
  assertTamperRejected((f) => {
    (f.tables.delivery_final_receipts?.[0] as Row).payload = JSON.stringify(receiptPayload({
      identity: { tenantId: 'tenant-1', projectId: 'project-1', artifactId: 'artifact-1', revision: 8 },
    }));
  });
  assertTamperRejected((f) => { (f.tables.delivery_final_receipts?.[0] as Row).revision = 0; });
  assertTamperRejected((f) => {
    (f.tables.delivery_final_receipts?.[0] as Row).payload = JSON.stringify(receiptPayload({ revision: undefined }));
  });
  assertTamperRejected((f) => {
    (f.tables.delivery_final_receipts?.[0] as Row).payload = JSON.stringify(receiptPayload({
      identity: { tenantId: 'tenant-1', projectId: 'project-1', artifactId: 'artifact-1' },
    }));
  });
  assert.equal(store.getReceiptLinkByEvidence(SCOPE, 'ev-1')?.receiptId, 'rcpt-1');
});

test('签发绑定时刻：取回执可信 createdAt，拒伪造/早于决策/列载荷不一致，重放冲突与回滚不留半成品', () => {
  const assertRejected = (
    setup: (fake: ReturnType<typeof createFakeDb>) => void,
    input: BindExplicitDecisionReceiptInput,
    code: string,
  ): void => {
    const fake = createFakeDb();
    const store = createExplicitDecisionStore(fake.db);
    fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
    seedReceipt(fake);
    setup(fake);
    const before = JSON.stringify(fake.tables);
    expectPlatformError(() => fake.db.transaction(() => store.bindReceipt(SCOPE, input, { actorId: 'issuer-1' })), code);
    assert.equal(JSON.stringify(fake.tables), before);
    assert.equal(fake.tables.explicit_decision_receipt_links?.length, 0);
  };
  // 入参 boundAt 伪造（与回执 createdAt 不同）拒
  assertRejected(() => {}, bindInput({ boundAt: '2026-12-23T01:31:00.000Z' }), EXPLICIT_DECISION_INVALID);
  assertRejected(() => {}, bindInput({ boundAt: '2026-12-23T01:30:00.001Z' }), EXPLICIT_DECISION_INVALID);
  // SQL created_at 与 payload.createdAt 不一致/非规范均拒
  assertRejected((f) => {
    (f.tables.delivery_final_receipts?.[0] as Row).created_at = '2026-12-23T01:31:00.000Z';
  }, bindInput(), EXPLICIT_DECISION_NOT_ELIGIBLE);
  assertRejected((f) => {
    (f.tables.delivery_final_receipts?.[0] as Row).payload = JSON.stringify(
      receiptPayload({ createdAt: '2026-12-23T01:31:00.000Z' }),
    );
  }, bindInput(), EXPLICIT_DECISION_NOT_ELIGIBLE);
  assertRejected((f) => {
    (f.tables.delivery_final_receipts?.[0] as Row).created_at = '2026-12-23 01:30:00';
    (f.tables.delivery_final_receipts?.[0] as Row).payload = JSON.stringify(receiptPayload({ createdAt: '2026-12-23 01:30:00' }));
  }, bindInput(), EXPLICIT_DECISION_NOT_ELIGIBLE);
  // 同域同决策原始 recorded outbox 缺失/错型/错域/晚于签发均拒（客户端 observedAt 不能替代服务端入账）
  assertRejected((f) => {
    const rows = f.tables.explicit_decision_outbox as Row[];
    rows.splice(0, rows.length);
  }, bindInput(), EXPLICIT_DECISION_NOT_ELIGIBLE);
  assertRejected((f) => {
    (f.tables.explicit_decision_outbox?.[0] as Row).event_type = 'explicit-decision.other.v1';
  }, bindInput(), EXPLICIT_DECISION_NOT_ELIGIBLE);
  assertRejected((f) => {
    (f.tables.explicit_decision_outbox?.[0] as Row).region_id = 'region-2';
  }, bindInput(), EXPLICIT_DECISION_NOT_ELIGIBLE);
  assertRejected((f) => {
    (f.tables.explicit_decision_outbox?.[0] as Row).created_at = '2026-12-23T01:31:00.000Z';
  }, bindInput(), EXPLICIT_DECISION_NOT_ELIGIBLE);
  // 签发时刻早于决策 observedAt（2026-12-23T00:00:00.000Z）拒
  assertRejected((f) => {
    const early = '2026-12-22T23:59:59.999Z';
    (f.tables.delivery_final_receipts?.[0] as Row).created_at = early;
    (f.tables.delivery_final_receipts?.[0] as Row).payload = JSON.stringify(receiptPayload({ createdAt: early }));
  }, bindInput({ boundAt: '2026-12-22T23:59:59.999Z' }), EXPLICIT_DECISION_INVALID);
  // 伪早 observedAt、晚服务端入账（签发 01:30 后 02:00 才入账）拒
  const lateFake = createFakeDb();
  const lateStore = createExplicitDecisionStore(lateFake.db);
  lateFake.db.transaction(() => lateStore.appendDecision(
    SCOPE, decisionInput(), { ...TRUSTED, now: '2026-12-23T02:00:00.000Z' },
  ));
  seedReceipt(lateFake);
  expectPlatformError(
    () => lateFake.db.transaction(() => lateStore.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' })),
    EXPLICIT_DECISION_NOT_ELIGIBLE,
  );
  assert.equal(lateFake.tables.explicit_decision_receipt_links?.length, 0);
  // 同毫秒合法：服务端入账时刻 == 签发时刻可绑定
  const sameFake = createFakeDb();
  const sameStore = createExplicitDecisionStore(sameFake.db);
  sameFake.db.transaction(() => sameStore.appendDecision(
    SCOPE, decisionInput(), { ...TRUSTED, now: '2026-12-23T01:30:00.000Z' },
  ));
  seedReceipt(sameFake);
  const sameBound = sameFake.db.transaction(() => sameStore.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' }));
  assert.equal(sameBound.link.boundAt, '2026-12-23T01:30:00.000Z');
  // 伪造绑定同事务回滚：决策与链接均不留
  const rbFake = createFakeDb();
  const rbStore = createExplicitDecisionStore(rbFake.db);
  seedReceipt(rbFake);
  assert.throws(() => rbFake.db.transaction(() => {
    rbStore.appendDecision(SCOPE, decisionInput(), TRUSTED);
    rbStore.bindReceipt(SCOPE, bindInput({ boundAt: '2026-12-23T01:31:00.000Z' }), { actorId: 'issuer-1' });
  }));
  assert.equal(rbFake.tables.explicit_decisions?.length, 0);
  assert.equal(rbFake.tables.explicit_decision_receipt_links?.length, 0);
  // 幂等重放同对返回原时刻；库内绑定时刻被篡改则重放冲突
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  seedReceipt(fake);
  const first = fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' }));
  assert.equal(first.link.boundAt, '2026-12-23T01:30:00.000Z');
  const replay = fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' }));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.link.boundAt, '2026-12-23T01:30:00.000Z');
  assert.equal(fake.tables.explicit_decision_receipt_links?.length, 1);
  (fake.tables.explicit_decision_receipt_links?.[0] as Row).bound_at = '2026-12-23T01:29:00.000Z';
  expectPlatformError(
    () => fake.db.transaction(() => store.bindReceipt(SCOPE, bindInput(), { actorId: 'issuer-1' })),
    EXPLICIT_DECISION_CONFLICT,
  );
});

test('读坏行拒不漏：行形状/状态/作用域不符抛 EXPLICIT_DECISION_ROW_INVALID，不跳过', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  (fake.tables.explicit_decisions?.[0] as Row).state = 'BOGUS';
  expectPlatformError(() => store.listDecisions(SCOPE), EXPLICIT_DECISION_ROW_INVALID);
  expectPlatformError(() => store.getDecision(SCOPE, 'ev-1'), EXPLICIT_DECISION_ROW_INVALID);
  const fake2 = createFakeDb();
  const store2 = createExplicitDecisionStore(fake2.db);
  fake2.db.transaction(() => store2.appendDecision(SCOPE, decisionInput(), TRUSTED));
  (fake2.tables.explicit_decisions?.[0] as Row).usage_events = '{bad json';
  expectPlatformError(() => store2.listDecisions(SCOPE), EXPLICIT_DECISION_ROW_INVALID);
  // 读行标识必须非空规范：空串/带空白均拒不跳过
  const fake3 = createFakeDb();
  const store3 = createExplicitDecisionStore(fake3.db);
  fake3.db.transaction(() => store3.appendDecision(SCOPE, decisionInput(), TRUSTED));
  (fake3.tables.explicit_decisions?.[0] as Row).idempotency_key = '';
  expectPlatformError(() => store3.getDecision(SCOPE, 'ev-1'), EXPLICIT_DECISION_ROW_INVALID);
  (fake3.tables.explicit_decisions?.[0] as Row).idempotency_key = 'idem-1';
  (fake3.tables.explicit_decisions?.[0] as Row).actor_id = '  ';
  expectPlatformError(() => store3.listDecisions(SCOPE), EXPLICIT_DECISION_ROW_INVALID);
  (fake3.tables.explicit_decisions?.[0] as Row).actor_id = 'actor-1';
  (fake3.tables.explicit_decisions?.[0] as Row).evidence_id = '';
  expectPlatformError(() => store3.listDecisions(SCOPE), EXPLICIT_DECISION_ROW_INVALID);
  const fake4 = createFakeDb();
  const store4 = createExplicitDecisionStore(fake4.db);
  fake4.db.transaction(() => store4.appendDecision(SCOPE, decisionInput(), TRUSTED));
  (fake4.tables.explicit_decision_outbox?.[0] as Row).evidence_id = ' ev-1 ';
  expectPlatformError(() => store4.listPendingOutbox(SCOPE), EXPLICIT_DECISION_ROW_INVALID);
});

test('迁移与就绪哨兵：同域复合主键/FK/唯一索引落迁移，store.ts 注册迁移与缺席重放判据', () => {
  const sql = readFileSync(new URL('../pg/migrations/el-09-explicit-decisions.sql', import.meta.url), 'utf8');
  for (const needle of [
    'CREATE TABLE IF NOT EXISTS explicit_decisions',
    'PRIMARY KEY (tenant_id, project_id, org_id, region_id, evidence_id)',
    'CONSTRAINT explicit_decisions_idempotency_uq UNIQUE (tenant_id, project_id, org_id, region_id, idempotency_key)',
    'CONSTRAINT explicit_decisions_retracts_fk FOREIGN KEY (tenant_id, project_id, org_id, region_id, retracts_evidence_id)',
    'CREATE UNIQUE INDEX IF NOT EXISTS explicit_decisions_retracts_uq',
    'CREATE TABLE IF NOT EXISTS explicit_decision_outbox',
    'CONSTRAINT explicit_decision_outbox_evidence_fk FOREIGN KEY (tenant_id, project_id, org_id, region_id, evidence_id)',
    'CONSTRAINT explicit_decision_outbox_evidence_uq UNIQUE (tenant_id, project_id, org_id, region_id, evidence_id, event_type)',
    "CHECK (event_type IN ('explicit-decision.recorded.v1', 'explicit-decision.retracted.v1'))",
    'CREATE TABLE IF NOT EXISTS explicit_decision_receipt_links',
    'CONSTRAINT explicit_decision_receipt_links_receipt_uq UNIQUE (receipt_id)',
    'CONSTRAINT explicit_decision_receipt_links_evidence_fk FOREIGN KEY (tenant_id, project_id, org_id, region_id, evidence_id)',
    "CHECK (state <> 'ACTIVE' OR next_round_status = 'PENDING')",
  ]) assert.ok(sql.includes(needle), `迁移缺：${needle}`);
  assert.equal(/\b(DROP|ALTER|GRANT)\b/i.test(sql), false);
  const storeSource = readFileSync(new URL('../src/store.ts', import.meta.url), 'utf8');
  for (const needle of [
    "new URL('../pg/migrations/el-09-explicit-decisions.sql', import.meta.url)",
    "regclass('explicit_decisions')",
    "regclass('explicit_decisions_retracts_uq')",
    "regclass('explicit_decision_outbox')",
    "regclass('explicit_decision_outbox_evidence_uq')",
    "regclass('explicit_decision_receipt_links')",
    "regclass('explicit_decision_receipt_links_receipt_uq')",
  ]) assert.ok(storeSource.includes(needle), `store.ts 缺：${needle}`);
});

// ── DEC1C1 服务端原子幂等写入/撤回：evidenceId/observedAt/sourceEventId/state 只由服务端产生 ──

const SERVER_NOW = '2026-12-23T01:00:00.000Z';
const SERVER_LATER_NOW = '2026-12-23T05:00:00.000Z';
const serverTrusted: ExplicitDecisionTrusted = { actorId: 'actor-1', roleId: 'clinician', now: SERVER_NOW };
const serverLaterTrusted: ExplicitDecisionTrusted = { ...serverTrusted, now: SERVER_LATER_NOW };

const serverAppendInput = (overrides: Partial<ServerExplicitDecisionAppendInput> = {}): ServerExplicitDecisionAppendInput => ({
  schemaVersion: 'decision-evidence/v1',
  idempotencyKey: 'srv-idem-1',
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
  ...overrides,
});

const serverRetractInput = (overrides: Partial<ServerExplicitDecisionRetractInput> = {}): ServerExplicitDecisionRetractInput => ({
  idempotencyKey: 'srv-retract-1',
  retractsEvidenceId: '',
  ...overrides,
});

test('DEC1C1 服务端写：首次派ID/时点，跨时间重放复用原时点与ID、outbox不增、差异拒、自证键拒', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const first = fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted));
  assert.equal(first.duplicate, false);
  assert.equal(first.record.state, 'ACTIVE');
  assert.equal(first.record.observedAt, SERVER_NOW);
  assert.equal(first.record.evidenceId.startsWith('explicit-decision-server-append:'), true);
  assert.equal(first.record.sourceEventId.startsWith('explicit-decision-server-source:'), true);
  assert.equal(first.record.correctionId, undefined);
  assert.equal(fake.tables.explicit_decisions?.length, 1);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 1);
  // 跨时间重放：新 now、不提交任何 ID/时点 → 复用原件
  const replay = fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverLaterTrusted));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.evidenceId, first.record.evidenceId);
  assert.equal(replay.record.observedAt, SERVER_NOW);
  assert.equal(fake.tables.explicit_decisions?.length, 1);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 1);
  // 受信事实/请求内容差异按当前值重算比较，一律显式冲突
  expectPlatformError(
    () => fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput({ rationale: '内容不同的改写' }), serverLaterTrusted)),
    EXPLICIT_DECISION_CONFLICT,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), { ...serverLaterTrusted, actorId: 'actor-2' })),
    EXPLICIT_DECISION_CONFLICT,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), { ...serverLaterTrusted, roleId: 'other-role' })),
    EXPLICIT_DECISION_CONFLICT,
  );
  // 自证 evidenceId/observedAt/sourceEventId/state/correctionId 一律拒
  for (const forged of [
    { evidenceId: 'ev-forged' },
    { observedAt: '2026-12-23T00:00:00.000Z' },
    { sourceEventId: 'src-forged' },
    { state: 'ACTIVE' },
    { correctionId: 'corr-forged' },
  ]) {
    expectPlatformError(
      () => fake.db.transaction(() => store.appendServerDecision(
        SCOPE, { ...serverAppendInput(), ...forged } as unknown as ServerExplicitDecisionAppendInput, serverTrusted,
      )),
      EXPLICIT_DECISION_INVALID,
    );
  }
});

test('DEC1C1 服务端撤回：同岗锁原件、原点不改、时点严格晚于原件、重放复用原时点、二次撤/异岗/自证拒', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const first = fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted));
  const evidenceId = first.record.evidenceId;
  const originalRowBefore = { ...(fake.tables.explicit_decisions?.[0] as Row) };
  const retracted = fake.db.transaction(() => store.retractServerDecision(
    SCOPE, serverRetractInput({ retractsEvidenceId: evidenceId }), serverLaterTrusted,
  ));
  assert.equal(retracted.duplicate, false);
  assert.equal(retracted.record.state, 'RETRACTED');
  assert.equal(retracted.record.observedAt, SERVER_LATER_NOW);
  assert.equal(retracted.record.evidenceId.startsWith('explicit-decision-server-retract:'), true);
  assert.equal(retracted.record.retractsEvidenceId, evidenceId);
  assert.equal(retracted.record.correctionId, undefined);
  assert.deepEqual(fake.tables.explicit_decisions?.[0], originalRowBefore);
  assert.equal(fake.tables.explicit_decisions?.length, 2);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 2);
  // 跨时间重放：换 now → 复用 held 原服务端时点，不新增行/事件
  const replay = fake.db.transaction(() => store.retractServerDecision(
    SCOPE, serverRetractInput({ retractsEvidenceId: evidenceId }), { ...serverLaterTrusted, now: '2026-12-23T06:00:00.000Z' },
  ));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.observedAt, SERVER_LATER_NOW);
  assert.equal(fake.tables.explicit_decisions?.length, 2);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 2);
  // 服务端时点必须严格晚于原件（同刻拒）
  const second = fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput({ idempotencyKey: 'srv-idem-2' }), serverTrusted));
  expectPlatformError(
    () => fake.db.transaction(() => store.retractServerDecision(
      SCOPE, serverRetractInput({ idempotencyKey: 'srv-retract-same', retractsEvidenceId: second.record.evidenceId }), serverTrusted,
    )),
    EXPLICIT_DECISION_INVALID,
  );
  // 二次撤回（新幂等键）拒
  expectPlatformError(
    () => fake.db.transaction(() => store.retractServerDecision(
      SCOPE, serverRetractInput({ idempotencyKey: 'srv-retract-2', retractsEvidenceId: evidenceId }), serverLaterTrusted,
    )),
    EXPLICIT_DECISION_CONFLICT,
  );
  // 异岗拒
  expectPlatformError(
    () => fake.db.transaction(() => store.retractServerDecision(
      SCOPE, serverRetractInput({ idempotencyKey: 'srv-retract-3', retractsEvidenceId: evidenceId }), { ...serverLaterTrusted, roleId: 'other-role' },
    )),
    EXPLICIT_DECISION_INVALID,
  );
  // 自证 evidenceId/observedAt/sourceEventId/correctionId 一律拒
  for (const forged of [
    { evidenceId: 'ev-forged' },
    { observedAt: '2026-12-23T00:00:00.000Z' },
    { sourceEventId: 'src-forged' },
    { correctionId: 'corr-forged' },
  ]) {
    expectPlatformError(
      () => fake.db.transaction(() => store.retractServerDecision(
        SCOPE,
        { ...serverRetractInput({ retractsEvidenceId: evidenceId }), ...forged } as unknown as ServerExplicitDecisionRetractInput,
        serverLaterTrusted,
      )),
      EXPLICIT_DECISION_INVALID,
    );
  }
});

test('DEC1C1 旧通道隔离：旧 appendDecision/retractDecision 原样可用，服务端ID独立命名空间、跨域不撞号', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const legacy = fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  assert.equal(legacy.duplicate, false);
  assert.equal(legacy.record.evidenceId, 'ev-1');
  const server = fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted));
  assert.notEqual(server.record.evidenceId, legacy.record.evidenceId);
  assert.equal(fake.tables.explicit_decisions?.length, 2);
  // 其他域同 idempotencyKey：派生 ID 含四域，不撞号、互不重放
  const otherDomainScope: ExplicitDecisionScope = { ...SCOPE, tenantId: 'tenant-2' };
  const otherDomain = fake.db.transaction(() => store.appendServerDecision(otherDomainScope, serverAppendInput(), serverTrusted));
  assert.equal(otherDomain.duplicate, false);
  assert.notEqual(otherDomain.record.evidenceId, server.record.evidenceId);
  assert.equal(fake.tables.explicit_decisions?.length, 3);
  // 旧通道重放仍走旧逻辑：同键同内容回原件（含换 evidenceId）
  const legacyReplay = fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput({ evidenceId: 'ev-other' }), TRUSTED));
  assert.equal(legacyReplay.duplicate, true);
  assert.equal(legacyReplay.record.evidenceId, 'ev-1');
});

test('DEC1C1 缺事务：服务端写/撤回一律显式拒，零写入', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  expectPlatformError(
    () => store.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted),
    EXPLICIT_DECISION_INVALID,
  );
  expectPlatformError(
    () => store.retractServerDecision(SCOPE, serverRetractInput({ retractsEvidenceId: 'ev-x' }), serverTrusted),
    EXPLICIT_DECISION_INVALID,
  );
  assert.equal(fake.tables.explicit_decisions?.length, 0);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 0);
});

// ── DEC1C1R 反例答辩：旧通道预占/保留命名空间/ACK 兼容/篡改/跨通道/错域撤回 ──

const forgedServerIdOf = (prefix: string, scope: ExplicitDecisionScope, idempotencyKey: string): string =>
  `${prefix}:${createHash('sha256').update(
    [prefix, scope.tenantId, scope.projectId, scope.orgId, scope.regionId, idempotencyKey].join('\u0000'),
  ).digest('hex')}`;

test('DEC1C1R 反例A：历史同形预占行（守卫前入库、仅旧式outbox），服务端重放显式冲突且零新增', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const ev = forgedServerIdOf('explicit-decision-server-append', SCOPE, 'srv-idem-1');
  const src = forgedServerIdOf('explicit-decision-server-source', SCOPE, 'srv-idem-1');
  // 直插库模拟守卫上线前的历史预占行：决策行同形，但出站只可能是旧式事件号
  (fake.tables.explicit_decisions as Row[]).push({
    evidence_id: ev, idempotency_key: 'srv-idem-1',
    tenant_id: SCOPE.tenantId, project_id: SCOPE.projectId, org_id: SCOPE.orgId, region_id: SCOPE.regionId,
    actor_id: 'actor-1', role_id: 'clinician', run_id: 'run-1', scenario_id: 'scene-1',
    schema_version: 'decision-evidence/v1',
    target_object_type: 'artifact', target_business_object_id: 'artifact-1', target_version: 'v1',
    target_revision: 3, target_sha256: SHA_A, target_visit_id: null, target_form_id: null, target_field_name: null,
    knowledge_entry_id: 'kn-1', knowledge_revision: 2, knowledge_content_digest: SHA_B, knowledge_scope: 'project',
    decision: 'ADOPTED', reason_code: 'APPLICABLE', rationale: '历史同形预占伪装行',
    next_round_planned_round_id: 'round-2', next_round_criterion_id: 'crit-1', next_round_status: 'PENDING',
    usage_events: '[{"kind":"RETRIEVED","eventId":"usage-1","runId":"run-1"}]',
    correction_id: null, retracts_evidence_id: null,
    observed_at: '2020-01-01T00:00:00.000Z', source_event_id: src, state: 'ACTIVE',
  });
  (fake.tables.explicit_decision_outbox as Row[]).push({
    outbox_event_id: `explicit-decision-outbox:${ev}`,
    tenant_id: SCOPE.tenantId, project_id: SCOPE.projectId, org_id: SCOPE.orgId, region_id: SCOPE.regionId,
    evidence_id: ev, event_type: 'explicit-decision.recorded.v1', idempotency_key: 'srv-idem-1',
    payload: '{"forged":true}', state: 'PENDING', created_at: '2020-01-01T00:00:00.000Z', delivered_at: null,
  });
  const before = JSON.stringify(fake.tables);
  expectPlatformError(
    () => fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverLaterTrusted)),
    EXPLICIT_DECISION_CONFLICT,
  );
  assert.equal(JSON.stringify(fake.tables), before);
  assert.equal(fake.tables.explicit_decisions?.length, 1);
});

test('DEC1C1R 反例B：旧通道拒收保留命名空间 evidenceId/sourceEventId', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const reserved = [
    'explicit-decision-server-append:x', 'explicit-decision-server-retract:x', 'explicit-decision-server-source:x',
  ];
  for (const [index, value] of reserved.entries()) {
    expectPlatformError(
      () => fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput({
        evidenceId: 'ev-b', idempotencyKey: `idem-b-${index}`, sourceEventId: value,
      }), TRUSTED)),
      EXPLICIT_DECISION_INVALID,
    );
    expectPlatformError(
      () => fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput({
        evidenceId: value, idempotencyKey: `idem-b2-${index}`, sourceEventId: 'src-b',
      }), TRUSTED)),
      EXPLICIT_DECISION_INVALID,
    );
    expectPlatformError(
      () => fake.db.transaction(() => store.retractDecision(SCOPE, retractInput({
        evidenceId: 'ev-r', idempotencyKey: `idem-r-${index}`, sourceEventId: value,
      }), TRUSTED)),
      EXPLICIT_DECISION_INVALID,
    );
    expectPlatformError(
      () => fake.db.transaction(() => store.retractDecision(SCOPE, retractInput({
        evidenceId: value, idempotencyKey: `idem-r2-${index}`,
      }), TRUSTED)),
      EXPLICIT_DECISION_INVALID,
    );
  }
  assert.equal(fake.tables.explicit_decisions?.length, 0);
});

test('DEC1C1R 反例C：服务端写→ACK→跨时间重放仍复用原件（DELIVERED 兼容）', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const first = fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted));
  const pending = store.listPendingOutbox(SCOPE);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.outboxEventId.startsWith('explicit-decision-server-outbox:'), true);
  fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, pending[0]?.outboxEventId ?? '', SERVER_LATER_NOW));
  const replay = fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverLaterTrusted));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.observedAt, SERVER_NOW);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 1);
});

test('DEC1C1R 反例D：篡改新式outbox（号/型/payload/时点/错挂域）服务端重放显式冲突且同事务零增', () => {
  const tamperCase = (mutate: (rows: Row[]) => void): void => {
    const fake = createFakeDb();
    const store = createExplicitDecisionStore(fake.db);
    fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted));
    mutate(fake.tables.explicit_decision_outbox as Row[]);
    const before = JSON.stringify(fake.tables);
    expectPlatformError(
      () => fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverLaterTrusted)),
      EXPLICIT_DECISION_CONFLICT,
    );
    assert.equal(JSON.stringify(fake.tables), before);
  };
  tamperCase((rows) => { (rows[0] as Row).outbox_event_id = 'explicit-decision-outbox:old-style'; });
  tamperCase((rows) => { (rows[0] as Row).event_type = 'explicit-decision.retracted.v1'; });
  tamperCase((rows) => { (rows[0] as Row).payload = '{"tampered":true}'; });
  tamperCase((rows) => { (rows[0] as Row).created_at = '2026-12-23T01:00:00.001Z'; });
  tamperCase((rows) => { (rows[0] as Row).region_id = 'region-2'; });
  tamperCase((rows) => { (rows[0] as Row).evidence_id = 'ev-other'; });
});

test('DEC1C1R 反例E：跨通道同幂等键互不顶替', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted));
  expectPlatformError(
    () => fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput({
      evidenceId: 'ev-legacy', idempotencyKey: 'srv-idem-1',
      sourceEventId: forgedServerIdOf('explicit-decision-server-source', SCOPE, 'srv-idem-1'),
      observedAt: SERVER_NOW,
    }), serverLaterTrusted)),
    EXPLICIT_DECISION_INVALID,
  );
  const squat = createFakeDb();
  const squatStore = createExplicitDecisionStore(squat.db);
  squat.db.transaction(() => squatStore.appendDecision(SCOPE, decisionInput({ idempotencyKey: 'srv-idem-1' }), TRUSTED));
  expectPlatformError(
    () => squat.db.transaction(() => squatStore.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted)),
    EXPLICIT_DECISION_CONFLICT,
  );
  assert.equal(squat.tables.explicit_decisions?.length, 1);
});

test('DEC1C1R 反例F+撤回强核：旧通道原件错挂拒、错域撤回NOT_FOUND、服务端撤回重放复用原时点', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  expectPlatformError(
    () => fake.db.transaction(() => store.retractServerDecision(SCOPE, serverRetractInput({ retractsEvidenceId: 'ev-1' }), serverLaterTrusted)),
    EXPLICIT_DECISION_CONFLICT,
  );
  expectPlatformError(
    () => fake.db.transaction(() => store.retractServerDecision(OTHER_SCOPE, serverRetractInput({ retractsEvidenceId: 'ev-1' }), serverLaterTrusted)),
    EXPLICIT_DECISION_NOT_FOUND,
  );
  const first = fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted));
  const retracted = fake.db.transaction(() => store.retractServerDecision(
    SCOPE, serverRetractInput({ retractsEvidenceId: first.record.evidenceId }), serverLaterTrusted,
  ));
  assert.equal(retracted.duplicate, false);
  assert.equal(
    store.listPendingOutbox(SCOPE).some((event) => event.outboxEventId.startsWith('explicit-decision-server-outbox:')),
    true,
  );
  const replay = fake.db.transaction(() => store.retractServerDecision(
    SCOPE, serverRetractInput({ retractsEvidenceId: first.record.evidenceId }), { ...serverLaterTrusted, now: '2026-12-23T06:00:00.000Z' },
  ));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.observedAt, SERVER_LATER_NOW);
});

// ── DEC1C4B2AR2 锁序闭环（D→OD / D(T)→D(R)→OR→OD）、锁后重验拒、结构化真实等待标记 ──

test('DEC1C4B2AR2 读层锁序：RECORDED D→OD，RETRACTED D(T)→D(R)→OR→OD，与 ACK OR→OD 同向', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  fake.db.transaction(() => store.retractDecision(SCOPE, retractInput(), TRUSTED));
  const parentEventId = explicitDecisionOutboxIdOf('ev-1');
  const childEventId = explicitDecisionOutboxIdOf('ev-2');
  const lockCallsSince = (start: number): string[] => fake.calls.slice(start)
    .filter((call) => call.sql.endsWith(' FOR UPDATE'))
    .map((call) => (call.sql.includes('FROM explicit_decisions ')
      ? `D:${String(call.params[4])}`
      : call.sql.includes('outbox_event_id=?')
        ? `O-id:${String(call.params[4])}`
        : `O-ev:${String(call.params[4])}:${String(call.params[5])}`));
  const beforeRecorded = fake.calls.length;
  fake.db.transaction(() => store.getOutboxEvent(SCOPE, parentEventId));
  assert.deepEqual(lockCallsSince(beforeRecorded), ['D:ev-1', `O-id:${parentEventId}`]);
  fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, parentEventId, '2026-12-23T02:00:00.000Z'));
  const beforeRetracted = fake.calls.length;
  fake.db.transaction(() => store.getOutboxEvent(SCOPE, childEventId));
  assert.deepEqual(lockCallsSince(beforeRetracted), [
    'D:ev-1', 'D:ev-2', `O-id:${childEventId}`, 'O-ev:ev-1:explicit-decision.recorded.v1',
  ]);
  const beforeChildAck = fake.calls.length;
  fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, childEventId, '2026-12-23T02:00:00.000Z'));
  assert.deepEqual(lockCallsSince(beforeChildAck), [
    `O-id:${childEventId}`, 'O-ev:ev-1:explicit-decision.recorded.v1',
  ]);
});

test('DEC1C4B2AR2 锁后重验：定位后出站行/撤回关联被改，锁内核对显式冲突且只读', () => {
  let outboxFired = false;
  const outboxFake = createFakeDb({
    onForUpdateSelect: (sql, _params, tables) => {
      if (outboxFired || !sql.includes('FROM explicit_decision_outbox ')) return;
      outboxFired = true;
      const row = (tables.explicit_decision_outbox as Row[]).find((item) => item.evidence_id === 'ev-1') as Row;
      row.idempotency_key = 'idem-tampered';
    },
  });
  const outboxStore = createExplicitDecisionStore(outboxFake.db);
  outboxFake.db.transaction(() => outboxStore.appendDecision(SCOPE, decisionInput(), TRUSTED));
  const beforeOutbox = outboxFake.calls.length;
  expectPlatformError(
    () => outboxFake.db.transaction(() => outboxStore.getOutboxEvent(SCOPE, explicitDecisionOutboxIdOf('ev-1'))),
    EXPLICIT_DECISION_CONFLICT,
  );
  assert.equal(
    outboxFake.calls.slice(beforeOutbox).some((call) => /^(INSERT INTO|UPDATE) /.test(call.sql)),
    false,
  );

  let relationFired = false;
  const relationFake = createFakeDb({
    onForUpdateSelect: (sql, params, tables) => {
      if (relationFired || !sql.includes('FROM explicit_decisions ')
        || !sql.endsWith('FOR UPDATE') || params[4] !== 'ev-2') return;
      relationFired = true;
      const row = (tables.explicit_decisions as Row[]).find((item) => item.evidence_id === 'ev-2') as Row;
      row.retracts_evidence_id = 'ev-other';
    },
  });
  const relationStore = createExplicitDecisionStore(relationFake.db);
  relationFake.db.transaction(() => relationStore.appendDecision(SCOPE, decisionInput(), TRUSTED));
  relationFake.db.transaction(() => relationStore.retractDecision(SCOPE, retractInput(), TRUSTED));
  expectPlatformError(
    () => relationFake.db.transaction(() => relationStore.getOutboxEvent(SCOPE, explicitDecisionOutboxIdOf('ev-2'))),
    EXPLICIT_DECISION_CONFLICT,
  );
  assert.equal(relationFired, true);
});

test('DEC1C4B2AR2 真实等待带结构化标记：父未 DELIVERED 的读/ACK 冲突标记，缺件不带', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  fake.db.transaction(() => store.retractDecision(SCOPE, retractInput(), TRUSTED));
  const childEventId = explicitDecisionOutboxIdOf('ev-2');
  const caughtOf = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (err) {
      return err;
    }
    return undefined;
  };
  const readWait = caughtOf(() => fake.db.transaction(() => store.getOutboxEvent(SCOPE, childEventId)));
  assert.equal((readWait as { code?: string }).code, EXPLICIT_DECISION_CONFLICT);
  assert.equal(
    (readWait as { explicitDecisionWait?: unknown }).explicitDecisionWait,
    EXPLICIT_DECISION_PARENT_WAIT_MARKER,
  );
  const ackWait = caughtOf(
    () => fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, childEventId, '2026-12-23T02:00:00.000Z')),
  );
  assert.equal((ackWait as { code?: string }).code, EXPLICIT_DECISION_CONFLICT);
  assert.equal(
    (ackWait as { explicitDecisionWait?: unknown }).explicitDecisionWait,
    EXPLICIT_DECISION_PARENT_WAIT_MARKER,
  );
  const missing = caughtOf(() => fake.db.transaction(() => store.getOutboxEvent(SCOPE, 'missing-event')));
  assert.equal((missing as { code?: string }).code, EXPLICIT_DECISION_NOT_FOUND);
  assert.equal((missing as { explicitDecisionWait?: unknown }).explicitDecisionWait, undefined);
});

// ── DEC1C4B2AR 真实投递 TOKEN 守卫：新插出站前拒、零半写、160/161 边界、内空白/非ASCII、新旧撤回、存量重放 ──

test('DEC1C4B2AR 新插守卫：RECORDED 件 161/内空白/非ASCII 出站前拒，事务回滚零半写', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const cases = ['a'.repeat(161), 'ev 1', 'ev-中文'];
  for (const [index, evidenceId] of cases.entries()) {
    expectPlatformError(
      () => fake.db.transaction(() => store.appendDecision(
        SCOPE, decisionInput({ evidenceId, idempotencyKey: `idem-guard-${index}` }), TRUSTED,
      )),
      EXPLICIT_DECISION_DELIVERY_INVALID,
    );
    assert.equal(fake.tables.explicit_decisions?.length, 0);
    assert.equal(fake.tables.explicit_decision_outbox?.length, 0);
  }
});

test('DEC1C4B2AR 边界160放行：TOKEN 恰 160 落账出站；同键重放早退回原件不出新站', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const evidenceId160 = 'a'.repeat(160);
  const first = fake.db.transaction(() => store.appendDecision(
    SCOPE, decisionInput({ evidenceId: evidenceId160, idempotencyKey: 'idem-edge160' }), TRUSTED,
  ));
  assert.equal(first.duplicate, false);
  assert.equal(fake.tables.explicit_decisions?.length, 1);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 1);
  const replay = fake.db.transaction(() => store.appendDecision(
    SCOPE, decisionInput({ evidenceId: 'ev-other', idempotencyKey: 'idem-edge160' }), TRUSTED,
  ));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.evidenceId, evidenceId160);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 1);
});

test('DEC1C4B2AR 撤回守卫：旧入口透传键违 token 拒且零半写；本地撤回号含空白不核、撤回成功', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  expectPlatformError(
    () => fake.db.transaction(() => store.retractDecision(
      SCOPE, retractInput({ evidenceId: 'ret 1', idempotencyKey: 'idem-rx', sourceEventId: 'src x' }), TRUSTED,
    )),
    EXPLICIT_DECISION_DELIVERY_INVALID,
  );
  assert.equal(fake.tables.explicit_decisions?.length, 1);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 1);
  const retracted = fake.db.transaction(() => store.retractDecision(
    SCOPE, retractInput({ evidenceId: 'ret 1', idempotencyKey: 'idem-rok' }), TRUSTED,
  ));
  assert.equal(retracted.duplicate, false);
  assert.equal(retracted.record.evidenceId, 'ret 1');
  assert.equal(fake.tables.explicit_decisions?.length, 2);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 2);
});

test('DEC1C4B2AR 存量重放保留：守卫前入库违 token 行同键同内容重放仍早退回原件、可读、零新增', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  (fake.tables.explicit_decisions as Row[]).push({
    evidence_id: 'ev 1', idempotency_key: 'idem-legacy-space',
    tenant_id: SCOPE.tenantId, project_id: SCOPE.projectId, org_id: SCOPE.orgId, region_id: SCOPE.regionId,
    actor_id: 'actor-1', role_id: 'clinician', run_id: 'run-1', scenario_id: 'scene-1',
    schema_version: 'decision-evidence/v1',
    target_object_type: 'artifact', target_business_object_id: 'artifact-1', target_version: 'v1',
    target_revision: 3, target_sha256: SHA_A, target_visit_id: null, target_form_id: null, target_field_name: null,
    knowledge_entry_id: 'kn-1', knowledge_revision: 2, knowledge_content_digest: SHA_B, knowledge_scope: 'project',
    decision: 'ADOPTED', reason_code: 'APPLICABLE', rationale: '依据当前项目知识采纳该制品',
    next_round_planned_round_id: 'round-2', next_round_criterion_id: 'crit-1', next_round_status: 'PENDING',
    usage_events: '[{"kind":"RETRIEVED","eventId":"usage-1","runId":"run-1"}]',
    correction_id: null, retracts_evidence_id: null,
    observed_at: '2026-12-23T00:00:00.000Z', source_event_id: 'src-1', state: 'ACTIVE',
  });
  assert.equal(store.getDecision(SCOPE, 'ev 1')?.evidenceId, 'ev 1');
  const replay = fake.db.transaction(() => store.appendDecision(
    SCOPE, decisionInput({ evidenceId: 'ev-other', idempotencyKey: 'idem-legacy-space' }), TRUSTED,
  ));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.evidenceId, 'ev 1');
  assert.equal(fake.tables.explicit_decisions?.length, 1);
  assert.equal(fake.tables.explicit_decision_outbox?.length, 0);
});

// ── DEC1C1R2 反例：旧通道撤回锁内拒服务端原件，服务端反向隔离、旧合法通道与历史幂等重放不受影响 ──

test('DEC1C1R2 反例G：服务端原件遭旧通道撤回锁内拒（INVALID）且零写，随后服务端撤回仍成功', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const first = fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted));
  const before = JSON.stringify(fake.tables);
  expectPlatformError(
    () => fake.db.transaction(() => store.retractDecision(
      SCOPE, retractInput({ retractsEvidenceId: first.record.evidenceId, idempotencyKey: 'idem-g1' }), serverLaterTrusted,
    )),
    EXPLICIT_DECISION_INVALID,
  );
  assert.equal(JSON.stringify(fake.tables), before);
  const retracted = fake.db.transaction(() => store.retractServerDecision(
    SCOPE, serverRetractInput({ retractsEvidenceId: first.record.evidenceId }), serverLaterTrusted,
  ));
  assert.equal(retracted.duplicate, false);
});

test('DEC1C1R2 反例H：ACK后旧撤回仍拒；旧原件出站换挂新式号时旧撤回拒（CONFLICT）且零写', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  const first = fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted));
  const pending = store.listPendingOutbox(SCOPE);
  assert.equal(pending.length, 1);
  fake.db.transaction(() => store.acknowledgeOutbox(SCOPE, pending[0]?.outboxEventId ?? '', SERVER_LATER_NOW));
  const ackedTables = JSON.stringify(fake.tables);
  expectPlatformError(
    () => fake.db.transaction(() => store.retractDecision(
      SCOPE, retractInput({ retractsEvidenceId: first.record.evidenceId, idempotencyKey: 'idem-h1' }), serverLaterTrusted,
    )),
    EXPLICIT_DECISION_INVALID,
  );
  assert.equal(JSON.stringify(fake.tables), ackedTables);
  // 换号：合法旧原件的 recorded 出站被换挂服务端新式号 → 旧撤回锁内核旧式事件号，显式冲突
  const squat = createFakeDb();
  const squatStore = createExplicitDecisionStore(squat.db);
  squat.db.transaction(() => squatStore.appendDecision(SCOPE, decisionInput(), TRUSTED));
  const rows = squat.tables.explicit_decision_outbox as Row[];
  (rows[0] as Row).outbox_event_id = 'explicit-decision-server-outbox:forged';
  const before = JSON.stringify(squat.tables);
  expectPlatformError(
    () => squat.db.transaction(() => squatStore.retractDecision(SCOPE, retractInput(), TRUSTED)),
    EXPLICIT_DECISION_CONFLICT,
  );
  assert.equal(JSON.stringify(squat.tables), before);
});

test('DEC1C1R2 旧合法通道撤回成功且精确历史幂等重放零增写', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  const first = fake.db.transaction(() => store.retractDecision(SCOPE, retractInput(), TRUSTED));
  assert.equal(first.duplicate, false);
  const before = JSON.stringify(fake.tables);
  const replay = fake.db.transaction(() => store.retractDecision(SCOPE, retractInput(), TRUSTED));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.record.evidenceId, first.record.evidenceId);
  assert.equal(JSON.stringify(fake.tables), before);
});

test('DEC1C1R2 反例J：同键重放异指纹（撤回目标换服务端原件）显式冲突且零写', () => {
  const fake = createFakeDb();
  const store = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => store.appendDecision(SCOPE, decisionInput(), TRUSTED));
  const server = fake.db.transaction(() => store.appendServerDecision(SCOPE, serverAppendInput(), serverTrusted));
  const first = fake.db.transaction(() => store.retractDecision(SCOPE, retractInput({ idempotencyKey: 'idem-j1' }), TRUSTED));
  assert.equal(first.duplicate, false);
  const before = JSON.stringify(fake.tables);
  expectPlatformError(
    () => fake.db.transaction(() => store.retractDecision(
      SCOPE, retractInput({ idempotencyKey: 'idem-j1', retractsEvidenceId: server.record.evidenceId }), TRUSTED,
    )),
    EXPLICIT_DECISION_CONFLICT,
  );
  assert.equal(JSON.stringify(fake.tables), before);
});
