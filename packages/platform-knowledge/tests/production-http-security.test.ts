// Built-in loopback host with generated ephemeral keys. No production identities or database.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { once } from 'node:events';
import {
  CLINICAL_OPEN_ROUTE, CLINICAL_PATTERNS_ROUTE, createKnowledgeServiceServer, credentialAuthenticator,
  headerIdentityAuthenticator, type KnowledgeServiceServerOptions, type KnowledgeHttpSecurity,
} from '../src/http.js';
import { startKnowledgeAuthority } from '../src/authority-cli.js';
import { apply, productionPluginKnowledge } from '../src/cordis.js';
import { KnowledgeService } from '../src/service.js';

const tenant = { orgId: 'org', region: 'region' };
const context = { ...tenant, pluginId: 'dm-dvp', projectId: 'p1' };
const base = { ...tenant, pluginIds: [context.pluginId] };
const reader = { ...base, kind: 'agent' as const, actorId: 'reader' };
const delivery = { ...base, kind: 'service' as const, actorId: 'dispatcher' };
const reviewer = { ...base, kind: 'operator' as const, actorId: 'reviewer' };
const purpose = 'knowledge.learning.correction';
const capture = '/learning/capture-safe';
const patterns = 'knowledge.learning.patterns';
const list = '/learning/cases/list';
const clinical = { context, hypothesisKey: 'PENDING_ANALYSIS', sourceEvent: { semantics: { clinical: {} } } };
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
type Signature = Parameters<NonNullable<KnowledgeHttpSecurity['verifyServiceSignature']>>[0];
const canonical = (r: Omit<Signature, 'signature'>) =>
  Buffer.from(JSON.stringify([r.presentation, r.purpose, r.method, r.path, r.bodySha256, r.actorId, r.kind]));
const security: KnowledgeHttpSecurity = {
  authenticator: credentialAuthenticator([
    { token: 'user-test', principal: reader },
    { token: 'no-plugin', principal: { ...reader, pluginIds: undefined } },
  ]),
  serviceAuthenticator: credentialAuthenticator([
    { token: 'send-test', principal: delivery }, { token: 'review-test', principal: reviewer },
  ]),
  serviceTrust: { audience: 'knowledge', trustedUpstreams: ['gateway'],
    acceptedPurposes: [purpose, patterns, 'knowledge.learning.capture'] },
  verifyServiceSignature: raw => verify(null, canonical(raw), publicKey, Buffer.from(raw.signature, 'base64')),
  authorizeLearningProject: x => x.projectId === context.projectId && x.pluginId === context.pluginId &&
    x.region === tenant.region && x.orgId === tenant.orgId && [reader.actorId, delivery.actorId, reviewer.actorId].includes(x.actorId),
  resolveClinicalGrant: () => ({ authorized: false }),
};
function production(t: TestContext) {
  const old = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; });
}
function signed(path: string, body: unknown, tokenPurpose = purpose, principal: typeof delivery | typeof reviewer = delivery,
  change: Record<string, unknown> = {}) {
  const { actorId, kind } = principal;
  const presentation = JSON.stringify({
    subjectService: 'gateway', keyId: 'test-key', audience: 'knowledge', purposes: [tokenPurpose],
    notBefore: '2001-01-01T00:00:00Z', notAfter: '2099-01-01T00:00:00Z',
    delegation: { subject: actorId, kind, projectId: context.projectId }, ...change,
  });
  const bodySha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const signature = sign(null, canonical({ presentation, purpose: tokenPurpose, method: 'POST',
    path, bodySha256, actorId, kind }), privateKey).toString('base64');
  return { 'x-dsh-service-presentation': presentation, 'x-dsh-purpose': tokenPurpose, 'x-dsh-service-signature': signature };
}
async function fixture(t: TestContext, changes: Partial<KnowledgeHttpSecurity> = {}) {
  production(t);
  let hits = 0;
  let transactions = 0;
  const service = {
    runInLearningTenant<T>(orgId: string, action: () => T) {
      assert.equal(orgId, tenant.orgId);
      transactions++;
      const result = action();
      assert.ok(!(result instanceof Promise));
      return result;
    },
    learningCases() { hits++; return []; },
    learningCaseOpen() { hits++; return {}; },
    captureSafeAbstract(ctx: typeof context, input: { sourceCaseId: string }, actorId: string, expectedRunId?: string) {
      assert.equal(actorId, delivery.actorId);
      assert.equal(ctx.orgId, tenant.orgId);
      assert.equal(ctx.region, tenant.region);
      if (ctx.pluginId === 'dm-dvp') {
        assert.equal(input.sourceCaseId, 'case-1');
        assert.equal(expectedRunId, 'run-1');
      }
      hits++;
      return { status: 'DELIVERED' };
    },
    clinicalPatterns() { hits++; return []; },
  } as unknown as KnowledgeServiceServerOptions['service'];
  const server = createKnowledgeServiceServer({ service, ...security, ...changes });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server');
  const call = (path: string, payload: unknown, token = 'send-test', headers: Record<string, string> = {}) =>
    fetch('http://127.0.0.1:' + address.port + path, {
      method: 'POST', body: JSON.stringify(payload), headers: {
        'x-dsh-subject': 'spoof', 'x-dsh-kind': 'operator', 'x-dsh-org': 'org', 'x-dsh-region': 'region',
        authorization: 'Bearer ' + token, ...headers,
      },
    });
  return { call, hits: () => hits, transactions: () => transactions };
}

test('production setup denies missing trust, shared credentials, forwarding headers and JSON-provided authorization', async t => {
  production(t);
  const service = {} as KnowledgeServiceServerOptions['service'];
  for (const bad of [
    { authenticator: headerIdentityAuthenticator({ token: 'user-test' }) },
    { serviceAuthenticator: headerIdentityAuthenticator() }, { serviceAuthenticator: security.authenticator },
    { serviceAuthenticator: credentialAuthenticator([{ token: 'user-test', principal: delivery }]) },
    { serviceAuthenticator: undefined }, { serviceTrust: undefined }, { verifyServiceSignature: undefined },
    { authorizeLearningProject: undefined },
  ]) assert.throws(() => createKnowledgeServiceServer({ ...security, ...bad, service }), /productionHttpSecurity/);
  await assert.rejects(startKnowledgeAuthority({ port: 0 }), /productionHttpSecurity/);
  await assert.rejects(startKnowledgeAuthority({ port: 0, enforceReleasePolicy: false }, security), /productionReleasePolicy/);
  const http = { port: 31555 };
  const host = { get: (name: string) => name === 'clinicalKnowledgeHttpSecurity' ? security : undefined } as never;
  assert.throws(() => apply(host, { http, authorizeLearningProject: true } as never), /KNOWLEDGE_CONFIG_INVALID/);
  assert.throws(() => apply(host, { http }), /productionReleasePolicy/);
  assert.throws(() => apply({ get: () => undefined } as never, { http }), /productionHttpSecurity/);
});

test('only server-side identity, plugin and project scopes allow a learning case request', async t => {
  const { call, hits, transactions } = await fixture(t);
  for (const suffix of ['open', 'list', 'dispose', 'propose', 'projects']) {
    const target = '/learning/cases/' + suffix;
    assert.equal((await call(target, { context: { ...context, projectId: 'other' }, grant: true }, 'user-test')).status, 403);
  }
  assert.equal((await call(list, { context }, 'no-plugin')).status, 403);
  assert.equal((await call(list, { context }, 'send-test')).status, 401);
  assert.equal((await call(list, { context }, 'invalid')).status, 401);
  assert.notEqual((await call(list, { context: { ...context, orgId: 'other' } }, 'user-test')).status, 200);
  assert.equal(hits(), 0);
  assert.equal(transactions(), 0);
  assert.equal((await call(list, { context }, 'user-test')).status, 200);
  assert.equal(hits(), 1);
  assert.equal(transactions(), 1);
});

test('a signature must bind body bytes, method, path and delegated principal, with a valid window', async t => {
  const { call, hits } = await fixture(t);
  const ok = signed(CLINICAL_OPEN_ROUTE, clinical);
  for (const headers of [
    {}, { ...ok, 'x-dsh-service-signature': 'not-a-signature' },
    signed(capture, clinical), signed(CLINICAL_OPEN_ROUTE, { context }),
    signed(CLINICAL_OPEN_ROUTE, clinical, purpose, delivery, { notAfter: '2002-01-01T00:00:00Z' }),
    signed(CLINICAL_OPEN_ROUTE, clinical, purpose, delivery, { delegation: { kind: 'service', subject: 'other', projectId: 'p1' } }),
    signed(CLINICAL_OPEN_ROUTE, clinical, purpose, delivery, { audience: 'wrong' }),
    signed(CLINICAL_OPEN_ROUTE, clinical, patterns),
  ]) assert.equal((await call(CLINICAL_OPEN_ROUTE, clinical, 'send-test', headers)).status, 403);
  assert.equal((await call(CLINICAL_OPEN_ROUTE, clinical, 'user-test', ok)).status, 401);
  assert.equal(hits(), 0);
  assert.equal((await call(CLINICAL_OPEN_ROUTE, clinical, 'send-test', ok)).status, 200);
  assert.equal(hits(), 1);
});

test('capture requires its own purpose and permission, cross-project aggregation checks every reference', async t => {
  const body = { context, input: { sourceCaseId: 'case-1', title: 'Synthetic', topics: ['role'] }, sourceRunId: 'run-1' };
  const expected = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const { call, hits } = await fixture(t, {
    verifyDvpCaptureEvidence: req => req.sourceRunId === body.sourceRunId && req.sourceCaseId === body.input.sourceCaseId &&
      req.actorId === delivery.actorId && req.kind === delivery.kind && req.orgId === tenant.orgId &&
      req.region === tenant.region && req.pluginId === 'dm-dvp' && req.projectId === 'p1' && req.bodySha256 === expected,
  });
  const post = (target: unknown, projectId: string) => call(capture, target, 'send-test',
    signed(capture, target, 'knowledge.learning.capture', delivery, {
      delegation: { subject: delivery.actorId, kind: delivery.kind, projectId },
    }));
  assert.equal((await call(capture, body, 'send-test', signed(capture, body))).status, 403);
  assert.equal((await post(body, 'other')).status, 403);
  assert.equal((await post({ ...body, context: { ...context, projectId: 'other' } }, 'other')).status, 403);
  assert.equal((await post({ ...body, sourceRunId: 'run-2' }, 'p1')).status, 403);
  assert.equal((await post({ ...body, input: { ...body.input, topics: [] } }, 'p1')).status, 403);
  assert.equal((await post({ ...body, input: { ...body.input, title: 'tampered' } }, 'p1')).status, 403);
  const payload = { pluginId: context.pluginId, cases: [{ caseId: 'c1', projectId: 'p1' }, { caseId: 'c2', projectId: 'other' }] };
  const headers = signed(CLINICAL_PATTERNS_ROUTE, payload, patterns, reviewer, {
    delegation: { subject: reviewer.actorId, kind: reviewer.kind },
  });
  assert.equal((await call(CLINICAL_PATTERNS_ROUTE, payload, 'review-test', headers)).status, 403);
  assert.equal(hits(), 0);
  assert.equal((await post(body, 'p1')).status, 200);
  assert.equal(hits(), 1);
});

test('signature or project services that fail or return a Promise are fail closed, with no private diagnostic', async t => {
  for (const fail of [() => { throw new Error('private-verifier-log'); }, () => Promise.reject(new Error('private-log'))]) {
    const bad = fail as unknown as () => boolean;
    const { call, hits } = await fixture(t, { verifyServiceSignature: bad, authorizeLearningProject: bad });
    const response = await call(CLINICAL_OPEN_ROUTE, clinical, 'send-test', signed(CLINICAL_OPEN_ROUTE, clinical));
    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.text(), /private/);
    const listResponse = await call(list, { context }, 'user-test');
    assert.equal(listResponse.status, 403);
    assert.doesNotMatch(await listResponse.text(), /private/);
    assert.equal(hits(), 0);
  }
});

test('DVP capture rejects unverified evidence, provider exceptions, asynchronous decisions and self-attestation', async t => {
  for (const verifier of [undefined, () => false, () => { throw new Error('private-directory'); }, () => Promise.resolve(true)]) {
    const { call, hits, transactions } = await fixture(t, {
      verifyDvpCaptureEvidence: verifier as KnowledgeHttpSecurity['verifyDvpCaptureEvidence'],
    });
    const body = { context, input: { sourceCaseId: 'case-1', title: 'Synthetic', topics: ['role'] }, sourceRunId: 'run-1', authorized: true };
    const res = await call(capture, body, 'send-test', signed(capture, body, 'knowledge.learning.capture'));
    assert.equal(res.status, 403);
    assert.doesNotMatch(await res.text(), /private-directory/);
    assert.equal(transactions(), 0);
    assert.equal(hits(), 0);
  }
  const { call, hits } = await fixture(t, { verifyDvpCaptureEvidence: () => true });
  for (const sourceRunId of [undefined, '', '  ']) {
    const body = { context, input: { sourceCaseId: 'case-1', title: 'Synthetic', topics: ['role'] }, sourceRunId };
    assert.equal((await call(capture, body, 'send-test', signed(capture, body, 'knowledge.learning.capture'))).status, 403);
  }
  assert.equal(hits(), 0);
});

test('Listing gateway uses its authenticated principal tenant without DVP-specific authorization', async t => {
  const sender = { ...delivery, pluginIds: ['dm-listing'] };
  const { call, hits } = await fixture(t, {
    serviceAuthenticator: credentialAuthenticator([{ token: 'send-test', principal: sender }]),
    authorizeLearningProject: req => req.pluginId === 'dm-listing' && req.projectId === 'p1' && req.actorId === sender.actorId,
  });
  const body = { context: { pluginId: 'dm-listing', projectId: 'p1' }, input: { sourceCaseId: 'case-1' } };
  assert.equal((await call(capture, body, 'send-test', signed(capture, body, 'knowledge.learning.capture'))).status, 200);
  assert.equal(hits(), 1);
});

test('production Cordis exposes only the plugin registration and pinned-consumption facade', () => {
  const service = Object.create(KnowledgeService.prototype) as KnowledgeService;
  const exposed = productionPluginKnowledge(service);
  assert.equal(Object.isFrozen(exposed), true);
  for (const key of ['store', 'runInLearningTenant', 'learningCases', 'learningCaseOpen', 'captureFromProjection'])
    assert.equal(key in exposed, false);
  assert.equal(typeof exposed.registerContribution, 'function');
  for (const fn of [exposed.captureSafeAbstract, exposed.get, exposed.events, exposed.validate])
    assert.throws(() => Reflect.apply(fn, {}, []), /LEARNING_PROJECT_FORBIDDEN/);
});
