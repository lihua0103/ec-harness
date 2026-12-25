import { type AlsSheetCell } from '@ec-clinical/platform-workbook';
import type { ColumnType, Dataset } from './spec.js';
export interface GridOptions {
    id: string;
    name: string;
    /** 原始文本网格；headerRowIndex 指向表头行。 */
    rows: string[][];
    headerRowIndex?: number;
    /** 按列 key 或表头文字覆盖推断类型。 */
    columnTypes?: Record<string, ColumnType>;
    maxRows?: number;
}
export declare function datasetFromGrid(options: GridOptions): Dataset;
export interface ImportOptions {
    path: string;
    datasetId: string;
    name?: string;
    sheetId?: string;
    headerRow?: number;
    columnTypes?: Record<string, ColumnType>;
    maxRows?: number;
}
interface CellGrid {
    rows: string[][];
    firstRow: number;
    formulaCells: number;
}
export declare function gridFromCells(cells: AlsSheetCell[]): CellGrid;
export declare function importWorkbookSheet(options: ImportOptions): Promise<{
    dataset: Dataset;
    sheet: {
        id: string;
        name: string;
    };
    warnings: string[];
}>;
export {};
