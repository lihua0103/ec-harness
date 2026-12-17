/** HTTP revocation source for enterprise verifier wiring (fail-closed via prefetch + cache).
 *
 *  The verifier consults `isRevoked` synchronously (`AssertionRevocationSource` is a sync seam),
 *  so HTTP runs ahead of the verdict: `refresh()` pulls the revocation list asynchronously and
 *  snapshots it into memory, `start(intervalMs)` keeps the snapshot fresh on an unref'd timer
 *  (at most one refresh in flight at any time). `isRevoked` only ever answers from a
 *  fresh-enough snapshot: no snapshot, or a snapshot older than `maxStaleMs`, throws
 *  `IDENTITY_REVOCATION_UNREACHABLE` — an answer that cannot be obtained is never an implicit
 *  "not revoked" (2026-11-29 收口). A failed refresh keeps the previous snapshot untouched. */
import { IdentityError } from './errors.ts';
import type { AssertionRevocationSource } from './assertion.ts';

/** One revoked claim; `assertionId` pins a single assertion, its absence revokes the whole
 *  (issuer, subject, orgId) triple. */
export interface RevocationEntry {
  issuer: string;
  assertionId?: string;
  subject: string;
  orgId: string;
}

export interface RevocationSnapshot {
  entries: RevocationEntry[];
  fetchedAt: number;
}

/** Minimal async response contract satisfied by the standard `Response`. */
export interface RevocationHttpResponse {
  readonly status: number;
  json(): Promise<unknown>;
}

export type RevocationFetch = (url: string, init: { signal: AbortSignal }) => Promise<RevocationHttpResponse>;

export interface HttpRevocationSourceOptions {
  /** Endpoint answering `GET {url}` with `{"revoked": [{issuer, assertionId?, subject, orgId}]}`. */
  url: string;
  /** Async fetch replacement for tests; defaults to `globalThis.fetch`. */
  fetch?: RevocationFetch;
  /** Timeout for one refresh; defaults to 2000ms. */
  timeoutMs?: number;
  /** Maximum snapshot age; an older snapshot fails closed. Defaults to 15000ms. */
  maxStaleMs?: number;
  /** Clock source for tests; defaults to `Date.now`. */
  now?: () => number;
}

export interface HttpRevocationSourceHandle {
  /** The sync seam handed to the verifier options. */
  source: AssertionRevocationSource;
  /** Pull the list once; a failed refresh keeps the previous snapshot and rethrows. */
  refresh(): Promise<void>;
  /** Refresh periodically on an unref'd timer; a failed tick keeps the previous snapshot. */
  start(intervalMs: number): void;
  stop(): void;
}

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_MAX_STALE_MS = 15_000;

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** Validate the payload; any defect is an unusable answer, never a silently smaller list. */
function entriesOf(payload: unknown): RevocationEntry[] {
  if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { revoked?: unknown }).revoked)) {
    throw new IdentityError('IDENTITY_REVOCATION_UNREACHABLE', 'revoked list missing');
  }
  return (payload as { revoked: unknown[] }).revoked.map((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new IdentityError('IDENTITY_REVOCATION_UNREACHABLE', `revoked[${index}]`);
    const record = entry as { issuer?: unknown; assertionId?: unknown; subject?: unknown; orgId?: unknown };
    if (!isNonEmptyString(record.issuer) || !isNonEmptyString(record.subject) || !isNonEmptyString(record.orgId)) {
      throw new IdentityError('IDENTITY_REVOCATION_UNREACHABLE', `revoked[${index}] fields`);
    }
    if (record.assertionId !== undefined && !isNonEmptyString(record.assertionId)) {
      throw new IdentityError('IDENTITY_REVOCATION_UNREACHABLE', `revoked[${index}].assertionId`);
    }
    return {
      issuer: record.issuer,
      subject: record.subject,
      orgId: record.orgId,
      ...(record.assertionId !== undefined ? { assertionId: record.assertionId } : {}),
    };
  });
}

export function createHttpRevocationSource(options: HttpRevocationSourceOptions): HttpRevocationSourceHandle {
  const base = options.url;
  if (typeof base !== 'string' || base.trim() === '') {
    throw new IdentityError('IDENTITY_REVOCATION_UNREACHABLE', 'url');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxStaleMs = options.maxStaleMs ?? DEFAULT_MAX_STALE_MS;
  const now = options.now ?? Date.now;
  const doFetch: RevocationFetch = options.fetch ?? fetch;
  let snapshot: RevocationSnapshot | undefined;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const doRefresh = async (): Promise<void> => {
    let response: RevocationHttpResponse;
    try {
      response = await doFetch(base, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new IdentityError('IDENTITY_REVOCATION_UNREACHABLE', error instanceof Error ? error.message : 'fetch failed');
    }
    if (response.status !== 200) throw new IdentityError('IDENTITY_REVOCATION_UNREACHABLE', `status ${response.status}`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new IdentityError('IDENTITY_REVOCATION_UNREACHABLE', 'invalid json');
    }
    const entries = entriesOf(body);
    // Only a complete, validated answer replaces the snapshot.
    snapshot = { entries, fetchedAt: now() };
  };

  const refresh = (): Promise<void> => {
    if (inFlight) return inFlight;
    inFlight = doRefresh().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  const start = (intervalMs: number): void => {
    stop();
    timer = setInterval(() => {
      // A failed periodic refresh keeps the previous snapshot and is retried on the next tick.
      void refresh().catch(() => undefined);
    }, intervalMs);
    timer.unref();
  };

  const stop = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  return {
    source: {
      isRevoked(input): boolean {
        if (snapshot === undefined) throw new IdentityError('IDENTITY_REVOCATION_UNREACHABLE', 'no snapshot');
        if (now() - snapshot.fetchedAt > maxStaleMs) {
          throw new IdentityError('IDENTITY_REVOCATION_UNREACHABLE', 'snapshot stale');
        }
        return snapshot.entries.some((entry) =>
          entry.issuer === input.issuer
          && (entry.assertionId !== undefined
            ? entry.assertionId === input.assertionId
            : entry.subject === input.subject && entry.orgId === input.orgId),
        );
      },
    },
    refresh,
    start,
    stop,
  };
}
