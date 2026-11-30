import type { DesignChart, DesignLabelTexts } from './design.js';
import type { ChartSpec, Layout } from './spec.js';
type Json = Record<string, unknown>;
/** 把函数标签的可求值结果落成静态文本：纯数字用 {c}，文字用 data.name + '{b}'，不可靠则跳过。 */
export declare function applyDesignLabels(option: Json, labelTexts: DesignLabelTexts[] | undefined): Json;
export interface CompiledDesign {
    specs: ChartSpec[];
    layout: Layout;
    skipped: Array<{
        card: string;
        reason: string;
    }>;
}
export declare function compileDesignCharts(charts: DesignChart[], pageId: string): CompiledDesign;
export {};
