// 回环 HTTP，真实 Ed25519，认证器按不同凭据独立识别操作者。只替代持久化业务处理。
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createKnowledgeServiceServer, credentialAuthenticator } from '../lib/index.js';
import {
  HttpKnowledgeAccess, InProcessKnowledgeAccess, installKnowledgeReviewDelegation, takeKnowledgeReviewDelegation,
} from '../lib/access.js';

const tenant = { orgId: 'synthetic', region: 'test' };
const context = { ...tenant, projectId: 'p1', pluginId: 'review' };
const operator = id => ({ ...tenant, actorId: 'user:' + id, kind: 'operator', pluginIds: ['dm-dvp'] });
const first = operator('first'), second = operator('second');
const action = { candidateId: 'target', expectedRevision: 2 };
const purposes = ['knowledge.review.read', 'knowledge.review.accept'];
const fallback = { token: randomUUID(), serviceToken: randomUUID(), validatorToken: randomUUID() };
const denial = { message: 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED' };
const bytes = r => Buffer.from(JSON.stringify([
  r.presentation, r.purpose, r.method, r.path, r.bodySha256, r.actorId, r.kind,
]));

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t) {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const credentials = [first, second].map(principal => ({ principal, token: randomUUID() }));
  const authenticate = credentialAuthenticator(credentials);
  const signed = [], hits = [], incoming = [];
  const service = {
    runInLearningTenant(orgId, callback) {
      assert.equal(orgId, tenant.orgId);
      return callback();
    },
    reviewCandidates(who, ctx, options, scope) {
      assert.ok(scope({ pluginId: 'dm-dvp', projectId: context.projectId }));
      hits.push({ who, ctx, options });
      return [{ candidateId: options.candidateId }];
    },
    acceptReviewCandidate(who, ctx, candidateId, revision, scope) {
      assert.ok(scope({ pluginId: 'dm-dvp', projectId: context.projectId }));
      hits.push({ who, ctx, candidateId, revision });
      return { candidateId, revision };
    },
  };
  const origin = await listen(t, createKnowledgeServiceServer({
    service,
    authenticator: credentialAuthenticator([{ token: fallback.token, principal: { ...first, kind: 'agent' } }]),
    serviceAuthenticator(req) {
      incoming.push(Object.keys(req.headers));
      return authenticate(req);
    },
    serviceTrust: { trustedUpstreams: ['gateway'], audience: 'knowledge', acceptedPurposes: purposes },
    verifyServiceSignature: r => verify(null, bytes(r), publicKey, Buffer.from(r.signature, 'base64')),
    authorizeLearningProject: r => r.projectId === 'p1' && r.pluginId === 'dm-dvp',
  }));
  const issuer = {
    origin, subjectService: 'gateway', audience: 'knowledge', keyId: 'ephemeral',
    async sign(r, scope) {
      assert.ok(Object.isFrozen(r) && Object.isFrozen(scope));
      assert.deepEqual(scope, context);
      signed.push(r);
      const { token } = credentials.find(c => c.principal.actorId === r.actorId);
      return { token, signature: sign(null, bytes(r), privateKey).toString('base64') };
    },
  };
  const client = (change = {}) => new HttpKnowledgeAccess(origin, {
    ...fallback, reviewDelegation: { ...issuer, ...change },
  });
  return { issuer, client, hits, signed, incoming, origin };
}

test('并发读写绑定各自真实操作者、项目、用途与候选修订，精确查找不接受注入的身份字段', async t => {
  const { client, hits, signed, incoming } = await fixture(t);
  const access = client();
  const spoof = { context: { projectId: 'p2' }, actorId: 'impostor', kind: 'service', delegation: {}, purpose: 'other' };
  const [list, accepted] = await Promise.all([
    access.reviewCandidates(first, { ...context, ...spoof }, { ...spoof, candidateId: 'target', limit: 1 }),
    access.acceptReviewCandidate(second, context, { ...spoof, ...action }),
  ]);
  assert.deepEqual(list, [{ candidateId: 'target' }]);
  assert.deepEqual(accepted, { candidateId: 'target', revision: 2 });
  assert.equal(hits.length, 2);
  assert.deepEqual(hits.find(hit => hit.options), {
    who: first, ctx: context, options: { projectId: 'p1', candidateId: 'target', limit: 1 },
  });
  assert.deepEqual(hits.find(hit => hit.revision), { who: second, ctx: context, candidateId: 'target', revision: 2 });
  assert.equal(signed.length, 2);
  for (const [index, r] of signed.entries()) {
    const presentation = JSON.parse(r.presentation);
    assert.equal(r.method, 'POST');
    assert.equal(r.purpose, purposes[index]);
    assert.equal(r.path, index ? '/review/candidates/accept' : '/review/candidates');
    assert.deepEqual(presentation.purposes, [r.purpose]);
    assert.deepEqual(presentation.delegation, { subject: r.actorId, kind: 'operator', projectId: 'p1' });
    assert.equal(Date.parse(presentation.notAfter) - Date.parse(presentation.notBefore), 60_000);
    assert.deepEqual(incoming[index].filter(k => k.startsWith('x-dsh-')).sort(),
      ['x-dsh-purpose', 'x-dsh-service-presentation', 'x-dsh-service-signature']);
  }
});

test('无委托、固定通道凭据、签发异常、越租户、项目不一致或目标源不匹配，均不发请求', async t => {
  const { origin, client, incoming, signed } = await fixture(t);
  for (const access of [
    new HttpKnowledgeAccess(origin), new HttpKnowledgeAccess(origin, fallback),
    client({ origin: 'https://other.invalid' }), client({ sign: async () => { throw new Error('private failure'); } }),
    ...Object.values(fallback).map(token => client({ sign: () => ({ token, signature: 'unused' }) })),
    client({ sign: () => ({ token: randomUUID(), signature: '' }) }),
  ]) {
    await assert.rejects(access.reviewCandidates(first, context), denial);
    await assert.rejects(access.acceptReviewCandidate(first, context, action), denial);
    await assert.rejects(access.readCandidate(first, { knowledgeId: 'target', revision: 2, projectId: 'p1' }), denial);
  }
  for (const revision of [undefined, -1, 0, 1.5, '2'])
    await assert.rejects(client().readCandidate(first, { knowledgeId: 'target', revision, projectId: 'p1' }), denial);
  for (const change of [{ projectId: undefined }, { region: 'other' }, { orgId: 'other' }])
    await assert.rejects(client().acceptReviewCandidate(first, { ...context, ...change }, action), denial);
  await assert.rejects(client().reviewCandidates(first, context, { projectId: 'p2' }), denial);
  await assert.rejects(client().reviewCandidates({ ...first, kind: 'service' }, context), denial);
  assert.equal(signed.length, 0);
  assert.equal(incoming.length, 0);
});

test('换用他人凭据或签名覆盖的路径、用途、正文摘要、主体、种类或声明不符，权威拒绝', async t => {
  const { client, issuer, hits, incoming } = await fixture(t);
  for (const patch of [
    { path: '/review/candidates' }, { purpose: purposes[0] }, { bodySha256: '0'.repeat(64) },
    { actorId: first.actorId }, { kind: 'service' }, { presentation: '{}' },
  ]) {
    const access = client({
      async sign(r, scope) {
        const { token } = await issuer.sign(r, scope);
        const { signature } = await issuer.sign(Object.freeze({ ...r, ...patch }), scope);
        return { token, signature };
      },
    });
    await assert.rejects(access.acceptReviewCandidate(second, context, action), denial);
  }
  const swapped = client({
    async sign(r, scope) {
      const { signature } = await issuer.sign(r, scope);
      const { token } = await issuer.sign(Object.freeze({ ...r, actorId: second.actorId }), scope);
      return { token, signature };
    },
  });
  await assert.rejects(swapped.reviewCandidates(first, context), denial);
  assert.equal(incoming.length, 7);
  assert.equal(hits.length, 0);
});

test('签名请求不跟随重定向，受信预加载端口只能安装并取用一次', async t => {
  let redirected = 0;
  const dest = await listen(t, createServer((_, res) => { redirected++; res.end(); }));
  const origin = await listen(t, createServer((_, res) => { res.writeHead(307, { location: dest }); res.end(); }));
  const { issuer } = await fixture(t);
  const installed = { ...issuer, origin };
  installKnowledgeReviewDelegation(installed);
  assert.throws(() => installKnowledgeReviewDelegation(installed), /CONFIG_INVALID/);
  const access = new HttpKnowledgeAccess(origin, { reviewDelegation: takeKnowledgeReviewDelegation() });
  await assert.rejects(access.reviewCandidates(first, context), TypeError);
  assert.equal(redirected, 0);
  assert.equal(takeKnowledgeReviewDelegation(), undefined);
  assert.throws(() => installKnowledgeReviewDelegation(installed), /CONFIG_INVALID/);
});

test('同进程权威接收本地复核授权器和精确候选标识，HTTP 客户端不提供安装端口', async () => {
  const authority = () => { throw new Error('unavailable'); };
  let installed;
  const local = new InProcessKnowledgeAccess({
    setClinicalReviewAuthority: value => { installed = value; },
    reviewCandidates: (_who, _ctx, options) => [options],
  });
  local.setClinicalReviewAuthority(authority);
  assert.equal(installed, authority);
  const filter = { candidateId: 'target', projectId: 'p1' };
  assert.deepEqual(await local.reviewCandidates(first, context, filter), [filter]);
  assert.equal(new HttpKnowledgeAccess('https://unused.invalid').setClinicalReviewAuthority, undefined);
});

test('生产同进程清单和验收只在操作者机构的同步事务中执行，远端镜头不允许普通通道代读', async t => {
  const { origin, client, signed, incoming } = await fixture(t);
  let current;
  const operations = [];
  const local = new InProcessKnowledgeAccess({
    runInLearningTenant(orgId, operation) {
      assert.equal(orgId, first.orgId);
      assert.equal(current, undefined);
      current = orgId;
      try {
        const result = operation();
        assert.ok(!(result instanceof Promise));
        return result;
      } finally { current = undefined; }
    },
    reviewCandidates() { operations.push(['read', current]); return []; },
    acceptReviewCandidate() { operations.push(['accept', current]); return {}; },
  });
  await local.reviewCandidates(first, context);
  await local.acceptReviewCandidate(first, context, action);
  await assert.rejects(async () => local.reviewCandidates({ ...first, orgId: undefined }, context), /REVIEW_NOT_ALLOWED/);
  assert.deepEqual(operations, [['read', first.orgId], ['accept', first.orgId]]);
  for (const http of [client(), new HttpKnowledgeAccess(origin, fallback)])
    await assert.rejects(http.readCandidate(first, { knowledgeId: 'target' }), /VALIDATION_FORBIDDEN/);
  assert.equal(incoming.length, 0);
  assert.equal(signed.length, 0);
});
