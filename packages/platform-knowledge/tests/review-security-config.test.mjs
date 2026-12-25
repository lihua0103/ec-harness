// 配置驱动的本地受信复核安全：Ed25519 呈现签名 + 独立复核 operator，临床候选经两段激活。
// 合成夹具：临时 sqlite、临时端口、临时密钥；不接触生产身份或数据库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolveHttpConfig } from '../src/cordis.ts';
import { createKnowledgeServiceServer, credentialAuthenticator, headerIdentityAuthenticator, installedHttpSecurity } from '../src/http.ts';
import { KnowledgeService } from '../src/service.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const tenant = { orgId: 'default', region: 'default' };
const projectId = 'p-review-security';
const pluginId = 'dm-dvp';
const context = { ...tenant, pluginId, projectId };
const author = { ...tenant, actorId: 'author-1', kind: 'operator', pluginIds: [pluginId] };
const CLAIM = 'tail rate is 100 percent';
const FACTS = { tail: { rate: 100 }, rows: { std: 242, gen: 242 }, provenance: { evidenceIsCandidate: false } };
const acceptanceEvidence = () => ({ documents: { 'facts.json': FACTS } });
const acceptanceSpec = () => ({
  suiteId: 'accept.review-security',
  checks: [{ claim: CLAIM, evidence: 'facts.json', pointer: '/tail/rate', op: 'eq', value: 100 }],
  guards: [
    { id: 'evidence-not-candidate', group: 'negative', evidence: 'facts.json', pointer: '/provenance/evidenceIsCandidate', op: 'eq', value: false },
    { id: 'rows-nonzero', group: 'boundary', evidence: 'facts.json', pointer: '/rows/std', op: 'gt', value: 0 },
  ],
});

const freePort = async () => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

function makeAgent() {
  const root = mkdtempSync(join(tmpdir(), 'pk-review-security-'));
  return { root, storePath: join(root, 'knowledge.sqlite') };
}

function makeReviewSecurity(file, { actorId = 'operator:clinical-review-local', project = projectId } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = 'test-review-key';
  const reviewToken = randomUUID();
  const subjectService = 'local-review';
  const audience = 'knowledge';
  const purpose = 'knowledge.review.accept';
  const config = {
    schemaVersion: 1,
    keyId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    reviewToken,
    operator: { actorId, orgId: tenant.orgId, region: tenant.region, pluginIds: [pluginId] },
    serviceTrust: { trustedUpstreams: [subjectService], audience, acceptedPurposes: [purpose] },
    allowedProjects: [{ pluginId, projectId: project }],
    clinicalReview: { source: 'synthetic-clinical-review', windowMs: 60_000 },
  };
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return { config, privateKey, keyId, reviewToken, subjectService, audience, purpose, publicKey };
}

function reviewHeaders({ bodyText, privateKey, keyId, reviewToken, subjectService, audience, actorId, purpose, project = projectId, signKey = privateKey, tamper = false }) {
  const bodySha256 = createHash('sha256').update(bodyText).digest('hex');
  const now = Date.now();
  const presentation = JSON.stringify({
    subjectService, audience, keyId, purposes: [purpose],
    notBefore: new Date(now).toISOString(), notAfter: new Date(now + 60_000).toISOString(),
    delegation: { subject: actorId, kind: 'operator', projectId: project },
  });
  const payload = JSON.stringify([presentation, purpose, 'POST', '/review/candidates/accept', bodySha256, actorId, 'operator']);
  let signature = sign(null, Buffer.from(payload), signKey).toString('base64');
  if (tamper) signature = signature.slice(0, -4) + 'AAAA';
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${reviewToken}`,
    'x-dsh-service-presentation': presentation,
    'x-dsh-purpose': purpose,
    'x-dsh-service-signature': signature,
  };
}

function seedClinicalCandidate(service, { proposedBy = author.actorId, suffix = 'a' } = {}) {
  const runId = `run-${suffix}`;
  const correctionId = `corr-${suffix}`;
  const evidence = {
    runId, correctionId, artifactDigest: createHash('sha256').update(`value-${suffix}`).digest('hex'),
    artifactRef: createHash('sha256').update(`ref-${suffix}`).digest('hex'),
  };
  const sourceEvent = {
    contributor: 'platform-control', projectionVersion: 'l01-case/1', kind: 'revision.manual_edited',
    eventId: `revision:${runId}:correction:${correctionId}`, runId,
    artifactDigest: evidence.artifactDigest, payloadVersion: 2,
    semantics: {
      note: 'QC', evidence,
      clinical: {
        scenario: 'dvp.produce', roleId: 'clinical.dm', edc: 'rave', baseline: 'S1', visit: 'V1', form: 'LAB',
        field: 'FIELD1', condition: 'SCHEDULED', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'QC',
      },
    },
  };
  const { caseId } = service.learningCaseOpen(context, { sourceEvent, hypothesisKey: 'PENDING_ANALYSIS' }).case;
  const seed = safeSeed(`cand-${suffix}`, 'acceptanceTail');
  const proposal = service.captureSafeAbstract(context, {
    schemaVersion: 1, sourceCaseId: caseId, idempotencyKey: randomUUID(),
    abstraction: seed.abstraction, cardMeta: null,
  }, proposedBy);
  assert.equal(proposal.status, 'DELIVERED', proposal.code);
  return { knowledgeId: proposal.knowledgeId, revision: proposal.revision };
}

async function postOperator(baseUrl, token, candidate) {
  const response = await fetch(`${baseUrl}/acceptance/operator`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', authorization: `Bearer ${token}`,
      'x-dsh-subject': 'operator:local-workbench', 'x-dsh-kind': 'operator',
      'x-dsh-org': tenant.orgId, 'x-dsh-region': tenant.region,
    },
    body: JSON.stringify({ pluginId, knowledgeId: candidate.knowledgeId, revision: candidate.revision, spec: acceptanceSpec(), evidence: acceptanceEvidence() }),
  });
  return { status: response.status, json: await response.json().catch(() => ({})) };
}

async function postReview(baseUrl, candidate, headers) {
  const body = JSON.stringify({
    context: { pluginId, projectId, orgId: tenant.orgId, region: tenant.region },
    candidateId: candidate.knowledgeId, expectedRevision: candidate.revision,
  });
  const response = await fetch(`${baseUrl}/review/candidates/accept`, { method: 'POST', headers, body });
  return { status: response.status, json: await response.json().catch(() => ({})) };
}

test('配置驱动安全：未配置时临床复核仍拒；配置后 operator 验收 + 独立复核两步激活为 ACTIVE，伪造签名与非独立复核被拒', async t => {
  const previous = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  const { root, storePath } = makeAgent();
  const { config, privateKey, keyId, reviewToken, subjectService, audience, purpose } = makeReviewSecurity(join(root, 'review-server.json'));
  const channelToken = randomUUID();
  const serviceToken = randomUUID();
  const port = await freePort();
  const servicePrincipal = { actorId: 'platform-control', kind: 'service', ...tenant };
  const httpConfig = {
    port, host: '127.0.0.1', token: channelToken,
    serviceCredentials: [{ token: serviceToken, actorId: 'platform-control', kind: 'service', ...tenant }],
    reviewSecurity: { configFile: join(root, 'review-server.json') },
  };
  const resolved = resolveHttpConfig({ http: httpConfig });
  assert.equal(resolved.reviewSecurity.keyId, keyId);
  assert.equal(resolved.reviewSecurity.principal.actorId, config.operator.actorId);
  assert.throws(
    () => resolveHttpConfig({ http: { port, token: reviewToken, reviewSecurity: { configFile: join(root, 'review-server.json') } } }),
    /KNOWLEDGE_CONFIG_INVALID:http.reviewSecurity.token/,
  );
  const credentialChannel = credentialAuthenticator([
    { token: serviceToken, principal: servicePrincipal },
    { token: resolved.reviewSecurity.token, principal: resolved.reviewSecurity.principal },
  ]);
  const security = installedHttpSecurity({
    token: channelToken, enforceReleasePolicy: false, reviewSecurity: resolved.reviewSecurity,
  }, undefined, credentialChannel);
  const service = new KnowledgeService(storePath, { safetyChecker: safeChecker });
  const server = createKnowledgeServiceServer({ service, ...security });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${port}`;

  const candidate = seedClinicalCandidate(service);
  const accepted = await postOperator(baseUrl, channelToken, candidate);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(accepted.json.result.outcome, 'NOT_ACTIVATED');
  assert.equal(service.get(context, candidate.knowledgeId).state, 'CANDIDATE');

  const validBody = JSON.stringify({
    context: { pluginId, projectId, orgId: tenant.orgId, region: tenant.region },
    candidateId: candidate.knowledgeId, expectedRevision: candidate.revision,
  });
  const goodHeaders = reviewHeaders({
    bodyText: validBody, privateKey, keyId, reviewToken, subjectService, audience,
    actorId: config.operator.actorId, purpose,
  });
  const forged = await postReview(baseUrl, candidate, { ...goodHeaders, 'x-dsh-service-signature': 'AAAA' });
  assert.equal(forged.status, 403);
  assert.equal(forged.json.error, 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED');
  assert.equal(service.get(context, candidate.knowledgeId).state, 'CANDIDATE');

  const acceptedReview = await postReview(baseUrl, candidate, goodHeaders);
  assert.equal(acceptedReview.status, 200, JSON.stringify(acceptedReview.json));
  assert.equal(acceptedReview.json.result.lifecycle, 'ACTIVE');
  assert.equal(service.get(context, candidate.knowledgeId).state, 'ACTIVE');

  // 非独立复核：候选由复核 operator 自己提出，必须拒。
  const own = seedClinicalCandidate(service, { proposedBy: config.operator.actorId, suffix: 'self' });
  const ownAccepted = await postOperator(baseUrl, channelToken, own);
  assert.equal(ownAccepted.json.result.outcome, 'NOT_ACTIVATED');
  const ownBody = JSON.stringify({
    context: { pluginId, projectId, orgId: tenant.orgId, region: tenant.region },
    candidateId: own.knowledgeId, expectedRevision: own.revision,
  });
  const ownHeaders = reviewHeaders({
    bodyText: ownBody, privateKey, keyId, reviewToken, subjectService, audience,
    actorId: config.operator.actorId, purpose,
  });
  // 用实际正文的签名头发送自己的候选：应拒绝。
  const ownResponse = await fetch(`${baseUrl}/review/candidates/accept`, { method: 'POST', headers: ownHeaders, body: ownBody });
  const ownJson = await ownResponse.json().catch(() => ({}));
  assert.equal(ownResponse.status, 403, JSON.stringify(ownJson));
  assert.equal(ownJson.error, 'KNOWLEDGE_REVIEW_NOT_ALLOWED');
  assert.equal(service.get(context, own.knowledgeId).state, 'CANDIDATE');

  // 伪造另一端密钥：签名无法通过校验。
  const other = makeReviewSecurity(join(root, 'other-server.json'));
  const forgedKeyResponse = await postReview(baseUrl, own, reviewHeaders({
    bodyText: ownBody, privateKey: other.privateKey, keyId, reviewToken, subjectService, audience,
    actorId: config.operator.actorId, purpose,
  }));
  assert.equal(forgedKeyResponse.status, 403);
  assert.equal(forgedKeyResponse.json.error, 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED');
});

test('未配置 reviewSecurity 时服务端保持既有拒绝：临床候选不能经 /review/candidates/accept 激活', async t => {
  const { root } = makeAgent();
  const service = new KnowledgeService(join(root, 'plain.sqlite'), { safetyChecker: safeChecker });
  const channelToken = randomUUID();
  const server = createKnowledgeServiceServer({ service, authenticator: headerIdentityAuthenticator({ token: channelToken }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const candidate = seedClinicalCandidate(service);
  const accepted = await postOperator(baseUrl, channelToken, candidate);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(accepted.json.result.outcome, 'NOT_ACTIVATED');
  const body = JSON.stringify({
    context: { pluginId, projectId, orgId: tenant.orgId, region: tenant.region },
    candidateId: candidate.knowledgeId, expectedRevision: candidate.revision,
  });
  const response = await fetch(`${baseUrl}/review/candidates/accept`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', authorization: `Bearer ${channelToken}`,
      'x-dsh-subject': 'operator:local-workbench', 'x-dsh-kind': 'operator',
      'x-dsh-org': tenant.orgId, 'x-dsh-region': tenant.region,
    },
    body,
  });
  const json = await response.json().catch(() => ({}));
  assert.equal(response.status, 403, JSON.stringify(json));
  assert.equal(json.error, 'KNOWLEDGE_REVIEW_NOT_ALLOWED');
  assert.equal(service.get(context, candidate.knowledgeId).state, 'CANDIDATE');
});

test('serviceTrust 配置下仅 review 路径强制呈现签名；非生产普通 SERVICE_ROUTES 保留 serviceCredential 行为，生产仍强制', async t => {
  const previous = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  const servicePrincipal = { actorId: 'platform-control', kind: 'service', orgId: 'default', region: 'default' };
  const reviewPrincipal = { actorId: 'operator:clinical-review-local', kind: 'operator', orgId: 'default', region: 'default', pluginIds: ['dm-dvp'] };
  const trust = { trustedUpstreams: ['local-review'], audience: 'knowledge', acceptedPurposes: ['knowledge.review.accept'] };
  const bindCalls = [];
  const localService = {
    bindKnowledge(principal, input) { bindCalls.push({ principal, input }); return { bindId: 'synthetic-bind' }; },
    reviewCandidates() { throw new Error('UNEXPECTED_REVIEW_CALL'); },
    acceptReviewCandidate() { throw new Error('UNEXPECTED_ACCEPT_CALL'); },
    runInLearningTenant(_orgId, operation) { return operation(); },
  };
  const serviceToken = randomUUID();
  const reviewToken = randomUUID();
  const server = createKnowledgeServiceServer({
    service: localService,
    authenticator: headerIdentityAuthenticator({ token: randomUUID() }),
    serviceAuthenticator: credentialAuthenticator([
      { token: serviceToken, principal: servicePrincipal },
      { token: reviewToken, principal: reviewPrincipal },
    ]),
    serviceTrust: trust,
    verifyServiceSignature: () => false,
    authorizeLearningProject: () => true,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const post = (path, token, body) => fetch(`${baseUrl}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });

  // (a) 非 production 普通 SERVICE_ROUTES：serviceCredential 无 presentation 头仍成功。
  const bind = await post('/binding/bind', serviceToken, {});
  const bindJson = await bind.json();
  assert.equal(bind.status, 200, JSON.stringify(bindJson));
  assert.equal(bindJson.result.bindId, 'synthetic-bind');
  assert.equal(bindCalls.length, 1);

  // (b) review 路由无签名仍被拒。
  const review = await post('/review/candidates/accept', reviewToken, {
    context: { pluginId: 'dm-dvp', projectId, orgId: tenant.orgId, region: tenant.region },
    candidateId: 'candidate-x', expectedRevision: 1,
  });
  const reviewJson = await review.json();
  assert.equal(review.status, 403, JSON.stringify(reviewJson));
  assert.equal(reviewJson.error, 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED');

  // (c) production 下普通 SERVICE_ROUTES 仍强制签名/呈现校验。
  process.env.NODE_ENV = 'production';
  const prodCalls = [];
  const prodService = {
    bindKnowledge() { prodCalls.push('bind'); return { bindId: 'should-not-run' }; },
    runInLearningTenant(_orgId, operation) { return operation(); },
  };
  const prodChannelToken = randomUUID();
  const prodServiceToken = randomUUID();
  const prodReviewToken = randomUUID();
  const prodServer = createKnowledgeServiceServer({
    service: prodService,
    authenticator: credentialAuthenticator([{ token: prodChannelToken, principal: { actorId: 'operator:other', kind: 'operator', ...tenant } }]),
    serviceAuthenticator: credentialAuthenticator([
      { token: prodServiceToken, principal: servicePrincipal },
      { token: prodReviewToken, principal: reviewPrincipal },
    ]),
    serviceTrust: trust,
    verifyServiceSignature: () => true,
    authorizeLearningProject: () => true,
  });
  try {
    prodServer.listen(0, '127.0.0.1');
    await once(prodServer, 'listening');
    const prodUrl = `http://127.0.0.1:${prodServer.address().port}`;
    const prodBind = await fetch(`${prodUrl}/binding/bind`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${prodServiceToken}` }, body: '{}',
    });
    const prodJson = await prodBind.json();
    assert.equal(prodBind.status, 403, JSON.stringify(prodJson));
    assert.equal(prodJson.error, 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED');
    assert.equal(prodCalls.length, 0);
  } finally {
    prodServer.closeAllConnections();
    await new Promise((resolve) => prodServer.close(() => resolve()));
  }
});
