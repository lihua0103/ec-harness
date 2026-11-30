export declare class WorkbookError extends Error {
    readonly code: string;
    constructor(code: string);
}
export interface Sheet {
    id: string;
    name: string;
    path: string;
    visibility: 'visible' | 'hidden' | 'veryHidden';
}
export interface Region {
    startRow: number;
    endRow: number;
    startColumn: number;
    endColumn: number;
}
export declare function validateRegion(region: Region): void;
export interface Cell {
    ref: string;
    value: string;
}
export interface AlsSheetCell extends Cell {
    type: string;
    formula?: {
        text: string;
        attributes: Record<string, string>;
    };
}
export interface AlsSheetContent {
    sheet: Sheet;
    cells: AlsSheetCell[];
    mergedRanges: string[];
    hiddenRows: number[];
    hiddenColumns: Array<{
        min: number;
        max: number;
    }>;
    warnings: string[];
}
export declare class Workbook {
    private readonly zip;
    private readonly entries;
    private readonly observe;
    private constructor();
    static open(buffer: Buffer, observe?: (path: string) => void): Promise<Workbook>;
    close(): void;
    private read;
    listSheets(): Promise<Sheet[]>;
    /** Strict single-table output profile. Never used to classify clinical input workbooks. */
    readOutputTable(): Promise<Array<{
        ref: string;
        value: string;
        type: 'character' | 'numeric' | 'logical' | 'blank';
    }>>;
    /** Legacy regional reader retained for existing synthetic fixtures and old approvals. */
    readRegion(sheetId: string, region: Region): Promise<{
        sheet: Sheet;
        cells: Cell[];
    }>;
    /** General whole-sheet reader for any task-selected sheet (no name-based denials in the new flow).
     * Formula expressions are inert text: no cached values, cross-sheet reads or link refresh. */
    readWorksheet(sheetId: string, window?: {
        startRow: number;
        endRow: number;
    }): Promise<AlsSheetContent>;
    /** Caller supplies the selected sheet ID; sheet names never gate content reads. */
    readSheet(sheetId: string): Promise<{
        sheet: Sheet;
        cells: Cell[];
    }>;
}
