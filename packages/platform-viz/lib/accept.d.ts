import { type Bundle } from './spec.js';
export type Verdict = 'match' | 'diff' | 'pending';
export interface PairResult {
    specId: string;
    designRef: string;
    renderRef: string;
    verdict: Verdict;
    knownDiffs: string[];
}
export interface AcceptanceRecord {
    pageId: string;
    level: 'config';
    specDigest: string;
    structure: {
        items: number;
        rendered: number;
        blank: number;
        canvases: number;
        tables: number;
        cards: number;
        dividers: number;
        overlaps: number;
        orphans: number;
        errors: string[];
        blankItems: string[];
    };
    pairs: PairResult[];
    result: 'pass' | 'fail';
    note: string;
}
export declare function acceptPage(bundle: Bundle, pairs?: PairResult[]): AcceptanceRecord;
