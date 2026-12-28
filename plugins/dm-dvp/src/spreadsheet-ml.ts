/** 任意可读工作簿适配：OOXML .xlsx/.xlsm + SpreadsheetML 2003（.xls 文本 XML）。
 *  真实 ALS 导出常见 SpreadsheetML 2003（Excel 2003 XML，虽然扩展名为 .xls），
 *  旧二进制 BIFF .xls 仍无法解析并如实报错（需另存为 .xlsx）。 */
import { Workbook, type AlsSheetCell, type AlsSheetContent, type Sheet } from '@ec-clinical/platform-workbook';
import { DvpError } from './errors.js';

export function isSpreadsheetMlBuffer(buffer: Buffer): boolean {
  const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('utf8').replace(/^﻿/, '').trimStart();
  if (!head.startsWith('<')) return false;
  return /<Workbook\b/i.test(head) || /<\?mso-application[^>]*Excel\.Sheet/i.test(head);
}

function decodeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (entity, body: string) => {
    if (body === 'amp') return '&';
    if (body === 'lt') return '<';
    if (body === 'gt') return '>';
    if (body === 'quot') return '"';
    if (body === 'apos') return "'";
    const hex = body.startsWith('#x');
    const cp = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    return Number.isSafeInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  });
}

function attr(attrs: string, name: string): string | undefined {
  const match = new RegExp(`(?:ss:|x:|[A-Za-z0-9]+:)?${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs);
  return match ? decodeXml(match[1]) : undefined;
}

function colRef(index0: number): string {
  let n = index0 + 1;
  let out = '';
  while (n > 0) { const rem = (n - 1) % 26; out = String.fromCharCode(65 + rem) + out; n = Math.floor((n - 1) / 26); }
  return out;
}

interface ParsedSheet {
  sheet: Sheet;
  rows: Map<number, AlsSheetCell[]>;
  mergedRanges: string[];
  hiddenRows: number[];
  maxRow: number;
}

function parseSpreadsheetMl(buffer: Buffer): ParsedSheet[] {
  const text = buffer.toString('utf8');
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new DvpError('ALS_XML_INVALID', 'SpreadsheetML 包含 DOCTYPE/ENTITY，拒绝解析');
  if (!/<Workbook\b/i.test(text)) throw new DvpError('ALS_XML_INVALID', '缺少 Workbook 根元素');
  const sheets: ParsedSheet[] = [];
  const wsRe = /<(?:ss:)?Worksheet\b([^>]*)>([\s\S]*?)<\/(?:ss:)?Worksheet>/gi;
  let wsIndex = 0;
  for (const wsMatch of text.matchAll(wsRe)) {
    const attrs = wsMatch[1];
    const name = attr(attrs, 'Name') ?? `Sheet${wsIndex + 1}`;
    const visRaw = (attr(attrs, 'Visibility') ?? '').toLowerCase();
    const visibility: Sheet['visibility'] = visRaw.includes('veryhidden') ? 'veryHidden' : visRaw.includes('hidden') ? 'hidden' : 'visible';
    const body = wsMatch[2];
    const rows = new Map<number, AlsSheetCell[]>();
    const mergedRanges: string[] = [];
    const hiddenRows: number[] = [];
    let previousRow = 0;
    let maxRow = 0;
    const rowRe = /<(?:ss:)?Row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:ss:)?Row>)/gi;
    for (const rowMatch of body.matchAll(rowRe)) {
      const rowAttrs = rowMatch[1];
      const declaredRow = attr(rowAttrs, 'Index');
      const rowNum = declaredRow !== undefined ? Number(declaredRow) : previousRow + 1;
      if (!Number.isSafeInteger(rowNum) || rowNum < 1 || rowNum <= previousRow) throw new DvpError('ALS_XML_INVALID', 'Row Index 非法');
      previousRow = rowNum;
      maxRow = Math.max(maxRow, rowNum);
      const hiddenAttr = (attr(rowAttrs, 'Hidden') ?? '').toLowerCase();
      if (hiddenAttr === '1' || hiddenAttr === 'true') hiddenRows.push(rowNum);
      const rowBody = rowMatch[2] ?? '';
      const cells: AlsSheetCell[] = [];
      let previousCell = 0;
      const cellRe = /<(?:ss:)?Cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:ss:)?Cell>)/gi;
      for (const cellMatch of rowBody.matchAll(cellRe)) {
        const cellAttrs = cellMatch[1];
        const declared = attr(cellAttrs, 'Index');
        const col = declared !== undefined ? Number(declared) : previousCell + 1;
        if (!Number.isSafeInteger(col) || col < 1 || col > 16384 || col <= previousCell) throw new DvpError('ALS_XML_INVALID', 'Cell Index 非法');
        previousCell = col;
        const inner = cellMatch[2] ?? '';
        const dataMatch = /<(?:ss:)?Data\b([^>]*)>([\s\S]*?)<\/(?:ss:)?Data>/i.exec(inner);
        const raw = dataMatch ? decodeXml(dataMatch[2]) : '';
        const type = dataMatch ? (attr(dataMatch[1], 'Type') ?? 'String') : 'String';
        cells.push({ ref: `${colRef(col - 1)}${rowNum}`, value: raw, type });
        const mergeAcross = Number(attr(cellAttrs, 'MergeAcross') ?? 0);
        if (Number.isSafeInteger(mergeAcross) && mergeAcross > 0) {
          mergedRanges.push(`${colRef(col - 1)}${rowNum}:${colRef(col - 1 + Math.min(mergeAcross, 16383))}${rowNum}`);
        }
      }
      if (cells.length > 0) rows.set(rowNum, cells);
    }
    sheets.push({
      sheet: { id: `sheet-${wsIndex + 1}`, name, path: `spreadsheetml/${wsIndex + 1}/${name}`, visibility },
      rows, mergedRanges, hiddenRows, maxRow,
    });
    wsIndex += 1;
  }
  if (sheets.length === 0) throw new DvpError('ALS_XML_INVALID', '未找到任何 Worksheet');
  return sheets;
}

export class SpreadsheetMlWorkbook {
  private closed = false;
  constructor(private readonly sheets: ParsedSheet[]) {}
  async listSheets(): Promise<Sheet[]> {
    return this.sheets.map((entry) => entry.sheet);
  }
  async readWorksheet(sheetId: string, window?: { startRow: number; endRow: number }): Promise<AlsSheetContent> {
    const found = this.sheets.find((entry) => entry.sheet.id === sheetId);
    if (!found) throw new DvpError('UNKNOWN_SHEET', `sheetId ${sheetId} 不存在`);
    const start = window?.startRow ?? 1;
    const end = window?.endRow ?? Math.max(found.maxRow, 1);
    const cells: AlsSheetCell[] = [];
    for (const [rowNum, rowCells] of [...found.rows.entries()].sort((a, b) => a[0] - b[0])) {
      if (rowNum < start || rowNum > end) continue;
      cells.push(...rowCells);
    }
    return {
      sheet: found.sheet, cells, mergedRanges: [...found.mergedRanges],
      hiddenRows: found.hiddenRows.filter((n) => n >= start && n <= end), hiddenColumns: [], warnings: [],
    };
  }
  close(): void { this.closed = true; void this.closed; }
}

export async function openAnyWorkbook(buffer: Buffer): Promise<Pick<Workbook, 'listSheets' | 'readWorksheet' | 'close'>> {
  if (isSpreadsheetMlBuffer(buffer)) return new SpreadsheetMlWorkbook(parseSpreadsheetMl(buffer));
  return Workbook.open(buffer);
}
