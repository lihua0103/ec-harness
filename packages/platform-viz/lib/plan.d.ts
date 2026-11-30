import { type Bundle, type ChartSpec } from './spec.js';
export interface PlanSpecResult {
    id: string;
    title: string;
    type: string;
    preset?: string;
    mode: string;
    shape?: string;
    points?: number;
    ok: boolean;
    issues: string[];
}
export interface PlanResult {
    ok: boolean;
    specs: PlanSpecResult[];
    gaps: string[];
}
export declare function planSpecs(bundle: Bundle): PlanResult;
export declare function planOne(spec: ChartSpec, bundle: Bundle): PlanSpecResult;
