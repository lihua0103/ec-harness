/** DSH-006/007 修复回归（docs/DSH-DEFECT-REPORT-2026-11-27.md）：服务凭据→固定 principal 映射、
 *  服务路由分权、非回环监听鉴权约束与 env:secretRef。全部合成数据，对 src 运行不构建 lib：
 *  node scripts/run-tests.mjs tests/dsh-fix-credentials-20261127.test.mjs
 *  L01 边界之后：候选只经固定手写 SafeSeed（credChain）+ 固定检查器写入。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import {
  KnowledgeService,
  HttpKnowledgeAccess,
  createKnowledgeServiceServer,
  headerIdentityAuthenticator,
  credentialAuthenticator,
  createValidationReceiptV2,
  digest,
} from '../src/index.js';
import { resolveHttpConfig } from '../src/cordis.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-dshcred-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return {
    root,
    service,
    close: () => {
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

// ───────────────────────── DSH-006/007：服务凭据映射与监听约束 ─────────────────────────

const suiteFor = (knowledgeId, candidateDigest) => ({
  id: 'receipt-suite',
  version: '1.0.0',
  knowledgeIds: [knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_record, testCase) => testCase.input,
  // 候选声明必须被套件覆盖且有已通过用例的证据（0 claims / 0 结果永不激活——平台规则）。
  coverage: [
    {
      knowledgeId,
      candidateDigest,
      claims: ['cred-chain'],
      evidence: [{ suiteId: 'receipt-suite', suiteVersion: '1.0.0', caseIds: ['pos', 'neg', 'bnd'] }],
    },
  ],
});

const executeCases = (suite) =>
  suite.cases.map((testCase) => ({
    id: testCase.id,
    group: testCase.group,
    passed: true,
    actualDigest: digest(testCase.input),
    expectedDigest: digest(testCase.expected),
  }));

test('DSH-006 服务凭据端到端：issue 走 service 凭据、apply 走 validator 凭据、员工凭据不进服务路由', async (t) => {
  const s = makeService();
  const ctx = { pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' };
  // 受限合成抽象（固定白名单 credChain）：claims 来自目录的 validationStrategy。
  const record = s.service.capture({ pluginId: 'demo', orgId: 'acme', region: 'eu' }, safeSeed('receipt.cred', 'credChain'));
  assert.deepEqual(record.claims, ['cred-chain']);
  const suite = suiteFor('receipt.cred', record.contentDigest);
  s.service.registerValidator('demo', suite);

  const server = createKnowledgeServiceServer({
    service: s.service,
    authenticator: headerIdentityAuthenticator({ token: 'emp' }),
    serviceAuthenticator: credentialAuthenticator([
      { token: 'svc', principal: { actorId: 'svc:control', kind: 'service', orgId: 'acme', region: 'eu' } },
      { token: 'val', principal: { actorId: 'val-1', kind: 'validator', orgId: 'acme', region: 'eu' } },
    ]),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  t.after(() => {
    server.close();
    s.close();
  });
  const url = `http://127.0.0.1:${port}/`;

  const issueClient = new HttpKnowledgeAccess(url, { serviceToken: 'svc' });
  const request = await issueClient.issueValidationRequest(
    { actorId: 'svc:control', kind: 'service', orgId: 'acme', region: 'eu' },
    {
      pluginId: 'demo',
      projectId: 'P-1',
      knowledgeId: 'receipt.cred',
      revision: record.revision,
      validatorId: 'receipt-suite',
      executionEpoch: 1,
      executorId: 'val-1',
    },
  );
  assert.equal(request.duplicate, false, 'service 凭据签发成功（kind 来自服务器配置映射）');
  assert.equal(request.receiptPermission.issuedTo, 'val-1');

  // 员工通道 token 不再能进入服务路由（分权）。
  const empClient = new HttpKnowledgeAccess(url, 'emp');
  await assert.rejects(
    () => empClient.issueValidationRequest(
      { actorId: 'session:x', orgId: 'acme', region: 'eu' },
      {
        pluginId: 'demo',
        projectId: 'P-1',
        knowledgeId: 'receipt.cred',
        revision: record.revision,
        validatorId: 'receipt-suite',
        executionEpoch: 1,
        executorId: 'val-1',
      },
    ),
    /KNOWLEDGE_AUTH|401/,
    '员工 token 访问 /receipt/issue 必须被拒',
  );

  // 回执必须由被分配的执行实例（validator 凭据）提交；service 凭据提交被拒。
  const receipt = createValidationReceiptV2(request, 'val-1', executeCases(suite), {
    startedAt: '2026-11-27T10:00:00.000Z',
    finishedAt: '2026-11-27T10:00:02.000Z',
    exit: { outcome: 'COMPLETED', code: 0 },
  });
  const applyClient = new HttpKnowledgeAccess(url, { validatorToken: 'val' });
  const applied = await applyClient.applyValidationReceipt(
    { actorId: 'val-1', kind: 'validator', orgId: 'acme', region: 'eu' },
    { requestId: request.requestId, executionEpoch: 1, permissionId: request.receiptPermission.permissionId, receipt },
  );
  assert.equal(applied.state, 'ACTIVE', 'validator 凭据回执触发 CAS 激活');
});

test('DSH-006 回执路由角色分离：service 凭据提交回执被拒', async (t) => {
  const s = makeService();
  const ctx = { pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' };
  // 受限合成抽象（固定白名单 credChain）：claims 来自目录的 validationStrategy。
  const record = s.service.capture({ pluginId: 'demo', orgId: 'acme', region: 'eu' }, safeSeed('receipt.role', 'credChain'));
  assert.deepEqual(record.claims, ['cred-chain']);
  const suite = suiteFor('receipt.role', record.contentDigest);
  s.service.registerValidator('demo', suite);

  const server = createKnowledgeServiceServer({
    service: s.service,
    authenticator: headerIdentityAuthenticator({ token: 'emp' }),
    serviceAuthenticator: credentialAuthenticator([
      { token: 'svc', principal: { actorId: 'svc:control', kind: 'service', orgId: 'acme', region: 'eu' } },
      { token: 'val', principal: { actorId: 'val-1', kind: 'validator', orgId: 'acme', region: 'eu' } },
    ]),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  t.after(() => {
    server.close();
    s.close();
  });

  const issueClient = new HttpKnowledgeAccess(`http://127.0.0.1:${port}/`, { serviceToken: 'svc' });
  const request = await issueClient.issueValidationRequest(
    { actorId: 'svc:control', kind: 'service', orgId: 'acme', region: 'eu' },
    {
      pluginId: 'demo',
      projectId: 'P-1',
      knowledgeId: 'receipt.role',
      revision: record.revision,
      validatorId: 'receipt-suite',
      executionEpoch: 7,
      executorId: 'val-1',
    },
  );
  const svcApply = new HttpKnowledgeAccess(`http://127.0.0.1:${port}/`, { serviceToken: 'svc' });
  await assert.rejects(
    () =>
      svcApply.applyValidationReceipt(
        { actorId: 'svc:control', kind: 'service', orgId: 'acme', region: 'eu' },
        {
          requestId: request.requestId,
          executionEpoch: 7,
          permissionId: request.receiptPermission.permissionId,
          receipt: createValidationReceiptV2(request, 'svc:control', executeCases(suite), {
            startedAt: '2026-11-27T10:00:00.000Z',
            finishedAt: '2026-11-27T10:00:02.000Z',
            exit: { outcome: 'COMPLETED', code: 0 },
          }),
        },
      ),
    /KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH/,
    'service 凭据不是被分配的 validator 执行实例',
  );
});

test('DSH-006 credentialAuthenticator：固定 principal、不信任客户端自报、错 token 拒绝', () => {
  const auth = credentialAuthenticator([
    { token: 'svc', principal: { actorId: 'svc:control', kind: 'service', orgId: 'acme' } },
  ]);
  const fake = (headers) => ({ headers, url: '/', method: 'POST' });
  const principal = auth(fake({ authorization: 'Bearer svc', 'x-dsh-subject': 'attacker', 'x-dsh-org': 'evil' }));
  assert.deepEqual(principal, { actorId: 'svc:control', kind: 'service', orgId: 'acme' });
  assert.throws(() => auth(fake({ authorization: 'Bearer wrong' })), /KNOWLEDGE_AUTH_REQUIRED/);
  assert.throws(() => auth(fake({})), /KNOWLEDGE_AUTH_REQUIRED/);
});

test('DSH-007 http 配置：非回环监听必须带通道 token；secret 走 env:secretRef；凭据映射严格校验', () => {
  // 非回环 + 无 token → 拒绝启动。
  assert.throws(
    () => resolveHttpConfig({ http: { port: 8080, host: '0.0.0.0' } }),
    /KNOWLEDGE_CONFIG_INVALID/,
    '无凭据监听不得绑定非回环地址',
  );
  // 回环无 token = 显式受控开发模式，允许。
  const dev = resolveHttpConfig({ http: { port: 8080 } });
  assert.equal(dev.token, undefined);

  // secretRef：env 缺失拒绝；存在则解析为实际值。
  delete process.env.DSH_FIX_TEST_TOKEN;
  assert.throws(
    () => resolveHttpConfig({ http: { port: 8080, host: '0.0.0.0', token: 'env:DSH_FIX_TEST_TOKEN' } }),
    /KNOWLEDGE_CONFIG_INVALID/,
  );
  process.env.DSH_FIX_TEST_TOKEN = 'real-secret';
  process.env.DSH_FIX_TEST_SVC_TOKEN = 'svc-secret';
  try {
    const resolved = resolveHttpConfig({
      http: {
        port: 8080,
        host: '0.0.0.0',
        token: 'env:DSH_FIX_TEST_TOKEN',
        serviceCredentials: [
          { token: 'env:DSH_FIX_TEST_SVC_TOKEN', actorId: 'svc:control', kind: 'service' },
        ],
      },
    });
    assert.equal(resolved.token, 'real-secret', 'env: 引用启动时解析，实际密钥不写入配置');
    assert.equal(resolved.serviceCredentials?.[0]?.token, 'svc-secret');
    // 员工通道与服务凭据不得共用同一（解析后的）token：通道隔离是"普通 token 不进服务路由"的前提。
    assert.throws(
      () =>
        resolveHttpConfig({
          http: {
            port: 8080,
            host: '127.0.0.1',
            token: 'same',
            serviceCredentials: [{ token: 'same', actorId: 'svc:x', kind: 'service' }],
          },
        }),
      /KNOWLEDGE_CONFIG_INVALID/,
    );
    // env: 引用解析后同值同样拒绝（解析值比较，换环境变量名绕不过）。
    process.env.DSH_FIX_SHARED = 'shared-value';
    assert.throws(
      () =>
        resolveHttpConfig({
          http: {
            port: 8080,
            host: '0.0.0.0',
            token: 'env:DSH_FIX_SHARED',
            serviceCredentials: [{ token: 'env:DSH_FIX_SHARED', actorId: 'svc:y', kind: 'service' }],
          },
        }),
      /KNOWLEDGE_CONFIG_INVALID/,
    );
    // 非法 kind / 重复 token / 坏 actorId 拒绝。
    assert.throws(
      () => resolveHttpConfig({ http: { port: 8080, serviceCredentials: [{ token: 't', actorId: 'a', kind: 'agent' }] } }),
      /KNOWLEDGE_CONFIG_INVALID/,
      'agent 不是服务间凭据的合法 kind',
    );
    assert.throws(
      () =>
        resolveHttpConfig({
          http: {
            port: 8080,
            serviceCredentials: [
              { token: 't', actorId: 'a', kind: 'service' },
              { token: 't', actorId: 'b', kind: 'validator' },
            ],
          },
        }),
      /KNOWLEDGE_CONFIG_INVALID/,
    );
    assert.throws(
      () => resolveHttpConfig({ http: { port: 8080, serviceCredentials: [{ token: 't', actorId: '', kind: 'service' }] } }),
      /KNOWLEDGE_CONFIG_INVALID/,
    );
    // 空 serviceCredentials 数组 = 配置了映射但没有任何凭据，拒绝。
    assert.throws(() => resolveHttpConfig({ http: { port: 8080, serviceCredentials: [] } }), /KNOWLEDGE_CONFIG_INVALID/);
  } finally {
    delete process.env.DSH_FIX_TEST_TOKEN;
    delete process.env.DSH_FIX_TEST_SVC_TOKEN;
    delete process.env.DSH_FIX_SHARED;
  }
});
