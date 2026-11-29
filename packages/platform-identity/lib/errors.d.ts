/** Identity error type shared by assertion verification and directory resolution.
 *  Kept in its own module so the verifier does not form a runtime import cycle with the entry. */
export declare class IdentityError extends Error {
    readonly code: string;
    constructor(code: string, detail?: string);
}
