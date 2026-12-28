// D11 中心知识固定绑定（HTTP 面）：服务间路由走独立服务凭据、员工 token 不得触达；
// 企业态本地文件快照口关闭（鉴权/绑定失败绝不回落文件替身）；绑定/读取经 HTTP 端到端可用。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { KnowledgeService, createKnowledgeServiceServer, headerIdentityAuthenticator } from '../lib/index.js';

const context = { pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';
const draft = receiptSeed('demo.k1');

const setup = async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-binding-http-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {safetyChecker:receiptChecker});
  const captured = service.capture({pluginId:'demo',orgId:'acme',region:'eu'}, draft);
  service.registerValidator('demo', {
    id: 'suite-http', version: '1', knowledgeIds: ['demo.k1'],
    coverage: [{ knowledgeId: 'demo.k1', candidateDigest: captured.contentDigest, claims: ['claim-a'] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  await service.validate(context, 'demo.k1', captured.revision, 'suite-http', validator);
  // D04：无发布指针不再回退旧库活库快照；发布清单后再绑定/读取。
  service.publishRelease({ actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu' }, {
    pluginId: 'demo', audience: 'org:acme', entries: [{ knowledgeId: 'demo.k1', revision: captured.revision }], expectedVersion: 0,
  });
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'emp-token' }),
    serviceAuthenticator: headerIdentityAuthenticator({ token: 'svc-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (path, { subject, orgId = 'acme', region = 'eu', token = 'svc-token', body } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (subject !== undefined) headers['x-dsh-subject'] = subject;
    if (orgId !== undefined) headers['x-dsh-org'] = orgId;
    if (region !== undefined) headers['x-dsh-region'] = region;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
    return { status: response.status, payload: await response.json() };
  };
  return { root, service, server, call };
};

const teardown = ({ root, service, server }) => {
  server.close();
  service.close();
  rmSync(root, { recursive: true, force: true });
};

const bindBody = (over = {}) => ({ pluginId: 'demo', projectId: 'P-1', appId: 'app-demo', appVersion: '1.0.0', releaseDigest: 'rd-1', ...over });

test('服务路由走独立服务凭据：员工 token 不触达绑定；企业态本地文件快照口关闭', async () => {
  const s = await setup();
  try {
    const emp = await s.call('/binding/bind', { token: 'emp-token', subject: 'svc:control', body: bindBody() });
    assert.equal(emp.status, 401, '员工 token 不能访问服务间绑定路由');
    assert.equal(emp.payload.error, 'KNOWLEDGE_AUTH_REQUIRED');

    const snapshotEmp = await s.call('/snapshot/resolve', { token: 'emp-token', subject: 'svc:control', body: { pluginId: 'demo', projectId: 'P-1' } });
    assert.equal(snapshotEmp.status, 401, '员工 token 不能读文件快照');

    const snapshotSvc = await s.call('/snapshot/resolve', { token: 'svc-token', subject: 'svc:control', body: { pluginId: 'demo', projectId: 'P-1' } });
    assert.equal(snapshotSvc.status, 404, '企业态（已配服务凭据）关闭本地文件快照口');
  } finally {
    teardown(s);
  }
});

test('bind/getBinding/readPinned 经 HTTP：租户掩蔽、越权拒绝、按 runId 服务端解析', async () => {
  const s = await setup();
  try {
    const bound = await s.call('/binding/bind', { subject: 'svc:control', body: bindBody() });
    assert.equal(bound.status, 200);
    const bind = bound.payload.result;
    assert.equal(bind.snapshot.total, 1);
    assert.match(bind.bindDigest, /^[a-f0-9]{64}$/);

    const got = await s.call('/binding/get', { subject: 'svc:control', body: { bindId: bind.bindId } });
    assert.equal(got.status, 200);
    assert.equal(got.payload.result.bindDigest, bind.bindDigest);

    const crossTenant = await s.call('/binding/get', { subject: 'svc:control', orgId: 'other', body: { bindId: bind.bindId } });
    assert.equal(crossTenant.status, 404, '跨租户掩蔽为 404');

    const escalated = await s.call('/binding/bind', { subject: 'svc:control', body: bindBody({ orgId: 'other' }) });
    assert.equal(escalated.status, 400, '请求体不能改写租户');
    assert.equal(escalated.payload.error, 'KNOWLEDGE_SCOPE_ESCALATION');

    s.service.setRunBindingResolver((runId) => (runId === 'run-1' ? { bindId: bind.bindId, context } : undefined));
    const read = await s.call('/binding/read', { subject: 'svc:control', body: { runId: 'run-1', pluginId: 'demo', projectId: 'P-1' } });
    assert.equal(read.status, 200);
    assert.equal(read.payload.result.bind.bindId, bind.bindId);
    assert.equal(read.payload.result.items.length, 1);
    assert.equal(read.payload.result.items[0].knowledgeId, 'demo.k1');

    const unassociated = await s.call('/binding/read', { subject: 'svc:control', body: { runId: 'run-x', pluginId: 'demo', projectId: 'P-1' } });
    assert.equal(unassociated.status, 409, '无关联即失败关闭（不回落活库/文件）');
    assert.equal(unassociated.payload.error, 'KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED');
  } finally {
    teardown(s);
  }
});

test('鉴权失败关闭：无主体断言即 401，绝不进入绑定/文件路径', async () => {
  const s = await setup();
  try {
    const noSubject = await s.call('/binding/read', { token: 'svc-token', body: { runId: 'run-1', pluginId: 'demo' } });
    assert.equal(noSubject.status, 401);
    const noSubjectBind = await s.call('/binding/bind', { token: 'svc-token', body: bindBody() });
    assert.equal(noSubjectBind.status, 401);
  } finally {
    teardown(s);
  }
});
