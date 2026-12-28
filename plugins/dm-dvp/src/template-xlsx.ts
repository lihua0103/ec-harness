/** 母本移植（0.3.14）：把生成页的数据行落进公司实物 DVP 母本工作簿。
 *
 *  与 serializeXlsx（自造骨架、样式全丢）不同：移植以母本字节为底——页序/页名/可见性（含 Manual Review
 *  隐藏态）/列宽/冻结窗格/合并区/打印设置/styles.xml/sharedStrings 全部逐字节保留，只替换被映射页
 *  <sheetData> 内表头之后的数据行。数据行克隆母本骨架行（行高与逐列 s= 样式 id 原样沿用，只换值）；
 *  空值列保留样式单元格（保边框/填充，不塌列）。
 *
 *  列对齐按表头语义归一（去空白/标点后相等或互为前缀），不按位置照搬；调用方经 templateMapping.map
 *  显式给「生成列下标 → 模板列下标」可覆盖自动对齐。治理页（Cover/Approval Form）不在默认映射内：
 *  母本治理内容逐字节保留，生成簿对应页不落位并如实回报（UNMAPPED_GENERATED_SHEET 由写簿层根据
 *  receipts 汇报）。Version History 是文档控制历史页：母本已有历史行逐行保留，本次运行行追加其后
 *  （保留模板文档的修订沿革，不把模板作者/日期历史清空）；其余数据页按本次生成行替换母本旧规则行。
 *
 *  数据边界：本模块只做盘上字节手术与样式元数据读取；回执只含行/列计数与页名，绝不回显单元格内容。
 *  固定 zip mtime：同输入产出字节一致（sha256 可复现）。 */
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import { inflateRawSync } from 'node:zlib';
import type { XlsxSheet } from './xlsx-out.js';

export interface TemplateSheetMapping {
  /** 母本页名（逐字）。 */
  templateSheet: string;
  /** 生成簿页名（逐字）。 */
  generatedSheet: string;
  /** 显式列映射：键=生成簿列下标（0 基，字符串），值=母本列下标（0 基）。省略时按表头语义自动对齐。 */
  map?: Record<string, number>;
  /** 母本表头行数（1 基）：表头之上的说明行与表头行本身逐字节保留；生成侧表头行仍按语义探测。 */
  headerRows?: number;
  /** 落位列数上限。缺省取母本表头列数与映射到的最大列的较大值。 */
  maxCols?: number;
  /** 可选页：母本缺该页时只回报 TEMPLATE_SHEET_MISSING，不算映射失败、不阻断写盘
   *  （如 Version History 并非每份母本都有）。数据页默认必需。 */
  optional?: boolean;
  /** 保留母本该页表头之后已有数据行（文档控制历史类页，如 Version History），本次生成行追加在后。
   *  省略时：Version History 类页缺省保留（显式 false 关闭，回到旧行替换口径）；其他页缺省不保留。 */
  preserveTemplateRows?: boolean;
}

export type TransplantStatus =
  | 'TRANSPLANTED'
  | 'TEMPLATE_SHEET_MISSING'
  | 'GENERATED_SHEET_MISSING'
  | 'HEADER_ROW_UNRESOLVED'
  | 'COLUMN_ROLE_CONFLICT';

export interface TransplantReceipt {
  templateSheet: string;
  generatedSheet: string;
  status: TransplantStatus;
  /** 落位的数据行数（表头之后）。preserveTemplateRows 页为本次追加的生成行数。 */
  dataRows?: number;
  /** preserveTemplateRows 页：保留的母本历史行数（未保留/不适用时省略）。 */
  preservedRows?: number;
  /** 落位列数。 */
  columns?: number;
  /** 语义映射到的生成列数。 */
  mappedColumns?: number;
  /** 自动对齐后没有落位的生成列（表头原文），供调用方核对。 */
  unmappedGeneratedColumns?: string[];
  /** 母本侧没有得到值的列下标（0 基）。 */
  unfilledTemplateColumns?: number[];
  /** 母本表头行号（1 基）。 */
  headerRow?: number;
  /** 映射失败时从输出剔除的母本旧数据行数（D6；0 表示母本该页本无数据行）。 */
  dataRowsCleared?: number;
  /** P0-P3：旧数据行剔除失败（定位不到 sheetData），旧行保留——调用方必须进 templateIssues，无静默路径。 */
  dataRowsClearFailed?: boolean;
  /** R8：显式/自动列映射把生成列与母本列按义务角色错配（如 IsLog→Is Required、Is Required→Query Future Date），
   *  调用方必须阻断写盘（R7 FEC H/I/J 错位与 QNC 未落盘教训）。 */
  columnConflicts?: string[];
}

/** 义务/业务列的角色：生成侧与母本侧表头都要能归一到同一角色，才允许映射到同一列。
 *  换行/大小写/括号差异由正则吸收；Field Name 仅作 Manual Review 的 relatedFields 同义列。 */
export type ObligationColumnRole =
  | 'is-required'
  | 'query-future-date'
  | 'query-non-conformance'
  | 'query-targeted-field'
  | 'discrepancy-text'
  | 'visits-applied';

export function obligationColumnRole(header: string): ObligationColumnRole | null {
  const text = String(header ?? '');
  if (/query\s*non[-\s]?conformance|query\s*nok\b/i.test(text)
    || /^query\s+(?![\s\S]*(?:future|required))[\s\S]*\(\s*true\s*\/\s*false\s*\)/i.test(text.trim())) return 'query-non-conformance';
  if (/is\s*required/i.test(text)) return 'is-required';
  if (/query\s*future\s*date/i.test(text)) return 'query-future-date';
  if (/query\s*targeted\s*field|^\s*field\s*name\s*$/i.test(text)) return 'query-targeted-field';
  if (/discrepancy\s*text/i.test(text)) return 'discrepancy-text';
  if (/visit.*applied/i.test(text)) return 'visits-applied';
  return null;
}

export interface TransplantResult {
  buffer: Buffer;
  receipts: TransplantReceipt[];
  /** P0-P3：映射清单外的母本自带数据页（治理页除外，含 <row> 即算）。显式列出，不静默保留。 */
  templateSideDataSheets: string[];
}

/** 治理页：母本逐字节保留、生成侧不落位属设计意图（架构 D-GAP3）。移植侧映射外母本页的分类也用它，
 *  两处共用同一集合，避免"治理页"口径分裂。Version History 不在 GOVERNANCE_SHEETS 内（它经默认映射
 *  preserveTemplateRows 逐行保留母本历史并追加本次运行行，不是逐字节原样保留页）。 */
export const GOVERNANCE_SHEETS = new Set(['Cover', 'DVP Approval Form']);

/** 文档控制历史类页（按页名语义识别，跨项目通用）：母本已有历史行缺省保留、本次运行行追加其后。 */
export function isHistorySheetName(name: unknown): boolean {
  const normalized = String(name ?? '').replace(/\s+/g, ' ').trim();
  return /^version\s*history$/i.test(normalized) || /^版本历史$/.test(normalized);
}

const preservesTemplateRows = (spec: TemplateSheetMapping): boolean =>
  spec.preserveTemplateRows ?? (isHistorySheetName(spec.templateSheet) || isHistorySheetName(spec.generatedSheet));

export class TransplantError extends Error {
  constructor(readonly code: string) { super(code); }
}

const decode = (s: string): string => s
  .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const encode = (s: string): string => s
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
  // XML 解析器会把字面 CR 规范化为 LF，逐字节保真必须把 \r 编码为字符引用。
  .replaceAll('\r', '&#xD;');

function colLetter(index0: number): string {
  let n = index0 + 1;
  let out = '';
  while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = Math.floor((n - 1) / 26); }
  return out;
}
function colIndexOf(ref: string): number {
  const letters = ref.replace(/\d+/g, '');
  let index = 0;
  for (const ch of letters) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

/** 表头语义归一：小写并去掉全部非字母数字汉字字符（空白、括号、斜杠、换行、尾随空格都不参与比较）。 */
const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');

/** 表头语义匹配（写簿层保真终局化复用）：与移植列对齐同一套规则，保证"落没落位"的判定
 *  与移植本身用的是同一个语义口径，不会出现移植说没落、保真说落了的分裂。 */
export function headerSemanticallyMatches(a: string, b: string): boolean {
  return headerMatch(a, b);
}

interface TCell { col: number; style: string | null; text: string; }
interface TRow { num: number; attrs: string; raw: string; end: number; cells: Map<number, TCell>; }

const ROW_RE = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
const CELL_RE = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
const T_RE = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
const V_RE = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/;

function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? m[1] : null;
}

/** 提取 <sheetData> 内全部行：保留原始行字节（raw/end 供表头逐字节回写）；单元格值解码为纯文本
 *  （t="s" 引共享串、inlineStr 拼接全部 <t>、其余取 <v>）。 */
function extractRows(inner: string, shared: readonly string[]): TRow[] {
  const rows: TRow[] = [];
  for (const m of inner.matchAll(ROW_RE)) {
    const attrs = m[1] ?? '';
    const body = m[2] ?? '';
    const ref = attr(attrs, 'r');
    if (ref === null) continue;
    const cells = new Map<number, TCell>();
    for (const cm of body.matchAll(CELL_RE)) {
      const cAttrs = cm[1] ?? '';
      const cInner = cm[2] ?? '';
      const cRef = attr(cAttrs, 'r');
      if (cRef === null) continue;
      const col = colIndexOf(cRef);
      if (col < 0) continue;
      const type = attr(cAttrs, 't');
      let text = '';
      if (type === 'inlineStr') {
        for (const tm of cInner.matchAll(T_RE)) text += tm[1];
        text = decode(text);
      } else if (type === 's') {
        const v = V_RE.exec(cInner)?.[1];
        text = v !== undefined ? shared[Number(decode(v))] ?? '' : '';
      } else {
        const v = V_RE.exec(cInner)?.[1];
        text = v !== undefined ? decode(v) : '';
      }
      cells.set(col, { col, style: attr(cAttrs, 's'), text });
    }
    rows.push({
      num: Number(ref),
      attrs,
      raw: m[0],
      end: (m.index ?? 0) + m[0].length,
      cells,
    });
  }
  return rows;
}

function readSharedStrings(files: Record<string, Uint8Array>): string[] {
  const raw = files['xl/sharedStrings.xml'];
  if (!raw) return [];
  const text = strFromU8(raw);
  const out: string[] = [];
  for (const m of text.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    out.push(decode(m[1].replace(/<[^>]+>/g, '')));
  }
  return out;
}

/** 读回最终工作簿的页名与行数（D5/D7：回执必须以最终文件为准，不能报移植前的生成页）。 */
export function workbookSheetStats(bytes: Uint8Array): Array<{ name: string; rows: number }> {
  const files = unzipSync(bytes);
  const paths = sheetPathMap(files);
  const wb = strFromU8(files['xl/workbook.xml']);
  const order: string[] = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(m[0], 'name');
    if (name) order.push(decode(name));
  }
  return order.map((name) => {
    const path = paths.get(name);
    const xml = path && files[path] ? strFromU8(files[path]) : '';
    // <row\b 不会命中 <rowBreaks（w 与 B 之间无词边界）。
    return { name, rows: [...xml.matchAll(/<row\b/g)].length };
  });
}

/** 读回最终工作簿指定页的行值矩阵（P0-P2 保真终局化）：按行号序返回稀疏行（0 基列下标→解码文本）。
 *  页不存在或无法解析返回空数组——调用方按"读不回=未解析"诚实降级，不猜。 */
export function workbookSheetRowValues(bytes: Uint8Array, sheetName: string): Array<{ num: number; cells: Map<number, string> }> {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes);
  } catch {
    return [];
  }
  const path = sheetPathMap(files).get(sheetName);
  if (!path || !files[path]) return [];
  const shared = readSharedStrings(files);
  const xml = strFromU8(files[path]);
  const start = xml.indexOf('<sheetData');
  const closeTag = xml.indexOf('</sheetData>');
  if (start < 0 || closeTag < 0) return [];
  return extractRows(xml.slice(xml.indexOf('>', start) + 1, closeTag), shared)
    .map((r) => {
      const cells = new Map<number, string>();
      for (const c of r.cells.values()) cells.set(c.col, c.text);
      return { num: r.num, cells };
    });
}

/** 剔除母本旧数据行：保留前 keepRows 行（表头及其之上），其余删除；dimension 同步收缩。
 *  只动 sheetData 内的行，列宽/样式/合并区/打印设置不动。无法定位 sheetData 时返回 null。 */
function clearSheetData(xml: string, rows: readonly TRow[], keepRows: number): string | null {
  const start = xml.indexOf('<sheetData');
  const closeTag = xml.indexOf('</sheetData>');
  if (start < 0 || closeTag < 0) return null;
  const openEnd = xml.indexOf('>', start) + 1;
  const keep = Math.max(0, Math.min(keepRows, rows.length));
  const kept = rows.slice(0, keep).map((r) => r.raw).join('');
  const last = keep > 0 ? rows[keep - 1] : undefined;
  const maxCol = last ? Math.max(0, ...last.cells.keys()) : 0;
  let next = xml.slice(0, openEnd) + kept + xml.slice(closeTag);
  next = next.replace(
    /<dimension ref="[^"]*"\s*\/>/,
    `<dimension ref="A1:${colLetter(maxCol)}${Math.max(1, last?.num ?? 1)}"/>`,
  );
  return next;
}


/** workbook.xml + rels → 页名 → sheet 路径（Target 相对 xl/，绝对路径去首斜杠）。 */
function sheetPathMap(files: Record<string, Uint8Array>): Map<string, string> {
  const wb = strFromU8(files['xl/workbook.xml']);
  const rels = files['xl/_rels/workbook.xml.rels'] ? strFromU8(files['xl/_rels/workbook.xml.rels']) : '';
  const relMap = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], 'Id');
    const target = attr(m[0], 'Target');
    if (id && target) relMap.set(id, target);
  }
  const map = new Map<string, string>();
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(m[0], 'name');
    const rid = attr(m[0], 'r:id') ?? attr(m[0], 'id');
    if (!name || !rid) continue;
    let target = relMap.get(rid) ?? '';
    target = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    map.set(decode(name), target);
  }
  return map;
}

/** 语义匹配：归一后相等；或一方为另一方前缀（双方长度 ≥4，避免平凡前缀误配）；
 *  或近似等值——公司实物拼写有变体（如 "provide by DBD" vs "provided by DBD"），
 *  长串（≥12）编辑距离 ≤2 视为同义（只对长串开启，短串形近误配风险高）。 */
function headerMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length < 4 || b.length < 4) return false;
  if (a.startsWith(b) || b.startsWith(a)) return true;
  if (Math.min(a.length, b.length) < 12) return false;
  return editDistanceAtMost(a, b, 2);
}

/** 编辑距离是否 ≤ limit（带早退的DP；表头串短，开销可忽略）。 */
function editDistanceAtMost(a: string, b: string, limit: number): boolean {
  if (Math.abs(a.length - b.length) > limit) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      cur.push(d);
      if (d < rowMin) rowMin = d;
    }
    if (rowMin > limit) return false;
    prev = cur;
  }
  return prev[b.length] <= limit;
}

/** 解压护栏（fail-closed）：自解析 ZIP 中央目录，按声明值预检条目数/单条目/总量上限后，
 *  用 node:zlib 有界解压（maxOutputLength=声明值，超限抛错而非截断），并核对实际解压长度与 CRC32。
 *  不用 fflate unzipSync：它按声明值预分配且会把谎报条目静默截断（既放大内存又不报损坏）。 */
const MAX_TEMPLATE_ENTRIES = 2048;
const MAX_TEMPLATE_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TEMPLATE_TOTAL_BYTES = 256 * 1024 * 1024;

let templateCrcTable: Int32Array | undefined;
function templateCrc32(buf: Uint8Array): number {
  if (!templateCrcTable) {
    templateCrcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      templateCrcTable[n] = c;
    }
  }
  let crc = -1;
  for (const b of buf) crc = (crc >>> 8) ^ (templateCrcTable[(crc ^ b) & 0xff] ?? 0);
  return (crc ^ -1) >>> 0;
}

function unzipTemplateWithLimits(bytes: Uint8Array): Record<string, Uint8Array> {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = view.length - 22; i >= 0 && i > view.length - 66_000; i--) {
    if (view.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new TransplantError('TEMPLATE_NOT_XLSX');
  const count = view.readUInt16LE(eocd + 10);
  if (count > MAX_TEMPLATE_ENTRIES) throw new TransplantError('TEMPLATE_DECOMPRESSED_TOO_LARGE');
  let ptr = view.readUInt32LE(eocd + 16);
  const out: Record<string, Uint8Array> = {};
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (ptr + 46 > view.length || view.readUInt32LE(ptr) !== 0x02014b50) throw new TransplantError('TEMPLATE_NOT_XLSX');
    const flags = view.readUInt16LE(ptr + 8);
    const method = view.readUInt16LE(ptr + 10);
    const crcExpected = view.readUInt32LE(ptr + 16);
    const compressedSize = view.readUInt32LE(ptr + 20);
    const originalSize = view.readUInt32LE(ptr + 24);
    const nameLen = view.readUInt16LE(ptr + 28);
    const extraLen = view.readUInt16LE(ptr + 30);
    const commentLen = view.readUInt16LE(ptr + 32);
    const localOffset = view.readUInt32LE(ptr + 42);
    if (flags & 0x1) throw new TransplantError('TEMPLATE_NOT_XLSX');
    if (originalSize === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) throw new TransplantError('TEMPLATE_NOT_XLSX');
    if (originalSize > MAX_TEMPLATE_ENTRY_BYTES) throw new TransplantError('TEMPLATE_DECOMPRESSED_TOO_LARGE');
    if ((total += originalSize) > MAX_TEMPLATE_TOTAL_BYTES) throw new TransplantError('TEMPLATE_DECOMPRESSED_TOO_LARGE');
    const name = view.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    if (localOffset + 30 > view.length || view.readUInt32LE(localOffset) !== 0x04034b50) throw new TransplantError('TEMPLATE_NOT_XLSX');
    const dataStart = localOffset + 30 + view.readUInt16LE(localOffset + 26) + view.readUInt16LE(localOffset + 28);
    if (dataStart + compressedSize > view.length) throw new TransplantError('TEMPLATE_NOT_XLSX');
    const raw = view.subarray(dataStart, dataStart + compressedSize);
    let data: Uint8Array;
    if (method === 0) {
      data = raw;
    } else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(originalSize, 1) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new TransplantError('TEMPLATE_DECOMPRESSED_TOO_LARGE');
        throw new TransplantError('TEMPLATE_NOT_XLSX');
      }
    } else {
      throw new TransplantError('TEMPLATE_NOT_XLSX');
    }
    if (data.length !== originalSize || templateCrc32(data) !== crcExpected) throw new TransplantError('TEMPLATE_DECOMPRESSED_TOO_LARGE');
    out[name] = data;
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** 母本移植主入口：templateBytes 为母本工作簿字节；sheets 为生成簿各页（buildSheets 输出）。 */
export function transplantToTemplate(
  templateBytes: Uint8Array,
  sheets: readonly XlsxSheet[],
  mappings: readonly TemplateSheetMapping[],
): TransplantResult {
  let template: Record<string, Uint8Array>;
  try {
    template = unzipTemplateWithLimits(templateBytes);
  } catch (error) {
    if (error instanceof TransplantError) throw error;
    throw new TransplantError('TEMPLATE_NOT_XLSX');
  }
  if (!template['xl/workbook.xml']) throw new TransplantError('TEMPLATE_NOT_XLSX');
  const shared = readSharedStrings(template);
  const paths = sheetPathMap(template);
  const out: Record<string, Uint8Array> = { ...template };
  const receipts: TransplantReceipt[] = [];

  for (const spec of mappings) {
    const receipt: TransplantReceipt = { templateSheet: spec.templateSheet, generatedSheet: spec.generatedSheet, status: 'HEADER_ROW_UNRESOLVED' };
    try {
      const path = paths.get(spec.templateSheet);
      if (!path || !template[path]) { receipt.status = 'TEMPLATE_SHEET_MISSING'; receipts.push(receipt); continue; }
      const generated = sheets.find((s) => s.name === spec.generatedSheet);
      if (!generated) { receipt.status = 'GENERATED_SHEET_MISSING'; receipts.push(receipt); continue; }
      const xml = strFromU8(template[path]);
      const start = xml.indexOf('<sheetData');
      const closeTag = xml.indexOf('</sheetData>');
      if (start < 0 || closeTag < 0) { receipt.status = 'HEADER_ROW_UNRESOLVED'; receipts.push(receipt); continue; }
      const openEnd = xml.indexOf('>', start) + 1;
      const inner = xml.slice(openEnd, closeTag);
      const rows = extractRows(inner, shared);
      if (rows.length === 0) { receipt.status = 'HEADER_ROW_UNRESOLVED'; receipts.push(receipt); continue; }

      // 母本表头行：显式 headerRows（1 基）优先；否则与生成侧候选行做语义匹配取最高分行对。
      let tplHeaderIdx = -1;
      let genHeaderIdx = 0;
      if (spec.headerRows !== undefined) {
        tplHeaderIdx = Math.min(spec.headerRows - 1, rows.length - 1);
        // 显式声明表头行后，生成侧表头同样定位到首个语义匹配行（Manual Review 生成侧首行亦为说明行）。
        for (let gi = 0; gi < Math.min(generated.rows.length, 20); gi++) {
          const norms = generated.rows[gi].map((t) => norm(t ?? '')).filter((t) => t !== '');
          if (norms.length < 2) continue;
          const tplTexts = [...rows[tplHeaderIdx].cells.values()].map((c) => norm(c.text)).filter((t) => t !== '');
          const score = norms.reduce((acc, n) => acc + (tplTexts.some((t) => headerMatch(n, t)) ? 1 : 0), 0);
          if (score >= Math.max(2, Math.floor(norms.length / 2))) { genHeaderIdx = gi; break; }
        }
      }
      if (tplHeaderIdx < 0) {
        let best = 1; // 至少命中 2 列才认表头（best 为分数-1 语义见下）
        outer: for (let gi = 0; gi < Math.min(generated.rows.length, 20); gi++) {
          const genNorms = generated.rows[gi].map((t) => norm(t ?? '')).filter((t) => t !== '');
          if (genNorms.length < 2) continue;
          for (let ti = 0; ti < Math.min(rows.length, 30); ti++) {
            const tplTexts = [...rows[ti].cells.values()].map((c) => norm(c.text)).filter((t) => t !== '');
            if (tplTexts.length < 2) continue;
            const score = genNorms.reduce(
              (acc, n) => acc + (tplTexts.some((t) => headerMatch(n, t)) ? 1 : 0), 0,
            );
            if (score > best) { best = score; tplHeaderIdx = ti; genHeaderIdx = gi; }
            if (best >= genNorms.length) break outer;
          }
        }
        if (tplHeaderIdx < 0) { receipt.status = 'HEADER_ROW_UNRESOLVED'; receipts.push(receipt); continue; }
      }
      // 生成侧表头行：显式映射模式下同样需要语义探测（生成簿首行也可能是说明行）。
      if (spec.map !== undefined) {
        for (let gi = 0; gi < Math.min(generated.rows.length, 20); gi++) {
          const norms = generated.rows[gi].map((t) => norm(t ?? '')).filter((t) => t !== '');
          if (norms.length < 2) continue;
          const tplTexts = [...rows[tplHeaderIdx].cells.values()].map((c) => norm(c.text)).filter((t) => t !== '');
          const score = norms.reduce((acc, n) => acc + (tplTexts.some((t) => headerMatch(n, t)) ? 1 : 0), 0);
          if (score >= Math.max(2, Math.floor(norms.length / 2))) { genHeaderIdx = gi; break; }
        }
      }

      const tplHeader = rows[tplHeaderIdx];
      const tplHeaderCols = [...tplHeader.cells.keys()].sort((a, b) => a - b);
      const tplHeaderMax = tplHeaderCols.length ? tplHeaderCols[tplHeaderCols.length - 1] : -1;

      // 列映射：显式 map 优先；否则生成表头列 → 首个未占用的语义匹配母本列。
      const genToTpl = new Map<number, number>();
      const claimedTpl = new Set<number>();
      let unmappedColumns: string[] = [];
      if (spec.map) {
        for (const [k, v] of Object.entries(spec.map)) {
          const g = Number(k);
          const t = Number(v);
          if (Number.isInteger(g) && Number.isInteger(t) && g >= 0 && t >= 0) {
            genToTpl.set(g, t);
            claimedTpl.add(t);
          }
        }
      } else {
        const tplNorms = new Map<number, string>();
        for (const c of tplHeaderCols) tplNorms.set(c, norm(tplHeader.cells.get(c)?.text ?? ''));
        const genHeader = generated.rows[genHeaderIdx];
        for (let g = 0; g < genHeader.length; g++) {
          const n = norm(genHeader[g] ?? '');
          if (!n) continue;
          let hit = -1;
          for (const c of tplHeaderCols) {
            if (claimedTpl.has(c)) continue;
            if (headerMatch(n, tplNorms.get(c) ?? '')) { hit = c; break; }
          }
          if (hit >= 0) { genToTpl.set(g, hit); claimedTpl.add(hit); }
          else unmappedColumns.push(genHeader[g]);
        }
        // 损坏/异体布尔表头按位回收（R7 教训）：母本字段级页布尔列表头被损坏
        // （如 "Query Nok;156a4g0e21h (True / False)"）时语义匹配失败，生成列 9 会静默不落位。
        // 只对「未对齐生成列与母本列同下标、双方归一后都含 truefalse」的布尔标记列按位对齐；
        // 其他未对齐列保持不落位，由写簿层必需列门禁拒绝落盘（绝不猜位）。
        for (let g = 0; g < genHeader.length; g++) {
          if (genToTpl.has(g)) continue;
          const gn = norm(genHeader[g] ?? '');
          if (!gn.includes('truefalse')) continue;
          if (!tplHeaderCols.includes(g) || claimedTpl.has(g)) continue;
          const tn = tplNorms.get(g) ?? '';
          if (!tn.includes('truefalse')) continue;
          genToTpl.set(g, g);
          claimedTpl.add(g);
          const uIdx = unmappedColumns.findIndex((c) => norm(c) === gn);
          if (uIdx >= 0) unmappedColumns.splice(uIdx, 1);
        }
      }
      // R8 列角色冲突守卫：生成列与母本列只要任一侧有义务/业务角色，角色必须一致；
      // 防止显式 map 按位置照搬把 IsLog→Is Required、Is Required→Query Future Date、QFD→QNC（R7 FEC 错位）。
      const roleConflicts: string[] = [];
      const genHeaderRow = generated.rows[genHeaderIdx] ?? [];
      for (const [g, t] of genToTpl) {
        const genText = String(genHeaderRow[g] ?? '').replace(/\s+/g, ' ').trim();
        const tplText = String(tplHeader.cells.get(t)?.text ?? '').replace(/\s+/g, ' ').trim();
        const genRole = obligationColumnRole(genText);
        const tplRole = obligationColumnRole(tplText);
        // 仅两侧表头都非空且角色不同才判冲突（合成母本缺列/空表头/超窄夹具保持原有落位语义，不误伤）。
        if (genText !== '' && tplText !== '' && (genRole !== null || tplRole !== null) && genRole !== tplRole) {
          roleConflicts.push(`gen[${g}]"${genText}"(${genRole ?? 'general'})→tpl[${t}]"${tplText}"(${tplRole ?? 'general'})`);
        }
      }
      if (roleConflicts.length) {
        receipt.status = 'COLUMN_ROLE_CONFLICT';
        receipt.columnConflicts = roleConflicts;
        receipts.push(receipt);
        continue;
      }
      const maxMappedTpl = Math.max(-1, ...[...genToTpl.values()]);
      const maxCols = Math.min(
        spec.maxCols ?? Math.max(tplHeaderMax + 1, maxMappedTpl + 1, generated.rows[genHeaderIdx].length),
        256,
      );

      // 骨架行：母本表头之后第一行；逐列取 s= 与行高属性（ht 无 customHeight 也保留——母本行高的忠实克隆）。
      const skeleton = rows[tplHeaderIdx + 1];
      const skeletonStyles = new Map<number, string>();
      for (const c of skeleton?.cells.values() ?? []) if (c.style !== null) skeletonStyles.set(c.col, c.style);
      const skeletonHt = skeleton ? attr(skeleton.attrs, 'ht') : null;
      const skeletonCustom = skeleton ? attr(skeleton.attrs, 'customHeight') : null;
      const heightAttr = skeletonHt !== null
        ? ` ht="${skeletonHt}"${skeletonCustom === '1' ? ' customHeight="1"' : ''}`
        : '';
      const tplToGen = new Map<number, number>();
      for (const [g, t] of genToTpl) tplToGen.set(t, g);

      const dataRows = generated.rows
        .slice(genHeaderIdx + 1)
        .filter((cells) => cells.some((v) => String(v ?? '').trim() !== ''));
      // 文档控制历史页（preserveTemplateRows，Version History 缺省保留）：母本已有历史行逐行原样保留，本次生成行追加在后。
      const preserved = preservesTemplateRows(spec)
        ? rows.slice(tplHeaderIdx + 1).filter((row) => [...row.cells.values()].some((cell) => cell.text.trim() !== ''))
        : [];
      const preservedXml = preserved.map((row) => row.raw).join('');
      const bodyStart = preserved.length ? Math.max(...preserved.map((row) => row.num)) + 1 : tplHeader.num + 1;
      // 空数据行时回退母本骨架行，保持必需页结构完整（零残留前提是母本表头下仅骨架行）；
      // 保留历史行且本次无新行时不补骨架行。
      const bodyRows = dataRows.length ? dataRows
        : (preserved.length ? [] : (skeleton ? [Array.from(skeleton.cells.keys()).map(() => '')] : []));
      const body = bodyRows.map((cells, i) => {
        const r = bodyStart + i;
        const parts: string[] = [];
        for (let c = 0; c < maxCols; c++) {
          const ref = `r="${colLetter(c)}${r}"`;
          const style = skeletonStyles.get(c);
          const sAttr = style !== undefined ? ` s="${style}"` : '';
          const genCol = tplToGen.get(c);
          const value = genCol === undefined ? '' : String(cells[genCol] ?? '');
          parts.push(value === ''
            ? `<c ${ref}${sAttr}/>`
            : `<c ${ref}${sAttr} t="inlineStr"><is><t xml:space="preserve">${encode(value)}</t></is></c>`);
        }
        return `<row r="${r}"${heightAttr}>${parts.join('')}</row>`;
      }).join('');

      // 表头及其之上的说明行逐字节保留；保留历史页的历史行原样夹在表头与追加行之间。
      const headerEnd = tplHeader.end;
      let outXml = xml.slice(0, openEnd) + inner.slice(0, headerEnd) + preservedXml + body + xml.slice(closeTag);
      const lastRow = bodyRows.length ? bodyStart + bodyRows.length - 1
        : (preserved.length ? Math.max(...preserved.map((row) => row.num)) : tplHeader.num);
      outXml = outXml.replace(
        /<dimension ref="[^"]*"\s*\/>/,
        `<dimension ref="A1:${colLetter(Math.max(0, maxCols - 1))}${Math.max(1, lastRow)}"/>`,
      );
      out[path] = strToU8(outXml);
      receipt.status = 'TRANSPLANTED';
      receipt.dataRows = bodyRows.length;
      receipt.columns = maxCols;
      receipt.mappedColumns = genToTpl.size;
      receipt.headerRow = tplHeader.num;
      if (preserved.length) receipt.preservedRows = preserved.length;
      if (spec.map === undefined && unmappedColumns.length) receipt.unmappedGeneratedColumns = unmappedColumns;
      receipt.unfilledTemplateColumns = Array.from({ length: maxCols }, (_, c) => c)
        .filter((c) => ![...genToTpl.values()].includes(c));
    } catch (error) {
      // 单页失败不整簿失败：如实回报，移植继续其余页。
      receipt.status = 'HEADER_ROW_UNRESOLVED';
      receipt.unmappedGeneratedColumns = [error instanceof Error ? error.message : String(error)];
      // 解析中途异常：母本页可能含旧数据行，按剔除失败处理（上层写簿门据此拒绝落盘）。
      receipt.dataRowsClearFailed = true;
    }
    receipts.push(receipt);
  }

  // D6：映射失败的母本页必须剔除旧数据行——否则最终文件会保留旧项目的规则数据（"报告说写了、文件里是旧数据"）。
  // 保留表头行仅在映射显式声明 headerRows 时成立；无法确认表头位置时清空全部行（诚实空页，不猜）。
  for (const receipt of receipts) {
    if (receipt.status === 'TRANSPLANTED') continue;
    const path = paths.get(receipt.templateSheet);
    if (!path || !template[path]) continue;
    const spec = mappings.find((m) => m.templateSheet === receipt.templateSheet && m.generatedSheet === receipt.generatedSheet);
    const xml = strFromU8(template[path]);
    const start = xml.indexOf('<sheetData');
    const closeTag = xml.indexOf('</sheetData>');
    if (start < 0 || closeTag < 0) {
      // P0-P3：剔除失败（定位不到 sheetData）必须显式上报，旧行保留不再是静默路径。
      receipt.dataRowsClearFailed = true;
      continue;
    }
    const rows = extractRows(xml.slice(xml.indexOf('>', start) + 1, closeTag), shared);
    const keep = spec?.headerRows !== undefined ? spec.headerRows : 0;
    const lastKeptNum = keep > 0 ? (rows[keep - 1]?.num ?? 0) : 0;
    const cleared = clearSheetData(xml, rows, keep);
    if (cleared !== null) {
      out[path] = strToU8(cleared);
      receipt.dataRowsCleared = Math.max(0, rows.filter((r) => r.num > lastKeptNum).length);
    } else {
      receipt.dataRowsClearFailed = true;
    }
  }

  // P0-P3：映射清单外的母本自带页显式披露——治理页属设计保留不列；其余含 <row> 的页逐页列出，
  // 由写簿层升级 TEMPLATE_TEMPLATE_SIDE_DATA_SHEET 通知与 templateIssues。选择"显式列出"而不是
  // 按页类清理：母本映射外页可能承载说明/对照等合法内容，删除是破坏性动作，披露后由人工处置。
  const mappedSheets = new Set(receipts.map((r) => r.templateSheet));
  const templateSideDataSheets: string[] = [];
  for (const [name, path] of paths) {
    if (mappedSheets.has(name) || GOVERNANCE_SHEETS.has(name)) continue;
    if (!template[path]) continue;
    if (/<row\b/.test(strFromU8(template[path]))) templateSideDataSheets.push(name);
  }

  const buffer = Buffer.from(zipSync(out, { level: 6, mtime: new Date('2020-01-01T00:00:00Z') }));
  return { buffer, receipts, templateSideDataSheets };
}

/** SHC 标准母本（7 页：Approval Form/Cover/Version History/Field Edit Checks/Edit Checks/Manual Review/Dynamic）缺省页映射。
 *  Version History 保留母本历史行并追加本次运行行（preserveTemplateRows）；治理页 Cover/Approval Form 仍逐字节保留。 */
export const TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS: readonly TemplateSheetMapping[] = [
  { templateSheet: 'Version History', generatedSheet: 'Version History', optional: true, preserveTemplateRows: true },
  { templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks' },
  // 字段级页 H/I/J 三列是写簿义务列：母本 J 列头在实物中可能为乱码/异体（如 "Query Nok;156a4g0e21h"），
  // 语义自动对齐会丢列。此映射是 ALS 10 列布局（无 IsLog）的显式落位：H=Is Required、I=Query Future Date、
  // J=Query Non-Conformance。默认 11 列布局用 defaultTemplateMappings()——生成侧第 7 列 IsLog 母本无对应列，
  // 必须跳过，否则 IsRequired/QFD/QNC 整体左移一格（R6 FEC 回执教训）。
  {
    templateSheet: 'Field Edit Checks',
    generatedSheet: 'Edit Checks(Field Level)',
    map: { '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9 },
  },
  // Manual Review 母本 E 列名为 "Query Targeted Field"，生成侧为 relatedFields（Field Name）；
  // 语义对不齐会整列为空。前 7 列按位显式落位；Logic（生成第 8 列）母本无对应列，保持不落位，
  // 不得误写进 DM Comments。
  {
    templateSheet: 'Manual Review',
    generatedSheet: 'Manual Review',
    map: { '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6 },
  },
  { templateSheet: 'Dynamic', generatedSheet: 'Dynamic' },
];

/** 默认 11 列布局的字段级落位 map：生成侧第 7 列 IsLog 母本无对应列，必须跳过（R6 FEC 回执教训）。 */
const FIELD_LEVEL_DEFAULT_MAP: Record<string, number> = { '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '8': 7, '9': 8, '10': 9 };

/** 母本字段级页名候选（按序）：SHC 标准名在前；V6.0/注册表实物为「Edit Checks Rave」（R13：注册表母本
 *  只有 Edit Checks Rave、没有 Field Edit Checks，硬编码后者会把合法母本页判成 TEMPLATE_SHEET_MISSING）。 */
export const TEMPLATE_FIELD_LEVEL_SHEET_CANDIDATES: readonly string[] = ['Field Edit Checks', 'Edit Checks Rave'];

/** 读母本工作簿页名清单（workbook.xml 顺序）。解压/解析失败返回 []——调用方按「识别不到」降级，不猜页名。 */
export function templateSheetNames(bytes: Uint8Array): string[] {
  let template: Record<string, Uint8Array>;
  try {
    template = unzipTemplateWithLimits(bytes);
  } catch {
    return [];
  }
  if (!template['xl/workbook.xml']) return [];
  const wb = strFromU8(template['xl/workbook.xml']);
  const out: string[] = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(m[0], 'name');
    if (name) out.push(decode(name));
  }
  return out;
}

/** 解析母本实际字段级页名：显式 fieldLevelSheetName 优先（生成页名与母本页同名即自映射的实物形态），
 *  其次按候选序匹配母本实际页名；都识别不到返回 undefined——调用方沿用缺省 'Field Edit Checks'，
 *  缺页由移植回执如实报 TEMPLATE_SHEET_MISSING，不猜名。 */
export function resolveTemplateFieldLevelSheet(bytes: Uint8Array, explicitFieldLevelSheetName?: string): string | undefined {
  const present = new Set(templateSheetNames(bytes));
  for (const candidate of [explicitFieldLevelSheetName, ...TEMPLATE_FIELD_LEVEL_SHEET_CANDIDATES]) {
    if (candidate && present.has(candidate)) return candidate;
  }
  return undefined;
}

export interface DefaultTemplateMappingOptions {
  /** 生成侧字段级布局：'als' 10 列无 IsLog（沿用 const 0..9 显式落位）；'default' 11 列含 IsLog（第 7 列跳过）。 */
  fieldLevelLayout?: 'default' | 'als';
  /** 生成侧字段级页名（template.fieldLevelSheetName）；缺省 'Edit Checks(Field Level)'。 */
  fieldLevelSheetName?: string;
  /** 母本侧实际字段级页名（resolveTemplateFieldLevelSheet 自动识别 Edit Checks Rave / Field Edit Checks）；缺省 'Field Edit Checks'。 */
  templateFieldLevelSheet?: string;
}

/** 按生成侧字段级布局与母本实际页名解析缺省映射：'default' 11 列含 IsLog（第 7 列），母本无对应列须跳过；
 *  'als' 10 列无 IsLog，沿用 const 里的 0..9 显式落位。字段级页名按「母本实际页名 + 实际生成页名」生成
 *  （R13：注册表母本字段级页为 Edit Checks Rave 时缺省映射不再指向不存在的 Field Edit Checks）。
 *  调用方显式传 templateMapping 时不走本函数。 */
export function defaultTemplateMappings(options: DefaultTemplateMappingOptions = {}): readonly TemplateSheetMapping[] {
  const generatedSheet = options.fieldLevelSheetName ?? 'Edit Checks(Field Level)';
  const templateSheet = options.templateFieldLevelSheet ?? 'Field Edit Checks';
  return TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS.map((m) => m.templateSheet === 'Field Edit Checks'
    ? {
      ...m,
      templateSheet,
      generatedSheet,
      ...(options.fieldLevelLayout === 'als' ? {} : { map: FIELD_LEVEL_DEFAULT_MAP }),
    }
    : m);
}
