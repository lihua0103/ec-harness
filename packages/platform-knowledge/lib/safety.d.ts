/** L01 experience boundary. Shape validation is not a privacy detector. Only installed,
 * independent, non-logging checker code may allow an abstraction; absence fails closed. */
export interface SafeAbstraction {
    applicability: string[];
    method: string;
    validationStrategy: string;
    limitations: string[];
    syntheticCases: Array<{
        input: string;
        expected: string;
    }>;
    version: string;
}
/** Installed method seeds retain stable IDs and catalogue-authored facet topics.
 *  `topics` is independent catalogue metadata: it is never accepted from a request/model and
 *  must match the installed approved entry, so a caller cannot re-file a method under new facets. */
export interface SafeSeed {
    knowledgeId: string;
    topics: readonly string[];
    abstraction: SafeAbstraction;
}
/** Facet topics are identifier-shaped, unique, and bounded; empty means "no facet". */
export declare const SAFE_SEED_TOPIC_LIMIT = 16;
export declare function parseSafeSeed(value: unknown): SafeSeed | undefined;
export interface SafeCaptureInput {
    schemaVersion: 1;
    idempotencyKey: string;
    abstraction: SafeAbstraction;
}
/** The checker sees both the abstraction and its catalogue topics: installed code decides,
 *  request input never supplies topics. */
export type SafetyChecker = (value: Readonly<SafeAbstraction>, topics?: readonly string[]) => 'ALLOW' | 'REJECT' | 'UNAVAILABLE';
/** One reviewed catalogue entry: abstraction plus its independently authored facet topics. */
export interface ApprovedAbstractionEntry {
    abstraction: SafeAbstraction;
    topics?: readonly string[];
}
/** Narrow installed checker: only independently authored, reviewed catalogue entries pass.
 * Never populate this catalogue from requests, captured incidents or model-provided approvals.
 * An abstraction alone approves only the empty topic set; topics are part of the allowlist key.
 * This is an exact allowlist, not a general privacy detector or a guarantee of safe authorship. */
export declare function createApprovedAbstractionChecker(catalogue: readonly (SafeAbstraction | ApprovedAbstractionEntry)[]): SafetyChecker;
export type SafeCaptureResult = {
    status: 'DELIVERED';
    knowledgeId: string;
    revision: number;
    duplicate: boolean;
} | {
    status: 'NO_OUTPUT';
    code: 'KNOWLEDGE_SAFETY_REJECTED' | 'KNOWLEDGE_SAFE_SHAPE_INVALID';
} | {
    status: 'UNAVAILABLE';
    code: 'KNOWLEDGE_SAFETY_UNAVAILABLE';
} | {
    status: 'RETRY';
    code: 'KNOWLEDGE_CAPTURE_RETRY';
};
export declare function parseSafeCapture(value: unknown): SafeCaptureInput | undefined;
/** Never propagate checker diagnostics, source fragments, or self-reported approval. */
export declare function checkSafeAbstraction(value: SafeAbstraction, checker?: SafetyChecker, topics?: readonly string[]): 'ALLOW' | 'REJECT' | 'UNAVAILABLE';
