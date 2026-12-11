/** Enterprise-mode identity objects and verdicts.
 *
 *  Trusted-assertion acceptance (IDN-02), the append-only revocation ledger with in-flight run
 *  handling (IDN-03), the tenant directory with versioned lifecycle, external project bindings
 *  and workspaces (ENT-01, PRJ-09, PRJ-10) and post-scoped operation grants (IDN-05). Objects
 *  and decisions only: nothing here contacts a real IdP or directory. */

export * from './assertion.ts';
export * from './revocation.ts';
export * from './admission.ts';
export * from './tenant-directory.ts';
export * from './operation-authorization.ts';
export * from './post-mapping.ts';
export * from './service-identity.ts';
