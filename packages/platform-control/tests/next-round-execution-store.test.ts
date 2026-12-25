/** EL-09/DEC2B2A 独立执行账生产读写工厂：无库合同正反例（假 db 内存表/事务快照/ON CONFLICT/唯一约束/FK）
 *  + 迁移哨兵断言。覆盖：迁移契约在场；17 列写入与三态原样入账；事务缺失拒；真实 app.org_id 核租户；
 *  未解析/封闭键/空假事实/读取器抛错零写入；异域、run/source/credential/evidence/判据、完成>观察、
 *  observedAt>now、坏时钟交叉拒；同刻合法边界（完成==观察、观察==now）；同键重放幂等且时钟前进采信
 *  原行 recorded_at；同键异依据/异内容冲突；同 source、同 receipt、跨域 receipt 唯一冲突零写入；
 *  resolveExecution 精确 8 键、四域隔离、缺行 undefined、仅查本表不触权威账、坏行抛错不吞、时间窗失效；
 *  FK 缺原件传播零写入；真实 createNextRoundAuthorityStore 先写后读消费三态、无执行不写；
 *  写前同连接四域+evidenceId 只读真实 explicit 决策 run_id：同run/缺失/错域/畸形拒写零写。 */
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
} from '../src/delivery/explicit-decision-store.js';
import {
  createNextRoundAuthorityStore,
  NEXT_ROUND_AUTHORITY_STORE_INVALID,
} from '../src/delivery/next-round-authority-store.js';
import {
  createNextRoundExecutionStore,
  NEXT_ROUND_EXECUTION_STORE_CONFLICT,
  NEXT_ROUND_EXECUTION_STORE_INVALID,
  NEXT_ROUND_EXECUTION_STORE_NOT_ELIGIBLE,
  NEXT_ROUND_EXECUTION_STORE_ROW_INVALID,
  type NextRoundExecutionComparison,
  type NextRoundExecutionTerminal,
} from '../src/delivery/next-round-execution-store.js';

type Row = Record<string, unknown>;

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
const BASIS_DIGEST = 'c'.repeat(64);
const BASIS_REF = 'criterion://round-2/crit-1@v1';
const RECEIPT_ISSUED_AT = '2026-12-23T01:30:00.000Z';
const TERMINAL_COMPLETED_AT = '2026-12-23T01:45:00.000Z';
const EXECUTION_OBSERVED_AT = '2026-12-23T02:00:00.000Z';
const EXECUTION_NOW = '2026-12-23T03:00:00.000Z';
const AUTHORITY_NOW = '2026-12-23T03:00:00.000Z';
const EXECUTION_FACTS_KEYS = [
  'receiptId', 'evidenceId', 'runId', 'plannedRoundId', 'criterionId', 'outcome', 'observedAt', 'source',
] as const;
const APP_ORG_READ_SQL = "SELECT current_setting('app.org_id', true) AS org_id";
const DECISION_RUN_READ_SQL = 'SELECT run_id FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=?';
const EXECUTION_INSERT_SQL = 'INSERT INTO explicit_decision_next_round_execution(execution_key, receipt_id, evidence_id, project_id, org_id, region_id, run_id, source, planned_round_id, criterion_id, outcome, observed_at, basis_ref, basis_content_digest, tenant_id, recorded_at, recorded_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING execution_key';
const EXECUTION_SELECT_SQL = 'SELECT execution_key, receipt_id, evidence_id, project_id, org_id, region_id, run_id, source, planned_round_id, criterion_id, outcome, observed_at, basis_ref, basis_content_digest, tenant_id, recorded_at, recorded_by FROM explicit_decision_next_round_execution WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND execution_key=?';
const AUTHORITY_KEYS_14 = [
  'receiptId', 'evidenceId', 'projectId', 'orgId', 'regionId', 'target', 'knowledgeRef',
  'runId', 'plannedRoundId', 'criterionId', 'outcome', 'observedAt', 'source', 'status',
] as const;

const createFakeDb = () => {
  let tables: Record<string, Row[]> = {
    explicit_decisions: [],
    explicit_decision_outbox: [],
    explicit_decision_receipt_links: [],
    delivery_final_receipts: [],
    explicit_decision_next_round_authority: [],
    explicit_decision_next_round_execution: [],
  };
  let appOrgId: string | null = SCOPE.tenantId;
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
      if (!(tables.explicit_decisions as Row[]).some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => item.receipt_id === row.receipt_id)
        || rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
          && item.source === row.source);
    } else if (table === 'explicit_decision_next_round_execution') {
      // 四域复合 FK 指向 explicit_decisions 原件；execution_key/receipt_id 全局唯一；同域 source 唯一。
      if (!(tables.explicit_decisions as Row[]).some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => item.execution_key === row.execution_key)
        || rows.some((item) => item.receipt_id === row.receipt_id)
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
          if (compact.startsWith("SELECT current_setting('app.org_id', true)")) return { org_id: appOrgId };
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
    setAppOrgId(value: string | null) { appOrgId = value; },
  };
};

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

/** 独立执行单测种子：仅满足迁移四域复合 FK 指向 explicit_decisions 原件的最小行。 */
const seedDecisionTouch = (
  fake: ReturnType<typeof createFakeDb>,
  scope: ExplicitDecisionScope = SCOPE,
  evidenceId = 'ev-1',
): void => {
  (fake.tables.explicit_decisions as Row[]).push({
    tenant_id: scope.tenantId,
    project_id: scope.projectId,
    org_id: scope.orgId,
    region_id: scope.regionId,
    evidence_id: evidenceId,
    run_id: 'run-1',
  });
};

const terminalFor = (overrides: Partial<NextRoundExecutionTerminal> = {}): NextRoundExecutionTerminal => ({
  tenantId: SCOPE.tenantId,
  projectId: SCOPE.projectId,
  orgId: SCOPE.orgId,
  regionId: SCOPE.regionId,
  runId: 'run-2',
  source: 'exec-src-1',
  credential: 'cred-1',
  evidenceId: 'ev-1',
  plannedRoundId: 'round-2',
  criterionId: 'crit-1',
  completedAt: TERMINAL_COMPLETED_AT,
  ...overrides,
});

const comparisonFor = (overrides: Partial<NextRoundExecutionComparison> = {}): NextRoundExecutionComparison => ({
  tenantId: SCOPE.tenantId,
  projectId: SCOPE.projectId,
  orgId: SCOPE.orgId,
  regionId: SCOPE.regionId,
  runId: 'run-2',
  source: 'exec-src-1',
  credential: 'cred-1',
  evidenceId: 'ev-1',
  receiptId: 'rcpt2-1',
  plannedRoundId: 'round-2',
  criterionId: 'crit-1',
  outcome: 'IMPROVED',
  observedAt: EXECUTION_OBSERVED_AT,
  basisRef: BASIS_REF,
  basisContentDigest: BASIS_DIGEST,
  ...overrides,
});

const createExecutionStore = (
  fake: ReturnType<typeof createFakeDb>,
  readers: {
    terminal?: (executionEventKey: string) => NextRoundExecutionTerminal | undefined;
    comparison?: (executionEventKey: string) => NextRoundExecutionComparison | undefined;
  } = {},
  options: { scope?: ExplicitDecisionScope; now?: () => string; actorId?: string } = {},
) => createNextRoundExecutionStore({
  db: fake.db,
  scope: options.scope ?? SCOPE,
  actorId: options.actorId ?? 'executor-r2',
  now: options.now ?? (() => EXECUTION_NOW),
  resolveTerminal: readers.terminal ?? ((key) => (key === 'exec-1' ? terminalFor() : undefined)),
  resolveComparison: readers.comparison ?? ((key) => (key === 'exec-1' ? comparisonFor() : undefined)),
});

const storeFor = (
  fake: ReturnType<typeof createFakeDb>,
  terminal: unknown,
  comparison: unknown,
  options: { scope?: ExplicitDecisionScope; now?: () => string } = {},
) => createExecutionStore(fake, {
  terminal: () => terminal as NextRoundExecutionTerminal | undefined,
  comparison: () => comparison as NextRoundExecutionComparison | undefined,
}, options);

const expectError = (fn: () => unknown, code: string, detail: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof PlatformError
    && error.code === code
    && error.message.includes(detail));
};

test('migration sentinel: independent execution ledger contract is present', () => {
  const migration = readFileSync(new URL('../pg/migrations/el-09-next-round-execution.sql', import.meta.url), 'utf8');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS explicit_decision_next_round_execution \(/);
  assert.match(migration, /execution_key TEXT NOT NULL/);
  assert.match(migration, /basis_ref TEXT NOT NULL/);
  assert.match(migration, /basis_content_digest TEXT NOT NULL/);
  assert.match(migration, /CONSTRAINT explicit_decision_next_round_execution_execution_key_uq UNIQUE \(execution_key\)/);
  assert.match(migration, /CONSTRAINT explicit_decision_next_round_execution_receipt_uq UNIQUE \(receipt_id\)/);
  assert.match(migration, /CONSTRAINT explicit_decision_next_round_execution_source_uq UNIQUE \(tenant_id, project_id, org_id, region_id, source\)/);
  assert.match(migration, /outcome IN \('IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'\)/);
  assert.match(migration, /basis_content_digest ~ '\^\[0-9a-f\]\{64\}\$'/);
  assert.match(migration, /explicit_decision_next_round_execution_guard_trg/);
});

test('recordExecution writes all 17 columns from independent readers; all three outcomes preserved', () => {
  const fake = createFakeDb();
  const outcomes = ['IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'] as const;
  for (let index = 1; index <= 3; index += 1) seedDecisionTouch(fake, SCOPE, `ev-${index}`);
  const store = createExecutionStore(fake, {
    terminal: (key) => {
      const match = /^exec-([123])$/.exec(key);
      return match === null ? undefined : terminalFor({ evidenceId: `ev-${match[1]}`, source: `exec-src-${match[1]}` });
    },
    comparison: (key) => {
      const match = /^exec-([123])$/.exec(key);
      if (match === null) return undefined;
      const index = Number(match[1]);
      return comparisonFor({
        evidenceId: `ev-${index}`,
        receiptId: `rcpt2-${index}`,
        source: `exec-src-${index}`,
        outcome: outcomes[index - 1],
      });
    },
  });
  for (let index = 1; index <= 3; index += 1) {
    const { record, duplicate } = fake.db.transaction(() => store.recordExecution(`exec-${index}`));
    assert.equal(duplicate, false);
    assert.deepEqual(record, {
      executionKey: `exec-${index}`,
      receiptId: `rcpt2-${index}`,
      evidenceId: `ev-${index}`,
      projectId: SCOPE.projectId,
      orgId: SCOPE.orgId,
      regionId: SCOPE.regionId,
      runId: 'run-2',
      source: `exec-src-${index}`,
      plannedRoundId: 'round-2',
      criterionId: 'crit-1',
      outcome: outcomes[index - 1],
      observedAt: EXECUTION_OBSERVED_AT,
      basisRef: BASIS_REF,
      basisContentDigest: BASIS_DIGEST,
    });
    const resolved = store.resolveExecution(`exec-${index}`);
    assert.deepEqual(Object.keys(resolved ?? {}).sort(), [...EXECUTION_FACTS_KEYS].sort());
    assert.deepEqual(resolved, {
      receiptId: `rcpt2-${index}`,
      evidenceId: `ev-${index}`,
      runId: 'run-2',
      plannedRoundId: 'round-2',
      criterionId: 'crit-1',
      outcome: outcomes[index - 1],
      observedAt: EXECUTION_OBSERVED_AT,
      source: `exec-src-${index}`,
    });
  }
  const rows = fake.tables.explicit_decision_next_round_execution as Row[];
  assert.equal(rows.length, 3);
  for (let index = 1; index <= 3; index += 1) {
    const row = rows[index - 1] as Row;
    assert.deepEqual(Object.keys(row).sort(), [
      'execution_key', 'receipt_id', 'evidence_id', 'project_id', 'org_id', 'region_id', 'run_id', 'source',
      'planned_round_id', 'criterion_id', 'outcome', 'observed_at', 'basis_ref', 'basis_content_digest',
      'tenant_id', 'recorded_at', 'recorded_by',
    ].sort());
    assert.equal(row.execution_key, `exec-${index}`);
    assert.equal(row.tenant_id, SCOPE.tenantId);
    assert.equal(row.outcome, outcomes[index - 1]);
    assert.equal(row.basis_ref, BASIS_REF);
    assert.equal(row.basis_content_digest, BASIS_DIGEST);
    assert.equal(row.recorded_at, EXECUTION_NOW);
    assert.equal(row.recorded_by, 'executor-r2');
  }
  // 本工厂仅触碰执行表、app.org_id 与唯一新增的只读决策 run_id 核（精确 SQL/参数断言，无其他表、无 UPDATE）
  assert.equal(fake.calls.filter((call) => call.sql.includes('explicit_decision_next_round_authority')).length, 0);
  assert.equal(fake.calls.filter((call) => call.sql.startsWith('UPDATE ')).length, 0);
  assert.equal(fake.calls.filter((call) => call.sql === APP_ORG_READ_SQL).length, 3);
  const decisionReads = fake.calls.filter((call) => call.sql === DECISION_RUN_READ_SQL);
  assert.equal(decisionReads.length, 3);
  decisionReads.forEach((call, index) => {
    assert.deepEqual(call.params, [SCOPE.tenantId, SCOPE.projectId, SCOPE.orgId, SCOPE.regionId, `ev-${index + 1}`]);
  });
  assert.equal(fake.calls.filter((call) => call.sql === EXECUTION_INSERT_SQL).length, 3);
  assert.equal(fake.calls.filter((call) => call.sql === EXECUTION_SELECT_SQL).length, 3);
  assert.equal(fake.calls.filter((call) => call.sql !== APP_ORG_READ_SQL && call.sql !== DECISION_RUN_READ_SQL
    && call.sql !== EXECUTION_INSERT_SQL && call.sql !== EXECUTION_SELECT_SQL).length, 0);
});

test('recordExecution requires caller-held same-connection transaction and real app.org_id tenant', () => {
  const fake = createFakeDb();
  seedDecisionTouch(fake);
  const store = createExecutionStore(fake);
  expectError(() => store.recordExecution('exec-1'), EXPLICIT_DECISION_INVALID, 'transaction:required');
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 0);
  fake.setAppOrgId(OTHER_SCOPE.tenantId);
  expectError(() => fake.db.transaction(() => store.recordExecution('exec-1')), NEXT_ROUND_EXECUTION_STORE_INVALID, 'app.org_id');
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 0);
  fake.setAppOrgId(null);
  expectError(() => fake.db.transaction(() => store.recordExecution('exec-1')), NEXT_ROUND_EXECUTION_STORE_INVALID, 'app.org_id');
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 0);
  fake.setAppOrgId(SCOPE.tenantId);
  assert.equal(fake.db.transaction(() => store.recordExecution('exec-1')).duplicate, false);
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 1);
});

test('recordExecution fails closed on unresolved readers, closed-key violations, fake facts, and reader throws', () => {
  const fake = createFakeDb();
  seedDecisionTouch(fake);
  const missingKey = Object.fromEntries(Object.entries(comparisonFor()).filter(([key]) => key !== 'basisRef'));
  const cases: Array<{ label: string; terminal: unknown; comparison: unknown; detail: string }> = [
    { label: 'terminal unresolved', terminal: undefined, comparison: comparisonFor(), detail: 'terminal.unresolved' },
    { label: 'comparison unresolved', terminal: terminalFor(), comparison: undefined, detail: 'comparison.unresolved' },
    { label: 'terminal extra key', terminal: { ...terminalFor(), extra: 'x' }, comparison: comparisonFor(), detail: 'terminal.keys' },
    { label: 'comparison missing key', terminal: terminalFor(), comparison: missingKey, detail: 'comparison.keys' },
    { label: 'terminal empty run', terminal: terminalFor({ runId: '' }), comparison: comparisonFor(), detail: 'terminal.runId' },
    { label: 'comparison empty receipt', terminal: terminalFor(), comparison: comparisonFor({ receiptId: '  ' }), detail: 'comparison.receiptId' },
    { label: 'fake outcome', terminal: terminalFor(), comparison: comparisonFor({ outcome: 'BETTER' as unknown as NextRoundExecutionComparison['outcome'] }), detail: 'comparison.outcome' },
    { label: 'basis digest not canonical', terminal: terminalFor(), comparison: comparisonFor({ basisContentDigest: 'C'.repeat(64) }), detail: 'comparison.basisContentDigest' },
    { label: 'basis ref blank', terminal: terminalFor(), comparison: comparisonFor({ basisRef: '  ' }), detail: 'comparison.basisRef' },
    { label: 'bad observedAt', terminal: terminalFor(), comparison: comparisonFor({ observedAt: '2026-12-23 02:00:00' }), detail: 'comparison.observedAt' },
    { label: 'bad completedAt', terminal: terminalFor({ completedAt: 'not-a-time' }), comparison: comparisonFor(), detail: 'terminal.completedAt' },
  ];
  for (const item of cases) {
    const store = storeFor(fake, item.terminal, item.comparison);
    expectError(() => fake.db.transaction(() => store.recordExecution('exec-1')),
      NEXT_ROUND_EXECUTION_STORE_INVALID, item.detail);
  }
  const boom = createExecutionStore(fake, {
    terminal: () => { throw new Error('terminal exploded'); },
    comparison: () => comparisonFor(),
  });
  assert.throws(() => fake.db.transaction(() => boom.recordExecution('exec-1')), /terminal exploded/);
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 0);
});

test('recordExecution cross-checks domain, run/source/credential/evidence, criterion, completion order', () => {
  const fake = createFakeDb();
  seedDecisionTouch(fake);
  const cases: Array<{ label: string; terminal: NextRoundExecutionTerminal; comparison: NextRoundExecutionComparison; detail: string }> = [
    { label: 'terminal domain', terminal: terminalFor({ tenantId: OTHER_SCOPE.tenantId }), comparison: comparisonFor(), detail: 'terminal.scope' },
    { label: 'comparison domain', terminal: terminalFor(), comparison: comparisonFor({ regionId: 'region-2' }), detail: 'comparison.scope' },
    { label: 'run mismatch', terminal: terminalFor({ runId: 'run-3' }), comparison: comparisonFor(), detail: 'execution.runId.mismatch' },
    { label: 'source mismatch', terminal: terminalFor(), comparison: comparisonFor({ source: 'exec-src-2' }), detail: 'execution.source.mismatch' },
    { label: 'credential mismatch', terminal: terminalFor(), comparison: comparisonFor({ credential: 'cred-2' }), detail: 'execution.credential.mismatch' },
    { label: 'evidence mismatch', terminal: terminalFor({ evidenceId: 'ev-2' }), comparison: comparisonFor(), detail: 'execution.evidenceId.mismatch' },
    { label: 'planned round mismatch', terminal: terminalFor({ plannedRoundId: 'round-9' }), comparison: comparisonFor(), detail: 'plan.criterion.mismatch' },
    { label: 'criterion mismatch', terminal: terminalFor(), comparison: comparisonFor({ criterionId: 'crit-9' }), detail: 'plan.criterion.mismatch' },
    { label: 'completed after observed', terminal: terminalFor({ completedAt: '2026-12-23T02:00:00.001Z' }), comparison: comparisonFor(), detail: 'completedAt.after.observedAt' },
  ];
  for (const item of cases) {
    const store = createExecutionStore(fake, {
      terminal: () => item.terminal,
      comparison: () => item.comparison,
    });
    expectError(() => fake.db.transaction(() => store.recordExecution('exec-1')),
      NEXT_ROUND_EXECUTION_STORE_NOT_ELIGIBLE, item.detail);
  }
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 0);
});

test('recordExecution timing boundaries: equal completion/observation/now legal; future or bad clock rejected', () => {
  const atEqual = createFakeDb();
  seedDecisionTouch(atEqual);
  const equalStore = storeFor(atEqual, terminalFor({ completedAt: EXECUTION_OBSERVED_AT }), comparisonFor());
  const equalWrite = atEqual.db.transaction(() => equalStore.recordExecution('exec-1'));
  assert.equal(equalWrite.duplicate, false);
  assert.equal(equalWrite.record.observedAt, EXECUTION_OBSERVED_AT);
  assert.equal(equalWrite.record.source, 'exec-src-1');

  const atNow = createFakeDb();
  seedDecisionTouch(atNow);
  const nowStore = storeFor(atNow, terminalFor(), comparisonFor({ observedAt: EXECUTION_NOW }));
  assert.equal(atNow.db.transaction(() => nowStore.recordExecution('exec-1')).record.observedAt, EXECUTION_NOW);

  const fakeFuture = createFakeDb();
  seedDecisionTouch(fakeFuture);
  const futureStore = storeFor(fakeFuture, terminalFor(), comparisonFor({ observedAt: '2026-12-23T03:00:00.001Z' }));
  expectError(() => fakeFuture.db.transaction(() => futureStore.recordExecution('exec-1')),
    NEXT_ROUND_EXECUTION_STORE_INVALID, 'observedAt.future');
  assert.equal((fakeFuture.tables.explicit_decision_next_round_execution as Row[]).length, 0);

  const fakeBadNow = createFakeDb();
  seedDecisionTouch(fakeBadNow);
  const badNowStore = createExecutionStore(fakeBadNow, {}, { now: () => 'not-a-canonical-time' });
  expectError(() => fakeBadNow.db.transaction(() => badNowStore.recordExecution('exec-1')),
    NEXT_ROUND_EXECUTION_STORE_INVALID, 'now');
  assert.equal((fakeBadNow.tables.explicit_decision_next_round_execution as Row[]).length, 0);
});

test('idempotent replay keeps original recorded_at with advanced clock; altered basis or content and key collisions conflict', () => {
  const fake = createFakeDb();
  seedDecisionTouch(fake);
  const store = createExecutionStore(fake);
  const first = fake.db.transaction(() => store.recordExecution('exec-1'));
  assert.equal(first.duplicate, false);
  const advanced = createExecutionStore(fake, {}, { now: () => '2026-12-23T09:00:00.000Z' });
  const replay = fake.db.transaction(() => advanced.recordExecution('exec-1'));
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.record, first.record);
  const rows = fake.tables.explicit_decision_next_round_execution as Row[];
  assert.equal(rows.length, 1);
  assert.equal((rows[0] as Row).recorded_at, EXECUTION_NOW);
  assert.equal((rows[0] as Row).recorded_by, 'executor-r2');

  // 同键异依据/异内容（唯一冲突回读后全指纹不符）显式拒，原行基础不动
  const rebasisDigest = storeFor(fake, terminalFor(), comparisonFor({ basisContentDigest: 'd'.repeat(64) }));
  expectError(() => fake.db.transaction(() => rebasisDigest.recordExecution('exec-1')),
    NEXT_ROUND_EXECUTION_STORE_CONFLICT, '同键执行内容冲突');
  const rebasisRef = storeFor(fake, terminalFor(), comparisonFor({ basisRef: 'criterion://tampered' }));
  expectError(() => fake.db.transaction(() => rebasisRef.recordExecution('exec-1')),
    NEXT_ROUND_EXECUTION_STORE_CONFLICT, '同键执行内容冲突');
  const reoutcome = storeFor(fake, terminalFor(), comparisonFor({ outcome: 'NOT_IMPROVED' }));
  expectError(() => fake.db.transaction(() => reoutcome.recordExecution('exec-1')),
    NEXT_ROUND_EXECUTION_STORE_CONFLICT, '同键执行内容冲突');
  assert.equal((rows[0] as Row).basis_content_digest, BASIS_DIGEST);
  assert.equal((rows[0] as Row).outcome, 'IMPROVED');
  assert.equal(rows.length, 1);

  // 同 source 异 key：同域 source 唯一冲突，本域无该键原行 → 显式拒零写入
  const sameSource = storeFor(fake, terminalFor(), comparisonFor({ receiptId: 'rcpt2-other' }));
  expectError(() => fake.db.transaction(() => sameSource.recordExecution('exec-other')),
    NEXT_ROUND_EXECUTION_STORE_CONFLICT, '执行账唯一冲突');
  // 同 receipt 异 source/key：receipt 全局唯一冲突 → 显式拒零写入
  const sameReceipt = storeFor(fake, terminalFor({ source: 'exec-src-2' }), comparisonFor({ source: 'exec-src-2' }));
  expectError(() => fake.db.transaction(() => sameReceipt.recordExecution('exec-other2')),
    NEXT_ROUND_EXECUTION_STORE_CONFLICT, '执行账唯一冲突');
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 1);
});

test('receipt uniqueness is global: cross-domain receipt occupation is rejected with zero writes', () => {
  const fake = createFakeDb();
  seedDecisionTouch(fake, SCOPE, 'ev-1');
  seedDecisionTouch(fake, OTHER_SCOPE, 'ev-t2');
  const tenant1 = createExecutionStore(fake);
  const tenant2 = createExecutionStore(fake, {
    terminal: (key) => {
      if (key === 'exec-t2') return terminalFor({ tenantId: OTHER_SCOPE.tenantId, evidenceId: 'ev-t2', source: 'exec-src-t2' });
      if (key === 'exec-claim') return terminalFor({ tenantId: OTHER_SCOPE.tenantId, evidenceId: 'ev-t2', source: 'exec-src-claim' });
      return undefined;
    },
    comparison: (key) => {
      if (key === 'exec-t2') return comparisonFor({ tenantId: OTHER_SCOPE.tenantId, evidenceId: 'ev-t2', receiptId: 'rcpt2-t2', source: 'exec-src-t2' });
      if (key === 'exec-claim') return comparisonFor({ tenantId: OTHER_SCOPE.tenantId, evidenceId: 'ev-t2', receiptId: 'rcpt2-1', source: 'exec-src-claim' });
      return undefined;
    },
  }, { scope: OTHER_SCOPE });
  assert.equal(fake.db.transaction(() => tenant1.recordExecution('exec-1')).duplicate, false);
  fake.setAppOrgId(OTHER_SCOPE.tenantId);
  assert.equal(fake.db.transaction(() => tenant2.recordExecution('exec-t2')).duplicate, false);
  expectError(() => fake.db.transaction(() => tenant2.recordExecution('exec-claim')),
    NEXT_ROUND_EXECUTION_STORE_CONFLICT, '执行账唯一冲突');
  fake.setAppOrgId(SCOPE.tenantId);
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 2);
});

test('resolveExecution returns exact 8 keys, is four-domain scoped, and undefined on missing or foreign row', () => {
  const fake = createFakeDb();
  seedDecisionTouch(fake, SCOPE, 'ev-1');
  seedDecisionTouch(fake, OTHER_SCOPE, 'ev-t2');
  const store = createExecutionStore(fake);
  fake.db.transaction(() => store.recordExecution('exec-1'));
  const facts = store.resolveExecution('exec-1');
  assert.deepEqual(Object.keys(facts ?? {}).sort(), [...EXECUTION_FACTS_KEYS].sort());
  assert.deepEqual(facts, {
    receiptId: 'rcpt2-1',
    evidenceId: 'ev-1',
    runId: 'run-2',
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    observedAt: EXECUTION_OBSERVED_AT,
    source: 'exec-src-1',
  });
  assert.equal(store.resolveExecution('exec-missing'), undefined);
  const other = createExecutionStore(fake, {
    terminal: () => terminalFor({ tenantId: OTHER_SCOPE.tenantId, evidenceId: 'ev-t2', source: 'exec-src-t2' }),
    comparison: () => comparisonFor({ tenantId: OTHER_SCOPE.tenantId, evidenceId: 'ev-t2', receiptId: 'rcpt2-t2', source: 'exec-src-t2' }),
  }, { scope: OTHER_SCOPE });
  fake.setAppOrgId(OTHER_SCOPE.tenantId);
  fake.db.transaction(() => other.recordExecution('exec-t2'));
  fake.setAppOrgId(SCOPE.tenantId);
  assert.equal(store.resolveExecution('exec-t2'), undefined);
  assert.equal(other.resolveExecution('exec-t2')?.receiptId, 'rcpt2-t2');
  assert.equal(store.resolveExecution('exec-1')?.source, 'exec-src-1');
  expectError(() => store.resolveExecution(''), NEXT_ROUND_EXECUTION_STORE_INVALID, 'executionEventKey');
});

test('resolveExecution only reads its own table, never touches authority, and fails closed on corrupt rows', () => {
  const fake = createFakeDb();
  seedDecisionTouch(fake);
  const store = createExecutionStore(fake);
  fake.db.transaction(() => store.recordExecution('exec-1'));
  const base = fake.calls.length;
  assert.equal(store.resolveExecution('exec-1')?.outcome, 'IMPROVED');
  const readCalls = fake.calls.slice(base);
  assert.equal(readCalls.length, 1);
  assert.match((readCalls[0] as { sql: string }).sql,
    /^SELECT .* FROM explicit_decision_next_round_execution WHERE tenant_id=\? AND project_id=\? AND org_id=\? AND region_id=\? AND execution_key=\?$/);
  assert.equal(readCalls.filter((call) => call.sql.includes('explicit_decision_next_round_authority')
    || call.sql.startsWith('INSERT') || call.sql.startsWith('UPDATE')).length, 0);

  const row = (fake.tables.explicit_decision_next_round_execution as Row[])[0] as Row;
  const patches: Array<{ patch: Row; detail: string }> = [
    { patch: { observed_at: '2026-12-23 02:00:00' }, detail: 'observed_at' },
    { patch: { basis_content_digest: 'ZZ' }, detail: 'basis_content_digest' },
    { patch: { outcome: 'MAYBE' }, detail: 'outcome' },
  ];
  for (const item of patches) {
    const snapshot = { ...row };
    Object.assign(row, item.patch);
    expectError(() => store.resolveExecution('exec-1'), NEXT_ROUND_EXECUTION_STORE_ROW_INVALID, item.detail);
    Object.assign(row, snapshot);
  }
  // 时间窗动态失效：返回 undefined，行原样保留（不改不删）
  row.recorded_at = '2026-12-23T02:30:00.000Z';
  row.observed_at = '2026-12-23T02:45:00.000Z';
  assert.equal(store.resolveExecution('exec-1'), undefined);
  row.observed_at = EXECUTION_OBSERVED_AT;
  row.recorded_at = '2026-12-23T04:00:00.000Z';
  assert.equal(store.resolveExecution('exec-1'), undefined);
  row.recorded_at = EXECUTION_NOW;
  const regressed = createExecutionStore(fake, {}, { now: () => '2026-12-23T02:30:00.000Z' });
  assert.equal(regressed.resolveExecution('exec-1'), undefined);
  const brokenClock = createExecutionStore(fake, {}, { now: () => 'not-a-canonical-time' });
  expectError(() => brokenClock.resolveExecution('exec-1'), NEXT_ROUND_EXECUTION_STORE_INVALID, 'now');
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 1);
});

test('missing original decision is rejected before write with zero execution writes', () => {
  const fake = createFakeDb();
  const store = createExecutionStore(fake);
  expectError(() => fake.db.transaction(() => store.recordExecution('exec-1')),
    NEXT_ROUND_EXECUTION_STORE_NOT_ELIGIBLE, 'decision.missing');
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 0);
  assert.equal(fake.calls.filter((call) => call.sql === DECISION_RUN_READ_SQL).length, 1);
  assert.equal(fake.calls.filter((call) => call.sql === EXECUTION_INSERT_SQL).length, 0);
  assert.equal(fake.calls.filter((call) => call.sql.startsWith('UPDATE ')).length, 0);
});

test('real createNextRoundAuthorityStore consumes execution written first; no execution means no authority write', () => {
  const fake = createFakeDb();
  const outcomes = ['IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'] as const;
  for (let index = 1; index <= 3; index += 1) seedDecisionWithIssuedReceipt(fake, index);
  const executionStore = createExecutionStore(fake, {
    terminal: (key) => {
      const match = /^exec-([123])$/.exec(key);
      return match === null ? undefined : terminalFor({ evidenceId: `ev-${match[1]}`, source: `exec-src-${match[1]}` });
    },
    comparison: (key) => {
      const match = /^exec-([123])$/.exec(key);
      if (match === null) return undefined;
      const index = Number(match[1]);
      return comparisonFor({
        evidenceId: `ev-${index}`,
        receiptId: `rcpt2-${index}`,
        source: `exec-src-${index}`,
        outcome: outcomes[index - 1],
      });
    },
  });
  const authority = createNextRoundAuthorityStore({
    db: fake.db,
    scope: SCOPE,
    actorId: 'executor-1',
    now: () => AUTHORITY_NOW,
    resolveExecution: (key) => executionStore.resolveExecution(key),
  });
  // 无执行不写：先于执行入账消费权威账 → 显式拒、零权威写入
  expectError(() => fake.db.transaction(() => authority.recordAuthority('exec-1')),
    NEXT_ROUND_AUTHORITY_STORE_INVALID, 'executionEventKey.unresolved');
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 0);
  for (let index = 1; index <= 3; index += 1) {
    const recorded = fake.db.transaction(() => executionStore.recordExecution(`exec-${index}`));
    assert.equal(recorded.duplicate, false);
    const consumed = fake.db.transaction(() => authority.recordAuthority(`exec-${index}`));
    assert.equal(consumed.duplicate, false);
    assert.deepEqual(Object.keys(consumed.record).sort(), [...AUTHORITY_KEYS_14].sort());
    assert.equal(consumed.record.receiptId, `rcpt2-${index}`);
    assert.equal(consumed.record.evidenceId, `ev-${index}`);
    assert.equal(consumed.record.runId, 'run-2');
    assert.equal(consumed.record.plannedRoundId, 'round-2');
    assert.equal(consumed.record.criterionId, 'crit-1');
    assert.equal(consumed.record.outcome, outcomes[index - 1]);
    assert.equal(consumed.record.observedAt, EXECUTION_OBSERVED_AT);
    assert.equal(consumed.record.source, `exec-src-${index}`);
    assert.equal(consumed.record.status, 'VALID');
    assert.equal(consumed.record.projectId, SCOPE.projectId);
    assert.equal(consumed.record.orgId, SCOPE.orgId);
    assert.equal(consumed.record.regionId, SCOPE.regionId);
    assert.equal(authority.lookupReceipt(`rcpt2-${index}`)?.status, 'VALID');
    assert.equal(authority.getProjectionByEvidence(`ev-${index}`)?.outcome, outcomes[index - 1]);
  }
  const replay = fake.db.transaction(() => authority.recordAuthority('exec-1'));
  assert.equal(replay.duplicate, true);
  assert.equal((fake.tables.explicit_decision_next_round_authority as Row[]).length, 3);
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 3);
});

test('same-run execution is rejected before write against persisted decision run_id for all three outcomes', () => {
  const outcomes = ['IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'] as const;
  for (const outcome of outcomes) {
    const fake = createFakeDb();
    seedDecisionTouch(fake);
    const store = storeFor(fake, terminalFor({ runId: 'run-1' }), comparisonFor({ runId: 'run-1', outcome }));
    expectError(() => fake.db.transaction(() => store.recordExecution('exec-1')),
      NEXT_ROUND_EXECUTION_STORE_NOT_ELIGIBLE, 'execution.runId.same');
    assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 0);
    const decisionReads = fake.calls.filter((call) => call.sql === DECISION_RUN_READ_SQL);
    assert.equal(decisionReads.length, 1);
    assert.deepEqual(decisionReads[0]?.params,
      [SCOPE.tenantId, SCOPE.projectId, SCOPE.orgId, SCOPE.regionId, 'ev-1']);
    assert.equal(fake.calls.filter((call) => call.sql === EXECUTION_INSERT_SQL).length, 0);
    assert.equal(fake.calls.filter((call) => call.sql.startsWith('UPDATE ')).length, 0);
  }
});

test('persisted decision lookup is four-domain scoped and fails closed on wrong-domain or malformed run_id with zero writes', () => {
  const fake = createFakeDb();
  seedDecisionTouch(fake, OTHER_SCOPE, 'ev-t2');
  const wrongDomain = createExecutionStore(fake, {
    terminal: () => terminalFor({ evidenceId: 'ev-t2', source: 'exec-src-t2' }),
    comparison: () => comparisonFor({ evidenceId: 'ev-t2', receiptId: 'rcpt2-t2', source: 'exec-src-t2' }),
  });
  expectError(() => fake.db.transaction(() => wrongDomain.recordExecution('exec-t2')),
    NEXT_ROUND_EXECUTION_STORE_NOT_ELIGIBLE, 'decision.missing');
  assert.equal((fake.tables.explicit_decision_next_round_execution as Row[]).length, 0);
  const wrongDomainReads = fake.calls.filter((call) => call.sql === DECISION_RUN_READ_SQL);
  assert.equal(wrongDomainReads.length, 1);
  assert.deepEqual(wrongDomainReads[0]?.params,
    [SCOPE.tenantId, SCOPE.projectId, SCOPE.orgId, SCOPE.regionId, 'ev-t2']);
  assert.equal(fake.calls.filter((call) => call.sql === EXECUTION_INSERT_SQL).length, 0);

  for (const badRun of ['', '  ', 42, null, undefined]) {
    const malformed = createFakeDb();
    (malformed.tables.explicit_decisions as Row[]).push({
      tenant_id: SCOPE.tenantId,
      project_id: SCOPE.projectId,
      org_id: SCOPE.orgId,
      region_id: SCOPE.regionId,
      evidence_id: 'ev-1',
      run_id: badRun,
    });
    const store = storeFor(malformed, terminalFor(), comparisonFor());
    expectError(() => malformed.db.transaction(() => store.recordExecution('exec-1')),
      NEXT_ROUND_EXECUTION_STORE_INVALID, 'decision.runId');
    assert.equal((malformed.tables.explicit_decision_next_round_execution as Row[]).length, 0);
    assert.equal(malformed.calls.filter((call) => call.sql === DECISION_RUN_READ_SQL).length, 1);
    assert.equal(malformed.calls.filter((call) => call.sql === EXECUTION_INSERT_SQL).length, 0);
  }
});
