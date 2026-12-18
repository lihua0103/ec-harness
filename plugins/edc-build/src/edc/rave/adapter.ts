/** Rave 构建适配器：组合 rave/xls.ts 的 SpreadsheetML 解析/写出，实现 EdcBuildAdapter。
 *  形状对齐真实 Rave Architect 导出（2026-12-16 探针实测，见 _als_gen_rescue/probe_rave_headers.mjs）：
 *  - Forms：OID|Ordinal|DraftFormName|DraftFormActive|…（18 列，按表头名取列，不按位置）
 *  - Fields：FormOID|FieldOID|Ordinal|…|VariableOID|DataFormat|DataDictionaryName|UnitDictionaryName|
 *    ControlType|…|PreText|FixedUnit|HeaderText|HelpText|…|SASLabel|…|IsRequired|…（51 列）
 *  - Folders：OID|Ordinal|FolderName|…|ParentFolderOID|…（14 列）
 *  - DataDictionaries：DataDictionaryName|OID|…；Entries：DataDictionaryName|CodedData|Ordinal|UserDataString|Specify
 *  - 矩阵是网格 sheet（Matrix<N>#<OID>）：首列=FormOID，表头=夹 OID（首格=「Matrix: <名>」标签），单元格 X/空
 *  - CRFDraft：DraftName|DeleteExisting|ProjectName|…（16 列，无日期列）→ draftVersion/draftDate 从
 *    DraftName 惯例 `DEV_<项目>_V<版本>_<DDMonYYYY>` 推导
 *  必需 sheet：Forms/Fields/Folders＋至少一个 Matrix 网格；其余（码表/逻辑层/编码/Lab/Email）可选，缺按空处理。
 *  parse∘emit∘parse 恒等：required 三态（undefined 不落 IsRequired）、draftVersion/draftDate 经 DraftName、
 *  checks.description←Infix、derivations.expression←DerivationSteps.StepFunction、customFunctions.body←SourceCode。 */
import type { BuildSpec, DictionarySpec, DraftLogicSpec, FieldSpec, FormSpec } from '../../model/build-spec.js';
import { assertMatrixIdentity, matrixGridPresent } from '../../model/build-spec.js';
import { EdcBuildError } from '../../errors.js';
import { benchmark } from '../../kernel/benchmark.js';
import type { DimensionResult } from '../types.js';
import type { EdcBuildAdapter } from '../types.js';
import { emitSpreadsheetML, headerRow, parseSpreadsheetML, type SheetGrid } from './xls.js';

const yesNo = (value: string): boolean => ['yes', 'true', '1'].includes(value.trim().toLowerCase());
const trim = (value: string | undefined): string => (value ?? '').trim();

// 与既有 IsRequired 和 yesNo 词表一致。原值会逐字写回，不把未知字面量折算成 FALSE。
function assertBooleanCell(column: string, value: string | undefined): void {
  if (value !== undefined && (typeof value !== 'string' || (value.trim() && !/^(?:yes|no|true|false|1|0)$/i.test(value.trim())))) {
    throw new EdcBuildError('FIELD_ATTRIBUTE_UNSUPPORTED', `${column} 必须为已知布尔值或空白`);
  }
}

function requireSheet(sheets: SheetGrid, name: string): string[][] {
  const grid = sheets[name];
  if (!grid || !grid.length) throw new EdcBuildError('ALS_SHEET_MISSING', `SpreadsheetML 缺少必需 sheet「${name}」`);
  return grid;
}

interface GridTable { headers: string[]; body: string[][] }

function tableOf(grid: string[][], sheet: string): GridTable {
  return { headers: headerRow(grid, sheet), body: grid.slice(1) };
}

/** 按表头名取列索引（真实 Rave 导出列序不保证、Cells 可带 ss:Index 跳列，必须按名取，不按位置猜）。 */
function columnOf(headers: string[], sheet: string, header: string, required = true): number {
  const matches = (entry: string) => entry?.toLowerCase() === header.toLowerCase();
  const index = headers.findIndex(matches);
  if (index >= 0 && headers.slice(index + 1).some(matches)) {
    throw new EdcBuildError('ALS_COLUMN_DUPLICATE', `工作表 ${sheet} 的 ${header} 列重复`);
  }
  if (index < 0 && required) {
    throw new EdcBuildError('ALS_COLUMN_MISSING', `sheet「${sheet}」缺列「${header}」（文件是 Rave 原生导出时请核对真实导出表头；列名不符即拒，不按位置猜）`);
  }
  return index;
}

/** OID 型行集（编码/Lab/Email 类）：列名不定时退化为第一列；空行忽略。 */
function readOidColumn(grid: string[][], sheet: string, oidHeader: string): string[] {
  if (!grid.length) return [];
  const { headers, body } = tableOf(grid, sheet);
  const index = headers.findIndex((entry) => entry.toLowerCase() === oidHeader.toLowerCase());
  const column = index >= 0 ? index : 0;
  return body.map((row) => trim(row[column])).filter(Boolean);
}

/** Matrix 网格 sheet：`Matrix<N>#<OID>`；表头首格=「Matrix: <名>」标签，其后为夹 OID；数据行首列=FormOID，X=指派。
 *  U* 网格（人工语义）每表单恰一个 X、落在首个夹列 → placement='single-first-folder'。
 *  读入宽容（E1）：首列为空或字面量 'undefined'、或 FormOID 不在本构建表单集合的行一律忽略并计入 parseNotes。 */
interface MatrixGrid { oid: string; name: string; formOids: string[]; marks: Map<string, Set<string>>; placement?: 'single-first-folder'; gridMissing?: boolean; grid: { header: string[]; rows: string[][] } }

function parseMatrixGrids(sheets: SheetGrid, formsOids: Set<string>, parseNotes: string[]): MatrixGrid[] {
  const grids: MatrixGrid[] = [];
  for (const [sheetName, grid] of Object.entries(sheets)) {
    const match = /^Matrix\d+#(.+)$/.exec(sheetName);
    if (!match || !grid.length) continue;
    const oid = match[1]!;
    const headers = headerRow(grid, sheetName);
    // 表头首格是「Matrix: <名>」标签，其余为夹 OID。
    const label = /^Matrix:\s*(.+)$/i.exec(headers[0] ?? '');
    const name = label?.[1]?.trim() || oid;
    const folderOids = headers.slice(1).map((entry) => trim(entry)).filter(Boolean);
    const marks = new Map<string, Set<string>>();
    const formOids: string[] = [];
    let ignoredRows = 0;
    for (const row of grid.slice(1)) {
      const formOid = trim(row[0]);
      if (!formOid || formOid === 'undefined' || !formsOids.has(formOid)) {
        ignoredRows += 1;
        continue;
      }
      formOids.push(formOid);
      const assigned = new Set<string>();
      folderOids.forEach((folderOid, offset) => {
        if (trim(row[offset + 1])) assigned.add(folderOid);
      });
      marks.set(formOid, assigned);
    }
    if (ignoredRows > 0) parseNotes.push(`Grid ${oid}: ${ignoredRows} rows ignored`);
    const placement: MatrixGrid['placement'] = /^u/i.test(oid) ? 'single-first-folder' : undefined;
    // 网格原样保留（表头＋数据行）：parse→emit→parse 逐格恒等，禁止只存计数。
    // 稀疏数组的洞会被 .map 跳过——必须用 Array.from 逐位访问，把 undefined 归一成空串。
    const width = headers.length;
    const denseRows = grid.slice(1).map((row) =>
      Array.from({ length: width }, (_, index) => row[index] ?? ''));
    grids.push({ oid, name, formOids, marks, grid: { header: [...grid[0]], rows: denseRows }, ...(placement ? { placement } : {}) });
  }
  return grids;
}

/** DraftName 惯例 `DEV_<项目>_V<版本>_<DDMonYYYY>` → {version,date}；不符惯例返回空（不造数）。 */
const MONTHS: Readonly<Record<string, string>> = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
export function draftMetaFromName(draftName: string): { draftVersion: string; draftDate: string } {
  const match = /^DEV_.+_V([^_]+)_([0-9]{1,2})([A-Za-z]{3})([0-9]{4})$/.exec(draftName.trim());
  if (!match) return { draftVersion: '', draftDate: '' };
  const month = MONTHS[match[3]!] ?? '';
  if (!month) return { draftVersion: '', draftDate: '' };
  return { draftVersion: match[1]!, draftDate: `${match[4]}-${month}-${String(Number(match[2])).padStart(2, '0')}` };
}

function parseLogic(sheets: SheetGrid): DraftLogicSpec {
  // description/expression/body 分别落在真实自由文本列：Checks.Infix、DerivationSteps.StepFunction、CustomFunctions.SourceCode。
  const checks: { oid: string; description?: string }[] = [];
  const checksGrid = sheets['Checks'] ?? [];
  if (checksGrid.length) {
    const table = tableOf(checksGrid, 'Checks');
    const oidColumn = columnOf(table.headers, 'Checks', 'OID', false);
    const nameColumn = columnOf(table.headers, 'Checks', 'CheckName', false);
    const infixColumn = columnOf(table.headers, 'Checks', 'Infix', false);
    for (const row of table.body) {
      const oid = trim(row[oidColumn >= 0 ? oidColumn : 0]) || (nameColumn >= 0 ? trim(row[nameColumn]) : '');
      if (!oid) continue;
      const description = infixColumn >= 0 ? trim(row[infixColumn]) : '';
      checks.push({ oid, ...(description ? { description } : {}) });
    }
  }
  const derivations = readOidColumn(sheets['Derivations'] ?? [], 'Derivations', 'DerivationName').map((oid) => ({ oid, expression: '' }));
  const stepsGrid = sheets['DerivationSteps'] ?? [];
  if (stepsGrid.length && derivations.length) {
    const table = tableOf(stepsGrid, 'DerivationSteps');
    const nameColumn = columnOf(table.headers, 'DerivationSteps', 'DerivationName', false);
    const functionColumn = columnOf(table.headers, 'DerivationSteps', 'StepFunction', false);
    if (nameColumn >= 0 && functionColumn >= 0) {
      for (const row of table.body) {
        const derivation = derivations.find((entry) => entry.oid === trim(row[nameColumn]));
        const expression = trim(row[functionColumn]);
        if (derivation && expression && !derivation.expression) derivation.expression = expression;
      }
    }
  }
  const customFunctions: { oid: string; body?: string }[] = [];
  const functionsGrid = sheets['CustomFunctions'] ?? [];
  if (functionsGrid.length) {
    const table = tableOf(functionsGrid, 'CustomFunctions');
    const nameColumn = columnOf(table.headers, 'CustomFunctions', 'FunctionName', false);
    const codeColumn = columnOf(table.headers, 'CustomFunctions', 'SourceCode', false);
    for (const row of table.body) {
      const oid = trim(row[nameColumn >= 0 ? nameColumn : 0]);
      if (!oid) continue;
      const body = codeColumn >= 0 ? trim(row[codeColumn]) : '';
      customFunctions.push({ oid, ...(body ? { body } : {}) });
    }
  }
  return {
    checks,
    derivations,
    customFunctions,
    coderTerms: [
      ...readOidColumn(sheets['CoderConfiguration'] ?? [], 'CoderConfiguration', 'FormOID'),
      ...readOidColumn(sheets['CoderSupplementalTerms'] ?? [], 'CoderSupplementalTerms', 'FormOID'),
      ...readOidColumn(sheets['CoderComponentTerms'] ?? [], 'CoderComponentTerms', 'FormOID'),
    ],
    labMappings: readOidColumn(sheets['LabVariableMappings'] ?? [], 'LabVariableMappings', 'GlobalVariableOID'),
    emailAlerts: readOidColumn(sheets['EmailAlerts'] ?? [], 'EmailAlerts', 'UniqueId'),
  };
}

function parseTemplate(buffer: Buffer): BuildSpec {
  const sheets = parseSpreadsheetML(buffer);
  const formsGrid = requireSheet(sheets, 'Forms');
  const fieldsGrid = requireSheet(sheets, 'Fields');
  const foldersGrid = requireSheet(sheets, 'Folders');
  if (!Object.keys(sheets).some((name) => /^Matrix\d+#/.test(name))) {
    throw new EdcBuildError('ALS_SHEET_MISSING', 'SpreadsheetML 缺少必需的 Matrix 网格 sheet（Matrix<N>#<OID>）');
  }
  const formTable = tableOf(formsGrid, 'Forms');
  const fOidColumn = columnOf(formTable.headers, 'Forms', 'OID');
  const fNameColumn = columnOf(formTable.headers, 'Forms', 'DraftFormName');
  const fActiveColumn = columnOf(formTable.headers, 'Forms', 'DraftFormActive', false);
  const fFormView = columnOf(formTable.headers, 'Forms', 'ViewRestrictions', false);
  const fFormEntry = columnOf(formTable.headers, 'Forms', 'EntryRestrictions', false);
  const forms: FormSpec[] = [];
  const byOid = new Map<string, FormSpec>();
  for (const row of formTable.body) {
    const oid = trim(row[fOidColumn]);
    if (!oid) continue;
    const activeValue = fActiveColumn >= 0 ? trim(row[fActiveColumn]) : '';
    const form: FormSpec = { oid, name: trim(row[fNameColumn]) || oid, active: activeValue === '' ? true : yesNo(activeValue), fields: [] };
    if (byOid.has(oid)) throw new EdcBuildError('ALS_FORM_DUPLICATE', 'Forms.OID 重复');
    if (row[fFormView]) form.viewRestrictions = row[fFormView];
    if (row[fFormEntry]) form.entryRestrictions = row[fFormEntry];
    forms.push(form);
    byOid.set(oid, form);
  }
  const fieldTable = tableOf(fieldsGrid, 'Fields');
  const col = (header: string, required = true) => columnOf(fieldTable.headers, 'Fields', header, required);
  const fForm = col('FormOID');
  const fOid = col('FieldOID');
  const fVariable = col('VariableOID');
  const fPre = col('PreText');
  const fLabel = col('SASLabel');
  const fHeader = col('HeaderText', false);
  const fHelp = col('HelpText', false);
  const fControl = col('ControlType');
  const fFormat = col('DataFormat', false);
  const fDict = col('DataDictionaryName', false);
  const fUnitDict = col('UnitDictionaryName', false);
  const fFixedUnit = col('FixedUnit', false);
  const fRequired = col('IsRequired', false);
  const fActive = col('DraftFieldActive', false);
  const fLog = col('IsLog', false);
  const fView = col('ViewRestrictions', false);
  const fEntry = col('EntryRestrictions', false);
  const fieldKeys = new Set<string>();
  for (const row of fieldTable.body) {
    const formOid = trim(row[fForm]);
    const oid = trim(row[fOid]);
    if (!formOid || !oid) continue;
    const form = byOid.get(formOid);
    if (!form) throw new EdcBuildError('ALS_FIELD_FORM_MISSING', 'Fields.FormOID 无对应表单');
    const fieldKey = JSON.stringify([formOid, oid]);
    if (fieldKeys.has(fieldKey)) throw new EdcBuildError('ALS_FIELD_DUPLICATE', '同一表单内 FieldOID 重复');
    fieldKeys.add(fieldKey);
    const dictionary = fDict >= 0 ? trim(row[fDict]) : '';
    const unit = (fFixedUnit >= 0 ? trim(row[fFixedUnit]) : '') || (fUnitDict >= 0 ? trim(row[fUnitDict]) : '');
    const requiredValue = fRequired >= 0 ? trim(row[fRequired]) : '';
    assertBooleanCell('IsRequired', requiredValue);
    assertBooleanCell('DraftFieldActive', row[fActive]);
    assertBooleanCell('IsLog', row[fLog]);
    const field: FieldSpec = {
      oid,
      // 不将空值转成 TRUE/FALSE，也不重排或解析角色列表。
      fieldActive: row[fActive] ?? '',
      isLog: row[fLog] ?? '',
      viewRestrictions: row[fView] ?? '',
      entryRestrictions: row[fEntry] ?? '',
      variableOid: trim(row[fVariable]),
      preText: trim(row[fPre]),
      sasLabel: trim(row[fLabel]),
      headerText: fHeader >= 0 ? trim(row[fHeader]) : '',
      helpText: fHelp >= 0 ? trim(row[fHelp]) : '',
      controlType: trim(row[fControl]),
      dataFormat: fFormat >= 0 ? trim(row[fFormat]) : '',
      ...(dictionary ? { dictionary } : {}),
      ...(unit ? { unit } : {}),
      // 三态：列缺失或单元格为空 → undefined，不注入 required:false（parse∘emit 恒等）。
      ...(requiredValue !== '' ? { required: yesNo(requiredValue), requiredSource: row[fRequired] } : {}),
    };
    form.fields.push(field);
  }
  const folderTable = tableOf(foldersGrid, 'Folders');
  const folderOidColumn = columnOf(folderTable.headers, 'Folders', 'OID');
  const folderNameColumn = columnOf(folderTable.headers, 'Folders', 'FolderName', false);
  // folderRows 不按表头宽度补齐：emit 的表头是常量宽，补齐会造成 parse→emit→parse 宽度漂移。
  // 只做空洞归一（undefined→''），行宽保持原样（emit 按行写出，trailing 由 rowXml 收口）。
  const folderRows = folderTable.body
    .filter((row) => row.some((value) => trim(value) !== ''))
    .map((row) => Array.from({ length: row.length }, (_, index) => row[index] ?? ''));
  const folders = folderRows
    .map((row) => ({ oid: trim(row[folderOidColumn]), name: folderNameColumn >= 0 ? trim(row[folderNameColumn]) : '' }))
    .filter((folder) => folder.oid);
  // 码表：真实表头第一列 DataDictionaryName（兼容 DictionaryName/Name/OID 旧形状）。
  const dictionaries: DictionarySpec[] = [];
  const namesGrid = sheets['DataDictionaries'];
  const entriesGrid = sheets['DataDictionaryEntries'];
  if (namesGrid?.length) {
    const names = tableOf(namesGrid, 'DataDictionaries');
    const nameColumnRaw = columnOf(names.headers, 'DataDictionaries', 'DataDictionaryName', false);
    const nameColumn = nameColumnRaw >= 0 ? nameColumnRaw : columnOf(names.headers, 'DataDictionaries', 'OID', false);
    const dictionaryNames = names.body.map((row) => trim(row[nameColumn >= 0 ? nameColumn : 0])).filter(Boolean);
    const entriesByName = new Map<string, DictionarySpec['entries']>();
    if (entriesGrid?.length) {
      const entries = tableOf(entriesGrid, 'DataDictionaryEntries');
      const dictColumn = columnOf(entries.headers, 'DataDictionaryEntries', 'DataDictionaryName', false);
      const codedColumn = columnOf(entries.headers, 'DataDictionaryEntries', 'CodedData', false);
      const ordinalColumn = columnOf(entries.headers, 'DataDictionaryEntries', 'Ordinal', false);
      const userDataColumn = columnOf(entries.headers, 'DataDictionaryEntries', 'UserDataString', false);
      const specifyColumn = columnOf(entries.headers, 'DataDictionaryEntries', 'Specify', false);
      for (const [rowIndex, row] of entries.body.entries()) {
        const name = trim(row[dictColumn >= 0 ? dictColumn : 0]);
        if (!name) continue;
        const list = entriesByName.get(name) ?? [];
        list.push({
          codedData: trim(row[codedColumn >= 0 ? codedColumn : 1]),
          ordinal: Number(trim(row[ordinalColumn >= 0 ? ordinalColumn : 2]) || rowIndex + 1),
          userDataString: trim(row[userDataColumn >= 0 ? userDataColumn : 3]),
          specify: specifyColumn >= 0 ? yesNo(trim(row[specifyColumn])) : false,
        });
        entriesByName.set(name, list);
      }
    }
    for (const name of dictionaryNames) dictionaries.push({ name, entries: entriesByName.get(name) ?? [] });
  }
  // Matrices 声明 ↔ 网格：读入宽容（E1/E2）——全空行忽略、无主网格行忽略、声明无网格/网格无声明
  // 都只记 parseNotes（并给无网格矩阵标 gridMissing），绝不抛错：有缺陷的文件也要能做基准比对。
  // 产出侧严格（E3）：emit 前才校验一一对应并抛 MATRIX_GRID_MISMATCH。
  const parseNotes: string[] = [];
  const formsOids = new Set(forms.map((form) => form.oid));
  const normalizeOid = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const grids = parseMatrixGrids(sheets, formsOids, parseNotes);
  const matricesSheet = sheets['Matrices'];
  const declaredEntries: { oid: string; name: string }[] = [];
  if (matricesSheet?.length) {
    const declared = tableOf(matricesSheet, 'Matrices');
    const oidColumn = columnOf(declared.headers, 'Matrices', 'OID', false);
    const nameColumn = columnOf(declared.headers, 'Matrices', 'MatrixName', false);
    let blankRows = 0;
    for (const row of declared.body) {
      const oid = trim(row[oidColumn >= 0 ? oidColumn : 1]);
      const name = trim(row[nameColumn >= 0 ? nameColumn : 0]);
      if (!oid && !name) {
        blankRows += 1;
        continue;
      }
      declaredEntries.push({ oid: oid || name, name: name || oid });
    }
    if (blankRows > 0) parseNotes.push(`Matrices: ${blankRows} blank rows ignored`);
  }
  const declaredByOid = new Map(declaredEntries.map((entry) => [normalizeOid(entry.oid), entry]));
  const duplicateDeclarations = new Set<string>();
  const seenDeclarations = new Set<string>();
  for (const entry of declaredEntries) {
    const key = normalizeOid(entry.oid);
    if (seenDeclarations.has(key)) duplicateDeclarations.add(key);
    seenDeclarations.add(key);
  }
  // ③ 网格 sheet 名是归一形式（Matrix1#ALLCRF），声明是原始 oid（ALL_CRF）：按归一匹配取回声明的
  // 原始 oid 与 MatrixName，避免 parse→emit→parse 后 oid/name 漂移；找不到声明才用 sheet 名推导。
  for (const grid of grids) {
    if (!matrixGridPresent(grid, formsOids)) {
      grid.gridMissing = true;
      parseNotes.push(`Grid ${grid.oid} has no usable form row or folder column`);
    }
    const declared = declaredByOid.get(normalizeOid(grid.oid));
    if (declared) {
      grid.oid = declared.oid;
      grid.name = declared.name;
    } else {
      parseNotes.push(`Grid ${grid.oid} has no Matrices declaration; using sheet-derived oid`);
    }
  }
  for (const [key, entry] of declaredByOid) {
    if (!grids.some((grid) => normalizeOid(grid.oid) === key)) {
      parseNotes.push(`Matrix ${entry.oid} declared without grid`);
      grids.push({
        oid: entry.oid, name: entry.name, formOids: [], marks: new Map(),
        placement: /^u/i.test(entry.oid) ? 'single-first-folder' : undefined, gridMissing: true,
        grid: { header: [], rows: [] },
      });
    }
  }
  const draftGrid = sheets['CRFDraft'];
  let project = '';
  let draftName = '';
  let defaultMatrixOid = '';
  if (draftGrid && draftGrid.length > 1) {
    const draftHeaders = headerRow(draftGrid, 'CRFDraft');
    const valueOf = (header: string): string => {
      const index = draftHeaders.findIndex((entry) => entry.toLowerCase() === header.toLowerCase());
      return index >= 0 ? trim(draftGrid[1]?.[index]) : '';
    };
    project = valueOf('ProjectName');
    draftName = valueOf('DraftName');
    defaultMatrixOid = valueOf('DefaultMatrixOID');
  }
  const defaultGrid =
    grids.find((grid) => grid.oid === defaultMatrixOid) ??
    grids.find((grid) => /^(ALL_?CRF|ALLCRF)$/i.test(grid.oid)) ??
    grids[0];
  const formVisitCounts: Record<string, number> = {};
  for (const form of forms) formVisitCounts[form.oid] = defaultGrid?.marks.get(form.oid)?.size ?? 0;
  const derived = draftMetaFromName(draftName);
  // UnitDictionaryEntries 数据行数（D10 的输入；真实导出该 sheet 恒为空表）。
  const unitGrid = sheets['UnitDictionaryEntries'];
  const unitDictionaryEntryCount = unitGrid
    ? unitGrid.slice(1).filter((row) => row.some((value) => trim(value) !== '')).length
    : 0;
  return {
    project,
    draftName,
    logicMode: 'full',
    edcFamily: 'rave',
    forms,
    folders,
    matrices: grids.map((grid) => ({
      oid: grid.oid, name: grid.name, formOids: grid.formOids,
      ...(grid.placement ? { placement: grid.placement } : {}),
      ...(grid.gridMissing ? { gridMissing: true } : {}),
      ...(!declaredByOid.has(normalizeOid(grid.oid)) || duplicateDeclarations.has(normalizeOid(grid.oid))
        ? { declarationConflict: true } : {}),
      grid: { header: [...grid.grid.header], rows: grid.grid.rows.map((row) => [...row]) },
    })),
    dictionaries,
    draftMeta: {
      draftVersion: derived.draftVersion,
      draftDate: derived.draftDate,
      logic: parseLogic(sheets),
      formVisitCounts,
    },
    unitDictionaryEntryCount,
    folderRows,
    ...(parseNotes.length ? { parseNotes } : {}),
  };
}

/** Forms 真实 18 列（2026-12-16 探针实测）；写出时语义列落值、其余留空占位。 */
const FORMS_HEADER = ['OID', 'Ordinal', 'DraftFormName', 'DraftFormActive', 'HelpText', 'IsTemplate', 'IsSignatureRequired', 'IsEproForm', 'ViewRestrictions', 'EntryRestrictions', 'LogDirection', 'DDEOption', 'ConfirmationStyle', 'LinkFolderOID', 'LinkFormOID', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId'];
/** Fields 真实 51 列。 */
const FIELDS_HEADER = ['FormOID', 'FieldOID', 'Ordinal', 'DraftFieldNumber', 'DraftFieldName', 'DraftFieldActive', 'VariableOID', 'DataFormat', 'DataDictionaryName', 'UnitDictionaryName', 'CodingDictionary', 'ControlType', 'AcceptableFileExtensions', 'IndentLevel', 'PreText', 'FixedUnit', 'HeaderText', 'HelpText', 'SourceDocument', 'IsLog', 'DefaultValue', 'SASLabel', 'SASFormat', 'EproFormat', 'IsRequired', 'QueryFutureDate', 'IsVisible', 'IsTranslationRequired', 'AnalyteName', 'IsClinicalSignificance', 'QueryNonConformance', 'OtherVisits', 'CanSetRecordDate', 'CanSetDataPageDate', 'CanSetInstanceDate', 'CanSetSubjectDate', 'DoesNotBreakSignature', 'LowerRange', 'UpperRange', 'NCLowerRange', 'NCUpperRange', 'ViewRestrictions', 'EntryRestrictions', 'ReviewGroups', 'IsVisualVerify', 'FDownloadedFromObjectId', 'FSourceObjectId', 'VDownloadedFromObjectId', 'VSourceObjectId', 'FSourceUrlId', 'VSourceUrlId'];
const FOLDERS_HEADER = ['OID', 'Ordinal', 'FolderName', 'AccessDays', 'StartWinDays', 'Targetdays', 'EndWinDays', 'OverDueDays', 'CloseDays', 'ParentFolderOID', 'IsReusable', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId'];
const CRFDRAFT_HEADER = ['DraftName', 'DeleteExisting', 'ProjectName', 'ProjectType', 'PrimaryFormOID', 'DefaultMatrixOID', 'ConfirmationMessage', 'SignaturePrompt', 'LabStandardGroup', 'ReferenceLabs', 'AlertLabs', 'SyncOIDProject', 'SyncOIDDraft', 'SyncOIDProjectType', 'SyncOIDOriginIsVersion', 'SourceUrlId'];
const CHECKS_HEADER = ['CheckName', 'CheckActive', 'BypassDuringMigration', 'Infix', 'CopySource', 'NeedsRetesting', 'RetestingReason', 'OID', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId'];
const DERIVATIONS_HEADER = ['DerivationName', 'Active', 'FolderOID', 'FormOID', 'FieldOID', 'VariableOID', 'RecordPosition', 'AllVariablesInFolders', 'AllVariablesInFields', 'FormRepeatNumber', 'FolderRepeatNumber', 'BypassDuringMigration', 'CopySource', 'NeedsRetesting', 'RetestingReason', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId'];
const DERIVATION_STEPS_HEADER = ['DerivationName', 'StepOrdinal', 'DataFormat', 'VariableOID', 'StepValue', 'StepFunction', 'FolderOID', 'FormOID', 'FieldOID', 'CustomFunction', 'RecordPosition', 'LogicalRecordPosition', 'Scope', 'OrderBy', 'FormRepeatNumber', 'FolderRepeatNumber'];
const CUSTOM_FUNCTIONS_HEADER = ['FunctionName', 'SourceCode', 'Lang', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId'];

function headerOnlyRowSet(headers: string[]): string[][] {
  return [[...headers]];
}

function sparseRow(values: Record<number, string>, width: number): string[] {
  const row: string[] = [];
  for (let index = 0; index < width; index += 1) row.push(values[index] ?? '');
  return row;
}

function emitTemplate(spec: BuildSpec): Buffer {
  assertMatrixIdentity(spec.matrices);
  const formOids = new Set(spec.forms.map(form => form.oid));
  for (const form of spec.forms) for (const field of form.fields) {
    assertBooleanCell('DraftFieldActive', field.fieldActive);
    assertBooleanCell('IsLog', field.isLog);
    assertBooleanCell('IsRequired', field.requiredSource);
  }
  // 产出侧严格（E3）：声明与网格必须一一对应——gridMissing 矩阵（声明而无网格）禁止写盘。
  const invalid = spec.matrices.filter(matrix => matrix.gridMissing || (spec.logicMode === 'full' &&
    (matrix.grid ? !matrixGridPresent(matrix, formOids)
      : !spec.folders.length || !matrix.formOids.some(oid => formOids.has(oid)))));
  if (invalid.length || (spec.logicMode === 'full' && !spec.matrices.length)) {
    throw new EdcBuildError('MATRIX_GRID_MISMATCH', `矩阵缺少网格、有效表单行或夹列：${invalid.map(m => m.oid).join(', ')}`);
  }
  const sheets: SheetGrid = {};
  sheets['CRFDraft'] = [CRFDRAFT_HEADER, sparseRow({
    0: spec.draftName, 1: 'FALSE', 2: spec.project, 3: 'Project',
    4: spec.forms[0]?.oid ?? '', 5: spec.matrices[0]?.oid ?? '',
  }, CRFDRAFT_HEADER.length)];
  sheets['Forms'] = [
    FORMS_HEADER,
    ...spec.forms.map((form, index) => sparseRow({ 0: form.oid, 1: String(index + 1), 2: form.name, 3: form.active ? 'TRUE' : 'FALSE',
      8: form.viewRestrictions ?? '', 9: form.entryRestrictions ?? '' }, FORMS_HEADER.length)),
  ];
  sheets['Fields'] = [
    FIELDS_HEADER,
    ...spec.forms.flatMap((form) =>
      form.fields.map((field, index) => sparseRow({
        0: form.oid, 1: field.oid, 2: String(index + 1), 5: field.fieldActive ?? 'TRUE', 6: field.variableOid,
        7: field.dataFormat, 8: field.dictionary ?? '', 11: field.controlType,
        14: field.preText, 15: field.unit ?? '', 16: field.headerText,
        // (b) K3 待审标注存在时落 HelpText 列（parse 读回 helpText），保证标注不丢。
        17: field.helpNote ?? field.helpText,
        19: field.isLog ?? '', 21: field.sasLabel,
        41: field.viewRestrictions ?? '', 42: field.entryRestrictions ?? '',
        // 保留参考库布尔字面量。裁决改变必填含义时，按新的布尔值写出。
        24: field.requiredSource && yesNo(field.requiredSource) === field.required
          ? field.requiredSource : field.required === true ? 'TRUE' : field.required === false ? 'FALSE' : '',
      }, FIELDS_HEADER.length)),
    ),
  ];
  // 参考库 Folders 数据行原样写回（参考库是唯一权威）；无参考行时按规格文件夹合成。
  sheets['Folders'] = [
    FOLDERS_HEADER,
    ...(spec.folderRows?.length ? spec.folderRows.map((row) => [...row]) : spec.folders.map((folder, index) => sparseRow({ 0: folder.oid, 1: String(index + 1), 2: folder.name }, FOLDERS_HEADER.length))),
  ];
  sheets['DataDictionaries'] = [['DataDictionaryName', 'OID', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId'], ...spec.dictionaries.map((dictionary) => [dictionary.name, dictionary.name, '', '', ''])];
  sheets['DataDictionaryEntries'] = [
    ['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'],
    ...spec.dictionaries.flatMap((dictionary) =>
      dictionary.entries.map((entry) => [dictionary.name, entry.codedData, String(entry.ordinal), entry.userDataString, entry.specify ? 'TRUE' : 'FALSE']),
    ),
  ];
  sheets['UnitDictionaries'] = headerOnlyRowSet(['UnitDictionaryName', 'StandardUnitName', 'OID', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId']);
  sheets['UnitDictionaryEntries'] = headerOnlyRowSet(['UnitDictionaryName', 'CodedUnit', 'Ordinal', 'ConstantA', 'ConstantB', 'ConstantC', 'ConstantK', 'UnitString']);
  sheets['Matrices'] = [['MatrixName', 'OID', 'Addable', 'Maximum', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId'], ...spec.matrices.map((matrix) => [matrix.name, matrix.oid, 'FALSE', '0', '', '', ''])];
  // 矩阵网格：每个矩阵一个 `Matrix<N>#<OID 归一>` sheet（与 Matrices 声明一一对应）。
  // 网格原样写回（参考库权威，parse→emit→parse 逐格恒等）；无网格的构造矩阵才按旧规则合成
  // （ALL* 用 formVisitCounts 计数——X 只来自真实来源；U* 单点落在首个夹列）。
  const gridSheetName = (index: number, oid: string) => `Matrix${index + 1}#${oid.toUpperCase().replace(/[^A-Z0-9]/g, '')}`;
  spec.matrices.forEach((matrix, index) => {
    if (matrix.grid) {
      sheets[gridSheetName(index, matrix.oid)] = [matrix.grid.header, ...matrix.grid.rows.map((row) => [...row])];
      return;
    }
    const folderOids = spec.folders.map((folder) => folder.oid);
    const rows: string[][] = [[`Matrix: ${matrix.name}`, ...folderOids]];
    const singleFirst = matrix.placement === 'single-first-folder' || /^u/i.test(matrix.oid);
    for (const formOid of matrix.formOids) {
      const row: string[] = [formOid];
      if (singleFirst) {
        if (folderOids.length > 0) row.push('X');
      } else {
        const count = spec.draftMeta.formVisitCounts[formOid] ?? 0;
        for (let offset = 0; offset < folderOids.length; offset += 1) row.push(offset < count ? 'X' : '');
      }
      rows.push(row);
    }
    sheets[gridSheetName(index, matrix.oid)] = rows;
  });
  const logic = spec.draftMeta.logic;
  sheets['Checks'] = [
    CHECKS_HEADER,
    ...logic.checks.map((check) => sparseRow({ 0: check.oid, 1: 'TRUE', 2: 'TRUE', 3: check.description ?? '', 5: 'FALSE', 7: check.oid }, CHECKS_HEADER.length)),
  ];
  sheets['CheckSteps'] = headerOnlyRowSet(['CheckName', 'StepOrdinal', 'CheckFunction', 'StaticValue', 'DataFormat', 'VariableOID', 'FolderOID', 'FormOID', 'FieldOID', 'RecordPosition', 'CustomFunction', 'LogicalRecordPosition', 'Scope', 'OrderBy', 'FormRepeatNumber', 'FolderRepeatNumber']);
  sheets['CheckActions'] = headerOnlyRowSet(['CheckName', 'FolderOID', 'FormOID', 'FieldOID', 'VariableOID', 'RecordPosition', 'PageRepeatNumber', 'InstanceRepeatNumber', 'LogicalRecordPosition', 'Scope', 'OrderBy', 'ActionType', 'ActionString', 'ActionHeader', 'ActionOptions', 'TargetID', 'ActionScript']);
  sheets['Derivations'] = [
    DERIVATIONS_HEADER,
    ...logic.derivations.map((derivation) => sparseRow({ 0: derivation.oid, 1: 'TRUE' }, DERIVATIONS_HEADER.length)),
  ];
  sheets['DerivationSteps'] = [
    DERIVATION_STEPS_HEADER,
    ...logic.derivations
      .filter((derivation) => derivation.expression)
      .map((derivation) => sparseRow({ 0: derivation.oid, 1: '1', 5: derivation.expression! }, DERIVATION_STEPS_HEADER.length)),
  ];
  sheets['LabVariableMappings'] = [['GlobalVariableOID', 'FormOID', 'FieldOID', 'FolderOID', 'LocationMethod'], ...logic.labMappings.map((oid) => [oid, '', '', '', ''])];
  sheets['CustomFunctions'] = [
    CUSTOM_FUNCTIONS_HEADER,
    ...logic.customFunctions.map((fn) => sparseRow({ 0: fn.oid, 1: fn.body ?? '' }, CUSTOM_FUNCTIONS_HEADER.length)),
  ];
  sheets['EmailAlerts'] = [headerOnlyRowSet(['UniqueId', 'EmailAlertType', 'EffectiveDate', 'DaysToTrigger', 'Locale', 'SubjectString', 'BodyString', 'ToEmailString', 'CCEmailString', 'BCCEmailString'])[0], ...logic.emailAlerts.map((oid) => [oid])];
  sheets['CoderConfiguration'] = [['FormOID', 'FieldOID', 'CodingLevel', 'Priority', 'Locale', 'IsApprovalRequired', 'IsAutoApproval'], ...logic.coderTerms.map((oid) => [oid, '', '', '', '', '', ''])];
  sheets['CoderSupplementalTerms'] = headerOnlyRowSet(['FormOID', 'FieldOID', 'SupplementalTerm']);
  sheets['CoderComponentTerms'] = headerOnlyRowSet(['FormOID', 'FieldOID', 'ComponentTerm', 'ComponentName']);
  sheets['Integrations'] = headerOnlyRowSet(['FormOID', 'FieldOID', 'Integration', 'Configuration', 'Value']);
  sheets['AnalytesInTheStudy'] = headerOnlyRowSet(['AnalytesCode', 'AnalytesName', 'LBTESTCD']);
  return emitSpreadsheetML(sheets);
}

export const raveAdapter: EdcBuildAdapter = {
  familyId: 'rave',
  isImplemented: true,
  // async 方法：解析/写出失败以 rejected promise 表达，不让同步异常逃逸出接口。
  async parseTemplate(buffer: Buffer): Promise<BuildSpec> {
    return parseTemplate(buffer);
  },
  async emit(spec: BuildSpec): Promise<Buffer> {
    return emitTemplate(spec);
  },
  dimensions: (a: BuildSpec, b: BuildSpec): DimensionResult[] => benchmark(a, b).dimensions,
};
