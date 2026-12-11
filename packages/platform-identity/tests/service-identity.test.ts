/** Service identity verification regression (IDN-06): trusted upstream, audience, granted and
 *  accepted purpose, validity window and delegation subject, in that order. Pure objects only —
 *  no credential is signed and no network is contacted. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isServiceCredentialExpiring,
  verifyServicePresentation,
  type ServicePresentation,
  type ServiceRequestContext,
  type ServiceTrust,
} from '../src/enterprise/index.ts';

const NOT_BEFORE = '2026-12-01T09:00:00Z';
const NOT_AFTER = '2026-12-01T11:00:00Z';
const AT = '2026-12-01T10:00:00Z';

function makePresentation(overrides: Partial<ServicePresentation> = {}): ServicePresentation {
  const base: ServicePresentation = {
    subjectService: 'svc-knowledge-indexer',
    audience: 'knowledge-http',
    keyId: 'key-1',
    purposes: ['knowledge.read', 'knowledge.write'],
    notBefore: NOT_BEFORE,
    notAfter: NOT_AFTER,
    delegation: { subject: 'user-001', kind: 'operator', projectId: 'proj-1' },
  };
  return { ...base, ...overrides };
}

function makeTrust(overrides: Partial<ServiceTrust> = {}): ServiceTrust {
  const base: ServiceTrust = {
    trustedUpstreams: ['svc-knowledge-indexer', 'svc-search-gateway'],
    audience: 'knowledge-http',
    acceptedPurposes: ['knowledge.read'],
  };
  return { ...base, ...overrides };
}

function makeRequest(overrides: Partial<ServiceRequestContext> = {}): ServiceRequestContext {
  return { purpose: 'knowledge.read', at: AT, ...overrides };
}

function verify(
  presentation: Partial<ServicePresentation> = {},
  trust: Partial<ServiceTrust> = {},
  request: Partial<ServiceRequestContext> = {},
) {
  return verifyServicePresentation({
    presentation: makePresentation(presentation),
    trust: makeTrust(trust),
    request: makeRequest(request),
  });
}

test('accepts a trusted, in-window service presentation and passes subject and delegation through', () => {
  const delegation: NonNullable<ServicePresentation['delegation']> = {
    subject: 'user-001',
    kind: 'operator',
    projectId: 'proj-1',
  };
  const decision = verify({ delegation });
  assert.deepEqual(decision, {
    accepted: true,
    subjectService: 'svc-knowledge-indexer',
    delegation,
  });
});

test('rejects with SERVICE_SUBJECT_UNTRUSTED when the service is not a trusted upstream', () => {
  assert.deepEqual(verify({ subjectService: 'svc-unknown' }), {
    accepted: false,
    code: 'SERVICE_SUBJECT_UNTRUSTED',
  });
});

test('rejects with SERVICE_AUDIENCE_MISMATCH when the audience differs from the entry audience', () => {
  assert.deepEqual(verify({ audience: 'another-entry' }), {
    accepted: false,
    code: 'SERVICE_AUDIENCE_MISMATCH',
  });
});

test('rejects with SERVICE_PURPOSE_NOT_GRANTED when the credential does not grant the purpose', () => {
  assert.deepEqual(verify({ purposes: ['knowledge.write'] }), {
    accepted: false,
    code: 'SERVICE_PURPOSE_NOT_GRANTED',
  });
});

test('rejects with SERVICE_PURPOSE_NOT_ACCEPTED when the entry does not accept the purpose', () => {
  assert.deepEqual(verify({}, { acceptedPurposes: ['knowledge.write'] }), {
    accepted: false,
    code: 'SERVICE_PURPOSE_NOT_ACCEPTED',
  });
});

test('rejects with SERVICE_TIME_INVALID when an instant cannot be parsed', () => {
  assert.deepEqual(verify({}, {}, { at: 'not-a-time' }), { accepted: false, code: 'SERVICE_TIME_INVALID' });
  assert.deepEqual(verify({ notAfter: 'not-a-time' }), { accepted: false, code: 'SERVICE_TIME_INVALID' });
});

test('rejects with SERVICE_TIME_INVALID when the request falls outside the window', () => {
  assert.deepEqual(verify({}, {}, { at: '2026-12-01T08:59:59Z' }), {
    accepted: false,
    code: 'SERVICE_TIME_INVALID',
  });
  assert.deepEqual(verify({}, {}, { at: '2026-12-01T11:00:01Z' }), {
    accepted: false,
    code: 'SERVICE_TIME_INVALID',
  });
});

test('rejects with SERVICE_DELEGATION_SUBJECT_MISSING when there is no delegation', () => {
  assert.deepEqual(verify({ delegation: null }), {
    accepted: false,
    code: 'SERVICE_DELEGATION_SUBJECT_MISSING',
  });
});

test('rejects with SERVICE_DELEGATION_SUBJECT_MISSING when the delegation subject is blank', () => {
  assert.deepEqual(verify({ delegation: { subject: '   ', kind: 'service' } }), {
    accepted: false,
    code: 'SERVICE_DELEGATION_SUBJECT_MISSING',
  });
});

test('accepts at exactly notBefore and at exactly notAfter', () => {
  assert.equal(verify({}, {}, { at: NOT_BEFORE }).accepted, true);
  assert.equal(verify({}, {}, { at: NOT_AFTER }).accepted, true);
});

test('reports SERVICE_SUBJECT_UNTRUSTED before the audience check', () => {
  assert.deepEqual(verify({ subjectService: 'svc-unknown', audience: 'another-entry' }), {
    accepted: false,
    code: 'SERVICE_SUBJECT_UNTRUSTED',
  });
});

test('isServiceCredentialExpiring is true only inside the window and within the horizon', () => {
  const presentation = makePresentation();
  assert.equal(isServiceCredentialExpiring(presentation, '2026-12-01T10:59:30Z', 60_000), true);
  assert.equal(isServiceCredentialExpiring(presentation, '2026-12-01T10:00:00Z', 60_000), false);
  assert.equal(isServiceCredentialExpiring(presentation, '2026-12-01T11:00:01Z', 60_000), false);
});

test('isServiceCredentialExpiring is false for an unparseable instant', () => {
  assert.equal(isServiceCredentialExpiring(makePresentation(), 'not-a-time', 60_000), false);
});

test('does not modify its inputs', () => {
  const presentation = makePresentation();
  const trust = makeTrust();
  const request = makeRequest();
  const before = JSON.stringify({ presentation, trust, request });
  verifyServicePresentation({ presentation, trust, request });
  verifyServicePresentation({ presentation, trust, request });
  assert.equal(JSON.stringify({ presentation, trust, request }), before);
});
