/** Transport adapter for the signed identity assertion (D09, contract §2, D03 §1.5).
 *
 *  The control plane's `Authenticator` seam is a pure function `req -> Principal`. This module
 *  turns the assertion a trusted gateway placed on the request into that Principal by calling
 *  {@link verifySignedAssertion}. It is deliberately thin: it owns header extraction and the
 *  local-development double, but every security decision (signature, issuer, audience, replay,
 *  revocation, lifetime) stays in the verifier so a second parser cannot disagree about the bytes.
 *
 *  Fail-closed rules enforced here:
 *   - A request with no assertion is refused (`IDENTITY_ASSERTION_MISSING`) unless an explicit
 *     local development double is configured. Enterprise deployments never configure one.
 *   - A present-but-broken assertion is never silently downgraded to a fixed principal; the
 *     verifier's error code is propagated unchanged.
 *   - {@link resolveIdentityAuthenticator} refuses an enterprise configuration that is missing an
 *     audience, trusted keys, a replay guard or a revocation source, and forbids a development
 *     double or a test directory in enterprise mode.
 *
 *  Real IdP wiring (issuer discovery, durable replay store, revocation transport) remains
 *  deployment work (D03 §4.1, BLOCKED); this adapter only consumes what a deployment supplies.
 */
import { IdentityError } from './errors.ts';
import {
  verifySignedAssertion,
  type AssertionVerificationOptions,
} from './assertion.ts';

/** The authenticated principal the adapter returns. Structural and control-plane compatible: the
 *  transport does not force an organization (a local development double has none), while a verified
 *  assertion always carries one. */
export interface AuthenticatedPrincipal {
  actorId: string;
  kind: 'operator' | 'service';
  orgId?: string;
  roles?: readonly string[];
}

/** The minimal request shape the adapter needs, so platform-identity stays free of Node `http`
 *  types and can be exercised by any transport. `IncomingMessage.headers` is assignable to this. */
export interface AuthRequestLike {
  headers: Record<string, string | string[] | undefined>;
}

export interface AssertionTransportOptions {
  /** Verifier options: audience, trusted keys, replay guard and (enterprise) revocation source. */
  verifier?: AssertionVerificationOptions;
  /** Explicit local development double. When set, a request without an assertion yields this
   *  Principal. It is the ONLY path to a fixed principal and must never be present in enterprise
   *  mode (see {@link resolveIdentityAuthenticator}). */
  developmentDouble?: AuthenticatedPrincipal;
  /** Header carrying the assertion. Defaults to `authorization`. */
  headerName?: string;
  /** Accepted authorization scheme. Defaults to `DSH-Assertion`. A raw JSON value is also
   *  accepted so an internal caller cannot be forced through a scheme it does not use. */
  scheme?: string;
  /** Clock source for tests; defaults to `Date.now` inside the verifier. */
  now?: () => number;
}

const DEFAULT_HEADER = 'authorization';
const DEFAULT_SCHEME = 'DSH-Assertion';

function headerValue(headers: AuthRequestLike['headers'], name: string): string | undefined {
  const lower = name.toLowerCase();
  let raw = headers[lower];
  if (raw === undefined) {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) {
        raw = headers[key];
        break;
      }
    }
  }
  return Array.isArray(raw) ? raw[0] : raw;
}

/** Extract the JSON envelope from an authorization header, requiring the configured scheme when a
 *  scheme is present. Anything that is neither the scheme nor a bare JSON object is invalid. */
function envelopeOf(raw: string, scheme: string): string {
  const value = raw.trim();
  const prefix = `${scheme} `;
  if (value.toLowerCase().startsWith(prefix.toLowerCase())) {
    const rest = value.slice(prefix.length).trim();
    if (rest === '') throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'empty envelope');
    return rest;
  }
  if (value.startsWith('{')) return value;
  throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'authorization scheme');
}

/** Build an `Authenticator` that derives the Principal from a signed assertion on the request.
 *  Every failure throws (never returns an anonymous or fixed principal unless an explicit
 *  development double is configured). */
export function assertionAuthenticator(
  options: AssertionTransportOptions = {},
): (req: AuthRequestLike) => AuthenticatedPrincipal {
  const headerName = (options.headerName ?? DEFAULT_HEADER).toLowerCase();
  const scheme = options.scheme ?? DEFAULT_SCHEME;
  return (req: AuthRequestLike): AuthenticatedPrincipal => {
    const raw = headerValue(req.headers, headerName);
    if (raw === undefined || raw.trim() === '') {
      if (options.developmentDouble) return { ...options.developmentDouble };
      throw new IdentityError('IDENTITY_ASSERTION_MISSING');
    }
    const envelope = envelopeOf(raw, scheme);
    let parsed: unknown;
    try {
      parsed = JSON.parse(envelope);
    } catch {
      throw new IdentityError('IDENTITY_ASSERTION_INVALID', 'envelope');
    }
    if (!options.verifier) {
      // An assertion was presented but no verifier is configured. This is a configuration error
      // even when a development double exists: silently returning the double would ignore a
      // presented signed assertion and mask a missing verifier (2026-11-29 收口). Callers that
      // intend the double must not present an assertion (empty raw → developmentDouble branch).
      throw new IdentityError('IDENTITY_VERIFIER_INVALID', 'verifier');
    }
    const verified = verifySignedAssertion(
      parsed,
      options.verifier,
      options.now ? options.now() : undefined,
    );
    return verified.principal;
  };
}

export type IdentityMode = 'local-operator' | 'enterprise';

/** Deployment identity configuration the resolver validates. In enterprise mode the verifier
 *  carries live objects (trusted keys, replay guard, revocation source) supplied by the deployment
 *  entry — never JSON that could pretend to be an IdP (D03 §4.1, BLOCKED). */
export interface IdentityRuntimeConfig {
  mode: IdentityMode;
  verifier?: AssertionVerificationOptions;
  developmentDouble?: AuthenticatedPrincipal;
  /** True when the project directory is a test double; forbidden in enterprise mode. */
  testAdapter?: boolean;
}

export interface ResolvedIdentity {
  authenticate: (req: AuthRequestLike) => AuthenticatedPrincipal;
  mode: IdentityMode;
}

/** Validate a deployment identity configuration and return the fail-closed authenticator.
 *  Enterprise mode requires the full verifier (audience / trustedKeys / replay / revocations) and
 *  forbids a development double or a test directory. Local-operator mode requires an explicit
 *  development double — there is no implicit fixed principal. */
export function resolveIdentityAuthenticator(config: IdentityRuntimeConfig): ResolvedIdentity {
  if (config.mode === 'enterprise') {
    if (config.developmentDouble) {
      throw new IdentityError('IDENTITY_DEVELOPMENT_DOUBLE_FORBIDDEN');
    }
    if (config.testAdapter) {
      throw new IdentityError('IDENTITY_TEST_ADAPTER_FORBIDDEN');
    }
    const verifier = config.verifier;
    if (!verifier) throw new IdentityError('IDENTITY_ENTERPRISE_CONFIG_INVALID', 'verifier');
    const missing: string[] = [];
    if (typeof verifier.audience !== 'string' || verifier.audience.length === 0) missing.push('audience');
    if (!Array.isArray(verifier.trustedKeys) || verifier.trustedKeys.length === 0) missing.push('trustedKeys');
    if (!verifier.replay || typeof verifier.replay.claim !== 'function') missing.push('replay');
    // P12: enterprise must have a revocation source; without it a revoked subject would be accepted.
    if (!verifier.revocations || typeof verifier.revocations.isRevoked !== 'function') missing.push('revocations');
    if (missing.length > 0) throw new IdentityError('IDENTITY_ENTERPRISE_CONFIG_INVALID', missing.join(','));
    return { authenticate: assertionAuthenticator({ verifier }), mode: 'enterprise' };
  }
  // local-operator: the fixed principal is a development double and must be explicit.
  if (!config.developmentDouble) {
    throw new IdentityError('IDENTITY_DEVELOPMENT_DOUBLE_REQUIRED');
  }
  return {
    authenticate: assertionAuthenticator({
      ...(config.verifier ? { verifier: config.verifier } : {}),
      developmentDouble: config.developmentDouble,
    }),
    mode: 'local-operator',
  };
}
