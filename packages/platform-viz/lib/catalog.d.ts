export type DataShape = 'category' | 'pie' | 'scatter' | 'heatmap' | 'boxplot' | 'graph' | 'radar' | 'funnel' | 'gauge' | 'table' | 'cards';
export type SlotName = 'category' | 'values' | 'series' | 'x' | 'y' | 'size' | 'source' | 'target';
export interface Preset {
    label: string;
    /** 合并进每个 series 的字段 */
    series?: Record<string, unknown>;
    /** 深合并进 option 的字段（数组替换） */
    option?: Record<string, unknown>;
}
export interface CatalogEntry {
    type: string;
    group: string;
    label: string;
    shape: DataShape;
    /** ECharts series.type；table/cards 不使用 */
    seriesType: string;
    presets?: Record<string, Preset>;
}
export declare const CATALOG: readonly CatalogEntry[];
export declare function catalogOf(type: string): CatalogEntry;
export declare function presetOf(entry: CatalogEntry, preset: string | undefined): Preset | undefined;
/** 该形态必需的槽位；用于 plan/build 的缺口诊断。 */
export declare function requiredSlots(entry: CatalogEntry): SlotName[];
/** 该形态是否消费 ECharts series。 */
export declare function usesSeries(entry: CatalogEntry): boolean;
