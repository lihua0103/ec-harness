/** 对账内核：预期 BuildSpec（Matrix 声明）↔ 实际 BuildSpec（已构建 ALS）逐行（逐表单）对账。
 *  行=表单（按 OID 并集）：same=字段集合逐项一致；declared=只在预期里声明（实际缺表/缺字段）；
 *  not-collected=该行带 drop_rows 裁决（已声明/不收集），ALS 里出现不计 mismatch；
 *  mismatch=两边都有但字段内容不同，或只在实际里出现（diffs 标明方向 UNDECLARED）。
 *  not-collected 计入 declared（已声明侧）。 */
import type { BuildSpec, FieldSpec, FormSpec } from '../model/build-spec.js';
import { EdcBuildError } from '../errors.js';

export interface FieldDiff { path: string; expected: string; actual: string }
export interface ReconcileRowDetail { row: number | null; oid: string; status: 'same' | 'declared' | 'not-collected' | 'mismatch'; diffs: FieldDiff[] }
export interface ReconcileResult {
  rows: number;
  same: number;
  declared: number;
  mismatch: number;
  rowsDetail: ReconcileRowDetail[];
}

export interface ReconcileOptions {
  /** 带 drop_rows 裁决的矩阵行号集合（行号对应 rowByOid 的值）。 */
  droppedRows?: ReadonlySet<number>;
}

export interface ReconcileResult {
  rows: number;
  same: number;
  declared: number;
  mismatch: number;
  rowsDetail: ReconcileRowDetail[];
  /** 本轮实际比对的范围（P1②：字段全属性/active/码表条目/Folders/矩阵网格）。 */
  compared: string[];
  /** 明确不比对的范围（逻辑层与草稿元数据按 draft/full 政策排除）。 */
  notCompared: string[];
  /** 段级差异（Folders/码表条目/矩阵网格逐格），不计入 rows/mismatch，单独返回。 */
  sectionDiffs: FieldDiff[];
}

const COMPARED_FIELD_KEYS = ['variableOid', 'preText', 'sasLabel', 'headerText', 'helpText', 'controlType', 'dataFormat', 'unit', 'fieldActive', 'isLog', 'viewRestrictions', 'entryRestrictions'] as const;
const COMPARED_SECTIONS = [
  'forms.fields(variableOid,preText,sasLabel,headerText,helpText,controlType,dataFormat,dictionary,unit,required,fieldActive,isLog,viewRestrictions,entryRestrictions)',
  'forms.active', 'forms.viewRestrictions', 'forms.entryRestrictions',
  'dictionaries.entries(codedData,ordinal,userDataString,specify)',
  'folders(OID,name)',
  'matrices(declarations,header,per-form-X-columns)',
];
const NOT_COMPARED_SECTIONS = ['logic layer（按 draft/full 政策排除）', 'draft metadata（draftName/draftMeta）'];

function fieldDiffs(expected: FieldSpec, actual: FieldSpec): FieldDiff[] {
  const diffs: FieldDiff[] = [];
  for (const key of COMPARED_FIELD_KEYS) {
    // helpText 用「有效文案」归一：helpNote（K3 待审标注）优先于 helpText，两侧同算（第八条）。
    const valueOf = (field: FieldSpec) => {
      if (key === 'helpText') return field.helpNote ?? field.helpText;
      if (key === 'fieldActive') return field.fieldActive ?? 'TRUE';
      return field[key];
    };
    const a = String(valueOf(expected) ?? '');
    const b = String(valueOf(actual) ?? '');
    if (a !== b) diffs.push({ path: `fields.${expected.oid}.${key}`, expected: a, actual: b });
  }
  const aDict = expected.dictionary ?? '';
  const bDict = actual.dictionary ?? '';
  if (aDict !== bDict) diffs.push({ path: `fields.${expected.oid}.dictionary`, expected: aDict, actual: bDict });
  const aReq = expected.required === undefined ? '' : expected.required ? 'Yes' : 'No';
  const bReq = actual.required === undefined ? '' : actual.required ? 'Yes' : 'No';
  if (aReq !== bReq) diffs.push({ path: `fields.${expected.oid}.required`, expected: aReq, actual: bReq });
  return diffs;
}

function formDiffs(expected: FormSpec, actual: FormSpec): FieldDiff[] {
  const diffs: FieldDiff[] = [];
  if (expected.active !== actual.active) {
    diffs.push({ path: `forms.${expected.oid}.active`, expected: String(expected.active), actual: String(actual.active) });
  }
  for (const key of ['viewRestrictions', 'entryRestrictions'] as const) {
    if ((expected[key] ?? '') !== (actual[key] ?? '')) {
      diffs.push({ path: `forms.${expected.oid}.${key}`, expected: expected[key] ?? '', actual: actual[key] ?? '' });
    }
  }
  const actualByOid = new Map(actual.fields.map((field) => [field.oid, field]));
  for (const field of expected.fields) {
    const counterpart = actualByOid.get(field.oid);
    if (!counterpart) {
      diffs.push({ path: `fields.${field.oid}`, expected: 'declared', actual: 'missing' });
      continue;
    }
    diffs.push(...fieldDiffs(field, counterpart));
  }
  const expectedOids = new Set(expected.fields.map((field) => field.oid));
  for (const field of actual.fields) {
    if (!expectedOids.has(field.oid)) diffs.push({ path: `fields.${field.oid}`, expected: 'absent', actual: 'undeclared' });
  }
  return diffs;
}

/** 码表条目规范化（按 codedData 排序的四列清单），字符串相等即一致。 */
function dictionaryFingerprint(spec: BuildSpec): Map<string, string> {
  const map = new Map<string, string>();
  for (const dictionary of spec.dictionaries) {
    const entries = dictionary.entries
      .map((entry) => `${entry.codedData}|${entry.ordinal}|${entry.userDataString}|${entry.specify ? 'TRUE' : 'FALSE'}`)
      .sort();
    map.set(dictionary.name, JSON.stringify(entries));
  }
  return map;
}

function xColumns(grid: { header: string[]; rows: string[][] }, formOid: string): string[] {
  const row = grid.rows.find((entry) => (entry[0] ?? '').trim() === formOid);
  if (!row) return ['<missing row>'];
  const labels: string[] = [];
  grid.header.slice(1).forEach((label, offset) => {
    if ((row[offset + 1] ?? '').trim()) labels.push((label ?? '').trim());
  });
  return labels.sort();
}

/** 段级比对（P1②）：Folders/码表条目/矩阵网格逐格；差异进 sectionDiffs，不计入 rows/mismatch。 */
function sectionDiffsOf(expected: BuildSpec, actual: BuildSpec): FieldDiff[] {
  const diffs: FieldDiff[] = [];
  // Folders（OID 与名称）
  const folderUnion = new Map<string, { name: string; source: string }>();
  for (const folder of expected.folders) folderUnion.set(folder.oid, { name: folder.name, source: 'expected' });
  for (const folder of actual.folders) {
    const held = folderUnion.get(folder.oid);
    if (!held) folderUnion.set(folder.oid, { name: folder.name, source: 'actual' });
    else held.source = 'both';
  }
  for (const [oid, info] of folderUnion) {
    if (info.source !== 'both') {
      diffs.push({ path: `folders.${oid}`, expected: info.source === 'expected' ? info.name : 'absent', actual: info.source === 'actual' ? info.name : 'missing' });
      continue;
    }
    const nameA = expected.folders.find((folder) => folder.oid === oid)!.name;
    const nameB = actual.folders.find((folder) => folder.oid === oid)!.name;
    if (nameA !== nameB) diffs.push({ path: `folders.${oid}.name`, expected: nameA, actual: nameB });
  }
  // 码表条目
  const expectedDicts = dictionaryFingerprint(expected);
  const actualDicts = dictionaryFingerprint(actual);
  for (const [name, fingerprint] of expectedDicts) {
    const counterpart = actualDicts.get(name);
    if (counterpart === undefined) diffs.push({ path: `dictionaries.${name}`, expected: fingerprint, actual: 'missing' });
    else if (counterpart !== fingerprint) diffs.push({ path: `dictionaries.${name}.entries`, expected: fingerprint, actual: counterpart });
  }
  for (const [name, fingerprint] of actualDicts) {
    if (!expectedDicts.has(name)) diffs.push({ path: `dictionaries.${name}`, expected: 'absent', actual: fingerprint });
  }
  // 避免按 OID 建表时将重复网格覆盖成表面一致。
  for (const [side, matrices] of [['expected', expected.matrices], ['actual', actual.matrices]] as const) {
    const seen = new Set<string>();
    for (const m of matrices) {
      const key = m.oid.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (m.declarationConflict || m.gridMissing || !key || seen.has(key)) {
        diffs.push({ path: `matrices.${m.oid}.gridIdentity`, expected: 'one declaration and grid', actual: `${side}: missing or ambiguous` });
      }
      seen.add(key);
    }
  }
  // 矩阵：声明（OID/名称）、表头、每表单 X 列集合
  const matrixUnion = new Map<string, { expected?: typeof expected.matrices[number]; actual?: typeof expected.matrices[number] }>();
  for (const matrix of expected.matrices) matrixUnion.set(matrix.oid, { ...matrixUnion.get(matrix.oid), expected: matrix });
  for (const matrix of actual.matrices) matrixUnion.set(matrix.oid, { ...matrixUnion.get(matrix.oid), actual: matrix });
  for (const [oid, pair] of matrixUnion) {
    if (pair.expected && !pair.actual) {
      diffs.push({ path: `matrices.${oid}`, expected: pair.expected.name, actual: 'missing' });
      continue;
    }
    if (!pair.expected && pair.actual) {
      diffs.push({ path: `matrices.${oid}`, expected: 'absent', actual: pair.actual.name });
      continue;
    }
    const a = pair.expected!;
    const b = pair.actual!;
    if (a.name !== b.name) diffs.push({ path: `matrices.${oid}.name`, expected: a.name, actual: b.name });
    const formOids = new Set([...a.formOids, ...b.formOids]);
    if (a.grid && b.grid) {
      if (JSON.stringify(a.grid.header) !== JSON.stringify(b.grid.header)) {
        diffs.push({ path: `matrices.${oid}.header`, expected: JSON.stringify(a.grid.header), actual: JSON.stringify(b.grid.header) });
      }
      for (const formOid of formOids) {
        const xa = xColumns(a.grid, formOid);
        const xb = xColumns(b.grid, formOid);
        if (JSON.stringify(xa) !== JSON.stringify(xb)) {
          diffs.push({ path: `matrices.${oid}.form.${formOid}.xcolumns`, expected: JSON.stringify(xa), actual: JSON.stringify(xb) });
        }
      }
    }
  }
  return diffs;
}

/** 逐表单对账；expected/actual 都来自同一套模型，缺表按 declared（预期独有）处理。 */
export function reconcile(expected: BuildSpec, actual: BuildSpec, rowByOid: Readonly<Record<string, number>> = {}, options: ReconcileOptions = {}): ReconcileResult {
  if (!expected.forms.length && !actual.forms.length) {
    throw new EdcBuildError('RECONCILE_EMPTY', '两侧都没有任何表单，无法对账');
  }
  const dropped = options.droppedRows ?? new Set<number>();
  const rowsDetail: ReconcileRowDetail[] = [];
  const oids = [...new Set([...expected.forms.map((form) => form.oid), ...actual.forms.map((form) => form.oid)])];
  const expectedByOid = new Map(expected.forms.map((form) => [form.oid, form]));
  const actualByOid = new Map(actual.forms.map((form) => [form.oid, form]));
  for (const oid of oids) {
    const expectedForm = expectedByOid.get(oid);
    const actualForm = actualByOid.get(oid);
    if (expectedForm && !actualForm) {
      rowsDetail.push({ row: rowByOid[oid] ?? null, oid, status: 'declared', diffs: [{ path: 'form', expected: 'declared', actual: 'missing' }] });
      continue;
    }
    if (!expectedForm && actualForm) {
      const row = rowByOid[oid] ?? null;
      if (row !== null && dropped.has(row)) {
        // 已声明/不收集：该行带 drop_rows 裁决，ALS 里出现不算 mismatch。
        rowsDetail.push({ row, oid, status: 'not-collected', diffs: [{ path: 'form', expected: 'declared-not-collected', actual: 'present-in-als' }] });
        continue;
      }
      rowsDetail.push({ row, oid, status: 'mismatch', diffs: [{ path: 'form', expected: 'absent', actual: 'undeclared' }] });
      continue;
    }
    const diffs = formDiffs(expectedForm!, actualForm!);
    rowsDetail.push({ row: rowByOid[oid] ?? null, oid, status: diffs.length ? 'mismatch' : 'same', diffs });
  }
  // (e) 每个 Matrix 行都必须有一条记录：被 drop_rows 裁决的行（无论 ALS 里有没有）状态 not-collected。
  for (const [oid, rowValue] of Object.entries(rowByOid)) {
    const row = Number(rowValue);
    if (!dropped.has(row) || rowsDetail.some((detail) => detail.row === row)) continue;
    rowsDetail.push({
      row,
      oid,
      status: 'not-collected',
      diffs: [{ path: 'form', expected: 'declared-not-collected', actual: actualByOid.has(oid) ? 'present-in-als' : 'absent' }],
    });
  }
  const count = (status: ReconcileRowDetail['status']) => rowsDetail.filter((row) => row.status === status).length;
  const sectionDiffs = sectionDiffsOf(expected, actual);
  return {
    rows: rowsDetail.length,
    same: count('same'),
    declared: count('declared') + count('not-collected'),
    mismatch: count('mismatch'),
    rowsDetail,
    compared: [...COMPARED_SECTIONS],
    notCompared: [...NOT_COMPARED_SECTIONS],
    sectionDiffs,
  };
}
