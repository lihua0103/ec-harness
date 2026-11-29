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
import { type KeyObject } from 'node:crypto';
import type { Principal } from './index.ts';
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
/** The exact bytes an issuer signs. Exported so signers and verifiers cannot disagree. */
export declare function signedAssertionPayload(assertion: SignedAssertion): string;
/** In-memory replay guard. Correct for one process; a multi-process deployment supplies a
 *  durable implementation. Capacity pressure evicts nothing unseen: it fails closed. */
export declare class InMemoryReplayGuard implements AssertionReplayGuard {
    private readonly capacity;
    private readonly seen;
    constructor(capacity?: number);
    claim(assertionId: string, expiresAt: number): boolean;
    prune(now: number): void;
}
export declare function verifySignedAssertion(assertion: unknown, options: AssertionVerificationOptions, now?: number): VerifiedAssertion;
