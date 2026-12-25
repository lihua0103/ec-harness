// 派发预取按绑定引用直读（方案 A）：Run↔知识关联登记（worker 侧）落库前，控制面凭派发时已核验的
// 绑定引用（bindId/摘要素）经 /binding/read-by-bind 读固定快照；按 runId 解析在该时点必然未关联。
// 路由只进服务凭据通道（员工 token 401）；scope 升越/插件集合检查镜像 /binding/read；
// 摘要漂移按 KNOWLEDGE_BIND_STALE（409）拒绝且真实错误码随错误对象透出（不再降级为 UNAVAILABLE）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { KnowledgeService, createKnowledgeServiceServer, headerIdentityAuthenticator, credentialAuthenticator } from '../lib/index.js';
import { InProcessKnowledgeAccess, HttpKnowledgeAccess } from '../lib/access.js';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const context = { pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const draft = receiptSeed('demo.k1');
const delivery = { actorId: 'svc:control', kind: 'service', orgId: 'acme', region: 'eu', pluginIds: ['demo'] };

const setup = async (over = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-read-by-bind-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: receiptChecker });
  const captured = service.capture({ pluginId: 'demo', orgId: 'acme', region: 'eu' }, draft);
  service.registerValidator('demo', {
    id: 'suite-bind', version: '1', knowledgeIds: ['demo.k1'],
    coverage: [{ knowledgeId: 'demo.k1', candidateDigest: captured.contentDigest, claims: ['claim-a'] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  await service.validate(context, 'demo.k1', captured.revision, 'suite-bind', validator);
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'emp-token' }),
    serviceAuthenticator: credentialAuthenticator([{ token: 'svc-token', principal: { ...delivery, ...over.principal } }]),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (path, { token = 'svc-token', subject = 'svc:control', orgId = 'acme', region = 'eu', body } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (subject !== undefined) headers['x-dsh-subject'] = subject;
    if (orgId !== undefined) headers['x-dsh-org'] = orgId;
    if (region !== undefined) headers['x-dsh-region'] = region;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
    return { status: response.status, payload: await response.json() };
  };
  // 生产形状访问面：服务凭据通道（不携带主体转发头，主体来自服务端凭据映射）。
  const access = new HttpKnowledgeAccess(`http://127.0.0.1:${port}/`, { serviceToken: 'svc-token' });
  return { root, service, server, call, access };
};

const teardown = ({ root, service, server }) => {
  server.close();
  service.close();
  rmSync(root, { recursive: true, force: true });
};

const bindBody = (over = {}) => ({ pluginId: 'demo', projectId: 'P-1', appId: 'app-demo', appVersion: '1.0.0', releaseDigest: 'rd-1', ...over });

test('t1 时序正例：无 runBindingResolver 时按绑定引用直读固定快照（readPinnedByBind 端到端）', async () => {
  const s = await setup();
  try {
    const bound = await s.call('/binding/bind', { body: bindBody() });
    assert.equal(bound.status, 200);
    const bind = bound.payload.result;
    assert.match(bind.bindDigest, /^[a-f0-9]{64}$/);

    // 时序前提：Run↔知识关联登记未落库，按 runId 解析必然未命中（旧路径 409）。
    const legacy = await s.call('/binding/read', { body: { runId: 'run-t1', pluginId: 'demo', projectId: 'P-1' } });
    assert.equal(legacy.status, 409, '登记前按 runId 读必然未关联');
    assert.equal(legacy.payload.error, 'KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED');

    // 新路径（HTTP 面）：凭派发时已核验的绑定引用直读，读出绑定内条目并回显绑定身份。
    const byBind = await s.call('/binding/read-by-bind', {
      body: {
        runId: 'run-t1', pluginId: 'demo', projectId: 'P-1',
        bindId: bind.bindId, bindDigest: bind.bindDigest, bindingEpoch: bind.bindingEpoch, snapshotDigest: bind.snapshot.snapshotDigest,
      },
    });
    assert.equal(byBind.status, 200, byBind.payload.error);
    assert.equal(byBind.payload.result.bind.bindId, bind.bindId);
    assert.equal(byBind.payload.result.bind.snapshotDigest, bind.snapshot.snapshotDigest);
    assert.deepEqual(byBind.payload.result.items.map(item => item.knowledgeId), ['demo.k1']);

    // 新路径（访问面）：HttpKnowledgeAccess.readPinnedByBind 走服务凭据通道直读。
    const frame = await s.access.readPinnedByBind({ actorId: 'svc:control', kind: 'service' }, {
      runId: 'run-t1', pluginId: 'demo', projectId: 'P-1', limit: 100,
      bindId: bind.bindId, bindDigest: bind.bindDigest, bindingEpoch: bind.bindingEpoch, snapshotDigest: bind.snapshot.snapshotDigest,
    });
    assert.equal(frame.bind.bindId, bind.bindId);
    assert.deepEqual(frame.items.map(item => item.knowledgeId), ['demo.k1'], '不注入 resolver 也能读到固定快照');
  } finally {
    teardown(s);
  }
});

test('t2 错误码透出：摘要漂移 409/绑定不存在 404 的真实码随错误对象透出，scope 升越拒绝', async () => {
  const s = await setup();
  try {
    const bound = await s.call('/binding/bind', { body: bindBody() });
    const bind = bound.payload.result;

    let stale;
    try {
      await s.access.readPinnedByBind({ actorId: 'svc:control', kind: 'service' }, {
        runId: 'run-t2', pluginId: 'demo', projectId: 'P-1',
        bindId: bind.bindId, bindDigest: 'f'.repeat(64), bindingEpoch: bind.bindingEpoch,
      });
      assert.fail('漂移引用必须被拒绝');
    } catch (error) {
      stale = error;
    }
    assert.equal(stale.code, 'KNOWLEDGE_BIND_STALE', '真实错误码随 .code 透出');
    assert.equal(stale.message, 'KNOWLEDGE_BIND_STALE', 'message 与既有语义一致');
    assert.equal((await s.call('/binding/read-by-bind', { body: {
      runId: 'run-t2', pluginId: 'demo', projectId: 'P-1', bindId: bind.bindId, bindDigest: 'f'.repeat(64),
    } })).status, 409, '漂移引用按 409 冲突拒绝');

    let missing;
    try {
      await s.access.readPinnedByBind({ actorId: 'svc:control', kind: 'service' }, {
        runId: 'run-t2', pluginId: 'demo', projectId: 'P-1', bindId: 'bind-absent',
      });
      assert.fail('不存在的 bindId 必须被拒绝');
    } catch (error) {
      missing = error;
    }
    assert.equal(missing.code, 'KNOWLEDGE_BIND_NOT_FOUND', 'bindId 无 active 按不存在掩蔽');
    assert.equal((await s.call('/binding/read-by-bind', { body: {
      runId: 'run-t2', pluginId: 'demo', projectId: 'P-1', bindId: 'bind-absent',
    } })).status, 404);

    assert.equal((await s.call('/binding/read-by-bind', { orgId: 'other', body: {
      runId: 'run-t2', pluginId: 'demo', bindId: bind.bindId, orgId: 'other',
    } })).payload.error, 'KNOWLEDGE_SCOPE_ESCALATION', '请求体不能改写租户');
  } finally {
    teardown(s);
  }
});

test('t3 路由鉴权：员工 token 不得触达 /binding/read-by-bind；凭据主体插件集合外拒绝', async () => {
  const s = await setup();
  try {
    const bound = await s.call('/binding/bind', { body: bindBody() });
    const bind = bound.payload.result;
    const emp = await s.call('/binding/read-by-bind', { token: 'emp-token', subject: 'emp-1', body: {
      runId: 'run-t3', pluginId: 'demo', bindId: bind.bindId,
    } });
    assert.equal(emp.status, 401, '员工 token 不能访问服务凭据专用路由');
    assert.equal(emp.payload.error, 'KNOWLEDGE_AUTH_REQUIRED');
  } finally {
    teardown(s);
  }
  const narrowed = await setup({ principal: { pluginIds: ['other-plugin'] } });
  try {
    const bound = await narrowed.call('/binding/bind', { body: bindBody() });
    assert.equal(bound.status, 200);
    const escalated = await narrowed.call('/binding/read-by-bind', { body: {
      runId: 'run-t3', pluginId: 'demo', bindId: bound.payload.result.bindId,
    } });
    assert.equal(escalated.status, 400, '凭据主体插件集合外的读取拒绝');
    assert.equal(escalated.payload.error, 'KNOWLEDGE_SCOPE_ESCALATION');
  } finally {
    teardown(narrowed);
  }
});

test('进程内通道同语义：服务层 KNOWLEDGE_* 错误随 error.code 透出，不静默掩码', async () => {
  const s = await setup();
  try {
    const bound = await s.call('/binding/bind', { body: bindBody() });
    const bind = bound.payload.result;
    const access = new InProcessKnowledgeAccess(s.service);
    let stale;
    try {
      await access.readPinnedByBind({ actorId: 'svc:control', kind: 'service', orgId: 'acme', region: 'eu' }, {
        runId: 'run-inproc', pluginId: 'demo', projectId: 'P-1',
        bindId: bind.bindId, bindDigest: 'f'.repeat(64),
      });
      assert.fail('漂移引用必须被拒绝');
    } catch (error) {
      stale = error;
    }
    assert.equal(stale.code, 'KNOWLEDGE_BIND_STALE', '进程内通道普通 Error 也带 .code');
    assert.equal(stale.message, 'KNOWLEDGE_BIND_STALE');
  } finally {
    teardown(s);
  }
});
