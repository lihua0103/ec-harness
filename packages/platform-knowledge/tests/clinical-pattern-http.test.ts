import { approvedReview } from './fixtures/clinical-acceptance.js';
// Loopback HTTP with credential mapping, the actual service and an in-memory persistence double.
import { test, type TestContext } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { KnowledgeService, type KnowledgeStoreLike } from '../src/service.js';
import { digest } from '../src/schema.js';
import type { LearningCaseRecord } from '../src/learning.js';
import type { ResolveClinicalGrant } from '../src/learning/clinical-patterns.js';
import {
  createKnowledgeServiceServer, credentialAuthenticator, headerIdentityAuthenticator, CLINICAL_PATTERNS_ROUTE,
  CLINICAL_OPEN_ROUTE, type KnowledgeServiceServerOptions,
} from '../src/http.js';

const tenant = { orgId: 'T1', region: 'EU' };
const pluginId = 'dm-dvp';
const ref = { caseId: 'case-a', projectId: 'study-a' };
const payload = { pluginId, cases: [ref] };
const context = { ...tenant, pluginId, projectId: ref.projectId };
const operator = { ...tenant, actorId: 'auditor', kind: 'operator' as const, pluginIds: [pluginId] };
const ordinary = credentialAuthenticator([
  { token: 'reader', principal: { ...operator, kind: 'agent', actorId: 'reader' } },
  { token: 'legacy', principal: { ...operator, kind: 'agent', pluginIds: undefined } },
  { token: 'foreign', principal: { ...operator, pluginIds: ['edc-build'] } },
]);
const serviceAuth = credentialAuthenticator([
  { token: 'operator', principal: operator },
  { token: 'control', principal: { ...operator, kind: 'service' } },
  { token: 'wrong', principal: { ...operator, pluginIds: ['edc-build'] } },
  { token: 'missing', principal: { ...operator, pluginIds: undefined } },
  { token: 'unscoped', principal: { ...operator, orgId: undefined } },
]);
const sourceEvent: LearningCaseRecord['sourceEvent'] = {
  contributor: 'platform-control', projectionVersion: 'l01-case/1', kind: 'revision.manual_edited',
  eventId: 'revision:run-a:correction:c-a', runId: 'run-a', payloadVersion: 2,
  artifactDigest: 'b'.repeat(64), semantics: {
    note: 'PROTOCOL', evidence: { runId: 'run-a', correctionId: 'c-a', artifactDigest: 'b'.repeat(64), artifactRef: 'c'.repeat(64) },
    clinical: { roleId: 'clinical.dm', scenario: 'dvp.produce', edc: 'RAVE1', baseline: 'V2', visit: 'W6',
      form: 'LAB', field: 'RESULT', condition: 'SCHEDULED', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'PROTOCOL' },
  },
};
const record: LearningCaseRecord = {
  ...context, caseId: ref.caseId, status: 'PROPOSED', hypothesisKey: 'PENDING_ANALYSIS', sourceEvent,
  createdAt: '2026-12-17', updatedAt: '2026-12-17', proposal: {
    sourceCaseId: ref.caseId, knowledgeId: 'K-a', revision: 1, proposedBy: 'author', proposedAt: '2026-12-17',
  },
};
const revision = { ...tenant, pluginId, scope: 'plugin', state: 'ACTIVE', knowledgeId: 'K-a', revision: 1,
  contentDigest: digest('method') };
const grant: ResolveClinicalGrant = () => ({
  authorized: true, familyId: 'family-a', original: true, use: 'LEARNING',
  review: { caseId: ref.caseId, knowledgeId: 'K-a', revision: 1, reviewerId: 'independentQC', independent: true,
    sourceDigest: digest(sourceEvent), contentDigest: revision.contentDigest },
});

async function fixture(t: TestContext, options: Partial<KnowledgeServiceServerOptions> = {}) {
  let reads = 0;
  let withdrawn = false;
  const service = new KnowledgeService({
    flags: () => undefined,
    regionRevocationState: () => ({ revocations: 0, floor: 0, enrolled: false }),
    transaction: <T>(fn: () => T) => fn(),
    learningCaseGet: (key: string) => { reads++; return key === ref.caseId ? record : undefined; },
    learningCasesList: () => { reads++; return [record]; },
    learningCaseProjectStats: (_t: unknown, _p: string, _s: unknown, projectId: string) => [{ projectId }],
    get: () => revision,
    recentEvents: () => approvedReview(record, revision.contentDigest),
    releaseWithdrawal: () => withdrawn ? { releaseId: 'withdrawn' } : undefined,
  } as unknown as KnowledgeStoreLike);
  const server = createKnowledgeServiceServer({
    service, authenticator: ordinary, serviceAuthenticator: serviceAuth, resolveClinicalGrant: grant, ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture');
  const call = (path = CLINICAL_PATTERNS_ROUTE, token = 'operator', body: unknown = payload,
    headers: Record<string, string> = {}) => fetch('http://127.0.0.1:' + address.port + path, {
    method: 'POST', body: JSON.stringify(body), headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json',
      'x-dsh-subject': 'spoof', 'x-dsh-kind': 'operator', 'x-dsh-org': 'T1', 'x-dsh-region': 'EU',
      'x-dsh-plugin-ids': pluginId, ...headers,
    },
  });
  return { call, reads: () => reads, withdraw: () => { withdrawn = true; } };
}

test('controlled operator receives a pending summary only while the revision is active', async t => {
  const grants: unknown[] = [];
  const { call, withdraw } = await fixture(t, { resolveClinicalGrant: req => { grants.push(req); return grant(req); } });
  const response = await call();
  assert.equal(response.status, 200);
  assert.deepEqual(grants, [{ ...context, actorId: 'auditor', caseId: ref.caseId }]);
  const result = (await response.json()).result;
  assert.equal(result[0].familyCount, 1);
  assert.equal(result[0].state, 'PENDING');
  assert.doesNotMatch(JSON.stringify(result), /case-a|study-a|run-a|K-a|family-a|PROTOCOL|W6|RESULT|independentQC/);
  withdraw();
  assert.deepEqual((await (await call()).json()).result, []);
});

test('no service channel, shared channel, header-only identity, missing grant and wrong scopes all deny', async t => {
  for (const options of [{ serviceAuthenticator: undefined }, { serviceAuthenticator: ordinary },
    { serviceAuthenticator: headerIdentityAuthenticator() }, { resolveClinicalGrant: undefined }]) {
    const { call, reads } = await fixture(t, options);
    assert.equal((await call()).status, 403);
    assert.equal(reads(), 0);
  }
  const { call, reads } = await fixture(t);
  for (const token of ['reader', 'unknown', 'control', 'missing', 'wrong', 'unscoped'])
    assert.equal((await call(CLINICAL_PATTERNS_ROUTE, token)).status, 403);
  assert.equal(reads(), 0);
});

test('body cannot grant itself permissions, inject evidence or exceed the reference limit', async t => {
  let grants = 0;
  const { call, reads } = await fixture(t, { resolveClinicalGrant: req => { grants++; return grant(req); } });
  for (const body of [null, [], { ...payload, actorId: 'auditor' }, { ...payload, authorized: true },
    { ...payload, orgId: 'T1' }, { ...payload, pluginId: [pluginId] }, { ...payload, cases: [] },
    { ...payload, cases: Array(201).fill(ref) }, { ...payload, cases: [null] },
    { ...payload, cases: [{ ...ref, state: 'ACTIVE' }] }, { ...payload, cases: [{ ...ref, projectId: '' }] },
    { ...payload, cases: [{ ...ref, review: { independent: true } }] }])
    assert.equal((await call(CLINICAL_PATTERNS_ROUTE, 'operator', body)).status, 400);
  assert.equal(grants, 0);
  assert.equal(reads(), 0);
});

test('denied or failed grant refuses whole request before the first case read, with no error disclosure', async t => {
  for (const failed of [() => ({ authorized: false }), () => { throw new Error('private-grant-log'); },
    () => Promise.reject(new Error('private-grant-log'))]) {
    const { call, reads } = await fixture(t, {
      resolveClinicalGrant: req => req.caseId === ref.caseId ? grant(req) : failed() as never,
    });
    const res = await call(CLINICAL_PATTERNS_ROUTE, 'operator', { pluginId, cases: [ref, { ...ref, caseId: 'b' }] });
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { ok: false, error: 'CLINICAL_PATTERN_FORBIDDEN' });
    assert.equal(reads(), 0);
  }
});

test('project ACL covers every learning route, rejects missing project and authorizes each aggregation reference', async t => {
  const seen: unknown[] = [];
  const { call, reads } = await fixture(t, { authorizeLearningProject: request => {
    seen.push(request);
    return request.projectId === ref.projectId;
  } });
  for (const path of ['open', 'list', 'dispose', 'propose', 'projects'].map(s => '/learning/cases/' + s)
    .concat(CLINICAL_OPEN_ROUTE, '/learning/capture-safe')) {
    const token = ['/learning/capture-safe', CLINICAL_OPEN_ROUTE].includes(path) ? 'control' : 'reader';
    const res = await call(path, token, { context: { ...context, projectId: 'other' }, authorized: true });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'LEARNING_PROJECT_FORBIDDEN');
  }
  assert.equal((await call('/learning/cases/projects', 'reader', { context: { pluginId } })).status, 403);
  assert.equal((await call(CLINICAL_PATTERNS_ROUTE, 'operator', {
    pluginId, cases: [ref, { projectId: 'other', caseId: 'b' }],
  })).status, 403);
  assert.equal(reads(), 0);
  assert.equal((await call('/learning/cases/list', 'reader', { context })).status, 200);
  assert.deepEqual(seen.at(-1), { ...context, actorId: 'reader', kind: 'agent', path: '/learning/cases/list' });
  const projects = await call('/learning/cases/projects', 'reader', { context });
  assert.deepEqual((await projects.json()).result, [{ projectId: ref.projectId }]);
  assert.equal((await call()).status, 200);
});

test('ACL only accepts literal true and masks exceptions, explicit plugin grants apply even without ACL', async t => {
  for (const acl of [() => 1, () => Promise.resolve(true), () => { throw new Error('private-acl-log'); }]) {
    const { call, reads } = await fixture(t, { authorizeLearningProject: acl as unknown as () => boolean });
    const response = await call('/learning/cases/list', 'reader', { context });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { ok: false, error: 'LEARNING_PROJECT_FORBIDDEN' });
    assert.equal(reads(), 0);
  }
  const { call } = await fixture(t);
  assert.equal((await call('/learning/cases/list', 'foreign', { context })).status, 403);
  assert.equal((await call('/learning/cases/list', 'legacy', { context })).status, 200);
});

test('trusted service must delegate operator, subject, purpose and any project restriction', async t => {
  const purpose = 'knowledge.learning.patterns';
  const serviceTrust = { trustedUpstreams: ['gateway'], audience: 'knowledge', acceptedPurposes: [purpose, 'validation'] };
  const { call, reads } = await fixture(t, { serviceTrust });
  const headers = (subject = 'auditor', kind = 'operator', projectId = ref.projectId, requested = purpose) => ({
    'x-dsh-service-signature': 'synthetic-gateway-attestation', 'x-dsh-purpose': requested,
    'x-dsh-service-presentation': JSON.stringify({ subjectService: 'gateway', audience: 'knowledge', keyId: 'fixture',
      purposes: [purpose, 'validation'], notBefore: '2020-01-01T00:00:00Z', notAfter: '2080-01-01T00:00:00Z',
      delegation: { kind, subject, projectId },
    }),
  });
  for (const h of [{}, headers('other'), headers('auditor', 'service'), headers('auditor', 'operator', 'foreign'),
    headers('auditor', 'operator', ref.projectId, 'validation')])
    assert.equal((await call(CLINICAL_PATTERNS_ROUTE, 'operator', payload, h)).status, 403);
  assert.equal(reads(), 0);
  assert.equal((await call(CLINICAL_PATTERNS_ROUTE, 'operator', payload, headers())).status, 200);
  for (const servicePresentationVerifier of [
    () => { throw new Error('private-verifier'); }, () => ({ accepted: false, code: 'private-verifier' }),
  ]) {
    const server = await fixture(t, { serviceTrust, servicePresentationVerifier });
    const denial = await server.call(CLINICAL_PATTERNS_ROUTE, 'operator', payload, headers());
    assert.equal(denial.status, 403);
    assert.deepEqual(await denial.json(), { ok: false, error: 'CLINICAL_PATTERN_FORBIDDEN' });
    assert.equal(server.reads(), 0);
  }
});
