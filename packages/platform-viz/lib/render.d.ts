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
    /** 显式外部 ECharts 地址（调用方自担供应链/出境责任）；给出时不使用本地内联。 */
    echartsUrl?: string;
    /** 内联 ECharts 源码，生成完全离线可用的页面。 */
    echartsScript?: string;
}
/** 随包分发的固定版本 ECharts（Apache-2.0，见 assets/ECHARTS-LICENSE.txt）。
 *  REG-03/ECharts 去 CDN：默认只用本地内联源码，生成的页面不发任何 CDN 出站请求。 */
export declare const ECHARTS_VERSION = "5.5.1";
export declare function localEchartsScript(): string;
export declare function renderHtml(model: RenderModel, options?: RenderOptions): string;
export declare function datasetColumnLabel(bundle: Bundle, datasetId: string, key: string): string;
export {};
