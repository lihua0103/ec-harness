/** R6H4：FinalReceipt HTTP 集成测试用「真 PgPlatformStore + 底层纯内存 PgConnection」夹具。
 *  在加载 PgPlatformStore 之前用 Node24 registerHooks 把唯一底层连接导入换成纯内存桩；
 *  不加载真实 pg-connection / worker、不使用真实连接串、不连任何 PG。
 *  不绕过生产围栏：签发/撤回经 PgPlatformStore 构造器绑定的受控 atomic writer、同连接事务、
 *  制品咨询锁与一次性 fence token 三写；旧 InMemory 假 DB 的反例断言在 http 测试内独立保留。 */
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';

/** 与 final-receipt-http.test.ts 共用的合成夹具常量（无真实业务数据）。 */
export const HTTP_FINAL_RECEIPT_FIXTURE = {
  sha: 'a'.repeat(64),
  snap: 'b'.repeat(64),
  org: 'ORG1',
  project: 'P1',
  artifactId: 'art-1',
  producerRunId: 'run-p1',
  formationId: 'formation-a',
  reviewAttemptId: 'attempt-1',
  producerRoleId: 'clinical.dm',
  revisionReceiptId: 'rev-rcpt-1',
  qcReceiptId: 'qc-rcpt-1',
  now: '2026-12-22T00:00:00.000Z',
} as const;

const MOCK_PG_CONNECTION_SOURCE = `
export let backendFactory = null;
export function __setMockBackendFactory(factory) { backendFactory = factory; }
export class PgConnection {
  constructor(connectionString, options) {
    if (typeof backendFactory !== 'function') throw new Error('R6H4 mock backend not configured');
    this.__r6h4Backend = backendFactory(connectionString, options);
  }
  get migratedControlSchema() { return false; }
  get transactionDepth() { return this.__r6h4Backend.transactionDepth; }
  prepare(sql) { return this.__r6h4Backend.prepare(sql); }
  exec(sql) { if (this.__r6h4Backend && typeof this.__r6h4Backend.exec === 'function') this.__r6h4Backend.exec(sql); }
  transaction(action) { return this.__r6h4Backend.transaction(action); }
  close() { if (this.__r6h4Backend && typeof this.__r6h4Backend.close === 'function') this.__r6h4Backend.close(); }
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

let mockConnectionResolutionHits = 0;
let blockedRealConnectionLoads = 0;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const isPgConnection = specifier === './pg-connection.js' || specifier === './pg-connection.ts'
      || specifier.endsWith('/pg-connection.js') || specifier.endsWith('/pg-connection.ts');
    if (isPgConnection) {
      mockConnectionResolutionHits += 1;
      return { url: MOCK_PG_CONNECTION_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MOCK_PG_CONNECTION_URL) {
      return { format: 'module', source: MOCK_PG_CONNECTION_SOURCE, shortCircuit: true };
    }
    if (/\/src\/pg\/pg-connection\.(?:ts|js)$/.test(url) || /pg-connection-worker\.mjs$/.test(url)) {
      blockedRealConnectionLoads += 1;
      throw new Error(`R6H4 blocked real pg-connection load: ${url}`);
    }
    return nextLoad(url, context);
  },
});

export interface HttpPgFixtureOptions {
  runState?: string;
  qcSealed?: boolean;
  revisionChain?: boolean;
  identityRows?: Array<{ tenant_id: string; project_id: string; artifact_id: string }>;
  /** 错误注入：DEC1B 链接行插入抛错（验证与签发同事务整单回滚）。 */
  failLinkInsert?: boolean;
  /** 错误注入：决策 recorded outbox 插入抛错。 */
  failDecisionOutboxInsert?: boolean;
}

export interface HttpPgFixtureState {
  receipts: Map<string, Record<string, unknown>>;
  allocations: unknown[][];
  outbox: unknown[][];
  receiptWrites: unknown[][];
  decisions: Array<Record<string, unknown>>;
  decisionOutbox: Array<Record<string, unknown>>;
  links: Array<Record<string, unknown>>;
  prepares: number;
  rollbacks: number;
  txDepth: number;
}

const FX = HTTP_FINAL_RECEIPT_FIXTURE;
const HEX64 = /^[a-f0-9]{64}$/;

const receiptRowOf = (params: readonly unknown[]): Record<string, unknown> => ({
  receipt_id: params[0], schema_version: params[1], idempotency_key: params[2], issuance_key: params[3],
  tenant_id: params[4], project_id: params[5], artifact_id: params[6], revision: params[7],
  receipt_type: params[8], terminal_state: params[9], state: params[10], previous_state: params[11],
  state_changed_at: params[12], producer_run_id: params[13], formation_id: params[14],
  review_attempt_id: params[15], consumer_run_id: params[16], consumer_purpose: params[17],
  consumer_authorized: params[18], eligibility_state: params[19], eligibility_frozen_at: params[20],
  eligibility_snapshot_digest: params[21], fence_token: params[22], parent_receipt_id: params[23],
  artifact_path: params[24], artifact_sha256: params[25], artifact_size_bytes: params[26],
  artifact_media_type: params[27], receipt_digest: params[28], payload: params[29],
  created_at: params[30], updated_at: params[31], revoked_by: params[32], revoked_reason: params[33],
  supersedes: params[34], outbox_event_id: params[35],
});

/** 纯内存 PG 代理：按真实 SQL 形状服务 delivery-final-receipt / consumer-grant-store / evidence 查询，
 *  执行真实三写（receipt/allocation/outbox）与 ACTIVE→REVOKED 更新，支持事务回滚快照；不含 PG。 */
const createMemoryBackend = (options: HttpPgFixtureOptions) => {
  const attemptRow: Record<string, unknown> = {
    attempt_id: FX.reviewAttemptId, plan_id: 'plan-1', tenant_id: FX.org, project_id: FX.project,
    artifact_id: FX.artifactId, formation_id: FX.formationId, idempotency_key: 'attempt:plan-1',
    state: 'APPROVED', staging_dir: `workspace/${FX.producerRunId}/attempts/${FX.reviewAttemptId}/staging`,
    reservation_key: 'attempt:plan-1', fence_token: 'fence-1', fence_epoch: 1,
    superseded_by_attempt_id: null, close_reason: null, created_at: FX.now, closed_at: null,
  };
  const revisionRow: Record<string, unknown> = {
    plan_id: 'plan-1', tenant_id: FX.org, project_id: FX.project, artifact_id: FX.artifactId, revision: 1,
    idempotency_key: 'cr:rev:1', receipt_id: FX.revisionReceiptId, receipt_type: 'revision',
    stage: 'MATERIALIZED', attempt_id: FX.reviewAttemptId, artifact_path: 'out/final.json',
    artifact_sha256: FX.sha, parent_receipt_id: null, fence_token: 'fence-1', payload: '{}',
    created_at: FX.now,
  };
  const qcPayload = JSON.stringify({
    qcVerdict: {
      schemaVersion: 'collaboration-qc-verdict/v1', decisionId: 'dec-1', decision: 'approve',
      verdict: 'APPROVED', targetRevision: 1, targetSha256: FX.sha, targetReceiptId: FX.revisionReceiptId,
      receiptId: FX.qcReceiptId, reportDigest: 'f'.repeat(64), reviewAttemptId: FX.reviewAttemptId,
      planId: 'plan-1', actorId: 'qc-1', roleId: 'dm-qc', decidedAt: FX.now,
    },
  });
  const qcRow: Record<string, unknown> = {
    plan_id: 'plan-1', tenant_id: FX.org, project_id: FX.project, artifact_id: FX.artifactId, revision: 2,
    idempotency_key: 'cr:qc:1', receipt_id: FX.qcReceiptId, receipt_type: 'qc', stage: 'APPROVED',
    attempt_id: FX.reviewAttemptId, artifact_path: 'out/final.json', artifact_sha256: FX.sha,
    parent_receipt_id: FX.revisionReceiptId, fence_token: 'fence-1', payload: qcPayload,
    created_at: FX.now,
  };
  const eligibilityRow: Record<string, unknown> = {
    eligibility_id: `plan-1:${FX.reviewAttemptId}:1:frozen`, tenant_id: FX.org, project_id: FX.project,
    artifact_id: FX.artifactId, revision: 1, review_attempt_id: FX.reviewAttemptId, state: 'ELIGIBLE',
    frozen_at: FX.now, snapshot_digest: FX.snap, rechecked_at: FX.now, valid_until: null,
    superseded_by_attempt: null, created_at: FX.now,
  };
  const state: HttpPgFixtureState = {
    receipts: new Map(),
    allocations: [],
    outbox: [],
    receiptWrites: [],
    decisions: [],
    decisionOutbox: [],
    links: [],
    prepares: 0,
    rollbacks: 0,
    txDepth: 0,
  };
  const maxAllocationFor = (tenant: string, project: string, artifact: string): number => {
    let max = 0;
    for (const row of state.allocations) {
      if (String(row[0]) === tenant && String(row[1]) === project && String(row[2]) === artifact) {
        max = Math.max(max, Number(row[3]));
      }
    }
    return max;
  };
  const latestReceiptRow = (tenant: string, project: string, artifact: string): Record<string, unknown> | undefined =>
    [...state.receipts.values()]
      .filter((row) => row.tenant_id === tenant && row.project_id === project && row.artifact_id === artifact
        && row.receipt_type === 'final')
      .sort((a, b) => Number(b.revision) - Number(a.revision))[0];
  const compactSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim();
  const sameDomain = (a: Record<string, unknown>, b: Record<string, unknown>): boolean =>
    a.tenant_id === b.tenant_id && a.project_id === b.project_id && a.org_id === b.org_id && a.region_id === b.region_id;
  /** 通用显式账 SELECT 过滤（四域+条件列，支持 FOR UPDATE 忽略锁语义——内存底层由事务快照回滚保证）。 */
  const filterRows = (
    rows: Array<Record<string, unknown>>,
    rawSql: string,
    params: readonly unknown[],
  ): Array<Record<string, unknown>> => {
    const sql = compactSql(rawSql);
    const whereStart = sql.indexOf(' WHERE ');
    if (whereStart < 0) return rows.map((row) => ({ ...row }));
    let where = sql.slice(whereStart + 7).replace(/\s+FOR UPDATE$/i, '');
    const orderIndex = where.indexOf(' ORDER BY ');
    if (orderIndex >= 0) where = where.slice(0, orderIndex);
    let paramIndex = 0;
    const predicates: Array<(row: Record<string, unknown>) => boolean> = [];
    for (const raw of where.split(' AND ')) {
      const cond = raw.trim();
      const eq = /^(\w+)=\?$/.exec(cond);
      if (eq) {
        const column = eq[1] as string;
        const value = params[paramIndex];
        paramIndex += 1;
        predicates.push((row) => row[column] === value);
        continue;
      }
      const literal = /^(\w+)='([^']*)'$/.exec(cond);
      if (literal) {
        const column = literal[1] as string;
        const value = literal[2];
        predicates.push((row) => row[column] === value);
        continue;
      }
      throw new Error(`unsupported explicit where: ${cond}`);
    }
    return rows.filter((row) => predicates.every((predicate) => predicate(row))).map((row) => ({ ...row }));
  };
  /** 通用显式账三表 INSERT ON CONFLICT DO NOTHING（只支持本夹具涉及的唯一冲突形状）。 */
  const insertExplicitRow = (rawSql: string, params: readonly unknown[]): Record<string, unknown> | undefined => {
    const sql = compactSql(rawSql);
    const match = /^INSERT INTO (\w+)\(([^)]+)\) VALUES\(/.exec(sql);
    if (!match) throw new Error(`unsupported explicit insert: ${sql}`);
    const table = match[1] as string;
    const columns = (match[2] as string).split(',').map((column) => column.trim());
    const row: Record<string, unknown> = {};
    columns.forEach((column, index) => { row[column] = params[index]; });
    if (table === 'explicit_decisions') {
      const rows = state.decisions;
      const conflict = rows.some((item) => item.evidence_id === row.evidence_id)
        || rows.some((item) => sameDomain(item, row) && item.idempotency_key === row.idempotency_key)
        || (row.retracts_evidence_id !== null && row.retracts_evidence_id !== undefined
          && rows.some((item) => sameDomain(item, row) && item.retracts_evidence_id === row.retracts_evidence_id));
      if (conflict) return undefined;
      rows.push(row);
      return { evidence_id: row.evidence_id };
    }
    if (table === 'explicit_decision_outbox') {
      if (options.failDecisionOutboxInsert === true) throw new Error('simulated decision outbox insert failure');
      const rows = state.decisionOutbox;
      if (!state.decisions.some((item) => sameDomain(item, row) && item.evidence_id === row.evidence_id)) {
        throw Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' });
      }
      const conflict = rows.some((item) => sameDomain(item, row) && item.outbox_event_id === row.outbox_event_id)
        || rows.some((item) => sameDomain(item, row) && item.evidence_id === row.evidence_id
          && item.event_type === row.event_type)
        || rows.some((item) => sameDomain(item, row) && item.idempotency_key === row.idempotency_key
          && item.event_type === row.event_type);
      if (conflict) return undefined;
      rows.push(row);
      return { outbox_event_id: row.outbox_event_id };
    }
    if (table === 'explicit_decision_receipt_links') {
      if (options.failLinkInsert === true) throw new Error('simulated link insert failure');
      const rows = state.links;
      if (!state.decisions.some((item) => sameDomain(item, row) && item.evidence_id === row.evidence_id)) {
        throw Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' });
      }
      const conflict = rows.some((item) => sameDomain(item, row) && item.evidence_id === row.evidence_id)
        || rows.some((item) => sameDomain(item, row) && item.receipt_id === row.receipt_id)
        || rows.some((item) => item.receipt_id === row.receipt_id);
      if (conflict) return undefined;
      rows.push(row);
      return { evidence_id: row.evidence_id };
    }
    throw new Error(`unsupported explicit insert table: ${table}`);
  };
  const rowsOf = (sql: string, params: readonly unknown[]): Array<Record<string, unknown>> => {
    if (sql.includes('FROM runs WHERE run_id=?')) {
      if (params[0] !== FX.producerRunId) return [];
      return [{
        body: JSON.stringify({
          runId: FX.producerRunId, workId: 'work-1', snapshot: { state: options.runState ?? 'SUCCEEDED' },
          knowledge: { orgId: FX.org, projectId: FX.project },
        }),
      }];
    }
    if (sql.includes('FROM run_artifacts')) {
      return params[0] === FX.producerRunId ? [{ digest: FX.sha }] : [];
    }
    if (sql.includes('SELECT attempt_id FROM review_attempts')) {
      const match = String(params[0]) === FX.org && String(params[1]) === FX.project
        && String(params[2]) === FX.artifactId;
      return match ? [{ attempt_id: FX.reviewAttemptId }] : [];
    }
    if (sql.includes('FROM review_attempts WHERE attempt_id=?')) {
      if (params[0] !== FX.reviewAttemptId) return [];
      if (sql.includes('superseded_by_attempt_id FROM review_attempts')) {
        const match = String(params[1]) === FX.org && String(params[2]) === FX.project
          && String(params[3]) === FX.artifactId;
        return match ? [attemptRow] : [];
      }
      return [attemptRow];
    }
    if (sql.includes('FROM collaboration_revisions')) {
      if (sql.includes('SELECT attempt_id FROM collaboration_revisions')) return [{ attempt_id: FX.reviewAttemptId }];
      if (sql.includes('ORDER BY revision DESC, created_at DESC LIMIT 1')) {
        return options.qcSealed === false ? [] : [qcRow];
      }
      if (sql.includes('SELECT revision, artifact_sha256, receipt_id')) {
        if (options.revisionChain === false) return [];
        const match = String(params[0]) === FX.org && String(params[1]) === FX.project
          && String(params[2]) === FX.artifactId && String(params[3]) === FX.reviewAttemptId
          && String(params[4]).toLowerCase() === FX.sha;
        return match ? [revisionRow] : [];
      }
      if (sql.includes('SELECT receipt_id FROM collaboration_revisions')) {
        if (options.revisionChain === false) return [];
        const match = String(params[0]) === FX.reviewAttemptId && String(params[1]) === FX.sha
          && String(params[2]) === FX.org && String(params[3]) === FX.project && String(params[4]) === FX.artifactId;
        return match ? [{ receipt_id: FX.revisionReceiptId }] : [];
      }
      return [];
    }
    if (sql.includes('FROM explicit_decisions') || sql.includes('FROM explicit_decision_outbox')
      || sql.includes('FROM explicit_decision_receipt_links')) {
      const table = sql.includes('FROM explicit_decisions') ? state.decisions
        : sql.includes('FROM explicit_decision_outbox') ? state.decisionOutbox : state.links;
      return filterRows(table, sql, params);
    }
    if (sql.includes('FROM delivery_eligibility')) return [eligibilityRow];
    if (sql.includes('FROM delivery_revision_allocations')) {
      const max = maxAllocationFor(String(params[0]), String(params[1]), String(params[2]));
      if (sql.includes('COALESCE')) return [{ max_revision: String(max) }];
      return [{ max_revision: max === 0 ? null : String(max) }];
    }
    if (sql.includes('FROM delivery_final_receipts')) {
      if (sql.includes('SELECT DISTINCT tenant_id, project_id, artifact_id')) {
        const rows = options.identityRows ?? [{
          tenant_id: FX.org, project_id: FX.project, artifact_id: FX.artifactId,
        }];
        return rows.map((row) => ({ ...row }));
      }
      if (sql.includes("receipt_type='final'") && sql.includes('ORDER BY revision DESC LIMIT 1')) {
        const row = latestReceiptRow(String(params[0]), String(params[1]), String(params[2]));
        return row === undefined ? [] : [row];
      }
      if (sql.includes('FROM delivery_final_receipts WHERE receipt_id=?')) {
        const row = state.receipts.get(String(params[0]));
        return row === undefined ? [] : [row];
      }
      if (sql.includes('WHERE idempotency_key=?')) {
        const row = [...state.receipts.values()].find((r) => r.idempotency_key === params[0]);
        return row === undefined ? [] : [row];
      }
      if (sql.includes('WHERE issuance_key=?')) {
        const row = [...state.receipts.values()].find((r) => r.issuance_key === params[0]);
        return row === undefined ? [] : [{ idempotency_key: row.idempotency_key }];
      }
      if (sql.includes('AND revision=?')) {
        const row = [...state.receipts.values()].find((r) => r.tenant_id === params[0]
          && r.project_id === params[1] && r.artifact_id === params[2] && Number(r.revision) === Number(params[3]));
        return row === undefined ? [] : [{ receipt_id: row.receipt_id }];
      }
      return [];
    }
    return [];
  };
  const runOf = (sql: string, params: readonly unknown[]): { changes: number; rowCount: number } => {
    if (sql.includes('INSERT INTO delivery_final_receipts')) {
      const captured = [...params];
      state.receiptWrites.push(captured);
      const row = receiptRowOf(captured);
      state.receipts.set(String(captured[0]), row);
      return { changes: 1, rowCount: 1 };
    }
    if (sql.includes('INSERT INTO delivery_revision_allocations')) {
      state.allocations.push([...params]);
      return { changes: 1, rowCount: 1 };
    }
    if (sql.includes('INSERT INTO delivery_outbox')) {
      state.outbox.push([...params]);
      return { changes: 1, rowCount: 1 };
    }
    if (sql.includes('INSERT INTO delivery_eligibility')) return { changes: 1, rowCount: 1 };
    if (sql.includes('UPDATE delivery_final_receipts SET state=?')) {
      const row = state.receipts.get(String(params[6]));
      if (row === undefined || row.state !== 'ACTIVE') return { changes: 0, rowCount: 0 };
      row.state = params[0];
      row.previous_state = params[1];
      row.state_changed_at = params[2];
      row.revoked_by = params[3];
      row.revoked_reason = params[4];
      row.updated_at = params[5];
      return { changes: 1, rowCount: 1 };
    }
    return { changes: 1, rowCount: 1 };
  };
  const backend = {
    get transactionDepth() { return state.txDepth; },
    prepare(sql: string) {
      return {
        get: (...params: unknown[]) => {
          state.prepares += 1;
          if (/^\s*INSERT INTO explicit_decision/.test(sql)) return insertExplicitRow(sql, params);
          return rowsOf(sql, params)[0];
        },
        all: (...params: unknown[]) => { state.prepares += 1; return rowsOf(sql, params); },
        run: (...params: unknown[]) => {
          state.prepares += 1;
          if (/^\s*INSERT INTO explicit_decision/.test(sql)) {
            const inserted = insertExplicitRow(sql, params);
            return { changes: inserted === undefined ? 0 : 1, rowCount: inserted === undefined ? 0 : 1 };
          }
          return runOf(sql, params);
        },
      };
    },
    transaction<T>(action: () => T): T {
      if (state.txDepth > 0) return action();
      const receiptSnapshot = new Map([...state.receipts].map(([key, row]) => [key, { ...row }]));
      const allocationsSnapshot = state.allocations.map((entry) => [...entry]);
      const outboxSnapshot = state.outbox.map((entry) => [...entry]);
      const decisionsSnapshot = state.decisions.map((row) => ({ ...row }));
      const decisionOutboxSnapshot = state.decisionOutbox.map((row) => ({ ...row }));
      const linksSnapshot = state.links.map((row) => ({ ...row }));
      state.txDepth += 1;
      try {
        return action();
      } catch (error) {
        state.rollbacks += 1;
        state.receipts = receiptSnapshot;
        state.allocations = allocationsSnapshot;
        state.outbox = outboxSnapshot;
        state.decisions = decisionsSnapshot;
        state.decisionOutbox = decisionOutboxSnapshot;
        state.links = linksSnapshot;
        throw error;
      } finally {
        state.txDepth -= 1;
      }
    },
    exec() {},
    close() {},
  };
  return { conn: backend, state };
};

/** 安装受控连接桩并动态加载真 PgPlatformStore（须在任何 src 导入前调用）。 */
export async function installFinalReceiptPgMock(): Promise<{
  createFixture: (options?: HttpPgFixtureOptions) => { store: unknown; db: unknown; state: HttpPgFixtureState };
  assertNoRealPgConnectionLoads: () => void;
}> {
  const mockModule = await import(MOCK_PG_CONNECTION_URL) as {
    __setMockBackendFactory: (factory: () => unknown) => void;
  };
  const { PgPlatformStore } = await import('../src/pg/pg-platform-store.js') as {
    PgPlatformStore: new (options: { connectionString: string; writerLease: boolean }) => { db: unknown };
  };
  assert.equal(mockConnectionResolutionHits >= 1, true, 'R6H4 pg-connection 桩解析必须已命中');
  assert.equal(blockedRealConnectionLoads, 0, 'R6H4 不得加载真实 pg-connection 模块或 worker');
  return {
    createFixture(options: HttpPgFixtureOptions = {}) {
      const { conn, state } = createMemoryBackend(options);
      mockModule.__setMockBackendFactory(() => conn);
      const store = new PgPlatformStore({
        connectionString: 'postgres://127.0.0.1:1/r6h4_http_mock',
        writerLease: false,
      });
      return { store, db: store.db, state };
    },
    assertNoRealPgConnectionLoads() {
      assert.equal(blockedRealConnectionLoads, 0, 'R6H4 全程不得加载真实 pg-connection 模块或 worker');
    },
  };
}

/** 通用版：用调用方提供的纯内存 PgConnection 后端（实现 prepare/exec/transaction/close）构造
 *  真实 PgPlatformStore（走构造器绑定的受控签发写入器与同连接事务围栏，不绕过生产闸）。
 *  须在 installFinalReceiptPgMock() 之后调用（桩解析钩子须已生效）。 */
export async function createMockPgPlatformStore(backend: unknown): Promise<{
  store: { db: unknown } & Record<string, unknown>;
  db: unknown;
}> {
  const mockModule = await import(MOCK_PG_CONNECTION_URL) as {
    __setMockBackendFactory: (factory: () => unknown) => void;
  };
  mockModule.__setMockBackendFactory(() => backend);
  const { PgPlatformStore } = await import('../src/pg/pg-platform-store.js') as unknown as {
    PgPlatformStore: new (options: { connectionString: string; writerLease: boolean }) => { db: unknown } & Record<string, unknown>;
  };
  const store = new PgPlatformStore({ connectionString: 'postgres://127.0.0.1:1/r6h4_generic_mock', writerLease: false });
  return { store, db: store.db };
}

/** 供独立断言：测试内按需检查（HEX64 正则仅用于合成夹具形状自检）。 */
export const isSyntheticHex64 = (value: string): boolean => HEX64.test(value);
