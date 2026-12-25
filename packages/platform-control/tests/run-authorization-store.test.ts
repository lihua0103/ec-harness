/** DEC1C3RB2AR：run-authorization-store 无库测试（两段，不连任何数据库）。
 *  A 段：Node registerHooks 把 pg-connection 换成纯内存桩（仿 EL03B5R3 final-receipt-fence 范式），
 *  构造真实 PgPlatformStore，正向覆盖组合入口 runInsertAndAuthorize：真实原始插入恰一才签发原件
 *  +审计、旧 run 重插拒、插入/审计失败与受信读者异常整体回滚、RB2AR2X：请求侧回调/快照注入无入口
 *  （冻结同 run 假快照篡换无效）、冻结同 run 假主体/假岗仅拒学习（run 保留零授权零审计）、调用方
 *  换绑假读者无效、伪对象拒绑定、绑定写入器撤回/重验。
 *  B 段：合成 PgConnection 假件直测撤回/重验原子操作与固定文案不泄露。
 *  夹具全部为合成标识，不含患者个人信息或真实业务数据。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { RunAuthorizationError, createRunAuthorizer } from '../src/identity/run-authorization.js';
import type { AuthorizationPrincipal, DirectoryClinicalGrant, RunAuthorizerDeps } from '../src/identity/run-authorization.js';
import type {
  PgRunAuthorizationWriter,
  RunAuthorizationStoreRecheckInput,
  RunAuthorizationStoreRevokeInput,
} from '../src/identity/run-authorization-store.js';
import type { RunRecord } from '../src/store.js';

const NOW = '2026-01-15T00:00:00.000Z';

/** A 段桩：加载生产模块前把唯一底层连接导入换成纯内存桩；阻断真实 pg-connection/worker 加载。 */
const MOCK_PG_CONNECTION_SOURCE = `
export let backendFactory = null;
export function __setMockBackendFactory(factory) { backendFactory = factory; }
export class PgConnection {
  constructor(connectionString, options) {
    if (typeof backendFactory !== 'function') throw new Error('DEC1C3RB2AR mock backend not configured');
    this.__rb2arBackend = backendFactory(connectionString, options);
  }
  get migratedControlSchema() { return false; }
  prepare(sql) { return this.__rb2arBackend.prepare(sql); }
  exec(sql) { if (this.__rb2arBackend && typeof this.__rb2arBackend.exec === 'function') this.__rb2arBackend.exec(sql); }
  transaction(action) { return this.__rb2arBackend.transaction(action); }
  close() { if (this.__rb2arBackend && typeof this.__rb2arBackend.close === 'function') this.__rb2arBackend.close(); }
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
      throw new Error(`DEC1C3RB2AR blocked non-target pg-connection import: ${specifier} from ${parent}`);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === MOCK_PG_CONNECTION_URL) {
      return { format: 'module', source: MOCK_PG_CONNECTION_SOURCE, shortCircuit: true };
    }
    if (/\/src\/pg\/pg-connection\.(?:ts|js)$/.test(url) || /pg-connection-worker\.mjs$/.test(url)) {
      blockedRealConnectionLoads += 1;
      throw new Error(`DEC1C3RB2AR blocked real pg-connection load: ${url}`);
    }
    return nextLoad(url, context);
  },
});
const {
  runInsertAndAuthorize,
  runAuthorizationRevoke,
  runAuthorizationRecheckForRun,
  bindPgRunAuthorizationWriter,
  pgRunAuthorizationWriter,
} = await import('../src/identity/run-authorization-store.js');
const { PgPlatformStore, pgRunAuthorizationInsertBinding } = await import('../src/pg/pg-platform-store.js');
assert.equal(mockConnectionResolutionHits >= 1, true, 'pg-connection 桩解析必须已命中');
assert.equal(blockedRealConnectionLoads, 0, '不得加载真实 pg-connection 模块或 worker');
if (typeof pgConnectionHook?.deregister !== 'function') {
  throw new Error('DEC1C3RB2AR registerHooks deregister unavailable');
}
pgConnectionHook.deregister();

/** 可编程内存 backend：runs/run_authorizations/revocations 三张内存表 + 审计记录 + 失败注入 +
 *  事务快照回滚。目录/seed 等无关语句走兜底行（可 JSON 解析），不抛错。 */
class MockBackend {
  runs = new Map<string, { run_id: string }>();
  auths = new Map<string, Record<string, unknown>>();
  revocations = new Map<string, Record<string, unknown>>();
  auditInserts: Array<{ sql: string; params: ReadonlyArray<unknown> }> = [];
  sql: string[] = [];
  failRunInsert = false;
  failAuditAppend = false;
  committed = 0;
  rolledBack = 0;
  private depth = 0;

  prepare(sql: string) {
    const self = this;
    self.sql.push(sql);
    return {
      get(...params: unknown[]): Record<string, unknown> | undefined {
        if (sql.includes('FROM runs WHERE')) {
          return self.runs.has(String(params[0])) ? { one: 1 } : undefined;
        }
        if (sql.includes('FROM run_authorizations WHERE')) {
          const row = self.auths.get(String(params[0]));
          return row === undefined ? undefined : { ...row };
        }
        if (sql.includes('FROM run_authorization_revocations WHERE')) {
          return self.revocations.has(String(params[4])) ? { one: 1 } : undefined;
        }
        // 兜底：目录/seed/advisory 等语句，任意列名都可解析（JSON/字符串列读出 '{}'）。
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
          self.sql.push(sql);
          if (self.failRunInsert || self.runs.has(String(params[0]))) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
          }
          self.runs.set(String(params[0]), { run_id: String(params[0]) });
          return { changes: 1 };
        }
        if (sql.startsWith('INSERT INTO run_authorizations(')) {
          self.sql.push(sql);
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
          self.sql.push(sql);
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
          self.sql.push(sql);
          self.auditInserts.push({ sql, params });
          if (self.failAuditAppend) {
            throw Object.assign(new Error('audit append conflict'), { code: '55006' });
          }
          return { changes: 1 };
        }
        self.sql.push(sql);
        return { changes: 1 };
      },
    };
  }

  exec(): void { /* schema/seed DDL：内存桩吞掉 */ }

  transaction<T>(action: () => T): T {
    this.depth++;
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
    } finally {
      this.depth--;
    }
  }
}

/** A 段共享：真实 PgPlatformStore 实例 + 桩 backend（构造前经桩模块注入 backend 工厂；
 *  桩模块与 hook 解析是同一 data: URL，即 pg-platform-store 实际加载的那个连接类）。 */
const backend = new MockBackend();
const stubModule = (await import(MOCK_PG_CONNECTION_URL)) as unknown as {
  __setMockBackendFactory: (factory: (connectionString: string, options: unknown) => MockBackend) => void;
};
stubModule.__setMockBackendFactory(() => backend);
const store = new PgPlatformStore('postgres://stub.invalid:5432/runauth');

/** fixture：合成 Run/授权计划（部署侧装配 RA1 闭包的形态）。 */
const baseGrant = (over: Partial<DirectoryClinicalGrant> = {}): DirectoryClinicalGrant => ({
  subjectId: 'op-1',
  orgId: 'org-a',
  region: 'cn-north',
  projectId: 'proj-1',
  clinicalRoles: ['crc-lead', 'dm-lead'],
  source: 'directory://test/grant',
  capturedAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-02-01T00:00:00.000Z',
  ...over,
});

const principal = (over: Partial<AuthorizationPrincipal> = {}): AuthorizationPrincipal => ({
  actorId: 'op-1',
  kind: 'operator',
  orgId: 'org-a',
  region: 'cn-north',
  ...over,
});

const deps = (over: Partial<RunAuthorizerDeps> = {}): RunAuthorizerDeps => ({
  now: () => NOW,
  grantOf: () => baseGrant(),
  roleVersionOf: (role: string) => (role === 'crc-lead' ? 'v2' : undefined),
  ...over,
});

const run = (over: { runId?: string; roles?: Array<{ id: string; version: string }> } = {}): RunRecord =>
  ({
    runId: over.runId ?? 'run-1',
    appId: 'app-1',
    appVersion: '1.0.0',
    releaseDigest: 'digest-release',
    planDigest: 'digest-plan',
    inputDigest: 'digest-input',
    input: {},
    model: null,
    dispatchedThrough: null,
    result: null,
    snapshot: { state: 'pending', revision: 1 },
    createdAt: NOW,
    updatedAt: NOW,
    clinicalRoleSelection: { roles: over.roles ?? [{ id: 'crc-lead', version: 'v2' }] },
  }) as unknown as RunRecord;

/** RA1 冻结快照结构（与 identity/run-authorization.ts 的 RunAuthorizationSnapshot 同形状）。 */
type RunAuthorizationSnapshotLike = Readonly<{
  runId: string; actorId: string; projectId: string; kind: 'operator'; role: string; roleVersion: string;
  orgId?: string; region?: string; evidenceRef: string; issuedAt: string; source: string; validUntil: string;
}>;

const issueSnapshot = (runId: string, authorizerDeps: RunAuthorizerDeps = deps()): RunAuthorizationSnapshotLike =>
  createRunAuthorizer(authorizerDeps).issue({
    runId,
    projectId: 'proj-1',
    orgId: 'org-a',
    region: 'cn-north',
    clinicalRoleSelection: { roles: [{ id: 'crc-lead', version: 'v2' }] },
  }, principal());

/** 组合根可信初始化绑定物：RA1 受信读者 + 可信域 + 服务端项目解析（一次性绑定，不可换）。 */
const trustedOf = (
  over: { deps?: RunAuthorizerDeps; tenantId?: string; projectIdOf?: (run: RunRecord) => string } = {},
): { tenantId: string; deps: RunAuthorizerDeps; projectIdOf: (run: RunRecord) => string } => ({
  tenantId: over.tenantId ?? 'tenant-a',
  deps: over.deps ?? deps(),
  projectIdOf: over.projectIdOf ?? (() => 'proj-1'),
});

/** 组合根绑定主 store（一次性）：全部组合用例共用同一受信读者；换读者须另开真实实例。 */
bindPgRunAuthorizationWriter(store, trustedOf());

const denialOf = (fn: () => unknown): [string, string] => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof RunAuthorizationError);
    return [error.code, error.denial ?? ''];
  }
  throw new Error('expected RunAuthorizationError');
};

/** RB3B：组合入口结论形态断言（denied 不抛，返回结论对象）。 */
const issuedOf = (outcome: ReturnType<typeof runInsertAndAuthorize>): RunAuthorizationSnapshotLike => {
  assert.equal(outcome.kind, 'issued');
  assert.ok(outcome.snapshot !== undefined);
  return outcome.snapshot;
};
const deniedOf = (outcome: ReturnType<typeof runInsertAndAuthorize>): [string, string] => {
  assert.equal(outcome.kind, 'denied');
  assert.ok(outcome.denial instanceof RunAuthorizationError);
  return [outcome.denial.code, outcome.denial.denial ?? ''];
};

/* ============ A 段：真实 PgPlatformStore + 内存连接桩 ============ */

test('composite: real store inserts the run then persists the original and audit in one transaction', () => {
  const snapshot = issuedOf(runInsertAndAuthorize(store, run(), principal()));
  assert.equal(snapshot.kind, 'operator');
  assert.equal(snapshot.runId, 'run-1');
  assert.equal(snapshot.actorId, 'op-1');
  assert.equal(snapshot.role, 'crc-lead');
  assert.equal(snapshot.roleVersion, 'v2');
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(backend.runs.has('run-1'), 'run 行必须真实落库');
  const row = backend.auths.get('run-1') as Record<string, string>;
  assert.equal(row.actor_id, 'op-1');
  assert.equal(row.project_id, 'proj-1');
  assert.equal(row.org_id, 'org-a');
  assert.equal(row.region_id, 'cn-north');
  assert.equal(row.kind, 'operator');
  assert.equal(row.role_version, 'v2');
  assert.equal(row.tenant_id, 'tenant-a');
  assert.equal(row.recorded_at, NOW);
  assert.equal(row.recorded_by, 'op-1');
  assert.equal(backend.auditInserts.length, 1);
  assert.ok(backend.committed >= 1);
  assert.equal(backend.rolledBack, 0);
});

test('composite: old run re-insert is rejected before the insert (no backfill, nothing written)', () => {
  backend.runs.set('run-old', { run_id: 'run-old' });
  const authsBefore = backend.auths.size;
  assert.throws(
    () => runInsertAndAuthorize(store, run({ runId: 'run-old' }), principal()),
    /run already exists; re-insert and backfill are forbidden/,
  );
  assert.equal(backend.auths.size, authsBefore);
  assert.equal(backend.rolledBack >= 1, true);
  backend.runs.delete('run-old');
});

test('composite: run insert failure rolls the whole transaction back', () => {
  const authsBefore = backend.auths.size;
  backend.failRunInsert = true;
  assert.throws(() => runInsertAndAuthorize(store, run({ runId: 'run-ins-fail' }), principal()), /duplicate key/);
  backend.failRunInsert = false;
  assert.equal(backend.runs.has('run-ins-fail'), false);
  assert.equal(backend.auths.size, authsBefore);
  assert.ok(backend.rolledBack >= 1);
});

test('RB2AR2X: qualification missing keeps the new run with zero authorization and zero issue audit', () => {
  const storeNoGrant = new PgPlatformStore('postgres://stub.invalid:5432/runauth-nogrant');
  assert.ok(bindPgRunAuthorizationWriter(storeNoGrant, trustedOf({ deps: deps({ grantOf: () => undefined }) })) !== undefined);
  const authsBefore = backend.auths.size;
  const auditBefore = backend.auditInserts.length;
  const rolledBefore = backend.rolledBack;
  assert.deepEqual(
    deniedOf(runInsertAndAuthorize(storeNoGrant, run({ runId: 'run-deny' }), principal())),
    ['NO_QUALIFICATION', 'grant-missing'],
  );
  assert.equal(backend.runs.has('run-deny'), true, '无资格仅拒学习：新建 run 保留');
  assert.equal(backend.auths.size, authsBefore);
  assert.equal(backend.auditInserts.length, auditBefore, '零签发审计');
  assert.equal(backend.rolledBack, rolledBefore);
});

test('composite: audit failure after persist rolls the original and run back together', () => {
  const authsBefore = backend.auths.size;
  backend.failAuditAppend = true;
  assert.throws(() => runInsertAndAuthorize(store, run({ runId: 'run-audit-fail' }), principal()), /audit append conflict/);
  backend.failAuditAppend = false;
  assert.equal(backend.runs.has('run-audit-fail'), false);
  assert.equal(backend.auths.size, authsBefore);
  assert.ok(backend.rolledBack >= 1);
});

test('RB2AR2X: request-side snapshot/authorize injection has no entry (tamper is ignored)', () => {
  const forged = Object.freeze({ ...issueSnapshot('run-1'), actorId: 'ghost-actor', role: 'ghost-role' });
  const planShape = { authorize: () => forged, tenantId: 'tenant-a' };
  assert.throws(
    () => runInsertAndAuthorize(store, run({ runId: 'run-tamper-plan' }), planShape as unknown as AuthorizationPrincipal),
    /contract violated: principal/,
  );
  assert.equal(backend.runs.has('run-tamper-plan'), false);
  const inject = runInsertAndAuthorize as unknown as (
    store: unknown, run: RunRecord, principal: AuthorizationPrincipal, extra: unknown,
  ) => ReturnType<typeof runInsertAndAuthorize>;
  const issued = issuedOf(inject(store, run({ runId: 'run-tamper-extra' }), principal(), forged));
  assert.equal(issued.actorId, 'op-1');
  assert.equal(issued.role, 'crc-lead');
  const row = backend.auths.get('run-tamper-extra') as Record<string, string>;
  assert.equal(row.actor_id, 'op-1');
  assert.equal(row.role, 'crc-lead');
});

test('RB2AR2X: frozen same-run fake actor or fake role is learning-only refused; run kept, zero auth/audit', () => {
  const authsBefore = backend.auths.size;
  const auditBefore = backend.auditInserts.length;
  const rolledBefore = backend.rolledBack;
  assert.deepEqual(
    deniedOf(runInsertAndAuthorize(store, run({ runId: 'run-fake-actor' }), principal({ actorId: 'ghost-actor' }))),
    ['NO_QUALIFICATION', 'domain-mismatch'],
  );
  assert.equal(backend.runs.has('run-fake-actor'), true);
  assert.deepEqual(
    deniedOf(runInsertAndAuthorize(store, run({ runId: 'run-fake-role', roles: [{ id: 'ghost-role', version: 'v9' }] }), principal())),
    ['NO_QUALIFICATION', 'version-missing'],
  );
  assert.equal(backend.runs.has('run-fake-role'), true);
  assert.equal(backend.auths.size, authsBefore);
  assert.equal(backend.auditInserts.length, auditBefore);
  assert.equal(backend.rolledBack, rolledBefore);
});

test('RB2AR2X: trusted readers bind once; a later permissive bind cannot swap the verdict', () => {
  const permissive = trustedOf({ deps: deps({ grantOf: () => baseGrant({ subjectId: 'ghost-actor' }) }) });
  const again = bindPgRunAuthorizationWriter(store, permissive);
  assert.ok(again !== undefined);
  assert.equal(again === pgRunAuthorizationWriter(store), true);
  assert.deepEqual(
    deniedOf(runInsertAndAuthorize(store, run({ runId: 'run-swap' }), principal({ actorId: 'ghost-actor' }))),
    ['NO_QUALIFICATION', 'domain-mismatch'],
  );
  assert.equal(backend.runs.has('run-swap'), true);
});

test('RB2AR2X: trusted reader failure (UNAVAILABLE) rolls the inserted run back', () => {
  const storeBroken = new PgPlatformStore('postgres://stub.invalid:5432/runauth-broken');
  assert.ok(bindPgRunAuthorizationWriter(
    storeBroken,
    trustedOf({ deps: deps({ now: () => { throw new Error('clock down'); } }) }),
  ) !== undefined);
  const rolledBefore = backend.rolledBack;
  let code = '';
  try {
    runInsertAndAuthorize(storeBroken, run({ runId: 'run-unavail' }), principal());
  } catch (error) {
    code = error instanceof RunAuthorizationError ? error.code : '';
  }
  assert.equal(code, 'UNAVAILABLE');
  assert.equal(backend.runs.has('run-unavail'), false);
  assert.ok(backend.rolledBack > rolledBefore);
});

test('binding: fake objects are refused (fail-closed, no registration entry)', () => {
  assert.equal(pgRunAuthorizationInsertBinding(undefined), undefined);
  assert.equal(pgRunAuthorizationInsertBinding(null), undefined);
  assert.equal(pgRunAuthorizationInsertBinding('store'), undefined);
  assert.equal(pgRunAuthorizationInsertBinding({}), undefined);
  assert.equal(bindPgRunAuthorizationWriter({}), undefined);
  assert.equal(bindPgRunAuthorizationWriter(null), undefined);
  assert.equal(pgRunAuthorizationWriter(undefined), undefined);
  assert.equal(pgRunAuthorizationWriter('store'), undefined);
  assert.throws(() => runInsertAndAuthorize({}, run(), principal()), /real PgPlatformStore/);
  assert.throws(
    () => bindPgRunAuthorizationWriter(new PgPlatformStore('postgres://stub.invalid:5432/runauth-bad'), trustedOf({ tenantId: '  ' })),
    /trusted binding contract/,
  );
  const storeUnbound = new PgPlatformStore('postgres://stub.invalid:5432/runauth-unbound');
  assert.ok(bindPgRunAuthorizationWriter(storeUnbound) !== undefined, '未绑 trusted 仍可撤回/重验');
  assert.throws(
    () => runInsertAndAuthorize(storeUnbound, run({ runId: 'run-no-trusted' }), principal()),
    /bound once at initialization/,
  );
  assert.equal(backend.runs.has('run-no-trusted'), false);
});

test('binding: writer on the real store revokes once and recheck denies after revocation', () => {
  const writer = bindPgRunAuthorizationWriter(store);
  assert.ok(writer !== undefined);
  assert.equal(writer.connection === pgRunAuthorizationInsertBinding(store)?.connection, true);
  const revokeInput: RunAuthorizationStoreRevokeInput = { runId: 'run-1', tenantId: 'tenant-a', revokedBy: 'op-1', reason: 'review withdrawn', deps: deps() };
  const auditBefore = backend.auditInserts.length;
  writer.revoke(revokeInput);
  assert.equal(backend.revocations.get('run-1')?.revoked_by, 'op-1');
  assert.ok(backend.auditInserts.length >= auditBefore + 1);
  assert.throws(() => writer.revoke(revokeInput), /already revoked/);
  const recheckInput: RunAuthorizationStoreRecheckInput = { run: run(), tenantId: 'tenant-a', principal: principal(), deps: deps() };
  assert.deepEqual(denialOf(() => writer.recheckForRun(recheckInput)), ['NO_QUALIFICATION', 'grant-missing']);
});

/* ============ B 段：合成连接假件直测原子操作 ============ */

/** B 段假件：按 SQL 形状分派；事务带快照回滚；审计记录可注入失败。 */
class FakePgConnection {
  runs = new Map<string, { readonly run_id: string }>();
  auths = new Map<string, Record<string, unknown>>();
  revocations = new Map<string, Record<string, unknown>>();
  auditInserts: Array<{ sql: string; params: ReadonlyArray<unknown> }> = [];
  writes: Array<{ sql: string; depth: number }> = [];
  failAuditAppend = false;
  rolledBack = 0;
  private depth = 0;

  transaction<T>(action: () => T): T {
    this.depth++;
    const authSnap = new Map(this.auths);
    const revSnap = new Map(this.revocations);
    const auditLen = this.auditInserts.length;
    const writesLen = this.writes.length;
    try {
      const result = action();
      return result;
    } catch (error) {
      this.rolledBack++;
      this.auths = authSnap;
      this.revocations = revSnap;
      this.auditInserts.length = auditLen;
      this.writes.length = writesLen;
      throw error;
    } finally {
      this.depth--;
    }
  }

  prepare(sql: string) {
    const self = this;
    return {
      get(...params: unknown[]): Record<string, unknown> | undefined {
        if (sql.includes('FROM run_authorizations WHERE')) {
          const row = self.auths.get(String(params[0]));
          return row === undefined ? undefined : { ...row };
        }
        if (sql.includes('FROM run_authorization_revocations WHERE')) {
          return self.revocations.has(String(params[4])) ? { one: 1 } : undefined;
        }
        return { one: 1, sequence: 1, locked: 1, body: '{}' };
      },
      all(): Array<Record<string, unknown>> {
        return [];
      },
      run(...params: unknown[]): { changes: number } {
        self.writes.push({ sql, depth: self.depth });
        if (sql.includes('audit')) {
          self.auditInserts.push({ sql, params });
          if (self.failAuditAppend) throw Object.assign(new Error('audit append conflict'), { code: '55006' });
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
        return { changes: 1 };
      },
    };
  }
}

const asConn = (fake: FakePgConnection): PgConnection => fake as unknown as PgConnection;

/** 直接按 el-09 列清单种入一条冻结原件（与组合入口产物同形状）。 */
const seedRow = (fake: FakePgConnection, over: Partial<Record<string, string>> = {}): void => {
  fake.auths.set('run-1', {
    run_id: 'run-1', actor_id: 'op-1', project_id: 'proj-1', org_id: 'org-a', region_id: 'cn-north',
    kind: 'operator', role: 'crc-lead', role_version: 'v2', evidence_ref: 'runauth:seed', issued_at: NOW,
    source: 'directory://test/grant', valid_until: '2026-02-01T00:00:00.000Z', tenant_id: 'tenant-a',
    recorded_at: NOW, recorded_by: 'op-1', ...over,
  });
};

const revokeInput = (over: Partial<RunAuthorizationStoreRevokeInput> = {}): RunAuthorizationStoreRevokeInput => ({
  runId: 'run-1',
  tenantId: 'tenant-a',
  revokedBy: 'op-1',
  deps: deps(),
  ...over,
});

const recheckInput = (over: Partial<RunAuthorizationStoreRecheckInput> = {}): RunAuthorizationStoreRecheckInput => ({
  run: run(),
  tenantId: 'tenant-a',
  principal: principal(),
  deps: deps(),
  ...over,
});

test('B revoke: appends the revocation row and audit in one transaction, scope copied from the original', () => {
  const fake = new FakePgConnection();
  seedRow(fake);
  const writesBefore = fake.writes.length;
  runAuthorizationRevoke(asConn(fake), revokeInput({ reason: 'review withdrawn' }));
  const row = fake.revocations.get('run-1') as Record<string, string>;
  assert.equal(row.run_id, 'run-1');
  assert.equal(row.tenant_id, 'tenant-a');
  assert.equal(row.project_id, 'proj-1');
  assert.equal(row.org_id, 'org-a');
  assert.equal(row.region_id, 'cn-north');
  assert.equal(row.reason, 'review withdrawn');
  assert.equal(row.revoked_at, NOW);
  assert.ok(String(row.revocation_id).length > 0);
  assert.equal(fake.auditInserts.length, 1);
  assert.ok(fake.writes.slice(writesBefore).every((write) => write.depth >= 1));
  assert.equal(fake.rolledBack, 0);
});

test('B revoke: missing original, duplicate, cross-tenant each reject with nothing written', () => {
  const bare = new FakePgConnection();
  assert.throws(() => runAuthorizationRevoke(asConn(bare), revokeInput()), /existing frozen original/);
  assert.equal(bare.revocations.size, 0);
  assert.equal(bare.auditInserts.length, 0);

  const seeded = new FakePgConnection();
  seedRow(seeded);
  runAuthorizationRevoke(asConn(seeded), revokeInput());
  assert.throws(() => runAuthorizationRevoke(asConn(seeded), revokeInput()), /already revoked/);
  assert.equal(seeded.revocations.size, 1);

  const crossTenant = new FakePgConnection();
  seedRow(crossTenant);
  assert.throws(() => runAuthorizationRevoke(asConn(crossTenant), revokeInput({ tenantId: 'tenant-b' })), /tenant scope mismatch/);
  assert.equal(crossTenant.revocations.size, 0);
  assert.equal(crossTenant.auditInserts.length, 0);
});

test('B revoke: audit failure rolls the revocation and audit back together', () => {
  const fake = new FakePgConnection();
  seedRow(fake);
  fake.failAuditAppend = true;
  assert.throws(() => runAuthorizationRevoke(asConn(fake), revokeInput()), /audit append conflict/);
  assert.ok(fake.rolledBack >= 1);
  assert.equal(fake.revocations.size, 0);
  assert.equal(fake.auditInserts.length, 0);
});

test('B revoke: trusted clock failure is UNAVAILABLE and nothing is written', () => {
  const fake = new FakePgConnection();
  seedRow(fake);
  const broken = deps({ now: () => { throw new Error('clock down'); } });
  let raised: unknown;
  try {
    runAuthorizationRevoke(asConn(fake), revokeInput({ deps: broken }));
  } catch (error) {
    raised = error;
  }
  assert.ok(raised instanceof RunAuthorizationError);
  assert.equal((raised as RunAuthorizationError).code, 'UNAVAILABLE');
  assert.equal(fake.revocations.size, 0);
});

test('B recheck: returns the frozen original read-only with zero writes', () => {
  const fake = new FakePgConnection();
  seedRow(fake);
  const writesBefore = fake.writes.length;
  const snapshot = runAuthorizationRecheckForRun(asConn(fake), recheckInput());
  assert.equal(snapshot.runId, 'run-1');
  assert.equal(snapshot.actorId, 'op-1');
  assert.equal(snapshot.roleVersion, 'v2');
  assert.equal(snapshot.issuedAt, NOW);
  assert.equal(fake.writes.length, writesBefore);
});

test('B recheck: history without an original denies grant-missing with zero writes', () => {
  const fake = new FakePgConnection();
  assert.deepEqual(
    denialOf(() => runAuthorizationRecheckForRun(asConn(fake), recheckInput({ run: run({ runId: 'run-legacy' }) }))),
    ['NO_QUALIFICATION', 'grant-missing'],
  );
  assert.equal(fake.writes.length, 0);
  assert.equal(fake.auths.size, 0);
});

test('B recheck: revoked, cross-tenant, cross-run and foreign-project usages deny', () => {
  const revoked = new FakePgConnection();
  seedRow(revoked);
  runAuthorizationRevoke(asConn(revoked), revokeInput());
  assert.deepEqual(denialOf(() => runAuthorizationRecheckForRun(asConn(revoked), recheckInput())), ['NO_QUALIFICATION', 'grant-missing']);

  const cross = new FakePgConnection();
  seedRow(cross);
  assert.deepEqual(
    denialOf(() => runAuthorizationRecheckForRun(asConn(cross), recheckInput({ tenantId: 'tenant-b' }))),
    ['NO_QUALIFICATION', 'snapshot-mismatch'],
  );
  assert.deepEqual(
    denialOf(() => runAuthorizationRecheckForRun(asConn(cross), recheckInput({ run: run({ runId: 'run-2' }) }))),
    ['NO_QUALIFICATION', 'grant-missing'],
  );
  assert.deepEqual(
    denialOf(() => runAuthorizationRecheckForRun(asConn(cross), recheckInput({ projectId: 'proj-9' }))),
    ['NO_QUALIFICATION', 'snapshot-mismatch'],
  );
  const ok = runAuthorizationRecheckForRun(asConn(cross), recheckInput({ projectId: 'proj-1' }));
  assert.equal(ok.projectId, 'proj-1');
});

test('B recheck: RA1 verdicts pass through (replaced version, expired window, wrong principal, missing grant)', () => {
  const fake = new FakePgConnection();
  seedRow(fake);
  assert.deepEqual(
    denialOf(() => runAuthorizationRecheckForRun(asConn(fake), recheckInput({ deps: deps({ roleVersionOf: () => 'v3' }) }))),
    ['NO_QUALIFICATION', 'version-conflict'],
  );
  assert.deepEqual(
    denialOf(() => runAuthorizationRecheckForRun(asConn(fake), recheckInput({ deps: deps({ now: () => '2026-02-15T00:00:00.000Z' }) }))),
    ['NO_QUALIFICATION', 'grant-expired'],
  );
  assert.deepEqual(
    denialOf(() => runAuthorizationRecheckForRun(asConn(fake), recheckInput({ principal: principal({ actorId: 'op-2' }) }))),
    ['NO_QUALIFICATION', 'proxy'],
  );
  assert.deepEqual(
    denialOf(() => runAuthorizationRecheckForRun(asConn(fake), recheckInput({ deps: deps({ grantOf: () => undefined }) }))),
    ['NO_QUALIFICATION', 'grant-missing'],
  );
});

test('B errors: fixed denial messages never leak directory sources or actor identities', () => {
  const fake = new FakePgConnection();
  seedRow(fake);
  const messages: string[] = [];
  const collect = (fn: () => unknown): void => {
    try {
      fn();
    } catch (error) {
      messages.push(error instanceof Error ? error.message : String(error));
    }
  };
  collect(() => runAuthorizationRecheckForRun(asConn(fake), recheckInput({ deps: deps({ grantOf: () => undefined }) })));
  collect(() => runAuthorizationRevoke(asConn(fake), revokeInput({ tenantId: 'tenant-b' })));
  assert.ok(messages.length >= 2);
  for (const message of messages) {
    assert.ok(!message.includes('directory://'));
    assert.ok(!message.includes('op-1'));
    assert.ok(!message.includes('org-a'));
  }
});
