/** EL14ALS2 真实 SpreadsheetML 字节 → 独立 ALS 证据（严格按显式列名映射，不按位置猜列）。
 *  - 直接复用 xls.ts 的 parseSpreadsheetML：保留 ss:Index 稀疏列位与单元格原值（只做身份键 trim，不做布尔/编号默认）。
 *  - 必需 sheet：CRFDraft/Forms/Fields/Folders/DataDictionaries/DataDictionaryEntries + 至少一个 Matrix<N>#<OID> 网格。
 *  - 拒绝：缺列、重列、重表/错索引（xls.ts）、重键、未知布尔/模式/序号、越界列单元格、孤儿引用
 *    （字段→表单/字典、字典条目→字典、网格行→表单、网格表头→夹）、Matrix 重复 OID、非 X 标记。
 *    各 Matrix 按 sheet 名 OID 段隔离（label 不作身份），表内去重、跨表同键允许。
 *  - 不调用 rave adapter 的宽松解析/位置兜底；不改旧生成路径。 */
import { createHash } from 'node:crypto';
import { EdcBuildError } from '../../errors.js';
import { headerRow, parseSpreadsheetML, type SheetGrid } from './xls.js';
import type {
  AlsEvidenceActual,
  AlsEvidenceDictionaryActual,
  AlsEvidenceDictionaryEntryActual,
  AlsEvidenceFieldActual,
  AlsEvidenceFormActual,
  AlsEvidenceMatrixActual,
  AlsEvidenceMode,
} from './als-evidence-types.js';

const REQUIRED_SHEETS = ['CRFDraft', 'Forms', 'Fields', 'Folders', 'DataDictionaries', 'DataDictionaryEntries'] as const;
const FIELD_COLUMNS = ['FormOID', 'FieldOID', 'DraftFieldActive', 'IsLog', 'ViewRestrictions', 'EntryRestrictions', 'DataDictionaryName'] as const;
const RESTRICTION_COLUMNS = ['ViewRestrictions', 'EntryRestrictions'] as const;
const MATRIX_SHEET = /^Matrix\d+#(.+)$/;

function fail(code: string, message: string): never {
  throw new EdcBuildError(code, message);
}

/** 按表头名（去首尾空白、大小写不敏感）解析显式列；缺列/重复列一律 fail-closed。 */
function resolveColumns(sheet: string, grid: string[][], required: readonly string[]): Map<string, number> {
  const headers = headerRow(grid, sheet);
  const seen = new Set<string>();
  for (const header of headers) {
    const key = header.toLowerCase();
    if (!key) continue;
    if (seen.has(key)) fail('ALS_EVIDENCE_COLUMN_DUPLICATE', `sheet「${sheet}」列头重复：${header}`);
    seen.add(key);
  }
  const resolved = new Map<string, number>();
  for (const name of required) {
    const index = headers.findIndex((entry) => entry.toLowerCase() === name.toLowerCase());
    if (index < 0) fail('ALS_EVIDENCE_COLUMN_MISSING', `sheet「${sheet}」缺显式列「${name}」（不按位置/旧形状猜列）`);
    resolved.set(name, index);
  }
  return resolved;
}

function column(columns: Map<string, number>, name: string): number {
  const index = columns.get(name);
  if (index === undefined) fail('ALS_EVIDENCE_COLUMN_MISSING', `内部错误：列「${name}」未解析`);
  return index;
}

function rawCell(row: string[], index: number): string {
  return row[index] ?? '';
}

function textCell(row: string[], index: number): string {
  return rawCell(row, index).trim();
}

function isBlankRow(row: string[]): boolean {
  for (let index = 0; index < row.length; index += 1) {
    if ((row[index] ?? '').trim() !== '') return false;
  }
  return true;
}

function bodyRows(grid: string[][]): string[][] {
  return grid.slice(1).filter((row) => !isBlankRow(row));
}

/** 稀疏行在表头宽度之外出现非空单元格：说明表头列数不足以解释该行，拒。 */
function assertWithinHeader(row: string[], width: number, sheet: string, key: string): void {
  for (let index = width; index < row.length; index += 1) {
    if ((row[index] ?? '').trim() !== '') {
      fail('ALS_EVIDENCE_ORPHAN_CELL', `sheet「${sheet}」行 ${key} 在第 ${index + 1} 列有超出表头宽度的非空单元格`);
    }
  }
}

/** 严格布尔：yes/no/true/false/1/0（大小写不敏感）；空白或未知字面量拒，不折算默认值。 */
function booleanCell(sheet: string, columnName: string, value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'yes' || normalized === 'true' || normalized === '1') return true;
  if (normalized === 'no' || normalized === 'false' || normalized === '0') return false;
  fail('ALS_EVIDENCE_BOOLEAN_UNKNOWN', `sheet「${sheet}」列「${columnName}」出现未知/空白布尔值：${JSON.stringify(value)}`);
}

function modeCell(value: string): AlsEvidenceMode {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'draft' || normalized === 'full') return normalized;
  fail('ALS_EVIDENCE_MODE_UNKNOWN', `CRFDraft.DraftMode 必须为 draft|full，实际：${JSON.stringify(value)}`);
}

function requireSheet(grid: SheetGrid, name: string): string[][] {
  const sheet = grid[name];
  if (!sheet || !sheet.length) fail('ALS_EVIDENCE_SHEET_MISSING', `SpreadsheetML 缺少必需 sheet「${name}」`);
  return sheet;
}

interface DraftSheetResult {
  name: string;
  mode: AlsEvidenceMode;
}

function readDraft(grid: SheetGrid): DraftSheetResult {
  const sheet = requireSheet(grid, 'CRFDraft');
  const columns = resolveColumns('CRFDraft', sheet, ['DraftName', 'DraftMode']);
  const rows = bodyRows(sheet);
  if (rows.length === 0) fail('ALS_EVIDENCE_KEY_MISSING', 'sheet「CRFDraft」缺数据行');
  if (rows.length > 1) fail('ALS_EVIDENCE_KEY_DUPLICATE', `sheet「CRFDraft」应恰有一行，实际 ${rows.length} 行`);
  const row = rows[0]!;
  assertWithinHeader(row, headerRow(sheet, 'CRFDraft').length, 'CRFDraft', 'Draft');
  const name = rawCell(row, column(columns, 'DraftName'));
  if (name.trim() === '') fail('ALS_EVIDENCE_KEY_MISSING', 'CRFDraft.DraftName 为空');
  return { name, mode: modeCell(rawCell(row, column(columns, 'DraftMode'))) };
}

function readForms(grid: SheetGrid): AlsEvidenceFormActual[] {
  const sheet = requireSheet(grid, 'Forms');
  const columns = resolveColumns('Forms', sheet, ['OID', 'DraftFormActive']);
  const width = headerRow(sheet, 'Forms').length;
  const seen = new Set<string>();
  const forms: AlsEvidenceFormActual[] = [];
  for (const row of bodyRows(sheet)) {
    const oid = textCell(row, column(columns, 'OID'));
    if (!oid) fail('ALS_EVIDENCE_KEY_MISSING', 'sheet「Forms」存在 OID 为空的数据行');
    assertWithinHeader(row, width, 'Forms', oid);
    if (seen.has(oid)) fail('ALS_EVIDENCE_KEY_DUPLICATE', `sheet「Forms」OID 重复：${oid}`);
    seen.add(oid);
    forms.push({ oid, draftFormActive: booleanCell('Forms', 'DraftFormActive', rawCell(row, column(columns, 'DraftFormActive'))) });
  }
  return forms;
}

function readFolders(grid: SheetGrid): string[] {
  const sheet = requireSheet(grid, 'Folders');
  const columns = resolveColumns('Folders', sheet, ['OID']);
  const width = headerRow(sheet, 'Folders').length;
  const seen = new Set<string>();
  const folders: string[] = [];
  for (const row of bodyRows(sheet)) {
    const oid = textCell(row, column(columns, 'OID'));
    if (!oid) fail('ALS_EVIDENCE_KEY_MISSING', 'sheet「Folders」存在 OID 为空的数据行');
    assertWithinHeader(row, width, 'Folders', oid);
    if (seen.has(oid)) fail('ALS_EVIDENCE_KEY_DUPLICATE', `sheet「Folders」OID 重复：${oid}`);
    seen.add(oid);
    folders.push(oid);
  }
  return folders;
}

interface DictionarySheetResult {
  dictionaries: Omit<AlsEvidenceDictionaryActual, 'referenceCount'>[];
}

function readDictionaries(grid: SheetGrid): DictionarySheetResult {
  const namesSheet = requireSheet(grid, 'DataDictionaries');
  const namesColumns = resolveColumns('DataDictionaries', namesSheet, ['DataDictionaryName', 'OID']);
  const namesWidth = headerRow(namesSheet, 'DataDictionaries').length;
  const byName = new Map<string, Omit<AlsEvidenceDictionaryActual, 'referenceCount'>>();
  const oids = new Set<string>();
  for (const row of bodyRows(namesSheet)) {
    const name = textCell(row, column(namesColumns, 'DataDictionaryName'));
    const oid = textCell(row, column(namesColumns, 'OID'));
    if (!name) fail('ALS_EVIDENCE_KEY_MISSING', 'sheet「DataDictionaries」存在 DataDictionaryName 为空的数据行');
    if (!oid) fail('ALS_EVIDENCE_KEY_MISSING', `sheet「DataDictionaries」字典 ${name} 的 OID 为空`);
    assertWithinHeader(row, namesWidth, 'DataDictionaries', name);
    if (byName.has(name)) fail('ALS_EVIDENCE_KEY_DUPLICATE', `sheet「DataDictionaries」字典名重复：${name}`);
    if (oids.has(oid)) fail('ALS_EVIDENCE_KEY_DUPLICATE', `sheet「DataDictionaries」字典 OID 重复：${oid}`);
    oids.add(oid);
    byName.set(name, { name, oid, entries: [] });
  }
  const entriesSheet = requireSheet(grid, 'DataDictionaryEntries');
  const entryColumns = resolveColumns('DataDictionaryEntries', entriesSheet, ['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify']);
  const entriesWidth = headerRow(entriesSheet, 'DataDictionaryEntries').length;
  const entryKeys = new Set<string>();
  const entriesByName = new Map<string, AlsEvidenceDictionaryEntryActual[]>();
  for (const row of bodyRows(entriesSheet)) {
    const dictionaryName = textCell(row, column(entryColumns, 'DataDictionaryName'));
    const codedData = rawCell(row, column(entryColumns, 'CodedData'));
    if (!dictionaryName) fail('ALS_EVIDENCE_KEY_MISSING', 'sheet「DataDictionaryEntries」存在 DataDictionaryName 为空的数据行');
    if (codedData.trim() === '') fail('ALS_EVIDENCE_KEY_MISSING', `sheet「DataDictionaryEntries」字典 ${dictionaryName} 存在 CodedData 为空的数据行`);
    assertWithinHeader(row, entriesWidth, 'DataDictionaryEntries', `${dictionaryName}/${codedData}`);
    if (!byName.has(dictionaryName)) {
      fail('ALS_EVIDENCE_ORPHAN', `sheet「DataDictionaryEntries」引用未声明字典：${dictionaryName}`);
    }
    const ordinalText = textCell(row, column(entryColumns, 'Ordinal'));
    const ordinal = Number(ordinalText);
    if (!/^[1-9]\d*$/.test(ordinalText) || !Number.isSafeInteger(ordinal)) {
      fail('ALS_EVIDENCE_ORDINAL_INVALID', `sheet「DataDictionaryEntries」${dictionaryName}/${codedData} 的 Ordinal 非法：${JSON.stringify(ordinalText)}`);
    }
    const entryKey = `${dictionaryName}\u0000${codedData}`;
    if (entryKeys.has(entryKey)) {
      fail('ALS_EVIDENCE_KEY_DUPLICATE', `sheet「DataDictionaryEntries」条目重复：${dictionaryName}/${codedData}`);
    }
    entryKeys.add(entryKey);
    const entry: AlsEvidenceDictionaryEntryActual = {
      dictionaryName,
      codedData,
      ordinal,
      userDataString: rawCell(row, column(entryColumns, 'UserDataString')),
      specify: booleanCell('DataDictionaryEntries', 'Specify', rawCell(row, column(entryColumns, 'Specify'))),
    };
    const list = entriesByName.get(dictionaryName) ?? [];
    list.push(entry);
    entriesByName.set(dictionaryName, list);
  }
  const dictionaries = [...byName.values()].map((dictionary) => ({
    ...dictionary,
    entries: entriesByName.get(dictionary.name) ?? [],
  }));
  return { dictionaries };
}

function readFields(grid: SheetGrid, formOids: ReadonlySet<string>, dictionaryNames: ReadonlySet<string>): AlsEvidenceFieldActual[] {
  const sheet = requireSheet(grid, 'Fields');
  const columns = resolveColumns('Fields', sheet, FIELD_COLUMNS);
  const width = headerRow(sheet, 'Fields').length;
  const seen = new Set<string>();
  const fields: AlsEvidenceFieldActual[] = [];
  for (const row of bodyRows(sheet)) {
    const formOid = textCell(row, column(columns, 'FormOID'));
    const fieldOid = textCell(row, column(columns, 'FieldOID'));
    const fieldId = `${formOid}/${fieldOid}`;
    if (!formOid || !fieldOid) fail('ALS_EVIDENCE_KEY_MISSING', `sheet「Fields」存在键不完整的数据行：${fieldId}`);
    assertWithinHeader(row, width, 'Fields', fieldId);
    if (!formOids.has(formOid)) fail('ALS_EVIDENCE_ORPHAN', `sheet「Fields」字段 ${fieldId} 引用未声明表单：${formOid}`);
    if (seen.has(fieldId)) fail('ALS_EVIDENCE_KEY_DUPLICATE', `sheet「Fields」字段键重复：${fieldId}`);
    seen.add(fieldId);
    const dictionaryName = textCell(row, column(columns, 'DataDictionaryName'));
    if (dictionaryName && !dictionaryNames.has(dictionaryName)) {
      fail('ALS_EVIDENCE_ORPHAN', `sheet「Fields」字段 ${fieldId} 引用未声明字典：${dictionaryName}`);
    }
    const restrictions: string[] = [];
    for (const restrictionColumn of RESTRICTION_COLUMNS) {
      const value = rawCell(row, column(columns, restrictionColumn));
      if (value.trim() !== '') restrictions.push(`${restrictionColumn}=${value}`);
    }
    fields.push({
      fieldId,
      formOid,
      fieldOid,
      draftFieldActive: booleanCell('Fields', 'DraftFieldActive', rawCell(row, column(columns, 'DraftFieldActive'))),
      isLog: booleanCell('Fields', 'IsLog', rawCell(row, column(columns, 'IsLog'))),
      restrictions,
      dictionaryName: dictionaryName || null,
    });
  }
  return fields;
}

interface MatrixSheetResult {
  matrices: AlsEvidenceMatrixActual[];
  grid: { visits: string[]; forms: string[]; cells: string[] };
}

function readMatrices(grid: SheetGrid, formOids: ReadonlySet<string>, folderOids: ReadonlySet<string>): MatrixSheetResult {
  const sheetNames = Object.keys(grid).filter((name) => MATRIX_SHEET.test(name) && (grid[name]?.length ?? 0) > 0);
  if (sheetNames.length === 0) fail('ALS_EVIDENCE_SHEET_MISSING', 'SpreadsheetML 缺少 Matrix<N>#<OID> 网格 sheet');
  const matrices: AlsEvidenceMatrixActual[] = [];
  const seenOids = new Set<string>();
  const visitSet = new Set<string>();
  const formSet = new Set<string>();
  const cellSet = new Set<string>();
  for (const sheetName of sheetNames) {
    const match = MATRIX_SHEET.exec(sheetName)!;
    const oid = match[1]!;
    if (seenOids.has(oid)) fail('ALS_EVIDENCE_MATRIX_OID_DUPLICATE', `Matrix 网格 OID 重复：${oid}`);
    seenOids.add(oid);
    const sheet = grid[sheetName]!;
    const headers = headerRow(sheet, sheetName);
    const label = /^Matrix:\s*(.+)$/i.exec(headers[0] ?? '');
    if (!label || !label[1]!.trim()) fail('ALS_EVIDENCE_MATRIX_LABEL_INVALID', `sheet「${sheetName}」表头首格不是 Matrix 标签`);
    const labelName = label[1]!.trim();
    const visits = headers.slice(1);
    if (visits.length === 0) fail('ALS_EVIDENCE_KEY_MISSING', `sheet「${sheetName}」无访视/夹列`);
    const visitSeen = new Set<string>();
    for (const visit of visits) {
      if (!visit) fail('ALS_EVIDENCE_KEY_MISSING', `sheet「${sheetName}」存在空访视列头`);
      if (visitSeen.has(visit)) fail('ALS_EVIDENCE_KEY_DUPLICATE', `sheet「${sheetName}」访视列重复：${visit}`);
      if (!folderOids.has(visit)) fail('ALS_EVIDENCE_ORPHAN', `sheet「${sheetName}」访视/夹 ${visit} 未在 Folders 声明`);
      visitSeen.add(visit);
      visitSet.add(visit);
    }
    const width = headers.length;
    const sheetForms: string[] = [];
    const sheetCells: string[] = [];
    const formSeen = new Set<string>();
    const sheetCellSeen = new Set<string>();
    for (const row of bodyRows(sheet)) {
      const formOid = textCell(row, 0);
      if (!formOid) fail('ALS_EVIDENCE_KEY_MISSING', `sheet「${sheetName}」存在 FormOID 为空的数据行`);
      assertWithinHeader(row, width, sheetName, formOid);
      if (!formOids.has(formOid)) fail('ALS_EVIDENCE_ORPHAN', `sheet「${sheetName}」行表单 ${formOid} 未在 Forms 声明`);
      if (formSeen.has(formOid)) fail('ALS_EVIDENCE_KEY_DUPLICATE', `sheet「${sheetName}」表单行重复：${formOid}`);
      formSeen.add(formOid);
      sheetForms.push(formOid);
      formSet.add(formOid);
      visits.forEach((visit, offset) => {
        const mark = rawCell(row, offset + 1).trim();
        if (mark === '') return;
        if (!/^x$/i.test(mark)) {
          fail('ALS_EVIDENCE_MATRIX_MARK_INVALID', `sheet「${sheetName}」单元格 ${visit}/${formOid} 标记非法：${JSON.stringify(mark)}（仅 X 或空）`);
        }
        const cellKey = `${visit}/${formOid}`;
        if (sheetCellSeen.has(cellKey)) fail('ALS_EVIDENCE_KEY_DUPLICATE', `sheet「${sheetName}」网格标记重复：${cellKey}`);
        sheetCellSeen.add(cellKey);
        sheetCells.push(cellKey);
        cellSet.add(cellKey);
      });
    }
    matrices.push({
      oid,
      sheetName,
      label: labelName,
      visits: [...visitSeen],
      forms: sheetForms,
      cells: sheetCells.sort(),
    });
  }
  return {
    matrices,
    grid: {
      visits: [...visitSet].sort(),
      forms: [...formSet].sort(),
      cells: [...cellSet].sort(),
    },
  };
}

/** 公开入口：解析真实 SpreadsheetML 字节为严格映射的 ALS 证据（不含预期；不做语义判等）。 */
export function readAlsEvidence(input: Uint8Array): AlsEvidenceActual {
  if (!(input instanceof Uint8Array)) fail('ALS_EVIDENCE_INPUT_INVALID', '输入必须为 Uint8Array/Buffer 字节');
  const buffer = Buffer.from(input);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const grid = parseSpreadsheetML(buffer);
  for (const name of REQUIRED_SHEETS) requireSheet(grid, name);
  const draft = readDraft(grid);
  const forms = readForms(grid);
  const formOids = new Set(forms.map((form) => form.oid));
  const folders = readFolders(grid);
  const folderOids = new Set(folders);
  const { dictionaries } = readDictionaries(grid);
  const dictionaryNames = new Set(dictionaries.map((dictionary) => dictionary.name));
  const fields = readFields(grid, formOids, dictionaryNames);
  const referenceCounts = new Map<string, number>();
  for (const field of fields) {
    if (field.dictionaryName === null) continue;
    referenceCounts.set(field.dictionaryName, (referenceCounts.get(field.dictionaryName) ?? 0) + 1);
  }
  const dictionariesWithRefs: AlsEvidenceDictionaryActual[] = dictionaries.map((dictionary) => ({
    ...dictionary,
    referenceCount: referenceCounts.get(dictionary.name) ?? 0,
  }));
  const { matrices, grid: matrixGrid } = readMatrices(grid, formOids, folderOids);
  return {
    source: { bytes: buffer.byteLength, sha256 },
    sheets: Object.keys(grid),
    draft,
    forms,
    folders,
    fields,
    dictionaries: dictionariesWithRefs,
    matrices,
    grid: matrixGrid,
  };
}
