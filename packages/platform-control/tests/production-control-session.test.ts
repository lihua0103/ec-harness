/** 受限控制存储的离线回归。真实的角色、策略和可见性由隔离 PostgreSQL 联测验证。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { openControlStore } from '../src/bootstrap.js';
import { PgConnection, type PgRow } from '../src/pg/pg-connection.js';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import type { SyncBridge } from '../src/pg/pg-sync-bridge.js';
import { PlatformStore } from '../src/store.js';
import { ProjectProfileStore } from '../src/project/profile.js';
import { currentProjectPreference } from '../src/project/activation.js';
import { openCandidateProvenanceStore } from '../src/delivery/candidate-provenance-store.js';
import { openReadinessStore } from '../src/delivery/readiness-store.js';
import { createPgAuthoritativeBindingRegistry } from '../src/pg/store/knowledge-authoritative-binding.js';
import { findIdempotent } from '../src/api-data/idempotency-store.js';
import { ensureRunCommandIntentColumns, runCommandUnknowns } from '../src/command-outbox-store.js';
import { assetImpactActionsOf } from '../src/enterprise/asset-impact.js';
import { listRetentionPolicies } from '../src/ops/retention-policy.js';
import { rollbackWindowOf } from '../src/cutover/rollback-window.js';
import { latestRestoreDrill } from '../src/cutover/restore-drill.js';
import { runInTenantTransaction } from '../src/tenant-transaction.js';

const target = 'postgresql://example.invalid/control';
const orgId = 'syn-tenant-1';
const orgRequired = { code: 'CONTROL_STORE_ORG_REQUIRED' };

test('生产装配只使用固定企业机构，门面与直接存储缺值时在连库前拒绝', t => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  for (const knowledgeScope of [
    undefined, { mode: 'local' }, { mode: 'enterprise' }, { mode: 'enterprise', orgId: ' bad' },
    { mode: 'enterprise', orgId: 'syn-a\0syn-b' },
  ] as const) {
    assert.throws(() => openControlStore({ knowledgeScope, controlPgUrl: target }, { env: {} }), orgRequired);
  }
  assert.throws(() => new PlatformStore(':memory:', { baseUrl: target }), orgRequired);
  assert.throws(() => new PgPlatformStore(target), orgRequired);
  assert.throws(() => new PgPlatformStore({ connectionString: target, deploymentOrgId: ' bad' }), orgRequired);
});

function fixture() {
  const state = {
    eligible: true, existing: null as string | null, identity: true,
    present: 122, secured: 51, migrated: true, bound: null as string | null,
    closed: 0, binds: 0, businessQueries: 0,
  };
  const query = (sql: string, params: string[]): PgRow | undefined => {
    assert.doesNotMatch(sql, /^\s*(CREATE|ALTER|DROP|GRANT|SET ROLE)\b/i);
    if (sql.includes('AS eligible')) return { eligible: state.eligible, existing: state.existing };
    if (sql.includes('public.store_identity')) return { ready: state.identity };
    if (sql.includes('app.rls_ledger')) return {
      registered: 122, present: state.present, tenants: 51, secured: state.secured, missing: 'project_profile',
    };
    if (sql.includes('approval_history_install')) return { ready: state.migrated };
    if (sql.includes("set_config('search_path'")) return {};
    if (sql.includes("set_config('app.org_id'")) {
      assert.deepEqual(params, [orgId]);
      assert.doesNotMatch(sql, /syn-tenant-1/);
      state.bound = params[0];
      state.binds++;
      return {};
    }
    if (sql.includes('AS org_id')) return { org_id: state.bound };
    state.businessQueries++;
    return undefined;
  };
  const connect = () => new PgConnection(target, {
    deploymentOrgId: orgId,
    createBridge: () => ({
      call(op: string, input: { sql: string; params: string[] }) {
        if (op === 'connect') state.bound = state.existing;
        if (op !== 'query') return true;
        const row = query(input.sql, input.params);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      },
      close() { state.closed++; },
    }) as unknown as SyncBridge,
  });
  return { state, connect };
}

test('角色、已有会话、库身份、迁移和 RLS 任一不合格均不覆盖机构，不保留未验证连接', () => {
  for (const [override, code] of [
    [{ eligible: false }, 'CONTROL_STORE_RESTRICTED_WRITER_REQUIRED'],
    [{ existing: 'other' }, 'CONTROL_STORE_ORG_MISMATCH'],
    [{ identity: false }, 'CONTROL_STORE_IDENTITY_MISMATCH'],
    [{ present: 120 }, 'CONTROL_STORE_MIGRATION_REQUIRED'],
    [{ secured: 50 }, 'CONTROL_STORE_RLS_REQUIRED'],
    [{ migrated: false }, 'CONTROL_STORE_MIGRATION_REQUIRED'],
  ] as const) {
    const { state, connect } = fixture();
    Object.assign(state, override);
    assert.throws(connect, { code });
    assert.equal(state.binds, 0);
    assert.equal(state.closed, 1);
    assert.equal(state.businessQueries, 0);
  }
});

test('固定连接按参数绑定，重连再次核验。异机构事务和漂移后读取均在业务 SQL 前拒绝', t => {
  const { state, connect } = fixture();
  const db = connect();
  t.after(() => db.close());
  assert.equal(state.binds, 1);
  const store = { db, transaction: db.transaction.bind(db) };
  const projects = () => db.prepare('SELECT project_id FROM projects').all();
  assert.throws(() => runInTenantTransaction(store, 'other', projects),
    { code: 'RUN_KNOWLEDGE_TENANT_CONTEXT_MISMATCH' });
  state.bound = 'other';
  assert.throws(projects, { code: 'CONTROL_STORE_ORG_MISMATCH' });
  assert.equal(state.businessQueries, 0);
  db.reconnect();
  assert.equal(state.binds, 2);
  assert.deepEqual(projects(), []);
  assert.equal(state.businessQueries, 1);
  state.eligible = false;
  assert.throws(() => db.reconnect(), { code: 'CONTROL_STORE_RESTRICTED_WRITER_REQUIRED' });
  assert.equal(state.closed, 3);
  assert.equal(state.binds, 2);
});

test('已迁移连接初始化及业务查询不执行 DDL', t => {
  const { connect } = fixture();
  const db = connect();
  t.after(() => db.close());
  assert.equal(new ProjectProfileStore(db).latest('project'), undefined);
  assert.equal(currentProjectPreference(db, 'actor'), undefined);
  assert.equal(openCandidateProvenanceStore(db).get('run', 'file'), null);
  assert.equal(openReadinessStore(db).latestCondition('app'), null);
  assert.deepEqual(assetImpactActionsOf(db, 'asset'), []);
  assert.deepEqual(listRetentionPolicies(db), []);
  assert.equal(rollbackWindowOf(db), undefined);
  assert.equal(latestRestoreDrill(db), undefined);
  createPgAuthoritativeBindingRegistry(db);
  ensureRunCommandIntentColumns(db);
  assert.deepEqual(runCommandUnknowns(db, 'id'), []);
  assert.equal(findIdempotent(db, {
    tenant: orgId, subject: 'actor', action: 'create', resource: 'work', idempotencyKey: 'id',
  }), null);
});
