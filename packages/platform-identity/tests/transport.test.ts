/** D09: the assertion transport adapter. A signed assertion is the only way to a Principal; a
 *  missing, forged, expired, wrong-audience, replayed or revoked assertion never yields one, and a
 *  fixed development principal exists only when explicitly configured. Fixtures follow D03 §2
 *  (issuer `https://idp.test.invalid/dsh`, audience `dsh-control.test`, key `d03-key-2026a`). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import {
  IdentityError,
  InMemoryReplayGuard,
  assertionAuthenticator,
  resolveIdentityAuthenticator,
  signedAssertionPayload,
  type AssertionVerificationOptions,
  type SignedAssertion,
  type TrustedIssuerKey,
} from '../src/index.ts';

const NOW = Date.parse('2026-11-26T08:02:00Z');
const ISSUER = 'https://idp.test.invalid/dsh';
const AUDIENCE = 'dsh-control.test';
const KEY_ID = 'd03-key-2026a';

const keyPair = generateKeyPairSync('ed25519');
const privateKey = keyPair.privateKey;
const publicKey: KeyObject = keyPair.publicKey;

const base = (overrides: Partial<SignedAssertion> = {}): SignedAssertion => ({
  version: 1,
  issuer: ISSUER,
  audience: AUDIENCE,
  subject: 'emp.alpha.01',
  orgId: 'org.demo.alpha',
  keyId: KEY_ID,
  assertionId: 'd03-fixture-0001',
  issuedAt: '2026-11-26T08:00:00Z',
  expiresAt: '2026-11-26T08:05:00Z',
  roles: ['clinical.dm'],
  signature: '',
  ...overrides,
});

const signed = (overrides: Partial<SignedAssertion> = {}, key: KeyObject = privateKey): SignedAssertion => {
  const assertion = base(overrides);
  const signature = sign(null, Buffer.from(signedAssertionPayload(assertion), 'utf8'), key).toString('base64url');
  return { ...assertion, signature };
};

const trusted: TrustedIssuerKey[] = [{ issuer: ISSUER, keyId: KEY_ID, publicKey }];
const verifier = (overrides: Partial<AssertionVerificationOptions> = {}): AssertionVerificationOptions => ({
  audience: AUDIENCE,
  trustedKeys: trusted,
  replay: new InMemoryReplayGuard(),
  revocations: { isRevoked: () => false },
  ...overrides,
});

const req = (value?: string, header = 'authorization') => ({
  headers: value === undefined ? {} : { [header]: value },
});
const envelope = (assertion: SignedAssertion): string => `DSH-Assertion ${JSON.stringify(assertion)}`;
const code = (thrown: unknown): string => (thrown instanceof IdentityError ? thrown.code : 'NOT_IDENTITY_ERROR');

const authenticate = (options: Parameters<typeof assertionAuthenticator>[0]) => assertionAuthenticator({ now: () => NOW, ...options });

test('D09: a valid signed assertion on the authorization header yields its principal', () => {
  const principal = authenticate({ verifier: verifier() })(req(envelope(signed())));
  assert.equal(principal.actorId, 'user:emp.alpha.01');
  assert.equal(principal.kind, 'operator');
  assert.equal(principal.orgId, 'org.demo.alpha');
  assert.deepEqual(principal.roles, ['clinical.dm']);

  // A bare JSON value (internal caller) is accepted without the scheme.
  const raw = authenticate({ verifier: verifier() })(req(JSON.stringify(signed({ assertionId: 'raw-1' }))));
  assert.equal(raw.actorId, 'user:emp.alpha.01');

  // A custom header name is honoured.
  const custom = authenticate({ verifier: verifier(), headerName: 'x-dsh-assertion' })(
    req(envelope(signed({ assertionId: 'custom-1' })), 'x-dsh-assertion'),
  );
  assert.equal(custom.actorId, 'user:emp.alpha.01');
});

test('D09 N-04: a missing assertion is refused unless an explicit development double is configured', () => {
  assert.throws(() => authenticate({ verifier: verifier() })(req()), (e) => code(e) === 'IDENTITY_ASSERTION_MISSING');
  const dev = authenticate({ developmentDouble: { actorId: 'session:local', kind: 'operator' } })(req());
  assert.equal(dev.actorId, 'session:local');
  // A blank header is treated as missing, never as "anonymous allowed".
  assert.throws(() => authenticate({ verifier: verifier() })(req('   ')), (e) => code(e) === 'IDENTITY_ASSERTION_MISSING');
});

test('D09 N-04: malformed envelopes and wrong schemes are refused before signature work', () => {
  assert.throws(() => authenticate({ verifier: verifier() })(req('DSH-Assertion {not-json')), (e) => code(e) === 'IDENTITY_ASSERTION_INVALID');
  assert.throws(() => authenticate({ verifier: verifier() })(req('Bearer abc.def.ghi')), (e) => code(e) === 'IDENTITY_ASSERTION_INVALID');
  assert.throws(() => authenticate({ verifier: verifier() })(req('DSH-Assertion   ')), (e) => code(e) === 'IDENTITY_ASSERTION_INVALID');
});

test('D09 N-04/N-05/N-06/N-07: forged, expired, wrong-audience, untrusted and replayed assertions are refused', () => {
  // Tampered subject breaks the Ed25519 signature.
  assert.throws(
    () => authenticate({ verifier: verifier() })(req(envelope({ ...signed(), subject: 'emp.beta.01' }))),
    (e) => code(e) === 'IDENTITY_SIGNATURE_INVALID',
  );
  // Expired relative to the transport clock.
  const expired = signed({ assertionId: 'expired-1', issuedAt: '2026-11-26T07:00:00Z', expiresAt: '2026-11-26T07:05:00Z' });
  assert.throws(() => authenticate({ verifier: verifier() })(req(envelope(expired))), (e) => code(e) === 'IDENTITY_ASSERTION_EXPIRED');
  // Wrong audience.
  assert.throws(
    () => authenticate({ verifier: verifier({ audience: 'dsh-knowledge.test' }) })(req(envelope(signed()))),
    (e) => code(e) === 'IDENTITY_AUDIENCE_MISMATCH',
  );
  // Untrusted issuer key.
  assert.throws(
    () => authenticate({ verifier: verifier() })(req(envelope(signed({ keyId: 'd03-key-untrusted' })))),
    (e) => code(e) === 'IDENTITY_ISSUER_UNTRUSTED',
  );
  // Replay: one guard, same assertion twice.
  const guard = new InMemoryReplayGuard();
  const replayAuth = authenticate({ verifier: verifier({ replay: guard }) });
  assert.equal(replayAuth(req(envelope(signed({ assertionId: 'once' })))).actorId, 'user:emp.alpha.01');
  assert.throws(() => replayAuth(req(envelope(signed({ assertionId: 'once' })))), (e) => code(e) === 'IDENTITY_REPLAYED');
});

test('D09 N-09: a revoked subject or an unavailable revocation source blocks (never falls back)', () => {
  assert.throws(
    () => authenticate({ verifier: verifier({ revocations: { isRevoked: () => true } }) })(req(envelope(signed()))),
    (e) => code(e) === 'IDENTITY_REVOKED',
  );
  assert.throws(
    () => authenticate({ verifier: verifier({ revocations: { isRevoked: () => { throw new Error('revocation directory offline'); } } }) })(
      req(envelope(signed())),
    ),
    (e) => code(e) === 'IDENTITY_REVOCATION_UNAVAILABLE',
  );
  // A revocation source that cannot answer must never be treated as "not revoked".
  // No revocation source configured is now refused by the verifier itself (2026-11-29 收口)：
  // 缺失撤权检查不再隐式放行，必须显式 noRevocationSource 才接受该风险。
  assert.throws(
    () => authenticate({ verifier: verifier({ revocations: undefined }) })(req(envelope(signed({ assertionId: 'no-revocation-source' })))),
    (e) => code(e) === 'IDENTITY_REVOCATION_UNAVAILABLE',
  );
  const ack = authenticate({ verifier: verifier({ revocations: undefined, noRevocationSource: true }) });
  assert.equal(ack(req(envelope(signed({ assertionId: 'ack-no-revocation' })))).actorId, 'user:emp.alpha.01');
});

test('D09 P12: enterprise resolution demands the full verifier and forbids a development double or test directory', () => {
  assert.throws(() => resolveIdentityAuthenticator({ mode: 'enterprise' }), (e) => code(e) === 'IDENTITY_ENTERPRISE_CONFIG_INVALID');
  assert.throws(
    () => resolveIdentityAuthenticator({ mode: 'enterprise', verifier: verifier({ revocations: undefined }) }),
    (e) => code(e) === 'IDENTITY_ENTERPRISE_CONFIG_INVALID',
  );
  assert.throws(
    () => resolveIdentityAuthenticator({ mode: 'enterprise', verifier: verifier(), developmentDouble: { actorId: 'x', kind: 'operator' } }),
    (e) => code(e) === 'IDENTITY_DEVELOPMENT_DOUBLE_FORBIDDEN',
  );
  assert.throws(
    () => resolveIdentityAuthenticator({ mode: 'enterprise', verifier: verifier(), testAdapter: true }),
    (e) => code(e) === 'IDENTITY_TEST_ADAPTER_FORBIDDEN',
  );
  // A complete enterprise config resolves and authenticates a real assertion (clock = real now,
  // because the resolved authenticator uses the verifier's default clock).
  const resolved = resolveIdentityAuthenticator({ mode: 'enterprise', verifier: verifier() });
  assert.equal(resolved.mode, 'enterprise');
  const now = Date.now();
  const live = signed({
    assertionId: 'live-1',
    issuedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 300_000).toISOString(),
  });
  const principal = resolved.authenticate({ headers: { authorization: envelope(live) } });
  assert.equal(principal.actorId, 'user:emp.alpha.01');
});

test('D09 F11: local-operator requires an explicit development double (no implicit fixed principal)', () => {
  assert.throws(() => resolveIdentityAuthenticator({ mode: 'local-operator' }), (e) => code(e) === 'IDENTITY_DEVELOPMENT_DOUBLE_REQUIRED');
  const resolved = resolveIdentityAuthenticator({ mode: 'local-operator', developmentDouble: { actorId: 'session:local', kind: 'operator' } });
  assert.equal(resolved.mode, 'local-operator');
  assert.equal(resolved.authenticate({ headers: {} }).actorId, 'session:local');
});
