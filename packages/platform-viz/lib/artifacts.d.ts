/**
 * Requires a trusted service-owned root and ancestors, with deployment-managed ACLs.
 * 0700/0600 request POSIX privacy; they do not establish Windows ACL isolation.
 * Unique paths provide API-level non-overwrite, NOT WORM storage or a hostile-user sandbox.
 * Node path APIs cannot prevent ancestor symlink/junction swaps by another writer.
 * Rename is same-filesystem publication, not fsync-backed power-loss durability.
 * Opaque process-local capabilities: obtain from factories, never model input.
 */
export interface ArtifactSession {
    readonly sessionId: string;
}
export interface ArtifactExecution {
    readonly sessionId: string;
    readonly executionId: string;
}
export interface ArtifactOptions {
    signal?: AbortSignal;
}
export interface ArtifactAttempt {
    readonly deliveryId: string;
    readonly staging: string;
    readonly directory: string;
}
export declare function createArtifactSession(root: string): ArtifactSession;
export declare function createArtifactExecution(session: ArtifactSession): ArtifactExecution;
export declare function artifactRoot(execution: ArtifactExecution): string;
/** Portable single-component names, including Windows device/ADS restrictions. */
export declare function validateArtifactName(name: string): void;
/** Same-filesystem staging. Failed attempts are intentionally retained, never published. */
export declare function allocateArtifactAttempt(execution: ArtifactExecution, options?: ArtifactOptions): Promise<ArtifactAttempt>;
/** Commit is the rename boundary. A cancellation arriving after it does not undo publication.
 * P04: fsync the staging directory before rename so the rename is durable across power loss
 * on platforms that support directory fsync (POSIX). On Windows this is a best-effort no-op. */
export declare function publishArtifactAttempt(attempt: ArtifactAttempt, options?: ArtifactOptions): Promise<void>;
export declare function writeArtifact(execution: ArtifactExecution, name: string, content: string | Buffer, options?: ArtifactOptions): Promise<string>;
