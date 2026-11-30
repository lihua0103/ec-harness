import { type ExtractOptions } from './design.js';
type Json = Record<string, any>;
export interface DesignNoteBlock {
    cls: string;
    text: string;
    position: 'above' | 'below' | 'overlap';
    rect: {
        x: number;
        y: number;
        w: number;
        h: number;
    };
    fontSize: string;
    fontWeight: string;
    color: string;
    lineHeight: string;
}
export interface DesignCardNotes {
    card: string;
    cardRect: {
        x: number;
        y: number;
        w: number;
        h: number;
    };
    chartRect: {
        x: number;
        y: number;
        w: number;
        h: number;
    };
    blocks: DesignNoteBlock[];
}
export declare function extractDesignNotes(options: ExtractOptions): Promise<DesignCardNotes[]>;
/**
 * 把说明文字写入图表 option：调整栅格留白并追加 graphic 文本。
 * 返回新的 option（不修改入参）。
 */
export declare function applyDesignNotes(option: Json, notes: DesignCardNotes, canvasWidth: number): Json;
export {};
