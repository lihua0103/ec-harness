/** ALS 工作簿统一读取器：按内容嗅探 Rave SpreadsheetML（A 类）与新导出 xlsx（B/C 类），统一映射为 AlsDesign。
 *  - 嗅探不看扩展名：去掉 UTF-8 BOM 与前导空白后以 `<?xml` 或 `<Workbook` 开头即 SpreadsheetML。
 *  - A 类优先复用 rave 适配器的解析结果，并用 xls.ts 的网格补 DraftFieldName/Ordinal 等适配器未携带的列；
 *    适配器不可用时退回网格映射并记 warnings。
 *  - B/C 类用 @ec-clinical/platform-workbook 逐 sheet 读取，按表头名（大小写不敏感、去空白）取列；
 *    字段均来自 DataStructure，B 的访视关系取 EventForm，C 取 Forms.EventOID；码表取 CodeList+CodeListItems。
 *  - 缺字段级 sheet（Fields/DataStructure）时 format=export-unknown 并保留已读部分；完全打不开抛 ALS_WORKBOOK_UNREADABLE。 */
import { createHash } from 'node:crypto';
import { Workbook, WorkbookError, type Sheet } from '@ec-clinical/platform-workbook';
import { EdcBuildError } from '../errors.js';
import { raveAdapter } from '../edc/rave/adapter.js';
import { parseSpreadsheetML, type SheetGrid } from '../edc/rave/xls.js';
import type { BuildSpec } from './build-spec.js';
import type {
  AlsDesign,
  AlsDictionary,
  AlsDictionaryEntry,
  AlsField,
  AlsFolder,
  AlsFormat,
  AlsForm,
  AlsMatrix,
  AlsSource,
} from './als-design.js';

const UNREADABLE_CODE = 'ALS_WORKBOOK_UNREADABLE';
const XML_SNIFF_BYTES = 512;
const DATA_STRUCTURE_KEY_COLUMNS = [
  'FormOID', 'SASFieldName', 'ItemName', 'DataFormat', 'DisplayMode', 'CodeListOID', 'UnitGroupOID', 'Active', 'Required',
] as const;

interface Table { sheet: string; headers: string[]; rows: string[][] }
type SheetReader = (name: string) => Promise<Table | null>;

/** 公开入口：嗅探格式后分派到 SpreadsheetML 或 xlsx 读取。xlsx 读取依赖异步 Workbook，故返回 Promise。 */
export async function readAlsWorkbook(input: Uint8Array, options: { fileName?: string } = {}): Promise<AlsDesign> {
  const source = sourceOf(input, options.fileName);
  const warnings: string[] = [];
  if (looksLikeSpreadsheetMl(input)) return readSpreadsheetMl(input, source, warnings);
  return readExportWorkbook(input, source, warnings);
}

function unreadable(error: unknown): EdcBuildError {
  const reason = error instanceof Error ? error.message : String(error);
  return new EdcBuildError(UNREADABLE_CODE, `无法打开 ALS 工作簿：${reason}`);
}

function sourceOf(input: Uint8Array, fileName?: string): AlsSource {
  const sha256 = createHash('sha256').update(input).digest('hex');
  return { ...(fileName !== undefined ? { fileName } : {}), bytes: input.byteLength, sha256 };
}

/** 去掉 UTF-8 BOM 与前导空白后以 `<?xml` 或 `<Workbook` 开头即 SpreadsheetML（不看扩展名）。 */
function looksLikeSpreadsheetMl(input: Uint8Array): boolean {
  const head = stripXmlPreamble(input.subarray(0, XML_SNIFF_BYTES)).toString('utf8');
  return head.startsWith('<?xml') || /^<Workbook(?:\s|>)/.test(head);
}

/** XML 声明必须位于文档开头：去掉 UTF-8 BOM 与前导空白后再交给解析器。 */
function stripXmlPreamble(input: Uint8Array): Buffer {
  let offset = 0;
  if (input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) offset = 3;
  while (offset < input.length) {
    const byte = input[offset];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) offset += 1;
    else break;
  }
  return Buffer.from(input.subarray(offset));
}

function normalizeHeader(value: string | undefined): string {
  return String(value ?? '').replace(/\s+/g, '').toLowerCase();
}

function textOrNull(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeBoolean(value: string | undefined): boolean | null {
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === 'y' || normalized === 'yes' || normalized === 'true' || normalized === '1') return true;
  if (normalized === 'n' || normalized === 'no' || normalized === 'false' || normalized === '0') return false;
  return null;
}

function normalizeOrdinal(value: string | undefined): number | null {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function columnIndex(table: Table, header: string): number {
  return table.headers.indexOf(normalizeHeader(header));
}

function cell(row: string[], index: number): string {
  if (index < 0 || !row) return '';
  return (row[index] ?? '').trim();
}

function requireColumns(table: Table, headers: readonly string[], warnings: string[]): boolean {
  let complete = true;
  for (const header of headers) {
    if (columnIndex(table, header) < 0) {
      warnings.push(`${table.sheet}: missing column ${header}`);
      complete = false;
    }
  }
  return complete;
}

// ---------- SpreadsheetML（A 类） ----------

async function readSpreadsheetMl(input: Uint8Array, source: AlsSource, warnings: string[]): Promise<AlsDesign> {
  const xmlBuffer = stripXmlPreamble(input);
  let grid: SheetGrid;
  try {
    grid = parseSpreadsheetML(xmlBuffer);
  } catch (error) {
    throw unreadable(error);
  }
  const hasFields = hasGridHeader(grid, 'Fields');
  for (const name of ['Forms', 'Fields', 'Folders']) {
    if (!hasGridHeader(grid, name)) warnings.push(`spreadsheet-ml: missing sheet ${name}`);
  }
  const hasMatrix = Object.keys(grid).some((name) => /^Matrix\d+#/.test(name) && hasGridHeader(grid, name));
  if (!hasMatrix) warnings.push('spreadsheet-ml: missing matrix sheet (Matrix<N>#<OID>)');
  const format: AlsFormat = hasFields ? 'spreadsheet-ml' : 'export-unknown';
  let spec: BuildSpec | null = null;
  if (hasFields && hasMatrix && hasGridHeader(grid, 'Forms') && hasGridHeader(grid, 'Folders')) {
    try {
      spec = await raveAdapter.parseTemplate(xmlBuffer);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`spreadsheet-ml: ${message}`);
    }
  }
  const mapped = spec ? mapSpreadsheetMlSpec(spec, grid) : mapSpreadsheetMlGrid(grid, warnings);
  return { format, source, ...mapped, warnings };
}

function hasGridHeader(grid: SheetGrid, name: string): boolean {
  const rows = grid[name];
  const header = rows?.[0];
  return Boolean(header?.some((value) => (value ?? '').trim() !== ''));
}

function gridTable(grid: SheetGrid, name: string): Table | null {
  const rows = grid[name];
  if (!rows || !rows.length) return null;
  const rawHeader = rows[0] ?? [];
  const headers = rawHeader.map((value) => normalizeHeader(value));
  while (headers.length && headers[headers.length - 1] === '') headers.pop();
  if (!headers.some(Boolean)) return null;
  const body = rows.slice(1).filter((row) => row?.some((value) => (value ?? '').trim() !== '') ?? false);
  return { sheet: name, headers, rows: body };
}

interface FormGridInfo { ordinal: number | null; active: boolean | null; isLog: boolean | null }
interface FieldGridInfo { ordinal: number | null; label: string | null }

function collectFormGridInfo(grid: SheetGrid): Map<string, FormGridInfo> {
  const table = gridTable(grid, 'Forms');
  const info = new Map<string, FormGridInfo>();
  if (!table) return info;
  const oidColumn = columnIndex(table, 'OID');
  if (oidColumn < 0) return info;
  const ordinalColumn = columnIndex(table, 'Ordinal');
  const activeColumn = columnIndex(table, 'DraftFormActive');
  const isLogColumn = columnIndex(table, 'IsLog');
  const logDirectionColumn = columnIndex(table, 'LogDirection');
  for (const row of table.rows) {
    const oid = cell(row, oidColumn);
    if (!oid) continue;
    const isLog = isLogColumn >= 0
      ? normalizeBoolean(cell(row, isLogColumn))
      : logDirectionColumn >= 0 ? cell(row, logDirectionColumn) !== '' : null;
    info.set(oid, {
      ordinal: normalizeOrdinal(cell(row, ordinalColumn)),
      active: normalizeBoolean(cell(row, activeColumn)),
      isLog,
    });
  }
  return info;
}

function collectFieldGridInfo(grid: SheetGrid): Map<string, FieldGridInfo> {
  const table = gridTable(grid, 'Fields');
  const info = new Map<string, FieldGridInfo>();
  if (!table) return info;
  const formColumn = columnIndex(table, 'FormOID');
  const oidColumn = columnIndex(table, 'FieldOID');
  if (formColumn < 0 || oidColumn < 0) return info;
  const ordinalColumn = columnIndex(table, 'Ordinal');
  const labelColumn = columnIndex(table, 'DraftFieldName');
  for (const row of table.rows) {
    const formOid = cell(row, formColumn);
    const oid = cell(row, oidColumn);
    if (!formOid || !oid) continue;
    info.set(fieldKey(formOid, oid), {
      ordinal: normalizeOrdinal(cell(row, ordinalColumn)),
      label: textOrNull(cell(row, labelColumn)),
    });
  }
  return info;
}

function fieldKey(formOid: string, oid: string): string {
  return `${formOid}\u0000${oid}`;
}

function collectFolderOrdinals(grid: SheetGrid): Map<string, number | null> {
  const table = gridTable(grid, 'Folders');
  const ordinals = new Map<string, number | null>();
  if (!table) return ordinals;
  const oidColumn = columnIndex(table, 'OID');
  if (oidColumn < 0) return ordinals;
  const ordinalColumn = columnIndex(table, 'Ordinal');
  for (const row of table.rows) {
    const oid = cell(row, oidColumn);
    if (oid) ordinals.set(oid, normalizeOrdinal(cell(row, ordinalColumn)));
  }
  return ordinals;
}

function collectDictionaryOids(grid: SheetGrid): Map<string, string> {
  const table = gridTable(grid, 'DataDictionaries');
  const oids = new Map<string, string>();
  if (!table) return oids;
  const oidColumn = columnIndex(table, 'OID');
  const nameColumn = columnIndex(table, 'DataDictionaryName');
  const resolvedNameColumn = nameColumn >= 0 ? nameColumn : oidColumn >= 0 ? oidColumn : 0;
  for (const row of table.rows) {
    const name = cell(row, resolvedNameColumn) || cell(row, 0);
    if (!name) continue;
    oids.set(name, cell(row, oidColumn) || name);
  }
  return oids;
}

function collectFormFolders(matrices: AlsMatrix[]): Map<string, string[]> {
  const links = new Map<string, string[]>();
  for (const matrix of matrices) {
    for (const entry of matrix.formVisits) {
      const visits = links.get(entry.formOid) ?? [];
      for (const visit of entry.visits) if (!visits.includes(visit)) visits.push(visit);
      links.set(entry.formOid, visits);
    }
  }
  return links;
}

function mapSpecMatrices(spec: BuildSpec): AlsMatrix[] {
  const formOids = new Set(spec.forms.map((form) => form.oid));
  const matrices: AlsMatrix[] = [];
  for (const matrix of spec.matrices) {
    const header = matrix.grid?.header;
    if (!header?.length) continue;
    const visits = header.slice(1).map((value) => value.trim()).filter(Boolean);
    const formVisits: AlsMatrix['formVisits'] = [];
    for (const row of matrix.grid?.rows ?? []) {
      const formOid = cell(row, 0);
      if (!formOid || formOid === 'undefined' || !formOids.has(formOid)) continue;
      const marked = visits.filter((_, offset) => cell(row, offset + 1) !== '');
      formVisits.push({ formOid, visits: marked });
    }
    matrices.push({ name: matrix.name, visits, formVisits });
  }
  return matrices;
}

function mapGridMatrices(grid: SheetGrid, formOids: ReadonlySet<string>): AlsMatrix[] {
  const matrices: AlsMatrix[] = [];
  for (const [sheetName, rows] of Object.entries(grid)) {
    if (!/^Matrix\d+#/.test(sheetName) || !hasGridHeader(grid, sheetName)) continue;
    const rawHeader = rows[0] ?? [];
    const headers = Array.from({ length: rawHeader.length }, (_, index) => (rawHeader[index] ?? '').trim());
    const label = /^Matrix:\s*(.+)$/i.exec(headers[0] ?? '');
    const name = label?.[1]?.trim() || sheetName.replace(/^Matrix\d+#/, '');
    const visits = headers.slice(1).filter(Boolean);
    const formVisits: AlsMatrix['formVisits'] = [];
    for (const row of rows.slice(1)) {
      const formOid = cell(row, 0);
      if (!formOid || formOid === 'undefined' || (formOids.size && !formOids.has(formOid))) continue;
      const marked = visits.filter((_, offset) => cell(row, offset + 1) !== '');
      formVisits.push({ formOid, visits: marked });
    }
    matrices.push({ name, visits, formVisits });
  }
  return matrices;
}

function countGridChecks(grid: SheetGrid): number {
  return gridTable(grid, 'Checks')?.rows.length ?? 0;
}

function mapSpreadsheetMlSpec(spec: BuildSpec, grid: SheetGrid): Omit<AlsDesign, 'format' | 'source' | 'warnings'> {
  const formInfo = collectFormGridInfo(grid);
  const fieldInfo = collectFieldGridInfo(grid);
  const folderOrdinals = collectFolderOrdinals(grid);
  const dictionaryOids = collectDictionaryOids(grid);
  const matrices = mapSpecMatrices(spec);
  const formFolders = collectFormFolders(matrices);
  const forms: AlsForm[] = spec.forms.map((form) => {
    const info = formInfo.get(form.oid);
    return {
      oid: form.oid,
      name: form.name,
      folderOids: formFolders.get(form.oid) ?? [],
      active: info?.active ?? null,
      isLog: info?.isLog ?? null,
      ordinal: info?.ordinal ?? null,
    };
  });
  const fields: AlsField[] = [];
  for (const form of spec.forms) {
    for (const field of form.fields) {
      const info = fieldInfo.get(fieldKey(form.oid, field.oid));
      fields.push({
        formOid: form.oid,
        oid: field.oid,
        ordinal: info?.ordinal ?? null,
        label: info?.label ?? null,
        dataFormat: textOrNull(field.dataFormat),
        controlType: textOrNull(field.controlType),
        required: field.required ?? null,
        active: normalizeBoolean(field.fieldActive),
        dictionary: textOrNull(field.dictionary),
        unitDictionary: textOrNull(field.unit),
        variable: textOrNull(field.variableOid),
        sasLabel: textOrNull(field.sasLabel),
      });
    }
  }
  const folders: AlsFolder[] = spec.folders.map((folder) => ({
    oid: folder.oid,
    name: folder.name,
    ordinal: folderOrdinals.get(folder.oid) ?? null,
    eventType: null,
  }));
  const dictionaries: AlsDictionary[] = spec.dictionaries.map((dictionary) => ({
    oid: dictionaryOids.get(dictionary.name) ?? dictionary.name,
    name: dictionary.name,
    entries: dictionary.entries.map((entry) => ({
      codedValue: textOrNull(entry.codedData),
      userValue: textOrNull(entry.userDataString),
    })),
  }));
  return { folders, forms, fields, dictionaries, matrices, checkCount: countGridChecks(grid) };
}

function mapSpreadsheetMlGrid(grid: SheetGrid, warnings: string[]): Omit<AlsDesign, 'format' | 'source' | 'warnings'> {
  const folders = readGridFolders(grid, warnings);
  const forms = readGridForms(grid, warnings);
  const fields = readGridFields(grid, warnings);
  const dictionaries = readGridDictionaries(grid, warnings);
  const matrices = mapGridMatrices(grid, new Set(forms.map((form) => form.oid)));
  const formFolders = collectFormFolders(matrices);
  for (const form of forms) form.folderOids = formFolders.get(form.oid) ?? [];
  return { folders, forms, fields, dictionaries, matrices, checkCount: countGridChecks(grid) };
}

function readGridFolders(grid: SheetGrid, warnings: string[]): AlsFolder[] {
  const table = gridTable(grid, 'Folders');
  if (!table) return [];
  requireColumns(table, ['OID'], warnings);
  const oidColumn = columnIndex(table, 'OID');
  const nameColumn = columnIndex(table, 'FolderName');
  const ordinalColumn = columnIndex(table, 'Ordinal');
  const eventTypeColumn = columnIndex(table, 'EventType');
  const folders: AlsFolder[] = [];
  for (const row of table.rows) {
    const oid = cell(row, oidColumn);
    if (!oid) continue;
    folders.push({
      oid,
      name: cell(row, nameColumn),
      ordinal: normalizeOrdinal(cell(row, ordinalColumn)),
      eventType: textOrNull(cell(row, eventTypeColumn)),
    });
  }
  return folders;
}

function readGridForms(grid: SheetGrid, warnings: string[]): AlsForm[] {
  const table = gridTable(grid, 'Forms');
  if (!table) return [];
  requireColumns(table, ['OID'], warnings);
  const oidColumn = columnIndex(table, 'OID');
  const nameColumn = columnIndex(table, 'DraftFormName');
  const ordinalColumn = columnIndex(table, 'Ordinal');
  const activeColumn = columnIndex(table, 'DraftFormActive');
  const isLogColumn = columnIndex(table, 'IsLog');
  const logDirectionColumn = columnIndex(table, 'LogDirection');
  const forms: AlsForm[] = [];
  for (const row of table.rows) {
    const oid = cell(row, oidColumn);
    if (!oid) continue;
    const isLog = isLogColumn >= 0
      ? normalizeBoolean(cell(row, isLogColumn))
      : logDirectionColumn >= 0 ? cell(row, logDirectionColumn) !== '' : null;
    forms.push({
      oid,
      name: cell(row, nameColumn) || oid,
      folderOids: [],
      active: normalizeBoolean(cell(row, activeColumn)),
      isLog,
      ordinal: normalizeOrdinal(cell(row, ordinalColumn)),
    });
  }
  return forms;
}

function readGridFields(grid: SheetGrid, warnings: string[]): AlsField[] {
  const table = gridTable(grid, 'Fields');
  if (!table) return [];
  requireColumns(table, ['FormOID', 'FieldOID'], warnings);
  const formColumn = columnIndex(table, 'FormOID');
  const oidColumn = columnIndex(table, 'FieldOID');
  const ordinalColumn = columnIndex(table, 'Ordinal');
  const labelColumn = columnIndex(table, 'DraftFieldName');
  const activeColumn = columnIndex(table, 'DraftFieldActive');
  const variableColumn = columnIndex(table, 'VariableOID');
  const formatColumn = columnIndex(table, 'DataFormat');
  const dictionaryColumn = columnIndex(table, 'DataDictionaryName');
  const unitDictionaryColumn = columnIndex(table, 'UnitDictionaryName');
  const fixedUnitColumn = columnIndex(table, 'FixedUnit');
  const controlColumn = columnIndex(table, 'ControlType');
  const requiredColumn = columnIndex(table, 'IsRequired');
  const sasLabelColumn = columnIndex(table, 'SASLabel');
  const fields: AlsField[] = [];
  for (const row of table.rows) {
    const formOid = cell(row, formColumn);
    const oid = cell(row, oidColumn);
    if (!formOid || !oid) continue;
    fields.push({
      formOid,
      oid,
      ordinal: normalizeOrdinal(cell(row, ordinalColumn)),
      label: textOrNull(cell(row, labelColumn)),
      dataFormat: textOrNull(cell(row, formatColumn)),
      controlType: textOrNull(cell(row, controlColumn)),
      required: normalizeBoolean(cell(row, requiredColumn)),
      active: normalizeBoolean(cell(row, activeColumn)),
      dictionary: textOrNull(cell(row, dictionaryColumn)),
      unitDictionary: textOrNull(cell(row, unitDictionaryColumn)) ?? textOrNull(cell(row, fixedUnitColumn)),
      variable: textOrNull(cell(row, variableColumn)),
      sasLabel: textOrNull(cell(row, sasLabelColumn)),
    });
  }
  return fields;
}

function readGridDictionaries(grid: SheetGrid, warnings: string[]): AlsDictionary[] {
  const namesTable = gridTable(grid, 'DataDictionaries');
  if (!namesTable) return [];
  const oidColumn = columnIndex(namesTable, 'OID');
  const nameColumnRaw = columnIndex(namesTable, 'DataDictionaryName');
  const nameColumn = nameColumnRaw >= 0 ? nameColumnRaw : oidColumn >= 0 ? oidColumn : 0;
  const entriesByOid = new Map<string, AlsDictionaryEntry[]>();
  const entriesTable = gridTable(grid, 'DataDictionaryEntries');
  if (entriesTable) {
    requireColumns(entriesTable, ['DataDictionaryName'], warnings);
    const dictColumn = columnIndex(entriesTable, 'DataDictionaryName');
    const codedColumn = columnIndex(entriesTable, 'CodedData');
    const userColumn = columnIndex(entriesTable, 'UserDataString');
    const resolvedDictColumn = dictColumn >= 0 ? dictColumn : 0;
    for (const row of entriesTable.rows) {
      const name = cell(row, resolvedDictColumn);
      if (!name) continue;
      const entries = entriesByOid.get(name) ?? [];
      entries.push({
        codedValue: textOrNull(cell(row, codedColumn >= 0 ? codedColumn : 1)),
        userValue: textOrNull(cell(row, userColumn >= 0 ? userColumn : 3)),
      });
      entriesByOid.set(name, entries);
    }
  }
  const dictionaries: AlsDictionary[] = [];
  for (const row of namesTable.rows) {
    const name = cell(row, nameColumn) || cell(row, 0);
    if (!name) continue;
    dictionaries.push({
      oid: cell(row, oidColumn) || name,
      name,
      entries: entriesByOid.get(name) ?? [],
    });
  }
  return dictionaries;
}

// ---------- 新导出 xlsx（B / C 类） ----------

async function readExportWorkbook(input: Uint8Array, source: AlsSource, warnings: string[]): Promise<AlsDesign> {
  let workbook: Workbook;
  try {
    workbook = await Workbook.open(Buffer.from(input));
  } catch (error) {
    throw unreadable(error);
  }
  try {
    let sheets: Sheet[];
    try {
      sheets = await workbook.listSheets();
    } catch (error) {
      throw unreadable(error);
    }
    const reader = createSheetReader(workbook, sheets, warnings);
    const names = new Set(sheets.map((sheet) => normalizeHeader(sheet.name)));
    const variant = detectExportVariant(names, warnings);
    const hasFieldSheet = names.has('datastructure');
    const format: AlsFormat = hasFieldSheet && variant !== 'export-unknown' ? variant : 'export-unknown';
    const folders = await readExportFolders(reader, warnings);
    const dictionaries = await readExportDictionaries(reader, warnings);
    const forms = await readExportForms(reader, variant, warnings);
    const fields = await readExportFields(reader, warnings);
    const checkTable = await reader('Checks');
    const checkCount = checkTable && checkTable.headers.length ? checkTable.rows.length : 0;
    return { format, source, folders, forms, fields, dictionaries, matrices: [], checkCount, warnings };
  } finally {
    workbook.close();
  }
}

function detectExportVariant(names: ReadonlySet<string>, warnings: string[]): AlsFormat {
  const has = (name: string) => names.has(normalizeHeader(name));
  const isB = has('EventForm') || has('GroupItems');
  const isC = has('Items') || has('ItemGroups');
  if (isB && !isC) return 'export-b';
  if (isC && !isB) return 'export-c';
  warnings.push(isB && isC
    ? '无法识别导出变体：同时存在 B（EventForm/GroupItems）与 C（Items/ItemGroups）的 sheet'
    : '无法识别导出变体：缺少 GroupItems/EventForm 与 Items/ItemGroups');
  return 'export-unknown';
}

function createSheetReader(workbook: Workbook, sheets: Sheet[], warnings: string[]): SheetReader {
  const byName = new Map<string, Sheet>();
  for (const sheet of sheets) byName.set(normalizeHeader(sheet.name), sheet);
  return async (name) => {
    const sheet = byName.get(normalizeHeader(name));
    if (!sheet) return null;
    try {
      const content = await workbook.readWorksheet(sheet.id);
      for (const warning of content.warnings) warnings.push(`${sheet.name}: ${warning}`);
      return cellsToTable(sheet.name, content.cells);
    } catch (error) {
      const reason = error instanceof WorkbookError
        ? error.code
        : error instanceof Error ? error.message : String(error);
      warnings.push(`${sheet.name}: read failed (${reason})`);
      return null;
    }
  };
}

function cellsToTable(sheetName: string, cells: ReadonlyArray<{ ref: string; value: string }>): Table {
  const rowsByNumber = new Map<number, Map<number, string>>();
  let headerWidth = 0;
  for (const entry of cells) {
    const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(entry.ref);
    if (!match) continue;
    const rowNumber = Number(match[2]);
    let column = 0;
    for (const letter of match[1]!) column = column * 26 + letter.charCodeAt(0) - 64;
    const rowMap = rowsByNumber.get(rowNumber) ?? new Map<number, string>();
    rowMap.set(column, entry.value);
    rowsByNumber.set(rowNumber, rowMap);
    if (rowNumber === 1) headerWidth = Math.max(headerWidth, column);
  }
  const headerMap = rowsByNumber.get(1) ?? new Map<number, string>();
  const headers = Array.from({ length: headerWidth }, (_, index) => normalizeHeader(headerMap.get(index + 1)));
  const rowNumbers = [...rowsByNumber.keys()].filter((row) => row > 1).sort((a, b) => a - b);
  const rows: string[][] = [];
  for (const rowNumber of rowNumbers) {
    const rowMap = rowsByNumber.get(rowNumber)!;
    const row = Array.from({ length: headerWidth }, (_, index) => rowMap.get(index + 1) ?? '');
    if (row.some((value) => value.trim() !== '')) rows.push(row);
  }
  return { sheet: sheetName, headers, rows };
}

async function loadSheet(reader: SheetReader, name: string, warnings: string[]): Promise<Table | null> {
  const table = await reader(name);
  if (!table) {
    warnings.push(`missing sheet ${name}`);
    return null;
  }
  if (table.headers.length === 0 || !table.headers.some(Boolean)) {
    warnings.push(`sheet ${name} has no header row`);
    return null;
  }
  return table;
}

async function readExportFolders(reader: SheetReader, warnings: string[]): Promise<AlsFolder[]> {
  const table = await loadSheet(reader, 'Events', warnings);
  if (!table) return [];
  requireColumns(table, ['OID'], warnings);
  const oidColumn = columnIndex(table, 'OID');
  const nameColumn = columnIndex(table, 'Name');
  const ordinalColumn = columnIndex(table, 'SortNumber');
  const eventTypeColumn = columnIndex(table, 'EventType');
  const folders: AlsFolder[] = [];
  for (const row of table.rows) {
    const oid = cell(row, oidColumn);
    if (!oid) continue;
    folders.push({
      oid,
      name: cell(row, nameColumn),
      ordinal: normalizeOrdinal(cell(row, ordinalColumn)),
      eventType: textOrNull(cell(row, eventTypeColumn)),
    });
  }
  return folders;
}

async function readExportDictionaries(reader: SheetReader, warnings: string[]): Promise<AlsDictionary[]> {
  const lists = await loadSheet(reader, 'CodeList', warnings);
  const items = await loadSheet(reader, 'CodeListItems', warnings);
  if (!lists) return [];
  requireColumns(lists, ['OID'], warnings);
  const entriesByOid = new Map<string, AlsDictionaryEntry[]>();
  if (items) {
    requireColumns(items, ['CodeListOID', 'CodedValue', 'DisplayValue'], warnings);
    const listColumn = columnIndex(items, 'CodeListOID');
    const codedColumn = columnIndex(items, 'CodedValue');
    const displayColumn = columnIndex(items, 'DisplayValue');
    for (const row of items.rows) {
      const oid = cell(row, listColumn);
      if (!oid) continue;
      const entries = entriesByOid.get(oid) ?? [];
      entries.push({
        codedValue: textOrNull(cell(row, codedColumn)),
        userValue: textOrNull(cell(row, displayColumn)),
      });
      entriesByOid.set(oid, entries);
    }
  }
  const oidColumn = columnIndex(lists, 'OID');
  const nameColumn = columnIndex(lists, 'Name');
  const dictionaries: AlsDictionary[] = [];
  for (const row of lists.rows) {
    const oid = cell(row, oidColumn);
    if (!oid) continue;
    dictionaries.push({ oid, name: textOrNull(cell(row, nameColumn)), entries: entriesByOid.get(oid) ?? [] });
  }
  return dictionaries;
}

async function readExportForms(reader: SheetReader, variant: AlsFormat, warnings: string[]): Promise<AlsForm[]> {
  return variant === 'export-b' ? readFormsB(reader, warnings) : readFormsC(reader, warnings, variant === 'export-c');
}

async function readFormsB(reader: SheetReader, warnings: string[]): Promise<AlsForm[]> {
  const table = await loadSheet(reader, 'Forms', warnings);
  if (!table) return [];
  requireColumns(table, ['OID'], warnings);
  const oidColumn = columnIndex(table, 'OID');
  const nameColumn = columnIndex(table, 'Name');
  const links = await readEventFormLinks(reader, warnings);
  const forms: AlsForm[] = [];
  for (const row of table.rows) {
    const oid = cell(row, oidColumn);
    if (!oid) continue;
    forms.push({
      oid,
      name: cell(row, nameColumn) || oid,
      folderOids: links.get(oid) ?? [],
      active: null,
      isLog: null,
      ordinal: null,
    });
  }
  return forms;
}

async function readEventFormLinks(reader: SheetReader, warnings: string[]): Promise<Map<string, string[]>> {
  const table = await loadSheet(reader, 'EventForm', warnings);
  const links = new Map<string, string[]>();
  if (!table) return links;
  requireColumns(table, ['EventOID', 'FormOID'], warnings);
  const eventColumn = columnIndex(table, 'EventOID');
  const formColumn = columnIndex(table, 'FormOID');
  const activeColumn = columnIndex(table, 'Active');
  for (const row of table.rows) {
    const formOid = cell(row, formColumn);
    const eventOid = cell(row, eventColumn);
    if (!formOid || !eventOid) continue;
    if (normalizeBoolean(cell(row, activeColumn)) === false) continue;
    const list = links.get(formOid) ?? [];
    if (!list.includes(eventOid)) list.push(eventOid);
    links.set(formOid, list);
  }
  return links;
}

async function readFormsC(reader: SheetReader, warnings: string[], requireEventLink: boolean): Promise<AlsForm[]> {
  const table = await loadSheet(reader, 'Forms', warnings);
  if (!table) return [];
  requireColumns(table, requireEventLink ? ['OID', 'EventOID'] : ['OID'], warnings);
  const oidColumn = columnIndex(table, 'OID');
  const eventColumn = columnIndex(table, 'EventOID');
  const nameColumn = columnIndex(table, 'Name');
  const activeColumn = columnIndex(table, 'Active');
  const ordinalColumn = columnIndex(table, 'SortNumber');
  const byOid = new Map<string, { form: AlsForm; sawActive: boolean; sawInactive: boolean }>();
  for (const row of table.rows) {
    const oid = cell(row, oidColumn);
    if (!oid) continue;
    const eventOid = cell(row, eventColumn);
    const name = cell(row, nameColumn);
    const active = normalizeBoolean(cell(row, activeColumn));
    const ordinal = normalizeOrdinal(cell(row, ordinalColumn));
    const entry = byOid.get(oid);
    if (!entry) {
      byOid.set(oid, {
        form: {
          oid,
          name: name || oid,
          folderOids: active === false ? [] : eventOid ? [eventOid] : [],
          active: null,
          isLog: null,
          ordinal,
        },
        sawActive: active === true,
        sawInactive: active === false,
      });
      continue;
    }
    if (name && entry.form.name === oid) entry.form.name = name;
    if (entry.form.ordinal === null && ordinal !== null) entry.form.ordinal = ordinal;
    if (active !== false && eventOid && !entry.form.folderOids.includes(eventOid)) entry.form.folderOids.push(eventOid);
    if (active === true) entry.sawActive = true;
    if (active === false) entry.sawInactive = true;
  }
  return [...byOid.values()].map(({ form, sawActive, sawInactive }) => ({
    ...form,
    active: sawActive ? true : sawInactive ? false : null,
  }));
}

async function readExportFields(reader: SheetReader, warnings: string[]): Promise<AlsField[]> {
  const table = await loadSheet(reader, 'DataStructure', warnings);
  if (!table) return [];
  requireColumns(table, DATA_STRUCTURE_KEY_COLUMNS, warnings);
  const formColumn = columnIndex(table, 'FormOID');
  const oidColumn = columnIndex(table, 'SASFieldName');
  const labelColumn = columnIndex(table, 'ItemName');
  const formatColumn = columnIndex(table, 'DataFormat');
  const controlColumn = columnIndex(table, 'DisplayMode');
  const dictionaryColumn = columnIndex(table, 'CodeListOID');
  const unitColumn = columnIndex(table, 'UnitGroupOID');
  const requiredColumn = columnIndex(table, 'Required');
  const activeColumn = columnIndex(table, 'Active');
  const fields: AlsField[] = [];
  for (const row of table.rows) {
    const formOid = cell(row, formColumn);
    const oid = cell(row, oidColumn);
    if (!formOid || !oid) continue;
    fields.push({
      formOid,
      oid,
      ordinal: null,
      label: textOrNull(cell(row, labelColumn)),
      dataFormat: textOrNull(cell(row, formatColumn)),
      controlType: textOrNull(cell(row, controlColumn)),
      required: normalizeBoolean(cell(row, requiredColumn)),
      active: normalizeBoolean(cell(row, activeColumn)),
      dictionary: textOrNull(cell(row, dictionaryColumn)),
      unitDictionary: textOrNull(cell(row, unitColumn)),
      variable: null,
      sasLabel: null,
    });
  }
  return fields;
}
