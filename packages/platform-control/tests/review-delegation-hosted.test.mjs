// 编译后的 hosted CLI 和知识服务。仅在已核验的临时 PG 中执行，发布、调度及真实网络访问均不涉及。
import assert from 'node:assert/strict';
import test from 'node:test';
import { fork } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requireDrillPg } from '../../../scripts/lib/clinical-drill-pg.mjs';
import { signedAssertionPayload } from '@ec-clinical/platform-identity';
import {
  KnowledgeService, createKnowledgeServiceServer, credentialAuthenticator, createApprovedAbstractionChecker,
  buildAcceptanceSuite, digest,
} from '@ec-clinical/platform-knowledge';

const tenant = { orgId: 'synthetic', region: 'test' };
const context = { ...tenant, projectId: 'study-a', pluginId: 'dm-dvp' };
const reviewer = { ...tenant, actorId: 'user:independent', kind: 'operator', pluginIds: [context.pluginId] };
const read = 'knowledge.review.read', accept = 'knowledge.review.accept', detail = 'knowledge.review.detail';
const login = generateKeyPairSync('ed25519'), gateway = generateKeyPairSync('ed25519');
const bytes = r => Buffer.from(JSON.stringify([
  r.presentation, r.purpose, r.method, r.path, r.bodySha256, r.actorId, r.kind,
]));

async function prepare(t) {
  const method = 'Check exceptions before marking a visit as required.';
  const claim = 'Review the permitted exceptions';
  const abstraction = {
    applicability: ['Synthetic visit metadata only'], method, validationStrategy: claim,
    limitations: ['Check the authorized protocol'], version: '1.0.0',
    syntheticCases: [{ input: 'excused', expected: 'omit' }],
  };
  const topics = ['design'];
  const service = new KnowledgeService(':memory:', {
    safetyChecker: createApprovedAbstractionChecker([{ abstraction, topics }]),
  });
  t.after(() => service.close());
  const evidence = { runId: 'run1', correctionId: 'corr1', artifactDigest: 'a'.repeat(64), artifactRef: 'b'.repeat(64) };
  const source = service.learningCaseOpen(context, {
    hypothesisKey: 'manual',
    sourceEvent: {
      eventId: 'revision:run1:correction:corr1', contributor: 'platform-control', projectionVersion: 'l01-case/1',
      kind: 'revision.manual_edited', runId: evidence.runId, payloadVersion: 2, artifactDigest: evidence.artifactDigest,
      semantics: { note: 'PROTOCOL', evidence, clinical: {
        roleId: 'clinical.dm', scenario: 'dvp.produce', edc: 'rave', baseline: 'V1', visit: 'W6', form: 'LAB',
        field: 'SYNTHETIC_FIELD', condition: 'scheduled', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'PROTOCOL',
      } },
    },
  });
  const submitted = service.captureSafeAbstract(context, {
    schemaVersion: 1, sourceCaseId: source.case.caseId, idempotencyKey: randomUUID(), abstraction, topics,
  }, 'user:proposer');
  assert.equal(submitted.status, 'DELIVERED');
  const { knowledgeId, revision } = submitted;
  const record = service.get(context, knowledgeId, revision);
  const oracle = { method, negative: 'hold', boundary: 0 };
  const suite = buildAcceptanceSuite({
    record, evidence: { documents: { oracle }, sha256: { oracle: digest(oracle) } },
    spec: {
      suiteId: 'synthetic-method',
      checks: [{ claim, evidence: 'oracle', pointer: '/method', op: 'eq', value: record.method }],
      guards: [
        { id: 'denied', group: 'negative', evidence: 'oracle', pointer: '/negative', op: 'eq', value: 'hold' },
        { id: 'empty', group: 'boundary', evidence: 'oracle', pointer: '/boundary', op: 'eq', value: 0 },
      ],
    },
  });
  const unregister = service.registerValidator(context.pluginId, suite);
  try {
    const outcome = await service.validate(context, knowledgeId, revision, suite.id,
      { ...tenant, actorId: 'validation-runner', kind: 'validator' });
    assert.equal(outcome.passed, true);
    assert.equal(outcome.state, 'CANDIDATE');
  } finally { unregister(); }
  return { service, candidateId: knowledgeId, expectedRevision: revision };
}

function deployment(root, origin) {
  const runtimeBundleDigest = 'c'.repeat(64);
  const write = (name, value) => writeFileSync(join(root, name), JSON.stringify(value));
  write('app.json', {
    descriptor: { appId: 'synthetic', version: '1.0.0', displayName: 'Synthetic app', description: 'Test only',
      requiredRoles: ['clinical.dm'], accountability: {
        businessOwner: 'clinical.dm', capabilityLimits: ['Synthetic only'], acceptanceSamples: ['test'] },
    },
    requiredCapabilities: [{ capabilityId: 'probe', version: '1.0.0' }],
    providers: [{ capabilityId: 'probe', version: '1.0.0', pluginId: 'probe', pluginVersion: '1.0.0',
      artifactDigest: 'a'.repeat(64), protocolVersion: '1', inputSchemaVersion: '1', outputSchemaVersion: '1', dependencies: [] }],
    runtimeBundleDigest,
  });
  write('deployment.json', {
    config: {
      scheduler: { enabled: false }, requireReleaseApproval: true, knowledgeServiceUrl: origin,
      knowledgeScope: { mode: 'enterprise', ...tenant }, knowledgeServiceRouteToken: 'env:SYNTHETIC_FIXED_TOKEN',
      identity: { mode: 'enterprise', audience: 'control', issuerAllowlist: ['synthetic'],
        idpUrl: 'https://idp.test.invalid', revocationUrl: 'https://revocation.test.invalid' },
      worker: { profile: 'test', dshHome: root, workspace: root, runtimeBundleDigest, mode: 'child-process',
        isolateRunHome: true, envAllowlist: [], osDomainPolicy: 'required', executionDomain: { kind: 'windows-job' } },
    },
    applications: ['app.json'],
    catalog: { catalogId: 'test.catalog', runtimeBundleDigest, defaultSelectionId: 'test.model',
      entries: [{ selectionId: 'test.model', provider: 'test', model: 'test', displayName: 'Test',
        adapter: 'test', adapterVersion: '1', enabled: true, verification: 'provider-declared',
        capabilities: { contextWindow: 1000, modalities: ['text'] }, parameters: { maxTokens: true } }] },
  });
  write('directory.json', {
    source: 'synthetic', ...tenant, capturedAt: new Date().toISOString(),
    projects: [{ projectId: context.projectId, members: [{
      subjectId: reviewer.actorId, state: 'active', expiresAt: new Date(Date.now() + 120_000).toISOString(),
      clinicalRoles: ['clinical.qc'],
    }] }],
  });
}

async function call(port, subject, body, endpoint) {
  const assertion = {
    version: 1, issuer: 'synthetic', audience: 'control', orgId: tenant.orgId, subject,
    keyId: 'login', roles: ['reviewer'], assertionId: randomUUID(),
    issuedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    signature: '',
  };
  assertion.signature = sign(null, Buffer.from(signedAssertionPayload(assertion)), login.privateKey).toString('base64url');
  const path = endpoint ?? ('/api/knowledge/review/candidates' + (body ? '/accept' : ''));
  const response = await fetch('http://127.0.0.1:' + port + path, {
    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000),
    headers: { authorization: 'DSH-Assertion ' + JSON.stringify(assertion), 'content-type': 'application/json' },
  });
  return { status: response.status, data: await response.json() };
}

async function runControl(origin, installed, issue, action) {
  const root = mkdtempSync(join(tmpdir(), 'review-hosted-'));
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  deployment(root, origin);
  const child = fork(new URL('../lib/api-cli.js', import.meta.url), [
    '--entry', 'hosted', '--deployment', join(root, 'deployment.json'), '--port', String(port),
  ], {
    execArgv: ['--import', new URL('./fixtures/review-preload.mjs', import.meta.url).href], silent: true,
    env: { ...process.env, NODE_ENV: 'development', DSH_HOME: root,
      EC_CLINICAL_PG_URL: process.env.EC_CLINICAL_PG_URL ?? process.env.KNOWLEDGE_PG_URL,
      EC_CLINICAL_MEMBERSHIP_DIRECTORY: join(root, 'directory.json'), EC_CLINICAL_MEMBERSHIP_SYNC_MS: '60000',
      SYNTHETIC_IDP_PUBLIC_KEY: login.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      SYNTHETIC_DELEGATION: installed ? 'enabled' : 'disabled', SYNTHETIC_KNOWLEDGE_ORIGIN: origin,
      SYNTHETIC_FIXED_TOKEN: randomUUID() },
  });
  const closed = once(child, 'close');
  child.on('message', ({ id, input, scope }) => child.send({ id, credential: issue(input, scope) }));
  let error = '';
  child.stderr.on('data', chunk => { error += chunk; });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('control startup timeout')), 30_000);
      child.stdout.on('data', chunk => {
        if (chunk.toString().includes('Workbench ready')) { clearTimeout(timer); resolve(); }
      });
      child.once('exit', () => {
        clearTimeout(timer);
        const code = error.match(/\b[A-Z][A-Z_]{5,}\b/)?.[0] ?? 'STARTUP_FAILED';
        reject(new Error('control startup failed: ' + code));
      });
    });
    await action(port);
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await closed;
    rmSync(root, { recursive: true, force: true });
  }
}

test('编译 hosted CLI → 受信预加载签发器 → 真实知识服务，个人岗位验收写入同一审计主体', async t => {
  requireDrillPg();
  const { service, ...command } = await prepare(t);
  let named = false;
  service.setLensViewerResolver(who => named && who.actorId === reviewer.actorId
    ? { role: 'qc', caseAuthorizations: [command.candidateId] } : undefined);
  const issued = [], authenticated = [], approved = [];
  const principalByToken = new Map();
  const issue = (r, scope) => {
    if (r.actorId !== reviewer.actorId || r.kind !== reviewer.kind || ![read, accept, detail].includes(r.purpose) ||
        scope.projectId !== context.projectId || scope.orgId !== tenant.orgId || scope.region !== tenant.region) return;
    if (r.purpose === detail && (scope.knowledgeId !== command.candidateId ||
        scope.revision !== command.expectedRevision || r.path !== '/review/candidates/detail')) return;
    issued.push(r.purpose);
    const token = randomUUID();
    principalByToken.set(token, reviewer);
    return { token, signature: sign(null, bytes(r), gateway.privateKey).toString('base64') };
  };
  const server = createKnowledgeServiceServer({
    service, authenticator: credentialAuthenticator([]),
    serviceAuthenticator(req) {
      const token = req.headers.authorization?.slice(7);
      const found = principalByToken.get(token);
      if (!found || !principalByToken.delete(token)) throw new Error('denied');
      authenticated.push(found.actorId);
      return found;
    },
    serviceTrust: { trustedUpstreams: ['gateway'], audience: 'knowledge', acceptedPurposes: [read, accept, detail] },
    verifyServiceSignature: r => verify(null, bytes(r), gateway.publicKey, Buffer.from(r.signature, 'base64')),
    authorizeLearningProject: r => r.actorId === reviewer.actorId && r.pluginId === context.pluginId &&
      r.projectId === context.projectId && r.orgId === tenant.orgId && r.region === tenant.region,
    clinicalReviewAuthority(r) {
      if (r.actorId !== reviewer.actorId || r.roleId !== 'clinical.dm' || r.correctionId !== 'corr1' ||
          r.projectId !== context.projectId || r.runId !== 'run1') throw new Error('unapproved');
      approved.push(r.actorId);
      return { source: 'synthetic', capturedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  await runControl(origin, false, issue, async port => {
    const result = await call(port, 'independent', command);
    assert.equal(result.status, 403);
    assert.equal(result.data.code, 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED');
    assert.equal(issued.length, 0);
    assert.equal(service.get(context, command.candidateId).state, 'CANDIDATE');
  });
  await runControl(origin, true, issue, async port => {
    const foreign = await call(port, 'unlisted', command);
    assert.equal(foreign.status, 403);
    assert.equal(issued.length, 0);
    const list = await call(port, 'independent');
    assert.equal(list.status, 200, list.data.code);
    assert.deepEqual(list.data.items.map(row => row.candidateId), [command.candidateId]);
    const lens = (subject, revision = command.expectedRevision) => call(port, subject, {
      knowledgeId: command.candidateId, revision,
    }, '/api/knowledge/lens/read');
    assert.equal((await lens('unlisted')).status, 403);
    assert.ok((await lens('independent', command.expectedRevision + 1)).status >= 400);
    assert.ok(!issued.includes(detail));
    const denied = await lens('independent');
    assert.equal(denied.status, 403);
    assert.equal(denied.data.code, 'KNOWLEDGE_REVIEW_NOT_ALLOWED');
    named = true;
    const reviewed = await lens('independent');
    assert.equal(reviewed.status, 200, reviewed.data.code);
    assert.equal(reviewed.data.finding.knowledgeId, command.candidateId);
    assert.equal(reviewed.data.evidence.revision, command.expectedRevision);
    assert.deepEqual(reviewed.data.reviewDetail, {
      method: 'Check exceptions before marking a visit as required.', contentDigest: list.data.items[0].contentDigest,
    });
    assert.doesNotMatch(JSON.stringify(reviewed.data), /SYNTHETIC_FIELD|scheduled/);
    assert.equal(issued.filter(purpose => purpose === detail).length, 2);
    const accepted = await call(port, 'independent', command);
    assert.equal(accepted.status, 200, accepted.data.code);
    assert.equal(accepted.data.lifecycle, 'ACTIVE');
    assert.equal(accepted.data.acceptedEvents[0].acceptedBy, reviewer.actorId);
    assert.equal(service.get(context, command.candidateId).state, 'ACTIVE');
    assert.ok(issued.includes(read) && issued.includes(accept));
    assert.deepEqual(authenticated, issued.map(() => reviewer.actorId));
    assert.ok(approved.length >= 2 && approved.every(id => id === reviewer.actorId));
    assert.equal(principalByToken.size, 0);
  });
});
