/** Trusted enterprise assertion acceptance (IDN-02).
 *
 *  In enterprise mode the only accepted identity is an assertion from a trusted IdP/gateway.
 *  This module decides what the transport boundary actually received: structure, issuer trust,
 *  audience and the validity window. A missing assertion and a present-but-not-an-assertion
 *  value (e.g. a locally supplied identity object) are both refusals — there is no local
 *  identity fallback. Signature and key-rotation verification stay deployment work; nothing
 *  here contacts an IdP. */
import { IdentityError } from '../errors.ts';

/** The accepted assertion shape. Timestamps are ISO instants; `channel` says who vouches. */
export interface TrustedAssertion {
  issuer: string;
  subject: string;
  audience: string;
  issuedAt: string;
  expiresAt: string;
  tenantId: string;
  postId?: string;
  channel: 'idp' | 'gateway';
}

export interface EnterpriseAssertionOptions {
  now: number;
  trustedIssuers: readonly string[];
  expectedAudience: string;
}

export type EnterpriseAssertionCode =
  | 'ASSERTION_MISSING'
  | 'ASSERTION_ISSUER_UNTRUSTED'
  | 'ASSERTION_AUDIENCE_MISMATCH'
  | 'ASSERTION_EXPIRED'
  | 'ASSERTION_NOT_YET_VALID'
  | 'LOCAL_IDENTITY_FALLBACK_REJECTED';

export type EnterpriseAssertionResult =
  | { ok: true; assertion: TrustedAssertion; signatureVerified: false }
  | { ok: false; code: EnterpriseAssertionCode };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isIsoInstant = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));

/** Return the trusted assertion hidden in `raw`, or null when `raw` is anything else. */
function parseTrustedAssertion(raw: unknown): TrustedAssertion | null {
  if (!isRecord(raw)) return null;
  const issuer = raw.issuer;
  const subject = raw.subject;
  const audience = raw.audience;
  const tenantId = raw.tenantId;
  const issuedAt = raw.issuedAt;
  const expiresAt = raw.expiresAt;
  const postId = isNonEmptyString(raw.postId) ? raw.postId : undefined;
  const channel = raw.channel === 'idp' || raw.channel === 'gateway' ? raw.channel : undefined;
  const wellFormed =
    isNonEmptyString(issuer) &&
    isNonEmptyString(subject) &&
    isNonEmptyString(audience) &&
    isNonEmptyString(tenantId) &&
    isIsoInstant(issuedAt) &&
    isIsoInstant(expiresAt) &&
    channel !== undefined;
  if (!wellFormed) return null;
  const assertion: TrustedAssertion = { issuer, subject, audience, issuedAt, expiresAt, tenantId, channel };
  if (postId !== undefined) assertion.postId = postId;
  return assertion;
}

/** Accept only a structurally valid assertion from a trusted issuer for the expected audience at
 *  `now`. No assertion presented at all is `ASSERTION_MISSING`; a present non-assertion — a
 *  local identity object, a truncated value, any substitute — is `LOCAL_IDENTITY_FALLBACK_
 *  REJECTED`. Either way the caller gets an accepted assertion or a refusal code, never a
 *  local principal.
 *  Signature verification is NOT performed here (it stays deployment work); an accepted
 *  assertion therefore carries `signatureVerified: false` and must not be admitted on its own —
 *  admission wiring has to verify the signature (e.g. via `verifySignedAssertion`) first. */
export function verifyEnterpriseAssertion(
  raw: unknown,
  options: EnterpriseAssertionOptions,
): EnterpriseAssertionResult {
  if (raw === undefined || raw === null) return { ok: false, code: 'ASSERTION_MISSING' };
  const assertion = parseTrustedAssertion(raw);
  if (assertion === null) return { ok: false, code: 'LOCAL_IDENTITY_FALLBACK_REJECTED' };
  if (!options.trustedIssuers.includes(assertion.issuer)) {
    return { ok: false, code: 'ASSERTION_ISSUER_UNTRUSTED' };
  }
  if (assertion.audience !== options.expectedAudience) {
    return { ok: false, code: 'ASSERTION_AUDIENCE_MISMATCH' };
  }
  const issuedAt = Date.parse(assertion.issuedAt);
  const expiresAt = Date.parse(assertion.expiresAt);
  if (options.now < issuedAt) return { ok: false, code: 'ASSERTION_NOT_YET_VALID' };
  if (options.now >= expiresAt) return { ok: false, code: 'ASSERTION_EXPIRED' };
  return { ok: true, assertion, signatureVerified: false };
}
