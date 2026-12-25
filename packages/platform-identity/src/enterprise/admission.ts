/** Real-user admission registration and verdicts (PLT-12, closure detail R13).
 *
 *  Opening the platform to real people or real tenants requires a separately registered running
 *  permit: a PILOT or PRODUCTION mode, a scope, at least two distinct signers, a validity window,
 *  a revocation state and target-environment evidence for each of the seven PLT-12 gates. Missing
 *  target-environment evidence keeps real employee/project admission closed. Objects and decisions
 *  only: nothing here contacts a real identity source. */
import { IdentityError } from '../errors.ts';

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Operating mode of a running permit: `PILOT` limits use to pilot paths, `PRODUCTION` authorises
 *  regular service (still bounded by scope, time and revocation). */
export type AdmissionMode = 'PILOT' | 'PRODUCTION';

/** Subject bound of a permit; both dimensions must be named for the permit to be issuable. */
export interface AdmissionScope {
  tenantIds: readonly string[];
  projectIds: readonly string[];
  /** When given, only these users are covered; when absent, every member of the scope. */
  userIds?: readonly string[];
}

/** One registered running permit (R13): mode, scope, signers, window, revocation state. */
export interface AdmissionGrant {
  grantId: string;
  mode: AdmissionMode;
  scope: AdmissionScope;
  /** At least two distinct signers are required to issue. */
  signers: readonly string[];
  issuedAt: number;
  expiresAt: number;
  revokedAt?: number;
  revokedBy?: string;
  reason?: string;
}

/** The seven PLT-12 opening gates, in check order. */
export type AdmissionGate =
  | 'identity'
  | 'member-revocation'
  | 'execution-isolation'
  | 'tenant-composite-key'
  | 'service-authentication'
  | 'audit'
  | 'recovery';

/** A permit is only valid together with one evidence item per gate; any missing or failed gate
 *  keeps real-user admission closed. */
export const ADMISSION_GATES: readonly AdmissionGate[] = [
  'identity',
  'member-revocation',
  'execution-isolation',
  'tenant-composite-key',
  'service-authentication',
  'audit',
  'recovery',
];

/** Target-environment evidence for one gate: where the proof lives, who provided it, when taken. */
export interface GateEvidence {
  gate: AdmissionGate;
  passed: boolean;
  /** Reference into the target environment's evidence store; empty means no evidence. */
  evidenceRef: string;
  owner: string;
  /** Epoch millisecond the evidence was taken; evidence dated after the decision is not usable. */
  at: number;
}

/** The real user asking for admission. */
export interface AdmissionSubject {
  tenantId: string;
  projectId: string;
  userId: string;
}

/** Fields for recording the revocation of an issued permit. */
export interface AdmissionRevocation {
  grantId: string;
  revokedAt: number;
  revokedBy: string;
  reason: string;
}

/** Why a subject was denied: no permit at all, none in window, none live, none covering the
 *  subject, a gate marked failed, or gate evidence missing or unusable. */
export type AdmissionDenialCode =
  | 'ADMISSION_NO_GRANT'
  | 'ADMISSION_GRANT_EXPIRED'
  | 'ADMISSION_GRANT_REVOKED'
  | 'ADMISSION_SCOPE_MISMATCH'
  | 'ADMISSION_GATE_FAILED'
  | 'ADMISSION_EVIDENCE_MISSING';

/** Admission verdict: the grantId that opened the door, or every reason it stayed closed. */
export type AdmissionDecision =
  | { readonly admitted: true; readonly grantId: string }
  | { readonly admitted: false; readonly reasons: readonly AdmissionDenialCode[] };

/** Input to the admission verdict; revoked permits are ignored, not consulted. */
export interface AdmissionRequest {
  readonly grants: readonly AdmissionGrant[];
  readonly evidence: readonly GateEvidence[];
  readonly subject: AdmissionSubject;
  readonly now: number;
}

/** Append-only admission register; issued permits can be revoked and read, never rewritten. */
export interface AdmissionLedger {
  /** Validate and register one permit; returns the frozen record actually stored. */
  readonly issue: (grant: AdmissionGrant) => AdmissionGrant;
  /** Record the revocation of a previously issued permit. */
  readonly revoke: (revocation: AdmissionRevocation) => void;
  /** Every registered permit, as frozen copies callers cannot write back. */
  readonly list: () => readonly AdmissionGrant[];
  /** First unrevoked, in-window permit covering the subject at `now`, or undefined. */
  readonly findValid: (
    subject: AdmissionSubject,
    now: number,
  ) => AdmissionGrant | undefined;
}

function copyScope(scope: AdmissionScope): AdmissionScope {
  const copy: AdmissionScope = { tenantIds: [...scope.tenantIds], projectIds: [...scope.projectIds] };
  if (scope.userIds !== undefined) copy.userIds = [...scope.userIds];
  return copy;
}

function freezeGrant(grant: AdmissionGrant): AdmissionGrant {
  const frozen: AdmissionGrant = {
    ...grant,
    scope: Object.freeze(copyScope(grant.scope)),
    signers: Object.freeze([...grant.signers]),
  };
  return Object.freeze(frozen);
}

function scopeCovers(scope: AdmissionScope, subject: AdmissionSubject): boolean {
  if (!scope.tenantIds.includes(subject.tenantId)) return false;
  if (!scope.projectIds.includes(subject.projectId)) return false;
  if (scope.userIds !== undefined && !scope.userIds.includes(subject.userId)) return false;
  return true;
}

const isRevoked = (grant: AdmissionGrant, now: number): boolean =>
  grant.revokedAt !== undefined && now >= grant.revokedAt;

const isExpired = (grant: AdmissionGrant, now: number): boolean => now >= grant.expiresAt;

/** Validate one permit for registration: mode known, scope non-empty, at least two distinct
 *  signers, window not inverted; otherwise throw `ADMISSION_GRANT_INVALID`. */
function assertGrantIssuable(grant: AdmissionGrant): void {
  if (!isNonEmptyString(grant.grantId)) throw new IdentityError('ADMISSION_GRANT_INVALID', 'grantId');
  if (grant.mode !== 'PILOT' && grant.mode !== 'PRODUCTION') {
    throw new IdentityError('ADMISSION_GRANT_INVALID', 'mode');
  }
  if (
    grant.scope.tenantIds.length === 0 ||
    grant.scope.projectIds.length === 0 ||
    grant.scope.tenantIds.some((tenantId) => !isNonEmptyString(tenantId)) ||
    grant.scope.projectIds.some((projectId) => !isNonEmptyString(projectId))
  ) {
    throw new IdentityError('ADMISSION_GRANT_INVALID', 'scope');
  }
  if (grant.scope.userIds !== undefined) {
    if (grant.scope.userIds.length === 0 || grant.scope.userIds.some((userId) => !isNonEmptyString(userId))) {
      throw new IdentityError('ADMISSION_GRANT_INVALID', 'scope.userIds');
    }
  }
  if (
    grant.signers.length < 2 ||
    new Set(grant.signers).size < 2 ||
    grant.signers.some((signer) => !isNonEmptyString(signer))
  ) {
    throw new IdentityError('ADMISSION_GRANT_INVALID', 'signers');
  }
  if (!Number.isFinite(grant.issuedAt) || !Number.isFinite(grant.expiresAt) || grant.issuedAt >= grant.expiresAt) {
    throw new IdentityError('ADMISSION_GRANT_INVALID', 'issuedAt/expiresAt');
  }
}

/** Create an empty admission register (R13): issue with full validation, revoke, list, findValid. */
export function createAdmissionLedger(): AdmissionLedger {
  const grants: AdmissionGrant[] = [];
  return {
    issue: (grant: AdmissionGrant): AdmissionGrant => {
      assertGrantIssuable(grant);
      const record: AdmissionGrant = {
        ...grant,
        scope: copyScope(grant.scope),
        signers: [...grant.signers],
      };
      grants.push(record);
      return freezeGrant(record);
    },
    revoke: (revocation: AdmissionRevocation): void => {
      if (
        !isNonEmptyString(revocation.grantId) ||
        !isNonEmptyString(revocation.revokedBy) ||
        !isNonEmptyString(revocation.reason) ||
        !Number.isFinite(revocation.revokedAt)
      ) {
        throw new IdentityError('ADMISSION_REVOKE_INVALID', 'fields');
      }
      const record = grants.find((grant) => grant.grantId === revocation.grantId);
      if (record === undefined) throw new IdentityError('ADMISSION_GRANT_NOT_FOUND', revocation.grantId);
      if (record.revokedAt !== undefined) throw new IdentityError('ADMISSION_GRANT_ALREADY_REVOKED', revocation.grantId);
      record.revokedAt = revocation.revokedAt;
      record.revokedBy = revocation.revokedBy;
      record.reason = revocation.reason;
    },
    list: (): readonly AdmissionGrant[] => grants.map((grant) => freezeGrant(grant)),
    findValid: (subject: AdmissionSubject, now: number): AdmissionGrant | undefined => {
      if (
        !isNonEmptyString(subject.tenantId) ||
        !isNonEmptyString(subject.projectId) ||
        !isNonEmptyString(subject.userId) ||
        !Number.isFinite(now)
      ) {
        throw new IdentityError('ADMISSION_LOOKUP_INVALID', 'subject/now');
      }
      const hit = grants.find(
        (grant) =>
          scopeCovers(grant.scope, subject) &&
          grant.issuedAt <= now &&
          !isExpired(grant, now) &&
          !isRevoked(grant, now),
      );
      return hit === undefined ? undefined : freezeGrant(hit);
    },
  };
}

/** One gate is evidenced when a non-empty `evidenceRef` taken no later than `now` exists; it
 *  passes only if at least one usable item marks it passed. Anything else is missing or failed.
 *  导出供发布准入取证（PLT-12）在产物侧复算判定。 */
export function evaluateGates(evidence: readonly GateEvidence[], now: number): readonly AdmissionDenialCode[] {
  const reasons: AdmissionDenialCode[] = [];
  for (const gate of ADMISSION_GATES) {
    const usable = evidence.filter(
      (item) => item.gate === gate && isNonEmptyString(item.evidenceRef) && Number.isFinite(item.at) && item.at <= now,
    );
    if (usable.length === 0) {
      reasons.push('ADMISSION_EVIDENCE_MISSING');
    } else if (!usable.some((item) => item.passed)) {
      reasons.push('ADMISSION_GATE_FAILED');
    }
  }
  return [...new Set(reasons)];
}

/** Decide real-user admission (PLT-12, R13): a live permit must cover the subject, and all seven
 *  gates must carry valid passing target-environment evidence. With no permit at all the verdict
 *  is `ADMISSION_NO_GRANT`; with permits but none covering the subject `ADMISSION_SCOPE_MISMATCH`;
 *  with covering permits but none live, expiry and revocation reasons are listed. Missing or
 *  failed gate evidence keeps admission closed. Revoked permits do not take part. */
export function decideRealUserAdmission(request: AdmissionRequest): AdmissionDecision {
  const { grants, evidence, subject, now } = request;
  if (
    !isNonEmptyString(subject.tenantId) ||
    !isNonEmptyString(subject.projectId) ||
    !isNonEmptyString(subject.userId) ||
    !Number.isFinite(now)
  ) {
    throw new IdentityError('ADMISSION_REQUEST_INVALID', 'subject/now');
  }
  if (grants.length === 0) {
    const decision: AdmissionDecision = { admitted: false, reasons: ['ADMISSION_NO_GRANT'] };
    return Object.freeze(decision);
  }
  const inScope = grants.filter((grant) => scopeCovers(grant.scope, subject));
  if (inScope.length === 0) {
    const decision: AdmissionDecision = { admitted: false, reasons: ['ADMISSION_SCOPE_MISMATCH'] };
    return Object.freeze(decision);
  }
  const live = inScope.filter((grant) => grant.issuedAt <= now && !isExpired(grant, now) && !isRevoked(grant, now));
  if (live.length === 0) {
    const reasons: AdmissionDenialCode[] = [];
    if (inScope.some((grant) => grant.issuedAt > now || isExpired(grant, now))) reasons.push('ADMISSION_GRANT_EXPIRED');
    if (inScope.some((grant) => isRevoked(grant, now))) reasons.push('ADMISSION_GRANT_REVOKED');
    const decision: AdmissionDecision = { admitted: false, reasons };
    return Object.freeze(decision);
  }
  const gateReasons = evaluateGates(evidence, now);
  if (gateReasons.length > 0) {
    const decision: AdmissionDecision = { admitted: false, reasons: [...gateReasons] };
    return Object.freeze(decision);
  }
  const decision: AdmissionDecision = { admitted: true, grantId: live[0].grantId };
  return Object.freeze(decision);
}
