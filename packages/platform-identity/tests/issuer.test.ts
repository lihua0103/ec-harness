/** Issuer counterpart of DP05: what `createAssertionIssuer` signs, `verifySignedAssertion`
 *  accepts as-is; a wrong audience, an expired or tampered assertion and an untrusted key
 *  id never verify. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { IdentityError, InMemoryReplayGuard, verifySignedAssertion, type AssertionVerificationOptions } from '../src/index.ts';
import { createAssertionIssuer } from '../src/issuer.ts';

const NOW = Date.parse('2026-12-13T10:00:00Z');
const ISSUER = 'https://idp.example.test';
const AUDIENCE = 'dsh-control';
const KEY_ID = 'key-2026-12';

const { privateKey } = generateKeyPairSync('ed25519');
const issuer = createAssertionIssuer({ issuer: ISSUER, audience: AUDIENCE, privateKey, keyId: KEY_ID, now: () => NOW });

const options = (overrides: Partial<AssertionVerificationOptions> = {}): AssertionVerificationOptions => ({
  audience: AUDIENCE,
  trustedKeys: [issuer.publicKey()],
  replay: new InMemoryReplayGuard(),
  revocations: { isRevoked: () => false },
  ...overrides,
});
const code = (thrown: unknown): string => (thrown instanceof IdentityError ? thrown.code : 'NOT_IDENTITY_ERROR');

test('issuer: a fresh assertion verifies as-is and yields the signed principal', () => {
  const assertion = issuer.issue({ subject: 'employee-001', orgId: 'org-a', roles: ['clinician', 'reviewer'] });
  const verified = verifySignedAssertion(assertion, options(), NOW);
  assert.equal(verified.principal.actorId, 'user:employee-001');
  assert.equal(verified.principal.kind, 'operator');
  assert.equal(verified.principal.orgId, 'org-a');
  assert.deepEqual(verified.principal.roles, ['clinician', 'reviewer']);
  assert.equal(verified.issuer, ISSUER);
  assert.equal(verified.audience, AUDIENCE);
  assert.equal(verified.keyId, KEY_ID);
  assert.ok(verified.assertionId.length > 0);
  // publicKey() is exactly the trusted half that verifies the signatures.
  const trusted = issuer.publicKey();
  assert.deepEqual(trusted, { issuer: ISSUER, keyId: KEY_ID, publicKey: trusted.publicKey });
  assert.equal((trusted.publicKey as KeyObject).type, 'public');
});

test('issuer: an assertion for another audience is refused', () => {
  const assertion = issuer.issue({ subject: 'employee-001', orgId: 'org-a' });
  assert.throws(() => verifySignedAssertion(assertion, options({ audience: 'other-service' }), NOW), (error: unknown) => code(error) === 'IDENTITY_AUDIENCE_MISMATCH');
});

test('issuer: an expired assertion is refused', () => {
  const assertion = issuer.issue({ subject: 'employee-001', orgId: 'org-a', ttlMs: 1000 });
  // Default clock tolerance is 60s; verifying from issued+61s is past expiry.
  assert.throws(() => verifySignedAssertion(assertion, options(), NOW + 61_000), (error: unknown) => code(error) === 'IDENTITY_ASSERTION_EXPIRED');
});

test('issuer: a tampered payload no longer matches the signature', () => {
  const assertion = issuer.issue({ subject: 'employee-001', orgId: 'org-a' });
  const tampered = { ...assertion, subject: 'employee-002' };
  assert.throws(() => verifySignedAssertion(tampered, options(), NOW), (error: unknown) => code(error) === 'IDENTITY_SIGNATURE_INVALID');
});

test('issuer: an untrusted keyId is refused before any signature work matters', () => {
  const assertion = issuer.issue({ subject: 'employee-001', orgId: 'org-a' });
  const untrusted = options({ trustedKeys: [{ issuer: ISSUER, keyId: 'key-rotated-away', publicKey: issuer.publicKey().publicKey }] });
  assert.throws(() => verifySignedAssertion(assertion, untrusted, NOW), (error: unknown) => code(error) === 'IDENTITY_ISSUER_UNTRUSTED');
});
