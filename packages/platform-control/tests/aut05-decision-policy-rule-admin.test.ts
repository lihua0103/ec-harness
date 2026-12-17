// AUT-05 决策规则修改面的具名管理员门：规则与阈值只能由具名管理员修改——非管理员拒绝
// （AUTONOMY_POLICY_RULE_FORBIDDEN，拒绝路径零写入）、管理员放行、部署名单模式按 actorId
// 点名（名单外的 admin 角色同样拒绝）、HTTP 修改路由同样过门（201 / 403 / 400）。
// 全部合成夹具与临时目录；放宽只采信三类事实的既有口径（track-record-ledger）不受本门影响。
import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertAutonomyPolicyAdmin,
  resolvePolicy,
  type DecisionPolicyRule,
} from '../src/autonomy/decision-policy.js';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import { PlatformStore } from '../src/store.js';

const T0 = '2026-01-01T00:00:00.000Z';
const AT = '2026-01-02T00:00:00.000Z';

const admin: Principal = { actorId: 'dev:admin', kind: 'operator' };
const namedAdmin: Principal = { actorId: 'dev:gatekeeper', kind: 'operator', role: 'qa' };
const qa: Principal = { actorId: 'dev:qa', kind: 'operator', role: 'qa' };
const employee: Principal = { actorId: 'dev:employee', kind: 'operator', role: 'employee' };
const servicePrincipal: Principal = { actorId: 'service:scheduler', kind: 'service' };

const rule = (): DecisionPolicyRule => ({
  policyId: 'policy-aut05',
  scenarioId: 'dvp.produce',
  roleId: 'clinical.dm-programmer',
  action: 'run.create',
  level: 'A2',
  version: 1,
  effectiveFrom: T0,
  createdAt: T0,
});

const rowCount = (service: PlatformControlService): number => {
  const db = (service as unknown as { store: PlatformStore }).store.db;
  return Number(db.prepare('SELECT COUNT(*) AS count FROM decision_policy').get()?.count);
};

const expectRuleForbidden = (error: unknown): boolean =>
  error instanceof AuthorizationError && error.code === 'AUTONOMY_POLICY_RULE_FORBIDDEN';

test('assertAutonomyPolicyAdmin：角色口径放行 operator/admin，拒绝其余主体', () => {
  assert.doesNotThrow(() => assertAutonomyPolicyAdmin(admin));
  assert.doesNotThrow(() => assertAutonomyPolicyAdmin({ actorId: 'dev:legacy-operator', kind: 'operator', role: 'admin' }));
  for (const denied of [qa, employee, servicePrincipal]) {
    assert.throws(
      () => assertAutonomyPolicyAdmin(denied),
      expectRuleForbidden,
      `${denied.actorId} 必须被拒`,
    );
  }
});

test('assertAutonomyPolicyAdmin：名单模式按 actorId 点名，名单外的主体一律拒绝', () => {
  const actors = ['dev:gatekeeper'];
  assert.doesNotThrow(() => assertAutonomyPolicyAdmin(namedAdmin, actors));
  // 名单即显式授权：名单外的任何主体（含 admin 角色与服务主体）都被拒，否则名单形同虚设。
  for (const denied of [admin, qa, employee, servicePrincipal]) {
    assert.throws(
      () => assertAutonomyPolicyAdmin(denied, actors),
      expectRuleForbidden,
      `${denied.actorId} 不在名单必须被拒`,
    );
  }
});

/** 真实服务面（PG 派生库）：非管理员拒绝零写入、管理员写入成功并可按 specificity 解析回读。 */
test('putDecisionPolicyRule：非管理员拒绝零写入、管理员写入成功并留审计', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aut05-rule-admin-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  try {
    assert.equal(rowCount(service), 0);
    assert.throws(() => service.putDecisionPolicyRule(rule(), qa), expectRuleForbidden);
    assert.throws(() => service.putDecisionPolicyRule(rule(), employee), expectRuleForbidden);
    assert.equal(rowCount(service), 0, '拒绝路径必须零写入');

    const stored = service.putDecisionPolicyRule(rule(), admin);
    assert.equal(stored.policyId, 'policy-aut05');
    const db = (service as unknown as { store: PlatformStore }).store.db;
    assert.equal(resolvePolicy(db, 'dvp.produce', 'clinical.dm-programmer', 'run.create', AT), 'A2');
    assert.equal(rowCount(service), 1);
    // 同 (policy_id, version) 覆盖写是既有写入语义（管理员可再改）。
    service.putDecisionPolicyRule({ ...rule(), level: 'A1' }, admin);
    assert.equal(resolvePolicy(db, 'dvp.produce', 'clinical.dm-programmer', 'run.create', AT), 'A1');
    // 写入留审计（DECISION_POLICY_RULE_PUT，与写入同一调用点）。
    const auditRows = db.prepare(
      "SELECT COUNT(*) AS count FROM audit_events WHERE action='DECISION_POLICY_RULE_PUT'",
    ).get();
    assert.equal(Number(auditRows?.count), 2);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('putDecisionPolicyRule：部署名单把 admin 角色也挡在门外，点名主体放行', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aut05-rule-named-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    autonomyAdminActors: ['dev:gatekeeper'],
  });
  try {
    assert.throws(() => service.putDecisionPolicyRule(rule(), admin), expectRuleForbidden);
    assert.equal(rowCount(service), 0, '名单外的 admin 角色同样零写入');
    const stored = service.putDecisionPolicyRule(rule(), namedAdmin);
    assert.equal(stored.level, 'A2');
    assert.equal(rowCount(service), 1);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** HTTP 面：主体由 x-test-role 派生（缺省 operator 管理员，employee 为非管理员）。 */
const httpSetup = async (options: { autonomyAdminActors?: readonly string[] } = {}): Promise<{
  api: RunningWorkbenchApi;
  close: () => Promise<void>;
}> => {
  const root = await mkdtemp(join(tmpdir(), 'aut05-rule-http-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, options);
  const api = await startWorkbenchServer({
    service,
    authenticate: (req: IncomingMessage): Principal =>
      req.headers['x-test-role'] === 'employee' ? employee : admin,
  });
  return {
    api,
    close: async () => {
      await api.close();
      service.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
};

const call = async (api: RunningWorkbenchApi, method: string, path: string, body?: unknown, role?: 'employee') => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(role === undefined ? {} : { 'x-test-role': role }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

test('HTTP PUT /api/decision-policy-rules：非管理员 403 零写入，管理员 201 写入', async () => {
  const ctx = await httpSetup();
  try {
    const denied = await call(ctx.api, 'PUT', '/api/decision-policy-rules', rule(), 'employee');
    assert.equal(denied.status, 403);
    assert.equal(denied.body?.code, 'AUTONOMY_POLICY_RULE_FORBIDDEN');

    const accepted = await call(ctx.api, 'PUT', '/api/decision-policy-rules', rule());
    assert.equal(accepted.status, 201);
    assert.equal(accepted.body?.policyId, 'policy-aut05');
    assert.equal(accepted.body?.level, 'A2');
  } finally {
    await ctx.close();
  }
});

test('HTTP PUT /api/decision-policy-rules：过门后档位越界按 DECISION_POLICY_INVALID 拒绝（400）', async () => {
  const ctx = await httpSetup();
  try {
    const invalid = await call(ctx.api, 'PUT', '/api/decision-policy-rules', { ...rule(), level: 'A9' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body?.code, 'DECISION_POLICY_INVALID');
    // 管理员改档走既有覆盖语义：A2 写入后再改 A1，HTTP 读回同键最新覆盖。
    await call(ctx.api, 'PUT', '/api/decision-policy-rules', rule());
    const updated = await call(ctx.api, 'PUT', '/api/decision-policy-rules', { ...rule(), level: 'A1' });
    assert.equal(updated.status, 201);
    assert.equal(updated.body?.level, 'A1');
  } finally {
    await ctx.close();
  }
});
