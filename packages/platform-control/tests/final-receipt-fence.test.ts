import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import type { PgConnection } from '../src/pg/pg-connection.js';
import type { DeliveryFinalReceiptIssueInput } from '../src/delivery/final-receipt-store.js';
import type { FinalReceiptConsumeRequest, FinalReceiptIssueRequest } from '../src/delivery/final-receipt-service.js';

/** EL03B5R3：测试文件内用 Node24 registerHooks 在加载生产模块前把唯一底层连接导入换成纯内存桩。
 *  不加载真实 pg-connection / worker，不使用真实连接串；命中、阻断与构造前校验见下方断言。 */
const MOCK_PG_CONNECTION_SOURCE = `
export let backendFactory = null;
export function __setMockBackendFactory(factory) { backendFactory = factory; }
export class PgConnection {
  constructor(connectionString, options) {
    if (typeof backendFactory !== 'function') throw new Error('EL03B5R3 mock backend not configured');
    this.__el03b5Backend = backendFactory(connectionString, options);
  }
  get migratedControlSchema() { return false; }
  prepare(sql) { return this.__el03b5Backend.prepare(sql); }
  exec(sql) { if (this.__el03b5Backend && typeof this.__el03b5Backend.exec === 'function') this.__el03b5Backend.exec(sql); }
  transaction(action) { return this.__el03b5Backend.transaction(action); }
  close() { if (this.__el03b5Backend && typeof this.__el03b5Backend.close === 'function') this.__el03b5Backend.close(); }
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
const pgConnectionHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = String(context.parentURL ?? '');
    const parentFile = parent.split('?')[0];
    const isPgConnection = specifier === './pg-connection.js' || specifier === './pg-connection.ts'
      || specifier.endsWith('/pg-connection.js') || specifier.endsWith('/pg-connection.ts');
    if (isPgConnection) {
      if (specifier === './pg-connection.js' && /\/src\/pg\/pg-platform-store\.ts$/.test(parentFile)) {
        mockConnectionResolutionHits += 1;
        return { url: MOCK_PG_CONNECTION_URL, shortCircuit: true };
      }
      blockedRealConnectionLoads += 1;
      throw new Error(`EL03B5R3 blocked non-target pg-connection import: ${specifier} from ${parent}`);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MOCK_PG_CONNECTION_URL) {
      return { format: 'module', source: MOCK_PG_CONNECTION_SOURCE, shortCircuit: true };
    }
    if (/\/src\/pg\/pg-connection\.(?:ts|js)$/.test(url) || /pg-connection-worker\.mjs$/.test(url)) {
      blockedRealConnectionLoads += 1;
      throw new Error(`EL03B5R3 blocked real pg-connection load: ${url}`);
    }
    return nextLoad(url, context);
  },
});
const { PlatformError } = await import('../src/registry.js');
const { InMemoryDeliveryFinalReceiptStore } = await import('../src/delivery/final-receipt-store.js');
const {
  assertFinalReceiptWriteFence,
  openFinalReceiptFenceScope,
  registerFinalReceiptFenceToken,
} = await import('../src/delivery/final-receipt-fence.js');
const { createProductionFinalReceiptResolvers } = await import('../src/delivery/final-receipt-evidence.js');
const { deliveryFinalReceiptIssueAtomic } = await import('../src/pg/store/delivery-final-receipt.js');
const mockConnectionModule = await import(MOCK_PG_CONNECTION_URL);
const { PgPlatformStore } = await import('../src/pg/pg-platform-store.js');
const { createFinalReceiptProductionSystem } = await import('../src/delivery/final-receipt-production.js');
assert.equal(mockConnectionResolutionHits >= 1, true, 'pg-connection 桩解析必须已命中');
assert.equal(blockedRealConnectionLoads, 0, '不得加载真实 pg-connection 模块或 worker');
if (typeof pgConnectionHook?.deregister !== 'function') {
  throw new Error('EL03B5R3 registerHooks deregister unavailable');
}
pgConnectionHook.deregister();

const ID = { tenantId: 'tenant-1', projectId: 'project-1', artifactId: 'artifact-1' };

interface FakeConnState {
  max: Map<string, string | number>;
  maxOverride: number | null;
  sql: string[];
}

const makeConn = (initialMax = 0): { conn: PgConnection; state: FakeConnState } => {
  const state: FakeConnState = { max: new Map(), maxOverride: null, sql: [] };
  if (initialMax > 0) state.max.set(`${ID.tenantId}/${ID.projectId}/${ID.artifactId}`, initialMax);
  const conn = {
    prepare(sql: string) {
      state.sql.push(sql);
      return {
        get(...params: unknown[]) {
          if (sql.includes('max_revision') || sql.includes('maxrev')) {
            const key = `${String(params[0])}/${String(params[1])}/${String(params[2])}`;
            const value = state.maxOverride ?? state.max.get(key) ?? 0;
            return { max_revision: String(value), maxrev: String(value) };
          }
          return undefined;
        },
        all() {
          return [];
        },
        run() {
          return { changes: 1, rowCount: 1 };
        },
      };
    },
    transaction<T>(action: () => T): T {
      return action();
    },
    isTransaction: false,
  };
  return { conn: conn as unknown as PgConnection, state };
};

const inputOf = (
  identity: { tenantId: string; projectId: string; artifactId: string },
  revision: number,
  token: string,
): DeliveryFinalReceiptIssueInput => ({
  allocation: { ...identity, revision, fenceToken: token },
  receipt: { fenceToken: token, identity: { ...identity, revision } },
}) as unknown as DeliveryFinalReceiptIssueInput;

const errorCodeOf = (error: unknown): string => {
  const candidate = error as { code?: unknown; message?: unknown };
  if (typeof candidate.code === 'string') return candidate.code;
  return String(candidate.message ?? '');
};

const assertStale = (action: () => unknown, detail?: RegExp): void => {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof PlatformError, `expected PlatformError, got ${String(error)}`);
    const code = errorCodeOf(error);
    assert.ok(code === 'FENCE_STALE_WRITE_REJECTED' || code.includes('FENCE_STALE_WRITE_REJECTED'), `unexpected code ${code}`);
    if (detail !== undefined) {
      const text = String((error as { detail?: unknown; message?: unknown }).detail
        ?? (error as { message?: unknown }).message ?? '');
      assert.match(text, detail);
    }
    return true;
  });
};

test('valid same-connection scope registers complete token once and consumes on verify', () => {
  const { conn } = makeConn(5);
  openFinalReceiptFenceScope(conn, ID, 6, () => {
    const token = 'fence-tenant-1-project-1-artifact-1-r6-complete-token';
    registerFinalReceiptFenceToken(conn, ID, token, 6);
    assertFinalReceiptWriteFence(conn, inputOf(ID, 6, token));
    assertStale(() => assertFinalReceiptWriteFence(conn, inputOf(ID, 6, token)), /token-consumed|unregistered/);
  });
});

test('missing lock scope rejects even well-formed token (format-only is not enough)', () => {
  const { conn, state } = makeConn(0);
  const token = 'fence-tenant-1-project-1-artifact-1-r1-looks-valid';
  assertStale(() => assertFinalReceiptWriteFence(conn, inputOf(ID, 1, token)), /scope-missing/);
  assert.equal(state.sql.length, 0);
});

test('registration tied to concrete connection identity: wrong connection rejects', () => {
  const a = makeConn(1);
  const b = makeConn(1);
  const token = 'fence-tenant-1-project-1-artifact-1-r2-conn-a';
  openFinalReceiptFenceScope(a.conn, ID, 2, () => {
    registerFinalReceiptFenceToken(a.conn, ID, token, 2);
    assertStale(() => assertFinalReceiptWriteFence(b.conn, inputOf(ID, 2, token)), /scope-missing/);
    assertFinalReceiptWriteFence(a.conn, inputOf(ID, 2, token));
  });
});

test('identity and allocated sequence mismatch reject registration and verification', () => {
  const { conn } = makeConn(2);
  const token = 'fence-tenant-1-project-1-artifact-1-r3-identity';
  openFinalReceiptFenceScope(conn, ID, 3, () => {
    assertStale(
      () => registerFinalReceiptFenceToken(conn, { ...ID, artifactId: 'other-artifact' }, token, 3),
      /identity-mismatch/,
    );
    assertStale(() => registerFinalReceiptFenceToken(conn, ID, token, 4), /revision-mismatch/);
    registerFinalReceiptFenceToken(conn, ID, token, 3);
    assertStale(
      () => assertFinalReceiptWriteFence(conn, inputOf({ ...ID, projectId: 'other-project' }, 3, token)),
      /identity-mismatch/,
    );
  });
});

test('stale current max rejects pre-write fence; unrelated allocation invalidates token', () => {
  const { conn, state } = makeConn(2);
  const token = 'fence-tenant-1-project-1-artifact-1-r3-stale-max';
  openFinalReceiptFenceScope(conn, ID, 3, () => {
    registerFinalReceiptFenceToken(conn, ID, token, 3);
    state.maxOverride = 3;
    state.sql.length = 0;
    assertStale(() => assertFinalReceiptWriteFence(conn, inputOf(ID, 3, token)), /sequence-stale/);
    assert.equal(state.sql.some((sql) => /INSERT/i.test(sql)), false);
  });
});

test('old token and prefix-only token are rejected; fresh scope needs fresh complete token', () => {
  const { conn } = makeConn(0);
  const full = 'fence-tenant-1-project-1-artifact-1-r1-full-token';
  const prefix = 'fence-tenant-1-project-1-artifact-1-r1-full';
  openFinalReceiptFenceScope(conn, ID, 1, () => {
    registerFinalReceiptFenceToken(conn, ID, full, 1);
    assertStale(() => assertFinalReceiptWriteFence(conn, inputOf(ID, 1, prefix)), /token-mismatch/);
    assertFinalReceiptWriteFence(conn, inputOf(ID, 1, full));
  });
  openFinalReceiptFenceScope(conn, ID, 1, () => {
    assertStale(() => assertFinalReceiptWriteFence(conn, inputOf(ID, 1, full)), /token-unregistered/);
    const fresh = 'fence-tenant-1-project-1-artifact-1-r1-fresh-token';
    registerFinalReceiptFenceToken(conn, ID, fresh, 1);
    assertFinalReceiptWriteFence(conn, inputOf(ID, 1, fresh));
  });
});

test('duplicate registration and duplicate write rejected within same scope', () => {
  const { conn } = makeConn(0);
  const token = 'fence-tenant-1-project-1-artifact-1-r1-duplicate';
  openFinalReceiptFenceScope(conn, ID, 1, () => {
    registerFinalReceiptFenceToken(conn, ID, token, 1);
    assertStale(() => registerFinalReceiptFenceToken(conn, ID, token, 1), /duplicate-registration/);
    assertFinalReceiptWriteFence(conn, inputOf(ID, 1, token));
    assertStale(() => assertFinalReceiptWriteFence(conn, inputOf(ID, 1, token)), /token-consumed|unregistered/);
  });
});

test('exception or rollback clears scope and old token cannot be reused', () => {
  const { conn } = makeConn(0);
  const token = 'fence-tenant-1-project-1-artifact-1-r1-exception';
  assert.throws(
    () => openFinalReceiptFenceScope(conn, ID, 1, () => {
      registerFinalReceiptFenceToken(conn, ID, token, 1);
      assertFinalReceiptWriteFence(conn, inputOf(ID, 1, token));
      throw new Error('write failed');
    }),
    /write failed/,
  );
  assertStale(() => assertFinalReceiptWriteFence(conn, inputOf(ID, 1, token)), /scope-missing/);
  openFinalReceiptFenceScope(conn, ID, 1, () => {
    assertStale(() => assertFinalReceiptWriteFence(conn, inputOf(ID, 1, token)), /token-unregistered/);
    const fresh = 'fence-tenant-1-project-1-artifact-1-r1-after-failure';
    registerFinalReceiptFenceToken(conn, ID, fresh, 1);
    assertFinalReceiptWriteFence(conn, inputOf(ID, 1, fresh));
  });
});

test('nested scope cannot open or borrow outer registration', () => {
  const { conn } = makeConn(0);
  const token = 'fence-tenant-1-project-1-artifact-1-r1-outer';
  openFinalReceiptFenceScope(conn, ID, 1, () => {
    registerFinalReceiptFenceToken(conn, ID, token, 1);
    assertStale(() => openFinalReceiptFenceScope(conn, ID, 1, () => 'inner'), /nested-scope-forbidden/);
    assertFinalReceiptWriteFence(conn, inputOf(ID, 1, token));
  });
});

test('production resolver acquireFence registers full token only inside active lock scope', () => {
  const { conn } = makeConn(2);
  const resolvers = createProductionFinalReceiptResolvers({ db: conn });
  assertStale(() => resolvers.acquireFence(ID), /scope-missing/);
  openFinalReceiptFenceScope(conn, ID, 3, () => {
    const { fenceToken } = resolvers.acquireFence(ID);
    assertFinalReceiptWriteFence(conn, inputOf(ID, 3, fenceToken));
    assertStale(() => assertFinalReceiptWriteFence(conn, inputOf(ID, 3, fenceToken)), /token-consumed|unregistered/);
  });
});

test('PG atomic issue checks fence before three writes and never emits INSERT on rejection', () => {
  const { conn, state } = makeConn(1);
  const unregistered = 'fence-tenant-1-project-1-artifact-1-r2-unregistered';
  assertStale(() => deliveryFinalReceiptIssueAtomic(conn, inputOf(ID, 2, unregistered)), /scope-missing/);
  assert.equal(state.sql.some((sql) => /INSERT/i.test(sql)), false);
  openFinalReceiptFenceScope(conn, ID, 2, () => {
    const token = 'fence-tenant-1-project-1-artifact-1-r2-registered';
    registerFinalReceiptFenceToken(conn, ID, token, 2);
    state.maxOverride = 7;
    state.sql.length = 0;
    assertStale(() => deliveryFinalReceiptIssueAtomic(conn, inputOf(ID, 2, token)), /sequence-stale/);
    assert.equal(state.sql.some((sql) => /INSERT/i.test(sql)), false);
  });
});

test('production assembly still mounts reads when lock capability is missing but rejects writes', () => {
  const store = {
    deliveryRevisionAllocateMax: () => 0,
    deliveryFinalReceiptIssue: () => {
      throw new Error('write must not reach store without production lock');
    },
    deliveryFinalReceiptGet: () => undefined,
    deliveryFinalReceiptGetByIdempotencyKey: () => undefined,
    deliveryFinalReceiptLatestByArtifact: () => undefined,
    deliveryFinalReceiptTransition: () => {
      throw new Error('not used');
    },
    deliveryEligibilityAppend: () => ({ appended: false }),
    deliveryOutboxAppend: () => ({ appended: false }),
  };
  const system = createFinalReceiptProductionSystem({
    store: store as never,
    db: {} as PgConnection,
    sources: {},
    now: () => '2026-01-01T00:00:00.000Z',
  });
  assert.equal(typeof system.service.issueFinalReceipt, 'function');
  assert.equal(typeof system.service.consumeFinalReceipt, 'function');
});

// ── 生产签发入口真实调用：同一 Pg 连接装配正例 / 缺 db·错连接·能力缺失拒且零写 / 回滚清理 ──

const PROD_ORG = 'ORG1';
const PROD_PROJECT = 'P1';
const PROD_ARTIFACT = 'art-1';
const PROD_SHA = 'a'.repeat(64);
const PROD_SNAP = 'b'.repeat(64);
const PROD_RUN = 'run-p1';
const PROD_ATTEMPT = 'attempt-1';
const PROD_FORMATION = 'formation-a';
const PROD_NOW = '2026-12-22T00:00:00.000Z';
const PROD_SCOPE = { orgId: PROD_ORG, regionId: 'CN', projectId: PROD_PROJECT, sceneId: 'S1', formationVersion: '1' };
const PROD_ID = { tenantId: PROD_ORG, projectId: PROD_PROJECT, artifactId: PROD_ARTIFACT };

const attemptRow = {
  attempt_id: PROD_ATTEMPT, plan_id: 'plan-1', tenant_id: PROD_ORG, project_id: PROD_PROJECT,
  artifact_id: PROD_ARTIFACT, formation_id: PROD_FORMATION, idempotency_key: `attempt:${PROD_ATTEMPT}`,
  state: 'APPROVED', staging_dir: `workspace/${PROD_RUN}/attempts/${PROD_ATTEMPT}/staging`,
  reservation_key: `attempt:${PROD_ATTEMPT}`, fence_token: 'fence-1', fence_epoch: 1,
  superseded_by_attempt_id: null, close_reason: null, created_at: PROD_NOW, closed_at: null,
};
const revisionRow = {
  plan_id: 'plan-1', tenant_id: PROD_ORG, project_id: PROD_PROJECT, artifact_id: PROD_ARTIFACT, revision: 1,
  idempotency_key: 'cr:rev:1', receipt_id: 'rev-rcpt-1', receipt_type: 'revision', stage: 'MATERIALIZED',
  attempt_id: PROD_ATTEMPT, artifact_path: 'out/final.json', artifact_sha256: PROD_SHA, parent_receipt_id: null,
  fence_token: 'fence-1', payload: '{}', created_at: PROD_NOW,
};
const qcRow = {
  plan_id: 'plan-1', tenant_id: PROD_ORG, project_id: PROD_PROJECT, artifact_id: PROD_ARTIFACT, revision: 2,
  idempotency_key: 'cr:qc:2', receipt_id: 'qc-rev-2', receipt_type: 'qc', stage: 'APPROVED',
  attempt_id: PROD_ATTEMPT, artifact_path: 'out/final.json', artifact_sha256: PROD_SHA,
  parent_receipt_id: 'rev-rcpt-1', fence_token: 'fence-1', created_at: PROD_NOW,
  payload: JSON.stringify({
    qcVerdict: {
      schemaVersion: 'collaboration-qc-verdict/v1', decisionId: 'dec-1', decision: 'approve', verdict: 'APPROVED',
      targetRevision: 1, targetSha256: PROD_SHA, targetReceiptId: 'rev-rcpt-1', receiptId: 'qc-rev-2',
      reportDigest: 'f'.repeat(64), reviewAttemptId: PROD_ATTEMPT, planId: 'plan-1',
      actorId: 'qc-1', roleId: 'dm-qc', decidedAt: PROD_NOW,
    },
  }),
};
const eligibilityRow = {
  eligibility_id: `plan-1:${PROD_ATTEMPT}:1:frozen`, tenant_id: PROD_ORG, project_id: PROD_PROJECT,
  artifact_id: PROD_ARTIFACT, revision: 1, review_attempt_id: PROD_ATTEMPT, state: 'ELIGIBLE',
  frozen_at: PROD_NOW, snapshot_digest: PROD_SNAP, valid_until: null, created_at: PROD_NOW,
};

/** 生产装配用假连接：具备 prepare+transaction（模拟真实 PG 连接能力），事务异常时计数回滚。 */
const makeProductionConn = (): { conn: PgConnection; state: { rollbacks: number; prepares: number } } => {
  const state = { rollbacks: 0, prepares: 0 };
  const rowsOf = (sql: string, params: readonly unknown[]): Array<Record<string, unknown>> => {
    if (sql.includes('FROM runs WHERE run_id=?')) {
      return params[0] === PROD_RUN ? [{ body: JSON.stringify({ snapshot: { state: 'SUCCEEDED' } }) }] : [];
    }
    if (sql.includes('FROM run_artifacts')) return [{ digest: PROD_SHA }];
    if (sql.includes('FROM review_attempts WHERE tenant_id=?')) {
      return [attemptRow];
    }
    if (sql.includes('FROM review_attempts WHERE attempt_id=?')) {
      return params[0] === PROD_ATTEMPT ? [attemptRow] : [];
    }
    if (sql.includes('FROM delivery_eligibility')) {
      return [eligibilityRow].filter((row) => row.review_attempt_id === params[0]
        && row.tenant_id === params[1] && row.project_id === params[2] && row.artifact_id === params[3]
        && (params[4] === undefined || row.revision === Number(params[4])));
    }
    if (sql.includes('FROM collaboration_revisions')) {
      if (sql.includes('ORDER BY revision DESC, created_at DESC LIMIT 1')) return [qcRow];
      if (sql.includes('SELECT revision, artifact_sha256, receipt_id')) return [revisionRow];
      if (sql.includes('SELECT receipt_id FROM collaboration_revisions')) return [revisionRow];
      return [];
    }
    if (sql.includes('FROM delivery_revision_allocations')) return [{ maxrev: '0', max_revision: '0' }];
    return [];
  };
  const conn = {
    prepare(sql: string) {
      return {
        get: (...params: unknown[]) => { state.prepares += 1; return rowsOf(sql, params)[0]; },
        all: (...params: unknown[]) => { state.prepares += 1; return rowsOf(sql, params); },
        run: () => ({ changes: 1, rowCount: 1 }),
      };
    },
    transaction<T>(action: () => T): T {
      try {
        return action();
      } catch (error) {
        state.rollbacks += 1;
        throw error;
      }
    },
  };
  return { conn: conn as unknown as PgConnection, state };
};

const prodProvenanceOf = () => ({
  producerRunId: PROD_RUN,
  formationId: PROD_FORMATION,
  reviewAttemptId: PROD_ATTEMPT,
  snapshotDigest: PROD_SNAP,
  scope: PROD_SCOPE,
  tenantId: PROD_ORG,
  roleId: 'clinical.dm-programmer',
  artifactId: PROD_ARTIFACT,
});

const prodRequest = (): FinalReceiptIssueRequest => ({
  scope: PROD_SCOPE,
  tenantId: PROD_ORG,
  artifactId: PROD_ARTIFACT,
  producerRunId: PROD_RUN,
  formationId: PROD_FORMATION,
  reviewAttemptId: PROD_ATTEMPT,
  declaredTerminalState: 'COMPLETE',
  receiptType: 'final',
  submissionId: 'sub-1',
  artifact: { path: 'out/final.json', sha256: PROD_SHA, sizeBytes: 3, mediaType: 'application/json' },
  digests: { guidance: 'c'.repeat(64), knowledgeManifest: 'd'.repeat(64), input: 'e'.repeat(64) },
  eligibility: { frozenAt: PROD_NOW, snapshotDigest: PROD_SNAP },
  consumer: { consumerRunId: null, purpose: 'scoring', authorized: false },
  producer: { roleId: 'clinical.dm-programmer', modelId: 'm-1' },
});

const productionHarness = (provenanceOf: () => unknown = prodProvenanceOf) => {
  const { store, db, state } = setupPlatformStore(0);
  const { service } = createFinalReceiptProductionSystem({
    store,
    db,
    sources: { provenanceOf: provenanceOf as never },
    now: () => PROD_NOW,
  });
  return { service, store, db, state };
};

test('production entry issues on same-connection store, keeps audited R and storage serial distinct, replay latest-only', () => {
  const { service, state } = productionHarness();
  const issued = service.issueFinalReceipt(prodRequest());
  assert.equal(issued.revision, 1, '外部/审定版本 R');
  assert.equal(issued.receipt.identity.revision, 1, '存储回执序号由事务串行分配');
  assert.equal(issued.receipt.parentReceiptId, 'rev-rcpt-1');
  assert.equal(issued.replayed, false);
  assert.ok(state.prepares > 0, '真实走生产解析器/锁查询');
  const replay = service.issueFinalReceipt(prodRequest());
  assert.equal(replay.replayed, true);
  assert.equal(replay.receiptId, issued.receiptId);
  assert.equal(replay.revision, 1);
});

test('production entry rejects missing db, wrong connection or missing transaction capability with zero writes', () => {
  const prepared: string[] = [];
  const storeWith = (db: PgConnection | undefined) => {
    const calls = { reads: 0, writes: 0 };
    const store = {
      ...(db !== undefined ? { db } : {}),
      deliveryRevisionAllocateMax: () => { calls.reads += 1; return 0; },
      deliveryFinalReceiptIssue: () => {
        calls.writes += 1;
        throw new Error('write must not reach store when production lock is unavailable');
      },
      deliveryFinalReceiptGet: () => { calls.reads += 1; return undefined; },
      deliveryFinalReceiptGetByIdempotencyKey: () => { calls.reads += 1; return undefined; },
      deliveryFinalReceiptLatestByArtifact: () => { calls.reads += 1; return undefined; },
      deliveryFinalReceiptTransition: () => { calls.writes += 1; throw new Error('must not transition'); },
      deliveryEligibilityAppend: () => { calls.writes += 1; return { appended: false }; },
      deliveryOutboxAppend: () => { calls.writes += 1; return { appended: false }; },
    };
    return { store, calls };
  };
  const capableDb = makeConn(0).conn;
  const otherConn = makeConn(0).conn;
  const weakDb = { prepare: (sql: string) => { prepared.push(sql); return { get: () => undefined }; } } as unknown as PgConnection;

  const cases: Array<{ name: string; db: PgConnection; storeDb: PgConnection | undefined }> = [
    { name: 'missing-db', db: capableDb, storeDb: undefined },
    { name: 'wrong-connection', db: capableDb, storeDb: otherConn },
    { name: 'missing-transaction', db: weakDb, storeDb: weakDb },
  ];
  for (const item of cases) {
    const { store, calls } = storeWith(item.storeDb);
    const { service } = createFinalReceiptProductionSystem({
      store: store as never,
      db: item.db,
      now: () => PROD_NOW,
    });
    assertStale(() => service.issueFinalReceipt(prodRequest()), /production-lock:unavailable/);
    assert.equal(calls.writes, 0, `${item.name}: zero write`);
    assert.equal(calls.reads, 0, `${item.name}: entry rejects before evidence reads`);
    assert.equal(prepared.length, 0, `${item.name}: zero SQL`);
  }
});

test('production issuance rollback clears lock depth and fence scope; retry needs fresh lock and succeeds', () => {
  const { service, store, db, state } = productionHarness();
  state.failNextReceiptInsert = true;
  assert.throws(() => service.issueFinalReceipt(prodRequest()), /write failed mid-issue/);
  assert.equal(state.rollbacks, 1, '生产事务回滚');
  assert.equal(store.deliveryFinalReceiptLatestByArtifact(PROD_ID), undefined, '回滚后无残留回执');
  assertStale(
    () => assertFinalReceiptWriteFence(db, inputOf(PROD_ID, 1, 'stale-token-after-rollback')),
    /scope-missing/,
  );
  const retried = service.issueFinalReceipt(prodRequest());
  assert.equal(retried.replayed, false);
  assert.equal(retried.receipt.identity.revision, 1, '重试在清洗后的新围栏内从当前 max 分配');
  assert.equal(retried.receipt.parentReceiptId, 'rev-rcpt-1');
});

test('production mid-write failure after receipt/allocation rolls back all three writes and next issue succeeds', () => {
  const cases = [
    { name: 'after-receipt', flag: 'failNextAllocationInsert' as const, detail: /write failed after receipt/ },
    { name: 'after-allocation', flag: 'failNextOutboxInsert' as const, detail: /write failed after allocation/ },
  ];
  for (const item of cases) {
    const { service, store, db, state } = productionHarness();
    state[item.flag] = true;
    assert.throws(() => service.issueFinalReceipt(prodRequest()), item.detail);
    assert.equal(state.rollbacks, 1, `${item.name}: 回滚`);
    assert.equal(store.deliveryFinalReceiptLatestByArtifact(PROD_ID), undefined, `${item.name}: 无残留回执`);
    assert.equal(state.allocations.length, 0, `${item.name}: 无残留分配`);
    assert.equal(state.outboxWrites.length, 0, `${item.name}: 无残留投递`);
    assertStale(
      () => assertFinalReceiptWriteFence(db, inputOf(PROD_ID, 1, `stale-${item.name}`)),
      /scope-missing/,
    );
    const retried = service.issueFinalReceipt(prodRequest());
    assert.equal(retried.replayed, false, `${item.name}: 重试新签`);
    assert.equal(retried.receipt.identity.revision, 1, `${item.name}: 从清洗后的 max 分配`);
    assert.equal(retried.receipt.parentReceiptId, 'rev-rcpt-1');
  }
});

test('R6H 生产签发强来源：显式来源缺/错 tenantId、artifactId、roleId 任一即拒且零写', () => {
  const cases: Array<{ name: string; field: 'tenantId' | 'artifactId' | 'roleId'; mutate: (value: Record<string, unknown>) => void }> = [];
  for (const field of ['tenantId', 'artifactId', 'roleId'] as const) {
    cases.push({
      name: `missing-${field}`,
      field,
      mutate: (value) => { delete value[field]; },
    });
    cases.push({
      name: `mismatch-${field}`,
      field,
      mutate: (value) => { value[field] = 'other-value'; },
    });
  }
  for (const item of cases) {
    const provenance: Record<string, unknown> = { ...prodProvenanceOf() };
    item.mutate(provenance);
    const { service, store, state } = productionHarness(() => provenance);
    assert.throws(() => service.issueFinalReceipt(prodRequest()), (error: unknown) => {
      assert.ok(error instanceof PlatformError, `${item.name}: expected PlatformError`);
      assert.equal(errorCodeOf(error), 'FINAL_RECEIPT_INVALID', item.name);
      assert.match(String((error as { detail?: unknown; message?: unknown }).detail
        ?? (error as { message?: unknown }).message ?? ''), /missing-or-mismatch/, item.name);
      return true;
    });
    assert.equal(state.allocations.length, 0, `${item.name}: 无残留分配`);
    assert.equal(state.outboxWrites.length, 0, `${item.name}: 无残留投递`);
    assert.equal(store.deliveryFinalReceiptLatestByArtifact(PROD_ID), undefined, `${item.name}: 无残留回执`);
  }
});

// ── EL03B4/r1：真实生产签发路径反例（R 与存储流水解耦、嵌套重入由真实围栏拒绝） ──

const B_ARTIFACT = 'art-b';
const B_ATTEMPT = 'attempt-b';
const B_RUN = 'run-pb';
const B_REV_RCPT = 'rev-rcpt-b';
const B_QC_RCPT = 'qc-rev-b2';
const B_ID = { tenantId: PROD_ORG, projectId: PROD_PROJECT, artifactId: B_ARTIFACT };

const attemptRowB = {
  ...attemptRow, attempt_id: B_ATTEMPT, artifact_id: B_ARTIFACT,
  idempotency_key: `attempt:${B_ATTEMPT}`, reservation_key: `attempt:${B_ATTEMPT}`,
  staging_dir: `workspace/${B_RUN}/attempts/${B_ATTEMPT}/staging`,
};
const revisionRowB = {
  ...revisionRow, artifact_id: B_ARTIFACT, idempotency_key: 'cr:rev:b1',
  receipt_id: B_REV_RCPT, attempt_id: B_ATTEMPT,
};
const qcRowB = {
  ...qcRow, artifact_id: B_ARTIFACT, idempotency_key: 'cr:qc:b2',
  receipt_id: B_QC_RCPT, attempt_id: B_ATTEMPT, parent_receipt_id: B_REV_RCPT,
  payload: JSON.stringify({
    qcVerdict: {
      schemaVersion: 'collaboration-qc-verdict/v1', decisionId: 'dec-b', decision: 'approve', verdict: 'APPROVED',
      targetRevision: 1, targetSha256: PROD_SHA, targetReceiptId: B_REV_RCPT, receiptId: B_QC_RCPT,
      reportDigest: 'f'.repeat(64), reviewAttemptId: B_ATTEMPT, planId: 'plan-1',
      actorId: 'qc-1', roleId: 'dm-qc', decidedAt: PROD_NOW,
    },
  }),
};
const eligibilityRowB = {
  ...eligibilityRow, eligibility_id: `plan-1:${B_ATTEMPT}:1:frozen`, artifact_id: B_ARTIFACT,
  review_attempt_id: B_ATTEMPT,
};
const bProvenanceOf = () => ({
  ...prodProvenanceOf(), producerRunId: B_RUN, reviewAttemptId: B_ATTEMPT, artifactId: B_ARTIFACT,
});
const bRequest = (): FinalReceiptIssueRequest => ({
  ...prodRequest(), artifactId: B_ARTIFACT, producerRunId: B_RUN, reviewAttemptId: B_ATTEMPT, submissionId: 'sub-b',
});

/** 双制品纯内存代理连接：按真实 SQL 形状执行真实 atomic 三写并保留读/迁移，支持回滚快照；不含 PG。 */
const makeDualProductionConn = (aMax = 4) => {
  const state = {
    aMax, rollbacks: 0, prepares: 0, txDepth: 0,
    receiptRows: new Map<string, Record<string, unknown>>(),
    allocations: [] as unknown[][],
    receiptWrites: [] as unknown[][],
    outboxWrites: [] as unknown[][],
    failNextReceiptInsert: false,
    failNextAllocationInsert: false,
    failNextOutboxInsert: false,
    beforeReceiptInsert: null as ((params: readonly unknown[]) => void) | null,
    sourceOverrides: {
      attempt: null as Record<string, unknown> | null,
      formationStepAttempts: null as Array<Record<string, unknown>> | null,
      formationStep: null as Record<string, unknown> | null,
    },
    consumerGrants: [] as Array<Record<string, unknown>>,
  };
  const receiptRowOf = (params: readonly unknown[]): Record<string, unknown> => ({
    receipt_id: params[0], idempotency_key: params[2], issuance_key: params[3],
    tenant_id: params[4], project_id: params[5], artifact_id: params[6], revision: params[7], receipt_type: params[8],
    state: params[10], previous_state: params[11], state_changed_at: params[12],
    revoked_by: params[32], revoked_reason: params[33], receipt_digest: params[28], payload: params[29],
  });
  const rowsOf = (sql: string, params: readonly unknown[]): Array<Record<string, unknown>> => {
    const isB = params.some((value) => value === B_ARTIFACT || value === B_ATTEMPT || value === B_RUN);
    if (sql.includes('FROM runs WHERE run_id=?')) {
      if (params[0] === 'consumer-run-1') {
        return [{
          body: JSON.stringify({
            runId: 'consumer-run-1', workId: 'work-1',
            knowledge: { orgId: PROD_ORG, projectId: PROD_PROJECT },
          }),
        }];
      }
      return params[0] === PROD_RUN || params[0] === B_RUN ? [{
        body: JSON.stringify({
          runId: params[0], workId: 'work-1', snapshot: { state: 'SUCCEEDED' },
          knowledge: { snapshotDigest: PROD_SNAP, region: 'CN' },
        }),
      }] : [];
    }
    if (sql.includes('FROM run_artifacts')) return [{ digest: PROD_SHA }];
    if (sql.includes('FROM review_attempts WHERE tenant_id=?')) return [isB ? attemptRowB : attemptRow];
    if (sql.includes('FROM review_attempts WHERE attempt_id=?')) {
      const base = params[0] === B_ATTEMPT ? attemptRowB : params[0] === PROD_ATTEMPT ? attemptRow : null;
      if (base === null) return [];
      const overridden = sql.includes('SELECT tenant_id, project_id, artifact_id, formation_id, state, superseded_by_attempt_id FROM review_attempts')
        && state.sourceOverrides.attempt !== null;
      return [overridden ? { ...base, ...state.sourceOverrides.attempt } : base];
    }
    if (sql.includes('FROM works WHERE work_id=?')) {
      return params[0] === 'work-1'
        ? [{ body: JSON.stringify({ workId: 'work-1', projectId: PROD_PROJECT }) }]
        : [];
    }
    if (sql.includes('FROM formation_step_attempts')) {
      if (state.sourceOverrides.formationStepAttempts !== null) return [...state.sourceOverrides.formationStepAttempts];
      return [{ formation_id: PROD_FORMATION, step_id: 'step-1' }];
    }
    if (sql.includes('FROM formations WHERE formation_id=?')) {
      return [{ work_id: 'work-1', scenario_id: 'S1', plan_version: 1, state: 'FROZEN' }];
    }
    if (sql.includes('FROM formation_steps')) {
      return [{ role_id: 'clinical.dm-programmer', ...(state.sourceOverrides.formationStep ?? {}) }];
    }
    if (sql.includes('FROM delivery_eligibility')) {
      const row = isB ? eligibilityRowB : eligibilityRow;
      return [row].filter((candidate) => candidate.review_attempt_id === params[0]
        && candidate.tenant_id === params[1] && candidate.project_id === params[2] && candidate.artifact_id === params[3]
        && (params[4] === undefined || candidate.revision === Number(params[4])));
    }
    if (sql.includes('FROM collaboration_revisions')) {
      if (sql.includes('ORDER BY revision DESC, created_at DESC LIMIT 1')) return [isB ? qcRowB : qcRow];
      if (sql.includes('SELECT revision, artifact_sha256, receipt_id')) return [isB ? revisionRowB : revisionRow];
      if (sql.includes('SELECT receipt_id FROM collaboration_revisions')) return [isB ? revisionRowB : revisionRow];
      return [];
    }
    if (sql.includes('FROM delivery_final_receipts')) {
      const all = [...state.receiptRows.values()];
      if (sql.includes('WHERE receipt_id=?')) {
        const row = state.receiptRows.get(String(params[0]));
        return row === undefined ? [] : [row];
      }
      if (sql.includes('WHERE idempotency_key=?')) {
        const row = all.find((r) => r.idempotency_key === params[0]);
        return row === undefined ? [] : [row];
      }
      if (sql.includes('WHERE issuance_key=?')) {
        const row = all.find((r) => r.issuance_key === params[0]);
        return row === undefined ? [] : [{ idempotency_key: row.idempotency_key }];
      }
      if (sql.includes('AND revision=?')) {
        const row = all.find((r) => r.tenant_id === params[0] && r.project_id === params[1]
          && r.artifact_id === params[2] && r.revision === params[3]);
        return row === undefined ? [] : [{ receipt_id: row.receipt_id }];
      }
      if (sql.includes('ORDER BY revision DESC LIMIT 1')) {
        const row = all.filter((r) => r.tenant_id === params[0] && r.project_id === params[1]
          && r.artifact_id === params[2] && r.receipt_type === 'final')
          .sort((a, b) => Number(b.revision) - Number(a.revision))[0];
        return row === undefined ? [] : [row];
      }
      return [];
    }
    if (sql.includes('delivery_consumer_grants')) return [...state.consumerGrants];
    if (sql.includes('FROM delivery_revision_allocations')) {
      const tenant = String(params[0]);
      const project = String(params[1]);
      const artifact = String(params[2]);
      let max = tenant === PROD_ORG && project === PROD_PROJECT && artifact === PROD_ARTIFACT ? state.aMax : 0;
      for (const allocation of state.allocations) {
        if (String(allocation[0]) === tenant && String(allocation[1]) === project && String(allocation[2]) === artifact) {
          max = Math.max(max, Number(allocation[3]));
        }
      }
      const raw = max === 0 ? null : String(max);
      return [{
        maxrev: raw,
        max_revision: sql.includes('COALESCE') ? String(max) : raw,
      }];
    }
    return [];
  };
  const runOf = (sql: string, params: readonly unknown[]): { changes: number; rowCount: number } => {
    if (sql.includes('INSERT INTO delivery_final_receipts')) {
      if (state.failNextReceiptInsert) {
        state.failNextReceiptInsert = false;
        throw new Error('write failed mid-issue');
      }
      const captured = [...params];
      state.receiptWrites.push(captured);
      state.beforeReceiptInsert?.(captured);
      state.receiptRows.set(String(params[0]), receiptRowOf(captured));
      return { changes: 1, rowCount: 1 };
    }
    if (sql.includes('INSERT INTO delivery_revision_allocations')) {
      if (state.failNextAllocationInsert) {
        state.failNextAllocationInsert = false;
        throw new Error('write failed after receipt');
      }
      state.allocations.push([...params]);
      return { changes: 1, rowCount: 1 };
    }
    if (sql.includes('INSERT INTO delivery_outbox')) {
      if (state.failNextOutboxInsert) {
        state.failNextOutboxInsert = false;
        throw new Error('write failed after allocation');
      }
      state.outboxWrites.push([...params]);
      return { changes: 1, rowCount: 1 };
    }
    if (sql.includes('UPDATE delivery_final_receipts SET state=?')) {
      const row = state.receiptRows.get(String(params[6]));
      if (row === undefined || row.state !== 'ACTIVE') return { changes: 0, rowCount: 0 };
      row.state = params[0]; row.previous_state = params[1]; row.state_changed_at = params[2];
      row.revoked_by = params[3]; row.revoked_reason = params[4];
      return { changes: 1, rowCount: 1 };
    }
    return { changes: 1, rowCount: 1 };
  };
  const conn = {
    prepare(sql: string) {
      return {
        get: (...params: unknown[]) => { state.prepares += 1; return rowsOf(sql, params)[0]; },
        all: (...params: unknown[]) => { state.prepares += 1; return rowsOf(sql, params); },
        run: (...params: unknown[]) => { state.prepares += 1; return runOf(sql, params); },
      };
    },
    transaction<T>(action: () => T): T {
      if (state.txDepth > 0) return action();
      const receiptRows = new Map([...state.receiptRows].map(([key, row]) => [key, { ...row }]));
      const allocations = state.allocations.map((entry) => [...entry]);
      const outboxWrites = state.outboxWrites.map((entry) => [...entry]);
      state.txDepth += 1;
      try {
        return action();
      } catch (error) {
        state.rollbacks += 1;
        state.receiptRows = receiptRows;
        state.allocations = allocations;
        state.outboxWrites = outboxWrites;
        throw error;
      } finally {
        state.txDepth -= 1;
      }
    },
  };
  return { conn: conn as unknown as PgConnection, state };
};

/** 真实 PgPlatformStore 构造器 + 内存代理连接模块桩；不连任何 PG。 */
const setupPlatformStore = (aMax = 0) => {
  const { conn: backend, state } = makeDualProductionConn(aMax);
  mockConnectionModule.__setMockBackendFactory(() => backend);
  const store = new PgPlatformStore({
    connectionString: 'postgres://127.0.0.1:1/el03b5_mock',
    writerLease: false,
  });
  const db = store.db as unknown as PgConnection;
  assert.equal(mockConnectionResolutionHits >= 1, true, '构造前已命中受控连接桩');
  assert.equal(blockedRealConnectionLoads, 0, '全程未加载真实连接模块');
  return { store, db, state };
};

test('EL03B4 production issue keeps audited R=1 distinct from storage serial 5 (max=4) through real atomic fence', () => {
  const { store, db, state } = setupPlatformStore(4);
  const { service } = createFinalReceiptProductionSystem({
    store, db, sources: { provenanceOf: prodProvenanceOf }, now: () => PROD_NOW,
  });
  // expectedRevision 只比对审定版本 R=1，不接受存储流水 5。
  assert.throws(
    () => service.issueFinalReceipt({ ...prodRequest(), expectedRevision: 5 }),
    (error: unknown) => errorCodeOf(error).includes('REVISION_OVERWRITE_FORBIDDEN'),
  );
  const issued = service.issueFinalReceipt({ ...prodRequest(), expectedRevision: 1 });
  assert.equal(issued.replayed, false);
  assert.equal(issued.revision, 1, '返回审定版本 R');
  assert.equal(issued.receipt.revision, 5, '回执存储流水');
  assert.equal(issued.receipt.identity.revision, 5);
  assert.equal(issued.receipt.parentReceiptId, 'rev-rcpt-1');
  const allocation = state.allocations[0] as unknown[];
  const receipt = state.receiptWrites[0] as unknown[];
  const outbox = state.outboxWrites[0] as unknown[];
  assert.equal(allocation[3], 5);
  assert.equal(allocation[0], PROD_ORG);
  assert.equal(allocation[1], PROD_PROJECT);
  assert.equal(allocation[2], PROD_ARTIFACT);
  assert.equal(allocation[6], issued.receiptId);
  assert.equal(allocation[9], receipt[22]);
  assert.ok(typeof receipt[22] === 'string' && String(receipt[22]).length > 0);
  assert.equal(receipt[0], issued.receiptId);
  assert.equal(receipt[7], 5);
  assert.equal(receipt[23], 'rev-rcpt-1');
  assert.equal(receipt[10], 'ACTIVE');
  const payload = JSON.parse(String(receipt[29])) as { revision: number; identity: { revision: number }; parentReceiptId: string };
  assert.equal(payload.revision, 5);
  assert.equal(payload.identity.revision, 5);
  assert.equal(payload.parentReceiptId, 'rev-rcpt-1');
  assert.equal(outbox[2], 'delivery.final-receipt.issued.v1');
  assert.equal(outbox[1], `${PROD_ORG}/${PROD_PROJECT}/${PROD_ARTIFACT}`);
  assert.equal(outbox[3], receipt[2]);
  assert.equal(state.rollbacks, 0);
});

test('EL03B4 nested B issue inside active A lock is rejected by nested fence, zero B writes, A resumes', () => {
  const { store, db, state } = setupPlatformStore(4);
  const systemA = createFinalReceiptProductionSystem({
    store, db, sources: { provenanceOf: prodProvenanceOf }, now: () => PROD_NOW,
  });
  const systemB = createFinalReceiptProductionSystem({
    store, db, sources: { provenanceOf: bProvenanceOf }, now: () => PROD_NOW,
  });
  let nestedError: unknown = null;
  let nestedAttempted = false;
  state.beforeReceiptInsert = (params) => {
    if (String(params[6]) !== PROD_ARTIFACT || nestedAttempted) return;
    nestedAttempted = true;
    try {
      systemB.service.issueFinalReceipt(bRequest());
    } catch (error) {
      nestedError = error;
    }
    assert.ok(nestedError !== null, 'B 重入必须被拒而非成功');
    assertStale(() => { throw nestedError; }, /nested-scope-forbidden/);
  };
  const issued = systemA.service.issueFinalReceipt({ ...prodRequest(), expectedRevision: 1 });
  assert.equal(nestedAttempted, true);
  assert.equal(issued.replayed, false);
  assert.equal(issued.revision, 1);
  assert.equal(issued.receipt.identity.revision, 5);
  assert.equal(issued.receipt.parentReceiptId, 'rev-rcpt-1');
  assert.equal(state.receiptWrites.some((params) => params[6] === B_ARTIFACT), false, 'B 零写');
  assert.equal(store.deliveryFinalReceiptLatestByArtifact(B_ID), undefined);
});

test('EL03B4 nested revoke inside active lock is rejected by nested fence, receipt stays ACTIVE, A resumes', () => {
  const { store, db, state } = setupPlatformStore(4);
  const { service } = createFinalReceiptProductionSystem({
    store, db, sources: { provenanceOf: prodProvenanceOf }, now: () => PROD_NOW,
  });
  const issued = service.issueFinalReceipt({ ...prodRequest(), expectedRevision: 1 });
  assert.equal(issued.receipt.identity.revision, 5);
  openFinalReceiptFenceScope(db, PROD_ID, 6, () => {
    let revokeError: unknown = null;
    try {
      service.revokeFinalReceipt(issued.receiptId, {
        actor: 'op-1', reason: 'nested-check', authorization: () => true,
      });
    } catch (error) {
      revokeError = error;
    }
    assert.ok(revokeError !== null, '嵌套撤回必须被拒而非成功');
    assertStale(() => { throw revokeError; }, /nested-scope-forbidden/);
    assert.equal(store.deliveryFinalReceiptGet(issued.receiptId)?.receipt.state, 'ACTIVE', '撤回零写');
    const token = 'fence-nested-revoke-resume-r6';
    registerFinalReceiptFenceToken(db, PROD_ID, token, 6);
    assertFinalReceiptWriteFence(db, inputOf(PROD_ID, 6, token));
  });
  assert.equal(state.receiptRows.get(issued.receiptId)?.state, 'ACTIVE');
});

test('EL03B5 same-db capable non-PG store without bound atomic writer is rejected before any read/write', () => {
  const { conn, state } = makeDualProductionConn(0);
  const counters = { reads: 0, writes: 0, allocate: 0 };
  const store = {
    db: conn,
    deliveryRevisionAllocateMax: () => { counters.allocate += 1; return 0; },
    deliveryFinalReceiptIssue: () => { counters.writes += 1; throw new Error('must not issue'); },
    deliveryFinalReceiptGet: () => { counters.reads += 1; return undefined; },
    deliveryFinalReceiptGetByIdempotencyKey: () => { counters.reads += 1; return undefined; },
    deliveryFinalReceiptLatestByArtifact: () => { counters.reads += 1; return undefined; },
    deliveryFinalReceiptTransition: () => { counters.writes += 1; throw new Error('must not transition'); },
    deliveryEligibilityAppend: () => { counters.writes += 1; return { appended: false }; },
    deliveryOutboxAppend: () => { counters.writes += 1; return { appended: false }; },
  };
  const { service } = createFinalReceiptProductionSystem({
    store: store as never, db: conn, sources: { provenanceOf: prodProvenanceOf }, now: () => PROD_NOW,
  });
  assertStale(() => service.issueFinalReceipt(prodRequest()), /production-issue-writer:unbound/);
  assert.deepEqual(counters, { reads: 0, writes: 0, allocate: 0 });
  assert.equal(state.prepares, 0, '拒绝前零 SQL');
  assert.equal(state.rollbacks, 0);
  assert.equal(state.receiptWrites.length, 0);
  assert.equal(state.allocations.length, 0);
  assert.equal(state.outboxWrites.length, 0);

  const legacyConn = makeDualProductionConn(0);
  const legacyStore = Object.assign(new InMemoryDeliveryFinalReceiptStore(), { db: legacyConn.conn });
  const legacy = createFinalReceiptProductionSystem({
    store: legacyStore, db: legacyConn.conn, sources: { provenanceOf: prodProvenanceOf }, now: () => PROD_NOW,
  });
  assertStale(() => legacy.service.issueFinalReceipt(prodRequest()), /production-issue-writer:unbound/);
  assert.equal(legacyConn.state.prepares, 0);
  assert.equal(legacyStore.deliveryFinalReceiptLatestByArtifact(PROD_ID), undefined);
});

test('EL03B5 forged markers, fake prototype, swapped db and replaced issue method cannot bypass fixed writer', () => {
  const { store, db, state } = setupPlatformStore(0);
  let replacedCalls = 0;
  store.deliveryFinalReceiptIssue = () => { replacedCalls += 1; throw new Error('replaced writer must not run'); };
  const { service } = createFinalReceiptProductionSystem({
    store, db, sources: { provenanceOf: prodProvenanceOf }, now: () => PROD_NOW,
  });
  const issued = service.issueFinalReceipt(prodRequest());
  assert.equal(replacedCalls, 0, '固定 writer 不读取替换后的 store 方法');
  assert.equal(issued.replayed, false);
  assert.equal(state.receiptWrites.length, 1, '真实 atomic 完成三写');
  assert.equal(state.allocations.length, 1);
  assert.equal(state.outboxWrites.length, 1);

  const forged = {
    db, trusted: true, __finalReceiptWriter: true,
    deliveryRevisionAllocateMax: () => 0,
    deliveryFinalReceiptIssue: () => { throw new Error('forged issue'); },
    deliveryFinalReceiptGet: () => undefined,
    deliveryFinalReceiptGetByIdempotencyKey: () => undefined,
    deliveryFinalReceiptLatestByArtifact: () => undefined,
    deliveryFinalReceiptTransition: () => { throw new Error('forged transition'); },
    deliveryEligibilityAppend: () => ({ appended: false }),
    deliveryOutboxAppend: () => ({ appended: false }),
  };
  const forgedSystem = createFinalReceiptProductionSystem({
    store: forged as never, db, sources: { provenanceOf: prodProvenanceOf }, now: () => PROD_NOW,
  });
  assertStale(() => forgedSystem.service.issueFinalReceipt(prodRequest()), /production-issue-writer:unbound/);
  assert.equal(state.receiptWrites.length, 1, '伪标记零写');

  const fakePrototype = Object.create(PgPlatformStore.prototype);
  Object.defineProperty(fakePrototype, 'db', { value: db });
  const fakePrototypeSystem = createFinalReceiptProductionSystem({
    store: fakePrototype as never, db, sources: { provenanceOf: prodProvenanceOf }, now: () => PROD_NOW,
  });
  assertStale(() => fakePrototypeSystem.service.issueFinalReceipt(prodRequest()), /production-issue-writer:unbound/);
  assert.equal(state.receiptWrites.length, 1, '伪原型零写');

  const other = setupPlatformStore(0);
  Object.defineProperty(other.store, 'db', { value: db });
  const swapped = createFinalReceiptProductionSystem({
    store: other.store, db, sources: { provenanceOf: prodProvenanceOf }, now: () => PROD_NOW,
  });
  assertStale(() => swapped.service.issueFinalReceipt(prodRequest()), /production-issue-writer:unbound/);
  assert.equal(state.receiptWrites.length, 1, '错连接 writer 零写');
  assert.equal(other.state.receiptWrites.length, 0);
});

// ── R6H2：显式来源消费强来源 / 默认 ledgerBacked 服务端来源 / this / 异常恢复 / 同服务交叉与重入 ──

const errorTextOf = (error: unknown): string => String((error as { detail?: unknown; message?: unknown }).detail
  ?? (error as { message?: unknown }).message ?? '');

const writeCounts = (state: { receiptWrites: unknown[]; allocations: unknown[]; outboxWrites: unknown[] }) => ({
  receipts: state.receiptWrites.length,
  allocations: state.allocations.length,
  outbox: state.outboxWrites.length,
});

const consumeReqOf = (identity = PROD_ID): FinalReceiptConsumeRequest => ({
  identity,
  expectedRevision: 1,
  purpose: 'scoring',
  consumerRunId: 'consumer-run-1',
  currentSnapshotDigest: PROD_SNAP,
  expectedSha256: PROD_SHA,
});

const consumerAuthOf = (query: { consumerRunId: string | null; purpose: string; tenantId: string; projectId: string }) =>
  query.consumerRunId === null ? null : {
    consumerRunId: query.consumerRunId,
    allowedConsumerRunIds: [query.consumerRunId],
    allowedPurposes: [query.purpose],
    authorized: true,
    allowedTenants: [query.tenantId],
    allowedProjects: [query.projectId],
    allowedOrgIds: [query.tenantId],
  };

const authorizedRequestOf = <T extends { consumer: unknown }>(base: T): T => ({
  ...base,
  consumer: { consumerRunId: 'consumer-run-1', purpose: 'scoring', authorized: true },
});

const grantRowOf = (): Record<string, unknown> => ({
  grant_id: 'grant-1', tenant_id: PROD_ORG, project_id: PROD_PROJECT, artifact_id: PROD_ARTIFACT,
  revision: 1, artifact_sha256: PROD_SHA, consumer_run_id: 'consumer-run-1', purpose: 'scoring',
  state: 'ACTIVE', idempotency_key: 'grant-idem-1', authorized_by: 'admin-1', authorized_at: PROD_NOW,
  expires_at: '2099-01-01T00:00:00.000Z', revoked_by: null, revoked_at: null, revoke_reason: null,
  created_at: PROD_NOW, updated_at: PROD_NOW,
});

test('R6H2 显式来源消费：tenantId/artifactId/roleId 缺错即拒且零写，匹配则成功', () => {
  const { store, db, state } = setupPlatformStore(0);
  let provenance: Record<string, unknown> = { ...prodProvenanceOf() };
  const sources = {
    provenanceOf: () => provenance as never,
    consumerAuthorizationOf: (query: never) => consumerAuthOf(query as never) as never,
  };
  const { service } = createFinalReceiptProductionSystem({
    store, db, sources: sources as never, now: () => PROD_NOW,
  });
  const issued = service.issueFinalReceipt(authorizedRequestOf(prodRequest()));
  const before = writeCounts(state);
  for (const field of ['tenantId', 'artifactId', 'roleId'] as const) {
    for (const kind of ['missing', 'mismatch'] as const) {
      const mutated: Record<string, unknown> = { ...prodProvenanceOf() };
      if (kind === 'missing') delete mutated[field];
      else mutated[field] = 'other-value';
      provenance = mutated;
      assert.throws(() => service.consumeFinalReceipt(consumeReqOf()), (error: unknown) => {
        assert.ok(error instanceof PlatformError, `${kind}-${field}: expected PlatformError`);
        assert.equal(errorCodeOf(error), 'FINAL_RECEIPT_INVALID', `${kind}-${field}`);
        assert.match(errorTextOf(error), new RegExp(`provenance\\.${field}:missing-or-mismatch \\(consume\\)`), `${kind}-${field}`);
        return true;
      });
    }
  }
  assert.deepEqual(writeCounts(state), before, '拒绝消费零写');
  assert.throws(() => service.consumeFinalReceipt(consumeReqOf(B_ID)), (error: unknown) => {
    assert.equal(errorCodeOf(error), 'FINAL_RECEIPT_INVALID');
    assert.match(errorTextOf(error), /receipt:not-found/);
    return true;
  }, '无回执消费拒');
  provenance = { ...prodProvenanceOf() };
  const consumed = service.consumeFinalReceipt(consumeReqOf());
  assert.equal(consumed.receipt.receiptId, issued.receiptId);
  assert.equal(consumed.revision, 1);
  assert.equal(consumed.sha256, PROD_SHA);
  assert.equal(state.rollbacks, 0);
  assert.deepEqual(writeCounts(state), before, '成功消费只读零写');
});

test('R6H2 默认 ledgerBacked 服务端来源：签发成功；tenantId/artifactId/roleId 错与来源缺失即拒零写；嵌套重入拒且恢复', () => {
  const { store, db, state } = setupPlatformStore(0);
  const { service } = createFinalReceiptProductionSystem({ store, db, now: () => PROD_NOW });
  const fields: Array<{ field: 'tenantId' | 'artifactId' | 'roleId'; apply: () => void }> = [
    { field: 'tenantId', apply: () => { state.sourceOverrides.attempt = { tenant_id: 'other-tenant' }; } },
    { field: 'artifactId', apply: () => { state.sourceOverrides.attempt = { artifact_id: 'other-artifact' }; } },
    { field: 'roleId', apply: () => { state.sourceOverrides.formationStep = { role_id: 'other-role' }; } },
  ];
  for (const item of fields) {
    state.sourceOverrides.attempt = null;
    state.sourceOverrides.formationStep = null;
    item.apply();
    assert.throws(() => service.issueFinalReceipt(prodRequest()), (error: unknown) => {
      assert.ok(error instanceof PlatformError, item.field);
      assert.equal(errorCodeOf(error), 'FINAL_RECEIPT_INVALID', item.field);
      assert.match(errorTextOf(error), new RegExp(`provenance\\.${item.field}:missing-or-mismatch \\(issue\\)`), item.field);
      return true;
    });
  }
  state.sourceOverrides.attempt = null;
  state.sourceOverrides.formationStep = null;
  state.sourceOverrides.formationStepAttempts = [];
  assert.throws(() => service.issueFinalReceipt(prodRequest()), (error: unknown) => {
    assert.equal(errorCodeOf(error), 'FINAL_RECEIPT_INVALID');
    assert.match(errorTextOf(error), /provenance:missing/);
    return true;
  }, '来源缺失拒');
  assert.deepEqual(writeCounts(state), { receipts: 0, allocations: 0, outbox: 0 }, '拒绝均零写');
  state.sourceOverrides.formationStepAttempts = null;

  let nestedError: unknown = null;
  let nestedAttempted = false;
  state.beforeReceiptInsert = (params) => {
    if (String(params[6]) !== PROD_ARTIFACT || nestedAttempted) return;
    nestedAttempted = true;
    try {
      service.issueFinalReceipt(bRequest());
    } catch (error) {
      nestedError = error;
    }
    assert.ok(nestedError !== null, '同服务嵌套重入必须被拒');
    assertStale(() => { throw nestedError; }, /nested-scope-forbidden/);
  };
  const issued = service.issueFinalReceipt(prodRequest());
  state.beforeReceiptInsert = null;
  assert.equal(nestedAttempted, true);
  assert.equal(issued.replayed, false);
  assert.equal(issued.receipt.identity.revision, 1);
  assert.equal(issued.receipt.parentReceiptId, 'rev-rcpt-1');
  assert.equal(state.receiptWrites.some((params) => params[6] === B_ARTIFACT), false, '嵌套 B 零写');
  assert.equal(state.rollbacks, 0);
});

test('R6H2 默认 ledgerBacked 消费 fail-closed：缺 consumer、无回执、无 grant 均拒且回执保持 ACTIVE', () => {
  const { store, db, state } = setupPlatformStore(0);
  const { service } = createFinalReceiptProductionSystem({ store, db, now: () => PROD_NOW });
  const issued = service.issueFinalReceipt(prodRequest());
  assert.throws(() => service.consumeFinalReceipt({ ...consumeReqOf(), consumerRunId: null }), (error: unknown) => {
    assert.equal(errorCodeOf(error), 'FINAL_RECEIPT_INVALID');
    assert.match(errorTextOf(error), /consumer:required/);
    return true;
  });
  assert.throws(() => service.consumeFinalReceipt(consumeReqOf(B_ID)), (error: unknown) => {
    assert.equal(errorCodeOf(error), 'FINAL_RECEIPT_INVALID');
    assert.match(errorTextOf(error), /receipt:not-found/);
    return true;
  });
  assert.throws(() => service.consumeFinalReceipt(consumeReqOf()), (error: unknown) => {
    assert.ok(error instanceof PlatformError, 'expected PlatformError');
    assert.equal(errorCodeOf(error), 'FINAL_RECEIPT_INVALID');
    assert.match(errorTextOf(error), /consumer-grant:missing/);
    return true;
  }, '无 grant 账本记录拒');
  assert.equal(store.deliveryFinalReceiptGet(issued.receiptId)?.receipt.state, 'ACTIVE');
  assert.equal(state.receiptRows.get(issued.receiptId)?.state, 'ACTIVE');
});

test('R6H3 默认 ledgerBacked 消费真成功且错域 exact 拒（tenantId/artifactId/roleId）', () => {
  const { store, db, state } = setupPlatformStore(0);
  state.consumerGrants.push(grantRowOf());
  const { service } = createFinalReceiptProductionSystem({ store, db, now: () => PROD_NOW });
  const issued = service.issueFinalReceipt(authorizedRequestOf(prodRequest()));
  assert.equal(issued.replayed, false);
  assert.equal(issued.receipt.consumer.authorized, true);
  assert.equal(issued.receipt.consumer.consumerRunId, 'consumer-run-1');
  const before = writeCounts(state);
  const wrongDomains: Array<{ field: 'tenantId' | 'artifactId' | 'roleId'; apply: () => void }> = [
    { field: 'tenantId', apply: () => { state.sourceOverrides.attempt = { tenant_id: 'other-tenant' }; } },
    { field: 'artifactId', apply: () => { state.sourceOverrides.attempt = { artifact_id: 'other-artifact' }; } },
    { field: 'roleId', apply: () => { state.sourceOverrides.formationStep = { role_id: 'other-role' }; } },
  ];
  for (const item of wrongDomains) {
    state.sourceOverrides.attempt = null;
    state.sourceOverrides.formationStep = null;
    item.apply();
    assert.throws(() => service.consumeFinalReceipt(consumeReqOf()), (error: unknown) => {
      assert.ok(error instanceof PlatformError, `${item.field}: expected PlatformError`);
      assert.equal(errorCodeOf(error), 'FINAL_RECEIPT_INVALID', item.field);
      assert.match(errorTextOf(error), new RegExp(`provenance\\.${item.field}:missing-or-mismatch \\(consume\\)`), item.field);
      return true;
    }, `${item.field}: 消费错域 exact 拒`);
  }
  state.sourceOverrides.attempt = null;
  state.sourceOverrides.formationStep = null;
  assert.deepEqual(writeCounts(state), before, '错域消费零写');
  assert.equal(state.receiptRows.get(issued.receiptId)?.state, 'ACTIVE');
  const consumed = service.consumeFinalReceipt(consumeReqOf());
  assert.equal(consumed.receipt.receiptId, issued.receiptId);
  assert.equal(consumed.receipt.consumer.authorized, true);
  assert.equal(consumed.receipt.consumer.consumerRunId, 'consumer-run-1');
  assert.equal(consumed.revision, 1);
  assert.equal(consumed.sha256, PROD_SHA);
  assert.equal(state.rollbacks, 0);
  assert.deepEqual(writeCounts(state), before, '成功消费零写');
  assert.equal(state.receiptRows.get(issued.receiptId)?.state, 'ACTIVE');
});

test('R6H2 来源 provider this 绑定保持：仅依赖 this 取来源时签发成功', () => {
  const { store, db } = setupPlatformStore(0);
  const sources = {
    base: prodProvenanceOf(),
    provenanceOf(this: { base?: unknown }) {
      return (this?.base ?? null) as never;
    },
  };
  const { service } = createFinalReceiptProductionSystem({
    store, db, sources: sources as never, now: () => PROD_NOW,
  });
  const issued = service.issueFinalReceipt(prodRequest());
  assert.equal(issued.replayed, false);
  assert.equal(issued.receipt.parentReceiptId, 'rev-rcpt-1');
});

test('R6H2 同服务连续交叉与异常恢复：A 失败后恢复、A/B 交替签发消费、嵌套重入后 A 恢复', () => {
  const { store, db, state } = setupPlatformStore(0);
  let broken = true;
  const sources = {
    provenanceOf: (query: { runId: string; reviewAttemptId: string }) => {
      const base = query.runId === B_RUN ? bProvenanceOf() : prodProvenanceOf();
      return (broken && query.runId === PROD_RUN ? { ...base, roleId: 'wrong-role' } : base) as never;
    },
    consumerAuthorizationOf: (query: never) => consumerAuthOf(query as never) as never,
  };
  const { service } = createFinalReceiptProductionSystem({
    store, db, sources: sources as never, now: () => PROD_NOW,
  });
  assert.throws(() => service.issueFinalReceipt(prodRequest()), (error: unknown) => {
    assert.equal(errorCodeOf(error), 'FINAL_RECEIPT_INVALID');
    assert.match(errorTextOf(error), /provenance\.roleId:missing-or-mismatch \(issue\)/);
    return true;
  }, '异常前首次签发被拒');
  assert.deepEqual(writeCounts(state), { receipts: 0, allocations: 0, outbox: 0 }, '异常零写');
  broken = false;
  let nestedError: unknown = null;
  let nestedAttempted = false;
  state.beforeReceiptInsert = (params) => {
    if (String(params[6]) !== PROD_ARTIFACT || nestedAttempted) return;
    nestedAttempted = true;
    try {
      service.issueFinalReceipt(bRequest());
    } catch (error) {
      nestedError = error;
    }
    assert.ok(nestedError !== null, '同服务嵌套重入必须被拒');
    assertStale(() => { throw nestedError; }, /nested-scope-forbidden/);
  };
  const issuedA = service.issueFinalReceipt(authorizedRequestOf(prodRequest()));
  state.beforeReceiptInsert = null;
  assert.equal(nestedAttempted, true);
  assert.equal(issuedA.replayed, false);
  assert.equal(issuedA.receipt.identity.revision, 1);
  assert.equal(issuedA.receipt.parentReceiptId, 'rev-rcpt-1');
  assert.equal(state.receiptWrites.some((params) => params[6] === B_ARTIFACT), false, '嵌套 B 零写');
  const issuedB = service.issueFinalReceipt(authorizedRequestOf(bRequest()));
  assert.equal(issuedB.replayed, false);
  assert.equal(issuedB.receipt.identity.tenantId, PROD_ORG);
  assert.equal(issuedB.receipt.artifactId, B_ARTIFACT);
  const consumedA = service.consumeFinalReceipt(consumeReqOf(PROD_ID));
  assert.equal(consumedA.receipt.receiptId, issuedA.receiptId);
  assert.equal(consumedA.revision, 1);
  const consumedB = service.consumeFinalReceipt(consumeReqOf(B_ID));
  assert.equal(consumedB.receipt.receiptId, issuedB.receiptId);
  assert.equal(consumedB.revision, 1);
  assert.equal(consumedB.sha256, PROD_SHA);
  assert.equal(state.rollbacks, 0);
});
