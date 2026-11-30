/** Domain error with a stable code; messages never carry raw cell values. */
export declare class VizError extends Error {
    readonly code: string;
    constructor(code: string, detail?: string);
}
export declare function fail(code: string, detail?: string): never;
