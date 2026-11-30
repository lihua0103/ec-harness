import { type Bundle, type DividerStyle, type LayoutItem } from './spec.js';
type Json = Record<string, unknown>;
export interface RenderItem {
    i: string;
    kind: 'chart' | 'table' | 'cards' | 'divider';
    specId?: string;
    title: string;
    x: number;
    y: number;
    w: number;
    h: number;
    points: number;
    option?: Json;
    style?: DividerStyle;
}
export interface RenderModel {
    pageId: string;
    title: string;
    columns: 24;
    rowHeight: 36;
    heightPx: number;
    items: RenderItem[];
    digest: string;
}
export declare function buildItem(bundle: Bundle, item: LayoutItem): RenderItem;
export declare function buildModel(bundle: Bundle): RenderModel;
export declare function escapeHtml(value: unknown): string;
export interface RenderOptions {
    /** 固定版本的 ECharts 地址；与 echartsScript 二选一。 */
    echartsUrl?: string;
    /** 内联 ECharts 源码，生成完全离线可用的页面。 */
    echartsScript?: string;
}
export declare function renderHtml(model: RenderModel, options?: RenderOptions): string;
export declare function datasetColumnLabel(bundle: Bundle, datasetId: string, key: string): string;
export {};
