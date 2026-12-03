/** DVP 任务的输入发现与通用工作簿读取（2026-11-24）。
 *
 *  背景：真实会话里模型不知道工作目录里有什么，连续调用了并不存在的 dm_dvp_read_als /
 *  dm_dvp_list_files / dm_dvp_scan（全部 UNKNOWN_TOOL），最后停下向操作者要路径。本模块补上
 *  "先看见输入"的能力；工具只给能力与诚实信息，不编排调用步骤：
 *  - scanInputs：列出目录内的方案 PDF 与工作簿文件——只看存在、扩展名、大小、修改时间，不读内容；
 *  - readInputWorkbook：读取任意工作簿（含 DVP 模板）的任意 sheet。
 *
 *  工作簿内容按原值返回；数据授权由部署/IT 源头负责（ADR-0001）。 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { Workbook, WorkbookError, type AlsSheetCell, type AlsSheetContent } from '@ec-clinical/platform-workbook';
import { classifySheet, DvpError, locateInsideDirectory } from './parse.js';

// ── 输入发现 ──────────────────────────────────────────────────────────────────

export type InputKind = 'protocol' | 'workbook' | 'unsupportedWorkbook';

export interface ScannedInput {
  /** 相对 directory 的路径，统一用 / 分隔。 */
  path: string;
  /** protocol = 方案 PDF；workbook = 可读的 .xlsx/.xlsm；unsupportedWorkbook = 旧版/二进制工作簿（只列存在）。 */
  kind: InputKind;
  extension: string;
  bytes: number;
  /** 文件系统修改时间（ISO 8601）。 */
  modifiedAt: string;
}

export interface ScanOptions {
  /** 是否递归子目录；默认 true。 */
  recursive?: boolean;
  /** 递归深度上限（0 = 只看顶层）；默认 8，最大 32。 */
  maxDepth?: number;
  /** 2026-12-01：对按文件名识别出的 ALS 工作簿（最多 2 个）读取 sheet 清单与各 sheet 第 1 行表头，
   *  生成结构摘要（列名线索）。默认 false——scan 保持"只看属性不读内容"。 */
  includeAlsSummary?: boolean;
}

export interface ScanResult {
  /** 解析后的真实目录。 */
  directory: string;
  /** 方案与工作簿文件，按路径排序。 */
  files: ScannedInput[];
  summary: { protocol: number; workbook: number; unsupportedWorkbook: number };
  /** 其他类型文件按扩展名计数（无扩展名记为 "(none)"），不逐个列出。 */
  other: Record<string, number>;
  scanned: { files: number; directories: number; truncated: boolean };
  /** 读取限制与跳过说明；为空表示完整扫描。 */
  notices: string[];
  /** 2026-12-01：按文件名识别角色的输入优先级清单（默认读序）。aCRF=on-demand、空白 CRF=不读；
   *  页码线索来自 ALS 表单名锚定，绝不编造页码。 */
  inputPlan: InputPlanEntry[];
  /** includeAlsSummary=true 时：ALS 工作簿的结构摘要（sheet 清单 + 前 2 行表头列名）。 */
  alsSummaries: AlsWorkbookSummary[];
}

// ── 输入优先级（2026-12-01，文件名识别，不读内容）──────────────────────────────
// 策略：ALS=EDC 表单字段设计，字段级规则主依据；方案=规则语义主依据（访视窗/入排）；
// aCRF 仅 ALS 缺口时定点查阅对应页；空白 CRF 不读。页码不做任何猜测，只给锚定方法。

export type InputRole = 'protocol' | 'als' | 'aCRF' | 'crf' | 'blankCRF' | 'dvpTemplate' | 'workbook' | 'unsupportedWorkbook';

export interface InputPlanEntry {
  path: string;
  kind: InputKind;
  role: InputRole;
  /** 默认读序：1=先读（主依据）；2=按需；3=on-demand（缺口时定点）；null=不读。 */
  priority: 1 | 2 | 3 | null;
  advice: string;
}

export interface AlsSheetSummary {
  name: string;
  role: string;
  /** 该 sheet 前 2 行出现的非空单元格文本（表头/列名线索，按列序去重）。 */
  headers: string[];
}

export interface AlsWorkbookSummary {
  path: string;
  sha256: string;
  sheets: AlsSheetSummary[];
  notices: string[];
}

const WORD = (name: string, token: string): boolean =>
  new RegExp(`(^|[^a-z])${token}([^a-z]|$)`).test(name.toLowerCase());

const ROLE_ADVICE: Record<InputRole, { priority: 1 | 2 | 3 | null; advice: string }> = {
  protocol: { priority: 1, advice: '规则语义主依据（访视窗/入排等）：dm_dvp_read_protocol 按 window 分页读，不全量读 PDF。' },
  als: { priority: 1, advice: '字段级规则主依据（EDC 表单字段设计）：先 dm_dvp_read_workbook 不带 sheetId 取清单，再按窗口读。' },
  dvpTemplate: { priority: 2, advice: '公司 DVP 模板：dm_dvp_overview → dm_dvp_parse_workbook 按段落分页读。' },
  workbook: { priority: 2, advice: '数据库结构或其他参考工作簿：需要时先取 sheet 清单，再按窗口读。' },
  aCRF: { priority: 3, advice: 'on-demand：仅在 ALS 缺口时定点查阅对应页；用 ALS 表单名锚定页区间后再读，不全量读。' },
  crf: { priority: 3, advice: '默认不读：如确认为 aCRF 再按 on-demand 定点查页；空白 CRF 不读。' },
  blankCRF: { priority: null, advice: '不读：空白 CRF 对规则生成没有增量信息。' },
  unsupportedWorkbook: { priority: null, advice: '旧版格式不可直接读取；确需使用先另存为 .xlsx。' },
};

/** 按文件名识别角色（保守的词边界匹配，不读内容）。匹配顺序：blank CRF → aCRF/crf → ALS → DVP。 */
export function roleOf(path: string, kind: InputKind): InputRole {
  const name = path.split('/').pop() ?? path;
  const lower = name.toLowerCase();
  if (kind === 'protocol') {
    if (WORD(name, 'acrf')) return 'aCRF';
    if (WORD(name, 'crf')) return lower.includes('blank') ? 'blankCRF' : 'crf';
    return 'protocol';
  }
  if (kind === 'unsupportedWorkbook') return 'unsupportedWorkbook';
  if (WORD(name, 'crf')) return lower.includes('blank') ? 'blankCRF' : (WORD(name, 'acrf') ? 'aCRF' : 'blankCRF');
  if (WORD(name, 'acrf')) return 'aCRF';
  if (WORD(name, 'als')) return 'als';
  if (WORD(name, 'dvp')) return 'dvpTemplate';
  return 'workbook';
}

const LIST_LIMIT = 500;
const WALK_LIMIT = 20_000;
const DEFAULT_DEPTH = 8;
const MAX_DEPTH = 32;
const SKIPPED_DIRECTORIES = new Set(['node_modules']);

const kindOf = (extension: string): InputKind | null =>
  extension === 'pdf' ? 'protocol'
    : extension === 'xlsx' || extension === 'xlsm' ? 'workbook'
      : ['xls', 'xlsb', 'xltx', 'xltm', 'xlt'].includes(extension) ? 'unsupportedWorkbook'
        : null;

export async function scanInputs(directory: string, options: ScanOptions = {}): Promise<ScanResult> {
  const recursive = options.recursive ?? true;
  const maxDepthRaw = options.maxDepth ?? DEFAULT_DEPTH;
  if (!Number.isSafeInteger(maxDepthRaw) || maxDepthRaw < 0) throw new DvpError('SCAN_DEPTH_INVALID', String(maxDepthRaw));
  const maxDepth = Math.min(maxDepthRaw, MAX_DEPTH);
  let base: string;
  try { base = realpathSync(resolve(directory)); } catch { throw new DvpError('DIRECTORY_NOT_FOUND'); }
  if (!statSync(base).isDirectory()) throw new DvpError('NOT_A_DIRECTORY', base);

  const files: ScannedInput[] = [];
  const other: Record<string, number> = {};
  const notices: string[] = [];
  const summary = { protocol: 0, workbook: 0, unsupportedWorkbook: 0 };
  const scanned = { files: 0, directories: 0, truncated: false };
  const tooDeep = new Set<number>();
  const unreadable: string[] = [];
  const toRelative = (full: string): string => relative(base, full).split(sep).join('/');

  const walk = (current: string, depth: number): void => {
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { unreadable.push(toRelative(current)); return; }
    for (const entry of [...entries].sort((left, right) => left.name.localeCompare(right.name))) {
      // Point-prefixed entries are tooling state (.git, .platform); symbolic links are never followed so the
      // scan reports the tree under the given directory and nothing it points at.
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!recursive) continue;
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        if (depth >= maxDepth) { tooDeep.add(depth); continue; }
        scanned.directories += 1;
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      scanned.files += 1;
      if (scanned.files > WALK_LIMIT) { scanned.truncated = true; return; }
      const extension = extname(entry.name).slice(1).toLowerCase();
      const kind = kindOf(extension);
      if (kind === null) {
        const key = extension || '(none)';
        other[key] = (other[key] ?? 0) + 1;
        continue;
      }
      summary[kind] += 1;
      if (files.length >= LIST_LIMIT) { scanned.truncated = true; continue; }
      const stat = statSync(full, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      files.push({ path: toRelative(full), kind, extension, bytes: stat.size, modifiedAt: stat.mtime.toISOString() });
    }
  };
  walk(base, 0);

  files.sort((left, right) => left.path.localeCompare(right.path));
  // Key order follows the extension, not the walk: the same directory always serialises the same way.
  const otherCounts = Object.fromEntries(Object.entries(other).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
  if (summary.unsupportedWorkbook > 0) {
    notices.push('LEGACY_WORKBOOK_NOT_READABLE：.xls / .xlsb 等旧版或二进制工作簿不能直接读取，需另存为 .xlsx。');
  }
  if (tooDeep.size > 0) notices.push(`DEPTH_REACHED：深度 ${maxDepth} 以内的目录已扫描，更深的子目录未扫描（可调大 maxDepth）。`);
  for (const path of unreadable) notices.push(`DIRECTORY_NOT_READABLE：${path}（无权限，已跳过）`);
  if (scanned.truncated) notices.push(`SCAN_TRUNCATED：结果超过上限（列出 ${LIST_LIMIT} 个方案/工作簿文件、遍历 ${WALK_LIMIT} 项），未列全。`);

  // 输入优先级清单：角色来自文件名，advice 只给读法与锚定策略，绝不编造页码。
  const inputPlan: InputPlanEntry[] = files
    .map((file) => {
      const role = roleOf(file.path, file.kind);
      const { priority, advice } = ROLE_ADVICE[role];
      return { path: file.path, kind: file.kind, role, priority, advice };
    })
    .sort((left, right) => {
      const leftRank = left.priority ?? 9;
      const rightRank = right.priority ?? 9;
      return leftRank !== rightRank ? leftRank - rightRank : left.path.localeCompare(right.path);
    });

  // ALS 结构摘要（opt-in）：只读 sheet 清单与每个 sheet 前 2 行表头，单簿上限 2 个、每簿上限 8 个可见 sheet。
  const alsSummaries: AlsWorkbookSummary[] = [];
  if (options.includeAlsSummary === true) {
    const alsPaths = files.filter((file) => roleOf(file.path, file.kind) === 'als').slice(0, 2).map((file) => file.path);
    for (const path of alsPaths) {
      const summaryNotices: string[] = [];
      const sheets: AlsSheetSummary[] = [];
      let sha256 = '';
      try {
        const read = await readInputWorkbook(base, path, undefined, undefined);
        if (read.kind !== 'inventory') throw new DvpError('ALS_SUMMARY_FAILED', 'unexpected read kind');
        sha256 = read.sha256;
        for (const sheet of read.sheets.filter((candidate) => candidate.visibility === 'visible').slice(0, 8)) {
          let headers: string[] = [];
          try {
            const head = await readInputWorkbook(base, path, sheet.sheetId, { startRow: 1, endRow: 1 });
            if (head.kind === 'sheet') {
              headers = [...new Set(head.cells
                .map((cell) => (cell.value ?? '').trim())
                .filter((value) => value.length > 0))];
            }
          } catch (error) {
            summaryNotices.push(`ALS_HEADERS_UNAVAILABLE：sheet ${sheet.name}（${error instanceof DvpError ? error.code : 'READ_FAILED'}）`);
          }
          sheets.push({ name: sheet.name, role: sheet.role, headers });
        }
      } catch (error) {
        summaryNotices.push(`ALS_SUMMARY_FAILED：${path}（${error instanceof DvpError ? error.code : 'READ_FAILED'}）`);
      }
      alsSummaries.push({ path, sha256, sheets, notices: summaryNotices });
    }
  }

  return { directory: base, files, summary, other: otherCounts, scanned, notices, inputPlan, alsSummaries };
}

// ── 通用工作簿读取 ────────────────────────────────────────────────────────────

export interface InputSheetSummary {
  sheetId: string;
  name: string;
  visibility: string;
  /** classifySheet 的角色。 */
  role: string;
}

/** 不带 sheetId 时的返回：sheet 清单，供调用方选择要读的 sheet。 */
export interface InputWorkbookInventory {
  kind: 'inventory';
  workbookPath: string;
  sha256: string;
  sheets: InputSheetSummary[];
}

export interface InputSheetRead {
  kind: 'sheet';
  workbookPath: string;
  sha256: string;
  sheet: { sheetId: string; name: string; visibility: string };
  /** 实际读取的行窗口；整表读取时为 null。 */
  window: { startRow: number; endRow: number } | null;
  /** 按行列排序的单元格；公式单元格 value 为空、formula.text 为表达式（不给缓存值）。 */
  cells: AlsSheetCell[];
  mergedRanges: string[];
  hiddenRows: number[];
  hiddenColumns: Array<{ min: number; max: number }>;
  rowCount: number;
  warnings: string[];
}

export async function readInputWorkbook(
  directory: string,
  workbookPath: string,
  sheetId?: string,
  window?: { startRow: number; endRow: number },
  signal?: AbortSignal,
): Promise<InputWorkbookInventory | InputSheetRead> {
  if (window !== undefined) {
    const { startRow, endRow } = window;
    if (!Number.isSafeInteger(startRow) || !Number.isSafeInteger(endRow) || startRow < 1 || endRow < startRow) {
      throw new DvpError('WINDOW_INVALID', 'startRow / endRow 须为 ≥1 的整数且 endRow ≥ startRow');
    }
  }
  const real = locateInsideDirectory(directory, workbookPath);
  const buffer = readFileSync(real);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const workbook = await Workbook.open(buffer);
  try {
    signal?.throwIfAborted();
    const sheets = await workbook.listSheets();
    if (sheetId === undefined) {
      return {
        kind: 'inventory',
        workbookPath: real,
        sha256,
        sheets: sheets.map((sheet) => ({
          sheetId: sheet.id, name: sheet.name, visibility: sheet.visibility,
          role: classifySheet(sheet.name).role,
        })),
      };
    }
    const sheet = sheets.find((candidate) => candidate.id === sheetId);
    if (!sheet) {
      throw new DvpError('UNKNOWN_SHEET', `sheetId ${sheetId} 不存在；可用：${sheets.map((candidate) => `${candidate.id}=${candidate.name}`).join(', ')}`);
    }
    let content: AlsSheetContent;
    try {
      content = await workbook.readWorksheet(sheetId, window);
    } catch (error) {
      if (error instanceof WorkbookError && error.code === 'TOO_MANY_CELLS') {
        throw new DvpError('SHEET_TOO_LARGE_USE_WINDOW', '该 sheet 单次读取过大；请用 startRow / endRow 分窗口读取（建议每窗 ≤ 1000 行）');
      }
      throw error;
    }
    signal?.throwIfAborted();
    const rows = new Set<number>();
    for (const cell of content.cells) rows.add(Number(/[1-9][0-9]*$/.exec(cell.ref)?.[0]));
    return {
      kind: 'sheet',
      workbookPath: real,
      sha256,
      sheet: { sheetId: sheet.id, name: sheet.name, visibility: sheet.visibility },
      window: window ?? null,
      cells: content.cells,
      mergedRanges: content.mergedRanges,
      hiddenRows: content.hiddenRows,
      hiddenColumns: content.hiddenColumns,
      rowCount: rows.size,
      warnings: content.warnings,
    };
  } finally {
    workbook.close();
  }
}
