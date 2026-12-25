import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emitSpreadsheetML, parseSpreadsheetML, type SheetGrid } from '../src/edc/rave/xls.js';
import {
  applyAlsPartialRebind,
  EDC_ALS_PARTIAL_REBIND_FLAG,
  edcAlsPartialRebindEnabled,
  parseRaveSharedDictionary,
} from '../src/edc/rave/shared-dictionary.js';

const baseSheets = (): SheetGrid => ({
  Fields: [
    ['FormOID', 'FieldOID', 'Ordinal', 'DataDictionaryName'],
    ['F_A', 'F1', '1', 'DICT_A'],
    ['F_A', 'F2', '2', 'DICT_A'],
    ['F_B', 'F3', '1', 'DICT_B'],
  ],
  DataDictionaries: [
    ['DataDictionaryName', 'OID'],
    ['DICT_A', 'DICT_A'],
    ['DICT_B', 'DICT_B'],
  ],
  DataDictionaryEntries: [
    ['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'],
    ['DICT_A', 'MILD', '1', '', ''],
    ['DICT_A', 'MODERATE', '2', '', ''],
    ['DICT_B', 'YES', '1', '', ''],
  ],
});

const patch = {
  changedFields: ['F1'],
  newEntries: [{ entryId: 'DICT_A_V2', values: ['MILD', 'MODERATE', 'SEVERE'] }],
  rebind: { F1: 'DICT_A_V2' },
};

test('部分重绑正向：仅目标字段引用新条目，旧条目与未变更字段原样', () => {
  const { sheets, report } = applyAlsPartialRebind({ sheets: baseSheets(), patch });
  assert.equal(report.changedFields.join(','), 'F1');
  assert.equal(report.untouchedFieldCount, 2);
  // 共享旧字典未删除、未改写：前后摘要一致。
  assert.equal(report.dictionaryDigestAfterOldEntries, report.dictionaryDigestBefore);
  assert.equal(report.untouchedBindingDigestAfter, report.untouchedBindingDigestBefore);
  assert.deepEqual(report.untouchedRefCounts, { DICT_A: 1, DICT_B: 1 });
  assert.deepEqual(report.newEntryIds, ['DICT_A_V2']);
  const after = parseRaveSharedDictionary(sheets);
  assert.deepEqual(after.entries.find((entry) => entry.entryId === 'DICT_A')?.values, ['MILD', 'MODERATE']);
  assert.deepEqual(after.entries.find((entry) => entry.entryId === 'DICT_A_V2')?.values, ['MILD', 'MODERATE', 'SEVERE']);
  assert.equal(after.bindings.F1, 'DICT_A_V2');
  assert.equal(after.bindings.F2, 'DICT_A');
  assert.equal(after.bindings.F3, 'DICT_B');
  // SpreadsheetML 往返：emit 后再 parse，绑定与条目保持一致。
  const roundtrip = parseRaveSharedDictionary(parseSpreadsheetML(emitSpreadsheetML(sheets)));
  assert.deepEqual(roundtrip.bindings, after.bindings);
  assert.deepEqual(roundtrip.entries, after.entries);
});

test('反向：重绑未声明字段被拒（REBIND_SCOPE_VIOLATION）', () => {
  assert.throws(
    () => applyAlsPartialRebind({ sheets: baseSheets(), patch: { ...patch, rebind: { F1: 'DICT_A_V2', F2: 'DICT_A_V2' } } }),
    /REBIND_SCOPE_VIOLATION:F2/,
  );
});

test('反向：新条目撞共享旧条目 id 被拒（禁止改写旧字典）', () => {
  assert.throws(
    () => applyAlsPartialRebind({ sheets: baseSheets(), patch: { ...patch, newEntries: [{ entryId: 'DICT_A', values: ['X'] }] } }),
    /DICTIONARY_ENTRY_OVERWRITE:DICT_A/,
  );
});

test('反向：重绑目标不是新建条目被拒（REBIND_NOT_NEW_ENTRY）', () => {
  assert.throws(
    () => applyAlsPartialRebind({ sheets: baseSheets(), patch: { ...patch, rebind: { F1: 'DICT_B' } } }),
    /REBIND_NOT_NEW_ENTRY:F1/,
  );
});

test('反向：空补丁与空新条目 fail-closed', () => {
  assert.throws(() => applyAlsPartialRebind({ sheets: baseSheets(), patch: { changedFields: [], newEntries: [], rebind: {} } }), /CHANGED_FIELDS_EMPTY/);
  assert.throws(
    () => applyAlsPartialRebind({ sheets: baseSheets(), patch: { changedFields: ['F1'], newEntries: [], rebind: { F1: 'X' } } }),
    /NEW_ENTRIES_EMPTY/,
  );
});

test('开关默认关：未配置/0/false/off/no 拒绝，显式 1 开启', () => {
  assert.equal(EDC_ALS_PARTIAL_REBIND_FLAG, 'EDC_ALS_PARTIAL_REBIND_V1');
  assert.equal(edcAlsPartialRebindEnabled({} as NodeJS.ProcessEnv), false);
  assert.equal(edcAlsPartialRebindEnabled({ [EDC_ALS_PARTIAL_REBIND_FLAG]: '0' } as NodeJS.ProcessEnv), false);
  assert.equal(edcAlsPartialRebindEnabled({ [EDC_ALS_PARTIAL_REBIND_FLAG]: 'false' } as NodeJS.ProcessEnv), false);
  assert.equal(edcAlsPartialRebindEnabled({ [EDC_ALS_PARTIAL_REBIND_FLAG]: 'off' } as NodeJS.ProcessEnv), false);
  assert.equal(edcAlsPartialRebindEnabled({ [EDC_ALS_PARTIAL_REBIND_FLAG]: '1' } as NodeJS.ProcessEnv), true);
});

test('原 sheets 不被原地改写（重绑返回新 SheetGrid）', () => {
  const original = baseSheets();
  applyAlsPartialRebind({ sheets: original, patch });
  const unchanged = parseRaveSharedDictionary(original);
  assert.equal(unchanged.bindings.F1, 'DICT_A');
  assert.equal(unchanged.entries.length, 2);
});

test('反向：新条目 id/重绑键值/编码值含首尾空白、空或非串显式拒绝，不静默 trim', () => {
  assert.throws(
    () => applyAlsPartialRebind({ sheets: baseSheets(), patch: { changedFields: ['F1'], newEntries: [{ entryId: 'DICT_A_V2 ', values: ['MILD'] }], rebind: { F1: 'DICT_A_V2 ' } } }),
    /NEW_ENTRY_INVALID/,
  );
  assert.throws(
    () => applyAlsPartialRebind({ sheets: baseSheets(), patch: { changedFields: ['F1'], newEntries: [{ entryId: 'DICT_A_V2', values: ['MILD '] }], rebind: { F1: 'DICT_A_V2' } } }),
    /NEW_ENTRY_VALUE_INVALID:DICT_A_V2/,
  );
  assert.throws(
    () => applyAlsPartialRebind({ sheets: baseSheets(), patch: { changedFields: ['F1'], newEntries: [{ entryId: 'DICT_A_V2', values: ['MILD', 7 as unknown as string] }], rebind: { F1: 'DICT_A_V2' } } }),
    /NEW_ENTRY_VALUE_INVALID:DICT_A_V2/,
  );
  assert.throws(
    () => applyAlsPartialRebind({ sheets: baseSheets(), patch: { changedFields: [' F1 '], newEntries: [{ entryId: 'DICT_A_V2', values: ['MILD'] }], rebind: { F1: 'DICT_A_V2' } } }),
    /CHANGED_FIELD_INVALID/,
  );
  assert.throws(
    () => applyAlsPartialRebind({ sheets: baseSheets(), patch: { changedFields: ['F1'], newEntries: [{ entryId: 'DICT_A_V2', values: ['MILD'] }], rebind: { ' F1': 'DICT_A_V2' } } }),
    /REBIND_KEY_INVALID/,
  );
  assert.throws(
    () => applyAlsPartialRebind({ sheets: baseSheets(), patch: { changedFields: ['F1'], newEntries: [{ entryId: 'DICT_A_V2', values: ['MILD'] }], rebind: { F1: ' DICT_A_V2' } } }),
    /REBIND_TARGET_INVALID:F1/,
  );
  assert.throws(
    () => applyAlsPartialRebind({ sheets: baseSheets(), patch: { changedFields: ['F1'], newEntries: [{ entryId: 'DICT_A_V2', values: ['MILD', 'MILD'] }], rebind: { F1: 'DICT_A_V2' } } }),
    /NEW_ENTRY_VALUES_DUPLICATE:DICT_A_V2/,
  );
});

test('反向：两条新条目 NEW 与 NEW（尾空格）不再静默合并', () => {
  assert.throws(
    () => applyAlsPartialRebind({
      sheets: baseSheets(),
      patch: {
        changedFields: ['F1'],
        newEntries: [{ entryId: 'NEW', values: ['A'] }, { entryId: 'NEW ', values: ['B'] }],
        rebind: { F1: 'NEW' },
      },
    }),
    /NEW_ENTRY_INVALID/,
  );
});

test('反向：未被本次重绑引用的孤儿新条目被拒', () => {
  assert.throws(
    () => applyAlsPartialRebind({
      sheets: baseSheets(),
      patch: {
        changedFields: ['F1'],
        newEntries: [{ entryId: 'DICT_A_V2', values: ['MILD'] }, { entryId: 'DICT_A_V3', values: ['SEVERE'] }],
        rebind: { F1: 'DICT_A_V2' },
      },
    }),
    /NEW_ENTRY_ORPHAN:DICT_A_V3/,
  );
});

test('正向：普通空字典字段不误拒，新条目顺序与值回读一致', () => {
  const sheets = baseSheets();
  sheets['Fields']?.push(['F_B', 'F4', '2', '']);
  const result = applyAlsPartialRebind({ sheets, patch });
  const after = parseRaveSharedDictionary(result.sheets);
  assert.deepEqual(after.entries.find((entry) => entry.entryId === 'DICT_A_V2')?.values, ['MILD', 'MODERATE', 'SEVERE']);
  assert.equal(after.bindings.F4, undefined);
  assert.equal(result.report.untouchedFieldCount, 2);
});
