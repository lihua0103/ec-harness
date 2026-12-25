/** AXPC1R 候选级证据查证 PC 受信只读宿主：真工厂 + 真 store（显式决策/权威/执行账）+ 仅底层内存假连接。
 *  覆盖：构造期拒伪 store/缺授权/错域/占位执行账、R1 二键投影与撤回复验、R2 真执行账内部构造与
 *  resolveExecution 逐键核、三态、歧义、跨域、R2 撤回/撤销、嵌套事务拒、实例字段重绑不生效、
 *  每笔读租户上下文 set_config/current_setting 复核、成功读取零写入不回填；另用 registerHooks 封死
 *  pg-connection 后以真实 PgPlatformStore 构造绑定跑真工厂正测（仿 explicit-decision-production 范式）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import type { PgConnection } from '../src/pg/pg-connection.js';
import type {
  BindExplicitDecisionReceiptInput,
  ExplicitDecisionInput,
  ExplicitDecisionScope,
  ExplicitDecisionTrusted,
} from '../src/delivery/explicit-decision-store.js';
import type {
  NextRoundAuthorityOutcome,
  NextRoundExecutionFacts,
} from '../src/delivery/next-round-authority-store.js';
import type {
  NextRoundExecutionComparison,
  NextRoundExecutionStore,
  NextRoundExecutionTerminal,
} from '../src/delivery/next-round-execution-store.js';

/** 先 registerHooks 精确封死底层 pg-connection，再动态导入生产模块（仿 prod.test:54/73/311）。 */
const MOCK_PG_CONNECTION_SOURCE = `
export let backendFactory = null;
export function __setMockBackendFactory(factory) { backendFactory = factory; }
export class PgConnection {
  constructor(connectionString, options) {
    if (typeof backendFactory !== 'function') throw new Error('AXPC1R mock backend not configured');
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
      throw new Error(`AXPC1R blocked real pg worker load: ${url}`);
    }
    return nextLoad(url, context);
  },
});
const {
  CANDIDATE_AUTHORITY_READER_INVALID,
  createCandidateAuthorityReader,
  createCandidateAuthorityReaderFromBinding,
} = await import('../src/delivery/candidate-authority-reader.js');
const { createExplicitDecisionStore } = await import('../src/delivery/explicit-decision-store.js');
const { createNextRoundAuthorityStore } = await import('../src/delivery/next-round-authority-store.js');
const { createNextRoundExecutionStore } = await import('../src/delivery/next-round-execution-store.js');
const { PgPlatformStore, pgRunAuthorizationInsertBinding } = await import('../src/pg/pg-platform-store.js');
const { PlatformError } = await import('../src/registry.js');
const pgStub = (await import(MOCK_PG_CONNECTION_URL)) as unknown as {
  __setMockBackendFactory: (factory: () => unknown) => void;
};
assert.equal(mockHits >= 1, true, 'pg-connection 桩解析必须已命中');
if (typeof pgConnectionHook?.deregister !== 'function') {
  throw new Error('AXPC1R registerHooks deregister unavailable');
}
pgConnectionHook.deregister();

type Row = Record<string, unknown>;

const createFakeDb = () => {
  let tables: Record<string, Row[]> = {
    explicit_decisions: [],
    explicit_decision_outbox: [],
    explicit_decision_receipt_links: [],
    delivery_final_receipts: [],
    explicit_decision_next_round_authority: [],
    explicit_decision_next_round_execution: [],
  };
  let orgId: string | null = null;
  let setConfigWrites = true;
  const calls: { sql: string; params: unknown[] }[] = [];
  const unique23505 = () => Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
  const foreign23503 = () => Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' });
  const sameDomain = (row: Row, tenantId: unknown, projectId: unknown, org: unknown, regionId: unknown): boolean =>
    row.tenant_id === tenantId && row.project_id === projectId && row.org_id === org && row.region_id === regionId;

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
        || rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
          && item.idempotency_key === row.idempotency_key)
        || (row.retracts_evidence_id !== null && rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
          && item.retracts_evidence_id === row.retracts_evidence_id));
    } else if (table === 'explicit_decision_outbox') {
      if (!(tables.explicit_decisions as Row[]).some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && (item.outbox_event_id === row.outbox_event_id
          || (item.evidence_id === row.evidence_id && item.event_type === row.event_type)));
    } else if (table === 'explicit_decision_receipt_links') {
      if (!(tables.explicit_decisions as Row[]).some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)
        || rows.some((item) => item.receipt_id === row.receipt_id);
    } else if (table === 'explicit_decision_next_round_authority') {
      if (!(tables.explicit_decisions as Row[]).some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => item.receipt_id === row.receipt_id)
        || rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
          && item.source === row.source);
    } else if (table === 'explicit_decision_next_round_execution') {
      if (!(tables.explicit_decisions as Row[]).some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
        && item.evidence_id === row.evidence_id)) throw foreign23503();
      conflict = rows.some((item) => item.execution_key === row.execution_key)
        || rows.some((item) => item.receipt_id === row.receipt_id)
        || rows.some((item) => sameDomain(item, row.tenant_id, row.project_id, row.org_id, row.region_id)
          && item.source === row.source);
    } else {
      // 真实 PgPlatformStore 构造器会写 scenario_catalog 等旁路表；本桩只关注显式决策/执行/权威表。
      return returningMatch === null ? { changes: 1 } : { [returningMatch[1] as string]: row[returningMatch[1] as string] };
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
      const [tenantId, projectId, org, regionId, outboxEventId] = params.slice(1);
      const hit = (tables.explicit_decision_outbox as Row[]).find((row) => sameDomain(row, tenantId, projectId, org, regionId)
        && row.outbox_event_id === outboxEventId && row.state === 'PENDING');
      if (hit === undefined) return { changes: 0 };
      hit.state = 'DELIVERED';
      hit.delivered_at = deliveredAt;
      return { changes: 1 };
    }
    if (sql.startsWith("UPDATE explicit_decision_next_round_authority SET status='REVOKED' WHERE ")) {
      const [tenantId, projectId, org, regionId, receiptId] = params;
      const hit = (tables.explicit_decision_next_round_authority as Row[]).find((row) => sameDomain(row, tenantId, projectId, org, regionId)
        && row.receipt_id === receiptId && row.status === 'VALID');
      if (hit === undefined) return { changes: 0 };
      hit.status = 'REVOKED';
      return { changes: 1 };
    }
    throw new Error(`unsupported update: ${sql}`);
  };

  const db = {
    transactionDepth: 0,
    exec(): void { /* 内存桩：DDL/初始化语句吞掉 */ },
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
            if (setConfigWrites) orgId = String(params[0]);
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
    db: db as unknown as PgConnection & { transaction<T>(fn: () => T): T },
    get tables() { return tables; },
    get orgId() { return orgId; },
    setOrgId(value: string | null) { orgId = value; },
    setConfigWrites(value: boolean) { setConfigWrites = value; },
    calls,
  };
};

const SCOPE: ExplicitDecisionScope = { tenantId: 'tenant-1', projectId: 'project-1', orgId: 'org-1', regionId: 'region-1' };
const OTHER_SCOPE: ExplicitDecisionScope = { tenantId: 'tenant-2', projectId: 'project-1', orgId: 'org-1', regionId: 'region-1' };
const TRUSTED: ExplicitDecisionTrusted = { actorId: 'actor-1', roleId: 'clinician', now: '2026-12-23T01:00:00.000Z' };
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const RECEIPT_ISSUED_AT = '2026-12-23T01:30:00.000Z';
const EXEC_OBSERVED_AT = '2026-12-23T02:00:00.000Z';
const EXEC_NOW = '2026-12-23T02:30:00.000Z';
const AUTHORITY_NOW = '2026-12-23T03:00:00.000Z';

const decisionInput = (overrides: Partial<ExplicitDecisionInput> = {}): ExplicitDecisionInput => ({
  schemaVersion: 'decision-evidence/v1',
  evidenceId: 'ev-1',
  idempotencyKey: 'idem-ev-1',
  runId: 'run-1',
  projectId: SCOPE.projectId,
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

const receiptPayload = (scope: ExplicitDecisionScope, receiptId: string): Record<string, unknown> => ({
  receiptId,
  receiptType: 'final',
  state: 'ACTIVE',
  producerRunId: 'run-1',
  artifactId: 'artifact-1',
  revision: 7,
  identity: { tenantId: scope.tenantId, projectId: scope.projectId, artifactId: 'artifact-1', revision: 7 },
  artifact: { path: 'out/final.json', sha256: SHA_A, sizeBytes: 10, mediaType: 'application/json' },
  scope: { orgId: scope.orgId, regionId: scope.regionId, projectId: scope.projectId, sceneId: 'scene-1', formationVersion: '1' },
  createdAt: RECEIPT_ISSUED_AT,
});

const seedDecisionWithReceipt = (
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
      projectId: scope.projectId,
    }), TRUSTED);
  });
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
    payload: JSON.stringify(receiptPayload(scope, receiptId)),
  });
  fake.db.transaction(() => {
    decisions.bindReceipt(scope, bindInput({ evidenceId, receiptId }), { actorId: 'actor-1' });
  });
};

const createExecutionLedger = (fake: ReturnType<typeof createFakeDb>, scope: ExplicitDecisionScope = SCOPE) => {
  const terminals = new Map<string, NextRoundExecutionTerminal>();
  const comparisons = new Map<string, NextRoundExecutionComparison>();
  const store: NextRoundExecutionStore = createNextRoundExecutionStore({
    db: fake.db,
    scope,
    actorId: 'executor-1',
    now: () => EXEC_NOW,
    resolveTerminal: (key) => terminals.get(key),
    resolveComparison: (key) => comparisons.get(key),
  });
  const seed = (
    key: string,
    options: { index: number; outcome: NextRoundAuthorityOutcome; receiptId: string; source: string; evidenceId?: string },
  ): void => {
    const evidenceId = options.evidenceId ?? `ev-${options.index}`;
    terminals.set(key, {
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      orgId: scope.orgId,
      regionId: scope.regionId,
      runId: 'run-2',
      source: options.source,
      credential: 'cred-1',
      evidenceId,
      plannedRoundId: 'round-2',
      criterionId: 'crit-1',
      completedAt: '2026-12-23T01:45:00.000Z',
    });
    comparisons.set(key, {
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      orgId: scope.orgId,
      regionId: scope.regionId,
      runId: 'run-2',
      source: options.source,
      credential: 'cred-1',
      evidenceId,
      receiptId: options.receiptId,
      plannedRoundId: 'round-2',
      criterionId: 'crit-1',
      outcome: options.outcome,
      observedAt: EXEC_OBSERVED_AT,
      basisRef: 'basis-1',
      basisContentDigest: SHA_B,
    });
    fake.setOrgId(scope.tenantId);
    fake.db.transaction(() => store.recordExecution(key));
  };
  return { store, seed, terminals, comparisons };
};

const createAuthorityLedger = (
  fake: ReturnType<typeof createFakeDb>,
  executionStore: NextRoundExecutionStore,
  scope: ExplicitDecisionScope = SCOPE,
) => {
  const store = createNextRoundAuthorityStore({
    db: fake.db,
    scope,
    actorId: 'executor-1',
    now: () => AUTHORITY_NOW,
    resolveExecution: (key) => executionStore.resolveExecution(key),
  });
  const seed = (key: string): void => {
    fake.db.transaction(() => store.recordAuthority(key));
  };
  return { store, seed };
};

const createHost = (
  fake: ReturnType<typeof createFakeDb>,
  ledger: ReturnType<typeof createExecutionLedger>,
  scope: ExplicitDecisionScope = SCOPE,
) => {
  const binding = { connection: fake.db as PgConnection, transaction: fake.db.transaction };
  const reader = createCandidateAuthorityReaderFromBinding({
    binding,
    scope,
    actorId: 'executor-1',
    now: () => AUTHORITY_NOW,
    resolveTerminal: (key: string) => ledger.terminals.get(key),
    resolveComparison: (key: string) => ledger.comparisons.get(key),
  });
  return { reader, binding };
};

const expectInvalid = (fn: () => unknown, detail: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof PlatformError
    && error.code === CANDIDATE_AUTHORITY_READER_INVALID
    && error.message.includes(detail));
};

const seedAuthorityStack = (
  fake: ReturnType<typeof createFakeDb>,
  options: { index?: number; key?: string; outcome?: NextRoundAuthorityOutcome; receiptId?: string; source?: string } = {},
) => {
  const index = options.index ?? 1;
  const key = options.key ?? 'exec-1';
  const receiptId = options.receiptId ?? `rcpt2-${index}`;
  const source = options.source ?? `exec-src-${index}`;
  seedDecisionWithReceipt(fake, index);
  const ledger = createExecutionLedger(fake);
  ledger.seed(key, { index, outcome: options.outcome ?? 'IMPROVED', receiptId, source });
  const authority = createAuthorityLedger(fake, ledger.store);
  authority.seed(key);
  return { ledger, authority };
};

const createRealStoreHost = (
  fake: ReturnType<typeof createFakeDb>,
  ledger: ReturnType<typeof createExecutionLedger>,
) => {
  pgStub.__setMockBackendFactory(() => fake.db as unknown);
  const realStore = new PgPlatformStore('postgres://stub.invalid:5432/axpc1r') as unknown as object;
  const binding = pgRunAuthorizationInsertBinding(realStore);
  assert.ok(binding !== undefined, 'real PgPlatformStore must expose construction binding');
  const reader = createCandidateAuthorityReader({
    store: realStore,
    scope: SCOPE,
    actorId: 'executor-1',
    now: () => AUTHORITY_NOW,
    resolveTerminal: (key: string) => ledger.terminals.get(key),
    resolveComparison: (key: string) => ledger.comparisons.get(key),
  });
  return { reader, realStore, binding: binding! };
};

test('constructor fails closed: pseudo store, missing/bad authorization snapshot, placeholder execution ledger', () => {
  const fake = createFakeDb();
  const ledger = createExecutionLedger(fake);
  const binding = { connection: fake.db, transaction: fake.db.transaction };
  const resolvers = {
    resolveTerminal: (key: string) => ledger.terminals.get(key),
    resolveComparison: (key: string) => ledger.comparisons.get(key),
  };
  const base = { binding, scope: SCOPE, actorId: 'executor-1', now: () => AUTHORITY_NOW, ...resolvers };
  const storeBase = { store: { connection: fake.db }, scope: SCOPE, actorId: 'executor-1', now: base.now, ...resolvers };
  // 非真实 PgPlatformStore（无构造绑定）一律拒；未装授权快照/坏域/坏执行读取器一律拒
  expectInvalid(() => createCandidateAuthorityReader(storeBase), 'store');
  expectInvalid(() => createCandidateAuthorityReader({ ...storeBase, store: fake.db }), 'store');
  expectInvalid(() => createCandidateAuthorityReader({ ...base, binding: undefined }), 'config');
  expectInvalid(() => createCandidateAuthorityReader({ scope: SCOPE, actorId: 'executor-1', now: base.now, ...resolvers }), 'config');
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({ scope: SCOPE, actorId: 'executor-1', now: base.now, ...resolvers }), 'config');
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({ ...base, scope: { ...SCOPE, tenantId: '' } }), 'scope.tenantId');
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({ ...base, scope: { tenantId: 't', projectId: 'p', orgId: 'o' } }), 'scope.keys');
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({ ...base, scope: { ...SCOPE, extra: 'x' } }), 'scope.keys');
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({ ...base, actorId: '' }), 'actorId');
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({ ...base, now: 'now' }), 'now');
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({ ...base, binding: { connection: fake.db } }), 'binding');
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({ ...base, binding: { connection: null, transaction: fake.db.transaction } }), 'binding');
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({ ...base, resolveTerminal: 'x' }), 'resolveTerminal');
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({ ...base, resolveComparison: 'x' }), 'resolveComparison');
  // 占位/任意结构执行账不再接受：旧 execution 键一律 config 拒
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({
    ...base, execution: ledger.store,
  }), 'config');
  expectInvalid(() => createCandidateAuthorityReaderFromBinding({
    ...base,
    execution: { resolveExecution: () => undefined, recordExecution: () => ({}) },
  }), 'config');
});

test('R1 returns two-key contract projection and re-verifies retraction; read-only and no backfill', () => {
  const fake = createFakeDb();
  seedDecisionWithReceipt(fake, 1);
  const ledger = createExecutionLedger(fake);
  const { reader } = createHost(fake, ledger);
  assert.deepEqual(Object.keys(reader).sort(), ['pc', 'scope']);
  assert.deepEqual(reader.scope, SCOPE);
  assert.equal(Object.isFrozen(reader.scope), true);
  assert.equal(Object.isFrozen(reader.pc), true);

  const before = fake.calls.length;
  const rowsBefore = JSON.stringify(fake.tables);
  const link = reader.pc.getReceiptLinkByEvidence(SCOPE, 'ev-1');
  assert.deepEqual(link, { evidenceId: 'ev-1', receiptId: 'rcpt-1' });
  assert.deepEqual(Object.keys(link as object).sort(), ['evidenceId', 'receiptId']);
  assert.equal(Object.isFrozen(link), true);
  assert.equal(reader.pc.getReceiptLinkByEvidence(SCOPE, 'ev-missing'), undefined);
  const readCalls = fake.calls.slice(before);
  assert.ok(readCalls.length > 0);
  assert.equal(readCalls.some((call) => /^(INSERT|UPDATE|DELETE)/i.test(call.sql)), false);
  assert.equal(JSON.stringify(fake.tables), rowsBefore);

  const decisions = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => {
    decisions.retractDecision(SCOPE, {
      evidenceId: 'ev-retract-1',
      idempotencyKey: 'idem-retract-1',
      retractsEvidenceId: 'ev-1',
      observedAt: '2026-12-23T00:30:00.000Z',
      sourceEventId: 'src-retract-1',
    }, TRUSTED);
  });
  assert.equal(reader.pc.getReceiptLinkByEvidence(SCOPE, 'ev-1'), undefined);
});

test('scope drift is rejected and foreign-domain data is not visible', () => {
  const fake = createFakeDb();
  seedDecisionWithReceipt(fake, 1);
  seedDecisionWithReceipt(fake, 1, OTHER_SCOPE, 'ev-t2', 'rcpt-t2');
  const ownExec = createExecutionLedger(fake, SCOPE);
  ownExec.seed('exec-1', { index: 1, outcome: 'IMPROVED', receiptId: 'rcpt2-1', source: 'exec-src-1' });
  const ownAuthority = createAuthorityLedger(fake, ownExec.store, SCOPE);
  ownAuthority.seed('exec-1');
  const otherExec = createExecutionLedger(fake, OTHER_SCOPE);
  otherExec.seed('exec-t2', {
    index: 1, evidenceId: 'ev-t2', outcome: 'IMPROVED', receiptId: 'rcpt2-t2', source: 'exec-src-t2',
  });
  const otherAuthority = createAuthorityLedger(fake, otherExec.store, OTHER_SCOPE);
  otherAuthority.seed('exec-t2');
  fake.setOrgId(null);
  const { reader } = createHost(fake, ownExec);

  expectInvalid(() => reader.pc.getReceiptLinkByEvidence({ ...SCOPE, tenantId: 'tenant-2' }, 'ev-1'), 'scope.mismatch');
  expectInvalid(() => reader.pc.getReceiptLinkByEvidence({ ...SCOPE, regionId: 'region-9' }, 'ev-1'), 'scope.mismatch');
  assert.equal(reader.pc.getReceiptLinkByEvidence(SCOPE, 'ev-1')?.receiptId, 'rcpt-1');
  // 他域同 evidence 的权威行不进入本域投影/反查
  assert.equal(reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1')?.receiptId, 'rcpt2-1');
  assert.equal(reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-t2'), undefined);
  assert.equal(reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1')?.status, 'VALID');
});

test('R2 wires real execution ledger resolveExecution and exposes all three outcomes read-only', () => {
  const fake = createFakeDb();
  for (let index = 1; index <= 3; index += 1) seedDecisionWithReceipt(fake, index);
  const outcomes: NextRoundAuthorityOutcome[] = ['IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'];
  const ledger = createExecutionLedger(fake);
  outcomes.forEach((outcome, i) => {
    ledger.seed(`exec-${i + 1}`, { index: i + 1, outcome, receiptId: `rcpt2-${i + 1}`, source: `exec-src-${i + 1}` });
  });
  const authority = createAuthorityLedger(fake, ledger.store);
  for (let index = 1; index <= 3; index += 1) authority.seed(`exec-${index}`);
  const { reader } = createHost(fake, ledger);

  const before = fake.calls.length;
  const rowsBefore = JSON.stringify(fake.tables);
  for (let index = 1; index <= 3; index += 1) {
    const projection = reader.pc.nextRoundAuthority.getProjectionByEvidence(`ev-${index}`);
    assert.deepEqual(projection, {
      receiptId: `rcpt2-${index}`,
      evidenceId: `ev-${index}`,
      plannedRoundId: 'round-2',
      criterionId: 'crit-1',
      outcome: outcomes[index - 1],
      observedAt: EXEC_OBSERVED_AT,
    });
    assert.equal(Object.isFrozen(projection), true);
    const record = reader.pc.nextRoundAuthority.lookupReceipt(`rcpt2-${index}`);
    assert.equal(record?.status, 'VALID');
    assert.equal(record?.outcome, outcomes[index - 1]);
    assert.equal(record?.evidenceId, `ev-${index}`);
  }
  assert.equal(reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-missing'), undefined);
  assert.equal(reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-missing'), undefined);
  const readCalls = fake.calls.slice(before);
  assert.ok(readCalls.length > 0);
  assert.equal(readCalls.some((call) => /^(INSERT|UPDATE|DELETE)/i.test(call.sql)), false);
  assert.equal(JSON.stringify(fake.tables), rowsBefore);
});

test('R2 retraction kills lookup and projection; R2 revocation is visible but projection dies', () => {
  const fake = createFakeDb();
  const { ledger, authority } = seedAuthorityStack(fake);
  const { reader } = createHost(fake, ledger);
  assert.equal(reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1')?.status, 'VALID');
  assert.equal(reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1')?.receiptId, 'rcpt2-1');

  const decisions = createExplicitDecisionStore(fake.db);
  fake.db.transaction(() => {
    decisions.retractDecision(SCOPE, {
      evidenceId: 'ev-retract-1',
      idempotencyKey: 'idem-retract-1',
      retractsEvidenceId: 'ev-1',
      observedAt: '2026-12-23T00:30:00.000Z',
      sourceEventId: 'src-retract-1',
    }, TRUSTED);
  });
  assert.equal(reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1'), undefined);
  assert.equal(reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1'), undefined);

  const fake2 = createFakeDb();
  const stack2 = seedAuthorityStack(fake2);
  const host2 = createHost(fake2, stack2.ledger);
  fake2.db.transaction(() => stack2.authority.store.revokeAuthority('rcpt2-1'));
  assert.equal(host2.reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1')?.status, 'REVOKED');
  assert.equal(host2.reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1'), undefined);
});

test('R2 ambiguity: two authority rows for one evidence yield no projection, lookup each still works', () => {
  const fake = createFakeDb();
  seedDecisionWithReceipt(fake, 1);
  const ledger = createExecutionLedger(fake);
  ledger.seed('exec-a', { index: 1, outcome: 'IMPROVED', receiptId: 'rcpt2-a', source: 'exec-src-a' });
  ledger.seed('exec-b', { index: 1, outcome: 'NOT_IMPROVED', receiptId: 'rcpt2-b', source: 'exec-src-b' });
  const authority = createAuthorityLedger(fake, ledger.store);
  authority.seed('exec-a');
  authority.seed('exec-b');
  const { reader } = createHost(fake, ledger);
  const rowsBefore = JSON.stringify(fake.tables);
  assert.equal(reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1'), undefined);
  assert.equal(reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-a')?.outcome, 'IMPROVED');
  assert.equal(reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-b')?.outcome, 'NOT_IMPROVED');
  assert.equal(JSON.stringify(fake.tables), rowsBefore);
});

test('R2 read binds execution table by four-domain+receipt_id; missing, duplicate and mismatch fail closed', () => {
  const positive = createFakeDb();
  const positiveStack = seedAuthorityStack(positive);
  const positiveHost = createHost(positive, positiveStack.ledger);
  assert.equal(positiveHost.reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1')?.outcome, 'IMPROVED');
  assert.equal(positiveHost.reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1')?.outcome, 'IMPROVED');

  const missing = createFakeDb();
  const missingStack = seedAuthorityStack(missing);
  const missingHost = createHost(missing, missingStack.ledger);
  (missing.tables.explicit_decision_next_round_execution as Row[]).length = 0;
  expectInvalid(() => missingHost.reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1'), 'execution.missing');
  expectInvalid(() => missingHost.reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1'), 'execution.missing');

  const duplicate = createFakeDb();
  const duplicateStack = seedAuthorityStack(duplicate);
  const duplicateHost = createHost(duplicate, duplicateStack.ledger);
  const executionRow = (duplicate.tables.explicit_decision_next_round_execution as Row[])[0] as Row;
  (duplicate.tables.explicit_decision_next_round_execution as Row[]).push({ ...executionRow, execution_key: 'exec-dup' });
  expectInvalid(() => duplicateHost.reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1'), 'execution.duplicate');
  expectInvalid(() => duplicateHost.reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1'), 'execution.duplicate');

  const mismatch = createFakeDb();
  const mismatchStack = seedAuthorityStack(mismatch);
  const mismatchHost = createHost(mismatch, mismatchStack.ledger);
  const authorityRow = (mismatch.tables.explicit_decision_next_round_authority as Row[])[0] as Row;
  authorityRow.outcome = 'NOT_IMPROVED';
  expectInvalid(() => mismatchHost.reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1'), 'execution.mismatch');
  expectInvalid(() => mismatchHost.reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1'), 'execution.mismatch');

  // 第二个单因素错配：仅权威行 runId 与执行事实漂移，动态读仍通过，直达真 resolveExecution 逐键核。
  const runMismatch = createFakeDb();
  const runMismatchStack = seedAuthorityStack(runMismatch);
  const runMismatchHost = createHost(runMismatch, runMismatchStack.ledger);
  const runMismatchRow = (runMismatch.tables.explicit_decision_next_round_authority as Row[])[0] as Row;
  runMismatchRow.run_id = 'run-9';
  expectInvalid(() => runMismatchHost.reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1'), 'execution.mismatch');
  expectInvalid(() => runMismatchHost.reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1'), 'execution.mismatch');
});

test('R2 lookupReceipt returns the independently expected 14-key authority record', () => {
  const fake = createFakeDb();
  const stack = seedAuthorityStack(fake);
  const { reader } = createHost(fake, stack.ledger);
  const record = reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1');
  assert.deepEqual(record, {
    receiptId: 'rcpt2-1',
    evidenceId: 'ev-1',
    projectId: SCOPE.projectId,
    orgId: SCOPE.orgId,
    regionId: SCOPE.regionId,
    target: { objectType: 'artifact', businessObjectId: 'artifact-1', version: 'v1', revision: 3, sha256: SHA_A },
    knowledgeRef: { entryId: 'kn-1', revision: 2, contentDigest: SHA_B, scope: 'project' },
    runId: 'run-2',
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    observedAt: EXEC_OBSERVED_AT,
    source: 'exec-src-1',
    status: 'VALID',
  });
});

test('R2 read rejects when the unique execution_key row disappears before real resolveExecution', () => {
  const fake = createFakeDb();
  const stack = seedAuthorityStack(fake);
  const vanishingDb = Object.create(fake.db) as PgConnection;
  vanishingDb.prepare = (sql: string) => {
    const compact = sql.replace(/\s+/g, ' ').trim();
    if (compact.includes('FROM explicit_decision_next_round_execution') && compact.includes('execution_key=?')) {
      (fake.tables.explicit_decision_next_round_execution as Row[]).length = 0;
    }
    return fake.db.prepare(sql);
  };
  const reader = createCandidateAuthorityReaderFromBinding({
    binding: { connection: vanishingDb, transaction: fake.db.transaction },
    scope: SCOPE,
    actorId: 'executor-1',
    now: () => AUTHORITY_NOW,
    resolveTerminal: (key: string) => stack.ledger.terminals.get(key),
    resolveComparison: (key: string) => stack.ledger.comparisons.get(key),
  });
  expectInvalid(() => reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1'), 'execution.unresolved');
});

test('tenant context second readback rejection is separate from the pre-set tenant mismatch', () => {
  const fake = createFakeDb();
  const stack = seedAuthorityStack(fake);
  const { reader } = createHost(fake, stack.ledger);
  fake.setOrgId(null);
  fake.setConfigWrites(false);
  const before = fake.calls.length;
  assert.throws(() => reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1'), (error: unknown) =>
    error instanceof PlatformError
    && error.code === CANDIDATE_AUTHORITY_READER_INVALID
    && error.message.includes('app.org_id')
    && !error.message.includes('app.org_id.mismatch'));
  const rejectedCalls = fake.calls.slice(before);
  assert.deepEqual(rejectedCalls.map((call) => call.sql), [
    "SELECT current_setting('app.org_id', true) AS org_id",
    "SELECT set_config('app.org_id', ?, true)",
    "SELECT current_setting('app.org_id', true) AS org_id",
  ]);
  assert.equal(rejectedCalls.some((call) => call.sql.includes('explicit_decision')), false);
  assert.equal((fake.db as unknown as { transactionDepth: number }).transactionDepth, 0);
});

test('tenant context: each read sets app.org_id=tenantId and verifies current_setting; mismatch rejects before business reads', () => {
  const fake = createFakeDb();
  const stack = seedAuthorityStack(fake);
  const { reader } = createHost(fake, stack.ledger);
  fake.setOrgId('tenant-other');
  const before = fake.calls.length;
  expectInvalid(() => reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1'), 'app.org_id.mismatch');
  const rejectedCalls = fake.calls.slice(before);
  assert.equal(rejectedCalls.some((call) => call.sql.includes('explicit_decision')), false);
  assert.equal((fake.db as unknown as { transactionDepth: number }).transactionDepth, 0);

  fake.setOrgId(null);
  const readBefore = fake.calls.length;
  const rowsBefore = JSON.stringify(fake.tables);
  assert.equal(reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1')?.status, 'VALID');
  const readCalls = fake.calls.slice(readBefore);
  assert.ok(readCalls.some((call) => call.sql.startsWith("SELECT set_config('app.org_id', ?, true)")));
  assert.equal(fake.orgId, SCOPE.tenantId);
  assert.equal(readCalls.some((call) => /^(INSERT|UPDATE|DELETE)/i.test(call.sql)), false);
  assert.equal(JSON.stringify(fake.tables), rowsBefore);
});

test('nested transaction is rejected; instance field rebinding does not change fixed connection/transaction', () => {
  const fake = createFakeDb();
  const stack = seedAuthorityStack(fake);
  const { reader, binding } = createHost(fake, stack.ledger);

  const callsBefore = fake.calls.length;
  assert.throws(() => fake.db.transaction(() => reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1')), (error: unknown) =>
    error instanceof PlatformError && error.code === CANDIDATE_AUTHORITY_READER_INVALID
    && error.message.includes('transaction:nested'));
  assert.equal((fake.db as unknown as { transactionDepth: number }).transactionDepth, 0);
  assert.equal(fake.calls.length, callsBefore);
  assert.equal(reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1')?.receiptId, 'rcpt2-1');

  // 重绑绑定对象字段：构造期已固定原连接/原事务，后续改写不生效
  const other = createFakeDb();
  const mutable = binding as unknown as { connection: unknown; transaction: unknown };
  mutable.connection = other.db;
  mutable.transaction = () => { throw new Error('rebound transaction must not be used'); };
  assert.equal(reader.pc.getReceiptLinkByEvidence(SCOPE, 'ev-1')?.receiptId, 'rcpt-1');
  assert.equal(reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1')?.receiptId, 'rcpt2-1');
  assert.equal(other.calls.length, 0);
});

test('non-canonical trusted clock fails closed on read without writes', () => {
  const fake = createFakeDb();
  const stack = seedAuthorityStack(fake);
  const reader = createCandidateAuthorityReaderFromBinding({
    binding: { connection: fake.db, transaction: fake.db.transaction },
    scope: SCOPE,
    actorId: 'executor-1',
    now: () => 'not-a-canonical-time',
    resolveTerminal: (key: string) => stack.ledger.terminals.get(key),
    resolveComparison: (key: string) => stack.ledger.comparisons.get(key),
  });
  const rowsBefore = JSON.stringify(fake.tables);
  assert.throws(() => reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1'), (error: unknown) =>
    error instanceof PlatformError && error.code === 'NEXT_ROUND_AUTHORITY_STORE_INVALID');
  assert.throws(() => reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1'), (error: unknown) =>
    error instanceof PlatformError && error.code === 'NEXT_ROUND_AUTHORITY_STORE_INVALID');
  assert.equal(JSON.stringify(fake.tables), rowsBefore);
});

test('real PgPlatformStore factory positive: fixed construction binding, R1/R2 reads, revocation and wrong-domain fail closed', () => {
  const fake = createFakeDb();
  const stack = seedAuthorityStack(fake);
  const { reader } = createRealStoreHost(fake, stack.ledger);
  assert.deepEqual(reader.scope, SCOPE);
  assert.deepEqual(reader.pc.getReceiptLinkByEvidence(SCOPE, 'ev-1'), { evidenceId: 'ev-1', receiptId: 'rcpt-1' });
  assert.deepEqual(reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1'), {
    receiptId: 'rcpt2-1',
    evidenceId: 'ev-1',
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    observedAt: EXEC_OBSERVED_AT,
  });
  assert.equal(reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1')?.status, 'VALID');
  expectInvalid(() => reader.pc.getReceiptLinkByEvidence({ ...SCOPE, tenantId: 'tenant-2' }, 'ev-1'), 'scope.mismatch');

  fake.db.transaction(() => stack.authority.store.revokeAuthority('rcpt2-1'));
  assert.equal(reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1')?.status, 'REVOKED');
  assert.equal(reader.pc.nextRoundAuthority.getProjectionByEvidence('ev-1'), undefined);

  // 撤回复核走真 PgPlatformStore 绑定连接
  const fake2 = createFakeDb();
  const stack2 = seedAuthorityStack(fake2);
  const host2 = createRealStoreHost(fake2, stack2.ledger);
  const decisions = createExplicitDecisionStore(fake2.db);
  fake2.db.transaction(() => {
    decisions.retractDecision(SCOPE, {
      evidenceId: 'ev-retract-1',
      idempotencyKey: 'idem-retract-1',
      retractsEvidenceId: 'ev-1',
      observedAt: '2026-12-23T00:30:00.000Z',
      sourceEventId: 'src-retract-1',
    }, TRUSTED);
  });
  assert.equal(host2.reader.pc.getReceiptLinkByEvidence(SCOPE, 'ev-1'), undefined);
  assert.equal(host2.reader.pc.nextRoundAuthority.lookupReceipt('rcpt2-1'), undefined);
});

test('real PgPlatformStore factory: placeholder execution config and scope drift rejected without reads/writes', () => {
  const fake = createFakeDb();
  const stack = seedAuthorityStack(fake);
  const { reader } = createRealStoreHost(fake, stack.ledger);
  const before = fake.calls.length;
  expectInvalid(() => reader.pc.getReceiptLinkByEvidence({ ...SCOPE, orgId: 'org-other' }, 'ev-1'), 'scope.mismatch');
  assert.equal(fake.calls.length, before);
  expectInvalid(() => createCandidateAuthorityReader({
    store: reader as unknown,
    scope: SCOPE,
    actorId: 'executor-1',
    now: () => AUTHORITY_NOW,
    resolveTerminal: (key: string) => stack.ledger.terminals.get(key),
    resolveComparison: (key: string) => stack.ledger.comparisons.get(key),
    execution: stack.ledger.store,
  } as unknown), 'config');
});
