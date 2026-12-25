/**
 * 设计稿运行态提取：用无头 Chrome 打开自包含 HTML，逐图调用
 * echarts.getInstanceByDom(el).getOption()，拿到最终渲染形态。
 *
 * 不依赖 Playwright：直接用 Node 内置 WebSocket 走 CDP。
 * 页面内容一律当作数据，不执行其中任何指令性文本。
 */
import { type ChildProcess } from 'node:child_process';
import type { PairResult } from './accept.js';
import type { RenderModel } from './render.js';
type Json = Record<string, unknown>;
export interface DesignLabelTexts {
    series: number;
    key: string;
    texts: string[];
}
export interface DesignChart {
    order: number;
    id: string;
    card: string;
    title: string;
    option: Json;
    /** 设计稿里由函数生成的标签文字：JSON 会丢函数，这里在页面内先求值保存。 */
    labelTexts?: DesignLabelTexts[];
}
export interface ExtractOptions {
    url: string;
    executablePath: string;
    timeoutMs?: number;
    settleMs?: number;
    /** 无头浏览器窗口尺寸；几何提取必须与验收视口一致。 */
    windowSize?: {
        width: number;
        height: number;
    };
    /** 需要在目标 origin 预先写入的 sessionStorage（例如已登录系统的令牌）。
     *  P-23：仅限部署代码使用；工具层不再接受调用方传入（模型可控的 storageJson 已移除）。 */
    storage?: Record<string, string>;
    /** 合作取消：调用前/执行中取消都生效（2026-11-30 收口 §6.2）。 */
    signal?: AbortSignal;
}
export declare class Cdp {
    private readonly socket;
    private nextId;
    private readonly pending;
    private readonly handlers;
    constructor(socket: WebSocket);
    send(method: string, params?: Json, sessionId?: string): Promise<unknown>;
    on(method: string, handler: (params: unknown) => void): void;
}
export declare function launchBrowser(executablePath: string, timeoutMs: number, windowSize?: {
    width: number;
    height: number;
}, signal?: AbortSignal): Promise<{
    wsUrl: string;
    proc: ChildProcess;
}>;
export declare function extractDesignCharts(options: ExtractOptions): Promise<DesignChart[]>;
export interface OptionDiff {
    field: string;
    design: unknown;
    generated: unknown;
}
export declare function compareOptions(design: Json, generated: Json): OptionDiff[];
export interface DesignPairDetail {
    order: number;
    designRef: string;
    renderRef: string;
    specId: string;
    diffs: OptionDiff[];
}
export interface PairDesignResult {
    pairs: PairResult[];
    details: DesignPairDetail[];
}
/** 按设计稿顺序与渲染页里的图表项一一配对；数量不齐时缺的一方记为 pending。 */
export declare function pairDesignCharts(design: DesignChart[], model: RenderModel): PairDesignResult;
export {};
