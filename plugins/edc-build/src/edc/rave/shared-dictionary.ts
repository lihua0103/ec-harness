/** EL-14 Rave ALS 共享字典「新建 + 部分引用重绑」（生产接线）。
 *
 *  只允许「为变更字段新建字典条目 + 重绑目标字段引用」；禁止整本覆盖、修改或删除共享旧条目；
 *  其余字段绑定、引用计数与摘要必须不变（保护未选项：未变更字段与旧条目保持原值并留摘要/引用计数证据）。
 *  输入/输出都走 xls.ts 的 SheetGrid（SpreadsheetML 解析与写出），本模块不写盘、不联网、只做纯函数校验与重绑。
 *
 *  开关 `EDC_ALS_PARTIAL_REBIND_V1` 默认关（与平台 scenarios/edc-build-roles.ts 同名同义）；
 *  关闭时入口工具 fail-closed 拒绝新重绑，旧构建/对账路径不受影响。
 */
import { createHash } from 'node:crypto';
import { EdcBuildError } from '../../errors.js';
import { headerRow, requiredColumn, type SheetGrid } from './xls.js';

export const EDC_ALS_PARTIAL_REBIND_FLAG = 'EDC_ALS_PARTIAL_REBIND_V1';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 一律关闭。 */
export function edcAlsPartialRebindEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[EDC_ALS_PARTIAL_REBIND_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

export interface RebindDictionaryEntry {
  entryId: string;
  values: readonly string[];
}

/** 字段绑定：FieldOID → 共享字典条目 id（Rave 语义 = DataDictionaryName）。 */
export type RebindFieldBindings = Readonly<Record<string, string>>;

export interface AlsPartialRebindPatch {
  /** 允许变更的字段清单；只有这些字段可以重绑到新建条目。 */
  changedFields: readonly string[];
  /** 为变更字段新建的字典条目。 */
  newEntries: readonly RebindDictionaryEntry[];
  /** 目标字段 → 新条目 id；键集必须与 changedFields 一致。 */
  rebind: Readonly<Record<string, string>>;
}

export interface AlsPartialRebindReport {
  changedFields: readonly string[];
  untouchedFieldCount: number;
  dictionaryDigestBefore: string;
  /** 重绑后旧条目（共享字典原有条目）的摘要：必须与 before 一致，证明未选项未被改写。 */
  dictionaryDigestAfterOldEntries: string;
  untouchedBindingDigestBefore: string;
  untouchedBindingDigestAfter: string;
  untouchedRefCounts: Readonly<Record<string, number>>;
  newEntryIds: readonly string[];
}

const fail = (detail: string): never => {
  throw new EdcBuildError('ALS_REBIND_INVALID', detail);
};

const cell = (row: string[], index: number): string => String(row[index] ?? '').trim();

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return fail('non-json-value');
}

/** 稳定 sha256（键序规范 JSON），用于旧条目/未变更绑定的不变性证据。 */
export function rebindStableDigest(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

const digestEntries = (entries: readonly RebindDictionaryEntry[]): string =>
  rebindStableDigest([...entries].sort((left, right) => left.entryId.localeCompare(right.entryId)));

const bindingDigest = (bindings: RebindFieldBindings): string =>
  rebindStableDigest(Object.fromEntries(Object.keys(bindings).sort().map((field) => [field, bindings[field]])));

const refCounts = (bindings: RebindFieldBindings): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const entryId of Object.values(bindings)) counts[entryId] = (counts[entryId] ?? 0) + 1;
  return counts;
};

function dataRows(sheets: SheetGrid, sheet: string): { headers: string[]; rows: string[][] } {
  const grid = sheets[sheet];
  if (!grid || grid.length === 0) fail(`sheet「${sheet}」缺失或没有表头行`);
  return { headers: headerRow(grid, sheet), rows: grid.slice(1).map((row) => row.map((value) => String(value ?? ''))) };
}

/** 从 ALS SheetGrid 解析共享字典条目（DataDictionaries/DataDictionaryEntries）与字段绑定（Fields）。 */
export function parseRaveSharedDictionary(sheets: SheetGrid): {
  entries: RebindDictionaryEntry[];
  bindings: RebindFieldBindings;
} {
  if (!sheets || typeof sheets !== 'object') fail('sheets');
  const entriesTable = dataRows(sheets, 'DataDictionaryEntries');
  const dictColumn = requiredColumn(entriesTable.rows, 'DataDictionaryEntries', 'DataDictionaryName', entriesTable.headers);
  const codedColumn = requiredColumn(entriesTable.rows, 'DataDictionaryEntries', 'CodedData', entriesTable.headers);
  const ordinalColumn = entriesTable.headers.findIndex((header) => header.toLowerCase() === 'ordinal');
  const grouped = new Map<string, { coded: string; ordinal: number; position: number }[]>();
  entriesTable.rows.forEach((row, position) => {
    const dictName = cell(row, dictColumn);
    if (dictName === '') return;
    const coded = cell(row, codedColumn);
    const ordinal = ordinalColumn >= 0 && cell(row, ordinalColumn) !== '' && Number.isSafeInteger(Number(cell(row, ordinalColumn)))
      ? Number(cell(row, ordinalColumn))
      : position;
    const bucket = grouped.get(dictName) ?? [];
    bucket.push({ coded, ordinal, position });
    grouped.set(dictName, bucket);
  });
  const entries: RebindDictionaryEntry[] = [...grouped.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([entryId, bucket]) => ({
      entryId,
      values: bucket.sort((left, right) => left.ordinal - right.ordinal || left.position - right.position).map((item) => item.coded),
    }));

  const fieldsTable = dataRows(sheets, 'Fields');
  const fieldColumn = requiredColumn(fieldsTable.rows, 'Fields', 'FieldOID', fieldsTable.headers);
  const bindingColumn = requiredColumn(fieldsTable.rows, 'Fields', 'DataDictionaryName', fieldsTable.headers);
  const bindings: Record<string, string> = {};
  for (const row of fieldsTable.rows) {
    const fieldOid = cell(row, fieldColumn);
    if (fieldOid === '') continue;
    const dictName = cell(row, bindingColumn);
    if (dictName === '') continue;
    if (fieldOid in bindings && bindings[fieldOid] !== dictName) fail(`FieldOID「${fieldOid}」绑定到多个字典：${bindings[fieldOid]} / ${dictName}`);
    bindings[fieldOid] = dictName;
  }
  return { entries, bindings };
}

/** 校验并执行部分重绑：返回新 SheetGrid（旧 sheets 不改动）与不变性报告；任何越界 fail-closed。 */
export function applyAlsPartialRebind(input: { sheets: SheetGrid; patch: AlsPartialRebindPatch }): {
  sheets: SheetGrid;
  report: AlsPartialRebindReport;
} {
  const sheets = input?.sheets;
  const patch = input?.patch;
  if (!sheets || typeof sheets !== 'object') fail('sheets');
  if (!patch || !Array.isArray(patch.changedFields) || !Array.isArray(patch.newEntries) || !patch.rebind || typeof patch.rebind !== 'object') {
    fail('patch');
  }
  const before = parseRaveSharedDictionary(sheets);
  const beforeEntries = new Map(before.entries.map((entry) => [entry.entryId, entry]));

  // patch 形状：changedFields 非空、无重复；新条目 id 非空、互不重复、不得撞旧条目；值清单非空。
  // 新 id / 编码值 / 拼键值必须与解析侧 cell() 规范一致（无首尾空白、非空、字符串），否则显式拒绝而非静默 trim。
  const changedFields: string[] = [];
  const changedSet = new Set<string>();
  for (const field of patch.changedFields) {
    if (typeof field !== 'string' || field === '' || field !== field.trim()) fail(`CHANGED_FIELD_INVALID:${String(field)}`);
    if (changedSet.has(field)) fail(`CHANGED_FIELD_DUPLICATE:${field}`);
    changedSet.add(field);
    changedFields.push(field);
  }
  if (changedFields.length === 0) fail('CHANGED_FIELDS_EMPTY');
  const newEntries = new Map<string, RebindDictionaryEntry>();
  for (const entry of patch.newEntries) {
    if (!entry || typeof entry.entryId !== 'string' || entry.entryId === '' || entry.entryId !== entry.entryId.trim()) fail('NEW_ENTRY_INVALID');
    if (newEntries.has(entry.entryId)) fail(`PATCH_NEW_ENTRY_DUPLICATE:${entry.entryId}`);
    if (beforeEntries.has(entry.entryId)) fail(`DICTIONARY_ENTRY_OVERWRITE:${entry.entryId}（禁止改写共享旧条目）`);
    if (!Array.isArray(entry.values) || entry.values.length === 0) fail(`NEW_ENTRY_VALUES_EMPTY:${entry.entryId}`);
    const seenValues = new Set<string>();
    for (const value of entry.values) {
      if (typeof value !== 'string' || value === '' || value !== value.trim()) fail(`NEW_ENTRY_VALUE_INVALID:${entry.entryId}`);
      if (seenValues.has(value)) fail(`NEW_ENTRY_VALUES_DUPLICATE:${entry.entryId}`);
      seenValues.add(value);
    }
    newEntries.set(entry.entryId, { entryId: entry.entryId, values: [...entry.values] });
  }
  if (newEntries.size === 0) fail('NEW_ENTRIES_EMPTY');

  // 重绑范围：键必须都在 changedFields；每个变更字段必须有旧绑定、目标必须是本次新建条目且与旧绑定不同。
  for (const field of Object.keys(patch.rebind)) {
    if (field === '' || field !== field.trim()) fail(`REBIND_KEY_INVALID:${field}`);
    if (!changedSet.has(field)) fail(`REBIND_SCOPE_VIOLATION:${field}（不得重绑未声明字段）`);
  }
  const referencedNewEntries = new Set<string>();
  for (const field of changedFields) {
    const target = patch.rebind[field];
    if (typeof target !== 'string') fail(`REBIND_TARGET_INVALID:${field}`);
    if (target === '') fail(`REBIND_TARGET_MISSING:${field}`);
    if (target !== target.trim()) fail(`REBIND_TARGET_INVALID:${field}`);
    if (!(field in before.bindings)) fail(`FIELD_BINDING_MISSING:${field}`);
    if (!newEntries.has(target)) fail(`REBIND_NOT_NEW_ENTRY:${field}（只能重绑到本次新建条目）`);
    if (target === before.bindings[field]) fail(`REBIND_NO_CHANGE:${field}`);
    referencedNewEntries.add(target);
  }
  // 新建集合须与本次目标引用相符：未被任何变更字段引用的孤儿新条目拒绝写入。
  for (const entryId of newEntries.keys()) {
    if (!referencedNewEntries.has(entryId)) fail(`NEW_ENTRY_ORPHAN:${entryId}`);
  }

  // 构建新表：旧 sheet 与旧行一律复制后改，不原地改写；只有变更字段的 DataDictionaryName 单元格被更新。
  const nextSheets: SheetGrid = Object.fromEntries(Object.entries(sheets).map(([name, rows]) => [name, [...rows]]));
  nextSheets['DataDictionaryEntries'] = [...sheets['DataDictionaryEntries']];
  const entriesTable = dataRows(sheets, 'DataDictionaryEntries');
  const dictColumn = requiredColumn(entriesTable.rows, 'DataDictionaryEntries', 'DataDictionaryName', entriesTable.headers);
  const codedColumn = requiredColumn(entriesTable.rows, 'DataDictionaryEntries', 'CodedData', entriesTable.headers);
  const ordinalColumn = entriesTable.headers.findIndex((header) => header.toLowerCase() === 'ordinal');
  const nextOrdinal = new Map<string, number>();
  for (const row of entriesTable.rows) {
    const dictName = cell(row, dictColumn);
    if (dictName === '' || ordinalColumn < 0) continue;
    const ordinal = Number(cell(row, ordinalColumn));
    if (Number.isSafeInteger(ordinal)) nextOrdinal.set(dictName, Math.max(nextOrdinal.get(dictName) ?? 0, ordinal));
  }
  const width = entriesTable.headers.length;
  for (const [entryId, entry] of newEntries) {
    let ordinal = nextOrdinal.get(entryId) ?? 0;
    for (const coded of entry.values) {
      ordinal += 1;
      const row: string[] = new Array(Math.max(width, dictColumn + 1, codedColumn + 1, ordinalColumn + 1)).fill('');
      row[dictColumn] = entryId;
      row[codedColumn] = coded;
      if (ordinalColumn >= 0) row[ordinalColumn] = String(ordinal);
      nextSheets['DataDictionaryEntries'].push(row);
    }
  }
  const fieldsTable = dataRows(sheets, 'Fields');
  const fieldColumn = requiredColumn(fieldsTable.rows, 'Fields', 'FieldOID', fieldsTable.headers);
  const bindingColumn = requiredColumn(fieldsTable.rows, 'Fields', 'DataDictionaryName', fieldsTable.headers);
  nextSheets['Fields'] = sheets['Fields'].map((row, rowIndex) => {
    if (rowIndex === 0) return row;
    const fieldOid = cell(row as string[], fieldColumn);
    if (fieldOid === '' || !changedSet.has(fieldOid)) return row;
    const next = [...(row as string[])];
    next[bindingColumn] = patch.rebind[fieldOid];
    return next;
  });

  // 不变性证据：旧条目摘要不变、未变更字段绑定摘要/引用计数不变（保护未选项）。
  const after = parseRaveSharedDictionary(nextSheets);
  const untouchedBindings: Record<string, string> = Object.fromEntries(
    Object.entries(before.bindings).filter(([field]) => !changedSet.has(field)),
  );
  for (const [field, entryId] of Object.entries(untouchedBindings)) {
    if (after.bindings[field] !== entryId) fail(`UNTOUCHED_FIELD_REBOUND:${field}`);
  }
  const oldEntriesAfter = after.entries.filter((entry) => beforeEntries.has(entry.entryId));
  const dictionaryDigestBefore = digestEntries(before.entries);
  const dictionaryDigestAfterOldEntries = digestEntries(oldEntriesAfter);
  if (dictionaryDigestBefore !== dictionaryDigestAfterOldEntries) fail('DICTIONARY_OLD_ENTRIES_DIGEST_CHANGED');
  if (oldEntriesAfter.length !== before.entries.length) fail('DICTIONARY_ENTRY_DELETED');
  // 回读核新条目集合、顺序与值：解析侧 trim/合并不可静默改变本次新建内容。
  const afterNewEntries = after.entries.filter((entry) => !beforeEntries.has(entry.entryId));
  const expectedNewIds = [...newEntries.keys()].sort((left, right) => left.localeCompare(right));
  const actualNewIds = afterNewEntries.map((entry) => entry.entryId).sort((left, right) => left.localeCompare(right));
  if (expectedNewIds.length !== actualNewIds.length || expectedNewIds.some((entryId, index) => entryId !== actualNewIds[index])) {
    fail(`NEW_ENTRY_SET_MISMATCH:${actualNewIds.join(',')}`);
  }
  for (const [entryId, entry] of newEntries) {
    const actual = afterNewEntries.find((candidate) => candidate.entryId === entryId);
    const sameValues = actual !== undefined
      && actual.values.length === entry.values.length
      && actual.values.every((value, index) => value === entry.values[index]);
    if (!sameValues) fail(`NEW_ENTRY_VALUES_MISMATCH:${entryId}`);
  }
  const untouchedBindingDigestBefore = bindingDigest(untouchedBindings);
  const untouchedBindingDigestAfter = bindingDigest(
    Object.fromEntries(Object.entries(untouchedBindings).map(([field, entryId]) => [field, after.bindings[field] ?? entryId])),
  );
  if (untouchedBindingDigestBefore !== untouchedBindingDigestAfter) fail('UNTOUCHED_BINDING_DIGEST_CHANGED');
  const untouchedRefCounts = refCounts(untouchedBindings);
  for (const [field] of Object.entries(patch.rebind)) {
    if (after.bindings[field] !== patch.rebind[field]) fail(`REBIND_BINDING_MISMATCH:${field}`);
  }
  return {
    sheets: nextSheets,
    report: {
      changedFields,
      untouchedFieldCount: Object.keys(untouchedBindings).length,
      dictionaryDigestBefore,
      dictionaryDigestAfterOldEntries,
      untouchedBindingDigestBefore,
      untouchedBindingDigestAfter,
      untouchedRefCounts,
      newEntryIds: [...newEntries.keys()],
    },
  };
}
