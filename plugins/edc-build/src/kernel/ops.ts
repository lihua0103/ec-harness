/** 裁决 Op 应用器：把 RowRuling.ops 施加到已编译表单/规格上；全部为纯变换。
 *  set_cells 键在此再做一道白名单校验（normalizeRulings 已校验过，双保险）：未知键 fail-closed，
 *  oid/variableOid 键受新建 OID ≤8 硬约束（绕过即 OID_TOO_LONG）。 */
import { assertNewOid, type BuildSpec, type DictionarySpec, type FieldSpec, type FormSpec } from '../model/build-spec.js';
import { EdcBuildError } from '../errors.js';
import type { RowRuling, SetCellsOp, ReplaceTextOp } from '../model/rulings.js';

const FORM_KEYS = new Set(['name', 'active']);
/** set_cells 允许写入的字段级键；oid/variableOid 是标识符类，必须过 assertNewOid。 */
const FIELD_KEYS = new Set(['oid', 'variableOid', 'preText', 'sasLabel', 'headerText', 'helpText', 'controlType', 'dataFormat', 'dictionary', 'unit', 'helpNote', 'required']);
const TEXT_SCOPES = ['preText', 'sasLabel', 'headerText', 'helpText'] as const;
type TextScope = (typeof TEXT_SCOPES)[number];

function applySetCells(form: FormSpec, op: SetCellsOp): FormSpec {
  const next: FormSpec = { ...form, fields: form.fields.map((field) => ({ ...field })) };
  const yesNo = (value: string) => ['yes', 'true', '1'].includes(value.trim().toLowerCase());
  for (const [key, value] of Object.entries(op.cells)) {
    if (FORM_KEYS.has(key)) {
      if (key === 'name') next.name = value;
      // active/required 与 parse 同口径：yes/true/1。
      if (key === 'active') next.active = yesNo(value);
      continue;
    }
    if (!FIELD_KEYS.has(key)) throw new EdcBuildError('SET_CELLS_KEY_INVALID', `set_cells 键不在白名单：${key}`);
    if (key === 'oid' || key === 'variableOid') assertNewOid(value, `set_cells.${key}`);
    const typed = key === 'required' ? yesNo(value) : value;
    next.fields = next.fields.map((field) => ({ ...field, [key]: typed }));
  }
  return next;
}

function applyReplaceText(form: FormSpec, op: ReplaceTextOp): FormSpec {
  const scopes: readonly TextScope[] = op.scope === undefined || op.scope === 'all' ? TEXT_SCOPES : [op.scope];
  const replace = (value: string): string => (value ? value.split(op.find).join(op.replaceWith) : value);
  return {
    ...form,
    fields: form.fields.map((field) => {
      const next: FieldSpec = { ...field };
      for (const scope of scopes) next[scope] = replace(next[scope]);
      return next;
    }),
  };
}

function applyRenameDict(spec: BuildSpec, from: string, to: string): BuildSpec {
  return {
    ...spec,
    dictionaries: spec.dictionaries.map((dictionary) => (dictionary.name === from ? { ...dictionary, name: to } : dictionary)),
    forms: spec.forms.map((form) => ({
      ...form,
      fields: form.fields.map((field) => (field.dictionary === from ? { ...field, dictionary: to } : field)),
    })),
  };
}

function upsertDictionary(dictionaries: DictionarySpec[], dictionary: DictionarySpec, replace: boolean): DictionarySpec[] {
  const index = dictionaries.findIndex((entry) => entry.name === dictionary.name);
  if (index < 0) return [...dictionaries, dictionary];
  if (!replace) return dictionaries;
  const next = [...dictionaries];
  next[index] = dictionary;
  return next;
}

/** 应用单条裁决的 ops；drop_rows 不在此处理（compile 在建表前消费）。 */
export function applyRulingOps(spec: BuildSpec, formOid: string, ruling: RowRuling): { spec: BuildSpec; form: FormSpec } {
  let working: BuildSpec = { ...spec, notes: [...(spec.notes ?? [])] };
  const notes = working.notes!;
  let form: FormSpec | undefined = working.forms.find((entry) => entry.oid === formOid);
  if (!form) throw new Error(`applyRulingOps: 表单 ${formOid} 不存在`);
  for (const op of ruling.ops) {
    switch (op.op) {
      case 'set_cells':
        form = applySetCells(form, op);
        break;
      case 'replace_text':
        form = applyReplaceText(form, op);
        break;
      case 'append_field':
        form = { ...form, fields: [...form.fields, { ...op.field }] };
        break;
      case 'drop_fields': {
        const matched = form.fields.filter((field) => op.variableOids.includes(field.variableOid)).length;
        if (matched === 0) {
          notes.push(`drop_fields: 0 个字段匹配（variableOids=${op.variableOids.join(',')}），行 ${ruling.row} 未删任何字段`);
        }
        form = { ...form, fields: form.fields.filter((field) => !op.variableOids.includes(field.variableOid)) };
        break;
      }
      case 'replace_dict':
        working = { ...working, dictionaries: upsertDictionary(working.dictionaries, { ...op.dictionary, entries: op.dictionary.entries.map((entry) => ({ ...entry })) }, true) };
        break;
      case 'add_dict':
        working = { ...working, dictionaries: upsertDictionary(working.dictionaries, { ...op.dictionary, entries: op.dictionary.entries.map((entry) => ({ ...entry })) }, false) };
        break;
      case 'rename_dict':
        working = applyRenameDict(working, op.from, op.to);
        break;
      case 'drop_rows':
        break;
    }
  }
  working = { ...working, forms: working.forms.map((entry) => (entry.oid === formOid ? form! : entry)) };
  return { spec: working, form: form! };
}

/** 收集全部 drop_rows 行号（编译前剔除）。 */
export function droppedRows(rulings: readonly RowRuling[]): Set<number> {
  const rows = new Set<number>();
  for (const ruling of rulings) {
    for (const op of ruling.ops) {
      if (op.op === 'drop_rows') for (const row of op.rows) rows.add(row);
    }
  }
  return rows;
}
