/** BuildSpec → Rave SpreadsheetML 草稿：按人工导出的标准列头写 Folders / Forms / Fields /
 *  DataDictionaries / DataDictionaryEntries / Matrices / Matrix1#ALLCRF 等 sheet，最后交 emitSpreadsheetML 落 XML。
 *  列名与 rave 适配器一致（按表头名取列），另把 DraftFieldName 补上与 PreText 相同的标签以便读取器回读 label。 */
import { emitSpreadsheetML, type SheetGrid } from '../../edc/rave/xls.js';
import type { BuildSpec, FieldSpec } from '../../model/build-spec.js';
import type { DesignMeta } from './types.js';

const CRFDRAFT_HEADER = ['DraftName', 'DeleteExisting', 'ProjectName', 'ProjectType', 'PrimaryFormOID', 'DefaultMatrixOID', 'ConfirmationMessage', 'SignaturePrompt', 'LabStandardGroup', 'ReferenceLabs', 'AlertLabs', 'SyncOIDProject', 'SyncOIDDraft', 'SyncOIDProjectType', 'SyncOIDOriginIsVersion', 'SourceUrlId'];
const FORMS_HEADER = ['OID', 'Ordinal', 'DraftFormName', 'DraftFormActive', 'HelpText', 'IsTemplate', 'IsSignatureRequired', 'IsEproForm', 'ViewRestrictions', 'EntryRestrictions', 'LogDirection', 'DDEOption', 'ConfirmationStyle', 'LinkFolderOID', 'LinkFormOID', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId'];
const FOLDERS_HEADER = ['OID', 'Ordinal', 'FolderName', 'AccessDays', 'StartWinDays', 'Targetdays', 'EndWinDays', 'OverDueDays', 'CloseDays', 'ParentFolderOID', 'IsReusable', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId'];
const FIELDS_HEADER = ['FormOID', 'FieldOID', 'Ordinal', 'DraftFieldNumber', 'DraftFieldName', 'DraftFieldActive', 'VariableOID', 'DataFormat', 'DataDictionaryName', 'UnitDictionaryName', 'CodingDictionary', 'ControlType', 'AcceptableFileExtensions', 'IndentLevel', 'PreText', 'FixedUnit', 'HeaderText', 'HelpText', 'SourceDocument', 'IsLog', 'DefaultValue', 'SASLabel', 'SASFormat', 'EproFormat', 'IsRequired', 'QueryFutureDate', 'IsVisible', 'IsTranslationRequired', 'AnalyteName', 'IsClinicalSignificance', 'QueryNonConformance', 'OtherVisits', 'CanSetRecordDate', 'CanSetDataPageDate', 'CanSetInstanceDate', 'CanSetSubjectDate', 'DoesNotBreakSignature', 'LowerRange', 'UpperRange', 'NCLowerRange', 'NCUpperRange', 'ViewRestrictions', 'EntryRestrictions', 'ReviewGroups', 'IsVisualVerify', 'FDownloadedFromObjectId', 'FSourceObjectId', 'VDownloadedFromObjectId', 'VSourceObjectId', 'FSourceUrlId', 'VSourceUrlId'];
const DICTIONARIES_HEADER = ['DataDictionaryName', 'OID', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId'];
const DICTIONARY_ENTRIES_HEADER = ['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'];
const MATRICES_HEADER = ['MatrixName', 'OID', 'Addable', 'Maximum', 'DownloadedFromObjectId', 'SourceObjectId', 'SourceUrlId'];

const yesNo = (value: string): boolean => ['yes', 'true', '1'].includes(value.trim().toLowerCase());

function rowOf(headers: readonly string[], values: Record<number, string>): string[] {
  return Array.from({ length: headers.length }, (_, index) => values[index] ?? '');
}

function requiredCell(field: FieldSpec): string {
  const source = field.requiredSource;
  if (source && yesNo(source) === field.required) return source;
  return field.required === true ? 'TRUE' : field.required === false ? 'FALSE' : '';
}

function formRows(spec: BuildSpec, meta?: DesignMeta): string[][] {
  const formMeta = new Map((meta?.forms ?? []).map((entry) => [entry.oid, entry]));
  return spec.forms.map((form, index) => rowOf(FORMS_HEADER, {
    0: form.oid,
    1: String(formMeta.get(form.oid)?.ordinal ?? index + 1),
    2: form.name,
    3: form.active ? 'TRUE' : 'FALSE',
    8: form.viewRestrictions ?? '',
    9: form.entryRestrictions ?? '',
    10: formMeta.get(form.oid)?.isLog === true ? 'TRUE' : '',
  }));
}

function fieldRow(formOid: string, field: FieldSpec, ordinal: number): string[] {
  return rowOf(FIELDS_HEADER, {
    0: formOid,
    1: field.oid,
    2: String(ordinal),
    4: field.preText,
    5: field.fieldActive ?? '',
    6: field.variableOid,
    7: field.dataFormat,
    8: field.dictionary ?? '',
    9: field.unit ?? '',
    11: field.controlType,
    14: field.preText,
    16: field.headerText,
    17: field.helpNote ?? field.helpText,
    19: field.isLog ?? '',
    21: field.sasLabel,
    24: requiredCell(field),
    41: field.viewRestrictions ?? '',
    42: field.entryRestrictions ?? '',
  });
}

function fieldRows(spec: BuildSpec, meta?: DesignMeta): string[][] {
  const ordinals = new Map((meta?.fields ?? []).map((entry) => [`${entry.formOid}\u0000${entry.oid}`, entry.ordinal]));
  const rows: string[][] = [];
  for (const form of spec.forms) {
    form.fields.forEach((field, index) => {
      rows.push(fieldRow(form.oid, field, ordinals.get(`${form.oid}\u0000${field.oid}`) ?? index + 1));
    });
  }
  for (const extra of meta?.extraFields ?? []) {
    rows.push(fieldRow(extra.formOid, extra.field, extra.ordinal ?? rows.length + 1));
  }
  return rows;
}

function folderRows(spec: BuildSpec, meta?: DesignMeta): string[][] {
  const ordinals = new Map((meta?.folders ?? []).map((entry) => [entry.oid, entry.ordinal]));
  return spec.folders.map((folder, index) => rowOf(FOLDERS_HEADER, {
    0: folder.oid,
    1: String(ordinals.get(folder.oid) ?? index + 1),
    2: folder.name,
    10: 'FALSE',
  }));
}

function dictionarySheets(spec: BuildSpec, meta?: DesignMeta): { dictionaries: string[][]; entries: string[][] } {
  const oids = new Map((meta?.dictionaries ?? []).map((entry) => [entry.name, entry.oid]));
  const dictionaries = [DICTIONARIES_HEADER, ...spec.dictionaries.map((dictionary) => [
    dictionary.name, oids.get(dictionary.name) ?? dictionary.name, '', '', '',
  ])];
  const entries = [
    DICTIONARY_ENTRIES_HEADER,
    ...spec.dictionaries.flatMap((dictionary) => dictionary.entries.map((entry) => [
      dictionary.name, entry.codedData, String(entry.ordinal), entry.userDataString, entry.specify ? 'TRUE' : 'FALSE',
    ])),
  ];
  return { dictionaries, entries };
}

function matrixGrid(matrix: BuildSpec['matrices'][number], spec: BuildSpec): string[][] {
  if (matrix.grid) {
    const width = matrix.grid.header.length;
    return [
      matrix.grid.header.map((value) => value ?? ''),
      ...matrix.grid.rows.map((row) => Array.from({ length: width }, (_, index) => row[index] ?? '')),
    ];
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
  return rows;
}

export function buildSpecToSpreadsheetML(spec: BuildSpec, meta?: DesignMeta): Buffer {
  const sheets: SheetGrid = {};
  sheets['CRFDraft'] = [
    CRFDRAFT_HEADER,
    rowOf(CRFDRAFT_HEADER, {
      0: spec.draftName, 1: 'FALSE', 2: spec.project, 3: 'Project',
      4: spec.forms[0]?.oid ?? '', 5: spec.matrices[0]?.oid ?? 'ALL_CRF',
    }),
  ];
  sheets['Forms'] = [FORMS_HEADER, ...formRows(spec, meta)];
  sheets['Fields'] = [FIELDS_HEADER, ...fieldRows(spec, meta)];
  sheets['Folders'] = [FOLDERS_HEADER, ...folderRows(spec, meta)];
  const { dictionaries, entries } = dictionarySheets(spec, meta);
  sheets['DataDictionaries'] = dictionaries;
  sheets['DataDictionaryEntries'] = entries;
  sheets['Matrices'] = [
    MATRICES_HEADER,
    ...spec.matrices.map((matrix) => [matrix.name, matrix.oid, 'FALSE', '0', '', '', '']),
  ];
  spec.matrices.forEach((matrix, index) => {
    const sheetName = `Matrix${index + 1}#${matrix.oid.toUpperCase().replace(/[^A-Z0-9]/g, '')}`;
    sheets[sheetName] = matrixGrid(matrix, spec);
  });
  return emitSpreadsheetML(sheets);
}
