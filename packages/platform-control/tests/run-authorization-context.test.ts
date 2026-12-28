/** DEC1C3RB3B：三入口上下文与授权写链无库测试（registerHooks 把 pg-connection 换成纯内存桩，
 *  构造真实 PgPlatformStore + 真实 RunRepository，覆盖组合事务接线：
 *  服务端已核队形岗/复核岗直连 RA1 显式路径、多岗伪选仅拒学习、外层冻结事务不回滚、
 *  无项目/无岗位事实仅拒学习不阻建单、非 PG 与未装配 store 原样旧路径、冻结版本只比对。
 *  夹具全部为合成标识，不含患者个人信息或真实业务数据。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { RunAuthorizationError } from '../src/identity/run-authorization.js';
import type { AuthorizationPrincipal, RunAuthorizerDeps } from '../src/identity/run-authorization.js';
import type { AppRecord, PlatformStorePort, RunRecord } from '../src/store.js';
import type { CreateRunOptions, RunAuthorizationVerdict } from '../src/runs.js';
import { AuthorizationError } from '../src/policy.js';
import type { PlatformPolicy } from '../src/policy.js';
import { ROLE_CARDS_V2 } from '@ec-clinical/platform-knowledge/role-cards';
import type { ClinicalRoleCardV2 } from '@ec-clinical/platform-knowledge/role-cards';

const NOW = '2026-01-15T00:00:00.000Z';

/** A 段桩：加载生产模块前把唯一底层连接导入换成纯内存桩（仿 run-authorization-store 测试范式）。 */
const MOCK_PG_CONNECTION_SOURCE = `
export let backendFactory = null;
export function __setMockBackendFactory(factory) { backendFactory = factory; }
export class PgConnection {
  constructor(connectionString, options) {
    if (typeof backendFactory !== 'function') throw new Error('RB3B mock backend not configured');
    this.__rb3bBackend = backendFactory(connectionString, options);
  }
  get migratedControlSchema() { return false; }
  prepare(sql) { return this.__rb3bBackend.prepare(sql); }
  exec(sql) { if (this.__rb3bBackend && typeof this.__rb3bBackend.exec === 'function') this.__rb3bBackend.exec(sql); }
  transaction(action) { return this.__rb3bBackend.transaction(action); }
  close() { if (this.__rb3bBackend && typeof this.__rb3bBackend.close === 'function') this.__rb3bBackend.close(); }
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
      throw new Error(`RB3B blocked real pg worker load: ${url}`);
    }
    return nextLoad(url, context);
  },
});
const { runInsertAndAuthorize, bindPgRunAuthorizationWriter, pgRunAuthorizationReadyForIssue, pgRunAuthorizationWriter, runAuthorizationRecheckTrusted } = await import('../src/identity/run-authorization-store.js');
const { configureRunAuthorization, buildRunAuthorizationTrusted } = await import('../src/identity/run-authorization-wiring.js');
const { PgPlatformStore } = await import('../src/pg/pg-platform-store.js');
const { RunRepository } = await import('../src/runs.js');
assert.equal(mockHits >= 1, true, 'pg-connection 桩解析必须已命中');
if (typeof pgConnectionHook?.deregister !== 'function') {
  throw new Error('RB3B registerHooks deregister unavailable');
}
pgConnectionHook.deregister();

/** 可编程内存 backend：runs/授权/撤回/works 四张内存表 + 审计记录 + 失败注入 + 事务快照回滚。 */
class MockBackend {
  runs = new Map<string, Record<string, unknown>>();
  auths = new Map<string, Record<string, unknown>>();
  revocations = new Map<string, Record<string, unknown>>();
  works = new Map<string, Record<string, unknown>>();
  auditInserts: Array<{ sql: string; params: ReadonlyArray<unknown> }> = [];
  failRunInsert = false;
  committed = 0;
  rolledBack = 0;

  seedWork(workId: string, projectId: string): void {
    this.works.set(workId, {
      work_id: workId,
      project_id: projectId,
      body: JSON.stringify({ workId, projectId, state: 'ACTIVE' }),
    });
  }

  prepare(sql: string) {
    const self = this;
    return {
      get(...params: unknown[]): Record<string, unknown> | undefined {
        if (sql.includes('FROM runs WHERE')) {
          const runRow = self.runs.get(String(params[0]));
          if (runRow === undefined) return undefined;
          return sql.includes('SELECT * FROM runs') ? { ...runRow } : { one: 1 };
        }
        if (sql.includes('FROM works WHERE')) {
          const row = self.works.get(String(params[0]));
          return row === undefined ? undefined : { ...row };
        }
        if (sql.includes('FROM run_authorizations WHERE')) {
          const row = self.auths.get(String(params[0]));
          return row === undefined ? undefined : { ...row };
        }
        if (sql.includes('FROM run_authorization_revocations WHERE')) {
          return self.revocations.has(String(params[4])) ? { one: 1 } : undefined;
        }
        const genericRow = new Proxy({}, {
          get: (_target, prop) => (typeof prop === 'string' ? '{}' : undefined),
        });
        return genericRow as Record<string, unknown>;
      },
      all(): Array<Record<string, unknown>> {
        return [];
      },
      run(...params: unknown[]): { changes: number } {
        if (sql.startsWith('INSERT INTO runs(')) {
          if (self.failRunInsert || self.runs.has(String(params[0]))) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          self.runs.set(String(params[0]), {
            run_id: params[0], work_id: params[1], idempotency_key: params[2],
            state: params[9], revision: params[10], body: params[13],
          });
          return { changes: 1 };
        }
        if (sql.startsWith('INSERT INTO run_authorizations(')) {
          if (self.auths.has(String(params[0]))) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          self.auths.set(String(params[0]), {
            run_id: params[0], actor_id: params[1], project_id: params[2], org_id: params[3], region_id: params[4],
            kind: params[5], role: params[6], role_version: params[7], evidence_ref: params[8], issued_at: params[9],
            source: params[10], valid_until: params[11], tenant_id: params[12], recorded_at: params[13], recorded_by: params[14],
          });
          return { changes: 1 };
        }
        if (sql.startsWith('INSERT INTO run_authorization_revocations(')) {
          if (self.revocations.has(String(params[1]))) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          self.revocations.set(String(params[1]), {
            revocation_id: params[0], run_id: params[1], tenant_id: params[2], project_id: params[3],
            org_id: params[4], region_id: params[5], reason: params[6], revoked_by: params[7], revoked_at: params[8],
          });
          return { changes: 1 };
        }
        if (sql.includes('audit')) {
          self.auditInserts.push({ sql, params });
          return { changes: 1 };
        }
        return { changes: 1 };
      },
    };
  }

  exec(): void { /* schema/seed DDL：内存桩吞掉 */ }

  transaction<T>(action: () => T): T {
    const runsSnap = new Map(this.runs);
    const authSnap = new Map(this.auths);
    const revSnap = new Map(this.revocations);
    const auditLen = this.auditInserts.length;
    try {
      const result = action();
      this.committed++;
      return result;
    } catch (error) {
      this.rolledBack++;
      this.runs = runsSnap;
      this.auths = authSnap;
      this.revocations = revSnap;
      this.auditInserts.length = auditLen;
      throw error;
    }
  }
}

const backend = new MockBackend();
const stubModule = (await import(MOCK_PG_CONNECTION_URL)) as unknown as {
  __setMockBackendFactory: (factory: (connectionString: string, options: unknown) => MockBackend) => void;
};
stubModule.__setMockBackendFactory(() => backend);
backend.seedWork('w1', 'proj-1');
const store = new PgPlatformStore('postgres://stub.invalid:5432/rb3b') as unknown as PlatformStorePort;

const principal = (over: Partial<AuthorizationPrincipal> = {}): AuthorizationPrincipal => ({
  actorId: 'op-1',
  kind: 'operator',
  orgId: 'org-a',
  region: 'cn-north',
  ...over,
});

const deps = (over: Partial<RunAuthorizerDeps> = {}): RunAuthorizerDeps => ({
  now: () => NOW,
  grantOf: () => ({
    subjectId: 'op-1',
    orgId: 'org-a',
    region: 'cn-north',
    projectId: 'proj-1',
    clinicalRoles: ['crc-lead', 'reviewer-1'],
    source: 'directory://test/grant',
    capturedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-02-01T00:00:00.000Z',
  }),
  roleVersionOf: (role: string) => (role === 'crc-lead' ? 'v2' : role === 'reviewer-1' ? 'v1' : undefined),
  ...over,
});

/** 组合根可信初始化（真 PG 已装配 → pgRunAuthorizationReadyForIssue 为真）：项目取服务端 work 读者，
 *  work 缺失/无项目返回空串交给 RA1 拒绝（仅拒学习），绝不取自请求体。 */
const trustedOf = (over: { deps?: RunAuthorizerDeps } = {}): Parameters<typeof bindPgRunAuthorizationWriter>[1] => ({
  tenantId: 'tenant-a',
  deps: over.deps ?? deps(),
  projectIdOf: (run: RunRecord) => {
    const workId = (run as { workId?: unknown }).workId;
    if (typeof workId !== 'string' || workId === '') return '';
    const work = backend.works.get(workId);
    return work === undefined ? '' : String(work.project_id);
  },
});
assert.equal(bindPgRunAuthorizationWriter(store as unknown as object, trustedOf()) !== undefined, true);
assert.equal(pgRunAuthorizationReadyForIssue(store), true);

const app = {
  appId: 'app-1',
  appVersion: '1.0.0',
  releaseDigest: 'digest-release',
  draft: { descriptor: {} },
  plan: { planDigest: 'digest-plan' },
} as unknown as AppRecord;
const repo = new RunRepository(store);

const denialOfVerdict = (verdict: RunAuthorizationVerdict): [string, string] => {
  assert.ok(verdict.denial instanceof RunAuthorizationError, 'verdict 必须携带 RunAuthorizationError');
  return [verdict.denial.code, verdict.denial.denial ?? ''];
};
const authOf = (verdict: RunAuthorizationVerdict): {
  principal: AuthorizationPrincipal;
  formationRoleId?: string;
  verdict: RunAuthorizationVerdict;
} => ({ principal: principal(), formationRoleId: undefined, verdict });

test('context: createStep with server-verified formation role issues the original in the freeze chain', () => {
  const verdict: RunAuthorizationVerdict = {};
  const formationKeys = { formation: { formationId: 'f1', planId: 'p1', stepId: 's1', roleId: 'crc-lead', attempt: 1 } };
  const options = { context: { ...formationKeys } } as unknown as CreateRunOptions;
  const record = repo.createStep(
    app, {}, 'op-1', null, 'w1',
    options,
    'run-fmt',
    { principal: principal(), formationRoleId: 'crc-lead', verdict },
  );
  assert.equal(verdict.denial, undefined);
  assert.equal(record.runId, 'run-fmt');
  assert.equal(backend.runs.has('run-fmt'), true, 'run 行真实落库');
  const row = backend.auths.get('run-fmt') as Record<string, string>;
  assert.equal(row.actor_id, 'op-1');
  assert.equal(row.project_id, 'proj-1');
  assert.equal(row.role, 'crc-lead');
  assert.equal(row.role_version, 'v2');
  assert.equal(row.tenant_id, 'tenant-a');
  assert.ok(backend.auditInserts.length >= 2, '创建审计与签发审计都在');
});

test('context: peer-review trusted role issues via the explicit role path', () => {
  const verdict: RunAuthorizationVerdict = {};
  repo.createStep(app, {}, 'op-1', null, 'w1', {}, 'run-peer', {
    principal: principal(), formationRoleId: 'reviewer-1', verdict,
  });
  assert.equal(verdict.denial, undefined);
  const row = backend.auths.get('run-peer') as Record<string, string>;
  assert.equal(row.role, 'reviewer-1');
  assert.equal(row.role_version, 'v1');
});

test('context: multi-role fake selection is learning-only denial; the freeze transaction keeps the run', () => {
  const verdict: RunAuthorizationVerdict = {};
  const rolledBefore = backend.rolledBack;
  const created = store.transaction(() => repo.create(
    app, {}, 'op-1', null, 'w1',
    { clinicalRoleSelection: { roles: [{ id: 'ghost-a', version: '1' }, { id: 'ghost-b', version: '1' }] } },
    'run-multi',
    { principal: principal(), verdict },
  )) as RunRecord;
  assert.deepEqual(denialOfVerdict(verdict), ['NO_QUALIFICATION', 'role-ambiguous']);
  assert.equal(created.runId, 'run-multi');
  assert.equal(backend.runs.has('run-multi'), true, '外层事务内分流：新建 run 保留');
  assert.equal(backend.auths.has('run-multi'), false, '零授权零签发审计');
  assert.equal(backend.rolledBack, rolledBefore, '外层冻结事务不回滚');
});

test('context: frozen declared version never wins; the trusted reader version is frozen', () => {
  const verdict: RunAuthorizationVerdict = {};
  repo.createStep(app, {}, 'op-1', null, 'w1',
    { clinicalRoleSelection: { roles: [{ id: 'crc-lead', version: 'v9' }] } },
    'run-frozen-v', { principal: principal(), formationRoleId: 'crc-lead', verdict });
  assert.equal(verdict.denial, undefined);
  const row = backend.auths.get('run-frozen-v') as Record<string, string>;
  assert.equal(row.role_version, 'v2', '自报 v9 只比对不采信，版本取受信读者');
});

test('context: workless run with unclear project is learning-only denial and keeps the run', () => {
  const verdict: RunAuthorizationVerdict = {};
  repo.create(app, {}, 'op-1', null, null,
    { clinicalRoleSelection: { roles: [{ id: 'crc-lead', version: 'v2' }] } },
    'run-noproject', { principal: principal(), verdict });
  assert.deepEqual(denialOfVerdict(verdict), ['NO_QUALIFICATION', 'blank-input']);
  assert.equal(backend.runs.has('run-noproject'), true);
  assert.equal(backend.auths.has('run-noproject'), false);
});

test('context: retry-like fresh create re-verifies without inheriting any prior authorization', () => {
  const verdict: RunAuthorizationVerdict = {};
  repo.create(app, {}, 'op-1', null, 'w1', {}, 'run-retry', { principal: principal(), verdict });
  assert.deepEqual(denialOfVerdict(verdict), ['NO_QUALIFICATION', 'role-selection-missing']);
  assert.equal(backend.runs.has('run-retry'), true);
  assert.equal(backend.auths.has('run-retry'), false);
});

test('context: unassembled real store and non-PG store keep the legacy write path', () => {
  const store2 = new PgPlatformStore('postgres://stub.invalid:5432/rb3b-legacy') as unknown as PlatformStorePort;
  assert.equal(pgRunAuthorizationReadyForIssue(store2), false, '未装配不可走组合事务');
  const repo2 = new RunRepository(store2);
  const record2 = repo2.create(app, {}, 'op-1', null, null, {}, 'run-legacy2');
  assert.equal(record2.runId, 'run-legacy2');
  assert.equal(backend.runs.has('run-legacy2'), true);
  assert.equal(backend.auths.has('run-legacy2'), false, '未装配零授权副作用');

  const legacyCalls: string[] = [];
  const legacyStore = {
    transaction: (fn: () => unknown) => fn(),
    runInsert: (record: RunRecord) => { legacyCalls.push(`runInsert:${record.runId}`); },
    inputInsert: () => { legacyCalls.push('inputInsert'); },
    outboxEnqueue: () => { legacyCalls.push('outbox'); },
    audit: () => { legacyCalls.push('audit'); },
    activeRunForWork: () => undefined,
    activeRunForDirectory: () => undefined,
    workGet: () => undefined,
  } as unknown as PlatformStorePort;
  const legacyRepo = new RunRepository(legacyStore);
  const legacy = legacyRepo.create(app, {}, 'op-1', null, null, {}, 'run-nonpg');
  assert.equal(legacy.runId, 'run-nonpg');
  assert.deepEqual(legacyCalls, ['runInsert:run-nonpg', 'inputInsert', 'outbox', 'audit'], '非 PG 原样旧路径');
});

test('context: composite outcome is internal-only; callers never pass snapshots or callbacks', () => {
  // 组合入口只收真实 run + 已鉴权主体 + 服务端岗位；伪造快照无处挂载（类型上即不存在回调参数）。
  const outcome = runInsertAndAuthorize(store, {
    runId: 'run-direct',
    workId: 'w1',
    appId: 'app-1', appVersion: '1.0.0', releaseDigest: 'd', planDigest: 'd',
    inputDigest: 'd', input: {}, model: null, dispatchedThrough: null, result: null,
    snapshot: { state: 'pending', revision: 1 }, createdAt: NOW, updatedAt: NOW,
  } as unknown as RunRecord, principal(), { formationRoleId: 'crc-lead' });
  assert.equal(outcome.kind, 'issued');
  assert.equal(backend.auths.get('run-direct')?.role, 'crc-lead');
  assert.ok(Object.isFrozen(outcome.snapshot));
});

/** RB3C：受控装配测试夹具（合成标识，不含患者个人信息或真实业务数据）。 */
const rb3cGrant = (roles: readonly string[]): {
  subjectId: string; orgId: string; region: string; projectId: string; clinicalRoles: readonly string[];
  source: string; capturedAt: string; expiresAt: string;
} => ({
  subjectId: 'op-1', orgId: 'org-a', region: 'cn-north', projectId: 'proj-1',
  clinicalRoles: roles, source: 'directory://test/grant',
  capturedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
});

const rb3cCard = (id: string, version: string, status = 'verified'): ClinicalRoleCardV2 => ({
  id, version,
  verification: { status, businessRole: 'biz-owner', qaRole: 'qa-owner', verifiedAt: '2026-01-02' },
} as unknown as ClinicalRoleCardV2);

test('wiring: real Pg store binds trusted reader; tenant from principal, project from works body', () => {
  const storeW = new PgPlatformStore('postgres://stub.invalid:5432/rb3c-wire') as unknown as PlatformStorePort;
  const grant = rb3cGrant(['crc-lead']);
  const policy = {
    authorize: () => undefined,
    grants: { 'op-1:proj-1': grant },
    clinicalGrant(principalArg: { actorId: string }, projectId: string) {
      // 保留 this：脱离实例调用会读不到 grants，装配必须保留 this。
      return (this as unknown as { grants: Record<string, typeof grant> }).grants[`${principalArg.actorId}:${projectId}`];
    },
  } as unknown as PlatformPolicy;
  const trusted = buildRunAuthorizationTrusted(storeW, policy, [rb3cCard('crc-lead', 'v2')]);
  assert.ok(trusted !== undefined, '真 PgPlatformStore 可生成受信绑定');
  assert.notEqual(bindPgRunAuthorizationWriter(storeW as unknown as object, trusted), undefined);
  assert.equal(pgRunAuthorizationReadyForIssue(storeW), true);
  const verdict: RunAuthorizationVerdict = {};
  new RunRepository(storeW).createStep(app, {}, 'op-1', null, 'w1', {}, 'run-wire-ok', {
    principal: principal(), formationRoleId: 'crc-lead', verdict,
  });
  assert.equal(verdict.denial, undefined);
  const row = backend.auths.get('run-wire-ok') as Record<string, string>;
  assert.equal(row.role, 'crc-lead');
  assert.equal(row.role_version, 'v2');
  assert.equal(row.tenant_id, 'org-a', 'tenant 取已鉴权 principal.orgId');
  assert.equal(row.project_id, 'proj-1', 'project 取同连接 works.body.projectId');
});

test('wiring: pending cards sign only with a content-bound validation receipt; receipt-less pending stays denied', () => {
  const cards = ROLE_CARDS_V2 as unknown as readonly { id: string; version?: unknown; verification: { status: string } }[];
  const pending = cards.find((card) => card.verification.status !== 'verified');
  assert.ok(pending !== undefined, '公开 role-cards 目录必须含未核签卡');
  assert.equal(pending.verification.status, 'pending', '回执不冒签业务/QA 核验，状态仍为 pending');
  // 无回执的未签卡（改 id 即内容摘要变化，不匹配任何已签发回执）；授权覆盖它，保证拒绝只来自缺回执。
  const noReceiptCard = { ...pending, id: 'test.pending-noreceipt' } as unknown as ClinicalRoleCardV2;
  const storeP = new PgPlatformStore('postgres://stub.invalid:5432/rb3c-pending') as unknown as PlatformStorePort;
  const policy = {
    authorize: () => undefined,
    clinicalGrant: () => rb3cGrant([pending.id, noReceiptCard.id]),
  } as unknown as PlatformPolicy;
  configureRunAuthorization(storeP, policy);
  assert.equal(pgRunAuthorizationReadyForIssue(storeP), true, '真实 Pg store 已受控装配');
  const verdict: RunAuthorizationVerdict = {};
  new RunRepository(storeP).createStep(app, {}, 'op-1', null, 'w1', {}, 'run-wire-pending', {
    principal: principal(), formationRoleId: pending.id, verdict,
  });
  // 2026-12-26 契约：确定性验证套件签发且与卡内容摘要绑定的回执可放行生产；卡本身仍为 pending。
  assert.equal(verdict.denial, undefined, '内容摘要绑定回执通过生产判定');
  const signed = backend.auths.get('run-wire-pending') as Record<string, string>;
  assert.equal(signed.role, pending.id);
  assert.equal(signed.role_version, String(pending.version));

  // 无回执的未签卡仍恒拒（只拒学习，保留 run，不冒签）。
  const storeN = new PgPlatformStore('postgres://stub.invalid:5432/rb3c-noreceipt') as unknown as PlatformStorePort;
  const trusted = buildRunAuthorizationTrusted(storeN, policy, [noReceiptCard]);
  assert.notEqual(bindPgRunAuthorizationWriter(storeN as unknown as object, trusted), undefined);
  const denied: RunAuthorizationVerdict = {};
  new RunRepository(storeN).createStep(app, {}, 'op-1', null, 'w1', {}, 'run-wire-noreceipt', {
    principal: principal(), formationRoleId: noReceiptCard.id, verdict: denied,
  });
  assert.deepEqual(denialOfVerdict(denied), ['NO_QUALIFICATION', 'version-missing']);
  assert.equal(backend.runs.has('run-wire-noreceipt'), true, '只拒学习保留 run');
  assert.equal(backend.auths.has('run-wire-noreceipt'), false, '绝不冒签');
});

test('wiring: explicit no-grant and unknown card are learning-only denials keeping the run', () => {
  const storeG = new PgPlatformStore('postgres://stub.invalid:5432/rb3c-deny') as unknown as PlatformStorePort;
  const denyingPolicy = {
    authorize: () => undefined,
    clinicalGrant: () => { throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED'); },
  } as unknown as PlatformPolicy;
  const trusted = buildRunAuthorizationTrusted(storeG, denyingPolicy, [rb3cCard('crc-lead', 'v2')]);
  assert.ok(trusted !== undefined);
  bindPgRunAuthorizationWriter(storeG as unknown as object, trusted);
  const repoG = new RunRepository(storeG);
  const verdict: RunAuthorizationVerdict = {};
  repoG.createStep(app, {}, 'op-1', null, 'w1', {}, 'run-wire-nogrant', {
    principal: principal(), formationRoleId: 'crc-lead', verdict,
  });
  assert.deepEqual(denialOfVerdict(verdict), ['NO_QUALIFICATION', 'grant-missing']);
  assert.equal(backend.runs.has('run-wire-nogrant'), true);
  assert.equal(backend.auths.has('run-wire-nogrant'), false);
  const verdict2: RunAuthorizationVerdict = {};
  repoG.createStep(app, {}, 'op-1', null, 'w1', {}, 'run-wire-nocard', {
    principal: principal(), formationRoleId: 'ghost-role', verdict: verdict2,
  });
  assert.deepEqual(denialOfVerdict(verdict2), ['NO_QUALIFICATION', 'version-missing']);
  assert.equal(backend.runs.has('run-wire-nocard'), true);
  assert.equal(backend.auths.has('run-wire-nocard'), false);
});

test('wiring: repeated configuration never replaces the first trusted binding', () => {
  const storeD = new PgPlatformStore('postgres://stub.invalid:5432/rb3c-dup') as unknown as PlatformStorePort;
  assert.equal(bindPgRunAuthorizationWriter(storeD as unknown as object, trustedOf()) !== undefined, true);
  const policy = {
    authorize: () => undefined,
    clinicalGrant: () => { throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED'); },
  } as unknown as PlatformPolicy;
  configureRunAuthorization(storeD, policy);
  configureRunAuthorization(storeD, policy);
  const verdict: RunAuthorizationVerdict = {};
  new RunRepository(storeD).createStep(app, {}, 'op-1', null, 'w1', {}, 'run-wire-dup', {
    principal: principal(), formationRoleId: 'crc-lead', verdict,
  });
  assert.equal(verdict.denial, undefined, '首绑 trusted（固定 tenant/deps）仍生效，未被覆盖');
  const row = backend.auths.get('run-wire-dup') as Record<string, string>;
  assert.equal(row.tenant_id, 'tenant-a');
  assert.equal(row.role_version, 'v2');
});

test('wiring: non-Pg store keeps the legacy path untouched', () => {
  const calls: string[] = [];
  const legacyStore = {
    transaction: (fn: () => unknown) => fn(),
    runInsert: (record: RunRecord) => { calls.push(`runInsert:${record.runId}`); },
    inputInsert: () => { calls.push('inputInsert'); },
    outboxEnqueue: () => { calls.push('outbox'); },
    audit: () => { calls.push('audit'); },
    activeRunForWork: () => undefined,
    activeRunForDirectory: () => undefined,
    workGet: () => undefined,
  } as unknown as PlatformStorePort;
  configureRunAuthorization(legacyStore, {
    authorize: () => undefined,
    clinicalGrant: () => rb3cGrant(['crc-lead']),
  } as unknown as PlatformPolicy);
  assert.equal(pgRunAuthorizationReadyForIssue(legacyStore), false);
  const record = new RunRepository(legacyStore).create(app, {}, 'op-1', null, null, {}, 'run-wire-nonpg');
  assert.equal(record.runId, 'run-wire-nonpg');
  assert.deepEqual(calls, ['runInsert:run-wire-nonpg', 'inputInsert', 'outbox', 'audit']);
});

test('wiring: real reader errors propagate and roll back the create transaction', () => {
  const storeE = new PgPlatformStore('postgres://stub.invalid:5432/rb3c-err') as unknown as PlatformStorePort;
  const errorPolicy = {
    authorize: () => undefined,
    clinicalGrant: () => { throw new Error('directory unavailable'); },
  } as unknown as PlatformPolicy;
  const trusted = buildRunAuthorizationTrusted(storeE, errorPolicy, [rb3cCard('crc-lead', 'v2')]);
  assert.ok(trusted !== undefined);
  bindPgRunAuthorizationWriter(storeE as unknown as object, trusted);
  const repoE = new RunRepository(storeE);
  const rolledBefore = backend.rolledBack;
  let thrown: unknown;
  try {
    repoE.createStep(app, {}, 'op-1', null, 'w1', {}, 'run-wire-err', {
      principal: principal(), formationRoleId: 'crc-lead', verdict: {},
    });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error && thrown.message !== '', '真实异常必须上抛');
  assert.ok(backend.rolledBack > rolledBefore, '真实异常回滚不吞');
  assert.equal(backend.runs.has('run-wire-err'), false);
  assert.equal(backend.auths.has('run-wire-err'), false);
  backend.works.set('w-bad', { work_id: 'w-bad', project_id: 'proj-1', body: '{not-json' });
  assert.throws(
    () => trusted!.projectIdOf({ runId: 'run-wire-badjson', workId: 'w-bad' } as unknown as RunRecord),
    /works body is not valid JSON/,
  );
  assert.equal(
    trusted!.projectIdOf({ runId: 'run-wire-frozen', workId: 'w1', knowledge: { projectId: 'other' } } as unknown as RunRecord),
    '',
    '冻结项目与真实 works 项目不符即拒学习',
  );
  assert.equal(
    trusted!.projectIdOf({ runId: 'run-wire-match', workId: 'w1', knowledge: { projectId: 'proj-1' } } as unknown as RunRecord),
    'proj-1',
  );
});

/** DEC1C3D2B1：可信重验（固定同连接读真 run + 首绑 tenant/project/deps，不信实例覆盖与调用方输入）。 */
const rb3dTrusted = (over: { deps?: RunAuthorizerDeps } = {}): Parameters<typeof bindPgRunAuthorizationWriter>[1] => ({
  tenantIdOf: (p: AuthorizationPrincipal) => (typeof p.orgId === 'string' ? p.orgId : ''),
  deps: over.deps ?? deps(),
  projectIdOf: (run: RunRecord) => {
    const workId = (run as { workId?: unknown }).workId;
    if (typeof workId !== 'string' || workId === '') return '';
    const work = backend.works.get(workId);
    return work === undefined ? '' : String(work.project_id);
  },
});
const rb3dDenial = (fn: () => unknown): [string, string] => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof RunAuthorizationError, '必须为 RunAuthorizationError');
    return [error.code, error.denial ?? ''];
  }
  assert.fail('必须拒绝');
};
const rb3dStore = (over: { deps?: RunAuthorizerDeps } = {}): PlatformStorePort => {
  const storeX = new PgPlatformStore('postgres://stub.invalid:5432/rb3d') as unknown as PlatformStorePort;
  assert.notEqual(bindPgRunAuthorizationWriter(storeX as unknown as object, rb3dTrusted(over)), undefined);
  return storeX;
};
const rb3dIssue = (storeX: PlatformStorePort, runId: string, workId: string): void => {
  const verdict: RunAuthorizationVerdict = {};
  new RunRepository(storeX).createStep(app, {}, 'op-1', null, workId, {}, runId, {
    principal: principal(), formationRoleId: 'crc-lead', verdict,
  });
  assert.equal(verdict.denial, undefined, `issue ${runId}`);
};

test('RB3D: trusted recheck reads real run from bound connection despite overridden runGet/connection', () => {
  backend.seedWork('w-rb3d-ok', 'proj-1');
  const s = rb3dStore();
  rb3dIssue(s, 'run-rb3d-ok', 'w-rb3d-ok');
  (s as unknown as { runGet: () => unknown }).runGet = () => ({ runId: 'forged', workId: 'forged' });
  (s as unknown as { connection: unknown }).connection = { prepare: () => { throw new Error('hijacked connection'); } };
  const snap = runAuthorizationRecheckTrusted(s, { runId: 'run-rb3d-ok', principal: principal() });
  assert.equal(snap.runId, 'run-rb3d-ok');
  assert.equal(snap.actorId, 'op-1');
  assert.equal(snap.projectId, 'proj-1');
  assert.equal(snap.roleVersion, 'v2');
});

test('RB3D: trusted recheck never falls back to original project when real project missing or empty', () => {
  backend.seedWork('w-rb3d-p', 'proj-1');
  const s = rb3dStore();
  rb3dIssue(s, 'run-rb3d-p', 'w-rb3d-p');
  backend.works.set('w-rb3d-p', { work_id: 'w-rb3d-p', project_id: '', body: JSON.stringify({ projectId: '' }) });
  assert.deepEqual(rb3dDenial(() => runAuthorizationRecheckTrusted(s, {
    runId: 'run-rb3d-p', principal: principal(),
  })), ['NO_QUALIFICATION', 'blank-input']);
  backend.works.delete('w-rb3d-p');
  assert.deepEqual(rb3dDenial(() => runAuthorizationRecheckTrusted(s, {
    runId: 'run-rb3d-p', principal: principal(),
  })), ['NO_QUALIFICATION', 'blank-input']);
});

test('RB3D: trusted recheck denies a different actor and rejects unbound/missing-trusted stores', () => {
  backend.seedWork('w-rb3d-a', 'proj-1');
  const s = rb3dStore();
  rb3dIssue(s, 'run-rb3d-a', 'w-rb3d-a');
  assert.deepEqual(rb3dDenial(() => runAuthorizationRecheckTrusted(s, {
    runId: 'run-rb3d-a', principal: principal({ actorId: 'op-2' }),
  })), ['NO_QUALIFICATION', 'proxy']);
  const unbound = {} as PlatformStorePort;
  assert.throws(() => runAuthorizationRecheckTrusted(unbound, { runId: 'run-rb3d-a', principal: principal() }),
    /requires a real PgPlatformStore instance bound at construction/);
  const noTrusted = new PgPlatformStore('postgres://stub.invalid:5432/rb3d-notrust') as unknown as PlatformStorePort;
  assert.notEqual(bindPgRunAuthorizationWriter(noTrusted as unknown as object), undefined);
  assert.throws(() => runAuthorizationRecheckTrusted(noTrusted, { runId: 'run-rb3d-a', principal: principal() }),
    /requires trusted RA1 readers bound once at initialization/);
});

test('RB3D: trusted recheck honors version change and revocation; legacy writer recheck unchanged', () => {
  backend.seedWork('w-rb3d-r', 'proj-1');
  let roleVersion = 'v2';
  const mutableDeps = deps({ roleVersionOf: (role: string) => (role === 'crc-lead' ? roleVersion : undefined) });
  const s = rb3dStore({ deps: mutableDeps });
  rb3dIssue(s, 'run-rb3d-r', 'w-rb3d-r');
  roleVersion = 'v3';
  assert.deepEqual(rb3dDenial(() => runAuthorizationRecheckTrusted(s, {
    runId: 'run-rb3d-r', principal: principal(),
  })), ['NO_QUALIFICATION', 'version-conflict']);
  roleVersion = 'v2';
  const writer = pgRunAuthorizationWriter(s);
  assert.ok(writer !== undefined);
  const legacy = writer!.recheckForRun({
    run: { runId: 'run-rb3d-r', projectId: 'proj-1' } as unknown as RunRecord,
    tenantId: 'org-a', principal: principal(), deps: mutableDeps,
  });
  assert.equal(legacy.runId, 'run-rb3d-r');
  writer!.revoke({ runId: 'run-rb3d-r', tenantId: 'org-a', revokedBy: 'op-1', deps: mutableDeps });
  assert.deepEqual(rb3dDenial(() => runAuthorizationRecheckTrusted(s, {
    runId: 'run-rb3d-r', principal: principal(),
  })), ['NO_QUALIFICATION', 'grant-missing']);
});

test('RB3CR: trusted configure after an untrusted first bind is rejected explicitly and keeps state', () => {
  const storeL = new PgPlatformStore('postgres://stub.invalid:5432/rb3c-late') as unknown as PlatformStorePort;
  const first = bindPgRunAuthorizationWriter(storeL as unknown as object);
  assert.notEqual(first, undefined, '旧空绑无 trusted 可绑定并重取');
  assert.equal(bindPgRunAuthorizationWriter(storeL as unknown as object), first, '无 trusted 重取兼容返回同一写入器');
  assert.equal(pgRunAuthorizationReadyForIssue(storeL), false, '空绑不得视为已受信');
  const policy = {
    authorize: () => undefined,
    clinicalGrant: () => rb3cGrant(['crc-lead']),
  } as unknown as PlatformPolicy;
  assert.throws(
    () => configureRunAuthorization(storeL, policy),
    /already bound without trusted readers/,
    '先无 trusted 后带 trusted 必须显式拒启动',
  );
  assert.equal(pgRunAuthorizationReadyForIssue(storeL), false, '拒后仍未绑定 trusted');
  assert.equal(bindPgRunAuthorizationWriter(storeL as unknown as object), first, '拒后既有绑定未被替换');
  const trusted = buildRunAuthorizationTrusted(storeL, policy, [rb3cCard('crc-lead', 'v2')]);
  assert.equal(pgRunAuthorizationReadyForIssue(storeL), false);
  assert.throws(
    () => bindPgRunAuthorizationWriter(storeL as unknown as object, trusted),
    /already bound without trusted readers/,
  );
  assert.equal(pgRunAuthorizationReadyForIssue(storeL), false);
  const verdict: RunAuthorizationVerdict = {};
  new RunRepository(storeL).createStep(app, {}, 'op-1', null, 'w1', {}, 'run-late-bind', {
    principal: principal(), formationRoleId: 'crc-lead', verdict,
  });
  assert.equal(verdict.denial, undefined, '拒后旧路径语义不变（不签发）');
  assert.equal(backend.runs.has('run-late-bind'), true);
  assert.equal(backend.auths.has('run-late-bind'), false, '拒后零授权原件');
});

test('RB3CR: fresh configure regression binds once; 11 pending cards stay pending and sign only via receipts', () => {
  const cards = ROLE_CARDS_V2 as unknown as readonly { id: string; version?: unknown; verification: { status: string } }[];
  assert.equal(cards.length, 11, '公开 role-cards 目录 11 卡');
  assert.equal(cards.every((card) => card.verification.status !== 'verified'), true, '11 卡仍全为 pending');
  const storeR = new PgPlatformStore('postgres://stub.invalid:5432/rb3c-fresh') as unknown as PlatformStorePort;
  const policy = {
    authorize: () => undefined,
    clinicalGrant: () => rb3cGrant([cards[0].id]),
  } as unknown as PlatformPolicy;
  configureRunAuthorization(storeR, policy);
  assert.equal(pgRunAuthorizationReadyForIssue(storeR), true, '正常首配生效');
  configureRunAuthorization(storeR, policy);
  assert.equal(pgRunAuthorizationReadyForIssue(storeR), true, '已受信重复配置幂等不抛');
  const verdict: RunAuthorizationVerdict = {};
  new RunRepository(storeR).createStep(app, {}, 'op-1', null, 'w1', {}, 'run-fresh-cfg', {
    principal: principal(), formationRoleId: cards[0].id, verdict,
  });
  assert.equal(verdict.denial, undefined, '内容摘要绑定回执放行生产');
  const row = backend.auths.get('run-fresh-cfg') as Record<string, string>;
  assert.equal(row.role, cards[0].id);
  assert.equal(row.role_version, String(cards[0].version));
});

test('RB3CR: trusted binding passes real principal kind/role to clinicalGrant', () => {
  const storeT = new PgPlatformStore('postgres://stub.invalid:5432/rb3c-principal') as unknown as PlatformStorePort;
  let seen: { kind: unknown; role: unknown; actorId: unknown } | undefined;
  const policy = {
    authorize: () => undefined,
    clinicalGrant(principalArg: { kind: string; role?: string; actorId: string }, projectId: string) {
      seen = { kind: principalArg.kind, role: principalArg.role, actorId: principalArg.actorId };
      return projectId === 'proj-1' ? rb3cGrant(['crc-lead']) : undefined;
    },
  } as unknown as PlatformPolicy;
  const trusted = buildRunAuthorizationTrusted(storeT, policy, [rb3cCard('crc-lead', 'v2')]);
  assert.notEqual(bindPgRunAuthorizationWriter(storeT as unknown as object, trusted), undefined);
  const authed = { ...principal(), role: 'operator' } as unknown as AuthorizationPrincipal;
  const verdict: RunAuthorizationVerdict = {};
  new RunRepository(storeT).createStep(app, {}, 'op-1', null, 'w1', {}, 'run-principal', {
    principal: authed, formationRoleId: 'crc-lead', verdict,
  });
  assert.equal(verdict.denial, undefined);
  assert.deepEqual(seen, { kind: 'operator', role: 'operator', actorId: 'op-1' }, '主体方法收到真实 kind/role');
  const row = backend.auths.get('run-principal') as Record<string, string>;
  assert.equal(row.actor_id, 'op-1');
  assert.equal(row.role, 'crc-lead');
  assert.equal(row.role_version, 'v2');
});
