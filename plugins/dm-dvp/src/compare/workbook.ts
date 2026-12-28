/** 工作簿读写与表头探测：最小 ZIP/XLSX 读写（无第三方依赖）+ 说明行/双语表头处理。 */
import { inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { resolveSheetPage } from './normalize.js';
import type { SheetGrid } from './types.js';

// 解压与稀疏放大护栏：单条目/累计解压输出封顶；行列按 Excel 硬上限（1048576×16384）封顶。
const MAX_DECOMPRESSED_ENTRY_BYTES = 128 * 1024 * 1024;
const MAX_DECOMPRESSED_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_XLSX_ROWS = 1048576;
const MAX_XLSX_COLS = 16384;

function readZipEntries(bytes: Buffer): Map<string, Buffer> {
  const eocdSig = 0x06054b50;
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i > bytes.length - 66_000; i--) {
    if (bytes.readUInt32LE(i) === eocdSig) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('XLSX_BAD_ZIP:no-eocd');
  const count = bytes.readUInt16LE(eocd + 10);
  let ptr = bytes.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  let totalDecompressed = 0;
  for (let n = 0; n < count; n++) {
    if (ptr + 46 > bytes.length) throw new Error('XLSX_BAD_ZIP:central-dir');
    if (bytes.readUInt32LE(ptr) !== 0x02014b50) throw new Error('XLSX_BAD_ZIP:central-dir');
    const method = bytes.readUInt16LE(ptr + 10);
    const compressedSize = bytes.readUInt32LE(ptr + 20);
    const nameLen = bytes.readUInt16LE(ptr + 28);
    const extraLen = bytes.readUInt16LE(ptr + 30);
    const commentLen = bytes.readUInt16LE(ptr + 32);
    const localOffset = bytes.readUInt32LE(ptr + 42);
    const name = bytes.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    // 本地头与数据区偏移越界检查：谎报偏移/长度不得把读取指针带出文件缓冲。
    if (localOffset + 30 > bytes.length) throw new Error('XLSX_BAD_ZIP:local-offset');
    const localNameLen = bytes.readUInt16LE(localOffset + 26);
    const localExtraLen = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > bytes.length) throw new Error('XLSX_BAD_ZIP:data-out-of-range');
    const raw = bytes.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(raw);
    } else {
      try {
        data = inflateRawSync(raw, { maxOutputLength: MAX_DECOMPRESSED_ENTRY_BYTES });
      } catch (error) {
        throw new Error(`XLSX_BAD_ZIP:inflate:${(error as NodeJS.ErrnoException).code ?? 'FAILED'}`);
      }
    }
    totalDecompressed += data.length;
    if (totalDecompressed > MAX_DECOMPRESSED_TOTAL_BYTES) throw new Error('XLSX_BAD_ZIP:decompressed-too-large');
    entries.set(name, data);
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

function xmlText(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) out.push(decodeXmlEntities(m[1] ?? ''));
  return out;
}

function colIndex(ref: string | undefined): number {
  const m = /^([A-Za-z]+)\d+$/.exec(ref || '');
  if (!m) return -1;
  let idx = 0;
  for (const ch of (m[1] ?? '').toUpperCase()) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return idx - 1;
}

/** 读 xlsx → Map<sheetName, string[][]>（行号→列值数组；空单元占位 ''）。 */
export function readWorkbookGrids(bytes: Buffer): Map<string, SheetGrid> {
  const zip = readZipEntries(bytes);
  const shared = zip.get('xl/sharedStrings.xml');
  const sharedStrings = shared ? xmlText(shared.toString('utf8'), 't') : [];
  const workbook = zip.get('xl/workbook.xml')?.toString('utf8') ?? '';
  const rels = zip.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const relById = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /Id="([^"]+)"/.exec(m[0])?.[1];
    const target = /Target="([^"]+)"/.exec(m[0])?.[1];
    if (id && target) relById.set(id, target.replace(/^\/?xl\//, '').replace(/^\//, ''));
  }
  const grids = new Map<string, SheetGrid>();
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = /name="([^"]+)"/.exec(m[0])?.[1];
    const rid = /r:id="([^"]+)"/.exec(m[0])?.[1];
    if (!name || !rid) continue;
    const target = relById.get(rid);
    const sheetXml = target ? zip.get(`xl/${target}`)?.toString('utf8') : undefined;
    if (!sheetXml) continue;
    const grid: SheetGrid = [];
    for (const rowM of sheetXml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const rowRef = /\br="(\d+)"/.exec(rowM[1] ?? '')?.[1];
      if (!rowRef) continue;
      const rowIdx = parseInt(rowRef, 10) - 1;
      // 行号越 Excel 上限的引用视为坏文件，显式拒绝（不静默丢行、不放大稀疏数组）。
      if (rowIdx < 0 || rowIdx >= MAX_XLSX_ROWS) throw new Error('XLSX_BAD_ZIP:row-ref-out-of-range');
      const cells: string[] = [];
      for (const cellM of (rowM[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cellM[1] ?? '';
        const ref = /r="([A-Za-z]+\d+)"/.exec(attrs)?.[1];
        const type = /t="([^"]+)"/.exec(attrs)?.[1];
        const col = colIndex(ref);
        if (col < 0) continue;
        // 列号同理封顶，防无界稀疏放大。
        if (col >= MAX_XLSX_COLS) throw new Error('XLSX_BAD_ZIP:col-ref-out-of-range');
        let value = '';
        const body = cellM[2] ?? '';
        if (type === 'inlineStr') {
          value = xmlText(body, 't').join('');
        } else {
          const v = xmlText(body, 'v')[0] ?? '';
          value = type === 's' ? (sharedStrings[parseInt(v, 10)] ?? '') : v;
        }
        cells[col] = value;
      }
      grid[rowIdx] = cells;
    }
    for (let i = 0; i < grid.length; i++) if (!grid[i]) grid[i] = [];
    grids.set(name, grid);
  }
  return grids;
}

let crcTable: Int32Array | undefined;

function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let crc = -1;
  for (const b of buf) crc = (crc >>> 8) ^ (crcTable[(crc ^ b) & 0xff] ?? 0);
  return (crc ^ -1) >>> 0;
}

export interface MinimalSheet {
  name: string;
  rows: unknown[][];
}

/** 最小 xlsx 写出（STORED 不压缩；sheetN.xml + sharedStrings + workbook/rels）。 */
export function writeMinimalXlsx(sheets: MinimalSheet[]): Buffer {
  const DOS_TIME = 0;
  const DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 6;
  const sharedStrings: string[] = [];
  // 属性值里的双引号必须转义（sheet name 属性内出现 `"` 会提前闭合属性）；文本内容里转义无害。
  const esc = (s: string): string => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // sheet 名清洗 + 唯一化：Excel 禁 :\/?*[]、上限 31 字符，且同名（大小写不敏感）会产出无法区分的重复页。
  const usedSheetNames = new Set<string>();
  const uniqueSheetName = (raw: string): string => {
    const base = sanitizeSheetName(raw) || 'Sheet';
    let name = base;
    let n = 2;
    while (usedSheetNames.has(name.toLowerCase())) {
      const suffix = `~${n}`;
      name = `${base.slice(0, 31 - suffix.length)}${suffix}`;
      n++;
    }
    usedSheetNames.add(name.toLowerCase());
    return name;
  };
  const sharedIndex = (s: string): number => {
    const i = sharedStrings.indexOf(s);
    if (i >= 0) return i;
    sharedStrings.push(s);
    return sharedStrings.length - 1;
  };
  const colLetter = (i: number): string => {
    let s = '';
    let n = i + 1;
    while (n > 0) { s = String.fromCharCode(65 + ((n - 1) % 26)) + s; n = Math.floor((n - 1) / 26); }
    return s;
  };
  const sheetFiles = sheets.map((sheet) => {
    const rowsXml = sheet.rows.map((cells, ri) => {
      const cellsXml = cells.map((v, ci) => v === '' || v === undefined ? ''
        : `<c r="${colLetter(ci)}${ri + 1}" t="s"><v>${sharedIndex(String(v))}</v></c>`).join('');
      return `<row r="${ri + 1}">${cellsXml}</row>`;
    }).join('');
    return { name: uniqueSheetName(sheet.name), xml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>` };
  });
  const files = new Map<string, string>();
  files.set('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>${sheetFiles.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
  files.set('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  files.set('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetFiles.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`);
  files.set('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheetFiles.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheetFiles.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`);
  files.set('xl/sharedStrings.xml', `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">${sharedStrings.map((s) => `<si><t>${esc(s)}</t></si>`).join('')}</sst>`);
  sheetFiles.forEach((s, i) => files.set(`xl/worksheets/sheet${i + 1}.xml`, s.xml));
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const data = Buffer.from(content, 'utf8');
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    chunks.push(local, nameBytes, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(DOS_TIME, 12); cd.writeUInt16LE(DOS_DATE, 14);
    cd.writeUInt32LE(crc32(data), 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.size, 8);
  eocd.writeUInt16LE(files.size, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Excel 单元格上限 32767 字符：超长截断并标注（当前数据行应很短，仅防御）。 */
export function cellValue(v: unknown): string {
  const s = v === undefined || v === null ? '' : String(v);
  return s.length > 32000 ? `${s.slice(0, 32000)}…[截断,原长${s.length}字符]` : s;
}

/** Excel 行号 → 完整单元格数组（尾部空洞补 ''；值不截断）。 */
export function rowCells(grid: SheetGrid, rowNo: number): string[] {
  const cells = grid[rowNo - 1] ?? [];
  let max = -1;
  cells.forEach((v, i) => { if (v !== undefined && v !== '') max = i; });
  return Array.from({ length: max + 1 }, (_, i) => String(cells[i] ?? ''));
}

export function gridCols(grid: SheetGrid): number {
  let max = 0;
  for (const row of grid) row.forEach((v, i) => { if (v !== undefined && v !== '') max = Math.max(max, i + 1); });
  return max;
}

// 首行说明文字（如基线/生成 Manual Review 的「Note for Listing Programmer:…」）：真表头在下一行。
const NOTE_ROW_RE = /note\s*for\s*listing/i;
const NOTE_ROW_CN_RE = /^(说明|备注|注)\s*[:：]/;

export function noteRowOffset(grid: SheetGrid): number {
  const first = (grid[0] ?? []).map((v) => String(v ?? '')).find((v) => v.trim() !== '');
  if (!first) return 0;
  return NOTE_ROW_RE.test(first) || NOTE_ROW_CN_RE.test(first.trim()) ? 1 : 0;
}

/** 双语表头取首行规范名；ItemOID/ItemName 归一成 FieldOID/PreText（同义列名）。
 *  多行英文表头（如「Is / Required / (True/False)」「Query / Future / Date / (True/False)」）
 *  必须保留后续 ASCII 行，否则不同列会被截断成同一列名；纯中文翻译行（如「表单名」）仍丢弃。 */
const HEADER_SYNONYMS: Record<string, string> = { itemoid: 'FieldOID', itemname: 'PreText' };

export function headerCellText(raw: unknown): string {
  const lines = String(raw ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return '';
  const keep = [lines[0]!];
  for (const line of lines.slice(1)) {
    if (/[A-Za-z]/.test(line) && !/[一-鿿]/.test(line)) keep.push(line);
  }
  return keep.join(' ');
}

export function firstLineHeader(grid: SheetGrid): SheetGrid {
  if (!grid.length) return grid;
  const header = (grid[0] ?? []).map((v) => {
    const s = headerCellText(v);
    return HEADER_SYNONYMS[s.toLowerCase()] ?? s;
  });
  return [header, ...grid.slice(1)];
}

/** 表头行探测：取前 10 行里「表头特征列名」命中最多且 ≥3 的行；都不像就维持首行。 */
export function headerRowIndex(grid: SheetGrid): number {
  const looksLikeHeader = (h: string): boolean => /unique\s*id/i.test(h) || /add\s*\/\s*delete/i.test(h)
    || /^(logic|condition)\b/i.test(h) || /report\s*description|discrepancy/i.test(h)
    || /^field\s*name$/i.test(h) || /^form\s*name$/i.test(h) || /^visits?\b/i.test(h)
    || /^crf\s*page|^domain$/i.test(h) || /^query\s*targeted/i.test(h) || /^type$/i.test(h);
  let best = 0;
  let bestHits = 0;
  for (let r = 0; r < Math.min(grid.length, 10); r++) {
    const hits = (grid[r] ?? []).map((v) => String(v ?? '').replace(/\s+/g, ' ').trim()).filter(looksLikeHeader).length;
    if (hits > bestHits) { best = r; bestHits = hits; }
  }
  return bestHits >= 3 ? best : 0;
}

/** Other 页输出 sheet 名清洗：Excel 禁止 :\/?*[] 且上限 31 字符。 */
export const sanitizeSheetName = (name: string): string => String(name).replace(/[\\/:?*[\]]/g, '_').slice(0, 31);

const CANONICAL_SHEET_NAMES: Record<string, string> = {
  FieldEditChecks: 'Field Edit Checks',
  EditChecks: 'Edit Checks',
  ManualReview: 'Manual Review',
  Dynamic: 'Dynamic',
};

/** 把 sheet 名换成 pageOfSheet 能识别的标准名并取首行表头，供 buildFieldDictionary 复用。 */
export function canonicalGrids(grids: Map<string, SheetGrid>): Map<string, SheetGrid> {
  const out = new Map<string, SheetGrid>();
  for (const [name, grid] of grids) {
    const page = resolveSheetPage(name);
    if (!page || page.startsWith('Other:')) continue;
    const canon = CANONICAL_SHEET_NAMES[page];
    if (canon && !out.has(canon)) out.set(canon, firstLineHeader(grid));
  }
  return out;
}
