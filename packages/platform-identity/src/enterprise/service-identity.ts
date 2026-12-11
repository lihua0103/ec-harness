/** Service identity verification kernel (IDN-06).
 *
 *  A service credential presented to the knowledge HTTP entry is verified here after the caller
 *  has already checked its signature: this kernel only checks the declared content — trusted
 *  upstream subject, audience, requested purpose against both the presentation and the entry's
 *  accepted set, validity window and delegation subject. Pure data in, verdict out: no network,
 *  no storage, no crypto, and no exceptions. */

/** A signed service credential presentation whose signature the caller has already verified. */
export interface ServicePresentation {
  /** The service identity that presented the credential. */
  subjectService: string;
  /** The audience the credential was issued for. */
  audience: string;
  /** Identifier of the key that signed the credential (rotation bookkeeping, not a secret). */
  keyId: string;
  /** Purposes the credential grants to the presenting service. */
  purposes: readonly string[];
  /** Earliest instant the credential is valid, as an ISO 8601 string. */
  notBefore: string;
  /** Latest instant the credential is valid, as an ISO 8601 string. */
  notAfter: string;
  /** Who delegated the service identity, or null when the credential carries no delegation. */
  delegation: { subject: string; kind: 'operator' | 'service'; projectId?: string } | null;
}

/** Trust configuration of the knowledge HTTP entry: which upstream services may call it, for
 *  which audience, and for which purposes. */
export interface ServiceTrust {
  /** Service identities the entry accepts as upstream callers. */
  trustedUpstreams: readonly string[];
  /** The audience this entry expects on every credential. */
  audience: string;
  /** Purposes this entry is willing to serve, independent of what the credential grants. */
  acceptedPurposes: readonly string[];
}

/** The request being made: its purpose and the instant it is evaluated at. */
export interface ServiceRequestContext {
  /** Purpose the caller claims for this request. */
  purpose: string;
  /** Evaluation instant, as an ISO 8601 string. */
  at: string;
}

/** Why a service presentation was refused. */
export type ServiceDenyCode =
  | 'SERVICE_SUBJECT_UNTRUSTED'
  | 'SERVICE_AUDIENCE_MISMATCH'
  | 'SERVICE_PURPOSE_NOT_GRANTED'
  | 'SERVICE_PURPOSE_NOT_ACCEPTED'
  | 'SERVICE_TIME_INVALID'
  | 'SERVICE_DELEGATION_SUBJECT_MISSING';

/** Verdict for one service presentation: the accepted subject and delegation, or the first
 *  failing check's code. */
export type ServiceDecision =
  | { accepted: true; subjectService: string; delegation: ServicePresentation['delegation'] }
  | { accepted: false; code: ServiceDenyCode };

/** Input to the service identity verdict. */
export interface ServiceVerificationInput {
  presentation: ServicePresentation;
  trust: ServiceTrust;
  request: ServiceRequestContext;
}

/** Parse an ISO instant; returns NaN when the value is not a parseable string. */
function parseInstant(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** Check that the evaluation instant lies inside the credential window, both bounds inclusive. */
function isWithinValidity(at: number, notBefore: number, notAfter: number): boolean {
  if (!Number.isFinite(at) || !Number.isFinite(notBefore) || !Number.isFinite(notAfter)) return false;
  return at >= notBefore && at <= notAfter;
}

/** Verify one service presentation (IDN-06).
 *
 *  Checks run in a fixed order and stop at the first failure: untrusted subject, audience
 *  mismatch, purpose not granted by the credential, purpose not accepted by the entry, invalid
 *  or out-of-window time, missing delegation subject. Delegated identities are attested by the
 *  presentation itself; this kernel reports them and does not resolve them.
 *
 *  @param input presentation, entry trust configuration and request context
 *  @returns the accepted subject/delegation, or the first deny code
 */
export function verifyServicePresentation(input: ServiceVerificationInput): ServiceDecision {
  const { presentation, trust, request } = input;
  if (!trust.trustedUpstreams.includes(presentation.subjectService)) {
    return { accepted: false, code: 'SERVICE_SUBJECT_UNTRUSTED' };
  }
  if (presentation.audience !== trust.audience) {
    return { accepted: false, code: 'SERVICE_AUDIENCE_MISMATCH' };
  }
  if (!presentation.purposes.includes(request.purpose)) {
    return { accepted: false, code: 'SERVICE_PURPOSE_NOT_GRANTED' };
  }
  if (!trust.acceptedPurposes.includes(request.purpose)) {
    return { accepted: false, code: 'SERVICE_PURPOSE_NOT_ACCEPTED' };
  }
  const at = parseInstant(request.at);
  const notBefore = parseInstant(presentation.notBefore);
  const notAfter = parseInstant(presentation.notAfter);
  if (!isWithinValidity(at, notBefore, notAfter)) {
    return { accepted: false, code: 'SERVICE_TIME_INVALID' };
  }
  if (presentation.delegation === null || presentation.delegation.subject.trim().length === 0) {
    return { accepted: false, code: 'SERVICE_DELEGATION_SUBJECT_MISSING' };
  }
  return {
    accepted: true,
    subjectService: presentation.subjectService,
    delegation: presentation.delegation,
  };
}

/** Report whether a credential is close to expiry.
 *
 *  @param presentation the credential to look at
 *  @param now evaluation instant, as an ISO 8601 string
 *  @param withinMs warning horizon in milliseconds
 *  @returns true when `now` is inside the validity window and `notAfter - now` is at most
 *  `withinMs`; false once expired or when any instant is unparseable
 */
export function isServiceCredentialExpiring(
  presentation: ServicePresentation,
  now: string,
  withinMs: number,
): boolean {
  const at = parseInstant(now);
  const notBefore = parseInstant(presentation.notBefore);
  const notAfter = parseInstant(presentation.notAfter);
  if (!isWithinValidity(at, notBefore, notAfter)) return false;
  return notAfter - at <= withinMs;
}
