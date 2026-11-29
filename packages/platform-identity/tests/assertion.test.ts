/** DP05 regression: a signed assertion is the only way to a principal. Forged, replayed,
 *  expired, wrong-audience, untrusted-issuer and revoked assertions never yield one. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import {
  IdentityError,
  InMemoryReplayGuard,
  signedAssertionPayload,
  verifySignedAssertion,
  type AssertionVerificationOptions,
  type SignedAssertion,
  type TrustedIssuerKey,
} from '../src/index.ts';

const NOW = Date.parse('2026-11-25T10:00:00Z');
const ISSUER = 'https://idp.example.test';
const AUDIENCE = 'dsh-control';
const KEY_ID = 'key-2026-11';

const keyPair = generateKeyPairSync('ed25519');
const privateKey = keyPair.privateKey;
const publicKey: KeyObject = keyPair.publicKey;

const base = (overrides: Partial<SignedAssertion> = {}): SignedAssertion => ({
  version: 1,
  issuer: ISSUER,
  audience: AUDIENCE,
  subject: 'user-001',
  orgId: 'org-a',
  keyId: KEY_ID,
  assertionId: 'assertion-0001',
  issuedAt: '2026-11-25T09:00:00Z',
  expiresAt: '2026-11-25T11:00:00Z',
  roles: ['reviewer', 'clinician'],
  signature: '',
  ...overrides,
});

const signed = (overrides: Partial<SignedAssertion> = {}, key: KeyObject = privateKey): SignedAssertion => {
  const assertion = base(overrides);
  const signature = sign(null, Buffer.from(signedAssertionPayload(assertion), 'utf8'), key).toString('base64url');
  return { ...assertion, signature };
};

const trusted: TrustedIssuerKey[] = [{ issuer: ISSUER, keyId: KEY_ID, publicKey }];
const options = (overrides: Partial<AssertionVerificationOptions> = {}): AssertionVerificationOptions => ({
  audience: AUDIENCE,
  trustedKeys: trusted,
  replay: new InMemoryReplayGuard(),
  revocations: { isRevoked: () => false },
  ...overrides,
});
const code = (thrown: unknown): string => (thrown instanceof IdentityError ? thrown.code : 'NOT_IDENTITY_ERROR');

test('DP05: a valid signed assertion yields a principal and roles from the signed payload only', () => {
  const assertion = signed();
  const verified = verifySignedAssertion(assertion, options(), NOW);
  assert.equal(verified.principal.actorId, 'user:user-001');
  assert.equal(verified.principal.kind, 'operator');
  assert.equal(verified.principal.orgId, 'org-a');
  assert.deepEqual(verified.principal.roles, ['clinician', 'reviewer']);
  assert.deepEqual(verified.roles, ['clinician', 'reviewer']);
  assert.equal(verified.issuer, ISSUER);
  assert.equal(verified.audience, AUDIENCE);
  assert.equal(verified.assertionId, 'assertion-0001');

  // A caller-added field is not part of the signed payload and the parser refuses it.
  const forged = { ...assertion, actorId: 'user:admin' };
  assert.throws(() => verifySignedAssertion(forged, options(), NOW), (error) => code(error) === 'IDENTITY_ASSERTION_INVALID');
  // A PEM public key is equivalent to the KeyObject form.
  const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  assert.equal(verifySignedAssertion(signed({ assertionId: 'assertion-pem' }), options({
    trustedKeys: [{ issuer: ISSUER, keyId: KEY_ID, publicKey: pem }],
  }), NOW).principal.actorId, 'user:user-001');
});

test('DP05: tampered fields, an unknown key, a wrong audience and a bad signature are refused', () => {
  const assertion = signed();
  assert.throws(
    () => verifySignedAssertion({ ...assertion, subject: 'user-999' }, options(), NOW),
    (error) => code(error) === 'IDENTITY_SIGNATURE_INVALID',
  );
  const flipped = assertion.signature.startsWith('A')
    ? `B${assertion.signature.slice(1)}`
    : `A${assertion.signature.slice(1)}`;
  assert.throws(
    () => verifySignedAssertion({ ...assertion, signature: flipped }, options(), NOW),
    (error) => code(error) === 'IDENTITY_SIGNATURE_INVALID',
  );
  assert.throws(
    () => verifySignedAssertion(signed({ keyId: 'unknown-key' }), options(), NOW),
    (error) => code(error) === 'IDENTITY_ISSUER_UNTRUSTED',
  );
  assert.throws(
    () => verifySignedAssertion(signed({ issuer: 'https://other-idp.example' }), options(), NOW),
    (error) => code(error) === 'IDENTITY_ISSUER_UNTRUSTED',
  );
  assert.throws(
    () => verifySignedAssertion(assertion, options({ audience: 'dsh-other' }), NOW),
    (error) => code(error) === 'IDENTITY_AUDIENCE_MISMATCH',
  );
  // Another key with the same ids cannot verify this issuer's signature.
  const foreign = generateKeyPairSync('ed25519');
  assert.throws(
    () => verifySignedAssertion(signed(), options({
      trustedKeys: [{ issuer: ISSUER, keyId: KEY_ID, publicKey: foreign.publicKey }],
    }), NOW),
    (error) => code(error) === 'IDENTITY_SIGNATURE_INVALID',
  );
});

test('DP05: the clock window honours a bounded tolerance and refuses an over-long lifetime', () => {
  const assertion = signed();
  assert.throws(
    () => verifySignedAssertion(assertion, options(), Date.parse('2026-11-25T08:58:00Z')),
    (error) => code(error) === 'IDENTITY_ASSERTION_NOT_YET_VALID',
  );
  // 09:00 issue, 60s tolerance: 08:59:30 is inside the skew window.
  assert.equal(
    verifySignedAssertion(signed({ assertionId: 'assertion-skew-1' }), options(), Date.parse('2026-11-25T08:59:30Z'))
      .principal.actorId,
    'user:user-001',
  );
  assert.throws(
    () => verifySignedAssertion(signed({ assertionId: 'assertion-expired' }), options(), Date.parse('2026-11-25T11:01:00Z')),
    (error) => code(error) === 'IDENTITY_ASSERTION_EXPIRED',
  );
  // Exactly at expiry + tolerance - 1ms is still accepted.
  assert.equal(
    verifySignedAssertion(signed({ assertionId: 'assertion-skew-2' }), options({ clockToleranceMs: 120_000 }), Date.parse('2026-11-25T11:01:59Z'))
      .principal.actorId,
    'user:user-001',
  );
  assert.throws(
    () => verifySignedAssertion(signed({ assertionId: 'assertion-long' }), options({ maxLifetimeMs: 30 * 60 * 1000 }), NOW),
    (error) => code(error) === 'IDENTITY_ASSERTION_LIFETIME_EXCEEDED',
  );
  assert.throws(
    () => verifySignedAssertion(assertion, options({ clockToleranceMs: 10 * 60 * 1000 }), NOW),
    (error) => code(error) === 'IDENTITY_VERIFIER_INVALID',
  );
  assert.throws(
    () => verifySignedAssertion(assertion, { audience: AUDIENCE, trustedKeys: trusted, replay: undefined as never }, NOW),
    (error) => code(error) === 'IDENTITY_VERIFIER_INVALID',
  );
});

test('DP05: one assertion id is accepted once; a replay guard failure is an error, not an allow', () => {
  const guard = new InMemoryReplayGuard();
  const assertion = signed();
  verifySignedAssertion(assertion, options({ replay: guard }), NOW);
  assert.throws(
    () => verifySignedAssertion(assertion, options({ replay: guard }), NOW),
    (error) => code(error) === 'IDENTITY_REPLAYED',
  );
  // A different id (even with identical claims) is a different assertion.
  assert.equal(verifySignedAssertion(signed({ assertionId: 'assertion-0002' }), options({ replay: guard }), NOW).principal.actorId,
    'user:user-001');
  // A guard that cannot answer fails closed.
  assert.throws(
    () => verifySignedAssertion(signed({ assertionId: 'assertion-0003' }), options({
      replay: { claim: () => { throw new Error('store offline'); } },
    }), NOW),
    (error) => code(error) === 'IDENTITY_REPLAY_UNAVAILABLE',
  );
  assert.throws(
    () => verifySignedAssertion(signed({ assertionId: 'assertion-0004' }), options({
      replay: { claim: () => undefined as never },
    }), NOW),
    (error) => code(error) === 'IDENTITY_REPLAYED',
  );
});

test('DP05: a revoked assertion never yields a principal, and an unavailable revocation source blocks', () => {
  assert.throws(
    () => verifySignedAssertion(signed({ assertionId: 'assertion-revoked' }), options({
      revocations: { isRevoked: () => true },
    }), NOW),
    (error) => code(error) === 'IDENTITY_REVOKED',
  );
  assert.equal(
    verifySignedAssertion(signed({ assertionId: 'assertion-not-revoked' }), options({
      revocations: { isRevoked: () => false },
    }), NOW).principal.actorId,
    'user:user-001',
  );
  assert.throws(
    () => verifySignedAssertion(signed({ assertionId: 'assertion-revocation-down' }), options({
      revocations: { isRevoked: () => { throw new Error('directory offline'); } },
    }), NOW),
    (error) => code(error) === 'IDENTITY_REVOCATION_UNAVAILABLE',
  );
});

test('DP05: malformed envelopes are rejected before signature work', () => {
  const cases: Array<[string, unknown]> = [
    ['unknown field', { ...signed(), approvedBy: 'user:admin' }],
    ['version', { ...signed(), version: 2 }],
    ['duplicate roles', { ...signed(), roles: ['clinician', 'clinician'] }],
    ['empty roles', { ...signed(), roles: [] }],
    ['bad time order', { ...signed(), expiresAt: '2026-11-25T08:00:00Z' }],
    ['bad signature alphabet', { ...signed(), signature: 'not a signature!' }],
    ['missing subject', { ...signed(), subject: '' }],
  ];
  for (const [label, value] of cases) {
    assert.throws(() => verifySignedAssertion(value, options(), NOW), (error) => code(error) === 'IDENTITY_ASSERTION_INVALID', label);
  }
});

test('DP05: the in-memory replay guard prunes expired ids and refuses capacity pressure', () => {
  const future = Date.now() + 60_000;
  const full = new InMemoryReplayGuard(2);
  assert.equal(full.claim('a', future), true);
  assert.equal(full.claim('b', future), true);
  full.prune(Date.now()); // live entries survive a prune
  assert.throws(() => full.claim('c', future), (error) => code(error) === 'IDENTITY_REPLAY_CAPACITY');

  const expiring = new InMemoryReplayGuard(2);
  assert.equal(expiring.claim('x', Date.now() - 1_000), true);
  assert.equal(expiring.claim('y', future), true);
  // Capacity pressure first prunes the expired entry, then admits the new id.
  assert.equal(expiring.claim('z', future), true);

  const manual = new InMemoryReplayGuard(3);
  assert.equal(manual.claim('x', Date.now() - 1_000), true);
  assert.equal(manual.claim('y', future), true);
  manual.prune(Date.now());
  assert.equal(manual.claim('x', future), true, 'the pruned id is no longer remembered');
});