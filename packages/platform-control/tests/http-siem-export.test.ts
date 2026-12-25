/** SIEM 出口路由测试（ENT-05）：真 HTTP 服务 + 连接器台账装配。
 *  覆盖：登记 siem 连接器后经路由把审计行送进文件出口、缺 audit.read 的主体回 403、
 *  limit 越界回 400、连接器台账未装配回 503。全部合成数据与临时目录，不做任何真实对外推送。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { PlatformStore } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import type { ConnectorDescriptor } from '../src/integration/connector-contract.js';
import type { ConnectorRegistration, ConnectorStore } from '../src/integration/connector-store.js';
import { applyIntegrationConnectorSchema, createPgConnectorStore } from '../src/integration/connector-store.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const operator: Principal = { actorId: 'dev:siem-export-route', kind: 'operator' };
/** pilot 角色没有 audit.read，也没有 work.edit：导出应在 auditExport 的鉴权处回 403。 */
const pilot: Principal = { actorId: 'dev:siem-export-pilot', kind: 'operator', role: 'pilot' };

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

/** 声明目录支撑的台账：登记仍复用 PG 台账的合同校验，但 get 返回完整声明。
 *  SIEM 出口按声明裁决 kind 与获准目标；integration_connectors 的列面目前不落
 *  kind/approved_targets，所以出口的部署形态是声明目录（与 ConnectorStore 同形）。 */
const descriptorBackedStore = (db: PgConnection): ConnectorStore => {
  const pg = createPgConnectorStore(db);
  const descriptors = new Map<string, ConnectorDescriptor>();
  return {
    register: (descriptor) => {
      descriptors.set(descriptor.id, descriptor);
      return pg.register(descriptor);
    },
    get: (connectorId) => descriptors.get(connectorId) as unknown as ConnectorRegistration | undefined,
    list: () => pg.list(),
  };
};

interface Ctx {
  root: string;
  db: PgConnection;
  service: PlatformControlService;
  api: RunningWorkbenchApi;
  store: PlatformStore;
  target: string;
}

const setup = async (t: TestContext, principal: Principal): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-siem-export-route-'));
  const db = openFixtureDb(t);
  applyIntegrationConnectorSchema(db);
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  const target = `file:${join(root, 'siem-audit.ndjson')}`;
  const api = await startWorkbenchServer({
    service,
    authenticate: (_req: IncomingMessage) => principal,
    connectors: descriptorBackedStore(db),
  });
  const store = (service as unknown as { store: PlatformStore }).store;
  return { root, db, service, api, store, target };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  await ctx.api.close();
  ctx.service.close();
  closeFixtureDb(ctx.db);
  await rm(ctx.root, { recursive: true, force: true });
};

const call = async (api: RunningWorkbenchApi, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
};

test('登记 siem 连接器后经路由导出：回 200，delivered 等于审计行数，文件恰有对应行', async (t) => {
  const ctx = await setup(t, operator);
  try {
    ctx.store.audit('actor:siem-route', 'SYNTH_ACTION_A', 'work-siem-1', { note: 'synthetic a' });
    ctx.store.audit('actor:siem-route', 'SYNTH_ACTION_B', 'work-siem-2', { note: 'synthetic b' });
    const registered = await call(ctx.api, 'POST', '/api/integration/connectors', connector({ approvedTargets: [ctx.target] }));
    assert.equal(registered.status, 200);
    const exported = await call(ctx.api, 'POST', '/api/integration/siem/export', {
      connectorId: 'connector.siem-export',
      target: ctx.target,
    });
    assert.equal(exported.status, 200);
    assert.equal(exported.body?.connectorId, 'connector.siem-export');
    assert.equal(exported.body?.delivered, 2);
    assert.equal(exported.body?.skipped, 0);
    assert.equal(exported.body?.throttled, false);
    assert.equal(exported.body?.lastSequence, 2);
    const text = await readFile(join(ctx.root, 'siem-audit.ndjson'), 'utf8');
    const rows = text.split('\n').filter((row) => row !== '');
    assert.equal(rows.length, 2);
    const first = JSON.parse(rows[0] ?? '') as { event: Record<string, unknown>; idempotencyKey: string };
    assert.equal(first.event.action, 'SYNTH_ACTION_A');
    assert.equal(first.event.actor, 'actor:siem-route');
    assert.equal(first.idempotencyKey, 'audit-event-id:1');
    // 导出行的驼峰字段进信封时落成白名单拼写。
    assert.ok(typeof first.event.created_at === 'string');
    // after 游标续传（C-31：翻页必须回传上一页 headDigest，服务端校验后作链初值）：
    // 从最后序列之后只剩 0 行，delivered 0。
    const resumed = await call(ctx.api, 'POST', '/api/integration/siem/export', {
      connectorId: 'connector.siem-export',
      target: ctx.target,
      after: 2,
      headDigest: exported.body?.headDigest,
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.body?.delivered, 0);
  } finally {
    await teardown(ctx);
  }
});

test('没有 audit.read 权限的主体回 403', async (t) => {
  const ctx = await setup(t, pilot);
  try {
    const exported = await call(ctx.api, 'POST', '/api/integration/siem/export', {
      connectorId: 'connector.siem-export',
      target: ctx.target,
    });
    assert.equal(exported.status, 403);
    assert.equal(exported.body?.code, 'PLATFORM_AUTHORIZATION_DENIED');
  } finally {
    await teardown(ctx);
  }
});

test('limit 越界回 400（INTEGRATION_SINK_INPUT_INVALID）', async (t) => {
  const ctx = await setup(t, operator);
  try {
    for (const limit of [0, 5001]) {
      const exported = await call(ctx.api, 'POST', '/api/integration/siem/export', {
        connectorId: 'connector.siem-export',
        target: ctx.target,
        limit,
      });
      assert.equal(exported.status, 400);
      assert.equal(exported.body?.code, 'INTEGRATION_SINK_INPUT_INVALID');
    }
  } finally {
    await teardown(ctx);
  }
});

test('连接器台账未装配回 503（INTEGRATION_CONNECTOR_STORE_UNAVAILABLE）', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-siem-export-nostore-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  try {
    const api = await startWorkbenchServer({ service, authenticate: () => operator });
    try {
      const exported = await call(api, 'POST', '/api/integration/siem/export', {
        connectorId: 'connector.siem-export',
        target: 'siem.ops.internal',
      });
      assert.equal(exported.status, 503);
      assert.equal(exported.body?.code, 'INTEGRATION_CONNECTOR_STORE_UNAVAILABLE');
    } finally {
      await api.close();
    }
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
