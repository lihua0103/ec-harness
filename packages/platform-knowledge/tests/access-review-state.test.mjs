// 审核面状态处置接线回归（PG-free）：KnowledgeAccess.setReviewCandidateState 在接口/InProcess/HTTP
// 三处可用；HTTP 走 /review/candidates/state（body 白名单 context/candidateId/expectedRevision/state/
// reason/code，purpose=knowledge.review.state），操作者委托签名与租户上下文与 accept 同口径；
// code 未传时服务端收 undefined（不伪造 'undefined' 串）。
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createKnowledgeServiceServer, credentialAuthenticator } from '../lib/index.js';
import { HttpKnowledgeAccess, InProcessKnowledgeAccess } from '../lib/access.js';

const tenant = { orgId: 'synthetic', region: 'test' };
const context = { ...tenant, projectId: 'p1', pluginId: 'review' };
const first = { ...tenant, actorId: 'user:first', kind: 'operator', pluginIds: ['dm-dvp'] };
const purposes = ['knowledge.review.read', 'knowledge.review.accept', 'knowledge.review.state'];
const bytes = (r) => Buffer.from(JSON.stringify([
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
  const credentials = [{ principal: first, token: randomUUID() }];
  const authenticate = credentialAuthenticator(credentials);
  const hits = [];
  const service = {
    runInLearningTenant(orgId, callback) {
      assert.equal(orgId, tenant.orgId);
      return callback();
    },
    setReviewCandidateState(who, ctx, candidateId, revision, state, reason, code, scope) {
      assert.ok(scope({ pluginId: 'dm-dvp', projectId: context.projectId }));
      hits.push({ who, ctx, candidateId, revision, state, reason, code });
      return { candidateId, revision, state, previousState: 'ACTIVE' };
    },
  };
  const origin = await listen(t, createKnowledgeServiceServer({
    service,
    authenticator: credentialAuthenticator([]),
    serviceAuthenticator: (req) => authenticate(req),
    serviceTrust: { trustedUpstreams: ['gateway'], audience: 'knowledge', acceptedPurposes: purposes },
    verifyServiceSignature: (r) => verify(null, bytes(r), publicKey, Buffer.from(r.signature, 'base64')),
    authorizeLearningProject: (r) => r.projectId === 'p1' && r.pluginId === 'dm-dvp',
  }));
  const issuer = {
    origin, subjectService: 'gateway', audience: 'knowledge', keyId: 'ephemeral',
    async sign(r, scope) {
      const { token } = credentials[0];
      return { token, signature: sign(null, bytes(r), privateKey).toString('base64') };
    },
  };
  const client = () => new HttpKnowledgeAccess(origin, {
    token: randomUUID(),
    reviewDelegation: { ...issuer },
  });
  return { client, hits, origin };
}

test('HttpKnowledgeAccess.setReviewCandidateState 转发状态处置命令并透传服务端结果', async (t) => {
  const { client, hits } = await fixture(t);
  const access = client();
  const result = await access.setReviewCandidateState(first, context, {
    candidateId: 'target', expectedRevision: 2, state: 'REVOKED', reason: '误激活撤回', code: 'OPERATOR_REQUEST',
  });
  assert.deepEqual(result, { candidateId: 'target', revision: 2, state: 'REVOKED', previousState: 'ACTIVE' });
  assert.equal(hits.length, 1);
  const hit = hits[0];
  assert.deepEqual(
    { candidateId: hit.candidateId, revision: hit.revision, state: hit.state, reason: hit.reason, code: hit.code },
    { candidateId: 'target', revision: 2, state: 'REVOKED', reason: '误激活撤回', code: 'OPERATOR_REQUEST' },
  );
  assert.deepEqual({ orgId: hit.ctx.orgId, region: hit.ctx.region, pluginId: hit.ctx.pluginId, projectId: hit.ctx.projectId },
    { orgId: tenant.orgId, region: tenant.region, pluginId: context.pluginId, projectId: context.projectId });
  assert.equal(hit.who.actorId, first.actorId);
  assert.equal(hit.who.kind, 'operator');
});

test('code 未传时服务端收到 undefined（不伪造字符串）；非操作者被服务端拒', async (t) => {
  const { client, hits } = await fixture(t);
  const access = client();
  await access.setReviewCandidateState(first, context, {
    candidateId: 'target', expectedRevision: 2, state: 'SUPERSEDED', reason: '新版替代',
  });
  assert.equal(hits[0].code, undefined);
  const agent = { ...tenant, actorId: 'user:agent', kind: 'agent' };
  // 非操作者：委托签发层先拒（PRESENTATION_DENIED）；若直连进程内实现则服务层 KNOWLEDGE_REVIEW_NOT_ALLOWED。
  await assert.rejects(access.setReviewCandidateState(agent, context, {
    candidateId: 'target', expectedRevision: 2, state: 'REVOKED', reason: '越权',
  }), /KNOWLEDGE_SERVICE_PRESENTATION_DENIED|KNOWLEDGE_REVIEW_NOT_ALLOWED/);
});

test('接口三处可用：Http 实现、InProcess 委托同签名', async () => {
  assert.equal(typeof HttpKnowledgeAccess.prototype.setReviewCandidateState, 'function');
  const seen = [];
  const local = new InProcessKnowledgeAccess({
    runInLearningTenant: (_orgId, operation) => operation(),
    setReviewCandidateState: (...args) => { seen.push(args); return { ok: true }; },
  });
  const outcome = await local.setReviewCandidateState(first, context, {
    candidateId: 'c1', expectedRevision: 3, state: 'CONFLICT', reason: '冲突标记',
  });
  assert.deepEqual(outcome, { ok: true });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], [first, context, 'c1', 3, 'CONFLICT', '冲突标记', undefined]);
});
