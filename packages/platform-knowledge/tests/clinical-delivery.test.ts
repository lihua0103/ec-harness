// Real loopback HTTP + server credentials + knowledge service. Only persistence is a test double.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { HttpKnowledgeAccess, InProcessKnowledgeAccess } from '../src/access.ts';
import { CLINICAL_OPEN_ROUTE, createKnowledgeServiceServer, credentialAuthenticator, headerIdentityAuthenticator } from '../src/http.ts';
import { KnowledgeService, type KnowledgeStoreLike } from '../src/service.ts';
import type { LearningCaseRecord, LearningCaseStatus } from '../src/learning.ts';

const scope = { pluginId: 'dm-dvp', orgId: 'org1', region: 'eu', projectId: 'study1' };
const principal = { actorId: 'control', kind: 'service' as const, orgId: 'org1', region: 'eu', pluginIds: ['dm-dvp'] };
const event = {
  eventId: 'revision:run1:correction:cor1', runId: 'run1', contributor: 'platform-control', projectionVersion: 'l01-case/1',
  kind: 'revision.manual_edited' as const, payloadVersion: 2, semantics: {
    note: 'METADATA', evidence: { runId: 'run1', correctionId: 'cor1' },
    clinical: { scenario: 'dvp.produce', roleId: 'clinical.dm', edc: 'rave', baseline: 'V1', visit: 'W6', form: 'LAB',
      field: 'CONFIDENTIAL_FIELD', condition: 'SCHEDULED', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'METADATA' as const },
  },
};
const data = { sourceEvent: event, hypothesisKey: 'PENDING_ANALYSIS' };
const payload = { ...data, context: scope };
const forwarded = { 'x-dsh-subject': 'control', 'x-dsh-kind': 'service', 'x-dsh-org': 'org1', 'x-dsh-region': 'eu' };

async function rig(t: TestContext, mode: 'normal' | 'no-service' | 'trust' = 'normal') {
  const cases = new Map<string, LearningCaseRecord>();
  const service = new KnowledgeService({
    learningCaseGet: (id: string) => cases.get(id),
    learningCaseInsert: (c: LearningCaseRecord) => cases.set(c.caseId, c),
    learningCaseByEventKey: (_tenant: unknown, plugin: string, id: string) =>
      [...cases.values()].find(c => c.pluginId === plugin && id === c.sourceEvent.eventId),
    learningCasesList: () => [...cases.values()],
    flags: () => undefined,
    learningCaseUpdateStatus: (id: string, status: LearningCaseStatus) => ({ ...cases.get(id), status }),
  } as unknown as KnowledgeStoreLike);
  const server = createKnowledgeServiceServer({
    service, authenticator: headerIdentityAuthenticator({ token: 'user' }),
    ...(mode !== 'no-service' ? { serviceAuthenticator: credentialAuthenticator([
      { token: 'delivery', principal },
      { token: 'operator', principal: { ...principal, kind: 'operator' } },
      { token: 'wrong-plugin', principal: { ...principal, pluginIds: ['edc-build'] } },
      { token: 'no-scope', principal: { ...principal, pluginIds: undefined } },
    ]) } : {}),
    ...(mode === 'trust' ? { serviceTrust: {
      trustedUpstreams: ['control'], audience: 'knowledge', acceptedPurposes: ['validation', 'knowledge.learning.correction'],
    } } : {}),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture');
  const url = 'http://127.0.0.1:' + address.port;
  const call = (path: string, token: string, body: unknown = payload, headers: Record<string,string> = {}) =>
    fetch(url + path, { method: 'POST', body: JSON.stringify(body), headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json', ...forwarded, ...headers,
    } });
  const http = new HttpKnowledgeAccess(url, { serviceToken: 'delivery', token: 'user' });
  return { cases, http, embedded: new InProcessKnowledgeAccess(service), call, url };
}

test('clinical delivery requires an independent service credential, not self-reported kind or the legacy route', async t => {
  const { call, cases } = await rig(t);
  assert.equal((await call('/learning/cases/open', 'user')).status, 403);
  assert.equal((await call(CLINICAL_OPEN_ROUTE, 'user')).status, 401);
  for (const token of ['operator', 'wrong-plugin', 'no-scope'])
    assert.equal((await call(CLINICAL_OPEN_ROUTE, token)).status, 403);
  for (const patch of [{ orgId: 'other' }, { region: 'other' }, { orgId: undefined }, { projectId: '' }, { pluginId: 'edc-build' }])
    assert.equal((await call(CLINICAL_OPEN_ROUTE, 'delivery', { ...payload, context: { ...scope, ...patch } })).status, 403);
  assert.equal((await call(CLINICAL_OPEN_ROUTE, 'delivery', { ...payload, hypothesisKey: 'other' })).status, 403);
  for (const eventId of ['evt', 'revision:other:correction:cor1', 'revision:run1:correction:other']) {
    assert.equal((await call(CLINICAL_OPEN_ROUTE, 'delivery', { ...payload, sourceEvent: { ...event, eventId } })).status, 400);
  }
  assert.equal((await call(CLINICAL_OPEN_ROUTE, 'delivery', { ...payload, sourceEvent: { ...event, contributor: 'client' } })).status, 400);
  assert.equal(cases.size, 0);
});

test('header-only deployment refuses clinical delivery even with a service-kind header', async t => {
  const { call, cases } = await rig(t, 'no-service');
  assert.equal((await call(CLINICAL_OPEN_ROUTE, 'user')).status, 403);
  assert.equal(cases.size, 0);
});

test('the generic control proxy cannot borrow dedicated credentials, in either transport', async t => {
  const { http, embedded, cases, url } = await rig(t);
  for (const access of [http, embedded]) {
    for (const malformed of [{ ...principal, kind: 'operator' as const }, { ...principal, pluginIds: [] }])
      await assert.rejects(async () => access.learningCaseOpen(malformed, scope, data), /CLINICAL_DELIVERY_FORBIDDEN/);
  }
  const ambiguous = new HttpKnowledgeAccess(url, { token: 'delivery', validatorToken: 'delivery' });
  await assert.rejects(async () => ambiguous.learningCaseOpen(principal, scope, data), /CLINICAL_DELIVERY_FORBIDDEN/);
  assert.equal(cases.size, 0);
});

test('trusted HTTP client opens and replays a case, ordinary list/dispose omit restricted detail', async t => {
  const { cases, http, embedded } = await rig(t);
  const opened = await http.learningCaseOpen(principal, scope, data);
  const id = opened.case.caseId;
  assert.equal(opened.duplicate, false);
  assert.deepEqual(cases.get(id)?.sourceEvent.semantics, event.semantics);
  assert.equal((await http.learningCaseOpen(principal, scope, data)).duplicate, true);
  assert.equal(cases.size, 1);
  const reader = { ...principal, kind: 'agent' as const };
  for (const access of [http, embedded]) {
    const [entry] = await access.learningCases(reader, scope, { caseId: id });
    assert.equal(entry.caseId, id);
    assert.equal(entry.sourceEvent.semantics, undefined);
    const result = await access.learningCaseDispose(reader, scope, id, 'PENDING');
    assert.equal(result.sourceEvent.semantics, undefined);
    assert.equal(cases.get(id)?.sourceEvent.semantics?.clinical?.field, 'CONFIDENTIAL_FIELD');
  }
});

test('legacy v1 and v2 note events retain their channel and shape', async t => {
  const { http } = await rig(t);
  const { payloadVersion, semantics, ...legacy } = event;
  for (const sourceEvent of [legacy, { ...legacy, eventId: 'v2', payloadVersion,
    semantics: { evidence: semantics.evidence, note: 'legacy note' } }]) {
    const result = await http.learningCaseOpen({ ...principal, kind: 'agent' }, scope, { ...data, sourceEvent });
    assert.deepEqual(result.case.sourceEvent, sourceEvent);
  }
});

test('serviceTrust additionally requires the clinical purpose and the delegated project', async t => {
  const { call } = await rig(t, 'trust');
  const purpose = 'knowledge.learning.correction';
  function headers(projectId: string, p: string = purpose) {
    return { 'x-dsh-service-signature': 'synthetic-gateway-attestation', 'x-dsh-purpose': p,
      'x-dsh-service-presentation': JSON.stringify({
        subjectService: 'control', audience: 'knowledge', keyId: 'fixture',
        purposes: [purpose, 'validation'], notBefore: '2020-01-01T00:00:00Z', notAfter: '2080-01-01T00:00:00Z',
        delegation: { kind: 'service', subject: 'controller', projectId },
      }) };
  }
  for (const h of [{}, headers('other'), headers(scope.projectId, 'validation')])
    assert.equal((await call(CLINICAL_OPEN_ROUTE, 'delivery', payload, h)).status, 403);
  assert.equal((await call(CLINICAL_OPEN_ROUTE, 'delivery', payload, headers(scope.projectId))).status, 200);
});
