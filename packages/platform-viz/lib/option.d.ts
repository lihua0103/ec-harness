import { type Aggregate, type Bundle, type CellValue, type ChartSpec } from './spec.js';
type Json = Record<string, unknown>;
export interface BuildResult {
    kind: 'chart' | 'table' | 'cards';
    shape: string;
    option: Json;
    seriesCount: number;
    /** 非空数据点数（表格行数 / 卡片数）；0 即"会渲染成空白"。 */
    points: number;
}
export declare function aggregateCells(cells: CellValue[], aggregate: Aggregate): number | null;
export declare function buildOption(bundle: Bundle, spec: ChartSpec): BuildResult;
export {};
