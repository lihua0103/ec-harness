/**
 * 样式键适配：全部是显式契约，未声明时零差异。
 * 函数型 formatter 不能进 JSON，因此用 {__fn:name} 标记，由渲染壳还原。
 */
import type { ChartStyle } from './spec.js';
export declare const DEFAULT_PALETTE: string[];
type Json = Record<string, unknown>;
export interface StyleContext {
    shape: string;
    horizontal?: boolean;
}
/** Mutates `option` in place; safe to call on both data-driven and baked options. */
export declare function applyStyle(option: Json, style: ChartStyle | undefined, context: StyleContext): void;
export {};
