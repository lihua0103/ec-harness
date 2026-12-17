/** Enterprise identity and project data-access resolution.
 *
 *  Implements docs/ENTERPRISE-IDENTITY-AND-DATA-CONTRACT.md sections 2-3: an authenticated
 *  assertion becomes a Principal, and a Principal plus project membership becomes a
 *  data-access grant. Nothing here reads tool arguments: callers pass the assertion the
 *  transport boundary authenticated, never an actor or project supplied by a model.
 *
 *  This package does not implement the control plane's policy interface. A deployment
 *  writes a thin adapter that calls these functions and passes it to
 *  platformControl.setPolicy(...); keeping the packages decoupled lets the identity
 *  source be replaced without touching run state.
 *
 *  InMemoryAccessDirectory stands in for the IT/API source. It is a real, testable
 *  implementation of the resolution rules, not a claim that SSO or the project API is
 *  integrated; a deployment supplies its own directory backed by those services. */
export { IdentityError } from './errors.ts';
export * from './assertion.ts';
export * from './transport.ts';
export * from './issuer.ts';
export * from './revocation-source.ts';
export interface IdentityAssertion {
    subject: string;
    orgId: string;
    issuedAt: string;
    expiresAt: string;
    assertionDigest: string;
}
export interface Principal {
    actorId: string;
    kind: 'operator' | 'service';
    orgId: string;
    /** Roles asserted by the authenticated identity source; never read from a request body. */
    roles?: readonly string[];
}
export interface DataLocation {
    kind: 'filesystem' | 'api';
    location: string;
}
export interface DataAccessGrant {
    projectId: string;
    roots: DataLocation[];
    grantsDigest: string;
    expiresAt: string;
}
/** Reject malformed, mis-ordered or expired assertions before any principal exists. */
export declare function validateAssertion(assertion: IdentityAssertion, now?: number): void;
/** Derive the operator principal from the authenticated assertion only. */
export declare function derivePrincipal(assertion: IdentityAssertion, now?: number): Principal;
/** Run-scoped service principal for a worker; never an operator, and it dies with the run. */
export declare function deriveServicePrincipal(runId: string, orgId: string): Principal;
interface Membership {
    subject: string;
    orgId: string;
    expiresAt?: string;
}
/** Resolution rules for project membership and data locations, independent of their source. */
export declare class InMemoryAccessDirectory {
    private readonly members;
    private readonly grants;
    addMembership(projectId: string, membership: Membership): void;
    revokeMembership(projectId: string, orgId: string, subject: string): void;
    addGrant(orgId: string, grant: DataAccessGrant): void;
    revokeGrant(orgId: string, projectId: string): void;
    /** A service principal is scoped to its run and never inherits operator project access. */
    resolve(principal: Principal, projectId: string, now?: number): DataAccessGrant;
}
