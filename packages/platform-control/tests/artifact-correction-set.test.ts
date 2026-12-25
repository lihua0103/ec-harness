/** EL13S3C4A 同制品纠错集合读取器无库真测：真实 readArtifactCorrectionSet + 真实 lookupCorrectionActivationSource
 *  + 真实 runInTenantTransaction/PgPlatformStore.transaction（registerHooks 换底纯内存连接桩，不加载真实
 *  pg-connection）；解析一律真实 parseKnowledgeCaseEvent，证据指纹用真实 correctionEvidence 生成。
 *  覆盖：同文件双纠错不同 ref、异文件排除、同 digest 多文件歧义拒、缺事件/坏行/重复/时序、租户与四域、
 *  空集不 VALID、未知错误上抛、契约错上抛；并断言不泄漏 note/路径、不返回激活结论。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { correctionEvidence } from '../src/learning/correction-evidence.js';
import type { ClinicalCorrection } from '@ec-clinical/platform-knowledge/learning';
import type { PgConnection } from '../src/pg/pg-connection.js';
import type { ArtifactRecord, RunRecord } from '../src/store.js';
import type { ExplicitDecisionScope } from '../src/delivery/explicit-decision-codec.js';
import type { KnowledgeCaseEvent, KnowledgeCaseEventSemantics } from '../src/knowledge-case-payload.js';
import { runInTenantTransaction } from '../src/tenant-transaction.js';
import {
  parseSetRequest,
  readArtifactCorrectionSet,
  type ArtifactCorrectionSetInput,
  type ArtifactCorrectionSetReads,
  type ArtifactCorrectionSetVerdict,
} from '../src/collaboration/artifact-correction-set.js';

const SCOPE: ExplicitDecisionScope = { tenantId: 'tenant-1', projectId: 'p1', orgId: 'o1', regionId: 'r1' };
const DIGEST_A = 'a'.repeat(64);
const DIGEST_INPUT = 'b'.repeat(64);
const SENSITIVE_NOTE = 'SENSITIVE-NOTE-不得外传';

/** dm-dvp 真实清单合法组合（与 correction-activation-source.test.ts 同源）。 */
const CLINICAL: ClinicalCorrection = {
  roleId: 'clinical.dm-programmer',
  scenario: 'dvp.produce',
  roleVersion: 'v1',
  edc: 'edc-1',
  baseline: 'baseline-1',
  visit: 'visit-1',
  form: 'form-1',
  field: 'field-1',
  condition: 'condition-1',
  before: 'OPTIONAL',
  after: 'REQUIRED',
  reasonCode: 'METADATA',
};

const RUN = {
  runId: 'run-1',
  inputDigest: DIGEST_INPUT,
  knowledge: {
    snapshotDigest: 'c'.repeat(64),
    total: 1,
    pluginId: 'dm-dvp',
    projectId: 'p1',
    orgId: 'o1',
    region: 'r1',
    boundAt: '2026-12-23T00:00:00.000Z',
  },
} as unknown as RunRecord;

const FILE = {
  name: 'visit-1.dicom',
  digest: DIGEST_A,
  createdAt: '2026-12-23T01:00:00.000Z',
  sealedAt: '2026-12-23T01:00:01.000Z',
  sealedPath: '/sealed/visit-1.dicom',
} as unknown as ArtifactRecord;

/** 同 sha 异物：digest 相同、名称/登记时间不同。 */
const FILE_TWIN = {
  name: 'other-visit.dicom',
  digest: DIGEST_A,
  createdAt: '2026-12-23T02:00:00.000Z',
  sealedAt: '2026-12-23T02:00:01.000Z',
  sealedPath: '/sealed/other-visit.dicom',
} as unknown as ArtifactRecord;

/** 异制品：digest 不同。 */
const FILE_OTHER = {
  name: 'other.dicom',
  digest: 'f'.repeat(64),
  createdAt: '2026-12-23T02:30:00.000Z',
  sealedAt: '2026-12-23T02:30:01.000Z',
  sealedPath: '/sealed/other.dicom',
} as unknown as ArtifactRecord;

/** 真实指纹正例：不复制公式，用 correctionEvidence 本体生成双键。 */
const EV = correctionEvidence(RUN, [FILE], CLINICAL);

const INPUT: ArtifactCorrectionSetInput = {
  runId: 'run-1',
  target: { runId: 'run-1', name: FILE.name, createdAt: FILE.createdAt, digest: FILE.digest },
};

const payloadOf = (
  correctionId: string,
  clinical: ClinicalCorrection,
  ev: { artifactDigest: string; artifactRef: string },
): KnowledgeCaseEvent => ({
  eventId: `revision:run-1:correction:${correctionId}`,
  contributor: 'platform-control',
  projectionVersion: 'l01-case/1',
  kind: 'revision.manual_edited',
  runId: 'run-1',
  pluginId: 'dm-dvp',
  projectId: 'p1',
  inputDigest: DIGEST_INPUT,
  artifactDigest: ev.artifactDigest,
  payloadVersion: 2,
  semantics: {
    note: clinical.reasonCode,
    clinical,
    evidence: {
      runId: 'run-1',
      correctionId,
      artifactRef: ev.artifactRef,
      artifactDigest: ev.artifactDigest,
      inputDigest: DIGEST_INPUT,
    },
  } as KnowledgeCaseEventSemantics,
} as KnowledgeCaseEvent);

const correctionRow = (correctionId: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  correction_id: correctionId,
  run_id: 'run-1',
  note: SENSITIVE_NOTE,
  created_at: '2026-12-23T03:00:00.000Z',
  ...over,
});

const outboxRow = (payload: unknown, over: Record<string, unknown> = {}): Record<string, unknown> => {
  const eventId = typeof payload === 'object' && payload !== null &&
    typeof (payload as { eventId?: unknown }).eventId === 'string'
    ? (payload as { eventId: string }).eventId
    : '';
  return {
    message_id: `msg-${eventId}`,
    kind: 'revision.manual_edited',
    event_id: eventId,
    state: 'PENDING',
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    created_at: '2026-12-23T03:00:01.000Z',
    updated_at: '2026-12-23T03:00:02.000Z',
    ...over,
  };
};

const readsOf = (
  files: readonly ArtifactRecord[] = [FILE],
  over: Partial<ArtifactCorrectionSetReads> = {},
): ArtifactCorrectionSetReads => ({
  runOf: () => RUN,
  artifactsOf: () => files,
  ...over,
});

/** 无库事务夹具：只把 pg-platform-store 加载的唯一连接导入换成纯内存桩（与 correction-activation-source.test.ts 同范式）。 */
const MOCK_PG_CONNECTION_SOURCE = `
export let backendFactory = null;
export function __setMockBackendFactory(factory) { backendFactory = factory; }
export let lastConnection = null;
export class PgConnection {
  constructor(connectionString, options) {
    if (typeof backendFactory !== 'function') throw new Error('EL13S3C4A mock backend not configured');
    this.__backend = backendFactory(connectionString, options);
    lastConnection = this;
  }
  get migratedControlSchema() { return false; }
  get transactionDepth() { return this.__backend.depth; }
  prepare(sql) { return this.__backend.prepare(sql); }
  exec(sql) { if (this.__backend && typeof this.__backend.exec === 'function') this.__backend.exec(sql); }
  transaction(action) { return this.__backend.transaction(action); }
  runUnfenced(action) { return action(); }
  close() { if (this.__backend && typeof this.__backend.close === 'function') this.__backend.close(); }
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
    const parentFile = String(context.parentURL ?? '').split('?')[0];
    const isPgConnection = specifier === './pg-connection.js' || specifier === './pg-connection.ts'
      || specifier.endsWith('/pg-connection.js') || specifier.endsWith('/pg-connection.ts');
    if (isPgConnection) {
      if (specifier === './pg-connection.js' && /\/src\/pg\/pg-platform-store\.ts$/.test(parentFile)) {
        mockConnectionResolutionHits += 1;
        return { url: MOCK_PG_CONNECTION_URL, shortCircuit: true };
      }
      blockedRealConnectionLoads += 1;
      throw new Error(`EL13S3C4A blocked non-target pg-connection import: ${specifier} from ${parentFile}`);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MOCK_PG_CONNECTION_URL) {
      return { format: 'module', source: MOCK_PG_CONNECTION_SOURCE, shortCircuit: true };
    }
    if (/\/src\/pg\/pg-connection\.(?:ts|js)$/.test(url) || /pg-connection-worker\.mjs$/.test(url)) {
      blockedRealConnectionLoads += 1;
      throw new Error(`EL13S3C4A blocked real pg-connection load: ${url}`);
    }
    return nextLoad(url, context);
  },
});
const { PgPlatformStore } = (await import('../src/pg/pg-platform-store.js')) as unknown as {
  PgPlatformStore: new (connectionString: string) => { transaction<T>(action: () => T): T };
};
assert.equal(mockConnectionResolutionHits >= 1, true, 'EL13S3C4A pg-connection 桩解析必须已命中');
assert.equal(blockedRealConnectionLoads, 0, '不得加载真实 pg-connection 模块或 worker');
if (typeof pgConnectionHook?.deregister !== 'function') {
  throw new Error('EL13S3C4A registerHooks deregister unavailable');
}
pgConnectionHook.deregister();

/** 纯内存后端：按真实 SQL 参数过滤 run_corrections / knowledge_capture_outbox；app.org_id 事务局部。 */
class MockBackend {
  correctionRows: Record<string, unknown>[] = [];
  outboxRows: Record<string, unknown>[] = [];
  orgId: string | null = null;
  depth = 0;
  committed = 0;
  rolledBack = 0;
  businessReads = 0;
  prepare(sql: string) {
    const self = this;
    const normalized = sql.replace(/\s+/g, ' ').trim();
    return {
      get(...params: unknown[]): Record<string, unknown> | undefined {
        if (normalized.includes("current_setting('app.org_id'")) return { org_id: self.orgId };
        if (normalized.includes("set_config('app.org_id'")) {
          self.orgId = String(params[0]);
          return { set_config: self.orgId };
        }
        return new Proxy({}, {
          get: (_target, prop) => (typeof prop === 'string' ? '{}' : undefined),
        }) as Record<string, unknown>;
      },
      all(...params: unknown[]): Array<Record<string, unknown>> {
        if (normalized.includes('FROM run_corrections')) {
          self.businessReads += 1;
          if (normalized.includes('run_id=? AND correction_id=?')) {
            return self.correctionRows.filter((row) => row.run_id === params[0] && row.correction_id === params[1]);
          }
          return self.correctionRows
            .filter((row) => row.run_id === params[0])
            .slice()
            .sort((a, b) => {
              const ka = `${String(a.correction_id)}\u0000${String(a.created_at)}`;
              const kb = `${String(b.correction_id)}\u0000${String(b.created_at)}`;
              return ka < kb ? -1 : ka > kb ? 1 : 0;
            })
            .map((row) => ({ correction_id: row.correction_id }));
        }
        if (normalized.includes('FROM knowledge_capture_outbox')) {
          self.businessReads += 1;
          return self.outboxRows.filter((row) => row.kind === params[0] && row.event_id === params[1]);
        }
        return [];
      },
      run(..._params: unknown[]): { changes: number } {
        return { changes: 1 };
      },
    };
  }
  exec(): void { /* schema/seed DDL：内存桩吞掉 */ }
  transaction<T>(action: () => T): T {
    this.depth++;
    const outer = this.depth === 1;
    const correctionSnap = this.correctionRows;
    const outboxSnap = this.outboxRows;
    const committedSnap = this.committed;
    const orgSnap = this.orgId;
    try {
      const result = action();
      if (outer) this.orgId = orgSnap;
      this.committed++;
      return result;
    } catch (error) {
      this.rolledBack++;
      this.orgId = orgSnap;
      this.correctionRows = correctionSnap;
      this.outboxRows = outboxSnap;
      this.committed = committedSnap;
      throw error;
    } finally {
      if (outer) this.orgId = orgSnap;
      this.depth--;
    }
  }
}
const backend = new MockBackend();
const stubModule = (await import(MOCK_PG_CONNECTION_URL)) as unknown as {
  __setMockBackendFactory: (factory: (connectionString: string, options: unknown) => MockBackend) => void;
  lastConnection: PgConnection | null;
};
stubModule.__setMockBackendFactory(() => backend);
const store = new PgPlatformStore('postgres://stub.invalid:5432/artifactset');
const rawConnection = stubModule.lastConnection;
if (rawConnection === null) throw new Error('EL13S3C4A mock connection missing');
const connection: PgConnection = rawConnection;

type ReadOver = {
  correctionRows?: Record<string, unknown>[];
  outboxRows?: Record<string, unknown>[];
  scope?: unknown;
  input?: unknown;
  reads?: ArtifactCorrectionSetReads;
  tenant?: string;
};

const runRead = (over: ReadOver = {}): ArtifactCorrectionSetVerdict => {
  backend.correctionRows = over.correctionRows ?? [];
  backend.outboxRows = over.outboxRows ?? [];
  return (runInTenantTransaction as unknown as (
    storeArg: unknown, tenantId: string, action: () => unknown,
  ) => unknown)(
    store,
    over.tenant ?? SCOPE.tenantId,
    () => readArtifactCorrectionSet(connection, over.scope ?? SCOPE, over.input ?? INPUT, over.reads ?? readsOf()),
  ) as ArtifactCorrectionSetVerdict;
};

test('正例：同文件双纠错不同 ref 归入同制品，按 id 排序、快照只取一次且只返 ids', () => {
  const clinical2: ClinicalCorrection = { ...CLINICAL, field: 'field-2', reasonCode: 'QC' };
  const ev2 = correctionEvidence(RUN, [FILE], clinical2);
  assert.equal(EV.artifactDigest, ev2.artifactDigest);
  assert.notEqual(EV.artifactRef, ev2.artifactRef);
  let artifactsCalls = 0;
  const reads: ArtifactCorrectionSetReads = {
    runOf: () => RUN,
    artifactsOf: () => { artifactsCalls += 1; return [FILE]; },
  };
  // outbox state=PENDING：仅证明来源真实/集合归属，不构成激活结论。
  const verdict = runRead({
    correctionRows: [
      correctionRow('corr-2', { created_at: '2026-12-23T04:00:00.000Z' }),
      correctionRow('corr-1'),
    ],
    outboxRows: [
      outboxRow(payloadOf('corr-1', CLINICAL, EV)),
      outboxRow(payloadOf('corr-2', clinical2, ev2), { created_at: '2026-12-23T04:00:01.000Z' }),
    ],
    reads,
  });
  assert.deepEqual(verdict, { kind: 'VALID', correctionIds: ['corr-1', 'corr-2'] });
  assert.equal(artifactsCalls, 1, '同一权威 artifacts 快照只取一次并复用');
  assert.deepEqual(Object.keys(verdict).sort(), ['correctionIds', 'kind']);
  const text = JSON.stringify(verdict);
  assert.equal(text.includes(SENSITIVE_NOTE), false, '不得泄漏 note');
  assert.equal(text.includes('/sealed/'), false, '不得泄漏路径');
  assert.equal(text.toLowerCase().includes('activation'), false, '不得返回激活结论');
});

test('异制品：摘要不同可证明他制品才排除；全他制品空集不 VALID', () => {
  const evo = correctionEvidence(RUN, [FILE_OTHER], CLINICAL);
  const verdict = runRead({
    correctionRows: [correctionRow('corr-1'), correctionRow('corr-2')],
    outboxRows: [
      outboxRow(payloadOf('corr-1', CLINICAL, EV)),
      outboxRow(payloadOf('corr-2', CLINICAL, evo)),
    ],
    reads: readsOf([FILE, FILE_OTHER]),
  });
  assert.deepEqual(verdict, { kind: 'VALID', correctionIds: ['corr-1'] });
  const onlyOther = runRead({
    correctionRows: [correctionRow('corr-2')],
    outboxRows: [outboxRow(payloadOf('corr-2', CLINICAL, evo))],
    reads: readsOf([FILE, FILE_OTHER]),
  });
  assert.deepEqual(onlyOther, { kind: 'NOT_FOUND', reason: 'set.empty' });
});

test('同 digest 多文件：目标制品歧义拒 UNAVAILABLE，不按 digest 集合合并', () => {
  const verdict = runRead({
    correctionRows: [correctionRow('corr-1')],
    outboxRows: [outboxRow(payloadOf('corr-1', CLINICAL, EV))],
    reads: readsOf([FILE, FILE_TWIN]),
  });
  assert.deepEqual(verdict, { kind: 'UNAVAILABLE', reason: 'artifact.ambiguous' });
});

test('缺事件/坏行/重复/时序：不跳过，整组收口拒', () => {
  const clinical2: ClinicalCorrection = { ...CLINICAL, field: 'field-2', reasonCode: 'QC' };
  const ev2 = correctionEvidence(RUN, [FILE], clinical2);
  const rows = [correctionRow('corr-1'), correctionRow('corr-2', { created_at: '2026-12-23T04:00:00.000Z' })];
  const outbox1 = outboxRow(payloadOf('corr-1', CLINICAL, EV));
  assert.deepEqual(runRead({ correctionRows: rows, outboxRows: [outbox1] }),
    { kind: 'NOT_FOUND', reason: 'outbox.missing' });
  assert.deepEqual(runRead({
    correctionRows: rows,
    outboxRows: [outbox1, outboxRow('{not-json', {
      event_id: 'revision:run-1:correction:corr-2',
      created_at: '2026-12-23T04:00:01.000Z',
    })],
  }), { kind: 'UNAVAILABLE', reason: 'outbox.payload' });
  // 重复行 → UNAVAILABLE（lookup 同键多行即 correction.ambiguous；不静默去重）
  assert.deepEqual(runRead({
    correctionRows: [correctionRow('corr-1'), correctionRow('corr-1')],
    outboxRows: [outbox1],
  }), { kind: 'UNAVAILABLE', reason: 'correction.ambiguous' });
  assert.deepEqual(runRead({
    correctionRows: [{ run_id: 'run-1', note: SENSITIVE_NOTE, created_at: '2026-12-23T03:00:00.000Z' }],
    outboxRows: [],
  }), { kind: 'UNAVAILABLE', reason: 'correction.row' });
  assert.deepEqual(runRead({
    correctionRows: rows,
    outboxRows: [
      outbox1,
      outboxRow(payloadOf('corr-2', clinical2, ev2), { created_at: '2026-12-23T03:30:00.000Z' }),
    ],
  }), { kind: 'INVALID', reason: 'correction.row' });
});

test('租户与域：缺上下文 UNAVAILABLE、异租户 INVALID 且零业务读、错域 INVALID', () => {
  const rows = [correctionRow('corr-1')];
  const outbox = [outboxRow(payloadOf('corr-1', CLINICAL, EV))];
  backend.correctionRows = rows;
  backend.outboxRows = outbox;
  const missing = (store as unknown as { transaction<T>(fn: () => T): T }).transaction(() =>
    readArtifactCorrectionSet(connection, SCOPE, INPUT, readsOf()));
  assert.deepEqual(missing, { kind: 'UNAVAILABLE', reason: 'tenant.context' });
  const readsBefore = backend.businessReads;
  assert.deepEqual(runRead({ correctionRows: rows, outboxRows: outbox, tenant: 'other-tenant' }),
    { kind: 'INVALID', reason: 'scope' });
  assert.equal(backend.businessReads, readsBefore, '异租户零业务读');
  for (const scope of [
    { ...SCOPE, orgId: 'o9' },
    { ...SCOPE, regionId: 'r9' },
    { ...SCOPE, projectId: 'p9' },
  ]) {
    assert.deepEqual(runRead({ correctionRows: rows, outboxRows: outbox, scope }),
      { kind: 'INVALID', reason: 'scope' });
  }
});

test('空集与目标：无纠错/目标缺失/四键不符拒，不伪 VALID', () => {
  assert.deepEqual(runRead({ correctionRows: [], outboxRows: [] }),
    { kind: 'NOT_FOUND', reason: 'set.empty' });
  const rows = [correctionRow('corr-1')];
  const outbox = [outboxRow(payloadOf('corr-1', CLINICAL, EV))];
  assert.deepEqual(runRead({
    correctionRows: rows,
    outboxRows: outbox,
    input: { runId: 'run-1', target: { ...INPUT.target, digest: '9'.repeat(64) } },
  }), { kind: 'NOT_FOUND', reason: 'artifact.missing' });
  assert.deepEqual(runRead({
    correctionRows: rows,
    outboxRows: outbox,
    input: { runId: 'run-1', target: { ...INPUT.target, name: 'wrong.dicom' } },
  }), { kind: 'INVALID', reason: 'artifact.target' });
});

test('未知错误与契约：未知异常原样上抛、无事务上抛、请求形状错上抛', () => {
  assert.throws(() => runRead({
    correctionRows: [correctionRow('corr-1')],
    outboxRows: [],
    reads: { runOf: () => { throw new Error('disk-on-fire'); }, artifactsOf: () => [FILE] },
  }), /disk-on-fire/);
  assert.throws(() => readArtifactCorrectionSet(connection, SCOPE, INPUT, readsOf()));
  assert.throws(() => parseSetRequest(null), /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  assert.throws(() => parseSetRequest({ runId: 'run-1', target: INPUT.target, extra: 1 }),
    /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  assert.throws(() => parseSetRequest({ runId: 'run-1', target: { ...INPUT.target, digest: 'XYZ' } }),
    /CORRECTION_ARTIFACT_INVALID/);
  assert.throws(() => parseSetRequest({ runId: 'run-1', target: { ...INPUT.target, extra: 'x' } }),
    /CORRECTION_ARTIFACT_INVALID/);
  assert.throws(() => parseSetRequest({ runId: 'run-2', target: INPUT.target }), /CORRECTION_ARTIFACT_INVALID/);
});
