/** ENT-05：连接器契约登记与写入台账落到 PG（测试用 PG 临时库夹具，不依赖外部环境）。
 *  覆盖：非法声明被拒、入队记 QUEUED、外部回执才确认、人工对账、路由登记/查询。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { PlatformError } from '../src/registry.js';
import { RunRepository } from '../src/runs.js';
import type { AppRecord, PlatformStorePort, RunRecord } from '../src/store.js';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';
import type { ConnectorDescriptor } from '../src/integration/connector-contract.js';
import { createPgConnectorStore } from '../src/integration/connector-store.js';
import { createPgWriteLedger } from '../src/integration/pg-write-ledger.js';
import { draft } from './helpers.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

/** 内存库：表结构照抄 ENT-05 追加到 pg/control-schema.sql 的两张表。 */
const memory = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  db.exec(`
    CREATE TABLE integration_connectors(
      connector_id TEXT PRIMARY KEY, direction TEXT NOT NULL, purpose TEXT NOT NULL,
      data_boundary TEXT NOT NULL, idempotency_key TEXT NOT NULL, external_confirmation TEXT NOT NULL,
      compensation TEXT, kind TEXT, approved_targets TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL, registered_at TEXT NOT NULL
    );
    CREATE TABLE integration_write_ledger(
      idempotency_key TEXT PRIMARY KEY, connector_id TEXT NOT NULL, target TEXT NOT NULL,
      scope TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('QUEUED','CONFIRMED','RECONCILED')),
      external_receipt_id TEXT, reconciled_by TEXT, reconciled_note TEXT, updated_at TEXT NOT NULL
    );
  `);
  return db;
};

const connector = (patch: Partial<ConnectorDescriptor> = {}): ConnectorDescriptor => ({
  id: 'connector.siem-export',
  kind: 'siem',
  direction: 'outbound',
  purpose: '把审计事件推送至运维 SIEM',
  dataBoundary: '仅审计元数据，不含报告原文',
  idempotencyKey: 'audit-event-id',
  schemaVersion: 1,
  externalConfirmation: 'receipt',
  compensation: '对端按幂等键去重，误推事件由运维撤回',
  approvedTargets: ['siem.ops.internal'],
  clinicalWriteApproved: false,
  ...patch,
});

/** 创建入口只需 app.draft.descriptor 与 plan.planDigest；其余字段由 store 提供。 */
const appRecord = (): AppRecord => ({
  appId: 'listing',
  appVersion: '1.0.0',
  releaseDigest: 'a'.repeat(64),
  state: 'ACTIVE',
  createdAt: '2026-01-01T00:00:00.000Z',
  draft: draft(),
  plan: { planDigest: 'p'.repeat(64) },
} as unknown as AppRecord);

/** 只实现 create 落库序列用到的端口，其余方法不会被调用。 */
const stubStore = (): PlatformStorePort => ({
  transaction: <T>(action: () => T): T => action(),
  activeRunForWork: () => undefined,
  activeRunForDirectory: () => undefined,
  runInsert: () => undefined,
  inputInsert: () => undefined,
  outboxEnqueue: () => undefined,
  audit: () => undefined,
} as unknown as PlatformStorePort);

test('非法连接声明在登记边界被拒，且零写入', (t) => {
  const db = memory(t);
  const store = createPgConnectorStore(db);
  assert.throws(
    () => store.register(connector({ purpose: '' })),
    (error: unknown) => error instanceof PlatformError && error.code === 'INTEGRATION_CONNECTOR_INVALID',
  );
  // 出站连接没有幂等键同样拒绝。
  assert.throws(
    () => store.register(connector({ idempotencyKey: '' })),
    (error: unknown) => error instanceof PlatformError && error.code === 'INTEGRATION_CONNECTOR_INVALID',
  );
  assert.deepEqual(store.list(), []);
  closeFixtureDb(db);
});

test('Run 入队后记 QUEUED，入队本身不是外部成功', (t) => {
  const db = memory(t);
  const ledger = createPgWriteLedger(db);
  const repository = new RunRepository(stubStore());
  repository.onRunQueued = (record) =>
    ledger.recordQueued(record.runId, 'connector.siem-export', 'siem.ops.internal');
  const run = repository.create(appRecord(), {}, 'tester');
  assert.deepEqual(ledger.state(run.runId), { status: 'QUEUED', externallyConfirmed: false, receipts: 0 });
  // 未注入端口时保持默认 no-op，既有创建路径不受影响。
  const plain = new RunRepository(stubStore()).create(appRecord(), {}, 'tester');
  assert.notEqual(plain.runId, run.runId);
  closeFixtureDb(db);
});

test('外部回执把 QUEUED 推进为 CONFIRMED，重复回执幂等', (t) => {
  const db = memory(t);
  const ledger = createPgWriteLedger(db);
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal');
  assert.deepEqual(ledger.state('evt-1'), { status: 'QUEUED', externallyConfirmed: false, receipts: 0 });
  ledger.recordExternalReceipt('evt-1', 'receipt-1');
  ledger.recordExternalReceipt('evt-1', 'receipt-1');
  assert.deepEqual(ledger.state('evt-1'), { status: 'CONFIRMED', externallyConfirmed: true, receipts: 1 });
  // 未知键不允许凭空确认。
  assert.throws(
    () => ledger.recordExternalReceipt('ghost', 'receipt-x'),
    (error: unknown) => error instanceof PlatformError && error.code === 'INTEGRATION_WRITE_UNKNOWN',
  );
  closeFixtureDb(db);
});

test('人工对账推进为 RECONCILED，且不允许对未知键对账', (t) => {
  const db = memory(t);
  const ledger = createPgWriteLedger(db);
  ledger.recordQueued('evt-1', 'connector.siem-export', 'siem.ops.internal');
  ledger.recordManualReconciliation('evt-1', 'ops-audit', '对端确认已入库');
  assert.deepEqual(ledger.state('evt-1'), { status: 'RECONCILED', externallyConfirmed: true, receipts: 0 });
  assert.throws(
    () => ledger.recordManualReconciliation('ghost', 'ops-audit', '无入队记录'),
    (error: unknown) => error instanceof PlatformError && error.code === 'INTEGRATION_WRITE_UNKNOWN',
  );
  closeFixtureDb(db);
});

test('POST /api/integration/connectors 登记，GET 查询返回登记行', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-ent05-'));
  const db = memory(t);
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  const operator: Principal = { actorId: 'dev:ent05-operator', kind: 'operator' };
  const api: RunningWorkbenchApi = await startWorkbenchServer({
    service,
    authenticate: (_req: IncomingMessage) => operator,
    connectors: createPgConnectorStore(db),
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${api.url}${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
  };
  try {
    const posted = await call('POST', '/api/integration/connectors', connector());
    assert.equal(posted.status, 200);
    assert.equal((posted.body?.connector as Record<string, unknown>).connectorId, 'connector.siem-export');
    const listed = await call('GET', '/api/integration/connectors');
    assert.equal(listed.status, 200);
    assert.equal(listed.body?.total, 1);
    const invalid = await call('POST', '/api/integration/connectors', connector({ direction: 'outbound', externalConfirmation: 'none' }));
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body?.code, 'INTEGRATION_CONNECTOR_INVALID');
  } finally {
    await api.close();
    service.close();
    closeFixtureDb(db);
    await rm(root, { recursive: true, force: true });
  }
});

test('台账落 kind 与获准目标：登记后 get/list 读回逐字段相等，无 kind 行读回 undefined 与空清单', (t) => {
  const db = memory(t);
  const store = createPgConnectorStore(db);
  const registered = store.register(connector());
  assert.equal(registered.kind, 'siem');
  assert.deepEqual(registered.approvedTargets, ['siem.ops.internal']);
  assert.deepEqual(store.get('connector.siem-export'), registered);
  assert.deepEqual(store.list(), [registered]);
  // 直接落一行无 kind 的记录（旧行/外部写入形态）：读回 kind undefined、获准目标空清单。
  db.prepare(
    'INSERT INTO integration_connectors(connector_id, direction, purpose, data_boundary,'
    + ' idempotency_key, external_confirmation, compensation, kind, approved_targets, status, registered_at)'
    + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'connector.legacy', 'inbound', '对端拉取目录', '仅目录元数据', 'dir-key', 'none', null,
    null, '[]', 'REGISTERED', '2026-01-01T00:00:00.000Z',
  );
  const legacy = store.get('connector.legacy');
  assert.equal(legacy?.kind, undefined);
  assert.deepEqual(legacy?.approvedTargets, []);
  // 脏数据（approved_targets 非法 JSON）不炸查询面，回落空清单。
  db.prepare(
    "UPDATE integration_connectors SET approved_targets = 'not-json' WHERE connector_id = 'connector.legacy'",
  ).run();
  assert.deepEqual(store.get('connector.legacy')?.approvedTargets, []);
  closeFixtureDb(db);
});

test('设置入队钩子后，服务创建 Run 会收到该 Run 记录', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-ent05-hook-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  const operator: Principal = { actorId: 'dev:ent05-hook', kind: 'operator' };
  try {
    service.registerApp(draft(), operator);
    const queued: RunRecord[] = [];
    service.setRunQueuedHook((record) => queued.push(record));
    const run = service.createRun('listing', '1.0.0', {}, operator);
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.runId, run.runId);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('未设置入队钩子时，服务创建 Run 不抛错', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-ent05-nohook-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  const operator: Principal = { actorId: 'dev:ent05-nohook', kind: 'operator' };
  try {
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    assert.ok(run.runId.length > 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
