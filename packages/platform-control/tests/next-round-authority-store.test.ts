/** EL-09/DEC2B1A 后轮受信独立执行权威账：无库合同正反例（假 db 内存表/事务快照/ON CONFLICT/唯一约束/FK）
 *  + 迁移哨兵断言。覆盖：事务缺失拒、解析失败/封闭键拒、锁原件、异 run/异 source/计划判据/时序拒、
 *  三种 outcome 均入账、同键重放幂等（全指纹）、同源异内容冲突、错域占用显式拒（receipt 全局唯一）、
 *  撤回仅 VALID→REVOKED 且冻结不复活、原件撤回后读取失效、六键投影、同证据异 region 撤回互不串扰、
 *  时钟前进重放幂等（recorded_at 采信原行）、resolver 抛错传播零写入；多回执歧义（正反序/含失效行/跨域隔离）、
 *  boundAt/now 时序边界与坏时间拒、读脏行反例。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { PlatformError } from '../src/registry.js';
import {
  createExplicitDecisionStore,
  EXPLICIT_DECISION_INVALID,
  type BindExplicitDecisionReceiptInput,
  type ExplicitDecisionInput,
  type ExplicitDecisionScope,
  type ExplicitDecisionTrusted,
  type RetractExplicitDecisionInput,
} from '../src/delivery/explicit-decision-store.js';
import {
  createNextRoundAuthorityStore,
  NEXT_ROUND_AUTHORITY_STORE_CONFLICT,
  NEXT_ROUND_AUTHORITY_STORE_INVALID,
  NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE,
  NEXT_ROUND_AUTHORITY_STORE_NOT_FOUND,
  NEXT_ROUND_AUTHORITY_STORE_ROW_INVALID,
  type NextRoundExecutionFacts,
} from '../src/delivery/next-round-authority-store.js';

type Row = Record<string, unknown>;

const createFakeDb = () => {
  let tables: Record<string, Row[]> = {
    explicit_decisions: [],
    explicit_decision_outbox: [],
    explicit_decision_receipt_links: [],
    delivery_final_receipts: [],
    explicit_decision_next_round_authority: [],
  };
  const calls: { sql: string; params: unknown[] }[] = [];
  const unique23505 = () => Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
  const foreign23503 = () => Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' });
  const sameDomain = (row: Row, tenantId: unknown, projectId: unknown, orgId: unknown, regionId: unknown): boolean =>
    row.tenant_id === tenantId && row.project_id === projectId && row.org_id === orgId && row.region_id === regionId;

  const insertRow = (sql: string, params: unknown[]): Row | undefined => {
    const match = /^INSERT INTO (\w+)\(([^)]+)\) VALUES\(/.exec(sql);
    if (!match) throw new Error(`unsupported insert: ${sql}`);
    const table = match[1] as string;
    const columns = (match[2] as string).split(',').map((column) => column.trim());
    const onConflict = sql.includes('ON CONFLICT DO NOTHING RETURNING');
    const returningMatch = / RETURNING (\w+)$/.exec(sql);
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
    } else if (table === 'explicit_decision_next_round_authority') {
      // 同域复合 FK 指向 explicit_decisions 原件；receipt_id 全局唯一（跨域不可重挂）；同域 source 唯一。
      if (!(tables.explicit_decisions as Row[]).some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => item.receipt_id === row.receipt_id)
        || rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
          && item.source === row.source);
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
    let limit: number | null = null;
    const limitMatch = / LIMIT (\d+)$/.exec(rest);
    if (limitMatch !== null) {
      limit = Number(limitMatch[1]);
      rest = rest.slice(0, limitMatch.index);
    }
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
    const filtered = (tables[table] ?? []).filter((row) => predicates.every((predicate) => predicate(row)));
    return limit === null ? filtered : filtered.slice(0, limit);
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
    if (sql.startsWith("UPDATE explicit_decision_next_round_authority SET status='REVOKED' WHERE ")) {
      const [tenantId, projectId, orgId, regionId, receiptId] = params;
      const rows = tables.explicit_decision_next_round_authority as Row[];
      const hit = rows.find((row) => sameDomain(row, tenantId, projectId, orgId, regionId)
        && row.receipt_id === receiptId && row.status === 'VALID');
      if (hit === undefined) return { changes: 0 };
      hit.status = 'REVOKED';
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
const TRUSTED: ExplicitDecisionTrusted = { actorId: 'actor-1', roleId: 'clinician', now: '2026-12-23T01:00:00.000Z' };
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const RECEIPT_ISSUED_AT = '2026-12-23T01:30:00.000Z';
const AUTHORITY_NOW = '2026-12-23T03:00:00.000Z';
const EXECUTION_OBSERVED_AT = '2026-12-23T02:00:00.000Z';
const AUTHORITY_KEYS_14 = [
  'receiptId', 'evidenceId', 'projectId', 'orgId', 'regionId', 'target', 'knowledgeRef',
  'runId', 'plannedRoundId', 'criterionId', 'outcome', 'observedAt', 'source', 'status',
] as const;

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

const bindInput = (overrides: Partial<BindExplicitDecisionReceiptInput> = {}): BindExplicitDecisionReceiptInput => ({
  evidenceId: 'ev-1',
  receiptId: 'rcpt-1',
  runId: 'run-1',
  artifactId: 'artifact-1',
  version: 'v1',
  revision: 3,
  sha256: SHA_A,
  boundAt: RECEIPT_ISSUED_AT,
  ...overrides,
});

const receiptPayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  receiptId: 'rcpt-1',
  receiptType: 'final',
  state: 'ACTIVE',
  producerRunId: 'run-1',
  artifactId: 'artifact-1',
  revision: 7,
  identity: { tenantId: SCOPE.tenantId, projectId: SCOPE.projectId, artifactId: 'artifact-1', revision: 7 },
  artifact: { path: 'out/final.json', sha256: SHA_A, sizeBytes: 10, mediaType: 'application/json' },
  scope: { orgId: SCOPE.orgId, regionId: SCOPE.regionId, projectId: SCOPE.projectId, sceneId: 'scene-1', formationVersion: '1' },
  createdAt: RECEIPT_ISSUED_AT,
  ...overrides,
});

const seedReceiptRow = (
  fake: ReturnType<typeof createFakeDb>,
  scope: ExplicitDecisionScope,
  receiptId: string,
  overrides: Record<string, unknown> = {},
): void => {
  (fake.tables.delivery_final_receipts as Row[]).push({
    receipt_id: receiptId,
    tenant_id: scope.tenantId,
    project_id: scope.projectId,
    artifact_id: 'artifact-1',
    revision: 7,
    state: 'ACTIVE',
    producer_run_id: 'run-1',
    artifact_sha256: SHA_A,
    created_at: RECEIPT_ISSUED_AT,
    payload: JSON.stringify(receiptPayload({ receiptId, identity: { tenantId: scope.tenantId, projectId: scope.projectId, artifactId: 'artifact-1', revision: 7 } })),
    ...overrides,
  });
};

/** 种子：同域原决策（ACTIVE+ADOPTED）+ recorded outbox + 真实 ACTIVE 回执 + 同事务签发绑定。 */
const seedDecisionWithIssuedReceipt = (
  fake: ReturnType<typeof createFakeDb>,
  index: number,
  scope: ExplicitDecisionScope = SCOPE,
  evidenceId = `ev-${index}`,
  receiptId = `rcpt-${index}`,
): void => {
  const decisions = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => {
    decisions.appendDecision(scope, decisionInput({
      evidenceId,
      idempotencyKey: `idem-${evidenceId}`,
      runId: 'run-1',
      projectId: scope.projectId,
    }), TRUSTED);
  });
  seedReceiptRow(fake, scope, receiptId);
  fake.db.transaction(() => {
    decisions.bindReceipt(scope, bindInput({ evidenceId, receiptId }), { actorId: 'actor-1' });
  });
};

const factsFor = (index: number, overrides: Partial<NextRoundExecutionFacts> = {}): NextRoundExecutionFacts => ({
  receiptId: `rcpt2-${index}`, // R2 次轮受信独立回执，与签发关联 rcpt-N 异号
  evidenceId: `ev-${index}`,
  runId: 'run-2',
  plannedRoundId: 'round-2',
  criterionId: 'crit-1',
  outcome: 'IMPROVED',
  observedAt: EXECUTION_OBSERVED_AT,
  source: `exec-src-${index}`,
  ...overrides,
});

const createAuthorityStore = (
  fake: ReturnType<typeof createFakeDb>,
  resolver: (executionEventKey: string) => NextRoundExecutionFacts | undefined,
  scope: ExplicitDecisionScope = SCOPE,
) => createNextRoundAuthorityStore({
  db: fake.db,
  scope,
  actorId: 'executor-1',
  now: () => AUTHORITY_NOW,
  resolveExecution: resolver,
});

const expectStoreError = (fn: () => unknown, code: string, detail: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof PlatformError
    && error.code === code
    && error.message.includes(detail));
};

test('migration sentinel: independent authority ledger contract is present', () => {
  const migration = readFileSync(new URL('../pg/migrations/el-09-next-round-authority.sql', import.meta.url), 'utf8');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS explicit_decision_next_round_authority \(/);
  assert.match(migration, /CONSTRAINT explicit_decision_next_round_authority_receipt_uq UNIQUE \(receipt_id\)/);
  assert.match(migration, /CONSTRAINT explicit_decision_next_round_authority_source_uq UNIQUE \(tenant_id, project_id, org_id, region_id, source\)/);
  assert.match(migration, /FOREIGN KEY \(tenant_id, project_id, org_id, region_id, evidence_id\)\s*\n\s*REFERENCES explicit_decisions/);
  assert.match(migration, /outcome IN \('IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'\)/);
  assert.match(migration, /status IN \('VALID', 'REVOKED'\)/);
  assert.match(migration, /explicit_decision_next_round_authority_guard_trg/);
});

test('recordAuthority writes closed 14-key record with audit metadata; all three outcomes preserved', () => {
  const fake = createFakeDb();
  const outcomes = ['IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'] as const;
  for (let index = 1; index <= 3; index += 1) seedDecisionWithIssuedReceipt(fake, index);
  const store = createAuthorityStore(fake, (key) => {
    const match = /^exec-([123])$/.exec(key);
    if (match === null) return undefined;
    return factsFor(Number(match[1]), { outcome: outcomes[Number(match[1]) - 1] });
  });
  for (let index = 1; index <= 3; index += 1) {
    const { record, duplicate } = fake.db.transaction(() => store.recordAuthority(`exec-${index}`));
    assert.equal(duplicate, false);
    assert.deepEqual(Object.keys(record).sort(), [...AUTHORITY_KEYS_14].sort());
    assert.equal(record.receiptId, `rcpt2-${index}`);
    assert.equal(record.evidenceId, `ev-${index}`);
    assert.deepEqual(record.target, { objectType: 'artifact', businessObjectId: 'artifact-1', version: 'v1', revision: 3, sha256: SHA_A });
    assert.deepEqual(record.knowledgeRef, { entryId: 'kn-1', revision: 2, contentDigest: SHA_B, scope: 'project' });
    assert.equal(record.runId, 'run-2');
    assert.equal(record.plannedRoundId, 'round-2');
    assert.equal(record.criterionId, 'crit-1');
    assert.equal(record.outcome, outcomes[index - 1]);
    assert.equal(record.observedAt, EXECUTION_OBSERVED_AT);
    assert.equal(record.source, `exec-src-${index}`);
    assert.equal(record.status, 'VALID');
    assert.equal(record.projectId, SCOPE.projectId);
    assert.equal(record.orgId, SCOPE.orgId);
    assert.equal(record.regionId, SCOPE.regionId);
  }
  const rows = fake.tables.explicit_decision_next_round_authority as Row[];
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.tenant_id, SCOPE.tenantId);
    assert.equal(row.recorded_at, AUTHORITY_NOW);
    assert.equal(row.recorded_by, 'executor-1');
  }
});

test('recordAuthority requires caller-held same-connection transaction', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, () => factsFor(1));
  // 复用 explicit-decision-receipt-link 的 requireActiveTransaction 合同（错误码与其一致）
  expectStoreError(() => store.recordAuthority('exec-1'), EXPLICIT_DECISION_INVALID, 'transaction:required');
  expectStoreError(() => store.revokeAuthority('rcpt-1'), EXPLICIT_DECISION_INVALID, 'transaction:required');
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 0);
});

test('recordAuthority fails closed on unresolved key, unknown keys, bad enum, future time', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => {
    if (key === 'exec-unknown-shape') return { ...factsFor(1), extra: 'x' } as unknown as NextRoundExecutionFacts;
    if (key === 'exec-bad-outcome') return { ...factsFor(1), outcome: 'BETTER' } as unknown as NextRoundExecutionFacts;
    if (key === 'exec-future') return factsFor(1, { observedAt: '2026-12-23T03:00:01.000Z' });
    if (key === 'exec-missing-decision') return factsFor(1, { evidenceId: 'ev-missing' });
    return undefined;
  });
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-unknown-key')),
    NEXT_ROUND_AUTHORITY_STORE_INVALID, 'executionEventKey.unresolved');
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('')),
    NEXT_ROUND_AUTHORITY_STORE_INVALID, 'executionEventKey');
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-unknown-shape')),
    NEXT_ROUND_AUTHORITY_STORE_INVALID, 'executionFacts.keys');
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-bad-outcome')),
    NEXT_ROUND_AUTHORITY_STORE_INVALID, 'executionFacts.outcome');
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-future')),
    NEXT_ROUND_AUTHORITY_STORE_INVALID, 'observedAt.future');
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-missing-decision')),
    NEXT_ROUND_AUTHORITY_STORE_NOT_FOUND, 'decision:missing');
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 0);
});

test('recordAuthority rejects same run, echoed source, plan mismatch, pre-decision time, same-number receipt, invalid link', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => {
    if (key === 'exec-same-run') return factsFor(1, { runId: 'run-1' });
    if (key === 'exec-echoed-source') return factsFor(1, { source: 'src-1' });
    if (key === 'exec-plan-mismatch') return factsFor(1, { plannedRoundId: 'round-9' });
    if (key === 'exec-criterion-mismatch') return factsFor(1, { criterionId: 'crit-9' });
    if (key === 'exec-before-decision') return factsFor(1, { observedAt: '2026-12-22T23:59:59.000Z' });
    if (key === 'exec-same-receipt') return factsFor(1, { receiptId: 'rcpt-1' });
    if (key === 'exec-missing-link') return factsFor(1, { evidenceId: 'ev-nolink' });
    return undefined;
  });
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-same-run')),
    NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE, 'execution.runId.same');
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-echoed-source')),
    NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE, 'execution.source.same');
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-plan-mismatch')),
    NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE, 'plan.criterion.mismatch');
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-criterion-mismatch')),
    NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE, 'plan.criterion.mismatch');
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-before-decision')),
    NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE, 'observedAt.before.decision');
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-same-receipt')),
    NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE, 'execution.receiptId.same');
  // 有决策无签发绑定：动态核已签发真实有效关联失败
  fake.db.transaction(() => {
    createExplicitDecisionStore(fake.db).appendDecision(SCOPE, decisionInput({
      evidenceId: 'ev-nolink', idempotencyKey: 'idem-nolink',
    }), TRUSTED);
  });
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-missing-link')),
    NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE, 'decision.link');
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 0);
});

test('replay is idempotent by same event key; same source with different content conflicts', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => {
    if (key === 'exec-1') return factsFor(1);
    if (key === 'exec-1-conflict') return factsFor(1, { outcome: 'NOT_IMPROVED' });
    return undefined;
  });
  const first = fake.db.transaction(() => store.recordAuthority('exec-1'));
  assert.equal(first.duplicate, false);
  const replay = fake.db.transaction(() => store.recordAuthority('exec-1'));
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.record, first.record);
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 1);
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-1-conflict')),
    NEXT_ROUND_AUTHORITY_STORE_CONFLICT, '同源执行内容冲突');
  const held = (fake.tables.explicit_decision_next_round_authority as Row[])[0] as Row;
  assert.equal(held.outcome, 'IMPROVED');
});

test('receiptId is globally unique: cross-domain occupation is rejected explicitly with zero writes', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  seedDecisionWithIssuedReceipt(fake, 1, OTHER_SCOPE, 'ev-t2', 'rcpt-t2');
  const tenant1 = createAuthorityStore(fake, () => factsFor(1, { source: 'exec-src-1' }));
  const tenant2 = createAuthorityStore(fake, (key) => {
    if (key === 'exec-t2') {
      return factsFor(1, { receiptId: 'rcpt2-t2', evidenceId: 'ev-t2', source: 'exec-src-t2' });
    }
    if (key === 'exec-claim-foreign') {
      return factsFor(1, { receiptId: 'rcpt2-1', evidenceId: 'ev-t2', source: 'exec-src-claim' });
    }
    return undefined;
  }, OTHER_SCOPE);
  const first = fake.db.transaction(() => tenant1.recordAuthority('exec-1'));
  assert.equal(first.duplicate, false);
  const own = fake.db.transaction(() => tenant2.recordAuthority('exec-t2'));
  assert.equal(own.duplicate, false);
  assert.equal(own.record.receiptId, 'rcpt2-t2');
  // 他域执行事件不得重挂他域已入账的次轮 receipt（receipt 全局唯一强制，含错域显式拒）
  expectStoreError(() => fake.db.transaction(() => tenant2.recordAuthority('exec-claim-foreign')),
    NEXT_ROUND_AUTHORITY_STORE_CONFLICT, '权威账唯一冲突');
  // 同 receipt 不同 source 的唯一冲突且本域无同源行：显式拒，零写入
  const tenant1Dup = createAuthorityStore(fake, () => factsFor(1, { receiptId: 'rcpt2-1', source: 'exec-src-alt' }));
  expectStoreError(() => fake.db.transaction(() => tenant1Dup.recordAuthority('exec-1-alt')),
    NEXT_ROUND_AUTHORITY_STORE_CONFLICT, '权威账唯一冲突');
  const rows = fake.tables.explicit_decision_next_round_authority as Row[];
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.tenant_id).sort(), ['tenant-1', 'tenant-2']);
});

test('revoke only flips VALID to REVOKED, keeps metadata frozen, and never revives', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => (key === 'exec-1' ? factsFor(1) : undefined));
  fake.db.transaction(() => store.recordAuthority('exec-1'));
  const revoked = fake.db.transaction(() => store.revokeAuthority('rcpt2-1'));
  assert.equal(revoked.duplicate, false);
  assert.equal(revoked.record.status, 'REVOKED');
  const row = (fake.tables.explicit_decision_next_round_authority as Row[])[0] as Row;
  assert.equal(row.status, 'REVOKED');
  assert.equal(row.recorded_at, AUTHORITY_NOW);
  assert.equal(row.recorded_by, 'executor-1');
  const updateCalls = fake.calls.filter((call) => call.sql.startsWith('UPDATE explicit_decision_next_round_authority'));
  assert.equal(updateCalls.length, 1);
  const again = fake.db.transaction(() => store.revokeAuthority('rcpt2-1'));
  assert.equal(again.duplicate, true);
  assert.equal(again.record.status, 'REVOKED');
  assert.equal(fake.calls.filter((call) => call.sql.startsWith('UPDATE explicit_decision_next_round_authority')).length, 1);
  expectStoreError(() => fake.db.transaction(() => store.revokeAuthority('rcpt-missing')),
    NEXT_ROUND_AUTHORITY_STORE_NOT_FOUND, 'authority:missing');
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-1')),
    NEXT_ROUND_AUTHORITY_STORE_CONFLICT, '同源执行内容冲突');
  const looked = store.lookupReceipt('rcpt2-1');
  assert.equal(looked?.status, 'REVOKED');
  assert.equal(store.getProjectionByEvidence('ev-1'), undefined);
});

test('lookup and six-key projection die dynamically when original decision is retracted', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => (key === 'exec-1' ? factsFor(1, { outcome: 'NOT_IMPROVED' }) : undefined));
  const recorded = fake.db.transaction(() => store.recordAuthority('exec-1'));
  assert.equal(recorded.duplicate, false);
  const before = store.lookupReceipt('rcpt2-1');
  assert.equal(before?.status, 'VALID');
  const projection = store.getProjectionByEvidence('ev-1');
  assert.deepEqual(projection, {
    receiptId: 'rcpt2-1',
    evidenceId: 'ev-1',
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'NOT_IMPROVED',
    observedAt: EXECUTION_OBSERVED_AT,
  });
  const decisions = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => {
    decisions.retractDecision(SCOPE, {
      evidenceId: 'ev-2',
      idempotencyKey: 'idem-retract-1',
      retractsEvidenceId: 'ev-1',
      observedAt: '2026-12-23T00:30:00.000Z',
      sourceEventId: 'src-retract-1',
    } satisfies RetractExplicitDecisionInput, TRUSTED);
  });
  assert.equal(store.lookupReceipt('rcpt2-1'), undefined);
  assert.equal(store.getProjectionByEvidence('ev-1'), undefined);
  assert.equal(store.lookupReceipt('rcpt-unknown'), undefined);
  assert.equal(store.getProjectionByEvidence('ev-unknown'), undefined);
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 1);
});

test('retraction uniqueness is region-scoped: same evidence retracted in two regions does not cross-fire', () => {
  const fake = createFakeDb();
  const region2Scope: ExplicitDecisionScope = { ...SCOPE, regionId: 'region-2' };
  seedDecisionWithIssuedReceipt(fake, 1);
  // 库内复合唯一为 (tenant, project, org, region, evidence_id)；假库写入路径预检含全局 evidence 预检，
  // 故按库内真实唯一口径直接克隆同证据原件到 region-2，仅用于驱动撤回唯一性的 region 维度反例。
  const region1Decision = (fake.tables.explicit_decisions as Row[]).find((row) =>
    row.region_id === SCOPE.regionId && row.retracts_evidence_id === null) as Row;
  (fake.tables.explicit_decisions as Row[]).push({ ...region1Decision, region_id: region2Scope.regionId });
  const region1Outbox = (fake.tables.explicit_decision_outbox as Row[]).find((row) =>
    row.region_id === SCOPE.regionId && row.evidence_id === 'ev-1') as Row;
  (fake.tables.explicit_decision_outbox as Row[]).push({ ...region1Outbox, region_id: region2Scope.regionId });
  const decisions = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => {
    decisions.retractDecision(SCOPE, {
      evidenceId: 'ev-r1',
      idempotencyKey: 'idem-r1',
      retractsEvidenceId: 'ev-1',
      observedAt: '2026-12-23T00:30:00.000Z',
      sourceEventId: 'src-r1',
    } satisfies RetractExplicitDecisionInput, TRUSTED);
  });
  fake.db.transaction(() => {
    decisions.retractDecision(region2Scope, {
      evidenceId: 'ev-r2',
      idempotencyKey: 'idem-r2',
      retractsEvidenceId: 'ev-1',
      observedAt: '2026-12-23T00:30:00.000Z',
      sourceEventId: 'src-r2',
    } satisfies RetractExplicitDecisionInput, TRUSTED);
  });
  const rows = fake.tables.explicit_decisions as Row[];
  assert.equal(rows.length, 4);
  const r1 = rows.find((row) => row.evidence_id === 'ev-r1') as Row;
  const r2 = rows.find((row) => row.evidence_id === 'ev-r2') as Row;
  assert.equal(r1.region_id, SCOPE.regionId);
  assert.equal(r1.retracts_evidence_id, 'ev-1');
  assert.equal(r2.region_id, region2Scope.regionId);
  assert.equal(r2.retracts_evidence_id, 'ev-1');
});

test('replay with advanced clock stays idempotent and keeps original recorded_at', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => (key === 'exec-1' ? factsFor(1) : undefined));
  const first = fake.db.transaction(() => store.recordAuthority('exec-1'));
  assert.equal(first.duplicate, false);
  const advanced = createNextRoundAuthorityStore({
    db: fake.db,
    scope: SCOPE,
    actorId: 'executor-1',
    now: () => '2026-12-23T09:00:00.000Z',
    resolveExecution: (key) => (key === 'exec-1' ? factsFor(1) : undefined),
  });
  const replay = fake.db.transaction(() => advanced.recordAuthority('exec-1'));
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.record, first.record);
  const rows = fake.tables.explicit_decision_next_round_authority as Row[];
  assert.equal(rows.length, 1);
  assert.equal((rows[0] as Row).recorded_at, AUTHORITY_NOW);
  assert.equal((rows[0] as Row).recorded_by, 'executor-1');
});

test('resolver throw propagates and leaves zero writes', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => {
    if (key === 'exec-boom') throw new Error('resolver exploded');
    if (key === 'exec-1') return factsFor(1);
    return undefined;
  });
  assert.throws(() => fake.db.transaction(() => store.recordAuthority('exec-boom')), /resolver exploded/);
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 0);
  const ok = fake.db.transaction(() => store.recordAuthority('exec-1'));
  assert.equal(ok.duplicate, false);
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 1);
});

test('hetero-number R2 binds on write, reads VALID, and replays idempotently', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => (key === 'exec-1' ? factsFor(1) : undefined));
  const recorded = fake.db.transaction(() => store.recordAuthority('exec-1'));
  assert.equal(recorded.duplicate, false);
  assert.equal(recorded.record.receiptId, 'rcpt2-1');
  assert.notEqual(recorded.record.receiptId, 'rcpt-1');
  assert.equal(store.lookupReceipt('rcpt2-1')?.status, 'VALID');
  const replay = fake.db.transaction(() => store.recordAuthority('exec-1'));
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.record, recorded.record);
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 1);
});

test('legacy same-number authority row is not consumable: reads invalidate, row preserved untouched', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, () => undefined);
  const legacy: Row = {
    receipt_id: 'rcpt-1', evidence_id: 'ev-1', project_id: SCOPE.projectId, org_id: SCOPE.orgId,
    region_id: SCOPE.regionId,
    target_object_type: 'artifact', target_business_object_id: 'artifact-1', target_version: 'v1',
    target_revision: 3, target_sha256: SHA_A, target_visit_id: null, target_form_id: null, target_field_name: null,
    knowledge_entry_id: 'kn-1', knowledge_revision: 2, knowledge_content_digest: SHA_B, knowledge_scope: 'project',
    run_id: 'run-2', planned_round_id: 'round-2', criterion_id: 'crit-1', outcome: 'IMPROVED',
    observed_at: EXECUTION_OBSERVED_AT, source: 'legacy-exec-src', status: 'VALID',
    tenant_id: SCOPE.tenantId, recorded_at: AUTHORITY_NOW, recorded_by: 'executor-1',
  };
  (fake.tables.explicit_decision_next_round_authority as Row[]).push(legacy);
  // 旧同号行（receipt 等于签发 R1）动态核失效：读取不消费，库行原样保留不复活不回填
  assert.equal(store.lookupReceipt('rcpt-1'), undefined);
  assert.equal(store.getProjectionByEvidence('ev-1'), undefined);
  const rows = fake.tables.explicit_decision_next_round_authority as Row[];
  assert.equal(rows.length, 1);
  assert.equal((rows[0] as Row).status, 'VALID');
  assert.equal((rows[0] as Row).receipt_id, 'rcpt-1');
});

test('issued R1 invalidated: authority read and write both fail closed with zero authority writes', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => (key === 'exec-1' ? factsFor(1) : undefined));
  fake.db.transaction(() => store.recordAuthority('exec-1'));
  const r1 = (fake.tables.delivery_final_receipts as Row[]).find((row) => row.receipt_id === 'rcpt-1') as Row;
  r1.state = 'INACTIVE';
  assert.equal(store.lookupReceipt('rcpt2-1'), undefined);
  assert.equal(store.getProjectionByEvidence('ev-1'), undefined);
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-1')),
    NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE, 'decision.link');
  const rows = fake.tables.explicit_decision_next_round_authority as Row[];
  assert.equal(rows.length, 1);
  assert.equal((rows[0] as Row).status, 'VALID');
});

test('R2 revocation: frozen as REVOKED, projection dies, replay conflicts with zero extra rows', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => (key === 'exec-1' ? factsFor(1) : undefined));
  fake.db.transaction(() => store.recordAuthority('exec-1'));
  const revoked = fake.db.transaction(() => store.revokeAuthority('rcpt2-1'));
  assert.equal(revoked.duplicate, false);
  assert.equal(revoked.record.status, 'REVOKED');
  assert.equal(store.lookupReceipt('rcpt2-1')?.status, 'REVOKED');
  assert.equal(store.getProjectionByEvidence('ev-1'), undefined);
  expectStoreError(() => fake.db.transaction(() => store.recordAuthority('exec-1')),
    NEXT_ROUND_AUTHORITY_STORE_CONFLICT, '同源执行内容冲突');
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 1);
});

test('projection rejects multiple authority rows for one evidence in either order and with one invalid row', () => {
  const resolver = (key: string): NextRoundExecutionFacts | undefined => {
    if (key === 'exec-a') return factsFor(1, { receiptId: 'rcpt2-a', source: 'exec-src-a' });
    if (key === 'exec-b') return factsFor(1, { receiptId: 'rcpt2-b', source: 'exec-src-b', outcome: 'NOT_IMPROVED' });
    return undefined;
  };
  for (const order of [['exec-a', 'exec-b'], ['exec-b', 'exec-a']]) {
    const fake = createFakeDb();
    seedDecisionWithIssuedReceipt(fake, 1);
    const store = createAuthorityStore(fake, resolver);
    for (const key of order) fake.db.transaction(() => store.recordAuthority(key));
    assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 2);
    // 0/多条均不投影（正反序同拒，不筛有效后择优）；按 receiptId 仍可单查
    assert.equal(store.getProjectionByEvidence('ev-1'), undefined);
    assert.equal(store.lookupReceipt('rcpt2-a')?.status, 'VALID');
    assert.equal(store.lookupReceipt('rcpt2-b')?.status, 'VALID');
  }
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, resolver);
  fake.db.transaction(() => store.recordAuthority('exec-a'));
  fake.db.transaction(() => store.recordAuthority('exec-b'));
  fake.db.transaction(() => store.revokeAuthority('rcpt2-b'));
  // 含一条失效（REVOKED）仍按多条拒投影，绝不筛出剩下有效行
  assert.equal(store.getProjectionByEvidence('ev-1'), undefined);
  assert.equal(store.lookupReceipt('rcpt2-a')?.status, 'VALID');
  assert.equal(store.lookupReceipt('rcpt2-b')?.status, 'REVOKED');
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 2);
});

test('projection is four-domain scoped: foreign-domain row with same evidence does not create ambiguity', () => {
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => (key === 'exec-1' ? factsFor(1) : undefined));
  fake.db.transaction(() => store.recordAuthority('exec-1'));
  const own = (fake.tables.explicit_decision_next_round_authority as Row[])[0] as Row;
  // 直接推入他域同 evidence 行（模拟库内跨域行），本域四域查询只计本域 1 条
  (fake.tables.explicit_decision_next_round_authority as Row[]).push({
    ...own, tenant_id: 'tenant-2', receipt_id: 'rcpt2-x', source: 'exec-src-x',
  });
  assert.equal(store.getProjectionByEvidence('ev-1')?.receiptId, 'rcpt2-1');
  const otherStore = createAuthorityStore(fake, () => undefined, OTHER_SCOPE);
  assert.equal(otherStore.getProjectionByEvidence('ev-1'), undefined); // 他域行原件/关联缺失，动态核失效
  assert.equal(store.lookupReceipt('rcpt2-x'), undefined);
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 2);
});

test('timing boundaries: observedAt equal to boundAt or trusted now is legal; out-of-window and bad time rejected', () => {
  const make = (observedAt: string, source: string, receiptId: string, now = AUTHORITY_NOW) => {
    const fake = createFakeDb();
    seedDecisionWithIssuedReceipt(fake, 1);
    const store = createNextRoundAuthorityStore({
      db: fake.db, scope: SCOPE, actorId: 'executor-1', now: () => now,
      resolveExecution: (key) => (key === 'exec-1' ? factsFor(1, { observedAt, source, receiptId }) : undefined),
    });
    return { fake, store };
  };
  // 同刻合法：observedAt === 真实 R1 绑定时间（RECEIPT_ISSUED_AT）与 observedAt === 可信 now
  const atBound = make(RECEIPT_ISSUED_AT, 'exec-src-bound', 'rcpt2-bound');
  assert.equal(atBound.fake.db.transaction(() => atBound.store.recordAuthority('exec-1')).record.observedAt, RECEIPT_ISSUED_AT);
  assert.equal(atBound.store.lookupReceipt('rcpt2-bound')?.observedAt, RECEIPT_ISSUED_AT);
  assert.equal(atBound.store.getProjectionByEvidence('ev-1')?.observedAt, RECEIPT_ISSUED_AT);
  const atNow = make(AUTHORITY_NOW, 'exec-src-now', 'rcpt2-now');
  assert.equal(atNow.fake.db.transaction(() => atNow.store.recordAuthority('exec-1')).record.observedAt, AUTHORITY_NOW);
  assert.equal(atNow.store.getProjectionByEvidence('ev-1')?.observedAt, AUTHORITY_NOW);
  // 早于绑定时间（决策 00:00 ≤ 01:29:59.999 < 绑定 01:30）→ 写拒 NOT_ELIGIBLE、零写入
  const early = make('2026-12-23T01:29:59.999Z', 'exec-src-early', 'rcpt2-early');
  expectStoreError(() => early.fake.db.transaction(() => early.store.recordAuthority('exec-1')),
    NEXT_ROUND_AUTHORITY_STORE_NOT_ELIGIBLE, 'observedAt.before.boundAt');
  assert.equal((early.fake.tables.explicit_decision_next_round_authority as Row[]).length, 0);
  // 晚于可信 now（03:00:00.001 > 03:00）→ 写拒 INVALID
  const late = make('2026-12-23T03:00:00.001Z', 'exec-src-late', 'rcpt2-late');
  expectStoreError(() => late.fake.db.transaction(() => late.store.recordAuthority('exec-1')),
    NEXT_ROUND_AUTHORITY_STORE_INVALID, 'observedAt.future');
  // 坏时间拒：可信 now 非规范 ISO → 写显式 INVALID；好时钟入账后以坏时钟读取亦显式拒（不吞错）
  const badNow = make(EXECUTION_OBSERVED_AT, 'exec-src-badnow', 'rcpt2-badnow', 'not-a-canonical-time');
  expectStoreError(() => badNow.fake.db.transaction(() => badNow.store.recordAuthority('exec-1')),
    NEXT_ROUND_AUTHORITY_STORE_INVALID, 'now');
  const good = make(EXECUTION_OBSERVED_AT, 'exec-src-good', 'rcpt2-good');
  good.fake.db.transaction(() => good.store.recordAuthority('exec-1'));
  const brokenReader = createNextRoundAuthorityStore({
    db: good.fake.db, scope: SCOPE, actorId: 'executor-1',
    now: () => 'not-a-canonical-time', resolveExecution: () => undefined,
  });
  expectStoreError(() => brokenReader.lookupReceipt('rcpt2-good'), NEXT_ROUND_AUTHORITY_STORE_INVALID, 'now');
  expectStoreError(() => brokenReader.getProjectionByEvidence('ev-1'), NEXT_ROUND_AUTHORITY_STORE_INVALID, 'now');
});

test('read fails closed on dirty authority rows; malformed time throws instead of being swallowed', () => {
  const patches: Array<{ label: string; patch: Row }> = [
    { label: 'same run', patch: { run_id: 'run-1' } },
    { label: 'echoed source', patch: { source: 'src-1' } },
    { label: 'criterion drift', patch: { criterion_id: 'crit-9' } },
    { label: 'before decision', patch: { observed_at: '2026-12-22T23:59:59.999Z' } },
    { label: 'before boundAt', patch: { observed_at: '2026-12-23T01:29:59.999Z' } },
    { label: 'after now', patch: { observed_at: '2026-12-23T03:00:00.001Z' } },
  ];
  for (const item of patches) {
    const fake = createFakeDb();
    seedDecisionWithIssuedReceipt(fake, 1);
    const store = createAuthorityStore(fake, (key) => (key === 'exec-1' ? factsFor(1) : undefined));
    fake.db.transaction(() => store.recordAuthority('exec-1'));
    assert.equal(store.getProjectionByEvidence('ev-1')?.receiptId, 'rcpt2-1');
    const row = (fake.tables.explicit_decision_next_round_authority as Row[])[0] as Row;
    Object.assign(row, item.patch);
    assert.equal(store.lookupReceipt('rcpt2-1'), undefined, item.label);
    assert.equal(store.getProjectionByEvidence('ev-1'), undefined, item.label);
    assert.equal(row.status, 'VALID');
    assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 1);
  }
  const fake = createFakeDb();
  seedDecisionWithIssuedReceipt(fake, 1);
  const store = createAuthorityStore(fake, (key) => (key === 'exec-1' ? factsFor(1) : undefined));
  fake.db.transaction(() => store.recordAuthority('exec-1'));
  const badRow = (fake.tables.explicit_decision_next_round_authority as Row[])[0] as Row;
  badRow.observed_at = '2026-12-23 02:00:00';
  expectStoreError(() => store.lookupReceipt('rcpt2-1'), NEXT_ROUND_AUTHORITY_STORE_ROW_INVALID, 'observed_at');
  expectStoreError(() => store.getProjectionByEvidence('ev-1'), NEXT_ROUND_AUTHORITY_STORE_ROW_INVALID, 'observed_at');
});
