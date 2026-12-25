/** EL-14 edc-build 角色分工与 ALS 共享字典部分重绑 / sheet 语义校验。
 *
 *  1. 供材角色 `edc-builder`（提供网格/字段/字典输入）与场景执行角色分列取值，冻结计划里
 *     二者不得混用或互相替代；混用抛 `EDC_ROLE_MIXED`。
 *  2. ALS 共享字典只允许「为变更字段新建条目 + 重绑目标字段引用」；禁止整本覆盖、修改或
 *     删除旧条目；其余字段绑定、引用计数与摘要必须不变。
 *  3. 按 sheet 语义核对访视×表单完整网格、字段限制、DraftFieldActive、IsLog 与独立 ALS
 *     期望；草稿不得冒充 full。
 *
 *  开关 `EDC_ALS_PARTIAL_REBIND_V1` 默认关；本模块为纯函数，不写盘、不联网、只处理合成数据。
 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';

export const EDC_ALS_PARTIAL_REBIND_FLAG = 'EDC_ALS_PARTIAL_REBIND_V1';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 一律关闭。 */
export function edcAlsPartialRebindEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[EDC_ALS_PARTIAL_REBIND_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

/** 供材角色标识与兼容别名（只用于供材，不得出现在执行角色里）。 */
export const EDC_BUILDER_ROLE_ID = 'edc-builder';
export const EDC_BUILDER_ROLE_ALIASES = [EDC_BUILDER_ROLE_ID, 'clinical.edc-builder'] as const;

/** 角色混用错误码：供材角色当执行者、执行角色当供材角色、或角色用途声明与分列冲突。 */
export const EDC_ROLE_MIXED = 'EDC_ROLE_MIXED';

function fail(code: string, detail: string): never {
  throw new PlatformError(code, detail);
}

/** 稳定规范 JSON：对象键排序、数组保序；非 JSON 值直接抛错。 */
export function edcCanonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(edcCanonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${edcCanonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return fail('EDC_ALS_INVALID', 'non-json-value');
}

/** 稳定 sha256 摘要（小写 hex）。 */
export function edcStableDigest(value: unknown): string {
  return createHash('sha256').update(edcCanonicalJson(value)).digest('hex');
}

// ── 1. 角色分工：供材角色与执行角色分列 ────────────────────────────────────────────────

export interface EdcBuildRoleBinding {
  roleId: string;
  purpose: 'supply' | 'execute';
}

export interface EdcBuildFrozenPlan {
  scenarioId: string;
  supplierRoles: readonly string[];
  executionRoles: readonly string[];
  /** 可选：冻结计划里的逐角色用途声明；与分列不一致同样视为混用。 */
  roleBindings?: readonly EdcBuildRoleBinding[];
}

export interface EdcBuildRoleResolution {
  scenarioId: string;
  supplierRoles: readonly string[];
  executionRoles: readonly string[];
  roleBindings: readonly EdcBuildRoleBinding[];
  source: 'frozen-plan';
}

const isSupplierAlias = (roleId: string): boolean =>
  (EDC_BUILDER_ROLE_ALIASES as readonly string[]).includes(roleId);

/** 保留供材名判定：trim+lowercase 后比对，只用于拦截执行清单/步骤/重绑；供材只认规范名，其他 ID 精确。 */
const isReservedSupplierName = (roleId: string): boolean =>
  (EDC_BUILDER_ROLE_ALIASES as readonly string[]).includes(roleId.trim().toLowerCase());

/** 从冻结计划分列返回供材角色与执行角色；任何混用或互相替代都抛 EDC_ROLE_MIXED。 */
export function resolveEdcBuildRoles(input: { frozenPlan: EdcBuildFrozenPlan }): EdcBuildRoleResolution {
  const plan = input?.frozenPlan;
  if (!plan || typeof plan !== 'object') fail('EDC_ROLE_PLAN_INVALID', 'frozenPlan');
  if (typeof plan.scenarioId !== 'string' || plan.scenarioId.trim() === '') {
    fail('EDC_ROLE_PLAN_INVALID', 'scenarioId');
  }
  if (!Array.isArray(plan.supplierRoles) || !Array.isArray(plan.executionRoles)) {
    fail('EDC_ROLE_PLAN_INVALID', 'supplierRoles/executionRoles');
  }
  const supplierRoles = plan.supplierRoles.map((roleId) => {
    if (typeof roleId !== 'string' || roleId.trim() === '') fail('EDC_ROLE_PLAN_INVALID', 'supplierRoles[]');
    return roleId;
  });
  const executionRoles = plan.executionRoles.map((roleId) => {
    if (typeof roleId !== 'string' || roleId.trim() === '') fail('EDC_ROLE_PLAN_INVALID', 'executionRoles[]');
    return roleId;
  });
  if (new Set(supplierRoles).size !== supplierRoles.length) fail('EDC_ROLE_PLAN_INVALID', 'supplierRoles duplicate');
  if (new Set(executionRoles).size !== executionRoles.length) fail('EDC_ROLE_PLAN_INVALID', 'executionRoles duplicate');
  if (supplierRoles.length === 0) fail(EDC_ROLE_MIXED, 'supplierRoles empty');
  if (executionRoles.length === 0) fail('EDC_ROLE_PLAN_INVALID', 'executionRoles empty');
  if (!supplierRoles.some(isSupplierAlias)) {
    fail(EDC_ROLE_MIXED, `supplier role ${EDC_BUILDER_ROLE_ID} missing`);
  }
  for (const roleId of supplierRoles) {
    if (!isSupplierAlias(roleId)) {
      fail(EDC_ROLE_MIXED, `execution role used as supplier: ${roleId}`);
    }
  }
  for (const roleId of executionRoles) {
    if (isReservedSupplierName(roleId)) {
      fail(EDC_ROLE_MIXED, `supplier role used as executor: ${roleId}`);
    }
  }
  const bindings: EdcBuildRoleBinding[] = plan.roleBindings !== undefined
    ? plan.roleBindings.map((binding) => {
      if (!binding || typeof binding !== 'object' || typeof binding.roleId !== 'string'
        || (binding.purpose !== 'supply' && binding.purpose !== 'execute')) {
        return fail('EDC_ROLE_PLAN_INVALID', 'roleBindings');
      }
      const inSupplier = supplierRoles.includes(binding.roleId);
      const inExecution = executionRoles.includes(binding.roleId);
      if ((binding.purpose === 'supply' && !inSupplier) || (binding.purpose === 'execute' && !inExecution)) {
        fail(EDC_ROLE_MIXED, `roleBinding purpose mismatch: ${binding.roleId}`);
      }
      return { roleId: binding.roleId, purpose: binding.purpose };
    })
    : [
      ...supplierRoles.map((roleId) => ({ roleId, purpose: 'supply' as const })),
      ...executionRoles.map((roleId) => ({ roleId, purpose: 'execute' as const })),
    ];
  if (plan.roleBindings !== undefined) {
    // 显式绑定必须准确覆盖：不重复、无多余（多余已按用途错配拒）、不漏项。
    const bound = new Set<string>();
    for (const binding of bindings) {
      if (bound.has(binding.roleId)) fail('EDC_ROLE_PLAN_INVALID', `roleBindings duplicate: ${binding.roleId}`);
      bound.add(binding.roleId);
    }
    for (const roleId of [...supplierRoles, ...executionRoles]) {
      if (!bound.has(roleId)) fail(EDC_ROLE_MIXED, `roleBinding missing: ${roleId}`);
    }
  }
  return {
    scenarioId: plan.scenarioId,
    supplierRoles: [...supplierRoles],
    executionRoles: [...executionRoles],
    roleBindings: bindings,
    source: 'frozen-plan',
  };
}

// ── 2. ALS 共享字典部分重绑 ─────────────────────────────────────────────────────────────

export interface AlsDictionaryEntry {
  entryId: string;
  values: readonly string[];
  label?: string;
  [key: string]: unknown;
}

export interface AlsDictionary {
  entries: readonly AlsDictionaryEntry[];
}

/** 字段绑定：fieldId → 字典条目 entryId。 */
export type AlsFieldBindings = Readonly<Record<string, string>>;

export interface AlsPartialRebindPatch {
  /** 允许变更的字段清单；只有这些字段可以重绑到新建条目。 */
  changedFields: readonly string[];
  /** 为变更字段新建的字典条目。 */
  newEntries: readonly AlsDictionaryEntry[];
  /** 目标字段 → 新条目 id；键集必须与 changedFields 一致。 */
  rebind: Readonly<Record<string, string>>;
}

export interface AlsPartialRebindResult {
  ok: boolean;
  changedFields: readonly string[];
  untouchedFields: readonly string[];
  bindingChanged: boolean;
  violations: readonly string[];
  dictionaryDigestBefore: string;
  dictionaryDigestAfterOldEntries: string;
  untouchedBindingDigestBefore: string;
  untouchedBindingDigestAfter: string;
  untouchedRefCountsBefore: Readonly<Record<string, number>>;
  untouchedRefCountsAfter: Readonly<Record<string, number>>;
}

const entriesById = (entries: readonly AlsDictionaryEntry[]): Map<string, AlsDictionaryEntry> => {
  const map = new Map<string, AlsDictionaryEntry>();
  for (const entry of entries) map.set(entry.entryId, entry);
  return map;
};

const digestEntries = (entries: readonly AlsDictionaryEntry[]): string =>
  edcStableDigest([...entries].sort((left, right) => left.entryId.localeCompare(right.entryId)));

const refCounts = (fields: readonly string[], bindings: AlsFieldBindings): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const field of fields) {
    const entryId = bindings[field];
    if (entryId === undefined) continue;
    counts[entryId] = (counts[entryId] ?? 0) + 1;
  }
  return counts;
};

const bindingDigest = (fields: readonly string[], bindings: AlsFieldBindings): string =>
  edcStableDigest(Object.fromEntries([...fields].sort().map((field) => [field, bindings[field] ?? null])));

/** 校验部分重绑：只允许新建条目并重绑目标字段，其余字段绑定/引用计数/摘要必须不变。 */
export function validateAlsPartialRebind(input: {
  dictionaryBefore: AlsDictionary;
  dictionaryAfter: AlsDictionary;
  patch: AlsPartialRebindPatch;
  fieldBindingsBefore: AlsFieldBindings;
  fieldBindingsAfter: AlsFieldBindings;
}): AlsPartialRebindResult {
  const violations: string[] = [];
  const beforeEntries = input?.dictionaryBefore?.entries;
  const afterEntries = input?.dictionaryAfter?.entries;
  const patch = input?.patch;
  const beforeBindings = input?.fieldBindingsBefore ?? {};
  const afterBindings = input?.fieldBindingsAfter ?? {};
  if (!Array.isArray(beforeEntries) || !Array.isArray(afterEntries)) {
    fail('EDC_ALS_INVALID', 'dictionary entries');
  }
  if (!patch || !Array.isArray(patch.changedFields) || !Array.isArray(patch.newEntries)) {
    fail('EDC_ALS_INVALID', 'patch');
  }
  // 部分变更必须有非空目标：空补丁（变更字段/新条目/重绑任一为空）显式拒绝、不产生新版本；
  // 与插件包 applyAlsPartialRebind 的 CHANGED_FIELDS_EMPTY 同码同口径（REV-DSH r3-C4 主控裁定）。
  if (patch.changedFields.length === 0 || patch.newEntries.length === 0 || Object.keys(patch.rebind ?? {}).length === 0) {
    violations.push('CHANGED_FIELDS_EMPTY');
  }

  const beforeMap = entriesById(beforeEntries);
  const afterMap = entriesById(afterEntries);
  if (beforeMap.size !== beforeEntries.length) violations.push('DICTIONARY_DUPLICATE_ENTRY:before');
  if (afterMap.size !== afterEntries.length) violations.push('DICTIONARY_DUPLICATE_ENTRY:after');

  // 旧条目一条都不能删、不能改内容（整本覆盖/删除旧条目都拒绝）。
  for (const entry of beforeEntries) {
    const after = afterMap.get(entry.entryId);
    if (after === undefined) {
      violations.push(`DICTIONARY_ENTRY_DELETED:${entry.entryId}`);
    } else if (edcCanonicalJson(after) !== edcCanonicalJson(entry)) {
      violations.push(`DICTIONARY_ENTRY_OVERWRITE:${entry.entryId}`);
    }
  }

  const patchNewMap = entriesById(patch.newEntries);
  if (patchNewMap.size !== patch.newEntries.length) violations.push('PATCH_NEW_ENTRY_DUPLICATE');
  for (const entry of patch.newEntries) {
    if (typeof entry?.entryId !== 'string' || entry.entryId.trim() === '') {
      violations.push('PATCH_NEW_ENTRY_INVALID');
      continue;
    }
    if (beforeMap.has(entry.entryId)) {
      violations.push(`DICTIONARY_ENTRY_OVERWRITE:${entry.entryId}`);
      continue;
    }
    const after = afterMap.get(entry.entryId);
    if (after === undefined) {
      violations.push(`NEW_ENTRY_MISSING:${entry.entryId}`);
    } else if (edcCanonicalJson(after) !== edcCanonicalJson(entry)) {
      violations.push(`NEW_ENTRY_MUTATED:${entry.entryId}`);
    }
  }
  // after 里出现未声明的新条目同样视为越界改写字典。
  for (const entry of afterEntries) {
    if (!beforeMap.has(entry.entryId) && !patchNewMap.has(entry.entryId)) {
      violations.push(`DICTIONARY_UNEXPECTED_ENTRY:${entry.entryId}`);
    }
  }

  const changedFields: string[] = [];
  const changedSet = new Set<string>();
  for (const field of patch.changedFields) {
    if (typeof field !== 'string' || field.trim() === '') {
      violations.push('CHANGED_FIELD_INVALID');
      continue;
    }
    if (changedSet.has(field)) {
      violations.push(`CHANGED_FIELD_DUPLICATE:${field}`);
      continue;
    }
    changedSet.add(field);
    changedFields.push(field);
  }
  for (const field of Object.keys(patch.rebind ?? {})) {
    if (!changedSet.has(field)) violations.push(`REBIND_SCOPE_VIOLATION:${field}`);
  }
  for (const field of changedFields) {
    if (!(field in beforeBindings) || !(field in afterBindings)) {
      violations.push(`FIELD_BINDING_MISSING:${field}`);
      continue;
    }
    const target = patch.rebind?.[field];
    if (typeof target !== 'string' || target.trim() === '') {
      violations.push(`REBIND_TARGET_MISSING:${field}`);
      continue;
    }
    if (!patchNewMap.has(target)) {
      violations.push(`REBIND_NOT_NEW_ENTRY:${field}`);
    }
    if (target === beforeBindings[field]) {
      violations.push(`REBIND_NO_CHANGE:${field}`);
    }
    if (afterBindings[field] !== target) {
      violations.push(`REBIND_BINDING_MISMATCH:${field}`);
    }
    if (target !== beforeBindings[field]) {
      if (!afterMap.has(target)) violations.push(`REBIND_TARGET_UNKNOWN:${field}`);
    }
  }

  const untouchedFields = Object.keys(beforeBindings).filter((field) => !changedSet.has(field));
  for (const field of untouchedFields) {
    if (!(field in afterBindings)) {
      violations.push(`FIELD_BINDING_REMOVED:${field}`);
    } else if (afterBindings[field] !== beforeBindings[field]) {
      violations.push(`UNTOUCHED_FIELD_REBOUND:${field}`);
    }
  }
  for (const field of Object.keys(afterBindings)) {
    if (!(field in beforeBindings)) violations.push(`UNEXPECTED_FIELD_BINDING:${field}`);
  }

  const untouchedRefBefore = refCounts(untouchedFields, beforeBindings);
  const untouchedRefAfter = refCounts(untouchedFields, afterBindings);
  const untouchedDigestBefore = bindingDigest(untouchedFields, beforeBindings);
  const untouchedDigestAfter = bindingDigest(untouchedFields, afterBindings);
  if (untouchedDigestBefore !== untouchedDigestAfter) violations.push('UNTOUCHED_BINDING_DIGEST_CHANGED');
  if (edcCanonicalJson(untouchedRefBefore) !== edcCanonicalJson(untouchedRefAfter)) {
    violations.push('UNTOUCHED_REFCOUNT_CHANGED');
  }

  const dictionaryDigestBefore = digestEntries(beforeEntries);
  const oldEntriesAfter = afterEntries.filter((entry) => beforeMap.has(entry.entryId));
  const dictionaryDigestAfterOldEntries = digestEntries(oldEntriesAfter);
  if (dictionaryDigestBefore !== dictionaryDigestAfterOldEntries) {
    violations.push('DICTIONARY_OLD_ENTRIES_DIGEST_CHANGED');
  }

  const bindingChanged = changedFields.some((field) => beforeBindings[field] !== afterBindings[field]);
  const uniqueViolations = [...new Set(violations)];
  return {
    ok: uniqueViolations.length === 0,
    changedFields,
    untouchedFields,
    bindingChanged,
    violations: uniqueViolations,
    dictionaryDigestBefore,
    dictionaryDigestAfterOldEntries,
    untouchedBindingDigestBefore: untouchedDigestBefore,
    untouchedBindingDigestAfter: untouchedDigestAfter,
    untouchedRefCountsBefore: untouchedRefBefore,
    untouchedRefCountsAfter: untouchedRefAfter,
  };
}

// ── 3. ALS sheet 语义校验 ──────────────────────────────────────────────────────────────

export interface AlsGridCell {
  visitId: string;
  formId: string;
  present: boolean;
}

export interface AlsSheetField {
  fieldId: string;
  visitId: string;
  formId: string;
  dictionaryEntryId?: string | null;
  /** DraftFieldActive：草稿字段是否启用。 */
  draftFieldActive: boolean;
  /** IsLog：是否日志标识字段。 */
  isLog: boolean;
  /** 字段限制（小数位/范围/长度等只读约束）。 */
  restrictions: readonly string[];
}

export interface AlsSheet {
  sheetId: string;
  mode: 'draft' | 'full';
  declaredMode?: 'draft' | 'full';
  logicMode?: 'draft' | 'full';
  draftClaimsFull?: boolean;
  cells: readonly AlsGridCell[];
  fields: readonly AlsSheetField[];
}

export interface AlsFieldExpectation {
  fieldId: string;
  restrictions: readonly string[];
  draftFieldActive?: boolean;
  isLog?: boolean;
  dictionaryEntryId?: string | null;
}

/** 独立 ALS 对账期望：访视×表单完整网格与逐字段限制/状态。 */
export interface AlsGridExpectation {
  visits: readonly string[];
  forms: readonly string[];
  fields?: readonly AlsFieldExpectation[];
}

export interface AlsSemanticDifference {
  code: string;
  fieldId?: string;
  expected?: unknown;
  actual?: unknown;
}

export interface AlsSheetSemanticsResult {
  ok: boolean;
  violations: readonly string[];
  differences: readonly AlsSemanticDifference[];
  grid: {
    expectedCells: number;
    actualCells: number;
    missing: readonly string[];
    extra: readonly string[];
  };
  fieldCount: number;
  draftClaimsFull: boolean;
}

const sortedStrings = (values: readonly string[]): string[] => [...values].sort();

/** 按 sheet 语义验收：完整网格、限制、DraftFieldActive、IsLog、字典引用与草稿不冒充 full。 */
export function validateAlsSheetSemantics(input: {
  sheet: AlsSheet;
  gridExpectation: AlsGridExpectation;
  dictionary: AlsDictionary;
}): AlsSheetSemanticsResult {
  const sheet = input?.sheet;
  const expectation = input?.gridExpectation;
  const dictionary = input?.dictionary;
  if (!sheet || typeof sheet !== 'object') fail('EDC_ALS_INVALID', 'sheet');
  if (!expectation || !Array.isArray(expectation.visits) || !Array.isArray(expectation.forms)) {
    fail('EDC_ALS_INVALID', 'gridExpectation');
  }
  if (!dictionary || !Array.isArray(dictionary.entries)) fail('EDC_ALS_INVALID', 'dictionary');

  const violations: string[] = [];
  const differences: AlsSemanticDifference[] = [];

  // 草稿不能冒充 full：显式标记或 draft 状态却声明 full/logicMode=full 都拒绝。
  const draftClaimsFull = sheet.draftClaimsFull === true
    || (sheet.mode === 'draft' && (sheet.declaredMode === 'full' || sheet.logicMode === 'full'));
  if (draftClaimsFull) {
    violations.push('DRAFT_CLAIMS_FULL');
    differences.push({
      code: 'DRAFT_CLAIMS_FULL',
      expected: sheet.mode,
      actual: sheet.declaredMode ?? sheet.logicMode ?? (sheet.draftClaimsFull === true ? 'full' : 'draft'),
    });
  }

  const cells = Array.isArray(sheet.cells) ? sheet.cells : [];
  const presentCells = new Set<string>();
  for (const cell of cells) {
    if (cell.present === true) presentCells.add(`${cell.visitId}/${cell.formId}`);
  }
  const expectedPairs = new Set<string>();
  for (const visitId of expectation.visits) {
    for (const formId of expectation.forms) expectedPairs.add(`${visitId}/${formId}`);
  }
  const missing: string[] = [];
  for (const pair of expectedPairs) {
    if (!presentCells.has(pair)) {
      missing.push(pair);
      violations.push(`GRID_INCOMPLETE:${pair}`);
      differences.push({ code: 'GRID_INCOMPLETE', expected: pair, actual: null });
    }
  }
  const extra: string[] = [];
  for (const pair of presentCells) {
    if (!expectedPairs.has(pair)) {
      extra.push(pair);
      violations.push(`GRID_UNEXPECTED:${pair}`);
      differences.push({ code: 'GRID_UNEXPECTED', expected: null, actual: pair });
    }
  }
  if (presentCells.size === 0) {
    violations.push('GRID_EMPTY');
    differences.push({ code: 'GRID_EMPTY', expected: expectedPairs.size, actual: 0 });
  }

  const fields = Array.isArray(sheet.fields) ? sheet.fields : [];
  if (fields.length === 0) {
    violations.push('SHELL_FIELDS_MISSING');
    differences.push({ code: 'SHELL_FIELDS_MISSING', expected: 'fields', actual: 0 });
  }
  const dictionaryIds = new Set(dictionary.entries.map((entry) => entry.entryId));
  const fieldMap = new Map<string, AlsSheetField>();
  for (const field of fields) {
    if (typeof field?.fieldId !== 'string' || field.fieldId.trim() === '') {
      violations.push('FIELD_ID_MISSING');
      differences.push({ code: 'FIELD_ID_MISSING', actual: field?.fieldId });
      continue;
    }
    if (fieldMap.has(field.fieldId)) {
      violations.push(`FIELD_DUPLICATE:${field.fieldId}`);
      differences.push({ code: 'FIELD_DUPLICATE', fieldId: field.fieldId });
      continue;
    }
    fieldMap.set(field.fieldId, field);
    if (typeof field.draftFieldActive !== 'boolean') {
      violations.push(`DRAFT_FIELD_ACTIVE_MISSING:${field.fieldId}`);
      differences.push({ code: 'DRAFT_FIELD_ACTIVE_MISSING', fieldId: field.fieldId, actual: field.draftFieldActive });
    }
    if (typeof field.isLog !== 'boolean') {
      violations.push(`LOG_FLAG_MISSING:${field.fieldId}`);
      differences.push({ code: 'LOG_FLAG_MISSING', fieldId: field.fieldId, actual: field.isLog });
    }
    if (!Array.isArray(field.restrictions)) {
      violations.push(`RESTRICTION_MISSING:${field.fieldId}`);
      differences.push({ code: 'RESTRICTION_MISSING', fieldId: field.fieldId, actual: field.restrictions });
    }
    if (field.dictionaryEntryId !== undefined && field.dictionaryEntryId !== null
      && !dictionaryIds.has(field.dictionaryEntryId)) {
      violations.push(`DICTIONARY_BINDING_UNKNOWN:${field.fieldId}`);
      differences.push({
        code: 'DICTIONARY_BINDING_UNKNOWN',
        fieldId: field.fieldId,
        expected: [...dictionaryIds],
        actual: field.dictionaryEntryId,
      });
    }
  }

  const expectedFields = expectation.fields;
  if (Array.isArray(expectedFields)) {
    const expectedIds = new Set<string>();
    for (const expected of expectedFields) {
      expectedIds.add(expected.fieldId);
      const actual = fieldMap.get(expected.fieldId);
      if (actual === undefined) {
        violations.push(`FIELD_MISSING:${expected.fieldId}`);
        differences.push({ code: 'FIELD_MISSING', fieldId: expected.fieldId, expected: expected.restrictions });
        continue;
      }
      // 字段限制：丢失或与独立 ALS 不一致都拒绝，并给出差异。
      if (Array.isArray(actual.restrictions) && Array.isArray(expected.restrictions)) {
        const actualValues = sortedStrings(actual.restrictions);
        const expectedValues = sortedStrings(expected.restrictions);
        if (edcCanonicalJson(actualValues) !== edcCanonicalJson(expectedValues)) {
          const lost = expectedValues.filter((item) => !actualValues.includes(item));
          const code = lost.length > 0 ? `RESTRICTION_LOST:${expected.fieldId}` : `RESTRICTION_MISMATCH:${expected.fieldId}`;
          violations.push(code);
          differences.push({
            code: lost.length > 0 ? 'RESTRICTION_LOST' : 'RESTRICTION_MISMATCH',
            fieldId: expected.fieldId,
            expected: expectedValues,
            actual: actualValues,
          });
        }
      }
      if (expected.draftFieldActive !== undefined && actual.draftFieldActive !== expected.draftFieldActive) {
        const code = expected.draftFieldActive === false && actual.draftFieldActive === true
          ? `FIELD_ACTIVATED:${expected.fieldId}`
          : `DRAFT_FIELD_INACTIVE:${expected.fieldId}`;
        violations.push(code);
        differences.push({
          code: expected.draftFieldActive === false ? 'FIELD_ACTIVATED' : 'DRAFT_FIELD_INACTIVE',
          fieldId: expected.fieldId,
          expected: expected.draftFieldActive,
          actual: actual.draftFieldActive,
        });
      }
      if (expected.isLog !== undefined && actual.isLog !== expected.isLog) {
        violations.push(`LOG_FLAG_MISMATCH:${expected.fieldId}`);
        differences.push({
          code: 'LOG_FLAG_MISMATCH',
          fieldId: expected.fieldId,
          expected: expected.isLog,
          actual: actual.isLog,
        });
      }
      if (expected.dictionaryEntryId !== undefined && actual.dictionaryEntryId !== expected.dictionaryEntryId) {
        violations.push(`DICTIONARY_BINDING_MISMATCH:${expected.fieldId}`);
        differences.push({
          code: 'DICTIONARY_BINDING_MISMATCH',
          fieldId: expected.fieldId,
          expected: expected.dictionaryEntryId,
          actual: actual.dictionaryEntryId,
        });
      }
    }
    for (const fieldId of fieldMap.keys()) {
      if (!expectedIds.has(fieldId)) {
        violations.push(`FIELD_UNEXPECTED:${fieldId}`);
        differences.push({ code: 'FIELD_UNEXPECTED', fieldId });
      }
    }
  }

  const uniqueViolations = [...new Set(violations)];
  return {
    ok: uniqueViolations.length === 0,
    violations: uniqueViolations,
    differences,
    grid: {
      expectedCells: expectedPairs.size,
      actualCells: presentCells.size,
      missing,
      extra,
    },
    fieldCount: fields.length,
    draftClaimsFull,
  };
}
