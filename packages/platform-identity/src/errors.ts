/** Identity error type shared by assertion verification and directory resolution.
 *  Kept in its own module so the verifier does not form a runtime import cycle with the entry. */
export class IdentityError extends Error {
  constructor(readonly code: string, detail?: string) {
    super(detail ? code + ': ' + detail : code);
    this.name = 'IdentityError';
  }
}