export type CellValue = string | number | null;
export type Aggregate = 'SUM' | 'AVG' | 'COUNT' | 'MIN' | 'MAX';
export type ColumnType = 'number' | 'text' | 'date';
export interface DatasetColumn {
    key: string;
    label: string;
    type: ColumnType;
    /** 语义提示；校验不使用，渲染也不依赖。 */
    role?: 'category' | 'value' | 'series' | 'detail';
}
export interface Dataset {
    id: string;
    name: string;
    columns: DatasetColumn[];
    rows: CellValue[][];
}
export interface ValueSlot {
    column: string;
    aggregate?: Aggregate;
    label?: string;
}
export interface SpecSlots {
    category?: string;
    values?: ValueSlot[];
    series?: string;
    x?: string;
    y?: string;
    size?: string;
    source?: string;
    target?: string;
    detail?: string[];
}
export type ChartMode = 'data' | 'baked';
export interface ChartStyle {
    palette?: string[];
    itemColors?: string[];
    seriesColors?: string[];
    stackAll?: boolean;
    seriesDash?: number[];
    valueLabels?: boolean;
    endLabels?: boolean;
    hideLabels?: boolean;
    legendWithValue?: boolean;
    centerText?: string;
    centerSubText?: string;
    centerTop?: string;
    seriesBarWidth?: number | string;
    yAxisInverse?: boolean;
    legend?: boolean;
    legendPosition?: 'top' | 'bottom' | 'left' | 'right';
    minHeight?: number | string;
}
export interface ChartSpec {
    id: string;
    title: string;
    mode: ChartMode;
    type: string;
    preset?: string;
    datasetId?: string;
    slots?: SpecSlots;
    option?: Record<string, unknown>;
    style?: ChartStyle;
    note?: string;
}
export interface DividerStyle {
    titleColor?: string;
    titleSize?: number;
    subTitle?: string;
    subTitleColor?: string;
    subTitleSize?: number;
    showLine?: boolean;
    align?: 'left' | 'center' | 'right';
}
export interface ChartItem {
    kind: 'chart';
    i: string;
    specId: string;
    x: number;
    y: number;
    w: number;
    h: number;
}
export interface DividerItem {
    kind: 'divider';
    i: string;
    x: number;
    y: number;
    w: number;
    h: number;
    title: string;
    style?: DividerStyle;
}
export type LayoutItem = ChartItem | DividerItem;
export interface Layout {
    pageId: string;
    title?: string;
    columns: 24;
    rowHeight: 36;
    items: LayoutItem[];
}
export interface Bundle {
    datasets: Dataset[];
    specs: ChartSpec[];
    layout: Layout;
}
/** Key-sorted JSON: identical content always yields the same digest. */
export declare function stableStringify(value: unknown): string;
export declare function digestOf(value: unknown): string;
export declare function validateDataset(dataset: Dataset): Dataset;
export declare function datasetOf(bundle: Bundle, datasetId: string): Dataset;
export declare function columnOf(dataset: Dataset, key: string): DatasetColumn;
/** 聚合名大小写不敏感；未声明默认 SUM。 */
export declare function normalizeAggregate(value: unknown): Aggregate;
export declare function validateSpec(spec: ChartSpec, datasets: Dataset[]): ChartSpec;
export declare function itemRect(item: LayoutItem): {
    x: number;
    y: number;
    w: number;
    h: number;
};
export declare function rectsOverlap(a: LayoutItem, b: LayoutItem): boolean;
export interface LayoutIssue {
    code: string;
    i: string;
    detail?: string;
}
/** CSS 颜色白名单：#rgb/#rgba 十六进制或 rgb()/rgba() 数字分量，杜绝属性注入。 */
export declare function isCssColor(value: unknown): boolean;
/** 字号白名单：有限数字且在合理范围内。 */
export declare function isCssFontSize(value: unknown): boolean;
/** R-01 修复：divider.style 全字段白名单校验，违规值整单拒绝（fail-closed）。 */
export declare function dividerStyleIssues(style: DividerStyle, i: string): LayoutIssue[];
/** Layout validation collects every issue instead of failing on the first one. */
export declare function validateLayout(layout: Layout, specs: ChartSpec[]): LayoutIssue[];
export declare function validateBundle(bundle: Bundle): Bundle;
/** Only dependencies actually consumed by this page belong in its snapshot.
 * Baked specs consume embedded options, not session datasets.
 * P02 fix: dataset references are collected transitively — a spec's option/style may embed
 * further dataset references (e.g. overlay/reference series), so the closure is recursive. */
export declare function pageBundle(bundle: Bundle): Bundle;
/** Deterministic render order: rows top-down, then left-right, then key. */
export declare function orderedItems(layout: Layout): LayoutItem[];
export declare function pageDigest(bundle: Bundle): string;
