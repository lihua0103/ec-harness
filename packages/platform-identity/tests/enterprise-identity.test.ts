/** Enterprise identity logic regression (IDN-02/03/05, ENT-01, PRJ-09/10): trusted-assertion
 *  acceptance, revocation-ledger behaviour with in-flight runs, tenant directory lifecycle and
 *  post-scoped operation grants. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { IdentityError } from '../src/index.ts';
import {
  OPERATION_CLASSES,
  assertNotRevoked,
  assertOperationAllowed,
  applyTenantChange,
  bindExternalProjectId,
  createRevocationLedger,
  createTenantDirectory,
  externalProjectBindings,
  history,
  inFlightRunPolicy,
  owningWorkspace,
  recordRevocation,
  registerTenant,
  registerWorkspace,
  tenantAuditTrail,
  tenantRecord,
  tenantScopedKey,
  verifyEnterpriseAssertion,
  type GrantsByPost,
  type OperationClass,
  type TenantRegistrationInput,
} from '../src/enterprise/index.ts';

const NOW = Date.parse('2026-12-01T10:00:00Z');
const REVOKED_AT = Date.parse('2026-12-01T10:05:00Z');
const ISSUER = 'https://idp.corporate.example';
const AUDIENCE = 'dsh-control';

const validAssertion = {
  issuer: ISSUER,
  subject: 'user-001',
  audience: AUDIENCE,
  issuedAt: '2026-12-01T09:00:00Z',
  expiresAt: '2026-12-01T11:00:00Z',
  tenantId: 'tenant-a',
  postId: 'post-operator',
  channel: 'idp',
};

const verifyOptions = {
  now: NOW,
  trustedIssuers: [ISSUER],
  expectedAudience: AUDIENCE,
};

const registration = {
  tenantId: 'tenant-a',
  owner: 'post-iam-a',
  dataClassification: 'restricted',
  region: 'cn-north-1',
  budget: 250_000,
  authorizationSource: 'contract-2026-018',
};

const code = (thrown: unknown): string => (thrown instanceof IdentityError ? thrown.code : 'NOT_IDENTITY_ERROR');

test('IDN-02: a valid trusted assertion verifies and carries tenant and post', () => {
  const result = verifyEnterpriseAssertion(validAssertion, verifyOptions);
  if (result.ok !== true) throw new Error('a valid trusted assertion must verify');
  assert.equal(result.assertion.issuer, ISSUER);
  assert.equal(result.assertion.subject, 'user-001');
  assert.equal(result.assertion.tenantId, 'tenant-a');
  assert.equal(result.assertion.postId, 'post-operator');
  assert.equal(result.signatureVerified, false);
  const viaGateway = verifyEnterpriseAssertion({ ...validAssertion, channel: 'gateway', postId: undefined }, verifyOptions);
  if (viaGateway.ok !== true) throw new Error('a gateway assertion must verify');
  assert.equal(viaGateway.assertion.channel, 'gateway');
  assert.equal(viaGateway.assertion.postId, undefined);
  assert.equal(viaGateway.signatureVerified, false);
});

test('IDN-02: a missing assertion is refused and never becomes a local identity', () => {
  assert.deepEqual(
    verifyEnterpriseAssertion(undefined, verifyOptions),
    { ok: false, code: 'ASSERTION_MISSING' },
  );
  assert.deepEqual(
    verifyEnterpriseAssertion(null, verifyOptions),
    { ok: false, code: 'ASSERTION_MISSING' },
  );
});

test('IDN-02: local-identity substitutes are rejected without any fallback principal', () => {
  const localIdentity = { actorId: 'user:admin', kind: 'operator', orgId: 'org-a' };
  assert.deepEqual(
    verifyEnterpriseAssertion(localIdentity, verifyOptions),
    { ok: false, code: 'LOCAL_IDENTITY_FALLBACK_REJECTED' },
  );
  const missingTenant = { ...validAssertion, tenantId: undefined };
  assert.equal(verifyEnterpriseAssertion(missingTenant, verifyOptions).ok, false);
  assert.equal(verifyEnterpriseAssertion('local-operator', verifyOptions).ok, false);
  assert.equal(verifyEnterpriseAssertion({ ...validAssertion, channel: 'browser' }, verifyOptions).ok, false);
});

test('IDN-02: untrusted issuer, wrong audience, expired and not-yet-valid are each refused', () => {
  const untrusted = verifyEnterpriseAssertion({ ...validAssertion, issuer: 'https://evil.example' }, verifyOptions);
  assert.deepEqual(untrusted, { ok: false, code: 'ASSERTION_ISSUER_UNTRUSTED' });
  const wrongAudience = verifyEnterpriseAssertion({ ...validAssertion, audience: 'other-service' }, verifyOptions);
  assert.deepEqual(wrongAudience, { ok: false, code: 'ASSERTION_AUDIENCE_MISMATCH' });
  const expired = verifyEnterpriseAssertion({ ...validAssertion, expiresAt: '2026-12-01T10:00:00Z' }, verifyOptions);
  assert.deepEqual(expired, { ok: false, code: 'ASSERTION_EXPIRED' });
  const early = verifyEnterpriseAssertion({ ...validAssertion, issuedAt: '2026-12-01T10:00:01Z' }, verifyOptions);
  assert.deepEqual(early, { ok: false, code: 'ASSERTION_NOT_YET_VALID' });
});

test('IDN-03: the next access after revocation is refused, earlier access is untouched', () => {
  const ledger = createRevocationLedger();
  const access = { subjectId: 'user-001', projectId: 'proj-1' };
  assert.doesNotThrow(() => assertNotRevoked(ledger, { ...access, now: NOW }));
  recordRevocation(ledger, { subjectId: 'user-001', projectId: 'proj-1', revokedAt: REVOKED_AT, reason: 'offboard' });
  assert.doesNotThrow(() => assertNotRevoked(ledger, { ...access, now: REVOKED_AT - 1 }));
  assert.throws(
    () => assertNotRevoked(ledger, { ...access, now: REVOKED_AT }),
    (e: unknown) => code(e) === 'ACCESS_REVOKED',
  );
  assert.throws(
    () => assertNotRevoked(ledger, { ...access, now: REVOKED_AT + 1 }),
    (e: unknown) => code(e) === 'ACCESS_REVOKED',
  );
  // a different project is not affected by this revocation
  assert.doesNotThrow(() => assertNotRevoked(ledger, { subjectId: 'user-001', projectId: 'proj-2', now: REVOKED_AT + 1 }));
});

test('IDN-03: replayed bindings, queued requests and cache hits draw nothing after revocation', () => {
  const ledger = createRevocationLedger();
  recordRevocation(ledger, { subjectId: 'user-001', projectId: 'proj-1', revokedAt: REVOKED_AT, reason: 'offboard' });
  const replayedBinding = {
    subjectId: 'user-001',
    projectId: 'proj-1',
    now: REVOKED_AT + 1,
    requestCreatedAt: REVOKED_AT - 60_000,
  };
  assert.throws(() => assertNotRevoked(ledger, replayedBinding), (e: unknown) => code(e) === 'ACCESS_REVOKED');
  const queuedRequest = {
    subjectId: 'user-001',
    projectId: 'proj-1',
    now: REVOKED_AT + 2,
    requestCreatedAt: REVOKED_AT - 1_000,
  };
  assert.throws(() => assertNotRevoked(ledger, queuedRequest), (e: unknown) => code(e) === 'ACCESS_REVOKED');
  const cacheHit = { subjectId: 'user-001', projectId: 'proj-1', now: REVOKED_AT + 3, cacheHit: true };
  assert.throws(() => assertNotRevoked(ledger, cacheHit), (e: unknown) => code(e) === 'ACCESS_REVOKED');
});

test('IDN-03: an in-flight run stops after its current step, seals artifacts, releases nothing', () => {
  const endingSoon = inFlightRunPolicy(REVOKED_AT, REVOKED_AT + 1_000);
  assert.deepEqual(endingSoon, { stopAfterCurrentStep: true, sealArtifacts: true, release: false });
  const endingLate = inFlightRunPolicy(REVOKED_AT, REVOKED_AT + 600_000);
  assert.deepEqual(endingLate, endingSoon);
});

test('IDN-03: the revocation history stays readable and cannot be written back', () => {
  const ledger = createRevocationLedger();
  recordRevocation(ledger, { subjectId: 'user-001', projectId: 'proj-1', revokedAt: REVOKED_AT, reason: 'offboard' });
  recordRevocation(ledger, {
    subjectId: 'user-002',
    projectId: 'proj-1',
    revokedAt: REVOKED_AT + 5_000,
    reason: 'post transfer',
  });
  const entries = history(ledger);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.subjectId, 'user-001');
  assert.equal(entries[1]?.reason, 'post transfer');
  entries[0].reason = 'tampered';
  assert.equal(history(ledger)[0]?.reason, 'offboard');
});

test('ENT-01: tenant registration refuses to default any of the six required fields', () => {
  const complete: TenantRegistrationInput = { ...registration };
  const requiredFields: (keyof TenantRegistrationInput)[] = [
    'tenantId',
    'owner',
    'dataClassification',
    'region',
    'budget',
    'authorizationSource',
  ];
  for (const field of requiredFields) {
    const incomplete: TenantRegistrationInput = { ...complete };
    delete incomplete[field];
    assert.throws(
      () => registerTenant(createTenantDirectory(), incomplete),
      (e: unknown) => code(e) === 'TENANT_REGISTRATION_INCOMPLETE',
      `missing ${field} must be refused`,
    );
  }
  const emptyOwner: TenantRegistrationInput = { ...complete, owner: '' };
  assert.throws(
    () => registerTenant(createTenantDirectory(), emptyOwner),
    (e: unknown) => code(e) === 'TENANT_REGISTRATION_INCOMPLETE',
  );
  const dir = createTenantDirectory();
  const registered = registerTenant(dir, complete);
  assert.equal(registered.version, 1);
  assert.equal(tenantRecord(dir, 'tenant-a')?.owner, 'post-iam-a');
  assert.throws(
    () => registerTenant(dir, complete),
    (e: unknown) => code(e) === 'TENANT_ALREADY_REGISTERED',
  );
});

test('ENT-01: every lifecycle change bumps the version and records responsible and reason', () => {
  const dir = createTenantDirectory();
  registerTenant(dir, { ...registration });
  applyTenantChange(dir, { op: 'enable', tenantId: 'tenant-a', responsible: 'post-iam-a', reason: 'pilot start' });
  assert.equal(tenantRecord(dir, 'tenant-a')?.version, 2);
  applyTenantChange(dir, { op: 'transfer', tenantId: 'tenant-a', responsible: 'post-iam-b', reason: 'owner rotated' });
  applyTenantChange(dir, { op: 'disable', tenantId: 'tenant-a', responsible: 'post-iam-a', reason: 'pilot ended' });
  assert.equal(tenantRecord(dir, 'tenant-a')?.version, 4);
  const trail = tenantAuditTrail(dir);
  assert.equal(trail.length, 3);
  assert.deepEqual(trail[0], {
    tenantId: 'tenant-a',
    op: 'enable',
    version: 2,
    responsible: 'post-iam-a',
    reason: 'pilot start',
  });
  assert.deepEqual(trail[1], {
    tenantId: 'tenant-a',
    op: 'transfer',
    version: 3,
    responsible: 'post-iam-b',
    reason: 'owner rotated',
  });
  assert.deepEqual(trail[2], {
    tenantId: 'tenant-a',
    op: 'disable',
    version: 4,
    responsible: 'post-iam-a',
    reason: 'pilot ended',
  });
  assert.throws(
    () => applyTenantChange(dir, { op: 'export', tenantId: 'ghost', responsible: 'post-iam-a', reason: 'x' }),
    (e: unknown) => code(e) === 'TENANT_NOT_REGISTERED',
  );
});

test('ENT-01/PRJ-09: keys are tenant-scoped and external-id rebinds keep history queryable', () => {
  assert.notEqual(
    tenantScopedKey('tenant-a', 'project', 'proj-1'),
    tenantScopedKey('tenant-b', 'project', 'proj-1'),
  );
  const dir = createTenantDirectory();
  registerTenant(dir, { ...registration });
  bindExternalProjectId(dir, { tenantId: 'tenant-a', projectId: 'proj-1', externalId: 'ext-old-77' });
  bindExternalProjectId(dir, { tenantId: 'tenant-a', projectId: 'proj-1', externalId: 'ext-new-91' });
  const bindings = externalProjectBindings(dir, 'tenant-a', 'proj-1');
  assert.equal(bindings.length, 2);
  assert.equal(bindings[0]?.externalId, 'ext-old-77');
  assert.equal(bindings[1]?.externalId, 'ext-new-91');
});

test('PRJ-10: re-registering a workspace keeps historical Work ownership in place', () => {
  const dir = createTenantDirectory();
  registerTenant(dir, { ...registration });
  const first = registerWorkspace(dir, {
    tenantId: 'tenant-a',
    projectId: 'proj-1',
    directory: 'ldaps://dir.corporate.example',
    node: 'node-alpha',
    effectiveFrom: NOW,
  });
  const second = registerWorkspace(dir, {
    tenantId: 'tenant-a',
    projectId: 'proj-1',
    directory: 'ldaps://dir2.corporate.example',
    node: 'node-beta',
    effectiveFrom: NOW + 86_400_000,
  });
  const work = owningWorkspace(dir, 'tenant-a', 'proj-1', NOW + 1_000);
  assert.equal(work?.node, 'node-alpha');
  assert.equal(work?.directory, 'ldaps://dir.corporate.example');
  const migrated = owningWorkspace(dir, 'tenant-a', 'proj-1', NOW + 86_400_000 + 1_000);
  assert.equal(migrated?.node, 'node-beta');
  assert.equal(migrated?.effectiveFrom, NOW + 86_400_000);
  assert.notEqual(first.effectiveFrom, second.effectiveFrom);
});

test('IDN-05: each operation class admits its granted post and refuses a non-granted post', () => {
  assert.deepEqual([...OPERATION_CLASSES], [
    'ops-change',
    'release-approval',
    'knowledge-shared-write',
    'dead-letter-replay',
  ]);
  const grantsByPost: GrantsByPost = {
    'post-ops': ['ops-change'],
    'post-release': ['release-approval'],
    'post-km': ['knowledge-shared-write'],
    'post-dr': ['dead-letter-replay'],
  };
  const refused: [OperationClass, string][] = [
    ['ops-change', 'post-release'],
    ['release-approval', 'post-km'],
    ['knowledge-shared-write', 'post-dr'],
    ['dead-letter-replay', 'post-ops'],
  ];
  for (const [operationClass, postId] of refused) {
    assert.throws(
      () => assertOperationAllowed(operationClass, { postId, grantsByPost }),
      (e: unknown) => code(e) === 'OPERATION_NOT_AUTHORIZED',
      `${postId} must not perform ${operationClass}`,
    );
  }
  assert.doesNotThrow(() => assertOperationAllowed('ops-change', { postId: 'post-ops', grantsByPost }));
  assert.doesNotThrow(() => assertOperationAllowed('release-approval', { postId: 'post-release', grantsByPost }));
  assert.doesNotThrow(() => assertOperationAllowed('knowledge-shared-write', { postId: 'post-km', grantsByPost }));
  assert.doesNotThrow(() => assertOperationAllowed('dead-letter-replay', { postId: 'post-dr', grantsByPost }));
  // a post with no grants at all holds no operation powers
  assert.throws(
    () => assertOperationAllowed('dead-letter-replay', { postId: 'post-intern', grantsByPost }),
    (e: unknown) => code(e) === 'OPERATION_NOT_AUTHORIZED',
  );
});
