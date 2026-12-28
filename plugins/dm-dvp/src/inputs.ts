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
import { closeSync, openSync, readSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { WorkbookError, type AlsSheetCell, type AlsSheetContent } from '@ec-clinical/platform-workbook';
import { isSpreadsheetMlBuffer, openAnyWorkbook } from './spreadsheet-ml.js';
import { adaptAlsMigrationDialect, ALS_DIALECT_SHEET_NAMES, AlsDialectError, toDenseMatrix,
  type AlsDialectOutcome, type AlsDialectSheet } from './als-input-dialect.js';
import type { AlsDateWindow } from './als-date-window.js';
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

export type InputRole = 'protocol' | 'als' | 'aCRF' | 'crf' | 'blankCRF' | 'workbook' | 'unsupportedWorkbook';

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
  protocol: { priority: 1, advice: '规则语义主依据（访视窗/入排等）：dm_dvp_read_protocol 按 window 分页读（支持 PDF 文本层与 DOCX），不全量读。' },
  als: { priority: 1, advice: '字段级规则主依据（EDC 表单字段设计）：先 dm_dvp_read_workbook 不带 sheetId 取清单，再按窗口读。' },
  workbook: { priority: 2, advice: '数据库结构或其他参考工作簿（含文件名带 DVP 的交付件——仅作参考，不作生成模板）：需要时先取 sheet 清单，再按窗口读。' },
  aCRF: { priority: 3, advice: 'on-demand：仅在 ALS 缺口时定点查阅对应页；用 ALS 表单名锚定页区间后再读，不全量读。' },
  crf: { priority: 3, advice: '默认不读：如确认为 aCRF 再按 on-demand 定点查页；空白 CRF 不读。' },
  blankCRF: { priority: null, advice: '不读：空白 CRF 对规则生成没有增量信息。' },
  unsupportedWorkbook: { priority: null, advice: '旧版二进制格式不可直接读取；确需使用先另存为 .xlsx（SpreadsheetML 2003 文本 XML .xls 可直接读取）。' },
};

/** 按文件名识别角色（保守的词边界匹配，不读内容）。匹配顺序：blank CRF → aCRF/crf → ALS → 其他工作簿。
 *  文件名带 DVP 的工作簿不再判为模板（生成只用正式注册模板；交付件仅作参考，见 ROLE_ADVICE.workbook）。 */
export function roleOf(path: string, kind: InputKind): InputRole {
  const name = path.split('/').pop() ?? path;
  const lower = name.toLowerCase();
  const lowerPath = path.toLowerCase();
  if (kind === 'protocol') {
    // 目录名同样提供角色线索（如 1-Protocal / 3-CRF / 4-aCRF）；文件名优先用于空白 CRF 识别。
    if (WORD(lowerPath, 'acrf') || WORD(name, 'acrf')) return 'aCRF';
    if (WORD(lowerPath, 'crf') || WORD(name, 'crf')) {
      return lower.includes('blank') || /空白/.test(name) ? 'blankCRF' : 'crf';
    }
    return 'protocol';
  }
  if (kind === 'unsupportedWorkbook') return 'unsupportedWorkbook';
  if (WORD(name, 'crf')) return lower.includes('blank') ? 'blankCRF' : (WORD(name, 'acrf') ? 'aCRF' : 'blankCRF');
  if (WORD(name, 'acrf')) return 'aCRF';
  if (WORD(name, 'als')) return 'als';
  return 'workbook';
}

const LIST_LIMIT = 500;
const WALK_LIMIT = 20_000;
const DEFAULT_DEPTH = 8;
const MAX_DEPTH = 32;
const SKIPPED_DIRECTORIES = new Set(['node_modules']);

const kindOf = (extension: string): InputKind | null =>
  extension === 'pdf' || extension === 'docx' ? 'protocol'
    : extension === 'xlsx' || extension === 'xlsm' ? 'workbook'
      : ['xls', 'xlsb', 'xltx', 'xltm', 'xlt'].includes(extension) ? 'unsupportedWorkbook'
        : null;

/** 只读文件头部判断是否为 SpreadsheetML 2003 XML（扩展名 .xls 的文本 XML 导出）。 */
function isSpreadsheetMlFile(fullPath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(fullPath, 'r');
    const head = Buffer.alloc(4096);
    const read = readSync(fd, head, 0, head.length, 0);
    return isSpreadsheetMlBuffer(head.subarray(0, read));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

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
      let kind = kindOf(extension);
      if (kind === 'unsupportedWorkbook' && extension === 'xls' && isSpreadsheetMlFile(full)) kind = 'workbook';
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
  if (/\.xls$/i.test(real) && !isSpreadsheetMlBuffer(buffer)) {
    throw new DvpError('WORKBOOK_NOT_XLSX', '旧版 .xls（二进制 BIFF）不能直接读取；请在 Excel 中另存为 .xlsx 后重试');
  }
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const workbook = await openAnyWorkbook(buffer);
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


// ── R8 防缩水：ALS 独立计数（不信任模型自报，直接从 ALS 工作簿 active 行计数） ──────────────

export interface AlsInputExpectation {
  sources: string[];
  activeForms: number;
  activeFields: number;
  activeChecks: number;
  activeDerivations: number;
  /** P0-4：ALS active 真实 id 集（字段=formOid.fieldOid、检查=checkName、派生=derivationName），
   *  供 coverage 清单 source:'ALS' 锚点 ref 命中校验（unknownAlsAnchorRefs）。 */
  fieldIds: string[];
  checkIds: string[];
  derivationIds: string[];
  notices: string[];
  /** A01-02 r9：ALS 独立方言（无 Fields 的迁移型导出）标识；Rave 分支缺省。 */
  dialect?: 'migration-checks-v1';
  /** r9：方言 Checks/CheckVariables 独立抽取的有向日期窗源证据（另岗 als-date-window 口径），
   *  经 inputExpectation 注入 write 只消费；Rave 分支不产。 */
  dateWindows?: AlsDateWindow[];
  /** r9：CheckActions 按 CheckOID+ActionType 的独立 OpenQuery 计数（窗口归属验证的对照集）。 */
  openQueryActions?: number;
  /** r9：dateWindows 中 ref 不属 OpenQuery 动作的窗口 OID（非空即结构异常，已随 notices 显式上报）。 */
  windowsOutsideOpenQuery?: string[];
  /** r10-I4L（主控裁决）：时间窗支持口径——migration 方言恒显式 SUPPORTED（缺 CheckActions 表也
   *  逐窗 ACTION_MISSING 未核，不放过时间窗）；Rave 无同源时间窗口径，显式 UNSUPPORTED（不冒称已核 0）。 */
  temporalSupport?: 'SUPPORTED' | 'UNSUPPORTED';
  /** r10-I4L：migration 方言 CheckActions sheet 是否存在（false=缺表；notices 带固定
   *  ALS_DIALECT_ACTIONS_SHEET_ABSENT，日期窗逐条未核）。Rave 分支不适用，缺省。 */
  actionsSheetPresent?: boolean;
  /** r10-I4L：与 sources 按下标一一对应的源文件 sha256（同一 buffer 的同源摘要，供首扫、plan 与
   *  写前核对同源一致）。兼容既有类型夹具标选填；真实 derive 非空结果恒有且长度=sources
   *  （复用开簿时已算摘要，不二次读文件）。 */
  sourceSha256?: string[];
}

const ALS_TRUTHY = new Set(['true', '1', 'yes', 'y', 't', '是']);
/** r10-L：Rave 活动标志明确假值词表（trim+小写精确匹配）——命中即该行 inactive 跳过；
 *  合法空值跳过（真零）；陌生非空值整簿结构拒（ALS_EXPECTATION_ACTIVE_FLAG_INVALID）。 */
const ALS_FALSY = new Set(['false', '0', 'no', 'n', 'f', '否']);
const ALS_COL = (ref: string): number => {
  const letters = (/^[A-Z]+/i.exec(ref)?.[0] ?? '').toUpperCase();
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

/** 分窗读取整表（≤1000 行/窗，避免单次读取过大）。
 *  单次开簿复用：不再每窗 readFileSync+Workbook.open；
 *  空窗不终止：整窗无单元格可能只是行间空洞，不代表数据结束——继续读下一窗，由 guard（200 窗 = 20 万行）兜底封顶。 */
async function readAllWorksheetRows(directory: string, workbookPath: string, sheetId: string): Promise<Array<Map<number, string>>> {
  const rows = new Map<number, Map<number, string>>();
  const windowSize = 1000;
  const real = locateInsideDirectory(directory, workbookPath);
  const buffer = readFileSync(real);
  const workbook = await openAnyWorkbook(buffer);
  try {
    const sheets = await workbook.listSheets();
    const sheet = sheets.find((candidate) => candidate.id === sheetId);
    if (!sheet) {
      throw new DvpError('UNKNOWN_SHEET', `sheetId ${sheetId} 不存在；可用：${sheets.map((candidate) => `${candidate.id}=${candidate.name}`).join(', ')}`);
    }
    for (let start = 1, guard = 0; guard < 200; start += windowSize, guard++) {
      let content: AlsSheetContent;
      try {
        content = await workbook.readWorksheet(sheetId, { startRow: start, endRow: start + windowSize - 1 });
      } catch (error) {
        if (error instanceof WorkbookError && error.code === 'TOO_MANY_CELLS') {
          throw new DvpError('SHEET_TOO_LARGE_USE_WINDOW', '该 sheet 单次读取过大；请用 startRow / endRow 分窗口读取（建议每窗 ≤ 1000 行）');
        }
        throw error;
      }
      for (const cell of content.cells) {
        const match = /^[A-Z]+(\d+)$/i.exec(cell.ref);
        if (!match) continue;
        const rowNum = Number(match[1]);
        let row = rows.get(rowNum);
        if (!row) { row = new Map<number, string>(); rows.set(rowNum, row); }
        const value = cell.value === undefined || cell.value === null ? '' : String(cell.value);
        if (value !== '') row.set(ALS_COL(cell.ref), value);
      }
    }
  } finally {
    workbook.close();
  }
  return [...rows.entries()].sort((left, right) => left[0] - right[0]).map(([, row]) => row);
}

/** 收集 sheet 内 active 行的真实 id（键列以 '.' 连接：Fields=formOid.fieldOid、Checks=checkName、Derivations=derivationName）。
 *  行计数 = 返回 id 数；仅表头无数据行为合法真零 []。
 *  r10-L：已提供 sheet 无表头行或缺必需键列 → 结构拒（ALS_EXPECTATION_KEY_MISSING），不静默 []。
 *  活动标志：truthy 保持原词表；新增明确假值词表（ALS_FALSY）与合法空值跳过；陌生非空值结构拒。 */
function activeIdsFromSheet(rows: Array<Map<number, string>>, keyHeaders: readonly string[], activeHeaders: readonly string[], sheetLabel: string): string[] {
  if (rows.length === 0) {
    throw new AlsDialectError('ALS_EXPECTATION_KEY_MISSING', `${sheetLabel}: sheet 无表头行，必需键列 ${keyHeaders.join('/')} 缺失`);
  }
  const header = rows[0];
  const norm = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  let maxCol = 0;
  for (const index of header.keys()) maxCol = Math.max(maxCol, index);
  const names: string[] = [];
  for (let i = 0; i <= maxCol; i++) names[i] = norm(String(header.get(i) ?? ''));
  const keyIndexes = keyHeaders.map((name) => names.indexOf(norm(name)));
  if (keyIndexes.some((index) => index < 0)) {
    const missing = keyHeaders.filter((name) => names.indexOf(norm(name)) < 0);
    throw new AlsDialectError('ALS_EXPECTATION_KEY_MISSING', `${sheetLabel}: 必需键列缺失：${missing.join(',')}`);
  }
  const activeIndex = activeHeaders.map((name) => names.indexOf(norm(name))).find((index) => index >= 0);
  const ids: string[] = [];
  for (const row of rows.slice(1)) {
    if (row.size === 0) continue;
    if (keyIndexes.some((index) => String(row.get(index) ?? '').trim() === '')) continue;
    if (activeIndex !== undefined) {
      const flag = String(row.get(activeIndex) ?? '').trim().toLowerCase();
      if (flag === '' || ALS_FALSY.has(flag)) continue;
      if (!ALS_TRUTHY.has(flag)) {
        throw new AlsDialectError('ALS_EXPECTATION_ACTIVE_FLAG_INVALID', `${sheetLabel}: 活动标志值无法识别：${flag}（结构拒，不静默跳过）`);
      }
    }
    ids.push(keyIndexes.map((index) => String(row.get(index) ?? '').trim()).join('.'));
  }
  return ids;
}

/** 从工作目录的 ALS 工作簿独立计数 active 表单/字段/检查/派生（Rave 导出：Forms/Fields/Checks/Derivations），
 *  并提取 active 真实 id 集（P0-4：字段=formOid.fieldOid、检查=checkName、派生=derivationName）。
 *  找不到可读的 ALS xlsx 返回 null（真无源；调用链必须显式记 COVERAGE_INPUT_EXPECTATION_UNAVAILABLE 留痕，
 *  不得静默成功——留痕由调用链岗补齐，本函数只保证 null 仅表示“确实没有提供源”）。
 *  A01-02 r9：按完整表头特征分支——有 Fields 走原 Rave 路径；无 Fields 走迁移型方言
 *  （als-input-dialect，产 dateWindows/OpenQuery 计数并验证窗口归属），识别/读取失败抛
 *  AlsDialectError 结构拒绝，不静默 null；Rave/方言混算与多方言簿不混算；同内容重复簿去重。
 *  A01-02 r10-L（主控裁决）：提供源不可读（含多簿一坏）、显式 alsPath 无效、Rave 已提供表缺必需键
 *  均整批结构拒；Rave 活动标志新增明确假值词表（{false,0,no,n,f,否}）与合法空值跳过，陌生非空值拒。
 *  A01-02 r10-L2（CR02）：可用候选超过两簿资源上限在处理前显式结构拒并报候选数，不截断；
 *  显式 alsPath 与扫描同一路径去重。
 *  计数绝不编造。 */
export async function deriveAlsInputExpectation(
  directory: string,
  options: { alsPath?: string } = {},
): Promise<AlsInputExpectation | null> {
  let base: string;
  try { base = realpathSync(resolve(directory)); } catch { return null; }
  const scan = await scanInputs(base, { recursive: true });
  const candidates: string[] = [];
  if (options.alsPath) {
    try { locateInsideDirectory(base, options.alsPath); } catch (error) {
      throw new AlsDialectError('ALS_EXPECTATION_PATH_INVALID', `${options.alsPath}: 显式 ALS 路径无效（${error instanceof DvpError ? error.code : 'OUTSIDE_DIRECTORY_OR_MISSING'}），结构拒绝`);
    }
    candidates.push(options.alsPath);
  }
  for (const file of scan.files) {
    if (file.kind === 'workbook' && roleOf(file.path, file.kind) === 'als' && !candidates.includes(file.path)) candidates.push(file.path);
  }
  if (candidates.length === 0) return null;
  if (candidates.length > 2) {
    // r10-L2（CR02，主控裁决）：保留两簿资源上限，但超过两份可用候选必须在处理前显式结构拒并报
    // 候选数——不 slice 截断、不静默丢弃第三簿。显式 alsPath 与扫描已按路径去重（includes）。
    throw new AlsDialectError('ALS_EXPECTATION_SOURCE_LIMIT', `可用 ALS 候选 ${candidates.length} 份，超过两簿资源上限（${candidates.join('；')}）：先收敛到唯一源再请求，不截断、不放宽`);
  }
  const notices: string[] = [];
  const sources: string[] = [];
  // r10-I4L：与 sources 按下标对齐的 sha256（复用 readInputWorkbook 开簿时同一 buffer 的摘要，不二读）。
  const sourceSha256: string[] = [];
  // r9：同内容重复簿只计一次（主控裁定：重复同内容去重；多个不明确输入不混算）。
  const seenSha256 = new Map<string, string>();
  let activeForms = 0;
  const fieldIds: string[] = [];
  const checkIds: string[] = [];
  const derivationIds: string[] = [];
  // r9：无 Fields 的迁移型方言分支。Rave/方言混算、多个不同内容方言簿一律结构拒绝（不混算）。
  let formatSeen: 'rave' | AlsDialectOutcome['dialect'] | undefined;
  let dialectSources = 0;
  // r10-I4L：migration 方言 CheckActions sheet 是否存在（随方言回执透传；Rave 分支不适用，保持 undefined）。
  let actionsSheetPresent: boolean | undefined;
  const dateWindows: AlsDateWindow[] = [];
  let openQueryActions = 0;
  const windowsOutsideOpenQuery: string[] = [];
  for (const rel of candidates) {
    let inventory: InputWorkbookInventory;
    try {
      const read = await readInputWorkbook(base, rel);
      if (read.kind !== 'inventory') continue;
      inventory = read;
    } catch (error) {
      // r10-L：提供源不可读（开簿/清单失败，含多簿一坏）整批结构拒绝，不跳过、不静默降级。
      throw new AlsDialectError('ALS_EXPECTATION_READ_FAILED', `${rel}: 开簿/读簿失败（${error instanceof DvpError ? error.code : error instanceof Error ? error.message : 'READ_FAILED'}），提供源一坏即整批结构拒绝`);
    }
    const seen = seenSha256.get(inventory.sha256);
    if (seen !== undefined) { notices.push(`ALS_DUPLICATE_CONTENT_SKIPPED:${rel}:same_as=${seen}`); continue; }
    seenSha256.set(inventory.sha256, rel);
    const findSheet = (names: readonly string[]): string | undefined => {
      for (const sheet of inventory.sheets) {
        if (names.includes(sheet.name.trim().toLowerCase())) return sheet.sheetId;
      }
      return undefined;
    };
    // 规范化 sheet 名集合与重复名：方言分支要求唯一；Rave 分支维持 findSheet 首个命中。
    const sheetNames = new Set<string>();
    const duplicateNames = new Set<string>();
    for (const sheet of inventory.sheets) {
      const key = sheet.name.trim().toLowerCase();
      if (key === '') continue;
      if (sheetNames.has(key)) duplicateNames.add(key);
      sheetNames.add(key);
    }
    const fieldsId = findSheet(['fields', 'field']);
    if (fieldsId !== undefined) {
      // 原合法 Rave 分支：行为保持不变（含读取失败记 notice 不中断）。
      if (formatSeen === 'migration-checks-v1') {
        throw new AlsDialectError('ALS_DIALECT_MIXED_DIALECTS', `${rel}: Rave 簿与方言簿混算被拒绝（不混算）`);
      }
      formatSeen = 'rave';
      sources.push(rel);
      sourceSha256.push(inventory.sha256);
      try {
        const formsId = findSheet(['forms', 'form']);
        const checksId = findSheet(['checks', 'check']);
        const derivationsId = findSheet(['derivations', 'derivation']);
        if (formsId) {
          activeForms += activeIdsFromSheet(await readAllWorksheetRows(base, rel, formsId), ['oid'], ['draftformactive', 'formactive', 'active', 'isactive'], 'forms').length;
        }
        fieldIds.push(...activeIdsFromSheet(await readAllWorksheetRows(base, rel, fieldsId), ['formoid', 'fieldoid'], ['draftfieldactive', 'fieldactive', 'active', 'isactive'], 'fields'));
        if (checksId) {
          checkIds.push(...activeIdsFromSheet(await readAllWorksheetRows(base, rel, checksId), ['checkname'], ['checkactive', 'active', 'isactive'], 'checks'));
        }
        if (derivationsId) {
          derivationIds.push(...activeIdsFromSheet(await readAllWorksheetRows(base, rel, derivationsId), ['derivationname'], ['active', 'derivationactive', 'isactive'], 'derivations'));
        }
      } catch (error) {
        // r10-L：Rave 已提供表读取失败或缺必需键结构拒绝（键缺失错误原样上抛，保留坐标）。
        if (error instanceof AlsDialectError) throw error;
        throw new AlsDialectError('ALS_EXPECTATION_READ_FAILED', `${rel}: Rave 表读取失败（${error instanceof DvpError ? error.code : error instanceof Error ? error.message : 'READ_FAILED'}）`);
      }
      continue;
    }
    // 无 Fields：按完整表头特征识别方言；识别/读取失败结构拒绝（抛 AlsDialectError），
    // 不静默返回 null（主控 r9 裁定：防异常被 catch 吞掉）。
    const dialectSheets = ALS_DIALECT_SHEET_NAMES.filter((name) => sheetNames.has(name));
    if (dialectSheets.length === 0) {
      throw new AlsDialectError('ALS_DIALECT_UNRECOGNIZED', `${rel}: ALS 无 Fields sheet 且无 ${ALS_DIALECT_SHEET_NAMES.join('/')} 方言特征，无法识别方言（结构拒绝，不静默跳过、不返回 null）`);
    }
    const duplicatedDialect = dialectSheets.filter((name) => duplicateNames.has(name));
    if (duplicatedDialect.length > 0) {
      throw new AlsDialectError('ALS_DIALECT_AMBIGUOUS_SHEET', `${rel}: 方言 sheet 名重复：${duplicatedDialect.join(',')}`);
    }
    if (formatSeen === 'rave') {
      throw new AlsDialectError('ALS_DIALECT_MIXED_DIALECTS', `${rel}: 方言簿与 Rave 簿混算被拒绝（不混算）`);
    }
    if (dialectSources >= 1) {
      throw new AlsDialectError('ALS_DIALECT_MULTIPLE_SOURCES', `${rel}: 已有方言来源，多个不同内容方言簿不混算`);
    }
    formatSeen = 'migration-checks-v1';
    dialectSources += 1;
    let outcome: AlsDialectOutcome;
    try {
      const sheets: AlsDialectSheet[] = [];
      for (const name of dialectSheets) {
        const sheetId = findSheet([name]);
        if (sheetId === undefined) throw new AlsDialectError('ALS_DIALECT_SHEET_MISSING', `${rel}: 方言 sheet ${name} 不存在`);
        sheets.push({ name, rows: toDenseMatrix(await readAllWorksheetRows(base, rel, sheetId)) });
      }
      outcome = adaptAlsMigrationDialect(sheets);
    } catch (error) {
      if (error instanceof AlsDialectError) throw error;
      throw new AlsDialectError('ALS_DIALECT_READ_FAILED', `${rel}: 方言簿读取失败：${error instanceof DvpError ? error.code : String(error)}`, error);
    }
    sources.push(rel);
    sourceSha256.push(inventory.sha256);
    actionsSheetPresent = outcome.actionsSheetPresent;
    checkIds.push(...outcome.checkIds);
    derivationIds.push(...outcome.derivationIds);
    notices.push(...outcome.notices.map((notice) => `ALS_DIALECT:${rel}:${notice}`));
    dateWindows.push(...outcome.dateWindows);
    openQueryActions += outcome.openQueryActions;
    windowsOutsideOpenQuery.push(...outcome.windowsOutsideOpenQuery);
  }
  if (sources.length === 0) return null;
  return {
    sources,
    sourceSha256,
    activeForms,
    activeFields: fieldIds.length,
    activeChecks: checkIds.length,
    activeDerivations: derivationIds.length,
    fieldIds,
    checkIds,
    derivationIds,
    notices,
    temporalSupport: formatSeen === 'migration-checks-v1' ? 'SUPPORTED' : 'UNSUPPORTED',
    ...(formatSeen === 'migration-checks-v1'
      ? {
          dialect: formatSeen,
          dateWindows,
          openQueryActions,
          windowsOutsideOpenQuery: [...new Set(windowsOutsideOpenQuery)],
          actionsSheetPresent,
        }
      : {}),
  };
}
