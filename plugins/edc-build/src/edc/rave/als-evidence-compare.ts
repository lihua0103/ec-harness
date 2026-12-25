/** EL14ALS2 独立 ALS 证据逐表语义核对：真实 SpreadsheetML 字节映射结果 ↔ 外部独立期望。
 *  - 期望每个分区必须非空、键不重复、引用自洽；空期望/畸形期望直接拒（防假绿）。
 *  - 按真实键（字段 `${FormOID}/${FieldOID}`、网格 `${visit}/${formOid}`、字典条目结构化键
 *    （字典名、CodedData））对齐，不比纯排序；逐 sheet/逐张 Matrix 输出差异与各自一致率
 *    （额外/遗漏/未核项均计入分母，无整体均值）。
 *  - Matrix 按独立期望 OID 匹配逐表输出原 sheetName 并附 matrixOid（含缺失/多余表）；label 不作身份；
 *    表内去重、跨表同键允许；期望漏表/实际增表/串位均出双向差异；单表旧 grid 期望仅在恰一张网格时可兼容，
 *    多表无归属拒。
 *  - 草稿冒充 full（显式声明 full 或实际 DraftMode 为 draft 却期望 full）判 DRAFT_CLAIMS_FULL；
 *    字段条目级 dictionaryEntryId 仅单条目字典可证，多条目字典下记 unverified（缺证不计通过）。
 *  - 公开入口 verifyAlsEvidenceSpreadsheetML(bytes, expectation)：解析字节后与独立期望核对。 */
import { EdcBuildError } from '../../errors.js';
import { readAlsEvidence } from './als-evidence-grid.js';
import type {
  AlsEvidenceActual,
  AlsEvidenceDictionaryActual,
  AlsEvidenceDictionaryEntryActual,
  AlsEvidenceDictionaryEntryExpectation,
  AlsEvidenceDifference,
  AlsEvidenceExpectation,
  AlsEvidenceFieldActual,
  AlsEvidenceFieldExpectation,
  AlsEvidenceMode,
  AlsEvidenceReport,
  AlsEvidenceSheetReport,
} from './als-evidence-types.js';

interface ItemDifference {
  code: string;
  expected?: unknown;
  actual?: unknown;
}

interface Accumulator {
  sheet: string;
  matrixOid: string | undefined;
  matched: number;
  mismatched: number;
  missing: number;
  extra: number;
  unverified: number;
  differences: AlsEvidenceDifference[];
  unverifiedItems: string[];
}

function newAccumulator(sheet: string, matrixOid?: string): Accumulator {
  return { sheet, matrixOid, matched: 0, mismatched: 0, missing: 0, extra: 0, unverified: 0, differences: [], unverifiedItems: [] };
}

function addMatch(acc: Accumulator): void {
  acc.matched += 1;
}

function addMismatchDiffs(acc: Accumulator, key: string, diffs: readonly ItemDifference[]): void {
  if (diffs.length === 0) {
    addMatch(acc);
    return;
  }
  acc.mismatched += 1;
  for (const diff of diffs) {
    acc.differences.push({
      sheet: acc.sheet,
      key,
      code: diff.code,
      ...(diff.expected !== undefined ? { expected: diff.expected } : {}),
      ...(diff.actual !== undefined ? { actual: diff.actual } : {}),
    });
  }
}

function addMissing(acc: Accumulator, key: string, code: string, expected: unknown): void {
  acc.missing += 1;
  acc.differences.push({ sheet: acc.sheet, key, code, expected });
}

function addExtra(acc: Accumulator, key: string, code: string, actual: unknown): void {
  acc.extra += 1;
  acc.differences.push({ sheet: acc.sheet, key, code, actual });
}

function addUnverified(acc: Accumulator, key: string, note: string): void {
  acc.unverified += 1;
  acc.unverifiedItems.push(`${key}: ${note}`);
}

function finish(acc: Accumulator): AlsEvidenceSheetReport {
  const total = acc.matched + acc.mismatched + acc.missing + acc.extra + acc.unverified;
  return {
    sheet: acc.sheet,
    ...(acc.matrixOid !== undefined ? { matrixOid: acc.matrixOid } : {}),
    total,
    matched: acc.matched,
    mismatched: acc.mismatched,
    missing: acc.missing,
    extra: acc.extra,
    unverified: acc.unverified,
    consistencyRate: total === 0 ? null : acc.matched / total,
    differences: acc.differences,
    unverifiedItems: acc.unverifiedItems,
  };
}

// ---------- 期望校验（fail-closed，防空期望假绿） ----------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidExpectation(message: string): never {
  throw new EdcBuildError('ALS_EVIDENCE_EXPECTATION_INVALID', message);
}

function emptyExpectation(message: string): never {
  throw new EdcBuildError('ALS_EVIDENCE_EXPECTATION_EMPTY', message);
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) invalidExpectation(`${label} 必须为对象`);
  return value;
}

function arrayOf(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) invalidExpectation(`${label} 必须为数组`);
  return value;
}

function nonEmptyArray(value: unknown, label: string): unknown[] {
  const array = arrayOf(value, label);
  if (array.length === 0) emptyExpectation(`${label} 不能为空期望`);
  return array;
}

function idOf(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') invalidExpectation(`${label} 必须为非空字符串`);
  if (value !== value.trim()) invalidExpectation(`${label} 不能带首尾空白`);
  return value;
}

function boolOf(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') invalidExpectation(`${label} 必须为布尔值`);
  return value;
}

function stringOf(value: unknown, label: string): string {
  if (typeof value !== 'string') invalidExpectation(`${label} 必须为字符串`);
  return value;
}

function modeOf(value: unknown, label: string): AlsEvidenceMode {
  if (value !== 'draft' && value !== 'full') invalidExpectation(`${label} 必须为 draft|full`);
  return value;
}

function validateDraft(value: unknown): void {
  const draft = recordOf(value, 'draft');
  if (stringOf(draft.name, 'draft.name').trim() === '') invalidExpectation('draft.name 必须非空');
  modeOf(draft.mode, 'draft.mode');
  if (draft.declaredMode !== undefined) modeOf(draft.declaredMode, 'draft.declaredMode');
  if (draft.logicMode !== undefined) modeOf(draft.logicMode, 'draft.logicMode');
  if (draft.draftClaimsFull !== undefined) boolOf(draft.draftClaimsFull, 'draft.draftClaimsFull');
}

/** 校验字典期望并返回 字典名 → 条目编码集合，用于字段引用自洽检查。 */
function validateDictionaries(value: unknown): Map<string, Set<string>> {
  const entriesByName = new Map<string, Set<string>>();
  const oids = new Set<string>();
  for (const [index, item] of nonEmptyArray(value, 'dictionaries').entries()) {
    const dictionary = recordOf(item, `dictionaries[${index}]`);
    const name = idOf(dictionary.name, `dictionaries[${index}].name`);
    const oid = idOf(dictionary.oid, `dictionaries[${index}].oid`);
    if (entriesByName.has(name)) invalidExpectation(`期望字典名重复：${name}`);
    if (oids.has(oid)) invalidExpectation(`期望字典 OID 重复：${oid}`);
    oids.add(oid);
    const codes = new Set<string>();
    for (const [entryIndex, entryItem] of nonEmptyArray(dictionary.entries, `dictionaries[${index}].entries`).entries()) {
      const entry = recordOf(entryItem, `dictionaries[${index}].entries[${entryIndex}]`);
      const codedData = stringOf(entry.codedData, `dictionaries[${index}].entries[${entryIndex}].codedData`);
      if (codedData.trim() === '') invalidExpectation(`字典 ${name} 存在空 codedData`);
      if (codes.has(codedData)) invalidExpectation(`字典 ${name} 条目重复：${codedData}`);
      codes.add(codedData);
      const ordinal = entry.ordinal;
      if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 1) {
        invalidExpectation(`字典 ${name} 条目 ${codedData} 的 ordinal 必须为正整数`);
      }
      stringOf(entry.userDataString, `字典 ${name} 条目 ${codedData} 的 userDataString`);
      boolOf(entry.specify, `字典 ${name} 条目 ${codedData} 的 specify`);
    }
    entriesByName.set(name, codes);
  }
  return entriesByName;
}

function validateForms(value: unknown): Set<string> {
  const oids = new Set<string>();
  for (const [index, item] of nonEmptyArray(value, 'forms').entries()) {
    const form = recordOf(item, `forms[${index}]`);
    const oid = idOf(form.oid, `forms[${index}].oid`);
    if (oids.has(oid)) invalidExpectation(`期望表单 OID 重复：${oid}`);
    oids.add(oid);
    boolOf(form.draftFormActive, `forms[${index}].draftFormActive`);
  }
  return oids;
}

function validateFolders(value: unknown): Set<string> {
  const oids = new Set<string>();
  for (const [index, item] of nonEmptyArray(value, 'folders').entries()) {
    const oid = idOf(item, `folders[${index}]`);
    if (oids.has(oid)) invalidExpectation(`期望夹 OID 重复：${oid}`);
    oids.add(oid);
  }
  return oids;
}

function validateGridFields(value: unknown, label: string, formOids: ReadonlySet<string>, folderOids: ReadonlySet<string>): void {
  const grid = recordOf(value, label);
  const collect = (items: unknown, itemLabel: string): Set<string> => {
    const set = new Set<string>();
    for (const [index, item] of nonEmptyArray(items, itemLabel).entries()) {
      const oid = idOf(item, `${itemLabel}[${index}]`);
      if (set.has(oid)) invalidExpectation(`${itemLabel} 重复：${oid}`);
      set.add(oid);
    }
    return set;
  };
  const visits = collect(grid.visits, `${label}.visits`);
  const forms = collect(grid.forms, `${label}.forms`);
  for (const visit of visits) {
    if (!folderOids.has(visit)) invalidExpectation(`${label}.visits 引用未期望夹：${visit}`);
  }
  for (const form of forms) {
    if (!formOids.has(form)) invalidExpectation(`${label}.forms 引用未期望表单：${form}`);
  }
  const present = new Set<string>();
  for (const [index, item] of nonEmptyArray(grid.present, `${label}.present`).entries()) {
    const pair = idOf(item, `${label}.present[${index}]`);
    if (present.has(pair)) invalidExpectation(`${label}.present 重复：${pair}`);
    const parts = pair.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) invalidExpectation(`${label}.present 必须为 visit/form：${pair}`);
    if (!visits.has(parts[0])) invalidExpectation(`${label}.present 引用未期望访视：${pair}`);
    if (!forms.has(parts[1])) invalidExpectation(`${label}.present 引用未期望表单：${pair}`);
    present.add(pair);
  }
}

function validateMatrices(value: unknown, formOids: ReadonlySet<string>, folderOids: ReadonlySet<string>): void {
  const seenOids = new Set<string>();
  for (const [index, item] of nonEmptyArray(value, 'matrices').entries()) {
    const matrix = recordOf(item, `matrices[${index}]`);
    const oid = idOf(matrix.oid, `matrices[${index}].oid`);
    if (seenOids.has(oid)) invalidExpectation(`期望 Matrix OID 重复：${oid}`);
    seenOids.add(oid);
    if (matrix.sheetName !== undefined && stringOf(matrix.sheetName, `matrices[${index}].sheetName`).trim() === '') {
      invalidExpectation(`matrices[${index}].sheetName 必须非空`);
    }
    validateGridFields(matrix, `matrices[${index}]`, formOids, folderOids);
  }
}

function validateFields(value: unknown, formOids: ReadonlySet<string>, dictionaryCodes: ReadonlyMap<string, ReadonlySet<string>>): void {
  const seen = new Set<string>();
  for (const [index, item] of nonEmptyArray(value, 'fields').entries()) {
    const field = recordOf(item, `fields[${index}]`);
    const fieldId = idOf(field.fieldId, `fields[${index}].fieldId`);
    if (seen.has(fieldId)) invalidExpectation(`期望字段键重复：${fieldId}`);
    seen.add(fieldId);
    const parts = fieldId.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) invalidExpectation(`fieldId 必须为 FormOID/FieldOID：${fieldId}`);
    if (!formOids.has(parts[0]!)) invalidExpectation(`字段 ${fieldId} 引用未期望表单：${parts[0]}`);
    boolOf(field.draftFieldActive, `字段 ${fieldId}.draftFieldActive`);
    boolOf(field.isLog, `字段 ${fieldId}.isLog`);
    for (const [restrictionIndex, restriction] of arrayOf(field.restrictions, `字段 ${fieldId}.restrictions`).entries()) {
      const token = stringOf(restriction, `字段 ${fieldId}.restrictions[${restrictionIndex}]`);
      if (token === '') invalidExpectation(`字段 ${fieldId}.restrictions 不能含空串`);
    }
    const dictionaryName = field.dictionaryName;
    let dictName: string | null = null;
    if (dictionaryName !== null) {
      dictName = idOf(dictionaryName, `字段 ${fieldId}.dictionaryName`);
      if (!dictionaryCodes.has(dictName)) invalidExpectation(`字段 ${fieldId} 引用未期望字典：${dictName}`);
    }
    if (field.dictionaryEntryId !== undefined && field.dictionaryEntryId !== null) {
      const entryId = stringOf(field.dictionaryEntryId, `字段 ${fieldId}.dictionaryEntryId`);
      const hash = entryId.indexOf('#');
      if (hash <= 0 || hash === entryId.length - 1) invalidExpectation(`字段 ${fieldId}.dictionaryEntryId 必须为 字典名#CodedData`);
      const prefix = entryId.slice(0, hash);
      const code = entryId.slice(hash + 1);
      if (dictName === null || prefix !== dictName) invalidExpectation(`字段 ${fieldId}.dictionaryEntryId 的字典前缀与 dictionaryName 不一致`);
      const codes = dictionaryCodes.get(prefix);
      if (!codes || !codes.has(code)) invalidExpectation(`字段 ${fieldId}.dictionaryEntryId 引用期望字典中不存在的条目：${code}`);
    }
  }
}

/** 公开校验：期望分区非空、键唯一、引用自洽；不满足即抛错（不产生假绿报告）。 */
export function validateAlsEvidenceExpectation(expectation: AlsEvidenceExpectation): void {
  if (!isRecord(expectation)) invalidExpectation('expectation 必须为对象');
  const root = expectation as unknown as Record<string, unknown>;
  if (root.sheetId !== undefined && typeof root.sheetId !== 'string') invalidExpectation('sheetId 必须为字符串');
  validateDraft(root.draft);
  const dictionaryCodes = validateDictionaries(root.dictionaries);
  const formOids = validateForms(root.forms);
  const folderOids = validateFolders(root.folders);
  const hasGrid = root.grid !== undefined;
  const hasMatrices = root.matrices !== undefined;
  if (hasGrid && hasMatrices) invalidExpectation('grid 与 matrices 只能提供一种（按 OID 归属用 matrices）');
  if (!hasGrid && !hasMatrices) invalidExpectation('必须提供 grid（单表兼容）或 matrices（按 OID 归属）');
  if (hasGrid) validateGridFields(root.grid, 'grid', formOids, folderOids);
  if (hasMatrices) validateMatrices(root.matrices, formOids, folderOids);
  validateFields(root.fields, formOids, dictionaryCodes);
}

// ---------- 语义核对 ----------

function sortedStrings(values: readonly string[]): string[] {
  return [...values].sort();
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function splitEntryId(entryId: string): readonly [string, string] {
  const index = entryId.indexOf('#');
  return [entryId.slice(0, index), entryId.slice(index + 1)];
}

function compareDraft(actual: AlsEvidenceActual, expectation: AlsEvidenceExpectation, acc: Accumulator): void {
  const expected = expectation.draft;
  const claimedFull = expected.draftClaimsFull === true
    || (expected.mode === 'draft' && (expected.declaredMode === 'full' || expected.logicMode === 'full'))
    || (expected.mode === 'full' && actual.draft.mode === 'draft');
  addMismatchDiffs(acc, 'DraftName', actual.draft.name === expected.name
    ? []
    : [{ code: 'DRAFT_NAME_MISMATCH', expected: expected.name, actual: actual.draft.name }]);
  addMismatchDiffs(acc, 'DraftMode', actual.draft.mode === expected.mode
    ? []
    : [{ code: 'DRAFT_MODE_MISMATCH', expected: expected.mode, actual: actual.draft.mode }]);
  addMismatchDiffs(acc, 'DraftClaimsFull', claimedFull
    ? [{ code: 'DRAFT_CLAIMS_FULL', expected: 'not-claimed-full', actual: 'claimed-full' }]
    : []);
}

function compareForms(actual: AlsEvidenceActual, expectation: AlsEvidenceExpectation, acc: Accumulator): void {
  const actualByOid = new Map(actual.forms.map((form) => [form.oid, form]));
  const expectedOids = new Set<string>();
  for (const expected of expectation.forms) {
    expectedOids.add(expected.oid);
    const counterpart = actualByOid.get(expected.oid);
    if (!counterpart) {
      addMissing(acc, expected.oid, 'FORM_MISSING', { oid: expected.oid, draftFormActive: expected.draftFormActive });
      continue;
    }
    addMismatchDiffs(acc, expected.oid, expected.draftFormActive === counterpart.draftFormActive
      ? []
      : [{ code: 'FORM_ACTIVE_MISMATCH', expected: expected.draftFormActive, actual: counterpart.draftFormActive }]);
  }
  for (const actualForm of actual.forms) {
    if (!expectedOids.has(actualForm.oid)) {
      addExtra(acc, actualForm.oid, 'FORM_UNEXPECTED', { oid: actualForm.oid, draftFormActive: actualForm.draftFormActive });
    }
  }
}

function compareFolders(actual: AlsEvidenceActual, expectation: AlsEvidenceExpectation, acc: Accumulator): void {
  const actualSet = new Set(actual.folders);
  const expectedSet = new Set(expectation.folders);
  for (const folder of expectedSet) {
    if (actualSet.has(folder)) addMatch(acc);
    else addMissing(acc, folder, 'FOLDER_MISSING', folder);
  }
  for (const folder of actualSet) {
    if (!expectedSet.has(folder)) addExtra(acc, folder, 'FOLDER_UNEXPECTED', folder);
  }
}

function fieldSummary(field: AlsEvidenceFieldActual): Record<string, unknown> {
  return {
    draftFieldActive: field.draftFieldActive,
    isLog: field.isLog,
    restrictions: field.restrictions,
    dictionaryName: field.dictionaryName,
  };
}

function compareFields(
  actual: AlsEvidenceActual,
  expectation: AlsEvidenceExpectation,
  dictionariesByName: ReadonlyMap<string, AlsEvidenceDictionaryActual>,
  acc: Accumulator,
): void {
  const actualByKey = new Map(actual.fields.map((field) => [field.fieldId, field]));
  const expectedKeys = new Set<string>();
  for (const expected of expectation.fields) {
    expectedKeys.add(expected.fieldId);
    const counterpart = actualByKey.get(expected.fieldId);
    if (!counterpart) {
      addMissing(acc, expected.fieldId, 'FIELD_MISSING', {
        draftFieldActive: expected.draftFieldActive,
        isLog: expected.isLog,
        restrictions: expected.restrictions,
        dictionaryName: expected.dictionaryName,
      });
      continue;
    }
    const diffs: ItemDifference[] = [];
    if (expected.draftFieldActive !== counterpart.draftFieldActive) {
      diffs.push({ code: 'FIELD_ACTIVE_MISMATCH', expected: expected.draftFieldActive, actual: counterpart.draftFieldActive });
    }
    if (expected.isLog !== counterpart.isLog) {
      diffs.push({ code: 'LOG_FLAG_MISMATCH', expected: expected.isLog, actual: counterpart.isLog });
    }
    const expectedRestrictions = sortedStrings(expected.restrictions);
    const actualRestrictions = sortedStrings(counterpart.restrictions);
    if (!sameStrings(expectedRestrictions, actualRestrictions)) {
      const lost = expectedRestrictions.filter((token) => !actualRestrictions.includes(token));
      diffs.push({
        code: lost.length > 0 ? 'RESTRICTION_LOST' : 'RESTRICTION_MISMATCH',
        expected: expectedRestrictions,
        actual: actualRestrictions,
      });
    }
    if ((expected.dictionaryName ?? null) !== counterpart.dictionaryName) {
      diffs.push({ code: 'DICTIONARY_REFERENCE_MISMATCH', expected: expected.dictionaryName, actual: counterpart.dictionaryName });
    }
    const entryId = expected.dictionaryEntryId ?? null;
    let actualDictionary: AlsEvidenceDictionaryActual | undefined;
    if (entryId !== null) {
      const [entryDict, entryCode] = splitEntryId(entryId);
      actualDictionary = dictionariesByName.get(entryDict);
      if (counterpart.dictionaryName === entryDict) {
        const hasEntry = actualDictionary?.entries.some((entry) => entry.codedData === entryCode) ?? false;
        if (!hasEntry) {
          diffs.push({
            code: 'DICTIONARY_ENTRY_MISSING',
            expected: entryId,
            actual: actualDictionary ? actualDictionary.entries.map((entry) => entry.codedData) : null,
          });
        }
      }
    }
    if (diffs.length > 0) {
      addMismatchDiffs(acc, expected.fieldId, diffs);
      continue;
    }
    if (entryId !== null && (actualDictionary?.entries.length ?? 0) > 1) {
      // Rave Fields 仅绑定 DataDictionaryName：多条目字典下字段→具体条目指向无字节证据，缺证不计通过。
      addUnverified(acc, expected.fieldId, `dictionaryEntryId=${entryId}: ALS 字段仅含 DataDictionaryName，多条目字典无法证明条目级指向`);
      continue;
    }
    addMatch(acc);
  }
  for (const actualField of actual.fields) {
    if (!expectedKeys.has(actualField.fieldId)) {
      addExtra(acc, actualField.fieldId, 'FIELD_UNEXPECTED', fieldSummary(actualField));
    }
  }
}

function compareDictionaries(
  actual: AlsEvidenceActual,
  expectation: AlsEvidenceExpectation,
  acc: Accumulator,
): void {
  const actualByName = new Map(actual.dictionaries.map((dictionary) => [dictionary.name, dictionary]));
  const expectedRefCounts = new Map<string, number>();
  for (const field of expectation.fields) {
    if (field.dictionaryName === null) continue;
    expectedRefCounts.set(field.dictionaryName, (expectedRefCounts.get(field.dictionaryName) ?? 0) + 1);
  }
  const expectedNames = new Set<string>();
  for (const expected of expectation.dictionaries) {
    expectedNames.add(expected.name);
    const counterpart = actualByName.get(expected.name);
    if (!counterpart) {
      addMissing(acc, expected.name, 'DICTIONARY_MISSING', {
        oid: expected.oid,
        entries: expected.entries.length,
        referenceCount: expectedRefCounts.get(expected.name) ?? 0,
      });
      continue;
    }
    const diffs: ItemDifference[] = [];
    if (expected.oid !== counterpart.oid) {
      diffs.push({ code: 'DICTIONARY_OID_MISMATCH', expected: expected.oid, actual: counterpart.oid });
    }
    const expectedRefCount = expectedRefCounts.get(expected.name) ?? 0;
    if (expectedRefCount !== counterpart.referenceCount) {
      diffs.push({ code: 'DICTIONARY_REFERENCE_COUNT_MISMATCH', expected: expectedRefCount, actual: counterpart.referenceCount });
    }
    addMismatchDiffs(acc, expected.name, diffs);
  }
  for (const actualDictionary of actual.dictionaries) {
    if (!expectedNames.has(actualDictionary.name)) {
      addExtra(acc, actualDictionary.name, 'DICTIONARY_UNEXPECTED', {
        oid: actualDictionary.oid,
        referenceCount: actualDictionary.referenceCount,
      });
    }
  }
}

/** 字典条目报告显示键：普通键保持 `字典名/条目编码` 兼容；含 `/` 时用结构化 JSON 数组编码防撞键。 */
function dictionaryEntryKey(dictionaryName: string, codedData: string): string {
  if (!dictionaryName.includes('/') && !codedData.includes('/')) {
    return `${dictionaryName}/${codedData}`;
  }
  return JSON.stringify([dictionaryName, codedData]);
}

function compareDictionaryEntries(actual: AlsEvidenceActual, expectation: AlsEvidenceExpectation, acc: Accumulator): void {
  // 结构化唯一键：字典名 → 条目编码两层 Map，禁止拼接键碰撞与重复静默覆盖。
  const expectedByDictionary = new Map<string, Map<string, AlsEvidenceDictionaryEntryExpectation>>();
  for (const dictionary of expectation.dictionaries) {
    if (expectedByDictionary.has(dictionary.name)) {
      invalidExpectation(`期望字典名重复：${dictionary.name}`);
    }
    const expectedEntries = new Map<string, AlsEvidenceDictionaryEntryExpectation>();
    for (const entry of dictionary.entries) {
      if (expectedEntries.has(entry.codedData)) {
        invalidExpectation(`字典 ${dictionary.name} 条目重复：${entry.codedData}`);
      }
      expectedEntries.set(entry.codedData, entry);
    }
    expectedByDictionary.set(dictionary.name, expectedEntries);
  }
  const actualByDictionary = new Map<string, Map<string, AlsEvidenceDictionaryEntryActual>>();
  for (const dictionary of actual.dictionaries) {
    for (const entry of dictionary.entries) {
      let actualEntries = actualByDictionary.get(entry.dictionaryName);
      if (actualEntries === undefined) {
        actualEntries = new Map<string, AlsEvidenceDictionaryEntryActual>();
        actualByDictionary.set(entry.dictionaryName, actualEntries);
      }
      if (actualEntries.has(entry.codedData)) {
        throw new EdcBuildError('ALS_EVIDENCE_ACTUAL_INVALID', `实际字典条目重复：${entry.dictionaryName}/${entry.codedData}`);
      }
      actualEntries.set(entry.codedData, entry);
    }
  }
  for (const [dictionaryName, expectedEntries] of expectedByDictionary) {
    const actualEntries = actualByDictionary.get(dictionaryName);
    for (const [codedData, expected] of expectedEntries) {
      const key = dictionaryEntryKey(dictionaryName, codedData);
      const counterpart = actualEntries?.get(codedData);
      if (!counterpart) {
        addMissing(acc, key, 'ENTRY_MISSING', {
          ordinal: expected.ordinal,
          userDataString: expected.userDataString,
          specify: expected.specify,
        });
        continue;
      }
      const diffs: ItemDifference[] = [];
      if (expected.ordinal !== counterpart.ordinal) {
        diffs.push({ code: 'ENTRY_ORDINAL_MISMATCH', expected: expected.ordinal, actual: counterpart.ordinal });
      }
      if (expected.userDataString !== counterpart.userDataString) {
        diffs.push({ code: 'ENTRY_USER_DATA_MISMATCH', expected: expected.userDataString, actual: counterpart.userDataString });
      }
      if (expected.specify !== counterpart.specify) {
        diffs.push({ code: 'ENTRY_SPECIFY_MISMATCH', expected: expected.specify, actual: counterpart.specify });
      }
      addMismatchDiffs(acc, key, diffs);
    }
  }
  for (const [dictionaryName, actualEntries] of actualByDictionary) {
    const expectedEntries = expectedByDictionary.get(dictionaryName);
    for (const [codedData, actualEntry] of actualEntries) {
      if (expectedEntries?.has(codedData)) continue;
      addExtra(acc, dictionaryEntryKey(dictionaryName, codedData), 'ENTRY_UNEXPECTED', {
        ordinal: actualEntry.ordinal,
        userDataString: actualEntry.userDataString,
        specify: actualEntry.specify,
      });
    }
  }
}

interface GridView {
  visits: readonly string[];
  forms: readonly string[];
  cells: readonly string[];
}

function compareGrid(acc: Accumulator, actualGrid: GridView, expected: { visits: readonly string[]; forms: readonly string[]; present: readonly string[] }): void {
  const actualVisits = new Set(actualGrid.visits);
  const actualForms = new Set(actualGrid.forms);
  const actualCells = new Set(actualGrid.cells);
  const expectedVisits = new Set(expected.visits);
  const expectedForms = new Set(expected.forms);
  const expectedCells = new Set(expected.present);
  for (const visit of expectedVisits) {
    if (actualVisits.has(visit)) addMatch(acc);
    else addMissing(acc, `visit:${visit}`, 'GRID_VISIT_MISSING', visit);
  }
  for (const visit of actualVisits) {
    if (!expectedVisits.has(visit)) addExtra(acc, `visit:${visit}`, 'GRID_VISIT_UNEXPECTED', visit);
  }
  for (const form of expectedForms) {
    if (actualForms.has(form)) addMatch(acc);
    else addMissing(acc, `form:${form}`, 'GRID_FORM_MISSING', form);
  }
  for (const form of actualForms) {
    if (!expectedForms.has(form)) addExtra(acc, `form:${form}`, 'GRID_FORM_UNEXPECTED', form);
  }
  for (const cell of expectedCells) {
    if (actualCells.has(cell)) addMatch(acc);
    else addMissing(acc, `cell:${cell}`, 'GRID_CELL_MISSING', cell);
  }
  for (const cell of actualCells) {
    if (!expectedCells.has(cell)) addExtra(acc, `cell:${cell}`, 'GRID_CELL_UNEXPECTED', cell);
  }
}

const EMPTY_GRID: GridView = { visits: [], forms: [], cells: [] };

/** 每张 Matrix 按 OID 匹配独立期望并单独出报告；label 不作身份，不用实际表回填期望。
 *  单表旧 grid 期望仅在恰一张网格时可兼容；多表无归属拒。 */
function compareMatrices(actual: AlsEvidenceActual, expectation: AlsEvidenceExpectation): AlsEvidenceSheetReport[] {
  const reports: AlsEvidenceSheetReport[] = [];
  if (expectation.matrices !== undefined) {
    const actualByOid = new Map(actual.matrices.map((matrix) => [matrix.oid, matrix]));
    const expectedOids = new Set<string>();
    for (const expected of expectation.matrices) {
      expectedOids.add(expected.oid);
      const counterpart = actualByOid.get(expected.oid);
      const sheetName = counterpart?.sheetName ?? expected.sheetName ?? `Matrix#${expected.oid}`;
      const acc = newAccumulator(sheetName, expected.oid);
      if (counterpart) {
        compareGrid(acc, counterpart, expected);
      } else {
        addMissing(acc, `matrix:${expected.oid}`, 'MATRIX_SHEET_MISSING', expected.sheetName ?? expected.oid);
        compareGrid(acc, EMPTY_GRID, expected);
      }
      reports.push(finish(acc));
    }
    for (const actualMatrix of actual.matrices) {
      if (expectedOids.has(actualMatrix.oid)) continue;
      const acc = newAccumulator(actualMatrix.sheetName, actualMatrix.oid);
      addExtra(acc, `matrix:${actualMatrix.oid}`, 'MATRIX_SHEET_UNEXPECTED', actualMatrix.sheetName);
      compareGrid(acc, actualMatrix, { visits: [], forms: [], present: [] });
      reports.push(finish(acc));
    }
    return reports;
  }
  if (actual.matrices.length !== 1) {
    throw new EdcBuildError('ALS_EVIDENCE_MATRIX_ATTRIBUTION_REQUIRED', `实际存在 ${actual.matrices.length} 张 Matrix 网格，期望必须用 matrices 按 OID 指明归属，不能无归属合并`);
  }
  const only = actual.matrices[0]!;
  const acc = newAccumulator(only.sheetName, only.oid);
  compareGrid(acc, only, expectation.grid!);
  reports.push(finish(acc));
  return reports;
}

/** 公开入口：独立期望 ↔ 已解析的 ALS 证据，按表/逐张 Matrix 输出差异与各自一致率（无整体均值）。 */
export function compareAlsEvidence(actual: AlsEvidenceActual, expectation: AlsEvidenceExpectation): AlsEvidenceReport {
  if (!isRecord(actual)) throw new EdcBuildError('ALS_EVIDENCE_ACTUAL_INVALID', 'actual 必须为 readAlsEvidence 的结果对象');
  validateAlsEvidenceExpectation(expectation);
  const dictionariesByName = new Map(actual.dictionaries.map((dictionary) => [dictionary.name, dictionary]));

  const draftAcc = newAccumulator('CRFDraft');
  compareDraft(actual, expectation, draftAcc);
  const formsAcc = newAccumulator('Forms');
  compareForms(actual, expectation, formsAcc);
  const foldersAcc = newAccumulator('Folders');
  compareFolders(actual, expectation, foldersAcc);
  const fieldsAcc = newAccumulator('Fields');
  compareFields(actual, expectation, dictionariesByName, fieldsAcc);
  const dictionariesAcc = newAccumulator('DataDictionaries');
  compareDictionaries(actual, expectation, dictionariesAcc);
  const entriesAcc = newAccumulator('DataDictionaryEntries');
  compareDictionaryEntries(actual, expectation, entriesAcc);

  const sheets = [draftAcc, formsAcc, foldersAcc, fieldsAcc, dictionariesAcc, entriesAcc].map(finish);
  sheets.push(...compareMatrices(actual, expectation));
  const differences = sheets.flatMap((sheet) => sheet.differences);
  const unverified = sheets.flatMap((sheet) => sheet.unverifiedItems);
  const ok = sheets.every((sheet) => sheet.total > 0
    && sheet.mismatched === 0 && sheet.missing === 0 && sheet.extra === 0 && sheet.unverified === 0);
  return {
    ok,
    ...(expectation.sheetId !== undefined ? { sheetId: expectation.sheetId } : {}),
    source: actual.source,
    sheets,
    differences,
    unverified,
  };
}

/** 公开入口：真实 SpreadsheetML 字节 ↔ 外部独立期望；解析失败/期望畸形/空期望均显式抛错。 */
export function verifyAlsEvidenceSpreadsheetMl(input: Uint8Array, expectation: AlsEvidenceExpectation): AlsEvidenceReport {
  return compareAlsEvidence(readAlsEvidence(input), expectation);
}
