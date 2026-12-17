/** Signed identity-assertion issuance (counterpart of assertion.ts / DP05).
 *
 *  The verifier accepts only what an issuer signed; this module is that signer. It owns the
 *  assertion id, the lifetime and the exact canonical payload bytes, so an issuer and the
 *  verifier cannot disagree about what was signed. Key custody stays with the deployment
 *  (DEV-D03 B1/B8): the private key is never exported, logged or serialized here.
 *
 *  Ed25519 only — the same single algorithm the verifier accepts; anything else is refused
 *  at construction instead of producing assertions no verifier would accept. */
import { createPublicKey, randomBytes, sign, type KeyObject } from 'node:crypto';
import { IdentityError } from './errors.ts';
import { signedAssertionPayload, type SignedAssertion, type TrustedIssuerKey } from './assertion.ts';

/** Default assertion lifetime. Short by design: a deployment that needs longer passes ttlMs
 *  explicitly and still answers to the verifier's max lifetime bound. */
const DEFAULT_TTL_MS = 5 * 60 * 1000;

export interface AssertionIssuerOptions {
  /** The issuer value carried (and signed) by every issued assertion. */
  issuer: string;
  /** The audience the issued assertions name; verifiers configured for another audience refuse. */
  audience: string;
  /** Ed25519 private key of the issuing authority. */
  privateKey: KeyObject;
  /** Key id embedded in every assertion; verifiers match it against their trusted keys. */
  keyId: string;
  /** Clock source for tests; defaults to `Date.now`. */
  now?: () => number;
}

export interface AssertionIssueInput {
  subject: string;
  orgId: string;
  roles?: readonly string[];
  /** Assertion lifetime in milliseconds; defaults to 5 minutes. */
  ttlMs?: number;
}

export interface AssertionIssuer {
  issue(input: AssertionIssueInput): SignedAssertion;
  /** The public half to register as a `TrustedIssuerKey` with verifiers. */
  publicKey(): TrustedIssuerKey;
}

export function createAssertionIssuer(options: AssertionIssuerOptions): AssertionIssuer {
  const { issuer, audience, privateKey, keyId } = options;
  const now = options.now ?? Date.now;
  if (!privateKey || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new IdentityError('IDENTITY_ISSUER_KEY_INVALID', 'ed25519 private key required');
  }
  if (typeof issuer !== 'string' || issuer.length === 0) throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'issuer');
  if (typeof audience !== 'string' || audience.length === 0) throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'audience');
  if (typeof keyId !== 'string' || keyId.length === 0) throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'keyId');
  return {
    issue(input: AssertionIssueInput): SignedAssertion {
      const ttl = input.ttlMs ?? DEFAULT_TTL_MS;
      if (!Number.isSafeInteger(ttl) || ttl <= 0) throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'ttlMs');
      const issuedAtMs = now();
      const assertion: SignedAssertion = {
        version: 1,
        issuer,
        audience,
        subject: input.subject,
        orgId: input.orgId,
        keyId,
        assertionId: randomBytes(16).toString('hex'),
        issuedAt: new Date(issuedAtMs).toISOString(),
        expiresAt: new Date(issuedAtMs + ttl).toISOString(),
        ...(input.roles !== undefined ? { roles: [...input.roles] } : {}),
        signature: '',
      };
      // Sign exactly the canonical bytes `verifySignedAssertion` recomputes — never a JSON re-render.
      assertion.signature = sign(null, Buffer.from(signedAssertionPayload(assertion), 'utf8'), privateKey).toString('base64url');
      return assertion;
    },
    publicKey(): TrustedIssuerKey {
      return { issuer, keyId, publicKey: createPublicKey(privateKey) };
    },
  };
}
