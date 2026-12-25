/** 控制面只读接口回归：/templates/by-sha、/retrieval/calls、/usage/rules/report。
 *  覆盖三条路由的成功形状、非 operator/service 拒绝、未知摘要返回 null、未知 run 返回空数组，
 *  以及 HttpKnowledgeAccess 三个只读方法的往返。全部合成数据与临时库。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  KnowledgeService,
  KnowledgeStore,
  HttpKnowledgeAccess,
  buildRetrievalCall,
  createKnowledgeServiceServer,
  credentialAuthenticator,
  headerIdentityAuthenticator,
} from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const PLUGIN = 'dm-dvp';
const ORG = 'acme';
const REGION = 'eu';
const hex = (seed) => createHash('sha256').update(`synthetic:${seed}`).digest('hex');
const operatorPrincipal = { actorId: 'user:operator', kind: 'operator', orgId: ORG, region: REGION };
const servicePrincipal = { actorId: 'service:platform-control', kind: 'service' };
const readCredentials = {
  operator: { token: 'read-operator-credential', principal: operatorPrincipal },
  service: {
    token: 'read-service-credential',
    principal: { ...servicePrincipal, orgId: ORG, region: REGION },
  },
  agent: { token: 'read-agent-credential', principal: { actorId: 'agent-1', kind: 'agent', orgId: ORG, region: REGION } },
  validator: { token: 'read-validator-credential', principal: { actorId: 'val-1', kind: 'validator', orgId: ORG, region: REGION } },
  employee: { token: 'read-employee-credential', principal: { actorId: 'emp-1', kind: 'employee', orgId: ORG, region: REGION } },
};

const setup = async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-read-routes-'));
  const path = join(root, 'knowledge.sqlite');
  const asset = Buffer.from('PK\x03\x04 synthetic baseline template', 'utf8');
  let template;
  let captured;
  let matrixDigest;
  const writer = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    template = writer.templateRegister(operatorPrincipal, {
      pluginId: PLUGIN,
      assetBase64: asset.toString('base64'),
      sourceProject: 'SYN-001',
    });
    captured = writer.capture({ pluginId: 'p', orgId: ORG, region: REGION }, safeSeed('k-read-routes'));
    matrixDigest = hex('matrix');
    writer.recordRunRuleUsage(servicePrincipal, {
      runId: 'run-rule-1',
      matrixDigest,
      rules: [{
        ruleId: 'EC-1',
        artifactRef: { sha256: hex('artifact'), page: 'Edit Checks', rowKey: 'EC-1' },
        knowledgeRefs: [{
          knowledgeId: captured.knowledgeId,
          revision: captured.revision,
          contentDigest: captured.contentDigest,
        }],
      }],
    });
  } finally {
    writer.close();
  }
  const store = new KnowledgeStore(path);
  try {
    store.retrievalCallRecord(buildRetrievalCall({
      callId: 'call-1',
      runId: 'run-call-1',
      roleId: 'clinical.dm',
      bindId: 'bind-1',
      snapshotDigest: 'a'.repeat(64),
      query: 'dup rows',
      filters: { topics: ['template'], limit: 5 },
      resultDigest: 'b'.repeat(64),
      hits: [{ knowledgeId: 'knw-1', revision: 2 }],
      loaded: [{ knowledgeId: 'knw-1', revision: 2 }],
      at: '2026-12-12T00:00:00.000Z',
      // K-07：调用账行必须带租户归属落库，读取按 (org_id,region) 精确过滤。
    }), { orgId: ORG, region: REGION });
  } finally {
    store.close();
  }
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  service.setTemplateTenant({ orgId: ORG, region: REGION });
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'secret-token' }),
    serviceAuthenticator: credentialAuthenticator(Object.values(readCredentials)),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (route, { kind = 'operator', body, token, headerKind, headers: extra = {} } = {}) => {
    const chosenToken = token !== undefined ? token : readCredentials[kind].token;
    const headers = {
      'content-type': 'application/json',
      'x-dsh-org': ORG,
      'x-dsh-region': REGION,
      ...extra,
    };
    if (chosenToken !== null && chosenToken !== undefined) headers.authorization = `Bearer ${chosenToken}`;
    if (headerKind !== undefined) headers['x-dsh-kind'] = headerKind;
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, payload: await response.json() };
  };
  return { root, service, server, port, call, asset, template, captured, matrixDigest };
};

const teardown = ({ root, service, server }) => {
  server.close();
  service.close();
  rmSync(root, { recursive: true, force: true });
};

test('/templates/by-sha：命中返回模板元数据；includeAsset 才带字节；pin 反映 pinnedVersion', async () => {
  const ctx = await setup();
  try {
    const found = await ctx.call('/templates/by-sha', {
      kind: 'operator',
      body: { pluginId: PLUGIN, sha256: ctx.template.sha256 },
    });
    assert.equal(found.status, 200);
    assert.equal(found.payload.ok, true);
    const template = found.payload.result.template;
    assert.deepEqual(Object.keys(template).sort(), [
      'pinnedVersion', 'pluginId', 'registeredAt', 'sha256', 'sourceProject', 'version',
    ]);
    assert.equal(template.pluginId, PLUGIN);
    assert.equal(template.version, 1);
    assert.equal(template.sha256, ctx.template.sha256);
    assert.equal(template.sourceProject, 'SYN-001');
    assert.equal(template.pinnedVersion, null);
    assert.match(template.registeredAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal('assetBase64' in template, false, '未要求 asset 不返回字节');

    const withAsset = await ctx.call('/templates/by-sha', {
      kind: 'service',
      body: { pluginId: PLUGIN, sha256: ctx.template.sha256, includeAsset: true },
    });
    assert.equal(withAsset.status, 200);
    assert.equal(withAsset.payload.result.template.assetBase64, ctx.asset.toString('base64'));

    ctx.service.templatePin(operatorPrincipal, { pluginId: PLUGIN, version: 1 });
    const pinned = await ctx.call('/templates/by-sha', {
      kind: 'service',
      body: { pluginId: PLUGIN, sha256: ctx.template.sha256 },
    });
    assert.equal(pinned.payload.result.template.pinnedVersion, 1);
  } finally {
    teardown(ctx);
  }
});

test('/retrieval/calls：按 runId 返回调用摘要数组（createdAt 取账本 at）', async () => {
  const ctx = await setup();
  try {
    const response = await ctx.call('/retrieval/calls', {
      kind: 'operator',
      body: { runId: 'run-call-1' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    // K-07：响应不回显查询原文（query 只入账不入响应）。
    assert.deepEqual(response.payload.result.items, [{
      callId: 'call-1',
      runId: 'run-call-1',
      roleId: 'clinical.dm',
      hits: [{ knowledgeId: 'knw-1', revision: 2 }],
      loaded: [{ knowledgeId: 'knw-1', revision: 2 }],
      createdAt: '2026-12-12T00:00:00.000Z',
    }]);
  } finally {
    teardown(ctx);
  }
});

test('/usage/rules/report：返回 service.runRuleUsage 形状（规则/矩阵摘要/引用/产物 locator）', async () => {
  const ctx = await setup();
  try {
    const response = await ctx.call('/usage/rules/report', {
      kind: 'service',
      body: { runId: 'run-rule-1' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    const report = response.payload.result;
    assert.equal(report.runId, 'run-rule-1');
    assert.match(report.recordedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(report.rules, [{
      ruleId: 'EC-1',
      matrixDigest: ctx.matrixDigest,
      artifactRef: { sha256: hex('artifact'), page: 'Edit Checks', rowKey: 'EC-1' },
      knowledgeRefs: [{
        knowledgeId: ctx.captured.knowledgeId,
        revision: ctx.captured.revision,
        contentDigest: ctx.captured.contentDigest,
      }],
    }]);
    const unknown = await ctx.call('/usage/rules/report', {
      kind: 'service',
      body: { runId: 'run-never-recorded' },
    });
    assert.deepEqual(unknown.payload.result, { runId: 'run-never-recorded', rules: [], recordedAt: null });
  } finally {
    teardown(ctx);
  }
});

test('四条只读路由：operator/service 凭据与非生产 header-only operator 通过，agent/validator/employee 403，无凭据 401', async () => {
  const ctx = await setup();
  try {
    const cases = [
      ['/templates/by-sha', { pluginId: PLUGIN, sha256: ctx.template.sha256 }],
      ['/retrieval/calls', { runId: 'run-call-1' }],
      ['/usage/rules/report', { runId: 'run-rule-1' }],
      ['/knowledge/read', { pluginId: 'p', knowledgeId: ctx.captured.knowledgeId, revision: ctx.captured.revision }],
    ];
    for (const [route, body] of cases) {
      for (const kind of ['operator', 'service']) {
        const allowed = await ctx.call(route, { kind, body });
        assert.equal(allowed.status, 200, `${route} ${kind} 凭据应通过`);
        assert.equal(allowed.payload.ok, true, `${route} ${kind} 凭据`);
      }
      for (const kind of ['agent', 'validator', 'employee']) {
        const denied = await ctx.call(route, { kind, body });
        assert.equal(denied.status, 403, `${route} ${kind} 凭据被拒`);
        assert.equal(denied.payload.ok, false);
      }
      const anonymous = await ctx.call(route, { token: null, body });
      assert.equal(anonymous.status, 401, `${route} 无凭据被拒`);
      const headerOperator = await ctx.call(route, {
        token: 'secret-token', headerKind: 'operator',
        headers: { 'x-dsh-subject': 'header-operator' }, body,
      });
      assert.equal(headerOperator.status, 200, `${route} 非生产 header-only operator 通过`);
      assert.equal(headerOperator.payload.ok, true);
      const headerAgent = await ctx.call(route, {
        token: 'secret-token', headerKind: 'agent',
        headers: { 'x-dsh-subject': 'header-agent' }, body,
      });
      assert.equal(headerAgent.status, 403, `${route} header-only agent 被拒`);
    }
  } finally {
    teardown(ctx);
  }
});

test('POST /templates/register：非生产 header-only operator 通过，header-only service 403，凭据 operator 通过/service 403', async () => {
  const ctx = await setup();
  try {
    const body = { pluginId: PLUGIN, assetBase64: Buffer.from('PK\x03\x04 synthetic register dev').toString('base64') };
    const byOperator = await ctx.call('/templates/register', { kind: 'operator', body });
    assert.equal(byOperator.status, 200, '凭据 operator 注册通过');
    assert.equal(byOperator.payload.ok, true);
    const byService = await ctx.call('/templates/register', { kind: 'service', body });
    assert.equal(byService.status, 403, '凭据 service 注册被拒');
    assert.equal(byService.payload.error, 'TEMPLATE_FORBIDDEN');
    const headerOperator = await ctx.call('/templates/register', {
      token: 'secret-token', headerKind: 'operator',
      headers: { 'x-dsh-subject': 'header-operator' }, body,
    });
    assert.equal(headerOperator.status, 200, '非生产 header-only operator 注册通过');
    assert.equal(headerOperator.payload.ok, true);
    const headerService = await ctx.call('/templates/register', {
      token: 'secret-token', headerKind: 'service',
      headers: { 'x-dsh-subject': 'header-service' }, body,
    });
    assert.equal(headerService.status, 403, '非生产 header-only service 注册被拒');
    assert.equal(headerService.payload.error, 'TEMPLATE_FORBIDDEN');
  } finally {
    teardown(ctx);
  }
});

test('生产环境：凭据通道 service/operator 通过，agent/validator/employee 403，无凭据与 header-only 401', async () => {
  const ctx = await setup();
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  let prodServer;
  try {
    prodServer = createKnowledgeServiceServer({
      service: ctx.service,
      authenticator: credentialAuthenticator([
        readCredentials.operator, readCredentials.agent, readCredentials.validator, readCredentials.employee,
      ]),
      serviceAuthenticator: credentialAuthenticator([readCredentials.service]),
      serviceTrust: { audience: 'knowledge', trustedUpstreams: ['gateway'], acceptedPurposes: ['test'] },
      verifyServiceSignature: () => false,
      authorizeLearningProject: () => false,
    });
    prodServer.listen(0, '127.0.0.1');
    await once(prodServer, 'listening');
    const port = prodServer.address().port;
    const call = async (route, { kind = 'operator', body, token, headerKind, headers: extra = {} } = {}) => {
      const chosenToken = token !== undefined ? token : readCredentials[kind].token;
      const headers = {
        'content-type': 'application/json',
        'x-dsh-org': ORG,
        'x-dsh-region': REGION,
        ...extra,
      };
      if (chosenToken !== null && chosenToken !== undefined) headers.authorization = `Bearer ${chosenToken}`;
      if (headerKind !== undefined) headers['x-dsh-kind'] = headerKind;
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body ?? {}),
      });
      return { status: response.status, payload: await response.json() };
    };
    const cases = [
      ['/templates/by-sha', { pluginId: PLUGIN, sha256: ctx.template.sha256 }],
      ['/retrieval/calls', { runId: 'run-call-1' }],
      ['/usage/rules/report', { runId: 'run-rule-1' }],
      ['/knowledge/read', { pluginId: 'p', knowledgeId: ctx.captured.knowledgeId, revision: ctx.captured.revision }],
    ];
    for (const [route, body] of cases) {
      for (const kind of ['operator', 'service']) {
        const allowed = await call(route, { kind, body });
        assert.equal(allowed.status, 200, `生产 ${route} ${kind} 凭据应通过`);
        assert.equal(allowed.payload.ok, true);
      }
      for (const kind of ['agent', 'validator', 'employee']) {
        const denied = await call(route, { kind, body });
        assert.equal(denied.status, 403, `生产 ${route} ${kind} 凭据被拒`);
        assert.equal(denied.payload.ok, false);
      }
      const anonymous = await call(route, { token: null, body });
      assert.equal(anonymous.status, 401, `生产 ${route} 无凭据被拒`);
      const headerOnly = await call(route, {
        token: 'secret-token', headerKind: 'operator',
        headers: { 'x-dsh-subject': 'header-operator' }, body,
      });
      assert.equal(headerOnly.status, 401, `生产 ${route} header-only 被拒`);
    }
    const registerBody = { pluginId: PLUGIN, assetBase64: Buffer.from('PK\x03\x04 synthetic register prod').toString('base64') };
    const prodOperator = await call('/templates/register', { kind: 'operator', body: registerBody });
    assert.equal(prodOperator.status, 200, '生产凭据 operator 注册通过');
    assert.equal(prodOperator.payload.ok, true);
    const prodService = await call('/templates/register', { kind: 'service', body: registerBody });
    assert.equal(prodService.status, 403, '生产凭据 service 注册被拒');
    assert.equal(prodService.payload.error, 'TEMPLATE_FORBIDDEN');
    const prodHeaderOnly = await call('/templates/register', {
      token: 'secret-token', headerKind: 'operator',
      headers: { 'x-dsh-subject': 'header-operator' }, body: registerBody,
    });
    assert.equal(prodHeaderOnly.status, 401, '生产 header-only 注册被拒');
  } finally {
    if (prodServer) {
      prodServer.closeAllConnections();
      prodServer.close();
    }
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    teardown(ctx);
  }
});

test('/templates/by-sha：摘要不存在时 template 为 null', async () => {
  const ctx = await setup();
  try {
    const response = await ctx.call('/templates/by-sha', {
      kind: 'service',
      body: { pluginId: PLUGIN, sha256: hex('missing-template') },
    });
    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    assert.equal(response.payload.result.template, null);
  } finally {
    teardown(ctx);
  }
});

test('/retrieval/calls：没有记录的 runId 返回空数组', async () => {
  const ctx = await setup();
  try {
    const response = await ctx.call('/retrieval/calls', {
      kind: 'service',
      body: { runId: 'run-with-no-calls' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    assert.deepEqual(response.payload.result.items, []);
  } finally {
    teardown(ctx);
  }
});

test('HttpKnowledgeAccess 三个只读方法往返：service 凭据与 operator 通道凭据，形状与路由一致', async () => {
  const ctx = await setup();
  try {
    const access = new HttpKnowledgeAccess(`http://127.0.0.1:${ctx.port}`, {
      serviceToken: readCredentials.service.token,
    });
    const operatorAccess = new HttpKnowledgeAccess(`http://127.0.0.1:${ctx.port}`, {
      token: readCredentials.operator.token,
    });
    const operatorBySha = await operatorAccess.templateBySha({ pluginId: PLUGIN, sha256: ctx.template.sha256 });
    assert.equal(operatorBySha.template.pluginId, PLUGIN, 'operator 通道凭据可经 HttpKnowledgeAccess 读回');
    const bySha = await access.templateBySha({ pluginId: PLUGIN, sha256: ctx.template.sha256 });
    assert.equal(bySha.template.pluginId, PLUGIN);
    assert.equal(bySha.template.version, 1);
    assert.equal('assetBase64' in bySha.template, false);
    const withAsset = await access.templateBySha({
      pluginId: PLUGIN,
      sha256: ctx.template.sha256,
      includeAsset: true,
    });
    assert.equal(withAsset.template.assetBase64, ctx.asset.toString('base64'));
    const calls = await access.retrievalCalls('run-call-1');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].createdAt, '2026-12-12T00:00:00.000Z');
    assert.deepEqual(await access.retrievalCalls('run-with-no-calls'), []);
    const report = await access.runRuleUsageReport('run-rule-1');
    assert.equal(report.runId, 'run-rule-1');
    assert.equal(report.rules.length, 1);
    assert.equal(report.rules[0].ruleId, 'EC-1');
  } finally {
    teardown(ctx);
  }
});
