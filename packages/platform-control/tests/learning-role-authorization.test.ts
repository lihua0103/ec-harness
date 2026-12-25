// G14（EL-12/CR01/CR04）非 PG 源码测试：controlRunResolver 学习/激活请求授权自证修复。
// 覆盖：请求 actorId/orgId/region/role 不得回填为 authorizedFor；必须有服务端独立持久 Run
// 授权事实端口覆盖同一人/域/项目/运行/临床岗位与版本；端口缺失或事实缺证/错域/错岗/错版本
// 一律 fail-closed（开发态/生产/开发文件口一致，无配置或环境开关替代）；普通 getRun 解析不受影响。
// 服务侧 getRun 用真实 LocalOperatorPolicy 做 run.read 授权（非直通 fixture），授权事实夹具
// 为固定服务端证据、不由请求派生（不回显自证）。真实 service.runAuthorizationOf 端口尚未接入，
// 正例仅验证解析接缝，真实正例未接明示（末条用例）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import { controlRunResolver, type RunAuthorizationFacts, type RunAuthorizationIdentity } from '../src/cordis.js';
import { AuthorizationError, LocalOperatorPolicy, type Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import { PlatformControlService } from '../src/service.js';
import type { RunRecord } from '../src/store.js';

const runId = 'run-g14';
const context = { orgId: 'acme', region: 'eu', pluginId: 'dm-dvp', projectId: 'p1' };
const records = [{ knowledgeId: 'demo', revision: 1, contentDigest: digest('synthetic') }];
const snapshotDigest = digest({ context, records });
const identity = { bindId: 'bind-g14', bindDigest: digest('binding'), bindingEpoch: 1 };
const registeredAt = '2026-01-01T00:00:00Z';
const knowledge = {
  ...context, ...identity, snapshotDigest, total: 1, records, boundAt: registeredAt,
  bindingMode: 'service', validUntil: '2099-01-01T00:00:00Z',
};
// 服务端独立持久授权事实（固定证据，不由请求派生）：run-g14 只授权 u1 → clinical.dm@v2。
const serverFacts: RunAuthorizationFacts = {
  runId, actorId: 'u1', projectId: 'p1', kind: 'operator',
  role: 'clinical.dm', roleVersion: 'v2', orgId: 'acme', region: 'eu', evidenceRef: 'grant:u1:run-g14',
};

type LookupRequest = Parameters<ReturnType<typeof controlRunResolver>>[1];

interface ServiceStubOptions {
  port?: boolean;
  facts?: unknown;
  denyGetRun?: boolean;
}

/** 控制器服务桩：getRun 按真实 authorizeRunScope 口径（租户/域核对 + LocalOperatorPolicy
 *  run.read 授权 + 项目范围）执行，并记录收到的 principal；facts 取自固定服务端证据。 */
function serviceOf(options: ServiceStubOptions = {}) {
  const policy = new LocalOperatorPolicy();
  const principals: Principal[] = [];
  const identities: RunAuthorizationIdentity[] = [];
  const record = { runId, appId: 'dm-dvp', knowledge } as unknown as RunRecord;
  const service = {
    getRun(id: string, principal: Principal): RunRecord {
      principals.push(principal);
      if (options.denyGetRun) throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED');
      if (id !== runId) throw new PlatformError('RUN_NOT_FOUND');
      const declaredOrg = principal.orgId;
      const declaredRegion = principal.region;
      if (principal.kind === 'operator'
          && ((declaredOrg !== undefined && declaredOrg !== knowledge.orgId)
            || (declaredRegion !== undefined && declaredRegion !== knowledge.region))) {
        throw new AuthorizationError('PLATFORM_ORG_ACCESS_DENIED');
      }
      policy.authorize(principal, 'run.read', { appId: 'dm-dvp', projectId: context.projectId });
      return record;
    },
    resolveRunKnowledgeBinding() {
      return {
        runId, ...context, bindId: identity.bindId, digest: identity.bindDigest, registeredAt, status: 'active' as const,
      };
    },
    ...(options.port
      ? {
        runAuthorizationOf: (_id: string, identity: RunAuthorizationIdentity) => {
          identities.push(identity);
          return options.facts as RunAuthorizationFacts | undefined;
        },
      }
      : {}),
  };
  return Object.assign(service, { principals, identities });
}

const baseRequest = { actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu', projectId: 'p1' };

test('G14：未注入授权事实端口时学习/激活请求一律拒（生产/开发/开发文件口皆然），普通 getRun 解析不受影响', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'learning-role-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bindingFile = join(dir, 'binding.json');
  writeFileSync(bindingFile, JSON.stringify({ context, records, runId, snapshotDigest }));
  const originalEnv = process.env.NODE_ENV;
  const originalSwitch = process.env.EC_CLINICAL_RUN_AUTHORIZATION;
  const originalAccount = process.env.PLATFORM_DEV_ACCOUNT;
  t.after(() => {
    if (originalEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalEnv;
    if (originalSwitch === undefined) delete process.env.EC_CLINICAL_RUN_AUTHORIZATION; else process.env.EC_CLINICAL_RUN_AUTHORIZATION = originalSwitch;
    if (originalAccount === undefined) delete process.env.PLATFORM_DEV_ACCOUNT; else process.env.PLATFORM_DEV_ACCOUNT = originalAccount;
  });
  const request = { ...baseRequest, role: 'clinical.dm', roleVersion: 'v2' };
  const denied = (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED';
  for (const env of ['production', 'development']) {
    process.env.NODE_ENV = env;
    // 任何配置/环境变量/开发文件开关都不能替代服务端授权事实端口。
    process.env.EC_CLINICAL_RUN_AUTHORIZATION = 'allow';
    process.env.PLATFORM_DEV_ACCOUNT = 'admin';
    const service = serviceOf(); // 无 runAuthorizationOf 端口
    const resolve = controlRunResolver(service, bindingFile);
    if (env === 'production') {
      // G16：生产态缺端口显式拒绝（AuthorizationError），不回落 undefined 绕过拒绝标记。
      assert.throws(() => resolve(runId, request), denied);
      // 请求夹带伪授权字段同样无效（不回填、不采信请求体）。
      assert.throws(
        () => resolve(runId, { ...request, authorizedFor: serverFacts, evidenceRef: 'forged' } as LookupRequest),
        denied,
      );
    } else {
      assert.equal(resolve(runId, request), undefined, 'development: 缺端口不授予');
      assert.equal(
        resolve(runId, { ...request, authorizedFor: serverFacts, evidenceRef: 'forged' } as LookupRequest),
        undefined,
      );
    }
    // 普通 getRun 解析（service 身份、无请求主体）不受影响，且不产生 authorizedFor。
    const ordinary = resolve(runId);
    assert.equal(ordinary?.context.projectId, context.projectId);
    assert.equal(ordinary?.authorizedFor, undefined);
  }
  // 开发态文件口只服务普通解析，绝不授权学习/激活请求（即使文件与 runId 匹配且 getRun 未命中）。
  process.env.NODE_ENV = 'development';
  const legacy = controlRunResolver({
    getRun() { throw new PlatformError('RUN_NOT_FOUND'); },
    resolveRunKnowledgeBinding: () => undefined,
  } as unknown as Parameters<typeof controlRunResolver>[0], bindingFile);
  assert.ok(legacy(runId));
  assert.equal(legacy(runId, { ...baseRequest, role: 'clinical.dm', roleVersion: 'v2' }), undefined);
});

test('G14：授权事实须覆盖同一人/域/项目/运行/临床岗位与版本——自报不回填，同项目他人/错域/错岗/缺证一律拒', () => {
  const service = serviceOf({ port: true, facts: serverFacts });
  const resolve = controlRunResolver(service);
  const request: LookupRequest = { ...baseRequest };
  const ok = resolve(runId, request);
  assert.ok(ok);
  // 授权事实只来自服务端端口（含临床岗位及版本），请求字段不得回填。
  assert.deepEqual(ok.authorizedFor, serverFacts);
  // 端口入参为窄身份：只有 actorId/kind/orgId/region，不含 PlatformRole，也不含临床岗位。
  assert.deepEqual(service.identities, [{ actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' }]);
  assert.deepEqual(Object.keys(service.identities[0]).sort(), ['actorId', 'kind', 'orgId', 'region']);
  // getRun 仍按认证 principal 真实授权；principal 不设 role（不与临床岗位混同）。
  assert.deepEqual(service.principals, [{ actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' }]);
  assert.equal('role' in service.principals[0], false);
  // 请求声明岗位/版本与事实一致放行（只作比对），但仍来自事实。
  assert.equal(resolve(runId, { ...baseRequest, role: 'clinical.dm', roleVersion: 'v2' })?.authorizedFor?.role, 'clinical.dm');

  const attempt = (facts: unknown, requestExtra: Record<string, unknown> = {}, denyGetRun = false) => {
    const stub = serviceOf({ port: true, facts, denyGetRun });
    return controlRunResolver(stub)(runId, { ...baseRequest, ...requestExtra } as LookupRequest);
  };
  // 同项目同租户他人：事实只覆盖 u1（getRun 本身会放行 u9）→ 不得借岗。
  assert.equal(attempt(serverFacts, { actorId: 'u9' }), undefined);
  // 错域（org/region）：事实与请求主体不符 → 拒。
  assert.equal(attempt(serverFacts, { orgId: 'other' }), undefined);
  assert.equal(attempt(serverFacts, { region: 'us' }), undefined);
  // 错岗/错版本/只给版本不给岗位（请求声明仅作比对）→ 拒。
  assert.equal(attempt(serverFacts, { role: 'clinical.dbd' }), undefined);
  assert.equal(attempt(serverFacts, { role: 'clinical.dm', roleVersion: 'v1' }), undefined);
  assert.equal(attempt(serverFacts, { roleVersion: 'v2' }), undefined);
  // 事实缺证/错证：缺角色/空角色/空版本/缺证据引用/错运行/错人/非 operator/错域缺域/错项目 → 拒。
  for (const broken of [
    undefined,
    { ...serverFacts, role: undefined },
    { ...serverFacts, role: '' },
    { ...serverFacts, roleVersion: '' },
    { ...serverFacts, evidenceRef: undefined },
    { ...serverFacts, evidenceRef: '' },
    { ...serverFacts, runId: 'run-other' },
    { ...serverFacts, actorId: 'u2' },
    { ...serverFacts, kind: 'service' },
    { ...serverFacts, orgId: 'other' },
    { ...serverFacts, orgId: undefined },
    { ...serverFacts, region: 'us' },
    { ...serverFacts, region: undefined },
    { ...serverFacts, projectId: 'p2' },
    { ...serverFacts, projectId: '' },
  ]) {
    assert.equal(attempt(broken), undefined);
  }
  // 事实齐全但 getRun 拒绝（范围策略不通过）→ 拒。
  assert.equal(attempt(serverFacts, {}, true), undefined);
  // 授权事实端口抛错 → 拒（不吞错放行）。
  const throwing = serviceOf({ port: true, facts: serverFacts });
  throwing.runAuthorizationOf = () => { throw new Error('authorization store down'); };
  assert.equal(controlRunResolver(throwing)(runId, request), undefined);
});

test('G16：生产态缺授权显式拒绝——缺端口/返回空/异常/跨人/错域/错岗/缺证/getRun 拒均抛 AuthorizationError', (t) => {
  const originalEnv = process.env.NODE_ENV;
  t.after(() => { if (originalEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalEnv; });
  process.env.NODE_ENV = 'production';
  const denied = (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED';
  const request: LookupRequest = { ...baseRequest };
  // 缺端口
  assert.throws(() => controlRunResolver(serviceOf())(runId, request), denied);
  // 端口返回空
  assert.throws(() => controlRunResolver(serviceOf({ port: true, facts: undefined }))(runId, request), denied);
  // 端口异常
  const throwing = serviceOf({ port: true, facts: serverFacts });
  throwing.runAuthorizationOf = () => { throw new Error('authorization store down'); };
  assert.throws(() => controlRunResolver(throwing)(runId, request), denied);
  // 跨人（同项目他人 u9）、错域、错岗、错版本、缺证、getRun 拒绝
  const productionAttempt = (facts: unknown, extra: Record<string, unknown> = {}, denyGetRun = false) =>
    controlRunResolver(serviceOf({ port: true, facts, denyGetRun }))(runId, { ...baseRequest, ...extra } as LookupRequest);
  assert.throws(() => productionAttempt(serverFacts, { actorId: 'u9' }), denied);
  assert.throws(() => productionAttempt(serverFacts, { orgId: 'other' }), denied);
  assert.throws(() => productionAttempt(serverFacts, { role: 'clinical.dbd' }), denied);
  assert.throws(() => productionAttempt({ ...serverFacts, role: undefined }), denied);
  assert.throws(() => productionAttempt({ ...serverFacts, evidenceRef: undefined }), denied);
  assert.throws(() => productionAttempt(serverFacts, {}, true), denied);
  // 普通无 request 路径不受影响（service 身份解析绑定，无 authorizedFor）。
  const ordinary = controlRunResolver(serviceOf())(runId);
  assert.equal(ordinary?.context.projectId, context.projectId);
  assert.equal(ordinary?.authorizedFor, undefined);
  // 生产态正向接缝：事实齐全且 getRun 授权 → 授权事实来自端口，窄身份 principal 无 PlatformRole/临床岗位。
  const okService = serviceOf({ port: true, facts: serverFacts });
  const ok = controlRunResolver(okService)(runId, request);
  assert.deepEqual(ok?.authorizedFor, serverFacts);
  assert.deepEqual(okService.identities, [{ actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' }]);
  assert.deepEqual(okService.principals, [{ actorId: 'u1', kind: 'operator', orgId: 'acme', region: 'eu' }]);
});

test('G14：控制面尚未接入持久授权事实端口——真实授权正例未接，本批只交付拒绝语义', () => {
  const prototype = PlatformControlService.prototype as unknown as Record<string, unknown>;
  // K9 接入 service.runAuthorizationOf 后，本断言应替换为真实持久授权正例测试。
  assert.equal(typeof prototype.runAuthorizationOf, 'undefined');
});
