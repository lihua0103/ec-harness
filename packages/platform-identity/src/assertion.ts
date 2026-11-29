/** Signed identity-assertion verification (DP05 / contract §2).
 *
 *  The control plane must never accept a subject, organization or role that a browser payload or
 *  a model supplied. This module verifies the assertion the transport boundary actually received:
 *  an Ed25519 signature over a canonical payload, a trusted issuer/key pair, an expected audience,
 *  an issuance/expiry window with a bounded clock tolerance, a replay guard and an optional
 *  revocation source. Every failure is fail-closed; a key, replay guard or revocation source that
 *  cannot answer is an error, never an implicit allow.
 *
 *  Real IT/SSO integration (issuer discovery, key rotation, revocation transport) is deployment
 *  work and remains out of scope here; a deployment supplies keys and a durable replay store.
 */
import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';
import { IdentityError } from './errors.ts';
import type { Principal } from './index.ts';

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/;
const BASE64URL = /^[A-Za-z0-9_-]{16,4096}$/;
const ROLES_MAX = 50;
const MAX_TOLERANCE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** The signed envelope. `version` pins the canonical payload shape; algorithm confusion is
 *  impossible because Ed25519 is the only accepted signature algorithm. */
export interface SignedAssertion {
  version: 1;
  issuer: string;
  audience: string;
  subject: string;
  orgId: string;
  keyId: string;
  assertionId: string;
  issuedAt: string;
  expiresAt: string;
  roles?: readonly string[];
  /** base64url Ed25519 signature over `signedAssertionPayload()`. */
  signature: string;
}

export interface TrustedIssuerKey {
  issuer: string;
  keyId: string;
  /** PEM string or an already-parsed public KeyObject. */
  publicKey: KeyObject | string;
}

/** Returns true only for the first use of an assertion id. A missing/failed answer is an error. */
export interface AssertionReplayGuard {
  claim(assertionId: string, expiresAt: number): boolean;
  prune?(now: number): void;
}

/** A deployment-supplied revocation source (directory/event stream). Throwing means unavailable. */
export interface AssertionRevocationSource {
  isRevoked(input: {
    issuer: string;
    assertionId: string;
    subject: string;
    orgId: string;
  }): boolean | void;
}

export interface AssertionVerificationOptions {
  /** The audience this service is entitled to accept. */
  audience: string;
  trustedKeys: readonly TrustedIssuerKey[];
  /** Required: without a replay guard a replayed assertion would be accepted twice. */
  replay: AssertionReplayGuard;
  /** Bounded clock skew; defaults to 60s and may not exceed 5 minutes. */
  clockToleranceMs?: number;
  /** Maximum assertion lifetime; defaults to 24h. A longer issuance is rejected. */
  maxLifetimeMs?: number;
  revocations?: AssertionRevocationSource;
  /** Set true only when the deployment has no revocation source and explicitly accepts that
   *  risk (e.g. local development). When false/omitted AND revocations is absent, verification
   *  is refused — a missing revocation check must not be an implicit allow (2026-11-29 收口). */
  noRevocationSource?: boolean;
}

export interface VerifiedAssertion {
  principal: Principal;
  issuer: string;
  audience: string;
  subject: string;
  orgId: string;
  keyId: string;
  assertionId: string;
  issuedAt: string;
  expiresAt: string;
  roles: string[];
}

const ALLOWED_FIELDS = new Set([
  'version', 'issuer', 'audience', 'subject', 'orgId', 'keyId', 'assertionId',
  'issuedAt', 'expiresAt', 'roles', 'signature',
]);

const identifier = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new IdentityError('IDENTITY_ASSERTION_INVALID', field);
  }
  return value;
};
const instant = (value: unknown, field: string): number => {
  if (typeof value !== 'string') throw new IdentityError('IDENTITY_ASSERTION_INVALID', field);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new IdentityError('IDENTITY_ASSERTION_INVALID', field);
  return parsed;
};

/** The exact bytes an issuer signs. Exported so signers and verifiers cannot disagree. */
export function signedAssertionPayload(assertion: SignedAssertion): string {
  const payload: Record<string, unknown> = {
    version: assertion.version,
    issuer: assertion.issuer,
    audience: assertion.audience,
    subject: assertion.subject,
    orgId: assertion.orgId,
    keyId: assertion.keyId,
    assertionId: assertion.assertionId,
    // Timestamps are canonicalised so `…:00Z` and `….000Z` sign and verify as the same claim.
    issuedAt: new Date(Date.parse(assertion.issuedAt)).toISOString(),
    expiresAt: new Date(Date.parse(assertion.expiresAt)).toISOString(),
  };
  if (assertion.roles !== undefined) payload.roles = [...assertion.roles].sort();
  return canonical(payload);
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'non-json value');
}

/** Reject a malformed envelope before any signature work. Unknown fields are refused so two
 *  parsers cannot disagree about which bytes were covered. */
function parseAssertion(value: unknown): SignedAssertion {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new IdentityError('IDENTITY_ASSERTION_INVALID');
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_FIELDS.has(key)) throw new IdentityError('IDENTITY_ASSERTION_INVALID', key);
  }
  if (record.version !== 1) throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'version');
  const issuer = identifier(record.issuer, 'issuer');
  const audience = identifier(record.audience, 'audience');
  const subject = identifier(record.subject, 'subject');
  const orgId = identifier(record.orgId, 'orgId');
  const keyId = identifier(record.keyId, 'keyId');
  const assertionId = identifier(record.assertionId, 'assertionId');
  const issuedAt = instant(record.issuedAt, 'issuedAt');
  const expiresAt = instant(record.expiresAt, 'expiresAt');
  if (expiresAt <= issuedAt) throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'expiresAt<=issuedAt');
  let roles: string[] | undefined;
  if (record.roles !== undefined) {
    if (!Array.isArray(record.roles) || record.roles.length === 0 || record.roles.length > ROLES_MAX) {
      throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'roles');
    }
    const seen = new Set<string>();
    roles = record.roles.map((role) => identifier(role, 'roles'));
    for (const role of roles) {
      if (seen.has(role)) throw new IdentityError('IDENTITY_ASSERTION_INVALID', `roles:${role}`);
      seen.add(role);
    }
    roles.sort();
  }
  if (typeof record.signature !== 'string' || !BASE64URL.test(record.signature)) {
    throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'signature');
  }
  return {
    version: 1,
    issuer,
    audience,
    subject,
    orgId,
    keyId,
    assertionId,
    issuedAt: new Date(issuedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    ...(roles !== undefined ? { roles } : {}),
    signature: record.signature,
  };
}

/** In-memory replay guard. Correct for one process; a multi-process deployment supplies a
 *  durable implementation. Capacity pressure evicts nothing unseen: it fails closed. */
export class InMemoryReplayGuard implements AssertionReplayGuard {
  private readonly seen = new Map<string, number>();
  constructor(private readonly capacity = 100_000) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new IdentityError('IDENTITY_REPLAY_CAPACITY');
  }
  claim(assertionId: string, expiresAt: number): boolean {
    if (this.seen.has(assertionId)) return false;
    if (this.seen.size >= this.capacity) {
      this.prune(Date.now());
      if (this.seen.size >= this.capacity) throw new IdentityError('IDENTITY_REPLAY_CAPACITY');
    }
    this.seen.set(assertionId, expiresAt);
    return true;
  }
  prune(now: number): void {
    for (const [id, expiresAt] of this.seen) {
      if (expiresAt <= now) this.seen.delete(id);
    }
  }
}

function publicKeyOf(value: KeyObject | string, keyId: string): KeyObject {
  if (typeof value === 'string') {
    try {
      return createPublicKey({ key: value, format: 'pem' });
    } catch {
      throw new IdentityError('IDENTITY_ISSUER_KEY_INVALID', keyId);
    }
  }
  if (!value || typeof value !== 'object' || value.type !== 'public') {
    throw new IdentityError('IDENTITY_ISSUER_KEY_INVALID', keyId);
  }
  return value;
}

export function verifySignedAssertion(
  assertion: unknown,
  options: AssertionVerificationOptions,
  now: number = Date.now(),
): VerifiedAssertion {
  if (!options || typeof options !== 'object') throw new IdentityError('IDENTITY_VERIFIER_INVALID');
  const audience = identifier(options.audience, 'options.audience');
  if (!Array.isArray(options.trustedKeys) || options.trustedKeys.length === 0) {
    throw new IdentityError('IDENTITY_VERIFIER_INVALID', 'trustedKeys');
  }
  if (!options.replay || typeof options.replay.claim !== 'function') {
    throw new IdentityError('IDENTITY_VERIFIER_INVALID', 'replay');
  }
  const tolerance = options.clockToleranceMs ?? 60_000;
  if (!Number.isSafeInteger(tolerance) || tolerance < 0 || tolerance > MAX_TOLERANCE_MS) {
    throw new IdentityError('IDENTITY_VERIFIER_INVALID', 'clockToleranceMs');
  }
  const maxLifetime = options.maxLifetimeMs ?? DEFAULT_MAX_LIFETIME_MS;
  if (!Number.isSafeInteger(maxLifetime) || maxLifetime <= 0) {
    throw new IdentityError('IDENTITY_VERIFIER_INVALID', 'maxLifetimeMs');
  }

  const parsed = parseAssertion(assertion);
  const issuedAt = Date.parse(parsed.issuedAt);
  const expiresAt = Date.parse(parsed.expiresAt);
  if (expiresAt - issuedAt > maxLifetime) {
    throw new IdentityError('IDENTITY_ASSERTION_LIFETIME_EXCEEDED', parsed.assertionId);
  }
  if (now + tolerance < issuedAt) throw new IdentityError('IDENTITY_ASSERTION_NOT_YET_VALID', parsed.assertionId);
  if (now - tolerance >= expiresAt) throw new IdentityError('IDENTITY_ASSERTION_EXPIRED', parsed.assertionId);
  if (parsed.audience !== audience) throw new IdentityError('IDENTITY_AUDIENCE_MISMATCH', parsed.audience);

  const trusted = options.trustedKeys.find(
    (key) => key && key.issuer === parsed.issuer && key.keyId === parsed.keyId,
  );
  if (!trusted) throw new IdentityError('IDENTITY_ISSUER_UNTRUSTED', `${parsed.issuer}#${parsed.keyId}`);
  const publicKey = publicKeyOf(trusted.publicKey, parsed.keyId);
  let signature: Buffer;
  try {
    signature = Buffer.from(parsed.signature, 'base64url');
  } catch {
    throw new IdentityError('IDENTITY_SIGNATURE_INVALID', parsed.assertionId);
  }
  // Ed25519 signatures are 64 bytes; reject another length before invoking the verifier.
  if (signature.length !== 64) throw new IdentityError('IDENTITY_SIGNATURE_INVALID', parsed.assertionId);
  let valid = false;
  try {
    valid = verifySignature(null, Buffer.from(signedAssertionPayload(parsed), 'utf8'), publicKey, signature);
  } catch {
    valid = false;
  }
  if (!valid) throw new IdentityError('IDENTITY_SIGNATURE_INVALID', parsed.assertionId);

  if (options.revocations === undefined && options.noRevocationSource !== true) {
    // No revocation source and no explicit acknowledgement: refuse rather than silently skip the
    // revocation check (2026-11-29 收口). Deployments without a source must set noRevocationSource.
    throw new IdentityError('IDENTITY_REVOCATION_UNAVAILABLE', parsed.assertionId);
  }
  if (options.revocations !== undefined) {
    let revoked: boolean | void;
    try {
      revoked = options.revocations.isRevoked({
        issuer: parsed.issuer,
        assertionId: parsed.assertionId,
        subject: parsed.subject,
        orgId: parsed.orgId,
      });
    } catch {
      throw new IdentityError('IDENTITY_REVOCATION_UNAVAILABLE', parsed.assertionId);
    }
    if (revoked === true) throw new IdentityError('IDENTITY_REVOKED', parsed.assertionId);
  }

  let fresh: boolean;
  try {
    fresh = options.replay.claim(parsed.assertionId, expiresAt + tolerance);
  } catch (error) {
    if (error instanceof IdentityError) throw error;
    throw new IdentityError('IDENTITY_REPLAY_UNAVAILABLE', parsed.assertionId);
  }
  if (fresh !== true) throw new IdentityError('IDENTITY_REPLAYED', parsed.assertionId);

  const roles = parsed.roles === undefined ? [] : [...parsed.roles];
  return {
    principal: {
      actorId: 'user:' + parsed.subject,
      kind: 'operator',
      orgId: parsed.orgId,
      ...(roles.length > 0 ? { roles } : {}),
    },
    issuer: parsed.issuer,
    audience: parsed.audience,
    subject: parsed.subject,
    orgId: parsed.orgId,
    keyId: parsed.keyId,
    assertionId: parsed.assertionId,
    issuedAt: parsed.issuedAt,
    expiresAt: parsed.expiresAt,
    roles,
  };
}