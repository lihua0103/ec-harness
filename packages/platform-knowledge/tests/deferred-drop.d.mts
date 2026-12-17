export declare const DEFERRED_DROP_LIST: string;
export declare function deferDrop(database: string): void;
export declare function testPgUrl(database: string, env?: NodeJS.ProcessEnv): string;
export declare function wrapperPortRange(): [number, number];
export declare function isolatedPgTarget(env?: NodeJS.ProcessEnv): { recipeUrl: string; psqlBin: string; runId: string } | null;
