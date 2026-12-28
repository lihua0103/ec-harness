/** 执行域 ProjectProfile 十字段候选抽取（PRJ-01/02/03）。
 *
 *  纯函数：只消费已获使用授权的方案/ALS 经现有读取器读出的结果
 *  （readProtocol 的 ProtocolResult / readInputWorkbook 的 InputSheetRead），
 *  不打开路径、不访问文件系统、不调用知识库或档案登记入口、不接受调用方自报属性。
 *  - 来源摘要仅为读取器返回的候选元数据，只校验 sha256 格式，缺失或非法即结构拒绝；
 *    格式合法不等于可信，本函数不重算来源内容，可信性须由调用方只接真实授权读件的实算结果保证；
 *  - 仅按中英明确标签+值抽取，不做临床推断，不凑齐未知；
 *  - 无文本层、行窗口、截断页/缺内容页与读取告警不当作完整，降置信并标待确认；
 *  - 冲突不择一：value=null，保留双定位+摘要，needsConfirmation=true，输出不带冲突明文；
 *  - 未证实候选（右邻被后续单元格/其他标签跟随、右邻与下邻不同、右邻是标签、邻接路径跨隐藏行/列）不写 value：
 *    value=null、confidence=0、needsConfirmation=true，候选定位+摘要入顶层 pending（不带明文），
 *    与已证实并存时 value 只取已证实、未证实入 pending，不制造 conflicts；孤立单个右邻仍按已证实；
 *  - 全部新抽只进草稿（status='draft'），低于阈值或未知一律 needsConfirmation=true；
 *  - 支持任意 EDC 族，不默认 Rave；人工模板/QC/基线不在输入类型内。 */
import { DvpError } from './parse.js';
import type { ProtocolResult } from './protocol.js';
import type { InputSheetRead } from './inputs.js';

/** 档案固定十字段键，顺序与平台档案对象一致（PRJ-01）。 */
export const PROFILE_EXTRACT_FIELD_KEYS = [
  'edcFamily',
  'edcVersion',
  'studyType',
  'phase',
  'design',
  'visitStructureSummary',
  'therapeuticArea',
  'deliveryLanguage',
  'protocolVersion',
  'alsVersion',
] as const;

export type ProfileExtractFieldKey = (typeof PROFILE_EXTRACT_FIELD_KEYS)[number];

/** 证据：定位（方案页码或 ALS 单元格）与来源读取器返回的候选摘要元数据；不含原文。
 *  digest 只作候选元数据（仅校验格式），不宣称已验真。 */
export interface ProfileExtractEvidence {
  readonly kind: 'protocol' | 'als';
  readonly locator: string;
  readonly digest: string;
}

/** 单个字段候选：未知保持 null；低置信、未知、冲突一律待确认。 */
export interface ProfileExtractField {
  readonly value: string | null;
  readonly confidence: number;
  readonly needsConfirmation: boolean;
  readonly evidence: readonly ProfileExtractEvidence[];
}

export type ProfileExtractFields = Readonly<Record<ProfileExtractFieldKey, ProfileExtractField>>;

/** 未证实候选原因码：结构上无法确认邻接单元格就是该标签的值，不猜语义。 */
export type ProfilePendingReason =
  | 'ALS_NEIGHBOR_FOLLOWED_BY_CELL'
  | 'ALS_NEIGHBOR_ROW_HEADER'
  | 'ALS_MULTIPLE_CANDIDATES'
  | 'ALS_NEIGHBOR_IS_LABEL'
  | 'ALS_NEIGHBOR_CROSSES_HIDDEN';

/** 未证实候选：镜像 conflicts，只报键、原因与候选定位+摘要，不带明文值。 */
export interface ProfilePendingCandidate {
  readonly key: ProfileExtractFieldKey;
  readonly reason: ProfilePendingReason;
  readonly evidence: readonly ProfileExtractEvidence[];
}

/** 与平台现行阈值一致的缺省置信度阈值 0.8。 */
export const PROFILE_EXTRACT_DEFAULT_THRESHOLD = 0.8;
export const PROFILE_EXTRACT_STATUS = 'draft' as const;

export interface ProfileExtractionInput {
  /** 已授权方案的 readProtocol 结果（含读取器实算 sha256 与逐页文本）。 */
  readonly protocols?: readonly ProtocolResult[];
  /** 已授权 ALS 的 readInputWorkbook 单 sheet 读取结果（含读取器实算 sha256 与单元格）。 */
  readonly alsSheets?: readonly InputSheetRead[];
  readonly threshold?: number;
}

export interface ProfileExtractionResult {
  readonly status: typeof PROFILE_EXTRACT_STATUS;
  readonly fields: ProfileExtractFields;
  /** 存在多来源不同取值冲突的字段键（只报键，不带明文值）。 */
  readonly conflicts: readonly ProfileExtractFieldKey[];
  /** 未证实候选（只报键/原因/候选定位+摘要，不带明文值）；对应字段不写 value。 */
  readonly pending: readonly ProfilePendingCandidate[];
  readonly notices: readonly string[];
}

const BASE_CONFIDENCE = 0.9;
const DEGRADED_CONFIDENCE = 0.5;
const CONFLICT_CONFIDENCE = 0.4;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const CELL_REF_PATTERN = /^([A-Za-z]+)([1-9][0-9]*)$/;
const INLINE_LABEL_PATTERN = /^([^:：\n]{1,80})[:：]\s*(.+)$/;
/** readProtocol 正常读取也会附带的基线 notices；其余 notice 均视为不完整信号。 */
const PROTOCOL_BASELINE_NOTICE_PREFIXES: readonly string[] = ['TEXT_LAYER_ONLY', 'CANDIDATE'];

/** 明确中英标签 → 十字段键；只认完整标签，不做子串猜测。 */
const LABEL_ENTRIES: ReadonlyArray<readonly [string, ProfileExtractFieldKey]> = [
  ['edc family', 'edcFamily'],
  ['edc system', 'edcFamily'],
  ['edc 系统', 'edcFamily'],
  ['edc 族', 'edcFamily'],
  ['edc version', 'edcVersion'],
  ['edc 版本', 'edcVersion'],
  ['study type', 'studyType'],
  ['研究类型', 'studyType'],
  ['phase', 'phase'],
  ['study phase', 'phase'],
  ['研究分期', 'phase'],
  ['试验分期', 'phase'],
  ['study design', 'design'],
  ['研究设计', 'design'],
  ['试验设计', 'design'],
  ['visit structure', 'visitStructureSummary'],
  ['visit structure summary', 'visitStructureSummary'],
  ['访视结构', 'visitStructureSummary'],
  ['访视结构摘要', 'visitStructureSummary'],
  ['therapeutic area', 'therapeuticArea'],
  ['治疗领域', 'therapeuticArea'],
  ['适应症领域', 'therapeuticArea'],
  ['delivery language', 'deliveryLanguage'],
  ['交付语言', 'deliveryLanguage'],
  ['交付语种', 'deliveryLanguage'],
  ['protocol version', 'protocolVersion'],
  ['方案版本', 'protocolVersion'],
  ['als version', 'alsVersion'],
  ['als 版本', 'alsVersion'],
];

const LABEL_MAP: ReadonlyMap<string, ProfileExtractFieldKey> = new Map(LABEL_ENTRIES);

interface Occurrence {
  readonly key: ProfileExtractFieldKey;
  readonly value: string;
  readonly norm: string;
  readonly confidence: number;
  readonly needsConfirmation: boolean;
  readonly evidence: ProfileExtractEvidence;
}

function normalizeLabel(text: string): string {
  return text
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s:：]+$/, '') // 去尾冒号后再 trim：'EDC Version :' 与 'EDC Version' 等价
    .trim()
    .toLowerCase();
}

function normalizeValue(text: string): string {
  return text.replace(/\u3000/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 值清洗：含 U+FFFD（字形缺失占位）视为不可用，不拿残缺文本充当抽取结果。 */
function cleanValue(raw: string): string | null {
  if (raw.includes('\uFFFD')) return null;
  const cleaned = raw.replace(/\u3000/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned === '' ? null : cleaned;
}

function parseInlineLabel(text: string): { key: ProfileExtractFieldKey; value: string } | null {
  const match = INLINE_LABEL_PATTERN.exec(text.trim());
  if (!match) return null;
  const key = LABEL_MAP.get(normalizeLabel(match[1]));
  if (!key) return null;
  const value = match[2].trim();
  return value === '' ? null : { key, value };
}

/** 标签单元格（整格为标签或含内联 label: value）不得被当作相邻值。 */
function isLabelCell(text: string): boolean {
  if (LABEL_MAP.has(normalizeLabel(text))) return true;
  return text.split(/\r?\n/).some((line) => parseInlineLabel(line) !== null);
}

function requireDigest(value: unknown, where: string): string {
  if (typeof value !== 'string' || !DIGEST_PATTERN.test(value)) {
    throw new DvpError('PROFILE_SOURCE_DIGEST_INVALID', `${where}: 缺少或非法来源 sha256（仅校验格式；可信性须由调用方只接真实授权读件实算摘要保证）`);
  }
  return value;
}

function checkThreshold(threshold: number): void {
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new DvpError('PROFILE_EXTRACT_THRESHOLD_INVALID', 'threshold 必须在 [0,1] 内');
  }
}

function requireNonNegInt(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new DvpError('PROFILE_SOURCE_STATS_INVALID', `${where} 非法：须为非负安全整数`);
  }
  return value;
}

function requireStringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new DvpError('PROFILE_SOURCE_INCOMPLETE_INVALID', `${where} 须为字符串数组：不完整信号无法核对`);
  }
  return value as string[];
}

/** stats 内的字符串数组（如 fontsWithoutToUnicode）：畸形按 stats 码受控拒绝。 */
function requireStatsStringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new DvpError('PROFILE_SOURCE_STATS_INVALID', `${where} 非法：须为字符串数组`);
  }
  return value as string[];
}

/** ALS 隐藏行/列与行窗口形状校验：畸形不静默当空，按既有码受控拒绝。 */
function requireNonNegIntArray(value: unknown, where: string): number[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0)) {
    throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', `${where} 非法：须为非负整数数组`);
  }
  return value as number[];
}

function requireHiddenColumnRanges(value: unknown, where: string): Array<{ min: number; max: number }> {
  if (!Array.isArray(value)) {
    throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', `${where} 非法：须为 {min,max} 区间数组`);
  }
  const ranges: Array<{ min: number; max: number }> = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', `${where} 非法：区间须为 {min,max}`);
    }
    const { min, max } = item as { min?: unknown; max?: unknown };
    if (typeof min !== 'number' || !Number.isSafeInteger(min) || min < 0
      || typeof max !== 'number' || !Number.isSafeInteger(max) || max < min) {
      throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', `${where} 非法：区间 min/max 须为非负整数且 min <= max`);
    }
    ranges.push({ min, max });
  }
  return ranges;
}

function requireWindow(value: unknown): { startRow: number; endRow: number } | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DvpError('PROFILE_SOURCE_INCOMPLETE_INVALID', 'als.window 非法：须为 null 或 {startRow,endRow}');
  }
  const { startRow, endRow } = value as { startRow?: unknown; endRow?: unknown };
  if (typeof startRow !== 'number' || !Number.isSafeInteger(startRow) || startRow < 1
    || typeof endRow !== 'number' || !Number.isSafeInteger(endRow) || endRow < startRow) {
    throw new DvpError('PROFILE_SOURCE_INCOMPLETE_INVALID', 'als.window 非法：startRow/endRow 须为 ≥1 整数且 endRow ≥ startRow');
  }
  return { startRow, endRow };
}

/** 完整的不完整信号（对齐 protocol.ts 的 stats/diagnostics/notices）；畸形 stats 受控拒绝。 */
function protocolIncomplete(result: ProtocolResult): { incomplete: boolean; reasons: string[] } {
  const stats = result.stats;
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) {
    throw new DvpError('PROFILE_SOURCE_STATS_INVALID', 'protocol.stats 缺失或非法：无法核对不完整信号');
  }
  const skippedPages = requireNonNegInt(result.skippedPages, 'protocol.skippedPages');
  const pages = requireNonNegInt(stats.pages, 'stats.pages');
  const truncatedPages = requireNonNegInt(stats.truncatedPages, 'stats.truncatedPages');
  const pagesWithoutContent = requireNonNegInt(stats.pagesWithoutContent, 'stats.pagesWithoutContent');
  const pagesWithMissingContent = requireNonNegInt(stats.pagesWithMissingContent, 'stats.pagesWithMissingContent');
  const inflateFailures = requireNonNegInt(stats.inflateFailures, 'stats.inflateFailures');
  const objectStreamFailures = requireNonNegInt(stats.objectStreamFailures, 'stats.objectStreamFailures');
  const unmappedGlyphs = requireNonNegInt(stats.unmappedGlyphs, 'stats.unmappedGlyphs');
  const fontsWithoutToUnicode = requireStatsStringArray(stats.fontsWithoutToUnicode, 'stats.fontsWithoutToUnicode');
  if (stats.declaredPages !== null) requireNonNegInt(stats.declaredPages, 'stats.declaredPages');
  const diagnostics = requireStringArray(result.diagnostics, 'protocol.diagnostics');
  const notices = requireStringArray(result.notices, 'protocol.notices');
  const reasons: string[] = [];
  if (skippedPages > 0) reasons.push('skippedPages');
  if (truncatedPages > 0) reasons.push('truncatedPages');
  if (pagesWithoutContent > 0) reasons.push('pagesWithoutContent');
  if (pagesWithMissingContent > 0) reasons.push('pagesWithMissingContent');
  if (pages !== result.pages.length) reasons.push('pagesWindowOrMissing');
  if (stats.declaredPages !== null && stats.declaredPages !== pages) reasons.push('declaredPages');
  if (inflateFailures > 0) reasons.push('inflateFailures');
  if (objectStreamFailures > 0) reasons.push('objectStreamFailures');
  if (unmappedGlyphs > 0) reasons.push('unmappedGlyphs');
  if (fontsWithoutToUnicode.length > 0) reasons.push('fontsWithoutToUnicode');
  if (diagnostics.length > 0) reasons.push('diagnostics');
  if (notices.some((notice) => !PROTOCOL_BASELINE_NOTICE_PREFIXES.some((prefix) => notice.startsWith(prefix)))) {
    reasons.push('notices');
  }
  return { incomplete: reasons.length > 0, reasons };
}

function collectProtocolOccurrences(
  result: ProtocolResult,
  occurrences: Occurrence[],
  notices: Set<string>,
): void {
  if (!result || typeof result !== 'object') {
    throw new DvpError('PROFILE_SOURCE_KIND_INVALID', 'protocol 材料必须是 readProtocol 的返回值');
  }
  const digest = requireDigest(result.sha256, 'protocol');
  if (!Array.isArray(result.pages)) {
    throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', 'protocol.pages 缺失：无法定位页码');
  }
  const completeness = protocolIncomplete(result);
  const incomplete = completeness.incomplete;
  if (incomplete) {
    notices.add(`PROTOCOL_INCOMPLETE_TEXT:${completeness.reasons.join(',')}:存在不完整信号，已降置信并标待确认`);
  }
  if (result.pages.every((page) => !page || page.chars === 0)) {
    notices.add('PROTOCOL_NO_TEXT_LAYER:无文本层，不做 OCR，相关字段保留未知');
  }
  for (const page of result.pages) {
    if (!page || !Number.isSafeInteger(page.page) || page.page < 1) {
      throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', 'protocol page 页码非法：无法生成定位');
    }
    if (typeof page.text !== 'string' || typeof page.chars !== 'number') {
      throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', `page:${page.page} 文本缺失：无法抽取`);
    }
    if (page.chars === 0 || page.text.trim() === '') continue;
    const locator = `page:${page.page}`;
    for (const line of page.text.split(/\r?\n/)) {
      const parsed = parseInlineLabel(line);
      if (!parsed) continue;
      const value = cleanValue(parsed.value);
      if (value === null) continue;
      occurrences.push({
        key: parsed.key,
        value,
        norm: normalizeValue(value),
        confidence: incomplete ? DEGRADED_CONFIDENCE : BASE_CONFIDENCE,
        needsConfirmation: incomplete,
        evidence: { kind: 'protocol', locator, digest },
      });
    }
  }
}

function cellCoord(ref: string): { col: number; row: number } | null {
  const match = CELL_REF_PATTERN.exec(ref.trim());
  if (!match) return null;
  let col = 0;
  for (const ch of match[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col, row: Number(match[2]) };
}

interface CellEntry {
  readonly ref: string;
  readonly value: string;
  readonly coord: { col: number; row: number };
}

interface PendingEntry {
  readonly key: ProfileExtractFieldKey;
  readonly reason: ProfilePendingReason;
  readonly evidence: ProfileExtractEvidence[];
}

function collectAlsOccurrences(
  sheetRead: InputSheetRead,
  occurrences: Occurrence[],
  pendingEntries: PendingEntry[],
  notices: Set<string>,
): void {
  if (!sheetRead || typeof sheetRead !== 'object') {
    throw new DvpError('PROFILE_SOURCE_KIND_INVALID', 'ALS 材料必须是 readInputWorkbook 的 sheet 读取结果');
  }
  if (sheetRead.kind !== 'sheet') {
    throw new DvpError('PROFILE_SOURCE_KIND_INVALID', 'ALS 材料是 inventory（无单元格定位），须先按 sheet 读取');
  }
  const digest = requireDigest(sheetRead.sha256, 'als');
  const sheet = sheetRead.sheet;
  if (!sheet || typeof sheet.name !== 'string' || sheet.name.trim() === '') {
    throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', 'ALS sheet 名称缺失：无法生成定位');
  }
  if (!Array.isArray(sheetRead.cells)) {
    throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', 'ALS cells 缺失：无法定位单元格');
  }
  // 形状严格校验（对齐 readInputWorkbook 合法返回）：先于可见性判断，隐藏 sheet 的畸形输入同样受控拒绝。
  const window = requireWindow(sheetRead.window);
  const warnings = requireStringArray(sheetRead.warnings, 'als.warnings');
  const hiddenRowList = requireNonNegIntArray(sheetRead.hiddenRows, 'als.hiddenRows');
  const hiddenColumnRanges = requireHiddenColumnRanges(sheetRead.hiddenColumns, 'als.hiddenColumns');
  if (sheet.visibility !== 'visible') {
    notices.add('ALS_HIDDEN_SHEET_SKIPPED:隐藏 sheet 不参与抽取');
    return;
  }
  const sheetName = sheet.name.trim();
  const hiddenRows = new Set(hiddenRowList);
  const hiddenColumns = hiddenColumnRanges;
  const incomplete = window !== null || warnings.length > 0;
  if (incomplete) notices.add('ALS_SHEET_INCOMPLETE:行窗口或读取告警，已降置信并标待确认');
  const byRow = new Map<number, CellEntry[]>();
  const hiddenByRow = new Map<number, CellEntry[]>();
  for (const cell of sheetRead.cells) {
    if (!cell || typeof cell.ref !== 'string') {
      throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', 'ALS 单元格缺少 ref：无法定位');
    }
    const coord = cellCoord(cell.ref);
    if (!coord) {
      throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', `ALS 单元格 ref 非法：${cell.ref}`);
    }
    const hidden = hiddenRows.has(coord.row)
      || hiddenColumns.some((range) => coord.col >= range.min && coord.col <= range.max);
    const value = typeof cell.value === 'string' ? cell.value : '';
    if (hidden) {
      // 隐藏单元格不参与抽取，但保留非空隐藏格以检测邻接路径是否跨隐藏内容（跨隐藏不判已证实）。
      if (value.trim() !== '') {
        const hiddenList = hiddenByRow.get(coord.row) ?? [];
        hiddenList.push({ ref: cell.ref.trim(), value, coord });
        hiddenByRow.set(coord.row, hiddenList);
      }
      continue;
    }
    const list = byRow.get(coord.row) ?? [];
    list.push({ ref: cell.ref.trim(), value, coord });
    byRow.set(coord.row, list);
  }
  for (const list of byRow.values()) list.sort((a, b) => a.coord.col - b.coord.col);
  for (const list of hiddenByRow.values()) list.sort((a, b) => a.coord.col - b.coord.col);
  const cellEvidence = (entry: CellEntry): ProfileExtractEvidence => ({
    kind: 'als', locator: `${sheetName}!${entry.ref}`, digest,
  });
  const push = (key: ProfileExtractFieldKey, rawValue: string, ref: string): void => {
    const value = cleanValue(rawValue);
    if (value === null) return;
    if (!cellCoord(ref)) {
      throw new DvpError('PROFILE_SOURCE_LOCATOR_INVALID', `ALS 值单元格 ref 非法：${ref}`);
    }
    occurrences.push({
      key,
      value,
      norm: normalizeValue(value),
      confidence: incomplete ? DEGRADED_CONFIDENCE : BASE_CONFIDENCE,
      needsConfirmation: incomplete,
      evidence: { kind: 'als', locator: `${sheetName}!${ref}`, digest },
    });
  };
  const addPending = (key: ProfileExtractFieldKey, reason: ProfilePendingReason, cells: readonly CellEntry[]): void => {
    pendingEntries.push({ key, reason, evidence: cells.map(cellEvidence) });
  };
  for (const entries of byRow.values()) {
    for (const entry of entries) {
      if (entry.value.trim() === '') continue; // 公式单元格 value 为空，不取公式文本充当值
      for (const line of entry.value.split(/\r?\n/)) {
        const parsed = parseInlineLabel(line);
        if (parsed) push(parsed.key, parsed.value, entry.ref);
      }
      const exactKey = LABEL_MAP.get(normalizeLabel(entry.value));
      if (!exactKey) continue;
      // 标签右邻（同行更大列的首个非空单元格）、下邻（同列紧邻下一行 row+1 首个非空单元格）。
      // B 仅取 row+1：空行间隔不向下扫描、不记 pending（既有边界，不改行为）。
      // 机械判定、不猜语义：结构上唯一且无歧义才写 value；否则只入 pending，不误伤孤立合法值。
      const right = entries.find((candidate) => candidate.coord.col > entry.coord.col && candidate.value.trim() !== '');
      const belowRaw = (byRow.get(entry.coord.row + 1) ?? [])
        .find((candidate) => candidate.coord.col === entry.coord.col && candidate.value.trim() !== '');
      const below = belowRaw && !isLabelCell(belowRaw.value) ? belowRaw : undefined;
      const hiddenRight = (hiddenByRow.get(entry.coord.row) ?? [])
        .filter((candidate) => candidate.coord.col > entry.coord.col);
      const hiddenBelow = (hiddenByRow.get(entry.coord.row + 1) ?? [])
        .find((candidate) => candidate.coord.col === entry.coord.col);
      if (right) {
        if (isLabelCell(right.value)) {
          addPending(exactKey, 'ALS_NEIGHBOR_IS_LABEL', [right]);
          continue;
        }
        const rightValue = cleanValue(right.value);
        if (rightValue === null) continue;
        // 标签到候选的路径（R 同行向右 / B 同列向下）经过隐藏行/列单元格：不把可见格判已证实。
        const hiddenOnPath = hiddenRight.some((candidate) => candidate.coord.col < right.coord.col)
          || hiddenBelow !== undefined;
        if (hiddenOnPath) {
          addPending(exactKey, 'ALS_NEIGHBOR_CROSSES_HIDDEN', [right]);
          continue;
        }
        // 右邻右侧同行还有其他非空单元格：右邻未必是该标签的值（未知表头/说明文本/后续列）。
        const following = entries.filter((candidate) => candidate.coord.col > right.coord.col && candidate.value.trim() !== '');
        if (following.length > 0) {
          const rowHeader = following.some((candidate) => isLabelCell(candidate.value));
          if (rowHeader) addPending(exactKey, 'ALS_NEIGHBOR_ROW_HEADER', [right]);
          else addPending(exactKey, 'ALS_NEIGHBOR_FOLLOWED_BY_CELL', [right]);
          continue;
        }
        const belowValue = below ? cleanValue(below.value) : null;
        if (below && belowValue !== null && normalizeValue(belowValue) !== normalizeValue(rightValue)) {
          addPending(exactKey, 'ALS_MULTIPLE_CANDIDATES', [right, below]);
          continue;
        }
        push(exactKey, right.value, right.ref);
        continue;
      }
      // 无可见右邻：右侧/下一行同列的隐藏非空格按跨隐藏候选记录，不静默丢弃。
      if (hiddenRight.length > 0) {
        addPending(exactKey, 'ALS_NEIGHBOR_CROSSES_HIDDEN', [hiddenRight[0]]);
        continue;
      }
      if (hiddenBelow) {
        addPending(exactKey, 'ALS_NEIGHBOR_CROSSES_HIDDEN', [hiddenBelow]);
        continue;
      }
      if (!below) continue;
      const belowValue = cleanValue(below.value);
      if (belowValue === null) continue;
      // 下邻所在行其他已知/内联标签仅看候选右侧（col > below.col）：左侧/起源标签不计行头。
      const belowRowHeader = (byRow.get(entry.coord.row + 1) ?? [])
        .some((candidate) => candidate.coord.col > below.coord.col
          && candidate.value.trim() !== '' && isLabelCell(candidate.value));
      if (belowRowHeader) {
        addPending(exactKey, 'ALS_NEIGHBOR_ROW_HEADER', [below]);
        continue;
      }
      push(exactKey, below.value, below.ref);
    }
  }
}

function dedupeEvidence(list: readonly ProfileExtractEvidence[]): ProfileExtractEvidence[] {
  const seen = new Set<string>();
  const out: ProfileExtractEvidence[] = [];
  for (const entry of list) {
    const key = `${entry.kind}|${entry.locator}|${entry.digest}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/** 入口：从已授权来源的读取结果产出十字段草稿候选。不读路径、不调登记、不接收用户填写属性。 */
export function extractProfileCandidates(input: ProfileExtractionInput = {}): ProfileExtractionResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new DvpError('PROFILE_EXTRACT_INPUT_INVALID', '输入必须是材料结果对象');
  }
  const threshold = input.threshold ?? PROFILE_EXTRACT_DEFAULT_THRESHOLD;
  checkThreshold(threshold);
  const protocols = input.protocols ?? [];
  const alsSheets = input.alsSheets ?? [];
  if (!Array.isArray(protocols) || !Array.isArray(alsSheets)) {
    throw new DvpError('PROFILE_EXTRACT_INPUT_INVALID', 'protocols/alsSheets 必须是数组');
  }
  const occurrences: Occurrence[] = [];
  const pendingEntries: PendingEntry[] = [];
  const notices = new Set<string>([
    'CANDIDATE_ONLY:结果为候选，须业务审核',
    'DRAFT_ONLY:全部新抽只进草稿，不用于绑定收窄、路由或任何判定',
    'DIGEST_CANDIDATE_METADATA:evidence.digest 仅为来源读取器返回的候选元数据，只校验 sha256 格式、不重算来源内容，不宣称可信',
  ]);
  for (const protocol of protocols) collectProtocolOccurrences(protocol, occurrences, notices);
  for (const sheet of alsSheets) collectAlsOccurrences(sheet, occurrences, pendingEntries, notices);

  const fields: Partial<Record<ProfileExtractFieldKey, ProfileExtractField>> = {};
  const conflicts: ProfileExtractFieldKey[] = [];
  const pending: ProfilePendingCandidate[] = [];
  for (const key of PROFILE_EXTRACT_FIELD_KEYS) {
    const found = occurrences.filter((occurrence) => occurrence.key === key);
    const pendingForKey = pendingEntries.filter((entry) => entry.key === key);
    // 未证实候选按 (key, reason) 归并：镜像 conflicts，只报键/原因/候选定位+摘要，不带明文。
    const pendingByReason = new Map<ProfilePendingReason, ProfileExtractEvidence[]>();
    for (const entry of pendingForKey) {
      const list = pendingByReason.get(entry.reason) ?? [];
      list.push(...entry.evidence);
      pendingByReason.set(entry.reason, list);
    }
    for (const [reason, evidence] of pendingByReason) {
      pending.push({ key, reason, evidence: dedupeEvidence(evidence) });
      notices.add(`PROFILE_PENDING:${key}:${reason}`);
    }
    if (found.length === 0) {
      const pendingEvidence = dedupeEvidence(pendingForKey.flatMap((entry) => entry.evidence));
      fields[key] = {
        value: null,
        confidence: 0,
        needsConfirmation: true,
        evidence: pendingEvidence,
      };
      continue;
    }
    const norms = new Set(found.map((occurrence) => occurrence.norm));
    if (norms.size > 1) {
      conflicts.push(key);
      notices.add(`PROFILE_CONFLICT:${key}:多来源取值冲突，保留全部定位与摘要，不择一、不判定`);
      fields[key] = {
        value: null,
        confidence: CONFLICT_CONFIDENCE,
        needsConfirmation: true,
        evidence: dedupeEvidence(found.map((occurrence) => occurrence.evidence)),
      };
      continue;
    }
    let confidence = 0;
    for (const occurrence of found) {
      if (occurrence.confidence > confidence) confidence = occurrence.confidence;
    }
    fields[key] = {
      value: found[0].value,
      confidence,
      needsConfirmation: confidence < threshold || found.some((occurrence) => occurrence.needsConfirmation),
      evidence: dedupeEvidence(found.map((occurrence) => occurrence.evidence)),
    };
  }
  return {
    status: PROFILE_EXTRACT_STATUS,
    fields: fields as ProfileExtractFields,
    conflicts,
    pending,
    notices: [...notices],
  };
}
