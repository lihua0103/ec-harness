/** 五层对照：访视、表单、字段、码表、访视矩阵。每层产出分节计数、差异项与 Excel 对照行。 */
import type {
  AlsDictionary,
  AlsField,
  AlsFolder,
  AlsForm,
  AlsMatrix,
} from '../../model/als-design.js';
import {
  booleanAttributeDiffers,
  normalizeOid,
  normalizeText,
  normalizeVisitOid,
  textAttributeDiffers,
  visitSetDiffers,
} from './normalize.js';
import type { DiffItem, DiffSection, SectionSummary } from './types.js';

export interface LayerResult<Row> {
  summary: SectionSummary;
  items: DiffItem[];
  rows: Row[];
}

export interface AttributeStats {
  matchedTotal: number;
  fullyEqual: number;
}

export type RowStatus = 'match' | 'diff' | 'onlyBaseline' | 'onlyGenerated';

export interface FolderRow {
  key: string;
  status: RowStatus;
  baseline?: AlsFolder;
  generated?: AlsFolder;
  diffs: string[];
}

export interface FormRow {
  key: string;
  status: RowStatus;
  baseline?: AlsForm;
  generated?: AlsForm;
  diffs: string[];
}

export interface FieldRow {
  key: string;
  status: RowStatus;
  baseline?: AlsField;
  generated?: AlsField;
  diffs: string[];
}

export interface DictionaryRow {
  key: string;
  status: RowStatus;
  baseline?: AlsDictionary;
  generated?: AlsDictionary;
  matchBy: '' | 'oid' | 'name';
  diffs: string[];
}

export interface MatrixRow {
  formKey: string;
  visitKey: string;
  baseline: boolean;
  generated: boolean;
  status: Exclude<RowStatus, 'diff'>;
}

export interface FolderCompareResult extends LayerResult<FolderRow>, AttributeStats {}
export interface FormCompareResult extends LayerResult<FormRow>, AttributeStats {
  matchedFormKeys: Set<string>;
}
export interface FieldCompareResult extends LayerResult<FieldRow>, AttributeStats {}
export interface DictionaryCompareResult extends LayerResult<DictionaryRow>, AttributeStats {
  entryIntersection: number;
  entryUnion: number;
}
export interface MatrixCompareResult extends LayerResult<MatrixRow> {
  cellIntersection: number;
  cellUnion: number;
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

function unionKeys(...maps: ReadonlyArray<ReadonlyMap<string, unknown>>): string[] {
  const keys = new Set<string>();
  for (const map of maps) for (const key of map.keys()) keys.add(key);
  return [...keys].sort(compareKeys);
}

function itemFactory(section: DiffSection): (key: string, dimension: string, baseline?: unknown, generated?: unknown) => DiffItem {
  let sequence = 0;
  return (key, dimension, baseline, generated) => {
    sequence += 1;
    const item: DiffItem = { id: `${section}:${key}:${dimension}:${sequence}`, section, key, dimension };
    if (baseline !== undefined) item.baseline = baseline;
    if (generated !== undefined) item.generated = generated;
    return item;
  };
}

function summarize(baselineCount: number, generatedCount: number, matched: number, items: readonly DiffItem[]): SectionSummary {
  return { baselineCount, generatedCount, matched, differing: items.length };
}

// ---------- 访视（folders） ----------

export function compareFolders(baseline: readonly AlsFolder[], generated: readonly AlsFolder[]): FolderCompareResult {
  const makeItem = itemFactory('folders');
  const items: DiffItem[] = [];
  const rows: FolderRow[] = [];
  const baselineGroups = groupBy(baseline, (folder) => normalizeVisitOid(folder.oid));
  const generatedGroups = groupBy(generated, (folder) => normalizeVisitOid(folder.oid));
  let matched = 0;
  let fullyEqual = 0;

  for (const key of unionKeys(baselineGroups, generatedGroups)) {
    const baselineList = baselineGroups.get(key) ?? [];
    const generatedList = generatedGroups.get(key) ?? [];
    const pairs = Math.min(baselineList.length, generatedList.length);
    for (let index = 0; index < pairs; index += 1) {
      const left = baselineList[index]!;
      const right = generatedList[index]!;
      matched += 1;
      const diffs: string[] = [];
      if (textAttributeDiffers(left.name, right.name)) {
        diffs.push('name');
        items.push(makeItem(key, 'name', left.name, right.name));
      }
      if (textAttributeDiffers(left.eventType, right.eventType)) {
        diffs.push('eventType');
        items.push(makeItem(key, 'eventType', left.eventType, right.eventType));
      }
      if (diffs.length === 0) fullyEqual += 1;
      rows.push({ key, status: diffs.length ? 'diff' : 'match', baseline: left, generated: right, diffs });
    }
    for (const folder of baselineList.slice(pairs)) {
      items.push(makeItem(key, 'onlyBaseline', folder));
      rows.push({ key, status: 'onlyBaseline', baseline: folder, diffs: ['onlyBaseline'] });
    }
    for (const folder of generatedList.slice(pairs)) {
      items.push(makeItem(key, 'onlyGenerated', undefined, folder));
      rows.push({ key, status: 'onlyGenerated', generated: folder, diffs: ['onlyGenerated'] });
    }
  }

  return {
    summary: summarize(baseline.length, generated.length, matched, items),
    items,
    rows,
    matchedTotal: matched,
    fullyEqual,
  };
}

// ---------- 表单（forms） ----------

export function compareForms(baseline: readonly AlsForm[], generated: readonly AlsForm[]): FormCompareResult {
  const makeItem = itemFactory('forms');
  const items: DiffItem[] = [];
  const rows: FormRow[] = [];
  const baselineGroups = groupBy(baseline, (form) => normalizeOid(form.oid));
  const generatedGroups = groupBy(generated, (form) => normalizeOid(form.oid));
  const matchedFormKeys = new Set<string>();
  let matched = 0;
  let fullyEqual = 0;

  for (const key of unionKeys(baselineGroups, generatedGroups)) {
    const baselineList = baselineGroups.get(key) ?? [];
    const generatedList = generatedGroups.get(key) ?? [];
    const pairs = Math.min(baselineList.length, generatedList.length);
    if (pairs > 0) matchedFormKeys.add(key);
    for (let index = 0; index < pairs; index += 1) {
      const left = baselineList[index]!;
      const right = generatedList[index]!;
      matched += 1;
      const diffs: string[] = [];
      if (textAttributeDiffers(left.name, right.name)) {
        diffs.push('name');
        items.push(makeItem(key, 'name', left.name, right.name));
      }
      if (visitSetDiffers(left.folderOids, right.folderOids)) {
        diffs.push('folderOids');
        items.push(makeItem(key, 'folderOids', left.folderOids, right.folderOids));
      }
      if (booleanAttributeDiffers(left.active, right.active)) {
        diffs.push('active');
        items.push(makeItem(key, 'active', left.active, right.active));
      }
      if (booleanAttributeDiffers(left.isLog, right.isLog)) {
        diffs.push('isLog');
        items.push(makeItem(key, 'isLog', left.isLog, right.isLog));
      }
      if (diffs.length === 0) fullyEqual += 1;
      rows.push({ key, status: diffs.length ? 'diff' : 'match', baseline: left, generated: right, diffs });
    }
    for (const form of baselineList.slice(pairs)) {
      items.push(makeItem(key, 'onlyBaseline', form));
      rows.push({ key, status: 'onlyBaseline', baseline: form, diffs: ['onlyBaseline'] });
    }
    for (const form of generatedList.slice(pairs)) {
      items.push(makeItem(key, 'onlyGenerated', undefined, form));
      rows.push({ key, status: 'onlyGenerated', generated: form, diffs: ['onlyGenerated'] });
    }
  }

  return {
    summary: summarize(baseline.length, generated.length, matched, items),
    items,
    rows,
    matchedTotal: matched,
    fullyEqual,
    matchedFormKeys,
  };
}

// ---------- 字段（fields） ----------

const FIELD_ATTRIBUTES: ReadonlyArray<{
  dimension: string;
  compare: (left: AlsField, right: AlsField) => boolean;
  value: (field: AlsField) => unknown;
}> = [
  { dimension: 'label', compare: (a, b) => textAttributeDiffers(a.label, b.label, 'label'), value: (f) => f.label },
  { dimension: 'dataFormat', compare: (a, b) => textAttributeDiffers(a.dataFormat, b.dataFormat), value: (f) => f.dataFormat },
  { dimension: 'controlType', compare: (a, b) => textAttributeDiffers(a.controlType, b.controlType), value: (f) => f.controlType },
  { dimension: 'required', compare: (a, b) => booleanAttributeDiffers(a.required, b.required), value: (f) => f.required },
  { dimension: 'dictionary', compare: (a, b) => textAttributeDiffers(a.dictionary, b.dictionary), value: (f) => f.dictionary },
  { dimension: 'unitDictionary', compare: (a, b) => textAttributeDiffers(a.unitDictionary, b.unitDictionary), value: (f) => f.unitDictionary },
  { dimension: 'variable', compare: (a, b) => textAttributeDiffers(a.variable, b.variable), value: (f) => f.variable },
];

function fieldLookupKey(field: AlsField): string {
  return `${normalizeOid(field.formOid)}\u0000${normalizeOid(field.oid)}`;
}

function fieldDisplayKey(field: AlsField): string {
  return `${normalizeOid(field.formOid)}.${normalizeOid(field.oid)}`;
}

export function compareFields(
  baseline: readonly AlsField[],
  generated: readonly AlsField[],
  matchedFormKeys: ReadonlySet<string>,
): FieldCompareResult {
  const makeItem = itemFactory('fields');
  const items: DiffItem[] = [];
  const rows: FieldRow[] = [];
  const baselineOnMatched = baseline.filter((field) => matchedFormKeys.has(normalizeOid(field.formOid)));
  const generatedOnMatched = generated.filter((field) => matchedFormKeys.has(normalizeOid(field.formOid)));
  const baselineOff = baseline.filter((field) => !matchedFormKeys.has(normalizeOid(field.formOid)));
  const generatedOff = generated.filter((field) => !matchedFormKeys.has(normalizeOid(field.formOid)));
  const baselineGroups = groupBy(baselineOnMatched, fieldLookupKey);
  const generatedGroups = groupBy(generatedOnMatched, fieldLookupKey);
  let matched = 0;
  let fullyEqual = 0;

  for (const lookupKey of unionKeys(baselineGroups, generatedGroups)) {
    const baselineList = baselineGroups.get(lookupKey) ?? [];
    const generatedList = generatedGroups.get(lookupKey) ?? [];
    const pairs = Math.min(baselineList.length, generatedList.length);
    for (let index = 0; index < pairs; index += 1) {
      const left = baselineList[index]!;
      const right = generatedList[index]!;
      const key = fieldDisplayKey(left);
      matched += 1;
      const diffs: string[] = [];
      for (const attribute of FIELD_ATTRIBUTES) {
        if (!attribute.compare(left, right)) continue;
        diffs.push(attribute.dimension);
        items.push(makeItem(key, attribute.dimension, attribute.value(left), attribute.value(right)));
      }
      if (diffs.length === 0) fullyEqual += 1;
      rows.push({ key, status: diffs.length ? 'diff' : 'match', baseline: left, generated: right, diffs });
    }
    for (const field of baselineList.slice(pairs)) {
      items.push(makeItem(fieldDisplayKey(field), 'onlyBaseline', field));
      rows.push({ key: fieldDisplayKey(field), status: 'onlyBaseline', baseline: field, diffs: ['onlyBaseline'] });
    }
    for (const field of generatedList.slice(pairs)) {
      items.push(makeItem(fieldDisplayKey(field), 'onlyGenerated', undefined, field));
      rows.push({ key: fieldDisplayKey(field), status: 'onlyGenerated', generated: field, diffs: ['onlyGenerated'] });
    }
  }

  // 所属表单没匹配上的字段一律记为不匹配（仅人工 / 仅 AI）。
  const offBaselineSorted = [...baselineOff].sort((a, b) => compareKeys(fieldDisplayKey(a), fieldDisplayKey(b)));
  const offGeneratedSorted = [...generatedOff].sort((a, b) => compareKeys(fieldDisplayKey(a), fieldDisplayKey(b)));
  for (const field of offBaselineSorted) {
    items.push(makeItem(fieldDisplayKey(field), 'onlyBaseline', field));
    rows.push({ key: fieldDisplayKey(field), status: 'onlyBaseline', baseline: field, diffs: ['onlyBaseline'] });
  }
  for (const field of offGeneratedSorted) {
    items.push(makeItem(fieldDisplayKey(field), 'onlyGenerated', undefined, field));
    rows.push({ key: fieldDisplayKey(field), status: 'onlyGenerated', generated: field, diffs: ['onlyGenerated'] });
  }

  return {
    summary: summarize(baseline.length, generated.length, matched, items),
    items,
    rows,
    matchedTotal: matched,
    fullyEqual,
  };
}

// ---------- 码表（dictionaries） ----------

function codedValueMap(dictionary: AlsDictionary): Map<string, string> {
  const values = new Map<string, string>();
  for (const entry of dictionary.entries) {
    const normalized = normalizeText(entry.codedValue);
    if (!normalized) continue;
    if (!values.has(normalized)) values.set(normalized, entry.codedValue ?? '');
  }
  return values;
}

interface DictionaryPair {
  key: string;
  baseline: AlsDictionary;
  generated: AlsDictionary;
  matchBy: 'oid' | 'name';
}

export function compareDictionaries(baseline: readonly AlsDictionary[], generated: readonly AlsDictionary[]): DictionaryCompareResult {
  const makeItem = itemFactory('dictionaries');
  const items: DiffItem[] = [];
  const rows: DictionaryRow[] = [];
  const baselineByOid = groupBy(baseline, (dictionary) => normalizeOid(dictionary.oid));
  const generatedByOid = groupBy(generated, (dictionary) => normalizeOid(dictionary.oid));
  const pairs: DictionaryPair[] = [];
  const baselineLeftover: AlsDictionary[] = [];
  const generatedLeftover: AlsDictionary[] = [];

  for (const key of unionKeys(baselineByOid, generatedByOid)) {
    const baselineList = baselineByOid.get(key) ?? [];
    const generatedList = generatedByOid.get(key) ?? [];
    const matchedCount = Math.min(baselineList.length, generatedList.length);
    for (let index = 0; index < matchedCount; index += 1) {
      pairs.push({ key, baseline: baselineList[index]!, generated: generatedList[index]!, matchBy: 'oid' });
    }
    baselineLeftover.push(...baselineList.slice(matchedCount));
    generatedLeftover.push(...generatedList.slice(matchedCount));
  }

  // OID 不匹配时按归一 name 候选匹配并标注（matchBy = 'name'）。
  const baselineByName = groupBy(baselineLeftover.filter((d) => normalizeText(d.name) !== ''), (d) => normalizeText(d.name));
  const generatedByName = groupBy(generatedLeftover.filter((d) => normalizeText(d.name) !== ''), (d) => normalizeText(d.name));
  const matchedBaselineByName = new Set<AlsDictionary>();
  const matchedGeneratedByName = new Set<AlsDictionary>();
  for (const nameKey of unionKeys(baselineByName, generatedByName)) {
    const baselineList = baselineByName.get(nameKey) ?? [];
    const generatedList = generatedByName.get(nameKey) ?? [];
    const matchedCount = Math.min(baselineList.length, generatedList.length);
    for (let index = 0; index < matchedCount; index += 1) {
      const left = baselineList[index]!;
      const right = generatedList[index]!;
      matchedBaselineByName.add(left);
      matchedGeneratedByName.add(right);
      pairs.push({ key: nameKey, baseline: left, generated: right, matchBy: 'name' });
    }
  }

  let matched = 0;
  let fullyEqual = 0;
  let entryIntersection = 0;
  let entryUnion = 0;

  for (const pair of pairs) {
    matched += 1;
    const diffs: string[] = [];
    if (pair.matchBy === 'name') {
      diffs.push('oid');
      items.push(makeItem(pair.key, 'oid', pair.baseline.oid, pair.generated.oid));
    }
    const baselineValues = codedValueMap(pair.baseline);
    const generatedValues = codedValueMap(pair.generated);
    let intersection = 0;
    for (const [normalized, rawValue] of baselineValues) {
      if (generatedValues.has(normalized)) {
        intersection += 1;
        continue;
      }
      diffs.push(`onlyBaseline:${normalized}`);
      items.push(makeItem(`${pair.key}|${normalized}`, 'onlyBaseline', rawValue));
    }
    for (const [normalized, rawValue] of generatedValues) {
      if (baselineValues.has(normalized)) continue;
      diffs.push(`onlyGenerated:${normalized}`);
      items.push(makeItem(`${pair.key}|${normalized}`, 'onlyGenerated', undefined, rawValue));
    }
    entryIntersection += intersection;
    entryUnion += baselineValues.size + generatedValues.size - intersection;
    if (diffs.length === 0) fullyEqual += 1;
    rows.push({
      key: pair.key,
      status: diffs.length ? 'diff' : 'match',
      baseline: pair.baseline,
      generated: pair.generated,
      matchBy: pair.matchBy,
      diffs,
    });
  }

  const unmatchedBaseline = baselineLeftover
    .filter((dictionary) => !matchedBaselineByName.has(dictionary))
    .sort((a, b) => compareKeys(normalizeOid(a.oid), normalizeOid(b.oid)));
  const unmatchedGenerated = generatedLeftover
    .filter((dictionary) => !matchedGeneratedByName.has(dictionary))
    .sort((a, b) => compareKeys(normalizeOid(a.oid), normalizeOid(b.oid)));
  for (const dictionary of unmatchedBaseline) {
    const key = normalizeOid(dictionary.oid) || normalizeText(dictionary.name);
    items.push(makeItem(key, 'onlyBaseline', dictionary));
    rows.push({ key, status: 'onlyBaseline', baseline: dictionary, matchBy: '', diffs: ['onlyBaseline'] });
  }
  for (const dictionary of unmatchedGenerated) {
    const key = normalizeOid(dictionary.oid) || normalizeText(dictionary.name);
    items.push(makeItem(key, 'onlyGenerated', undefined, dictionary));
    rows.push({ key, status: 'onlyGenerated', generated: dictionary, matchBy: '', diffs: ['onlyGenerated'] });
  }

  return {
    summary: summarize(baseline.length, generated.length, matched, items),
    items,
    rows,
    matchedTotal: matched,
    fullyEqual,
    entryIntersection,
    entryUnion,
  };
}

// ---------- 访视矩阵（matrices） ----------

interface MatrixCell {
  formKey: string;
  visitKey: string;
}

function matrixCells(matrices: readonly AlsMatrix[]): Map<string, MatrixCell> {
  const cells = new Map<string, MatrixCell>();
  for (const matrix of matrices) {
    for (const formVisit of matrix.formVisits) {
      const formKey = normalizeOid(formVisit.formOid);
      if (!formKey) continue;
      for (const visit of formVisit.visits) {
        const visitKey = normalizeVisitOid(visit);
        if (!visitKey) continue;
        const cellKey = `${formKey}|${visitKey}`;
        if (!cells.has(cellKey)) cells.set(cellKey, { formKey, visitKey });
      }
    }
  }
  return cells;
}

export function compareMatrices(baseline: readonly AlsMatrix[], generated: readonly AlsMatrix[]): MatrixCompareResult {
  const makeItem = itemFactory('matrices');
  const items: DiffItem[] = [];
  const rows: MatrixRow[] = [];
  const baselineCells = matrixCells(baseline);
  const generatedCells = matrixCells(generated);
  let matched = 0;

  for (const cellKey of unionKeys(baselineCells, generatedCells)) {
    const inBaseline = baselineCells.has(cellKey);
    const inGenerated = generatedCells.has(cellKey);
    const cell = baselineCells.get(cellKey) ?? generatedCells.get(cellKey)!;
    if (inBaseline && inGenerated) {
      matched += 1;
      rows.push({ ...cell, baseline: true, generated: true, status: 'match' });
      continue;
    }
    if (inBaseline) {
      items.push(makeItem(cellKey, 'onlyBaseline', cellKey));
      rows.push({ ...cell, baseline: true, generated: false, status: 'onlyBaseline' });
    } else {
      items.push(makeItem(cellKey, 'onlyGenerated', undefined, cellKey));
      rows.push({ ...cell, baseline: false, generated: true, status: 'onlyGenerated' });
    }
  }

  const cellIntersection = matched;
  const cellUnion = baselineCells.size + generatedCells.size - matched;
  return {
    summary: summarize(baselineCells.size, generatedCells.size, matched, items),
    items,
    rows,
    cellIntersection,
    cellUnion,
  };
}
