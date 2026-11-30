/**
 * 最小 xlsx 写入：stored zip + inlineStr/数值单元格。
 * 只用于把数据集交给外部系统建表，不承担样式与公式。
 */
export type SheetCell = string | number | null;
export declare function buildXlsx(rows: SheetCell[][], sheetName?: string): Buffer;
