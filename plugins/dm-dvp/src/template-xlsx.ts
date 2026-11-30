/** 母本移植（0.3.14）：把生成页的数据行落进公司实物 DVP 母本工作簿。
 *
 *  与 serializeXlsx（自造骨架、样式全丢）不同：移植以母本字节为底——页序/页名/可见性（含 Manual Review
 *  隐藏态）/列宽/冻结窗格/合并区/打印设置/styles.xml/sharedStrings 全部逐字节保留，只替换被映射页
 *  <sheetData> 内表头之后的数据行。数据行克隆母本骨架行（行高与逐列 s= 样式 id 原样沿用，只换值）；
 *  空值列保留样式单元格（保边框/填充，不塌列）。
 *
 *  列对齐按表头语义归一（去空白/标点后相等或互为前缀），不按位置照搬；调用方经 templateMapping.map
 *  显式给「生成列下标 → 模板列下标」可覆盖自动对齐。治理页（Cover/Approval/Version History）不在
 *  默认映射内：母本治理内容逐字节保留，生成簿对应页不落位并如实回报（UNMAPPED_GENERATED_SHEET 由
 *  写簿层根据 receipts 汇报）。
 *
 *  数据边界：本模块只做盘上字节手术与样式元数据读取；回执只含行/列计数与页名，绝不回显单元格内容。
 *  固定 zip mtime：同输入产出字节一致（sha256 可复现）。 */
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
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
}

export type TransplantStatus =
  | 'TRANSPLANTED'
  | 'TEMPLATE_SHEET_MISSING'
  | 'GENERATED_SHEET_MISSING'
  | 'HEADER_ROW_UNRESOLVED';

export interface TransplantReceipt {
  templateSheet: string;
  generatedSheet: string;
  status: TransplantStatus;
  /** 落位的数据行数（表头之后）。 */
  dataRows?: number;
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
}

export interface TransplantResult {
  buffer: Buffer;
  receipts: TransplantReceipt[];
}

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

/** 母本移植主入口：templateBytes 为母本工作簿字节；sheets 为生成簿各页（buildSheets 输出）。 */
export function transplantToTemplate(
  templateBytes: Uint8Array,
  sheets: readonly XlsxSheet[],
  mappings: readonly TemplateSheetMapping[],
): TransplantResult {
  let template: Record<string, Uint8Array>;
  try {
    template = unzipSync(templateBytes);
  } catch {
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
      const body = dataRows.map((cells, i) => {
        const r = tplHeader.num + 1 + i;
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

      // 表头及其之上的说明行逐字节保留；dimension 引用同步到新行数（母本没有 dimension 则不动）。
      const headerEnd = tplHeader.end;
      let outXml = xml.slice(0, openEnd) + inner.slice(0, headerEnd) + body + xml.slice(closeTag);
      const lastRow = dataRows.length ? tplHeader.num + dataRows.length : tplHeader.num;
      outXml = outXml.replace(
        /<dimension ref="[^"]*"\s*\/>/,
        `<dimension ref="A1:${colLetter(Math.max(0, maxCols - 1))}${Math.max(1, lastRow)}"/>`,
      );
      out[path] = strToU8(outXml);
      receipt.status = 'TRANSPLANTED';
      receipt.dataRows = dataRows.length;
      receipt.columns = maxCols;
      receipt.mappedColumns = genToTpl.size;
      receipt.headerRow = tplHeader.num;
      if (spec.map === undefined && unmappedColumns.length) receipt.unmappedGeneratedColumns = unmappedColumns;
      receipt.unfilledTemplateColumns = Array.from({ length: maxCols }, (_, c) => c)
        .filter((c) => ![...genToTpl.values()].includes(c));
    } catch (error) {
      // 单页失败不整簿失败：如实回报，移植继续其余页。
      receipt.status = 'HEADER_ROW_UNRESOLVED';
      receipt.unmappedGeneratedColumns = [error instanceof Error ? error.message : String(error)];
    }
    receipts.push(receipt);
  }

  const buffer = Buffer.from(zipSync(out, { level: 6, mtime: new Date('2020-01-01T00:00:00Z') }));
  return { buffer, receipts };
}

/** SHC 标准母本（7 页：Approval Form/Cover/Version History/Field Edit Checks/Edit Checks/Manual Review/Dynamic）缺省页映射。 */
export const TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS: readonly TemplateSheetMapping[] = [
  { templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks' },
  { templateSheet: 'Field Edit Checks', generatedSheet: 'Edit Checks(Field Level)' },
  { templateSheet: 'Manual Review', generatedSheet: 'Manual Review' },
  { templateSheet: 'Dynamic', generatedSheet: 'Dynamic' },
];
