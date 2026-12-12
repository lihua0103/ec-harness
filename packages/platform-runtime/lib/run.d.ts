/** Minimal run lifecycle kernel: CAS transitions, persistent cancel intent, fencing token,
 *  completion barrier. It is pure state; process supervision and worker startup live outside. */
export type RunState = 'QUEUED' | 'STARTING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';
export interface CompletionBarrier {
    inputsSettled: boolean;
    descendantsDone: boolean;
    artifactsRegistered: boolean;
    cleanedUp: boolean;
}
export interface RunSnapshot {
    runId: string;
    state: RunState;
    revision: number;
    cancelRequested: boolean;
    launchId?: string;
    fencingToken: number;
    barrier: CompletionBarrier;
    reason?: string;
}
export type RunEvent = {
    type: 'cancel';
} | {
    type: 'dispatch';
    launchId: string;
    fencingToken: number;
} | {
    type: 'started';
} | {
    type: 'barrier';
    barrier: CompletionBarrier;
} | {
    type: 'finish';
    exitProven?: boolean;
} | {
    type: 'fail';
    reason: string;
} | {
    type: 'unknown';
    reason: string;
} | {
    type: 'retry';
    reason: string;
} | {
    type: 'cancel-settled';
};
export declare class RunError extends Error {
    readonly code: string;
    constructor(code: string, message?: string);
}
/** Validate a snapshot loaded from storage before it is allowed to drive transitions. */
export declare function validateSnapshot(snapshot: RunSnapshot): void;
/** Pure transition: callers persist the returned snapshot with a matching CAS revision. */
export declare function transition(current: RunSnapshot, event: RunEvent): RunSnapshot;
export declare class RunLedger {
    readonly runId: string;
    private snapshotValue;
    constructor(runId: string, initial?: RunSnapshot);
    static fromSnapshot(snapshot: RunSnapshot): RunLedger;
    snapshot(): RunSnapshot;
    /** Every accepted event advances revision; stale writers never overwrite newer facts. */
    apply(event: RunEvent, expectedRevision: number): RunSnapshot;
}
