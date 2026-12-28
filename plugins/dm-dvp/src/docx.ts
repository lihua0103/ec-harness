/** 方案 DOCX（OOXML Word）文本抽取：只读 word/document.xml 的可见文字（w:t），
 *  按段落分块为虚拟页（Word 文档无稳定分页，页码不是原文档页码）；不解压执行宏/外链，
 *  拒绝 DOCTYPE/ENTITY。与 PDF 读取共享 ProtocolResult 形状，便于同一工具分页读取。 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { DvpError } from './errors.js';
import type { ProtocolPage, ProtocolResult } from './protocol.js';

const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_CHARS = 600_000;
const PAGE_CHARS = 8000;


/** 文件名模糊定位（Windows 路径常见）：目标文件不存在时，在目标目录按 Unicode 空白归一 + NFC + 忽略大小写
 *  匹配唯一文件（如 NBSP/全角空格与普通空格差异）；命中不唯一或目录不可读则原样返回，交由后续错误码拒绝。 */
function normalizeFileNameText(value: unknown): string {
  return String(value ?? '').normalize('NFC')
    .replace(/[\u00A0\u1680\u2000-\u200B\u202F\u205F\u3000]/g, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}
function fuzzyExistingPath(target: string): string {
  try { statSync(target); return target; } catch { /* fall through */ }
  const dir = path.dirname(target);
  const wanted = normalizeFileNameText(path.basename(target));
  let entries;
  try { entries = readdirSync(dir); } catch { return target; }
  const hits = entries.filter((entry) => normalizeFileNameText(entry) === wanted);
  return hits.length === 1 ? path.join(dir, hits[0]) : target;
}
function locateDocx(directory: string, protocolPath: string): string {
  let base: string;
  try { base = realpathSync(path.resolve(directory)); } catch { throw new DvpError('PROTOCOL_DIRECTORY_NOT_FOUND', directory); }
  const target = path.resolve(base, protocolPath);
  if (target !== base && !target.startsWith(base + path.sep)) throw new DvpError('PROTOCOL_OUTSIDE_DIRECTORY', target);
  if (!/\.docx$/i.test(target)) throw new DvpError('PROTOCOL_NOT_PDF', target);
  let stat;
  const resolvedTarget = fuzzyExistingPath(target);
  try { stat = statSync(resolvedTarget); } catch { throw new DvpError('PROTOCOL_NOT_FOUND', target); }
  if (!stat.isFile()) throw new DvpError('PROTOCOL_NOT_FOUND', target);
  if (stat.size > MAX_FILE_BYTES) throw new DvpError('PROTOCOL_TOO_LARGE', `${stat.size} > ${MAX_FILE_BYTES}`);
  let real: string;
  try { real = realpathSync(resolvedTarget); } catch { throw new DvpError('PROTOCOL_NOT_FOUND', target); }
  if (real !== base && !real.startsWith(base + path.sep)) throw new DvpError('PROTOCOL_OUTSIDE_DIRECTORY', real);
  return real;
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

function docxXmlBody(xml: string): string {
  // 只保留文档正文/文本框内段落；移除批注、修订删除内容与域代码等噪声。
  const clean = xml
    .replace(/<w:del\b[\s\S]*?<\/w:del>/gi, ' ')
    .replace(/<w:instrText\b[\s\S]*?<\/w:instrText>/gi, ' ')
    .replace(/<w:delText\b[\s\S]*?<\/w:delText>/gi, ' ');
  const paragraphs: string[] = [];
  for (const match of clean.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gi)) {
    const body = match[1];
    let text = '';
    for (const token of body.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>/gi)) {
      if (token[1] !== undefined) text += decodeXml(token[1]);
      else if (/^<w:tab/i.test(token[0])) text += '\t';
      else text += '\n';
    }
    if (text.trim()) paragraphs.push(text);
  }
  return paragraphs.join('\n');
}

/** 读取 DOCX 方案文本层。target 为已校验的真实文件路径。 */
export function readDocxTarget(target: string, window?: { startPage?: number; endPage?: number }): ProtocolResult {
  const buffer = readFileSync(target);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(buffer), {
      filter: (file) => file.originalSize <= MAX_ENTRY_BYTES && /^word\/(?:document|header\d*|footer\d*|footnotes|endnotes)\.xml$/.test(file.name.toLowerCase()),
    });
  } catch {
    throw new DvpError('DOCX_ARCHIVE_INVALID', '无法解压 DOCX');
  }
  let total = 0;
  for (const data of Object.values(entries)) { total += data.length; if (total > MAX_TOTAL_BYTES) throw new DvpError('DOCX_TOO_LARGE', 'DOCX 解压体积超限'); }
  const main = entries['word/document.xml'];
  if (!main) throw new DvpError('DOCX_STRUCTURE_UNREADABLE', '缺少 word/document.xml');
  const xml = strFromU8(main);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new DvpError('DOCX_STRUCTURE_UNREADABLE', 'DOCX XML 包含 DOCTYPE/ENTITY');
  const bodyText = docxXmlBody(xml);
  const allText = bodyText.length > MAX_TOTAL_CHARS ? bodyText.slice(0, MAX_TOTAL_CHARS) : bodyText;
  const pages: ProtocolPage[] = [];
  let offset = 0;
  while (offset < allText.length) {
    let cut = Math.min(offset + PAGE_CHARS, allText.length);
    if (cut < allText.length) {
      const newline = allText.lastIndexOf('\n', cut);
      if (newline > offset + PAGE_CHARS / 2) cut = newline;
    }
    const text = allText.slice(offset, cut).trim();
    pages.push({ page: pages.length + 1, chars: text.length, text });
    offset = cut + 1;
    if (pages.length >= 500) break;
  }
  const stats = {
    pages: pages.length, extractedPages: pages.length, textChars: pages.reduce((sum, page) => sum + page.chars, 0),
    fontsWithoutToUnicode: [], inflateFailures: 0, unmappedGlyphs: 0, truncatedPages: bodyText.length > MAX_TOTAL_CHARS ? 1 : 0,
    objectStreams: 0, objectStreamObjects: 0, objectStreamFailures: 0, declaredPages: null,
    pagesWithoutContent: 0, pagesWithMissingContent: 0,
  };
  const diagnostics: string[] = [];
  if (pages.length === 0) diagnostics.push('NO_TEXT_LAYER');
  const notices = [
    'TEXT_LAYER_ONLY：仅返回 DOCX 文本层（段落文字）；版式、图片、批注与域代码不在其中，涉及视觉内容请人工查看原件复核。',
    'DOCX_VIRTUAL_PAGES：Word 文档无稳定分页，按段落每页≤8000 字分块为虚拟页，页码不是原文档页码。',
  ];
  if (pages.length === 0) notices.push('NEEDS_OCR：DOCX 未检出可用文字，请人工核对原件。');
  let selected = pages;
  let skipped = 0;
  if (window?.startPage !== undefined || window?.endPage !== undefined) {
    const startPage = window.startPage ?? 1;
    const endPage = window.endPage ?? pages.length;
    if (!Number.isInteger(startPage) || !Number.isInteger(endPage) || startPage < 1 || endPage < startPage || endPage > pages.length) {
      throw new DvpError('PAGE_WINDOW_INVALID', `pages=1..${pages.length}`);
    }
    selected = pages.slice(startPage - 1, endPage);
    skipped = pages.length - selected.length;
  }
  return { file: path.basename(target), sha256, pages: selected, skippedPages: skipped, stats, diagnostics, notices };
}

export function readDocxProtocol(directory: string, protocolPath: string, window?: { startPage?: number; endPage?: number }): ProtocolResult {
  return readDocxTarget(locateDocx(directory, protocolPath), window);
}
