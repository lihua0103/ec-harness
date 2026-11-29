import { type AssertionVerificationOptions } from './assertion.ts';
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
/** Build an `Authenticator` that derives the Principal from a signed assertion on the request.
 *  Every failure throws (never returns an anonymous or fixed principal unless an explicit
 *  development double is configured). */
export declare function assertionAuthenticator(options?: AssertionTransportOptions): (req: AuthRequestLike) => AuthenticatedPrincipal;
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
export declare function resolveIdentityAuthenticator(config: IdentityRuntimeConfig): ResolvedIdentity;
