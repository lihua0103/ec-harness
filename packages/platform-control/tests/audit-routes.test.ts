/** 审计路由用例：真实临时库（PlatformStore + 同路径连接）加端口适配，覆盖四条路由的成功路径、
 *  路径匹配、分页缺省与上限、鉴权、按动作类型检索与审计链完整性口径（与 audit-integrity.test.ts
 *  一致：链头 sha256(prev + canonicalJson(entry))，首链头 64 个 0）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutonomyAuditEvent } from '@ec-clinical/platform-runtime';
import { PlatformStore } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import type { AutonomyAuditRow } from '../src/autonomy-audit-store.js';
import { autonomyAuditCompletenessOf, autonomyAuditRecordOf } from '../src/autonomy/audit-recorder.js';
import { auditChainHead } from '../src/autonomy/audit-integrity.js';
import { readAuditIntegrity } from '../src/autonomy/audit-integrity-checkpoint.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  handleAuditRequest,
  matchAuditRoute,
  type AuditListQuery,
  type AuditRouteDeps,
  type AuditRouteRequest,
  type AuditRouteResult,
  type AutonomyAuditFilterQuery,
} from '../src/autonomy/audit-routes.js';

const operator: Principal = { actorId: 'session:audit-routes', kind: 'operator' };
/** 带组织归属的主体：自治审计检索按它过滤租户。 */
const tenantOperator: Principal = { ...operator, orgId: 'tenant-a' };
const GENESIS = '0'.repeat(64);

/** 一条完整四要素的自治审计事件。 */
const baseEvent: AutonomyAuditEvent = {
  type: 'AUTO_RELEASE',
  tenantId: 'tenant-a',
  actor: 'runtime-agent-1',
  assertionDigest: 'digest-1',
  role: 'physician',
  basis: ['POLICY_RULE_MATCHED'],
  level: 'A2',
  action: 'vital.signs.log',
  object: { kind: 'run', id: 'run-1', version: '1' },
  epoch: 1,
  outcome: 'ALLOWED',
  evidenceRefs: ['run:run-1/evidence.json'],
  traceId: 'trace-1',
  at: '2026-12-10T00:00:00.000Z',
};

const event = (overrides: Partial<AutonomyAuditEvent> = {}): AutonomyAuditEvent => ({ ...baseEvent, ...overrides });

/** 临库里取全部自治审计行，按过滤条件合并多类型后倒序；只走 store 的读口。 */
const autonomyRows = (store: PlatformStore, filter: AutonomyAuditFilterQuery & { tenantId?: string }): AutonomyAuditRow[] => {
  const types = filter.eventTypes !== undefined && filter.eventTypes.length > 0 ? filter.eventTypes : [undefined];
  const bySequence = new Map<number, AutonomyAuditRow>();
  for (const eventType of types) {
    const rows = store.autonomyAuditList({
      eventType,
      tenantId: filter.tenantId,
      actor: filter.actor,
      action: filter.action,
      traceId: filter.traceId,
      from: filter.from,
      to: filter.to,
      limit: 10_000,
    });
    for (const row of rows) bySequence.set(row.sequence, row);
  }
  return [...bySequence.values()].sort((left, right) => right.sequence - left.sequence);
};

/** 端口适配：操作审计用 store.auditList 取全量后过滤分页；完整性用 readAuditIntegrity（锚点未确认）。 */
const auditDeps = (
  store: PlatformStore,
  db: PgConnection,
  authorize: AuditRouteDeps['authorize'] = () => undefined,
): AuditRouteDeps => ({
  authorize,
  auditList: (query) => {
    const rows = store.auditList(0, 10_000).items.filter(
      (row) => (query.action === undefined || row.action === query.action)
        && (query.target === undefined || row.target === query.target),
    );
    return { items: rows.slice(query.offset, query.offset + query.limit), total: rows.length };
  },
  integrity: () => readAuditIntegrity(db, { anchorConfirmed: false, now: () => '2026-12-10T00:00:00.000Z' }),
  autonomyQuery: (query) => {
    const rows = autonomyRows(store, query);
    return { items: rows.slice(query.offset, query.offset + query.limit), total: rows.length };
  },
  completeness: (query) => autonomyAuditCompletenessOf(autonomyRows(store, query)),
});

/** 临时库 + 端口；用例结束关闭连接并删目录。 */
const fixture = (t: import('node:test').TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'ctrl-audit-routes-'));
  const path = join(dir, 'control.sqlite');
  const store = new PlatformStore(path);
  const db = store.db;
  t.after(() => {
    
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, db, deps: auditDeps(store, db) };
};

const requestOf = (path: string, principal: Principal = operator): AuditRouteRequest => {
  const url = new URL(`http://127.0.0.1${path}`);
  return {
    method: 'GET',
    segments: url.pathname.split('/').filter(Boolean),
    query: url.searchParams,
    readJsonBody: async () => undefined,
    principal,
  };
};

/** 调一次路由；未命中直接让用例失败，命中返回结果。 */
const call = async (deps: AuditRouteDeps, path: string, principal: Principal = operator): Promise<AuditRouteResult> => {
  const result = await handleAuditRequest(deps, requestOf(path, principal));
  if (result === null) throw new Error(`${path} 应命中审计路由`);
  return result;
};

const auditEntry = (action: string, target: string, details: unknown = { target }) => (store: PlatformStore): void => {
  store.audit('clinical.dm', action, target, details);
};

test('matchAuditRoute：方法与路径分段决定 op，非审计路径与多余尾段返回 null', () => {
  assert.deepEqual(matchAuditRoute('GET', ['api', 'audit']), { op: 'audit.list' });
  assert.deepEqual(matchAuditRoute('GET', ['api', 'audit', 'integrity']), { op: 'audit.integrity' });
  assert.deepEqual(matchAuditRoute('GET', ['api', 'audit', 'autonomy']), { op: 'audit.autonomy' });
  assert.deepEqual(matchAuditRoute('GET', ['api', 'audit', 'completeness']), { op: 'audit.completeness' });
  // 带不带 api 前缀都认；方法不符、路径形状不符一律不匹配。
  assert.deepEqual(matchAuditRoute('GET', ['audit', 'integrity']), { op: 'audit.integrity' });
  assert.equal(matchAuditRoute('POST', ['api', 'audit']), null);
  assert.equal(matchAuditRoute('GET', ['api', 'audit', 'unknown']), null);
  assert.equal(matchAuditRoute('GET', ['api', 'audit', 'integrity', 'extra']), null);
  assert.equal(matchAuditRoute('GET', ['api', 'audits']), null);
  assert.equal(matchAuditRoute('GET', ['api', 'training', 'projects']), null);
});

test('handleAuditRequest：非审计路径返回 null，不调端口', async (t) => {
  const { deps } = fixture(t);
  const result = await handleAuditRequest(deps, requestOf('/api/works'));
  assert.equal(result, null);
});

test('操作审计检索：按 action/target 过滤、倒序、视图只带六个字段', async (t) => {
  const { store, deps } = fixture(t);
  auditEntry('PROJECT_CREATED', 'project-1')(store);
  auditEntry('RUN_STARTED', 'run-1')(store);
  auditEntry('PROJECT_CREATED', 'project-2', { note: 'second' })(store);

  const all = await call(deps, '/api/audit');
  assert.equal(all.status, 200);
  const allBody = all.body as { items: Array<{ sequence: number }>; total: number };
  assert.equal(allBody.total, 3);
  assert.equal(allBody.items.length, 3);
  assert.equal(allBody.items[0].sequence > allBody.items[1].sequence, true, '按序号倒序');
  assert.deepEqual(Object.keys(allBody.items[0]).sort(), ['action', 'actor', 'createdAt', 'details', 'sequence', 'target']);

  const filtered = await call(deps, '/api/audit?action=PROJECT_CREATED');
  const filteredBody = filtered.body as { items: Array<{ action: string; target: string }>; total: number };
  assert.equal(filteredBody.total, 2);
  assert.deepEqual(filteredBody.items.map((item) => item.target), ['project-2', 'project-1']);
  assert.deepEqual(filteredBody.items.map((item) => item.action), ['PROJECT_CREATED', 'PROJECT_CREATED']);

  const byTarget = await call(deps, '/api/audit?target=run-1');
  assert.equal((byTarget.body as { total: number }).total, 1);
  const missing = await call(deps, '/api/audit?action=NO_SUCH_ACTION');
  assert.deepEqual(missing.body, { items: [], total: 0 });
});

test('审计链完整性：连续链 headDigest 与 auditChainHead 口径一致，锚点标未确认', async (t) => {
  const { store, deps } = fixture(t);

  const empty = await call(deps, '/api/audit/integrity');
  assert.deepEqual(empty.body, {
    continuous: true,
    entries: 0,
    headDigest: GENESIS,
    firstBrokenSequence: null,
    anchorConfirmed: false,
    verifiedThroughSequence: 0,
    asOf: '2026-12-10T00:00:00.000Z',
    pending: false,
  });

  auditEntry('PROJECT_CREATED', 'project-1')(store);
  auditEntry('RUN_STARTED', 'run-1')(store);
  auditEntry('PROJECT_CREATED', 'project-2')(store);

  const body = (await call(deps, '/api/audit/integrity')).body as {
    continuous: boolean;
    entries: number;
    headDigest: string;
    firstBrokenSequence: number | null;
    anchorConfirmed: boolean;
    verifiedThroughSequence: number;
    asOf: string | null;
    pending: boolean;
  };
  const ascending = store.auditList(0, 100).items.slice().reverse();
  assert.equal(body.entries, 3);
  assert.equal(body.headDigest, auditChainHead(ascending));
  assert.equal(body.continuous, true);
  assert.equal(body.firstBrokenSequence, null);
  assert.equal(body.anchorConfirmed, false);
  assert.equal(body.verifiedThroughSequence, 3);
  assert.equal(body.asOf, '2026-12-10T00:00:00.000Z');
  assert.equal(body.pending, false);
});

test('审计链完整性：pending=true 时 continuous 按 fail-closed 置 false，进度字段原样带出', async () => {
  const deps: AuditRouteDeps = {
    authorize: () => undefined,
    auditList: () => ({ items: [], total: 0 }),
    integrity: () => ({
      count: 2,
      headDigest: GENESIS,
      chainConsistent: true,
      breaks: [],
      gaps: [],
      anchor: 'UNCONFIRMED',
      verifiedThroughSequence: 2,
      asOf: '2026-12-10T00:00:00.000Z',
      pending: true,
    }),
    autonomyQuery: () => ({ items: [], total: 0 }),
    completeness: () => ({ total: 0, complete: 0, ratio: 0, corrupted: 0 }),
  };
  const result = await call(deps, '/api/audit/integrity');
  assert.deepEqual(result.body, {
    continuous: false,
    entries: 2,
    headDigest: GENESIS,
    firstBrokenSequence: null,
    anchorConfirmed: false,
    verifiedThroughSequence: 2,
    asOf: '2026-12-10T00:00:00.000Z',
    pending: true,
  });
});

test('自治审计检索：按 type 命中、逗号多类型、traceId 与时间区间过滤，且只读本租户', async (t) => {
  const { store, deps } = fixture(t);
  store.autonomyAuditAppend(autonomyAuditRecordOf(event()));
  store.autonomyAuditAppend(autonomyAuditRecordOf(event({
    type: 'AUTO_UPGRADE',
    traceId: 'trace-2',
    at: '2026-12-11T00:00:00.000Z',
  })));
  // 另一租户的事件不该出现在 tenant-a 主体的检索结果里。
  store.autonomyAuditAppend(autonomyAuditRecordOf(event({
    tenantId: 'tenant-b',
    traceId: 'trace-3',
    at: '2026-12-12T00:00:00.000Z',
  })));

  const all = await call(deps, '/api/audit/autonomy', tenantOperator);
  const allBody = all.body as { items: Array<{ eventType: string; sequence: number; tenantId: string }>; total: number };
  assert.equal(allBody.total, 2);
  assert.equal(allBody.items.length, 2);
  assert.equal(allBody.items[0].sequence > allBody.items[1].sequence, true, '按序号倒序');
  assert.deepEqual([...new Set(allBody.items.map((item) => item.tenantId))], ['tenant-a']);

  // 无组织归属的主体按 'default' 租户读，读不到 tenant-a 的事件。
  const defaultTenant = await call(deps, '/api/audit/autonomy');
  assert.deepEqual(defaultTenant.body, { items: [], total: 0 });

  const one = await call(deps, '/api/audit/autonomy?type=AUTO_RELEASE', tenantOperator);
  const oneBody = one.body as { items: Array<{ eventType: string }>; total: number };
  assert.equal(oneBody.total, 1);
  assert.deepEqual(oneBody.items.map((item) => item.eventType), ['AUTO_RELEASE']);

  const both = await call(deps, '/api/audit/autonomy?type=AUTO_RELEASE,AUTO_UPGRADE', tenantOperator);
  assert.equal((both.body as { total: number }).total, 2);

  // 重复的事件类型去重后仍是一次过滤，不改变命中。
  const deduped = await call(deps, '/api/audit/autonomy?type=AUTO_RELEASE,AUTO_RELEASE', tenantOperator);
  assert.equal((deduped.body as { total: number }).total, 1);

  const byTrace = await call(deps, '/api/audit/autonomy?traceId=trace-2', tenantOperator);
  assert.equal((byTrace.body as { total: number }).total, 1);
  const from = await call(deps, '/api/audit/autonomy?from=2026-12-11T00:00:00.000Z', tenantOperator);
  assert.equal((from.body as { total: number }).total, 1);
  const none = await call(deps, '/api/audit/autonomy?type=GLOBAL_STOP_TRIGGERED', tenantOperator);
  assert.deepEqual(none.body, { items: [], total: 0 });

  // 非法时间区间按查询非法拒绝。
  await assert.rejects(
    call(deps, '/api/audit/autonomy?from=not-a-time', tenantOperator),
    (error: unknown) => error instanceof PlatformError && error.code === 'AUTONOMY_AUDIT_QUERY_INVALID',
  );
  await assert.rejects(
    call(deps, '/api/audit/autonomy?to=2026-13-45', tenantOperator),
    (error: unknown) => error instanceof PlatformError && error.code === 'AUTONOMY_AUDIT_QUERY_INVALID',
  );
});

test('四要素齐全率：ratio 在 0–1，缺依据计入不齐全，零事件时 ratio 为 null', async (t) => {
  const { store, deps } = fixture(t);

  // C-13：齐全率按主体租户下推统计；行落在 tenant-a，读取用同租户主体。
  const empty = await call(deps, '/api/audit/completeness', tenantOperator);
  assert.deepEqual(empty.body, { total: 0, complete: 0, ratio: null, corrupted: 0 });

  store.autonomyAuditAppend(autonomyAuditRecordOf(event()));
  store.autonomyAuditAppend(autonomyAuditRecordOf(event({
    type: 'AUTO_UPGRADE',
    traceId: 'trace-2',
    outcome: '',
    at: '2026-12-11T00:00:00.000Z',
  })));

  const body = (await call(deps, '/api/audit/completeness', tenantOperator)).body as {
    total: number;
    complete: number;
    ratio: number | null;
    corrupted: number;
  };
  assert.equal(body.total, 2);
  assert.equal(body.complete, 1);
  assert.equal(body.ratio, 0.5);
  assert.equal(body.corrupted, 0);
  assert.equal(typeof body.ratio, 'number');
  assert.ok(body.ratio !== null && body.ratio >= 0 && body.ratio <= 1);

  const onlyRelease = await call(deps, '/api/audit/completeness?type=AUTO_RELEASE', tenantOperator);
  assert.deepEqual(onlyRelease.body, { total: 1, complete: 1, ratio: 1, corrupted: 0 });
});

test('分页：limit 缺省 50、超出按 200、offset 缺省 0；非法分页参数按 AUDIT_PAGE_INVALID 拒绝', async () => {
  const seen: AuditListQuery[] = [];
  const seenAutonomy: Array<{ limit: number; offset: number; tenantId: string }> = [];
  const deps: AuditRouteDeps = {
    authorize: () => undefined,
    auditList: (query) => {
      seen.push(query);
      return { items: [], total: 0 };
    },
    integrity: () => ({ count: 0, headDigest: GENESIS, chainConsistent: true, breaks: [], gaps: [], anchor: 'UNCONFIRMED' }),
    autonomyQuery: (query) => {
      seenAutonomy.push({ limit: query.limit, offset: query.offset, tenantId: query.tenantId });
      return { items: [], total: 0 };
    },
    completeness: () => ({ total: 2, complete: 1, ratio: 0.5, corrupted: 3 }),
  };

  const completeness = await call(deps, '/api/audit/completeness');
  assert.deepEqual(completeness.body, { total: 2, complete: 1, ratio: 0.5, corrupted: 3 });

  await call(deps, '/api/audit');
  assert.deepEqual([seen[0].limit, seen[0].offset], [50, 0]);
  await call(deps, '/api/audit?limit=500&offset=7');
  assert.deepEqual([seen[1].limit, seen[1].offset], [200, 7]);
  await call(deps, '/api/audit/autonomy');
  assert.deepEqual(seenAutonomy[0], { limit: 50, offset: 0, tenantId: 'default' });

  await assert.rejects(
    call(deps, '/api/audit?limit=0'),
    (error: unknown) => error instanceof PlatformError && error.code === 'AUDIT_PAGE_INVALID',
  );
  await assert.rejects(
    call(deps, '/api/audit?offset=-1'),
    (error: unknown) => error instanceof PlatformError && error.code === 'AUDIT_PAGE_INVALID',
  );
});

test('未授权被拒：四个 op 都要求 audit.read，拒绝错误原样抛出；租户检索把租户交给策略比对', async (t) => {
  const { store, db } = fixture(t);
  const deps = auditDeps(store, db, () => {
    throw new PlatformError('PLATFORM_AUTHORIZATION_DENIED');
  });
  for (const path of ['/api/audit', '/api/audit/integrity', '/api/audit/autonomy', '/api/audit/completeness']) {
    await assert.rejects(
      call(deps, path),
      (error: unknown) => error instanceof PlatformError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
      `${path} 未授权必须被拒`,
    );
  }

  // 自治审计检索把租户作为 resource 传给鉴权；其余 op 不传。
  const seen: Array<{ action: string; resource: unknown }> = [];
  const recording: AuditRouteDeps = {
    ...auditDeps(store, db),
    authorize: (_principal, action, resource) => { seen.push({ action, resource }); },
  };
  await call(recording, '/api/audit/autonomy', tenantOperator);
  assert.deepEqual(seen[0], { action: 'audit.read', resource: { orgId: 'tenant-a' } });
  seen.length = 0;
  await call(recording, '/api/audit/autonomy');
  assert.deepEqual(seen[0], { action: 'audit.read', resource: { orgId: 'default' } });
  seen.length = 0;
  await call(recording, '/api/audit');
  assert.deepEqual(seen[0], { action: 'audit.read', resource: undefined });
});
