// EL12-PIN1/PIN2 自检：固定快照消费按可信快照域复核旧修订与消费链同域。
// 真 KnowledgeService + 注入内存底层（严格模拟真实 get/releaseWithdrawal 的域语义）；
// 不连 PG、不读真实库、不发外网；合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { KnowledgeService } from '../src/service.ts';
import { digest, type KnowledgeContext } from '../src/schema.ts';
import { buildBind, scopeToContext } from '../src/binding.ts';
import type { BarrierEvent, CrossRegionConsumptionRequest } from '../src/residency/cross-region-barrier.ts';

type StorePort = ConstructorParameters<typeof KnowledgeService>[0];
type SearchOptionsArg = NonNullable<Parameters<KnowledgeService['searchPinned']>[2]>;
type ConsumerArg = NonNullable<Parameters<KnowledgeService['readPinned']>[1]['consumer']>;
const consumerOf = (): ConsumerArg => ({ subject: 'u-1', role: 'operator', purpose: 'care' });
/** consumptionDenials 由私有消费闸在运行时附带，未进入 frameReadPinned 的公开返回类型；仅按实际字段读取。 */
const denialsOf = (result: object): unknown => (result as unknown as { consumptionDenials?: unknown }).consumptionDenials;
/** 测试替身只实现被测服务真实用到的读口；构造边界显式转换，不掩盖生产类型。 */
const serviceOf = (store: object): KnowledgeService => new KnowledgeService(store as unknown as StorePort);

const context: KnowledgeContext = { orgId: 'org-a', region: 'region-a', pluginId: 'dm-dvp' };
const shaOf = (text: string): string => createHash('sha256').update(text).digest('hex');

const recordOf = (knowledgeId: string, revision: number, state: string, title: string, overrides: Record<string, unknown> = {}) => ({
  knowledgeId,
  revision,
  state,
  contentDigest: shaOf(`${knowledgeId}:${revision}:${state}`),
  pluginId: context.pluginId,
  orgId: context.orgId,
  region: context.region,
  title,
  problemSignal: title,
  cause: title,
  method: title,
  kind: 'METHOD',
  scope: 'ORG',
  scenarios: [] as string[],
  edc: [] as string[],
  topics: [] as string[],
  preconditions: [] as string[],
  notApplicable: [] as string[],
  sources: [] as unknown[],
  sourceRefs: [] as unknown[],
  sourceEvidence: [] as unknown[],
  citations: [] as unknown[],
  evidence: [] as unknown[],
  createdAt: '2026-12-22T00:00:00.000Z',
  ...overrides,
});

type Tenant = { orgId?: string; region?: string };
type Row = { tenant: Tenant; record: ReturnType<typeof recordOf> };
type Latest = { tenant: Tenant; id: string; revision: number };
type Withdrawal = { tenant: Tenant; id: string; revision: number };

/** 真实 SQL 口径：未提供字段不筛（通配）；提供时 COALESCE(col,'')=?，真实空域为 ''。 */
const matchesFilter = (rowValue: string | undefined, filter: string | undefined): boolean =>
  filter === undefined || (rowValue ?? '') === filter;

/** 注入内存底层：严格复现真实 get（字段 undefined=通配、''=空域）与 releaseWithdrawal（对象内缺省取 ''）。 */
const makeStore = (options: {
  rows: Row[];
  latest: Latest[];
  withdrawals?: Withdrawal[];
  snapshots?: Record<string, unknown>;
  /** PIN4：按 `knowledgeId@revision` 键控的非空消费许可（真实 licenseList 出参）。 */
  licenses?: Record<string, unknown[]>;
  /** PIN4：按 `knowledgeId@revision` 键控的生命周期/激活行（真实 lifecycleGet 出参）。 */
  lifecycles?: Record<string, unknown>;
  /** PIN4：现行发布条目（真实 releasePointer/releaseGet 出参，受众发布状态来源）。 */
  releaseEntries?: Array<{ knowledgeId: string; revision: number }>;
}) => {
  const calls = {
    get: [] as Array<{ id: string; revision: number | undefined; tenant: Tenant | undefined }>,
    releaseWithdrawal: [] as Array<{ id: string; revision: number; tenant: Tenant | undefined }>,
    regionRevocationState: [] as Array<{ orgId: string; region: string }>,
    licenseList: [] as Array<{ knowledgeId: string; revision: number }>,
    lifecycleGet: [] as Array<{ knowledgeId: string; revision: number }>,
    releasePointer: [] as Array<{ pluginId: string; tenant: Tenant | undefined }>,
    usageFact: [] as unknown[],
    retrievalCall: [] as unknown[],
  };
  const matches = (item: { tenant: Tenant }, tenant: Tenant | undefined): boolean =>
    matchesFilter(item.tenant.orgId, tenant?.orgId) && matchesFilter(item.tenant.region, tenant?.region);
  const store = {
    get(id: string, revision?: number, tenant?: Tenant) {
      calls.get.push({ id, revision, tenant });
      if (revision === undefined) {
        const candidates = options.latest.filter((item) => item.id === id && matches(item, tenant));
        if (!candidates.length) return undefined;
        const rev = Math.max(...candidates.map((item) => item.revision));
        return options.rows.find((row) => row.record.knowledgeId === id && row.record.revision === rev && matches(row, tenant))?.record;
      }
      return options.rows.find((row) => row.record.knowledgeId === id && row.record.revision === revision && matches(row, tenant))?.record;
    },
    releaseWithdrawal(id: string, revision: number, tenant?: Tenant) {
      calls.releaseWithdrawal.push({ id, revision, tenant });
      // 真实契约：tenant===undefined 全局；传对象时缺字段按 '' 精确。
      const orgFilter = tenant === undefined ? undefined : (tenant.orgId ?? '');
      const regionFilter = tenant === undefined ? undefined : (tenant.region ?? '');
      const hit = (options.withdrawals ?? []).some((item) =>
        item.id === id && item.revision === revision
        && matchesFilter(item.tenant.orgId, orgFilter)
        && matchesFilter(item.tenant.region, regionFilter));
      return hit ? { releaseId: 'rel-1', reason: 'WITHDRAWN', code: 'SAFETY' } : undefined;
    },
    regionRevocationState(orgId: string, region: string) {
      calls.regionRevocationState.push({ orgId, region });
      return { trusted: true, watermark: 0, recordedAt: '2026-12-22T00:00:00.000Z' };
    },
    consumption: {
      lifecycleGet: (knowledgeId: string, revision: number) => {
        calls.lifecycleGet.push({ knowledgeId, revision });
        return options.lifecycles?.[`${knowledgeId}@${revision}`];
      },
      licenseList: (knowledgeId: string, revision: number) => {
        calls.licenseList.push({ knowledgeId, revision });
        // 真实契约：返回许可行（服务端按 row.license 取许可），非裸许可。
        return (options.licenses?.[`${knowledgeId}@${revision}`] ?? []).map((license) => ({ license }));
      },
    },
    optionalSnapshot: (key: string) => options.snapshots?.[key],
    saveSnapshot: () => undefined,
    profileForRetrieval: () => null,
    releasePointer: (pluginId: string, tenant?: Tenant) => {
      calls.releasePointer.push({ pluginId, tenant });
      return options.releaseEntries ? { releaseId: 'rel-pub' } : undefined;
    },
    releaseGet: () => (options.releaseEntries ? { entries: options.releaseEntries } : undefined),
    usageFactRecord: (fact: unknown) => {
      calls.usageFact.push(fact);
      return true;
    },
    usageFactsFor: () => [],
    retrievalCallRecord: (call: unknown) => {
      calls.retrievalCall.push(call);
      return true;
    },
    retrievalCallsFor: () => [],
    transaction<T>(action: () => T): T {
      return action();
    },
  };
  return { store, calls };
};

const assertAllTenantCalls = (
  calls: { get: Array<{ tenant: Tenant | undefined }>; releaseWithdrawal: Array<{ tenant: Tenant | undefined }> },
  tenant: { orgId: string; region: string },
): void => {
  assert.ok(calls.get.length > 0);
  for (const call of calls.get) assert.deepEqual(call.tenant, tenant);
  for (const call of calls.releaseWithdrawal) assert.deepEqual(call.tenant, tenant);
};

const snapshotOf = (records: ReturnType<typeof recordOf>[], ctx: KnowledgeContext = context) => {
  const refs = records.map((record) => ({ knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest }));
  return { context: ctx, records: refs, snapshotDigest: digest({ context: ctx, records: refs }) };
};

const keyOf = (item: { knowledgeId: string; revision: number }): string => `${item.knowledgeId}@${item.revision}`;

test('EL12-PIN1/2：旧撤回+新ACTIVE——默认与显式 states 均拒旧修订且不泄正文、不改快照', () => {
  const revoked = recordOf('knw-1', 1, 'REVOKED', 'revoked-secret-body');
  const active = recordOf('knw-1', 2, 'ACTIVE', 'active-safe-body');
  const { store, calls } = makeStore({
    rows: [{ tenant: context, record: revoked }, { tenant: context, record: active }],
    latest: [{ tenant: context, id: 'knw-1', revision: 2 }],
  });
  const service = serviceOf(store);
  const snapshot = snapshotOf([revoked, active]);
  const snapshotBefore = JSON.stringify(snapshot);

  const byDefault = service.searchPinned(context, snapshot, {}, { frozenProfile: null });
  assert.deepEqual(byDefault.items.map(keyOf), ['knw-1@2']);
  assert.ok(byDefault.evidence.excluded.some((entry: { knowledgeId: string; revision: number; reason: string }) =>
    entry.knowledgeId === 'knw-1' && entry.revision === 1 && entry.reason === 'REVOKED'));
  assert.equal(JSON.stringify(byDefault).includes('revoked-secret-body'), false, '撤回正文不得泄露');

  const explicitStates = service.searchPinned(context, snapshot, { states: ['REVOKED', 'ACTIVE', 'SUPERSEDED', 'CONFLICT', 'CANDIDATE'] }, { frozenProfile: null });
  assert.deepEqual(explicitStates.items.map(keyOf), ['knw-1@2']);
  assert.ok(explicitStates.evidence.excluded.some((entry: { knowledgeId: string; revision: number; reason: string }) =>
    entry.knowledgeId === 'knw-1' && entry.revision === 1 && entry.reason === 'REVOKED'));
  assert.equal(JSON.stringify(explicitStates).includes('revoked-secret-body'), false);

  const revokedOnly = service.searchPinned(context, snapshot, { states: ['REVOKED'] }, { frozenProfile: null });
  assert.deepEqual(revokedOnly.items, []);
  assert.ok(revokedOnly.evidence.excluded.some((entry: { knowledgeId: string; revision: number; reason: string }) =>
    entry.knowledgeId === 'knw-1' && entry.revision === 1 && entry.reason === 'REVOKED'));
  assert.equal(JSON.stringify(revokedOnly).includes('revoked-secret-body'), false);

  assertAllTenantCalls(calls, { orgId: 'org-a', region: 'region-a' });
  assert.equal(JSON.stringify(snapshot), snapshotBefore, '快照不得被改写');
});

test('EL12-PIN1/2：精确 CONFLICT 不论 states 均拒', () => {
  const conflict = recordOf('knw-c', 1, 'CONFLICT', 'conflict-secret-body');
  const { store, calls } = makeStore({
    rows: [{ tenant: context, record: conflict }],
    latest: [{ tenant: context, id: 'knw-c', revision: 1 }],
  });
  const service = serviceOf(store);
  const snapshot = snapshotOf([conflict]);
  const optionSets: SearchOptionsArg[] = [{}, { states: ['CONFLICT'] }, { states: ['ACTIVE', 'CONFLICT'] }];
  for (const options of optionSets) {
    const result = service.searchPinned(context, snapshot, options, { frozenProfile: null });
    assert.deepEqual(result.items, []);
    assert.ok(result.evidence.excluded.some((entry: { knowledgeId: string; revision: number; reason: string }) =>
      entry.knowledgeId === 'knw-c' && entry.revision === 1 && entry.reason === 'CONFLICT'));
    assert.equal(JSON.stringify(result).includes('conflict-secret-body'), false);
  }
  assertAllTenantCalls(calls, { orgId: 'org-a', region: 'region-a' });
});

test('EL12-PIN1/2：缺省域归一真实空域而非通配，防不同域读错', () => {
  const noRegion: KnowledgeContext = { orgId: 'org-a', pluginId: 'dm-dvp' };
  const decoy = recordOf('knw-e', 1, 'ACTIVE', 'decoy-region-body', { region: 'region-b' });
  const emptyDomain = recordOf('knw-e', 1, 'ACTIVE', 'empty-domain-body', { region: undefined });
  const { store, calls } = makeStore({
    rows: [
      { tenant: { orgId: 'org-a', region: 'region-b' }, record: decoy },
      { tenant: { orgId: 'org-a', region: '' }, record: emptyDomain },
    ],
    latest: [
      { tenant: { orgId: 'org-a', region: 'region-b' }, id: 'knw-e', revision: 1 },
      { tenant: { orgId: 'org-a', region: '' }, id: 'knw-e', revision: 1 },
    ],
  });
  const service = serviceOf(store);
  const snapshot = snapshotOf([emptyDomain], noRegion);
  const result = service.searchPinned(noRegion, snapshot, {}, { frozenProfile: null });
  assert.deepEqual(result.items.map(keyOf), ['knw-e@1']);
  assert.equal(JSON.stringify(result).includes('decoy-region-body'), false);
  assertAllTenantCalls(calls, { orgId: 'org-a', region: '' });
});

test('EL12-PIN1/2：不串域——他租户同 id@rev 不返回；缺最新权威按 UNAVAILABLE 拒绝', () => {
  const foreign = recordOf('knw-x', 1, 'ACTIVE', 'foreign-secret-body', { orgId: 'org-b', region: 'region-b' });
  const otherTenant = { orgId: 'org-b', region: 'region-b' };
  const present = recordOf('knw-m', 1, 'ACTIVE', 'missing-authority-body');
  const { store, calls } = makeStore({
    rows: [{ tenant: otherTenant, record: foreign }, { tenant: context, record: present }],
    latest: [{ tenant: otherTenant, id: 'knw-x', revision: 1 }], // knw-m 缺可信 latest 权威行
  });
  const service = serviceOf(store);
  const snapshot = snapshotOf([foreign, present]);
  const result = service.searchPinned(context, snapshot, {}, { frozenProfile: null });
  assert.deepEqual(result.items, []);
  const reasons = new Map(result.evidence.excluded.map((entry: { knowledgeId: string; revision: number; reason: string }) => [keyOf(entry), entry.reason]));
  assert.equal(reasons.get('knw-x@1'), 'UNAVAILABLE');
  assert.equal(reasons.get('knw-m@1'), 'UNAVAILABLE');
  assert.equal(JSON.stringify(result).includes('foreign-secret-body'), false);
  assertAllTenantCalls(calls, { orgId: 'org-a', region: 'region-a' });
});

test('EL12-PIN1/2：同域发布撤回拒用、异域撤回不误杀；SUPERSEDED 无撤回可复现，合法替代版保留', () => {
  const superseded = recordOf('knw-s', 1, 'SUPERSEDED', 'superseded-body');
  const replacement = recordOf('knw-s', 2, 'ACTIVE', 'replacement-body');
  const withdrawn = recordOf('knw-w', 1, 'ACTIVE', 'withdrawn-body');
  const kept = recordOf('knw-w', 2, 'ACTIVE', 'kept-body');
  const otherTenant = { orgId: 'org-b', region: 'region-b' };
  const otherWithdrawn = recordOf('knw-o', 1, 'ACTIVE', 'other-domain-body');
  const { store, calls } = makeStore({
    rows: [
      { tenant: context, record: superseded }, { tenant: context, record: replacement },
      { tenant: context, record: withdrawn }, { tenant: context, record: kept },
      { tenant: context, record: otherWithdrawn },
    ],
    latest: [
      { tenant: context, id: 'knw-s', revision: 2 }, { tenant: context, id: 'knw-w', revision: 2 },
      { tenant: context, id: 'knw-o', revision: 1 },
    ],
    withdrawals: [
      { tenant: context, id: 'knw-w', revision: 1 },
      { tenant: otherTenant, id: 'knw-o', revision: 1 }, // 异域撤回不得误杀本域修订
    ],
  });
  const service = serviceOf(store);
  const snapshot = snapshotOf([superseded, replacement, withdrawn, kept, otherWithdrawn]);
  const result = service.searchPinned(context, snapshot, {}, { frozenProfile: null });
  assert.deepEqual(result.items.map(keyOf).sort(), ['knw-o@1', 'knw-s@1', 'knw-s@2', 'knw-w@2']);
  assert.ok(result.evidence.excluded.some((entry: { knowledgeId: string; revision: number; reason: string }) =>
    entry.knowledgeId === 'knw-w' && entry.revision === 1 && entry.reason === 'WITHDRAWN'));
  assert.equal(JSON.stringify(result).includes('withdrawn-body'), false);
  assert.ok(result.items.some((item: { knowledgeId: string }) => item.knowledgeId === 'knw-o'));
  assertAllTenantCalls(calls, { orgId: 'org-a', region: 'region-a' });
});

test('EL12-PIN1/2：原 latest 拒绝语义保留——latest 为 REVOKED 时旧修订不可读', () => {
  const oldActive = recordOf('knw-l', 1, 'ACTIVE', 'old-active-body');
  const latestRevoked = recordOf('knw-l', 2, 'REVOKED', 'latest-revoked-body');
  const { store, calls } = makeStore({
    rows: [{ tenant: context, record: oldActive }, { tenant: context, record: latestRevoked }],
    latest: [{ tenant: context, id: 'knw-l', revision: 2 }],
  });
  const service = serviceOf(store);
  const snapshot = snapshotOf([oldActive]);
  const result = service.searchPinned(context, snapshot, {}, { frozenProfile: null });
  assert.deepEqual(result.items, []);
  assert.ok(result.evidence.excluded.some((entry: { knowledgeId: string; revision: number; reason: string }) =>
    entry.knowledgeId === 'knw-l' && entry.revision === 1 && entry.reason === 'REVOKED'));
  assertAllTenantCalls(calls, { orgId: 'org-a', region: 'region-a' });
});

test('EL12-PIN2：真实 searchPinnedForRun/readPinned 接线，异域撤回不误杀且全部调用带域', () => {
  const revoked = recordOf('knw-1', 1, 'REVOKED', 'revoked-secret-body');
  const active = recordOf('knw-1', 2, 'ACTIVE', 'active-safe-body');
  const other = recordOf('knw-o', 1, 'ACTIVE', 'other-domain-body');
  const otherTenant = { orgId: 'org-b', region: 'region-b' };
  const { store, calls } = makeStore({
    rows: [{ tenant: context, record: revoked }, { tenant: context, record: active }, { tenant: context, record: other }],
    latest: [{ tenant: context, id: 'knw-1', revision: 2 }, { tenant: context, id: 'knw-o', revision: 1 }],
    withdrawals: [{ tenant: otherTenant, id: 'knw-o', revision: 1 }],
  });
  const service = serviceOf(store);
  const snapshot = snapshotOf([revoked, active, other]);
  service.setRunBindingResolver((runId: string) => (runId === 'run-inline' ? { context, snapshot } : undefined));

  const runResult = service.searchPinnedForRun(context, 'run-inline', {});
  assert.deepEqual(runResult.items.map(keyOf).sort(), ['knw-1@2', 'knw-o@1']);
  assert.ok(runResult.evidence.excluded.some((entry: { knowledgeId: string; revision: number; reason: string }) =>
    entry.knowledgeId === 'knw-1' && entry.revision === 1 && entry.reason === 'REVOKED'));
  assert.equal(JSON.stringify(runResult).includes('revoked-secret-body'), false);
  assertAllTenantCalls(calls, { orgId: 'org-a', region: 'region-a' });

  const readResult = service.readPinned(context, { runId: 'run-inline', pluginId: 'dm-dvp' }, {});
  assert.deepEqual(readResult.items.map(keyOf).sort(), ['knw-1@2', 'knw-o@1']);
  assert.equal(readResult.bind.bindId, null);
  assert.equal(readResult.bind.snapshotDigest, snapshot.snapshotDigest);
  assertAllTenantCalls(calls, { orgId: 'org-a', region: 'region-a' });
});

test('EL12-PIN2：真实 readPinnedByBind 接线；asOf=bind.issuedAt 不放宽过期时效', () => {
  const scopeCtx = { pluginId: 'dm-dvp', orgId: 'org-a', region: 'region-a', projectId: 'p1' };
  const boundCtx = scopeToContext(scopeCtx);
  const callerCtx = { ...context, projectId: 'p1' };
  const active = recordOf('knw-b', 1, 'ACTIVE', 'bind-active-body', { projectId: 'p1' });
  const expired = recordOf('knw-exp', 1, 'ACTIVE', 'expired-body', {
    projectId: 'p1',
    authority: { expiresAt: '2020-01-01T00:00:00.000Z' },
  });
  const snapshot = snapshotOf([active, expired], boundCtx);
  const bind = buildBind({
    scope: scopeCtx,
    app: { appId: 'app-1', appVersion: '1.0.0', releaseDigest: 'a'.repeat(64) },
    excluded: [],
    declaration: 'consumes',
    snapshot: { context: boundCtx, records: snapshot.records, snapshotDigest: snapshot.snapshotDigest, total: snapshot.records.length },
    bindId: 'bind-1',
    bindingEpoch: 1,
    profileBasis: null,
    issuedAt: '2019-01-01T00:00:00.000Z',
    validUntil: '2099-01-01T00:00:00.000Z',
    release: { releaseId: 'rel-1', version: 1, manifestDigest: 'a'.repeat(64), audience: 'org-a' },
  });
  const { store, calls } = makeStore({
    rows: [{ tenant: context, record: active }, { tenant: context, record: expired }],
    latest: [{ tenant: context, id: 'knw-b', revision: 1 }, { tenant: context, id: 'knw-exp', revision: 1 }],
    snapshots: { 'binding:bind-1': bind },
  });
  const service = serviceOf(store);
  const result = service.readPinnedByBind(callerCtx, { runId: 'run-bind', bindId: 'bind-1', pluginId: 'dm-dvp' }, {});
  assert.deepEqual(result.items.map(keyOf), ['knw-b@1']);
  assert.equal(JSON.stringify(result).includes('expired-body'), false);
  assertAllTenantCalls(calls, { orgId: 'org-a', region: 'region-a' });
});

test('EL12-PIN2：消费域全缺省归一空域——读口精确参数、同键异域撤回不误杀、本域撤回拒绝', () => {
  const bound: KnowledgeContext = { pluginId: 'dm-dvp' };
  const emptyTenant = { orgId: '', region: '' };
  const otherTenant = { orgId: 'org-b', region: 'region-b' };
  const kept = recordOf('knw-d', 1, 'ACTIVE', 'empty-kept-body', { orgId: undefined, region: undefined });
  const withdrawn = recordOf('knw-dw', 1, 'ACTIVE', 'empty-withdrawn-body', { orgId: undefined, region: undefined });
  const otherDomain = recordOf('knw-d', 1, 'ACTIVE', 'other-domain-body', { orgId: 'org-b', region: 'region-b' });
  const { store, calls } = makeStore({
    rows: [
      { tenant: emptyTenant, record: kept }, { tenant: emptyTenant, record: withdrawn },
      { tenant: otherTenant, record: otherDomain },
    ],
    latest: [
      { tenant: emptyTenant, id: 'knw-d', revision: 1 }, { tenant: emptyTenant, id: 'knw-dw', revision: 1 },
    ],
    withdrawals: [
      { tenant: otherTenant, id: 'knw-d', revision: 1 }, // 同键异域撤回：空域不得误杀
      { tenant: emptyTenant, id: 'knw-dw', revision: 1 }, // 本域撤回：必须拒
    ],
  });
  const snapshot = snapshotOf([kept, withdrawn], bound);
  const service = serviceOf(store);
  service.setRunBindingResolver((runId: string) => (runId === 'run-empty' ? { context: bound, snapshot } : undefined));
  const result = service.readPinned(bound, { runId: 'run-empty', pluginId: 'dm-dvp', consumer: consumerOf() }, {});
  assert.deepEqual(result.items.map(keyOf), ['knw-d@1']);
  assert.ok(result.evidence.excluded.some((entry: { knowledgeId: string; revision: number; reason: string }) =>
    entry.knowledgeId === 'knw-dw' && entry.revision === 1 && entry.reason === 'WITHDRAWN'));
  assert.equal(JSON.stringify(result).includes('other-domain-body'), false);
  assert.equal(JSON.stringify(result).includes('empty-withdrawn-body'), false);
  assert.deepEqual(denialsOf(result), []);
  assertAllTenantCalls(calls, emptyTenant);
  assert.deepEqual(calls.lifecycleGet, []);
  assert.deepEqual(calls.licenseList, [{ knowledgeId: 'knw-d', revision: 1 }]);
  assert.deepEqual(calls.releasePointer, []);
});

test('EL12-PIN2：消费域仅 region 缺省归一为 {orgId, region:""}——同键异域撤回不误杀、本域撤回拒绝', () => {
  const bound: KnowledgeContext = { orgId: 'org-a', pluginId: 'dm-dvp' };
  const tenant = { orgId: 'org-a', region: '' };
  const regionTenant = { orgId: 'org-a', region: 'region-a' };
  const kept = recordOf('knw-r', 1, 'ACTIVE', 'no-region-kept-body', { region: undefined });
  const withdrawn = recordOf('knw-rw', 1, 'ACTIVE', 'no-region-withdrawn-body', { region: undefined });
  const regionCopy = recordOf('knw-r', 1, 'ACTIVE', 'region-copy-body', { region: 'region-a' });
  const { store, calls } = makeStore({
    rows: [
      { tenant, record: kept }, { tenant, record: withdrawn }, { tenant: regionTenant, record: regionCopy },
    ],
    latest: [
      { tenant, id: 'knw-r', revision: 1 }, { tenant, id: 'knw-rw', revision: 1 },
      { tenant: regionTenant, id: 'knw-r', revision: 1 },
    ],
    withdrawals: [
      { tenant: regionTenant, id: 'knw-r', revision: 1 }, // 同键异域撤回：空 region 域不误杀
      { tenant, id: 'knw-rw', revision: 1 }, // 本域撤回：必须拒
    ],
  });
  const snapshot = snapshotOf([kept, withdrawn], bound);
  const service = serviceOf(store);
  service.setRunBindingResolver((runId: string) => (runId === 'run-region-empty' ? { context: bound, snapshot } : undefined));
  const result = service.readPinned(bound, { runId: 'run-region-empty', pluginId: 'dm-dvp', consumer: consumerOf() }, {});
  assert.deepEqual(result.items.map(keyOf), ['knw-r@1']);
  assert.ok(result.evidence.excluded.some((entry: { knowledgeId: string; revision: number; reason: string }) =>
    entry.knowledgeId === 'knw-rw' && entry.revision === 1 && entry.reason === 'WITHDRAWN'));
  assert.equal(JSON.stringify(result).includes('region-copy-body'), false);
  assert.equal(JSON.stringify(result).includes('no-region-withdrawn-body'), false);
  assert.deepEqual(denialsOf(result), []);
  assertAllTenantCalls(calls, tenant);
  assert.deepEqual(calls.lifecycleGet, []);
  assert.deepEqual(calls.licenseList, [{ knowledgeId: 'knw-r', revision: 1 }]);
  assert.deepEqual(calls.releasePointer, []);
});

test('EL12-PIN2：消费域指定域——读口精确参数与消费结果；同键异域撤回不误杀、本域撤回拒绝', () => {
  const otherTenant = { orgId: 'org-b', region: 'region-b' };
  const kept = recordOf('knw-s', 1, 'ACTIVE', 'domain-kept-body');
  const withdrawn = recordOf('knw-sw', 1, 'ACTIVE', 'domain-withdrawn-body');
  const otherCopy = recordOf('knw-sw', 1, 'ACTIVE', 'other-domain-copy-body', { orgId: 'org-b', region: 'region-b' });
  const { store, calls } = makeStore({
    rows: [
      { tenant: context, record: kept }, { tenant: context, record: withdrawn }, { tenant: otherTenant, record: otherCopy },
    ],
    latest: [
      { tenant: context, id: 'knw-s', revision: 1 }, { tenant: context, id: 'knw-sw', revision: 1 },
      { tenant: otherTenant, id: 'knw-sw', revision: 1 },
    ],
    withdrawals: [
      { tenant: context, id: 'knw-sw', revision: 1 }, // 本域撤回：拒绝
      { tenant: otherTenant, id: 'knw-s', revision: 1 }, // 同键异域撤回：不误杀
    ],
  });
  const snapshot = snapshotOf([kept, withdrawn], context);
  const service = serviceOf(store);
  service.setRunBindingResolver((runId: string) => (runId === 'run-domain' ? { context, snapshot } : undefined));
  const result = service.readPinned(context, { runId: 'run-domain', pluginId: 'dm-dvp', consumer: consumerOf() }, {});
  assert.deepEqual(result.items.map(keyOf), ['knw-s@1']);
  assert.ok(result.evidence.excluded.some((entry: { knowledgeId: string; revision: number; reason: string }) =>
    entry.knowledgeId === 'knw-sw' && entry.revision === 1 && entry.reason === 'WITHDRAWN'));
  assert.equal(JSON.stringify(result).includes('domain-withdrawn-body'), false);
  assert.equal(JSON.stringify(result).includes('other-domain-copy-body'), false);
  assert.deepEqual(denialsOf(result), []);
  assertAllTenantCalls(calls, { orgId: 'org-a', region: 'region-a' });
  assert.deepEqual(calls.lifecycleGet, []);
  assert.deepEqual(calls.licenseList, [{ knowledgeId: 'knw-s', revision: 1 }]);
  assert.deepEqual(calls.releasePointer, []);
});

/** PIN4：真实消费许可（KNW-22 口径）与激活决定的最小构造；判定链路走真 decideConsumption。 */
const licenseOf = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  subject: 'u-1',
  role: 'operator',
  purpose: 'care',
  revision: 1,
  notBefore: '2020-01-01T00:00:00.000Z',
  notAfter: '2099-01-01T00:00:00.000Z',
  region: 'region-a',
  ...overrides,
});
const activationOf = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  tier: 'TOOL_REGRESSION',
  decidedBy: 'reviewer-1',
  purpose: 'care',
  objectScope: [],
  basis: [],
  ...overrides,
});
type DenialView = { knowledgeId: string; revision: number; code: string; reason?: string };
const denialsAs = (result: object): DenialView[] => denialsOf(result) as DenialView[];
const barrierEntry = () => ({
  entryId: 'entry-1',
  sourceRegion: 'region-a',
  targetRegion: 'region-b',
  decisionDomain: 'domain-1',
  policyVersion: 1,
  approved: true,
  targetHoldsRight: true,
  targetJoinedDecisionOrder: true,
});

test('PIN4：legacy run 内嵌快照同过消费闸——有许可缺消费身份拒绝、零正文、usage 只记实际返回', () => {
  const licensed = recordOf('knw-lic', 1, 'ACTIVE', 'licensed-secret-body');
  const open = recordOf('knw-open', 1, 'ACTIVE', 'open-body');
  const { store, calls } = makeStore({
    rows: [{ tenant: context, record: licensed }, { tenant: context, record: open }],
    latest: [{ tenant: context, id: 'knw-lic', revision: 1 }, { tenant: context, id: 'knw-open', revision: 1 }],
    licenses: { 'knw-lic@1': [licenseOf()] },
    releaseEntries: [{ knowledgeId: 'knw-lic', revision: 1 }],
  });
  const service = serviceOf(store);
  const snapshot = snapshotOf([licensed, open]);
  service.setRunBindingResolver((runId: string) => (runId === 'run-pin4' ? { context, snapshot } : undefined));

  const result = service.searchPinnedForRun(context, 'run-pin4', {});
  assert.deepEqual(result.items.map(keyOf), ['knw-open@1']);
  assert.equal(result.bind.bindId, null);
  assert.equal(result.bind.snapshotDigest, snapshot.snapshotDigest);
  assert.deepEqual(denialsAs(result), [{ knowledgeId: 'knw-lic', revision: 1, code: 'KNOWLEDGE_CONSUMER_REQUIRED' }]);
  assert.equal(JSON.stringify(result).includes('licensed-secret-body'), false);
  assert.equal(JSON.stringify(calls.usageFact).includes('knw-lic'), false, '被拒条目不得入命中账');
  assert.equal(JSON.stringify(calls.usageFact).includes('knw-open'), true, '实际返回条目必须入账');
  assertAllTenantCalls(calls, { orgId: 'org-a', region: 'region-a' });
});

test('PIN4：真实非空许可与受众发布——放行、未发布拒、主体不符拒', () => {
  const allowed = recordOf('knw-l1', 1, 'ACTIVE', 'licensed-allowed-body');
  const unpublished = recordOf('knw-l2', 1, 'ACTIVE', 'unpublished-secret-body');
  const mismatched = recordOf('knw-l3', 1, 'ACTIVE', 'mismatched-secret-body');
  const { store } = makeStore({
    rows: [
      { tenant: context, record: allowed }, { tenant: context, record: unpublished }, { tenant: context, record: mismatched },
    ],
    latest: [
      { tenant: context, id: 'knw-l1', revision: 1 }, { tenant: context, id: 'knw-l2', revision: 1 },
      { tenant: context, id: 'knw-l3', revision: 1 },
    ],
    licenses: {
      'knw-l1@1': [licenseOf()],
      'knw-l2@1': [licenseOf()],
      'knw-l3@1': [licenseOf({ subject: 'u-2' })],
    },
    lifecycles: {
      'knw-l1@1': { lifecycle: 'ACTIVE', activation: activationOf() },
      'knw-l2@1': { lifecycle: 'ACTIVE', activation: activationOf() },
      'knw-l3@1': { lifecycle: 'ACTIVE', activation: activationOf() },
    },
    releaseEntries: [
      { knowledgeId: 'knw-l1', revision: 1 }, { knowledgeId: 'knw-l3', revision: 1 },
    ],
  });
  const service = serviceOf(store);
  const snapshot = snapshotOf([allowed, unpublished, mismatched]);
  service.setRunBindingResolver((runId: string) => (runId === 'run-lic' ? { context, snapshot } : undefined));

  const result = service.readPinned(context, { runId: 'run-lic', pluginId: 'dm-dvp', consumer: consumerOf() }, {});
  assert.deepEqual(result.items.map(keyOf), ['knw-l1@1']);
  const denials = denialsAs(result);
  assert.deepEqual(
    denials.map((entry) => [entry.knowledgeId, entry.code]),
    [['knw-l2', 'KNOWLEDGE_AUDIENCE_UNPUBLISHED'], ['knw-l3', 'KNOWLEDGE_LICENSE_SUBJECT_MISMATCH']],
  );
  assert.equal(JSON.stringify(result).includes('unpublished-secret-body'), false);
  assert.equal(JSON.stringify(result).includes('mismatched-secret-body'), false);
});

test('PIN4：真实跨区屏障回调——撤回先提交/水位不可信/检查失效拒，健康台账放行', () => {
  const guarded = recordOf('knw-bar', 1, 'ACTIVE', 'barrier-secret-body');
  const plain = recordOf('knw-free', 1, 'ACTIVE', 'barrier-free-body');
  const { store } = makeStore({
    rows: [{ tenant: context, record: guarded }, { tenant: context, record: plain }],
    latest: [{ tenant: context, id: 'knw-bar', revision: 1 }, { tenant: context, id: 'knw-free', revision: 1 }],
  });
  const snapshot = snapshotOf([guarded, plain]);
  const healthyLog: BarrierEvent[] = [{ seq: 1, at: '2026-12-22T00:00:00.000Z', type: 'SOURCE_CHECKED' }];
  type BarrierRequest = Omit<CrossRegionConsumptionRequest, 'at'>;
  const scenarios: Array<{ name: string; barrier: BarrierRequest | null; kept: string[]; reason?: string }> = [
    { name: '健康台账放行', barrier: { entry: barrierEntry(), log: healthyLog, policyVersion: 1, authorityHeadSeq: 1 }, kept: ['knw-bar@1', 'knw-free@1'] },
    { name: '撤回先提交拒读', barrier: { entry: barrierEntry(), log: [...healthyLog, { seq: 2, at: '2026-12-22T01:00:00.000Z', type: 'REVOCATION_COMMITTED' }], policyVersion: 1, authorityHeadSeq: 2 }, kept: ['knw-free@1'], reason: 'REVOCATION_COMMITTED_FIRST' },
    { name: '水位不可信拒读', barrier: { entry: barrierEntry(), log: healthyLog, policyVersion: 1, authorityHeadSeq: 5 }, kept: ['knw-free@1'], reason: 'SYNC_WATERMARK_UNTRUSTED' },
    { name: '检查失效拒读', barrier: { entry: barrierEntry(), log: healthyLog, policyVersion: 1, authorityHeadSeq: null }, kept: ['knw-free@1'], reason: 'CHECK_UNAVAILABLE' },
  ];
  for (const scenario of scenarios) {
    const service = serviceOf(store);
    service.setRunBindingResolver((runId: string) => (runId === 'run-bar' ? { context, snapshot } : undefined));
    const barrierRequest = scenario.barrier;
    service.setCrossRegionBarrier(
      barrierRequest === null
        ? undefined
        : (knowledgeId: string) => (knowledgeId === 'knw-bar' ? barrierRequest : undefined),
    );
    const result = service.readPinned(context, { runId: 'run-bar', pluginId: 'dm-dvp', consumer: consumerOf() }, {});
    assert.deepEqual(result.items.map(keyOf), scenario.kept, scenario.name);
    if (scenario.reason === undefined) {
      assert.deepEqual(denialsAs(result), [], scenario.name);
    } else {
      assert.deepEqual(
        denialsAs(result),
        [{ knowledgeId: 'knw-bar', revision: 1, code: 'KNOWLEDGE_CROSS_REGION_DENIED', reason: scenario.reason }],
        scenario.name,
      );
      assert.equal(JSON.stringify(result).includes('barrier-secret-body'), false, scenario.name);
    }
  }
});

test('PIN4：legacy run 缺域不再从绑定继承——单边缺/跨域拒绝、双方缺省兼容、输出帧保留', () => {
  const row = recordOf('knw-dom', 1, 'ACTIVE', 'domain-body');
  const bound: KnowledgeContext = { pluginId: 'dm-dvp', orgId: 'org-a', region: 'region-a' };
  const snapshot = snapshotOf([row], bound);
  const { store } = makeStore({
    rows: [{ tenant: context, record: row }],
    latest: [{ tenant: context, id: 'knw-dom', revision: 1 }],
  });
  const service = serviceOf(store);
  service.setRunBindingResolver((runId: string) => (runId === 'run-dom' ? { context: bound, snapshot } : undefined));

  assert.throws(
    () => service.searchPinnedForRun({ pluginId: 'dm-dvp', region: 'region-a' }, 'run-dom', {}),
    /KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH/,
  );
  assert.throws(
    () => service.searchPinnedForRun({ pluginId: 'dm-dvp', orgId: 'org-a', region: 'region-b' }, 'run-dom', {}),
    /KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH/,
  );
  const ok = service.searchPinnedForRun(context, 'run-dom', {});
  assert.deepEqual(ok.items.map(keyOf), ['knw-dom@1']);
  assert.equal(ok.bind.bindId, null);
  assert.equal(ok.bind.snapshotDigest, snapshot.snapshotDigest);

  const bothMissing: KnowledgeContext = { pluginId: 'dm-dvp' };
  const emptyRow = recordOf('knw-dom2', 1, 'ACTIVE', 'empty-domain-body', { orgId: undefined, region: undefined });
  const { store: emptyStore, calls: emptyCalls } = makeStore({
    rows: [{ tenant: { orgId: '', region: '' }, record: emptyRow }],
    latest: [{ tenant: { orgId: '', region: '' }, id: 'knw-dom2', revision: 1 }],
  });
  const emptyService = serviceOf(emptyStore);
  const emptySnapshot = snapshotOf([emptyRow], bothMissing);
  emptyService.setRunBindingResolver((runId: string) => (runId === 'run-empty' ? { context: bothMissing, snapshot: emptySnapshot } : undefined));
  const emptyResult = emptyService.searchPinnedForRun(bothMissing, 'run-empty', {});
  assert.deepEqual(emptyResult.items.map(keyOf), ['knw-dom2@1']);
  assertAllTenantCalls(emptyCalls, { orgId: '', region: '' });
});

test('PIN4：中心绑定回归——真实许可放行且 bind 帧保留', () => {
  const boundCtx = { pluginId: 'dm-dvp', orgId: 'org-a', region: 'region-a', projectId: 'p1' };
  const bound = scopeToContext(boundCtx);
  const callerCtx = { ...context, projectId: 'p1' };
  const licensed = recordOf('knw-c1', 1, 'ACTIVE', 'bind-licensed-body', { projectId: 'p1' });
  const snapshot = snapshotOf([licensed], bound);
  const bind = buildBind({
    scope: boundCtx,
    app: { appId: 'app-1', appVersion: '1.0.0', releaseDigest: 'a'.repeat(64) },
    excluded: [],
    declaration: 'consumes',
    snapshot: { context: bound, records: snapshot.records, snapshotDigest: snapshot.snapshotDigest, total: snapshot.records.length },
    bindId: 'bind-pin4',
    bindingEpoch: 1,
    profileBasis: null,
    issuedAt: '2019-01-01T00:00:00.000Z',
    validUntil: '2099-01-01T00:00:00.000Z',
    release: { releaseId: 'rel-1', version: 1, manifestDigest: 'a'.repeat(64), audience: 'org-a' },
  });
  const { store, calls } = makeStore({
    rows: [{ tenant: callerCtx, record: licensed }],
    latest: [{ tenant: callerCtx, id: 'knw-c1', revision: 1 }],
    licenses: { 'knw-c1@1': [licenseOf()] },
    lifecycles: { 'knw-c1@1': { lifecycle: 'ACTIVE', activation: activationOf() } },
    releaseEntries: [{ knowledgeId: 'knw-c1', revision: 1 }],
    snapshots: { 'binding:bind-pin4': bind },
  });
  const service = serviceOf(store);
  const result = service.readPinnedByBind(callerCtx, { runId: 'run-bind-pin4', bindId: 'bind-pin4', pluginId: 'dm-dvp', consumer: consumerOf() }, {});
  assert.deepEqual(result.items.map(keyOf), ['knw-c1@1']);
  assert.equal(result.bind.bindId, 'bind-pin4');
  assert.deepEqual(denialsAs(result), []);
  assert.equal(JSON.stringify(result).includes('bind-licensed-body'), true);
  assertAllTenantCalls(calls, { orgId: 'org-a', region: 'region-a' });
});
