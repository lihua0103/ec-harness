import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  EDC_ALS_PARTIAL_REBIND_FLAG,
  EDC_BUILDER_ROLE_ID,
  EDC_ROLE_MIXED,
  edcAlsPartialRebindEnabled,
  resolveEdcBuildRoles,
  validateAlsPartialRebind,
  validateAlsSheetSemantics,
  type AlsDictionary,
  type AlsSheet,
  type AlsSheetField,
} from '../src/scenarios/edc-build-roles.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

// EL-14：供材/执行角色分列、ALS 共享字典部分重绑、sheet 语义（网格/限制/DraftFieldActive/IsLog/草稿不冒充 full）。

test('开关 EDC_ALS_PARTIAL_REBIND_V1 默认关，仅显式真值开启', () => {
  assert.equal(EDC_ALS_PARTIAL_REBIND_FLAG, 'EDC_ALS_PARTIAL_REBIND_V1');
  assert.equal(edcAlsPartialRebindEnabled({}), false);
  assert.equal(edcAlsPartialRebindEnabled({ EDC_ALS_PARTIAL_REBIND_V1: '' }), false);
  assert.equal(edcAlsPartialRebindEnabled({ EDC_ALS_PARTIAL_REBIND_V1: '0' }), false);
  assert.equal(edcAlsPartialRebindEnabled({ EDC_ALS_PARTIAL_REBIND_V1: 'false' }), false);
  assert.equal(edcAlsPartialRebindEnabled({ EDC_ALS_PARTIAL_REBIND_V1: 'off' }), false);
  assert.equal(edcAlsPartialRebindEnabled({ EDC_ALS_PARTIAL_REBIND_V1: '1' }), true);
  assert.equal(edcAlsPartialRebindEnabled({ EDC_ALS_PARTIAL_REBIND_V1: 'on' }), true);
});

test('供材角色与执行角色分列取值，混用或互相替代被 EDC_ROLE_MIXED 拒绝', () => {
  const resolved = resolveEdcBuildRoles({
    frozenPlan: {
      scenarioId: 'edc.build',
      supplierRoles: [EDC_BUILDER_ROLE_ID],
      executionRoles: ['clinical.dbd', 'clinical.qc'],
    },
  });
  assert.deepEqual(resolved.supplierRoles, ['edc-builder']);
  assert.deepEqual(resolved.executionRoles, ['clinical.dbd', 'clinical.qc']);
  assert.equal(resolved.source, 'frozen-plan');
  assert.deepEqual(resolved.roleBindings, [
    { roleId: 'edc-builder', purpose: 'supply' },
    { roleId: 'clinical.dbd', purpose: 'execute' },
    { roleId: 'clinical.qc', purpose: 'execute' },
  ]);

  const alias = resolveEdcBuildRoles({
    frozenPlan: {
      scenarioId: 'edc.build',
      supplierRoles: ['clinical.edc-builder'],
      executionRoles: ['clinical.dbd'],
    },
  });
  assert.deepEqual(alias.supplierRoles, ['clinical.edc-builder']);

  // 供材角色当执行者
  assert.throws(
    () => resolveEdcBuildRoles({
      frozenPlan: { scenarioId: 'edc.build', supplierRoles: ['edc-builder'], executionRoles: ['edc-builder', 'clinical.dbd'] },
    }),
    isPlatformError(EDC_ROLE_MIXED),
  );
  // 执行角色当供材角色
  assert.throws(
    () => resolveEdcBuildRoles({
      frozenPlan: { scenarioId: 'edc.build', supplierRoles: ['edc-builder', 'clinical.dbd'], executionRoles: ['clinical.dbd'] },
    }),
    isPlatformError(EDC_ROLE_MIXED),
  );
  // 缺供材角色
  assert.throws(
    () => resolveEdcBuildRoles({
      frozenPlan: { scenarioId: 'edc.build', supplierRoles: [], executionRoles: ['clinical.dbd'] },
    }),
    isPlatformError(EDC_ROLE_MIXED),
  );
  // 用途声明与分列冲突
  assert.throws(
    () => resolveEdcBuildRoles({
      frozenPlan: {
        scenarioId: 'edc.build',
        supplierRoles: ['edc-builder'],
        executionRoles: ['clinical.dbd'],
        roleBindings: [{ roleId: 'edc-builder', purpose: 'execute' }],
      },
    }),
    isPlatformError(EDC_ROLE_MIXED),
  );
});

const dictionaryBefore: AlsDictionary = {
  entries: [
    { entryId: 'dict-sex', values: ['M', 'F'], label: '性别' },
    { entryId: 'dict-ae', values: ['轻', '中', '重'], label: '严重程度' },
  ],
};

const newEntry = { entryId: 'dict-sex-v2', values: ['M', 'F', 'U'], label: '性别（含未知）' };

test('正向部分重绑：仅目标字段指向新条目，其余字段引用与摘要不变', () => {
  const result = validateAlsPartialRebind({
    dictionaryBefore,
    dictionaryAfter: {
      entries: [...dictionaryBefore.entries, newEntry],
    },
    patch: {
      changedFields: ['DM.SEX'],
      newEntries: [newEntry],
      rebind: { 'DM.SEX': 'dict-sex-v2' },
    },
    fieldBindingsBefore: {
      'DM.SEX': 'dict-sex',
      'DM.AE1.AESEV': 'dict-ae',
      'DM.AE2.AESEV': 'dict-ae',
    },
    fieldBindingsAfter: {
      'DM.SEX': 'dict-sex-v2',
      'DM.AE1.AESEV': 'dict-ae',
      'DM.AE2.AESEV': 'dict-ae',
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.changedFields, ['DM.SEX']);
  assert.deepEqual(result.untouchedFields, ['DM.AE1.AESEV', 'DM.AE2.AESEV']);
  assert.equal(result.bindingChanged, true);
  // 其余字段引用计数与摘要不变。
  assert.deepEqual(result.untouchedRefCountsBefore, { 'dict-ae': 2 });
  assert.deepEqual(result.untouchedRefCountsAfter, { 'dict-ae': 2 });
  assert.equal(result.untouchedBindingDigestBefore, result.untouchedBindingDigestAfter);
  // 旧字典条目摘要不变（新条目并存，不覆盖旧件）。
  assert.equal(result.dictionaryDigestBefore, result.dictionaryDigestAfterOldEntries);
});

test('整本覆盖、删旧条目、越界重绑全部拒绝', () => {
  const bindingsBefore = { 'DM.SEX': 'dict-sex', 'DM.AE1.AESEV': 'dict-ae', 'DM.AE2.AESEV': 'dict-ae' };

  // 删旧条目
  const deleted = validateAlsPartialRebind({
    dictionaryBefore,
    dictionaryAfter: { entries: [dictionaryBefore.entries[0]!, newEntry] },
    patch: {
      changedFields: ['DM.SEX'],
      newEntries: [newEntry],
      rebind: { 'DM.SEX': 'dict-sex-v2' },
    },
    fieldBindingsBefore: bindingsBefore,
    fieldBindingsAfter: { 'DM.SEX': 'dict-sex-v2', 'DM.AE1.AESEV': 'dict-ae', 'DM.AE2.AESEV': 'dict-ae' },
  });
  assert.equal(deleted.ok, false);
  assert.ok(deleted.violations.includes('DICTIONARY_ENTRY_DELETED:dict-ae'));

  // 整本覆盖：旧条目 id 保留但内容被改写
  const overwritten = validateAlsPartialRebind({
    dictionaryBefore,
    dictionaryAfter: {
      entries: [
        { entryId: 'dict-sex', values: ['M', 'F', 'X'], label: '被整体覆盖' },
        dictionaryBefore.entries[1]!,
        newEntry,
      ],
    },
    patch: {
      changedFields: ['DM.SEX'],
      newEntries: [newEntry],
      rebind: { 'DM.SEX': 'dict-sex-v2' },
    },
    fieldBindingsBefore: bindingsBefore,
    fieldBindingsAfter: { 'DM.SEX': 'dict-sex-v2', 'DM.AE1.AESEV': 'dict-ae', 'DM.AE2.AESEV': 'dict-ae' },
  });
  assert.equal(overwritten.ok, false);
  assert.ok(overwritten.violations.includes('DICTIONARY_ENTRY_OVERWRITE:dict-sex'));
  assert.ok(overwritten.violations.includes('DICTIONARY_OLD_ENTRIES_DIGEST_CHANGED'));

  // 越界重绑：把未变更字段也重绑到新条目
  const scope = validateAlsPartialRebind({
    dictionaryBefore,
    dictionaryAfter: { entries: [...dictionaryBefore.entries, newEntry] },
    patch: {
      changedFields: ['DM.SEX'],
      newEntries: [newEntry],
      rebind: { 'DM.SEX': 'dict-sex-v2', 'DM.AE1.AESEV': 'dict-sex-v2' },
    },
    fieldBindingsBefore: bindingsBefore,
    fieldBindingsAfter: {
      'DM.SEX': 'dict-sex-v2',
      'DM.AE1.AESEV': 'dict-sex-v2',
      'DM.AE2.AESEV': 'dict-ae',
    },
  });
  assert.equal(scope.ok, false);
  assert.ok(scope.violations.includes('REBIND_SCOPE_VIOLATION:DM.AE1.AESEV'));
  assert.ok(scope.violations.includes('UNTOUCHED_FIELD_REBOUND:DM.AE1.AESEV'));
});

const dictionary: AlsDictionary = {
  entries: [
    { entryId: 'dict-sex', values: ['M', 'F'] },
    { entryId: 'dict-log', values: ['是', '否'] },
  ],
};

const fieldOf = (patch: Partial<AlsSheetField> & Pick<AlsSheetField, 'fieldId'>): AlsSheetField => ({
  visitId: 'V1',
  formId: 'F1',
  dictionaryEntryId: null,
  draftFieldActive: true,
  isLog: false,
  restrictions: [],
  ...patch,
});

const sheetFields: AlsSheetField[] = [
  fieldOf({ fieldId: 'F1.SEX', visitId: 'V1', formId: 'F1', dictionaryEntryId: 'dict-sex', restrictions: ['length:1'] }),
  fieldOf({ fieldId: 'F1.LOG', visitId: 'V1', formId: 'F1', dictionaryEntryId: 'dict-log', isLog: true, draftFieldActive: false }),
  fieldOf({ fieldId: 'F2.SEX', visitId: 'V1', formId: 'F2', dictionaryEntryId: 'dict-sex', restrictions: ['length:1'] }),
  fieldOf({ fieldId: 'F2.LOG', visitId: 'V1', formId: 'F2', dictionaryEntryId: 'dict-log', isLog: true, draftFieldActive: false }),
];

const sheetFixture = (patch: Partial<AlsSheet> = {}): AlsSheet => ({
  sheetId: 'als-sheet-1',
  mode: 'full',
  cells: [
    { visitId: 'V1', formId: 'F1', present: true },
    { visitId: 'V1', formId: 'F2', present: true },
    { visitId: 'V2', formId: 'F1', present: true },
    { visitId: 'V2', formId: 'F2', present: true },
  ],
  fields: sheetFields,
  ...patch,
});

const gridExpectation = {
  visits: ['V1', 'V2'],
  forms: ['F1', 'F2'],
  fields: sheetFields.map((field) => ({
    fieldId: field.fieldId,
    restrictions: [...field.restrictions],
    draftFieldActive: field.draftFieldActive,
    isLog: field.isLog,
    dictionaryEntryId: field.dictionaryEntryId ?? null,
  })),
};

test('正向 sheet 语义：完整访视×表单网格、限制、DraftFieldActive、IsLog 与字典引用一致', () => {
  const full = validateAlsSheetSemantics({ sheet: sheetFixture(), gridExpectation, dictionary });
  assert.equal(full.ok, true);
  assert.deepEqual(full.violations, []);
  assert.equal(full.grid.expectedCells, 4);
  assert.equal(full.grid.actualCells, 4);
  assert.deepEqual(full.grid.missing, []);
  assert.deepEqual(full.grid.extra, []);
  assert.equal(full.fieldCount, 4);
  assert.equal(full.draftClaimsFull, false);

  // 普通草稿（未声称 full）在网格完整时通过。
  const draft = validateAlsSheetSemantics({
    sheet: sheetFixture({ mode: 'draft', declaredMode: 'draft' }),
    gridExpectation,
    dictionary,
  });
  assert.equal(draft.ok, true);
});

test('空壳网格、丢失限制、停用变启用、错误 IsLog、草稿冒充 full 均被拒并给出差异', () => {
  // 空壳网格
  const empty = validateAlsSheetSemantics({
    sheet: sheetFixture({ cells: [], fields: [] }),
    gridExpectation,
    dictionary,
  });
  assert.equal(empty.ok, false);
  assert.ok(empty.violations.includes('GRID_EMPTY'));
  assert.ok(empty.violations.includes('GRID_INCOMPLETE:V1/F1'));
  assert.ok(empty.violations.includes('SHELL_FIELDS_MISSING'));
  assert.ok(empty.differences.length > 0);

  // 丢失限制
  const lostRestriction = validateAlsSheetSemantics({
    sheet: sheetFixture({
      fields: sheetFields.map((field) => field.fieldId === 'F1.SEX' ? { ...field, restrictions: [] } : field),
    }),
    gridExpectation,
    dictionary,
  });
  assert.equal(lostRestriction.ok, false);
  assert.ok(lostRestriction.violations.includes('RESTRICTION_LOST:F1.SEX'));
  assert.ok(lostRestriction.differences.some((diff) => diff.code === 'RESTRICTION_LOST' && diff.fieldId === 'F1.SEX'));

  // 停用字段变启用
  const activated = validateAlsSheetSemantics({
    sheet: sheetFixture({
      fields: sheetFields.map((field) => field.fieldId === 'F1.LOG' ? { ...field, draftFieldActive: true } : field),
    }),
    gridExpectation,
    dictionary,
  });
  assert.equal(activated.ok, false);
  assert.ok(activated.violations.includes('FIELD_ACTIVATED:F1.LOG'));
  assert.ok(activated.differences.some((diff) => diff.code === 'FIELD_ACTIVATED' && diff.fieldId === 'F1.LOG'));

  // 错误日志标识
  const wrongLog = validateAlsSheetSemantics({
    sheet: sheetFixture({
      fields: sheetFields.map((field) => field.fieldId === 'F2.LOG' ? { ...field, isLog: false } : field),
    }),
    gridExpectation,
    dictionary,
  });
  assert.equal(wrongLog.ok, false);
  assert.ok(wrongLog.violations.includes('LOG_FLAG_MISMATCH:F2.LOG'));
  assert.ok(wrongLog.differences.some((diff) => diff.code === 'LOG_FLAG_MISMATCH' && diff.fieldId === 'F2.LOG'));

  // 草稿冒充 full：draft 状态却标 full，或显式 draftClaimsFull
  for (const sheet of [
    sheetFixture({ mode: 'draft', declaredMode: 'full' }),
    sheetFixture({ mode: 'draft', logicMode: 'full' }),
    sheetFixture({ mode: 'full', draftClaimsFull: true }),
  ]) {
    const claimed = validateAlsSheetSemantics({ sheet, gridExpectation, dictionary });
    assert.equal(claimed.ok, false);
    assert.ok(claimed.violations.includes('DRAFT_CLAIMS_FULL'));
    assert.ok(claimed.differences.some((diff) => diff.code === 'DRAFT_CLAIMS_FULL'));
  }
});
