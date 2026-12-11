/** Revocation ledger and in-flight run handling (IDN-03).
 *
 *  Project membership and the revocation channel come from the enterprise project directory.
 *  A recorded revocation cuts every later use — new grants, dispatch, download and delivery —
 *  from the revocation instant onward. The verdict is time-based only: a replayed old binding,
 *  a request queued before the revocation or a cache hit cannot draw fresh content. A run whose
 *  initiator is revoked mid-flight finishes its current atomic step, then stops with artifacts
 *  sealed and never released. The ledger is append-only and its history stays readable. */
import { IdentityError } from '../errors.ts';

export interface RevocationEntry {
  subjectId: string;
  projectId: string;
  revokedAt: number;
  reason: string;
}

export interface RevocationAccess {
  subjectId: string;
  projectId: string;
  now: number;
  /** When the request or binding was created; stated intent never weakens the verdict. */
  requestCreatedAt?: number;
  /** True when this access would be served from a cache; a cache hit is still a fresh release. */
  cacheHit?: boolean;
}

/** Append-only revocation store; entries can be added and read, never removed or rewritten. */
export interface RevocationLedger {
  readonly append: (entry: RevocationEntry) => void;
  readonly all: () => readonly RevocationEntry[];
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Create an empty append-only revocation ledger. */
export function createRevocationLedger(): RevocationLedger {
  const entries: RevocationEntry[] = [];
  return {
    append: (entry: RevocationEntry): void => {
      entries.push(entry);
    },
    all: (): readonly RevocationEntry[] => entries,
  };
}

/** Record one revocation of `subjectId` on `projectId` effective at `revokedAt`; subject,
 *  project and reason must be non-empty and `revokedAt` a finite epoch millisecond. */
export function recordRevocation(ledger: RevocationLedger, entry: RevocationEntry): void {
  if (!isNonEmptyString(entry.subjectId) || !isNonEmptyString(entry.projectId)) {
    throw new IdentityError('REVOCATION_ENTRY_INVALID', 'subjectId/projectId');
  }
  if (!Number.isFinite(entry.revokedAt) || !isNonEmptyString(entry.reason)) {
    throw new IdentityError('REVOCATION_ENTRY_INVALID', 'revokedAt/reason');
  }
  ledger.append({ ...entry });
}

/** Refuse any use at or after the revocation instant with `ACCESS_REVOKED`. `requestCreatedAt`
 *  and `cacheHit` are context, not exceptions: a replayed binding, a queued request and a cache
 *  hit are all rejected once the revocation is in force. Earlier use is untouched. */
export function assertNotRevoked(ledger: RevocationLedger, access: RevocationAccess): void {
  for (const entry of ledger.all()) {
    const matches = entry.subjectId === access.subjectId && entry.projectId === access.projectId;
    if (matches && access.now >= entry.revokedAt) {
      throw new IdentityError('ACCESS_REVOKED', `${access.subjectId}@${access.projectId}`);
    }
  }
}

export interface InFlightRunDecision {
  /** Finish the current atomic step, then stop; nothing new is started. */
  stopAfterCurrentStep: true;
  /** Seal the step's artifacts for audit; they are kept, not handed out. */
  sealArtifacts: true;
  /** Never release the sealed artifacts to the revoked initiator. */
  release: false;
}

/** Policy for a run whose initiator was revoked at `revokedAt` while its current step ends at
 *  `currentStepEndsAt`: the same stop-seal-hold decision regardless of when the step ends. */
export function inFlightRunPolicy(revokedAt: number, currentStepEndsAt: number): InFlightRunDecision {
  if (!Number.isFinite(revokedAt) || !Number.isFinite(currentStepEndsAt)) {
    throw new IdentityError('REVOCATION_ENTRY_INVALID', 'inFlightRunPolicy times');
  }
  return { stopAfterCurrentStep: true, sealArtifacts: true, release: false };
}

/** Provenance history: every recorded revocation, as copies callers cannot write back. */
export function history(ledger: RevocationLedger): readonly RevocationEntry[] {
  return ledger.all().map((entry) => ({ ...entry }));
}
