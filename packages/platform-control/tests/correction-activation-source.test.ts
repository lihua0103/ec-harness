/** EL13S3C3A 逐个案持久原件读者无库正反例：纯内核（事件键/请求解析/重算 verdict）+ 真实入口 lookup 全覆盖。
 *  不触库：持久行以对象夹具传入 evaluateCorrectionActivationSource；lookup 经真实
 *  runInTenantTransaction 与真实 PgPlatformStore.transaction，在 registerHooks 换底的纯内存
 *  PgConnection 桩（真实嵌套深度）上取行，不加载真实连接模块；
 *  解析一律真实 parseKnowledgeCaseEvent，
 *  无恒等/受控注入点（生产与测试同一封闭契约，kc:302 入队断言同源）。
 *  正例 profile 用 dm-dvp 部署侧真实清单的合法组合（dvp.produce × clinical.dm-programmer ×
 *  OPTIONAL/REQUIRED/METADATA；platform-knowledge learning/clinical-correction.ts:25-47,127-138,145-155），
 *  证据指纹用真实 correctionEvidence 生成（不复制公式）；反例覆盖缺失/歧义/坏行/时间非规范/损坏/
 *  真实解析拒收/读者逐项分流，双键、同 sha 异物、租户域（org/region/project）交叉核对与不泄露
 *  备注均不放宽。入队契约已拒的错形（kind/event/run/插件/inputDigest 错写）经真实解析统一落
 *  INVALID 'payload'，读者保留的逐项核对以解析放行的 project/artifact 错形专测。 */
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
  correctionActivationEventId,
  evaluateCorrectionActivationSource,
  lookupCorrectionActivationSource,
  parseSourceRequest,
  type CorrectionActivationSourceReads,
  type CorrectionActivationSourceVerdict,
} from '../src/collaboration/correction-activation-source.js';

const SCOPE: ExplicitDecisionScope = { tenantId: 'tenant-1', projectId: 'p1', orgId: 'o1', regionId: 'r1' };
const DIGEST_A = 'a'.repeat(64);
const DIGEST_INPUT = 'b'.repeat(64);

/** dm-dvp 真实清单合法组合：before/after 取该插件 actions 键（clinical-correction.ts:42-46）。 */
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

/** 同 sha 异物：digest 相同、名称/登记时间不同 → 指纹必不符。 */
const FILE_TWIN = {
  name: 'other-visit.dicom',
  digest: DIGEST_A,
  createdAt: '2026-12-23T02:00:00.000Z',
  sealedAt: '2026-12-23T02:00:01.000Z',
  sealedPath: '/sealed/other-visit.dicom',
} as unknown as ArtifactRecord;

/** 真实指纹正例：不复制公式，用 correctionEvidence 本体生成双键。 */
const EV = correctionEvidence(RUN, [FILE], CLINICAL);

const payloadOf = (over: {
  event?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  note?: string;
} = {}): KnowledgeCaseEvent => ({
  eventId: 'revision:run-1:correction:corr-1',
  contributor: 'platform-control',
  projectionVersion: 'l01-case/1',
  kind: 'revision.manual_edited',
  runId: 'run-1',
  pluginId: 'dm-dvp',
  projectId: 'p1',
  inputDigest: DIGEST_INPUT,
  artifactDigest: EV.artifactDigest,
  payloadVersion: 2,
  semantics: {
    note: over.note ?? CLINICAL.reasonCode,
    clinical: CLINICAL,
    evidence: {
      runId: 'run-1',
      correctionId: 'corr-1',
      artifactRef: EV.artifactRef,
      artifactDigest: EV.artifactDigest,
      inputDigest: DIGEST_INPUT,
      ...(over.evidence ?? {}),
    },
  } as KnowledgeCaseEventSemantics,
  ...(over.event ?? {}),
} as KnowledgeCaseEvent);

const correctionRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  correction_id: 'corr-1',
  run_id: 'run-1',
  note: '把 V1 的肿瘤直径 5cm 修正为 50mm',
  created_at: '2026-12-23T03:00:00.000Z',
  ...over,
});

const outboxRow = (payload: unknown, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  message_id: 'msg-1',
  kind: 'revision.manual_edited',
  event_id: 'revision:run-1:correction:corr-1',
  state: 'DONE',
  payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  created_at: '2026-12-23T03:00:01.000Z',
  updated_at: '2026-12-23T03:00:02.000Z',
  ...over,
});

const readsOf = (over: Partial<CorrectionActivationSourceReads> = {}): CorrectionActivationSourceReads => ({
  runOf: () => RUN,
  artifactsOf: () => [FILE],
  ...over,
});

const evaluate = (over: {
  scope?: ExplicitDecisionScope;
  requested?: { runId: string; correctionId: string };
  reads?: CorrectionActivationSourceReads;
  correctionRows?: Record<string, unknown>[];
  outboxRows?: Record<string, unknown>[];
  payload?: Record<string, { event?: Record<string, unknown>; evidence?: Record<string, unknown>; note?: string }>;
} = {}): CorrectionActivationSourceVerdict => evaluateCorrectionActivationSource({
  scope: over.scope ?? SCOPE,
  requested: over.requested ?? { runId: 'run-1', correctionId: 'corr-1' },
  reads: over.reads ?? readsOf(),
  correctionRows: over.correctionRows ?? [correctionRow()],
  outboxRows: over.outboxRows ?? [outboxRow(payloadOf(over.payload?.['corr-1']))],
});

/** EL13S3C3AR2：无库事务夹具仿 run-authorization-store.test.ts 的 registerHooks 范式——只把
 *  pg-platform-store 加载的唯一连接导入换成纯内存桩；真 PgPlatformStore.transaction 经桩连接的
 *  transaction() 维护真实嵌套深度（进入 depth++、finally depth--），transactionDepth 是活计数
 *  而非常量；回调抛错按快照回滚。真 lookupCorrectionActivationSource 与真 parseKnowledgeCaseEvent
 *  原样运行；不经事务包装时连接深度为 0，requireActiveTransaction 必须原样上抛。 */
const MOCK_PG_CONNECTION_SOURCE = `
export let backendFactory = null;
export function __setMockBackendFactory(factory) { backendFactory = factory; }
export let lastConnection = null;
export class PgConnection {
  constructor(connectionString, options) {
    if (typeof backendFactory !== 'function') throw new Error('EL13S3C3AR2 mock backend not configured');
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
      throw new Error(`EL13S3C3AR2 blocked non-target pg-connection import: ${specifier} from ${parentFile}`);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MOCK_PG_CONNECTION_URL) {
      return { format: 'module', source: MOCK_PG_CONNECTION_SOURCE, shortCircuit: true };
    }
    if (/\/src\/pg\/pg-connection\.(?:ts|js)$/.test(url) || /pg-connection-worker\.mjs$/.test(url)) {
      blockedRealConnectionLoads += 1;
      throw new Error(`EL13S3C3AR2 blocked real pg-connection load: ${url}`);
    }
    return nextLoad(url, context);
  },
});
const { PgPlatformStore } = (await import('../src/pg/pg-platform-store.js')) as unknown as {
  PgPlatformStore: new (connectionString: string) => { transaction<T>(action: () => T): T };
};
assert.equal(mockConnectionResolutionHits >= 1, true, 'EL13S3C3AR2 pg-connection 桩解析必须已命中');
assert.equal(blockedRealConnectionLoads, 0, '不得加载真实 pg-connection 模块或 worker');
if (typeof pgConnectionHook?.deregister !== 'function') {
  throw new Error('EL13S3C3AR2 registerHooks deregister unavailable');
}
pgConnectionHook.deregister();

/** 纯内存后端：run_corrections / knowledge_capture_outbox 两表内存行 + app.org_id 事务局部状态
 *  （初始 null；current_setting 读、set_config 写；嵌套成功保留、异常回滚恢复、顶层结束清空）
 *  + 真实嵌套深度与快照回滚；目录/seed 等无关语句走兜底行（Proxy）与空结果，lookup 两条 SELECT 精确回显。 */
class MockBackend {
  correctionRows: Record<string, unknown>[] = [];
  outboxRows: Record<string, unknown>[] = [];
  orgId: string | null = null;
  depth = 0;
  committed = 0;
  rolledBack = 0;
  sql: string[] = [];
  prepare(sql: string) {
    const self = this;
    self.sql.push(sql);
    return {
      get(...params: unknown[]): Record<string, unknown> | undefined {
        if (sql.includes("current_setting('app.org_id'")) return { org_id: self.orgId };
        if (sql.includes("set_config('app.org_id'")) {
          self.orgId = String(params[0]);
          return { set_config: self.orgId };
        }
        const genericRow = new Proxy({}, {
          get: (_target, prop) => (typeof prop === 'string' ? '{}' : undefined),
        });
        return genericRow as Record<string, unknown>;
      },
      all(..._params: unknown[]): Array<Record<string, unknown>> {
        if (sql.includes('FROM run_corrections')) return self.correctionRows;
        if (sql.includes('FROM knowledge_capture_outbox')) return self.outboxRows;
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
const store = new PgPlatformStore('postgres://stub.invalid:5432/correctionact');
const rawConnection = stubModule.lastConnection;
if (rawConnection === null) throw new Error('EL13S3C3AR2 mock connection missing');
const connection: PgConnection = rawConnection;
const depthOf = (): unknown => (connection as unknown as { transactionDepth?: unknown }).transactionDepth;
assert.equal(depthOf(), 0, '构造后未开启事务，真实深度必须为 0');

const readOrgId = (): unknown => backend.prepare("SELECT current_setting('app.org_id', true) AS org_id").get();
const setOrgId = (value: string): unknown => backend.prepare("SELECT set_config('app.org_id', ?, true)").get(value);
const runInTenant = (tenant: string, fn: () => unknown): unknown =>
  (runInTenantTransaction as (store: unknown, actor: string, fn: () => unknown) => unknown)(store, tenant, fn);

const lookupInTx = (
  correctionRows: Record<string, unknown>[],
  outboxRows: Record<string, unknown>[],
  scope: unknown,
  input: { runId: string; correctionId: string },
  tenant: string = SCOPE.tenantId,
): unknown => {
  backend.correctionRows = correctionRows;
  backend.outboxRows = outboxRows;
  return runInTenant(tenant, () => lookupCorrectionActivationSource(connection, scope, input, readsOf()));
};

test('事件键与入队键同构：revision:<runId>:correction:<correctionId>', () => {
  assert.equal(correctionActivationEventId('run-1', 'corr-1'), 'revision:run-1:correction:corr-1');
  assert.equal(correctionActivationEventId('r2', 'c2'), 'revision:r2:correction:c2');
});

test('parseSourceRequest 正例：精确双键', () => {
  assert.deepEqual(parseSourceRequest({ runId: 'run-1', correctionId: 'corr-1' }), { runId: 'run-1', correctionId: 'corr-1' });
});

test('parseSourceRequest 反例：非对象/未知键/缺键即上抛', () => {
  assert.throws(() => parseSourceRequest(null), /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  assert.throws(() => parseSourceRequest({ runId: 'r', correctionId: 'c', extra: 1 }), /ACTIVATION_EVIDENCE_INPUT_INVALID/);
  assert.throws(() => parseSourceRequest({ runId: 'r' }), /LEARNING_CORRECTION_ID_INVALID/);
});

test('parseSourceRequest 反例：空文本/越界/空白或路径分隔的 correctionId', () => {
  assert.throws(() => parseSourceRequest({ runId: '', correctionId: 'c' }), /LEARNING_RUN_ID_INVALID/);
  assert.throws(() => parseSourceRequest({ runId: 'x'.repeat(161), correctionId: 'c' }), /LEARNING_RUN_ID_INVALID/);
  assert.throws(() => parseSourceRequest({ runId: 'r', correctionId: ' ' }), /LEARNING_CORRECTION_ID_INVALID/);
  assert.throws(() => parseSourceRequest({ runId: 'r', correctionId: 'y'.repeat(201) }), /LEARNING_CORRECTION_ID_INVALID/);
  assert.throws(() => parseSourceRequest({ runId: 'r', correctionId: 'a/b' }), /LEARNING_CORRECTION_ID_INVALID/);
  assert.throws(() => parseSourceRequest({ runId: 'r', correctionId: 'a\\b' }), /LEARNING_CORRECTION_ID_INVALID/);
});

test('正例：真实解析 VALID 且证据字段全部来自持久原件与真实绑定', () => {
  const verdict = evaluate();
  assert.equal(verdict.kind, 'VALID');
  if (verdict.kind !== 'VALID') return;
  assert.equal(verdict.source.eventId, 'revision:run-1:correction:corr-1');
  assert.equal(verdict.source.kind, 'revision.manual_edited');
  assert.equal(verdict.source.runId, 'run-1');
  assert.equal(verdict.source.correctionId, 'corr-1');
  assert.equal(verdict.source.pluginId, 'dm-dvp');
  assert.equal(verdict.source.projectId, 'p1');
  assert.equal(verdict.source.orgId, 'o1');
  assert.equal(verdict.source.region, 'r1');
  assert.equal(verdict.source.inputDigest, DIGEST_INPUT);
  assert.equal(verdict.source.artifactRef, EV.artifactRef);
  assert.equal(verdict.source.artifactDigest, EV.artifactDigest);
  assert.equal(verdict.source.roleId, CLINICAL.roleId);
  assert.equal(verdict.source.scenario, CLINICAL.scenario);
  assert.equal(verdict.source.roleVersion, CLINICAL.roleVersion);
  assert.equal(verdict.source.reasonCode, CLINICAL.reasonCode);
  assert.equal(verdict.source.recordedAt, '2026-12-23T03:00:00.000Z');
  assert.equal(verdict.source.messageId, 'msg-1');
});

test('真实入口 lookup 正例：真实事务包装 + 真实 parseKnowledgeCaseEvent → VALID', async () => {
  const verdict = await lookupInTx([correctionRow()], [outboxRow(payloadOf())], SCOPE, { runId: 'run-1', correctionId: 'corr-1' }) as CorrectionActivationSourceVerdict;
  assert.equal(verdict.kind, 'VALID');
  if (verdict.kind === 'VALID') {
    assert.equal(verdict.source.correctionId, 'corr-1');
    assert.equal(verdict.source.pluginId, 'dm-dvp');
    assert.equal(verdict.source.reasonCode, 'METADATA');
    assert.equal(verdict.source.recordedAt, '2026-12-23T03:00:00.000Z');
    assert.equal(verdict.source.messageId, 'msg-1');
  }
});

test('真实入口 lookup：无活动事务原样上抛，不返回 verdict、不降级', () => {
  backend.correctionRows = [correctionRow()];
  backend.outboxRows = [outboxRow(payloadOf())];
  assert.throws(() => lookupCorrectionActivationSource(
    connection,
    SCOPE,
    { runId: 'run-1', correctionId: 'corr-1' },
    readsOf(),
  ));
});

test('真实事务夹具：嵌套深度真实计数、回调抛错回滚并 finally 复原', () => {
  const rolledBefore = backend.rolledBack;
  assert.equal(depthOf(), 0);
  assert.throws(() => store.transaction(() => {
    assert.equal(depthOf(), 1);
    assert.throws(() => store.transaction(() => {
      assert.equal(depthOf(), 2);
      throw new Error('rollback-probe');
    }), /rollback-probe/);
    assert.equal(depthOf(), 1);
    throw new Error('outer-probe');
  }), /outer-probe/);
  assert.equal(depthOf(), 0);
  assert.equal(backend.rolledBack, rolledBefore + 2);
});

test('真实租户上下文：app.org_id 初始 null，set_config 事务局部，嵌套成功保留、异常恢复、顶层结束清空', () => {
  assert.deepEqual(readOrgId(), { org_id: null });
  store.transaction(() => {
    setOrgId('tenant-a');
    assert.deepEqual(readOrgId(), { org_id: 'tenant-a' });
    assert.throws(() => store.transaction(() => {
      setOrgId('tenant-b');
      assert.deepEqual(readOrgId(), { org_id: 'tenant-b' });
      throw new Error('inner-boom');
    }), /inner-boom/);
    assert.deepEqual(readOrgId(), { org_id: 'tenant-a' });
    store.transaction(() => {
      setOrgId('tenant-c');
      assert.deepEqual(readOrgId(), { org_id: 'tenant-c' });
    });
    assert.deepEqual(readOrgId(), { org_id: 'tenant-c' });
  });
  assert.deepEqual(readOrgId(), { org_id: null });
});

test('真实租户上下文：预置异租户冲突仍拒、同租户放行，事务结束清空', () => {
  store.transaction(() => {
    setOrgId('other-tenant');
    assert.throws(() => runInTenant('tester', () => 'never'),
      /rls tenant context already other-tenant, refusing run-command tenant tester/);
    assert.deepEqual(readOrgId(), { org_id: 'other-tenant' });
    assert.equal(runInTenant('other-tenant', () => 'same-ok'), 'same-ok');
  });
  assert.deepEqual(readOrgId(), { org_id: null });
});

test('真实入口 lookup：outbox 缺行 → NOT_FOUND，坏行/多行如实分流转 UNAVAILABLE', async () => {
  const requested = { runId: 'run-1', correctionId: 'corr-1' };
  assert.deepEqual(
    await lookupInTx([correctionRow()], [], SCOPE, requested) as CorrectionActivationSourceVerdict,
    { kind: 'NOT_FOUND', reason: 'outbox.missing' },
  );
  const row = outboxRow(payloadOf());
  assert.deepEqual(
    await lookupInTx([correctionRow()], [row, { ...row, message_id: 'msg-2' }], SCOPE, requested) as CorrectionActivationSourceVerdict,
    { kind: 'UNAVAILABLE', reason: 'outbox.ambiguous' },
  );
  assert.deepEqual(
    await lookupInTx([], [], SCOPE, requested) as CorrectionActivationSourceVerdict,
    { kind: 'NOT_FOUND', reason: 'correction.missing' },
  );
});

test('多次纠错逐条：同一 run 两次纠错各查各键，均独立 VALID', () => {
  const clinical2: ClinicalCorrection = { ...CLINICAL, field: 'field-2', reasonCode: 'QC' };
  const ev2 = correctionEvidence(RUN, [FILE], clinical2);
  const payload2: unknown = {
    ...payloadOf(),
    eventId: 'revision:run-1:correction:corr-2',
    artifactDigest: ev2.artifactDigest,
    semantics: { note: clinical2.reasonCode, clinical: clinical2, evidence: { runId: 'run-1', correctionId: 'corr-2', artifactRef: ev2.artifactRef, artifactDigest: ev2.artifactDigest, inputDigest: DIGEST_INPUT } },
  };
  const first = evaluate();
  const second = evaluate({
    requested: { runId: 'run-1', correctionId: 'corr-2' },
    correctionRows: [correctionRow({ correction_id: 'corr-2', created_at: '2026-12-23T04:00:00.000Z' })],
    outboxRows: [outboxRow(payload2, { message_id: 'msg-2', event_id: 'revision:run-1:correction:corr-2', created_at: '2026-12-23T04:00:01.000Z' })],
  });
  assert.equal(first.kind, 'VALID');
  assert.equal(second.kind, 'VALID');
  if (second.kind === 'VALID') assert.equal(second.source.correctionId, 'corr-2');
});

test('跨纠错不冒挂：请求 corr-2 而库中无该纠错行 → NOT_FOUND，不借 corr-1 原件', () => {
  const withRow = evaluate({
    requested: { runId: 'run-1', correctionId: 'corr-2' },
    correctionRows: [correctionRow({ correction_id: 'corr-1' })],
  });
  assert.deepEqual(withRow, { kind: 'UNAVAILABLE', reason: 'correction.row' });
  const withoutRow = evaluate({
    requested: { runId: 'run-1', correctionId: 'corr-2' },
    correctionRows: [],
  });
  assert.deepEqual(withoutRow, { kind: 'NOT_FOUND', reason: 'correction.missing' });
});

test('NOT_FOUND：run 缺失/纠错行缺失/outbox 缺失', () => {
  assert.deepEqual(evaluate({ reads: readsOf({ runOf: () => undefined }) }), { kind: 'NOT_FOUND', reason: 'run.missing' });
  assert.deepEqual(evaluate({ correctionRows: [] }), { kind: 'NOT_FOUND', reason: 'correction.missing' });
  assert.deepEqual(evaluate({ outboxRows: [] }), { kind: 'NOT_FOUND', reason: 'outbox.missing' });
});

test('UNAVAILABLE：outbox 多行歧义/纠错行多行歧义，不猜胜利者', () => {
  const row = outboxRow(payloadOf());
  assert.deepEqual(evaluate({ outboxRows: [row, { ...row, message_id: 'msg-2' }] }),
    { kind: 'UNAVAILABLE', reason: 'outbox.ambiguous' });
  assert.deepEqual(evaluate({ correctionRows: [correctionRow(), correctionRow({ note: 'n2' })] }),
    { kind: 'UNAVAILABLE', reason: 'correction.ambiguous' });
});

test('UNAVAILABLE：坏行（键不一致/缺列）与损坏 payload 不判定', () => {
  assert.deepEqual(evaluate({ correctionRows: [correctionRow({ correction_id: 'corr-x' })] }),
    { kind: 'UNAVAILABLE', reason: 'correction.row' });
  assert.deepEqual(evaluate({ correctionRows: [{ correction_id: 'corr-1', run_id: 'run-1' }] }),
    { kind: 'UNAVAILABLE', reason: 'correction.row' });
  assert.deepEqual(evaluate({ outboxRows: [outboxRow(payloadOf(), { event_id: 'revision:run-1:correction:corr-9' })] }),
    { kind: 'UNAVAILABLE', reason: 'outbox.row' });
  assert.deepEqual(evaluate({ outboxRows: [outboxRow(payloadOf(), { kind: 'run.failed' })] }),
    { kind: 'UNAVAILABLE', reason: 'outbox.row' });
  assert.deepEqual(evaluate({ outboxRows: [outboxRow('{not-json')] }),
    { kind: 'UNAVAILABLE', reason: 'outbox.payload' });
  assert.deepEqual(evaluate({ outboxRows: [outboxRow(payloadOf(), { payload: 5 })] }),
    { kind: 'UNAVAILABLE', reason: 'outbox.payload' });
});

test('UNAVAILABLE：纠错登记时间非规范 ISO/缺失 → 坏行不判定，不外传时间值', () => {
  assert.deepEqual(evaluate({ correctionRows: [correctionRow({ created_at: '2026-12-23 03:00:00.000Z' })] }),
    { kind: 'UNAVAILABLE', reason: 'correction.row' });
  assert.deepEqual(evaluate({ correctionRows: [correctionRow({ created_at: 'not-a-date' })] }),
    { kind: 'UNAVAILABLE', reason: 'correction.row' });
  assert.deepEqual(evaluate({ correctionRows: [correctionRow({ created_at: undefined })] }),
    { kind: 'UNAVAILABLE', reason: 'correction.row' });
});

test('INVALID：真实解析拒收（与入队断言同契约）——顶层多余键', () => {
  const stray: unknown = { ...payloadOf(), stray: 1 };
  const verdict = evaluate({ outboxRows: [outboxRow(stray)] });
  assert.deepEqual(verdict, { kind: 'INVALID', reason: 'payload' });
});

test('INVALID：真实解析拒收——kind/eventId/runId/插件/inputDigest 错形统一落 payload', () => {
  // 这些错形在真实 parseKnowledgeCaseEvent（kc:302 入队同一封闭契约）即 undefined：
  // kind 非 correction 违反 payload:117、eventId 违反 :119、runId 违反 evidence.runId 绑定 :90、
  // 插件违反 scopeProfile 清单绑定 :129-131、inputDigest 违反 :120 → 统一 INVALID 'payload'。
  assert.deepEqual(evaluate({ outboxRows: [outboxRow({ ...payloadOf(), kind: 'run.failed' })] }),
    { kind: 'INVALID', reason: 'payload' });
  assert.deepEqual(evaluate({ outboxRows: [outboxRow({ ...payloadOf(), eventId: 'revision:run-1:correction:other' })] }),
    { kind: 'INVALID', reason: 'payload' });
  assert.deepEqual(evaluate({ outboxRows: [outboxRow({ ...payloadOf(), runId: 'run-9' })] }),
    { kind: 'INVALID', reason: 'payload' });
  assert.deepEqual(evaluate({ outboxRows: [outboxRow({ ...payloadOf(), pluginId: 'plugin-9' })] }),
    { kind: 'INVALID', reason: 'payload' });
  assert.deepEqual(evaluate({ outboxRows: [outboxRow({ ...payloadOf(), inputDigest: 'd'.repeat(64) })] }),
    { kind: 'INVALID', reason: 'payload' });
});

test('INVALID：真实解析放行、读者逐项核对——project 与真实 Run 绑定不符', () => {
  // 顶层 projectId 在封闭契约内改写不被解析拒（不绑 evidence），读者按真实绑定逐项核对分流。
  assert.deepEqual(evaluate({ outboxRows: [outboxRow(payloadOf({ event: { projectId: 'p9' } }))] }),
    { kind: 'INVALID', reason: 'project' });
});

test('INVALID：无临床语义段（v1 旧形状）不给证据', () => {
  const legacy: unknown = { ...payloadOf(), payloadVersion: undefined, semantics: undefined };
  assert.deepEqual(evaluate({ outboxRows: [outboxRow(legacy)] }),
    { kind: 'INVALID', reason: 'clinical' });
});

test('INVALID：双键缺一（soleDigest 时代仅 digest 无 artifactRef）不给证据', () => {
  const legacy: unknown = {
    ...payloadOf(),
    semantics: {
      note: CLINICAL.reasonCode,
      clinical: CLINICAL,
      evidence: { runId: 'run-1', correctionId: 'corr-1', artifactDigest: EV.artifactDigest, inputDigest: DIGEST_INPUT },
    },
  };
  const verdict = evaluate({ outboxRows: [outboxRow(legacy)] });
  assert.deepEqual(verdict, { kind: 'INVALID', reason: 'artifact' });
});

test('INVALID：非 64hex 双键——artifactRef 错形被真实解析拒收、digest 错形由读者拒收', () => {
  assert.deepEqual(evaluate({ outboxRows: [outboxRow(payloadOf({ evidence: { artifactRef: 'nothex' } }))] }),
    { kind: 'INVALID', reason: 'payload' });
  assert.deepEqual(evaluate({
    outboxRows: [outboxRow(payloadOf({ event: { artifactDigest: 'Z'.repeat(64) }, evidence: { artifactDigest: 'Z'.repeat(64) } }))],
  }), { kind: 'INVALID', reason: 'artifact' });
});

test('INVALID：同 sha 异物 —— 双键指纹对异物必不符，工件集中无对应物即拒', () => {
  const verdict = evaluate({ reads: readsOf({ artifactsOf: () => [FILE_TWIN] }) });
  assert.deepEqual(verdict, { kind: 'INVALID', reason: 'artifact' });
});

test('INVALID：工件集为空时不合成、不回退 soleDigest', () => {
  const verdict = evaluate({ reads: readsOf({ artifactsOf: () => [] }) });
  assert.deepEqual(verdict, { kind: 'INVALID', reason: 'artifact' });
});

test('INVALID：同 sha 双胞胎并存时指纹仍唯一锁定原物', () => {
  const verdict = evaluate({ reads: readsOf({ artifactsOf: () => [FILE_TWIN, FILE] }) });
  assert.equal(verdict.kind, 'VALID');
  if (verdict.kind === 'VALID') assert.equal(verdict.source.artifactDigest, EV.artifactDigest);
});

test('INVALID：租户域交叉核对——真实 Run 域不全或 org/region/project 与受信 scope 不符', () => {
  const noRegion = { ...RUN, knowledge: { ...RUN.knowledge, region: undefined } } as unknown as RunRecord;
  assert.deepEqual(evaluate({ reads: readsOf({ runOf: () => noRegion }) }), { kind: 'INVALID', reason: 'binding' });
  assert.deepEqual(evaluate({ scope: { ...SCOPE, orgId: 'o2' } }), { kind: 'INVALID', reason: 'scope' });
  assert.deepEqual(evaluate({ scope: { ...SCOPE, regionId: 'r2' } }), { kind: 'INVALID', reason: 'scope' });
  assert.deepEqual(evaluate({ scope: { ...SCOPE, projectId: 'p9' } }), { kind: 'INVALID', reason: 'scope' });
});

test('INVALID：项目与 inputDigest 无来源时不猜', () => {
  const noProject = { ...RUN, knowledge: { ...RUN.knowledge, projectId: undefined } } as unknown as RunRecord;
  assert.deepEqual(evaluate({ reads: readsOf({ runOf: () => noProject }) }), { kind: 'INVALID', reason: 'project' });
  const noDigest = { ...RUN, inputDigest: undefined } as unknown as RunRecord;
  assert.deepEqual(evaluate({ reads: readsOf({ runOf: () => noDigest }) }), { kind: 'INVALID', reason: 'inputDigest' });
});

test('VALID 证据不含备注正文：序列化结果绝不出现 run_corrections.note 原文', () => {
  const verdict = evaluate();
  assert.equal(verdict.kind, 'VALID');
  if (verdict.kind !== 'VALID') return;
  assert.equal(JSON.stringify(verdict.source).includes('肿瘤直径'), false);
  assert.equal(JSON.stringify(verdict.source).includes('sealedPath'), false);
});

test('未知异常原样上抛：reads 抛非受控错误时不转 verdict', () => {
  const boom = () => {
    throw new Error('storage down');
  };
  assert.throws(() => evaluate({ reads: readsOf({ runOf: boom }) }), /storage down/);
});

test('真实入口 lookup：同连接缺租户上下文 → UNAVAILABLE tenant.context，零业务读', () => {
  backend.correctionRows = [correctionRow()];
  backend.outboxRows = [outboxRow(payloadOf())];
  const before = backend.sql.length;
  const verdict = store.transaction(() => lookupCorrectionActivationSource(
    connection, SCOPE, { runId: 'run-1', correctionId: 'corr-1' }, readsOf(),
  )) as CorrectionActivationSourceVerdict;
  assert.deepEqual(verdict, { kind: 'UNAVAILABLE', reason: 'tenant.context' });
  const sqls = backend.sql.slice(before);
  assert.equal(sqls.some((s) => s.includes('FROM run_corrections') || s.includes('FROM knowledge_capture_outbox')), false);
  assert.deepEqual(readOrgId(), { org_id: null });
});

test('真实入口 lookup：app.org_id 空串按缺上下文 → UNAVAILABLE tenant.context', () => {
  backend.correctionRows = [correctionRow()];
  backend.outboxRows = [outboxRow(payloadOf())];
  const verdict = store.transaction(() => {
    setOrgId('');
    return lookupCorrectionActivationSource(connection, SCOPE, { runId: 'run-1', correctionId: 'corr-1' }, readsOf());
  }) as CorrectionActivationSourceVerdict;
  assert.deepEqual(verdict, { kind: 'UNAVAILABLE', reason: 'tenant.context' });
  assert.deepEqual(readOrgId(), { org_id: null });
});

test('真实入口 lookup：异租户 → INVALID scope、零业务读且不触 reads；scope 自报异租户同拒', () => {
  backend.correctionRows = [correctionRow()];
  backend.outboxRows = [outboxRow(payloadOf())];
  let readsTouched = 0;
  const reads: CorrectionActivationSourceReads = {
    runOf: () => { readsTouched += 1; return RUN; },
    artifactsOf: () => { readsTouched += 1; return [FILE]; },
    projectOf: () => { readsTouched += 1; return 'p1'; },
  };
  const before = backend.sql.length;
  const wrong = runInTenant('other-tenant', () => lookupCorrectionActivationSource(
    connection, SCOPE, { runId: 'run-1', correctionId: 'corr-1' }, reads,
  )) as CorrectionActivationSourceVerdict;
  assert.deepEqual(wrong, { kind: 'INVALID', reason: 'scope' });
  assert.equal(readsTouched, 0);
  const sqls = backend.sql.slice(before);
  assert.equal(sqls.some((s) => s.includes('FROM run_corrections') || s.includes('FROM knowledge_capture_outbox')), false);
  // scope 是调用方自报：会话租户 tenant-1 下把 scope.tenantId 改报成 other-tenant 同样 INVALID。
  const forged = lookupInTx([correctionRow()], [outboxRow(payloadOf())], { ...SCOPE, tenantId: 'other-tenant' },
    { runId: 'run-1', correctionId: 'corr-1' }) as CorrectionActivationSourceVerdict;
  assert.deepEqual(forged, { kind: 'INVALID', reason: 'scope' });
});

test('真实入口 lookup：异租户拒绝后租户上下文恢复，同租户再查仍 VALID', () => {
  backend.correctionRows = [correctionRow()];
  backend.outboxRows = [outboxRow(payloadOf())];
  assert.deepEqual(runInTenant('other-tenant', () => lookupCorrectionActivationSource(
    connection, SCOPE, { runId: 'run-1', correctionId: 'corr-1' }, readsOf(),
  )) as CorrectionActivationSourceVerdict, { kind: 'INVALID', reason: 'scope' });
  assert.deepEqual(readOrgId(), { org_id: null });
  const ok = lookupInTx([correctionRow()], [outboxRow(payloadOf())], SCOPE, { runId: 'run-1', correctionId: 'corr-1' }) as CorrectionActivationSourceVerdict;
  assert.equal(ok.kind, 'VALID');
  assert.deepEqual(readOrgId(), { org_id: null });
});

test('INVALID：纠错登记时间晚于入队时间（倒序）不伪绿，沿用既有原因 correction.row；同刻合法', () => {
  assert.deepEqual(evaluate({ correctionRows: [correctionRow({ created_at: '2026-12-23T03:00:02.000Z' })] }),
    { kind: 'INVALID', reason: 'correction.row' });
  assert.equal(evaluate({ correctionRows: [correctionRow({ created_at: '2026-12-23T03:00:01.000Z' })] }).kind, 'VALID');
});

test('UNAVAILABLE：outbox created_at 缺失/非严格规范 ISO → 坏行不判定，不外传时间值', () => {
  const bad = [
    outboxRow(payloadOf(), { created_at: '2026-12-23 03:00:01.000Z' }),
    outboxRow(payloadOf(), { created_at: 'not-a-date' }),
    outboxRow(payloadOf(), { created_at: undefined }),
    outboxRow(payloadOf(), { created_at: 12345 }),
  ];
  for (const row of bad) {
    assert.deepEqual(evaluate({ outboxRows: [row] }), { kind: 'UNAVAILABLE', reason: 'outbox.row' });
  }
});
