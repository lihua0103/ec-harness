/** 设计 JSON（已校验）→ Rave BuildSpec：
 *  - 文件夹按 Ordinal 排序后进入 spec.folders，矩阵访视列取排序后的文件夹 OID；
 *    lenient 下表单引用的未定义文件夹也补进矩阵访视列，保证 folderOids 不丢；
 *  - 表单/字段/码表映射到 BuildSpec 结构，码表引用解析成统一 key（name 优先，缺省用 oid），未定义引用原样保留；
 *  - BuildSpec 未建模的 Rave 列（Ordinal、表单 IsLog、码表 OID、游离字段）放进 designMeta 随 spec 传递。 */
import type { AlsDictionary, AlsField } from '../../model/als-design.js';
import type { DictionarySpec, FieldSpec, FormSpec, MatrixSpec } from '../../model/build-spec.js';
import { emptyDraftMeta } from '../../model/build-spec.js';
import type { DesignExtraField, DesignFieldMeta, DraftBuildSpec, ValidatedDesign } from './types.js';

export function dictionaryKey(dictionary: AlsDictionary): string {
  return dictionary.name?.trim() || dictionary.oid;
}

export function findDictionary(dictionaries: readonly AlsDictionary[], ref: string): AlsDictionary | undefined {
  const target = ref.trim();
  if (!target) return undefined;
  return dictionaries.find((dictionary) => dictionary.oid === target)
    ?? dictionaries.find((dictionary) => (dictionary.name?.trim() ?? '') === target);
}

function sortFolders(folders: ValidatedDesign['folders']): ValidatedDesign['folders'] {
  return folders
    .map((folder, index) => ({ folder, index }))
    .sort((left, right) => {
      const leftOrdinal = left.folder.ordinal;
      const rightOrdinal = right.folder.ordinal;
      if (leftOrdinal === null && rightOrdinal === null) return left.index - right.index;
      if (leftOrdinal === null) return 1;
      if (rightOrdinal === null) return -1;
      if (leftOrdinal !== rightOrdinal) return leftOrdinal - rightOrdinal;
      return left.index - right.index;
    })
    .map((entry) => entry.folder);
}

function toFieldSpec(field: AlsField, dictionaries: readonly AlsDictionary[]): FieldSpec {
  const dictionary = field.dictionary ? findDictionary(dictionaries, field.dictionary) : undefined;
  const unit = field.unitDictionary ? findDictionary(dictionaries, field.unitDictionary) : undefined;
  const dictionaryValue = dictionary ? dictionaryKey(dictionary) : field.dictionary ?? undefined;
  const unitValue = unit ? dictionaryKey(unit) : field.unitDictionary ?? undefined;
  return {
    oid: field.oid,
    variableOid: field.variable ?? '',
    preText: field.label ?? '',
    sasLabel: field.sasLabel ?? '',
    headerText: '',
    helpText: '',
    controlType: field.controlType ?? '',
    dataFormat: field.dataFormat ?? '',
    ...(dictionaryValue ? { dictionary: dictionaryValue } : {}),
    ...(unitValue ? { unit: unitValue } : {}),
    ...(field.required !== null ? { required: field.required } : {}),
    fieldActive: field.active === null ? '' : field.active ? 'TRUE' : 'FALSE',
    isLog: '',
  };
}

function buildMatrix(folders: ValidatedDesign['folders'], design: ValidatedDesign): MatrixSpec {
  const definedOids = folders.map((folder) => folder.oid);
  const definedSet = new Set(definedOids);
  const extraVisits: string[] = [];
  for (const form of design.forms) {
    for (const folderOid of form.folderOids) {
      if (!definedSet.has(folderOid) && !extraVisits.includes(folderOid)) extraVisits.push(folderOid);
    }
  }
  const visits = [...definedOids, ...extraVisits];
  const header = ['Matrix: All_CRF', ...visits];
  const rows = design.forms.map((form) => {
    const assigned = new Set(form.folderOids);
    return [form.oid, ...visits.map((visit) => (assigned.has(visit) ? 'X' : ''))];
  });
  return {
    oid: 'ALL_CRF',
    name: 'All_CRF',
    formOids: design.forms.map((form) => form.oid),
    grid: { header, rows },
  };
}

export function designToBuildSpec(design: ValidatedDesign): DraftBuildSpec {
  const folders = sortFolders(design.folders);
  const formOidSet = new Set(design.forms.map((form) => form.oid));
  const fieldsByForm = new Map<string, AlsField[]>();
  const orphanFields: AlsField[] = [];
  for (const field of design.fields) {
    if (!formOidSet.has(field.formOid)) {
      orphanFields.push(field);
      continue;
    }
    const list = fieldsByForm.get(field.formOid) ?? [];
    list.push(field);
    fieldsByForm.set(field.formOid, list);
  }
  const fieldMeta: DesignFieldMeta[] = [];
  const forms: FormSpec[] = design.forms.map((form) => ({
    oid: form.oid,
    name: form.name?.trim() || form.oid,
    active: form.active ?? true,
    fields: (fieldsByForm.get(form.oid) ?? []).map((field) => {
      fieldMeta.push({ formOid: form.oid, oid: field.oid, ordinal: field.ordinal });
      return toFieldSpec(field, design.dictionaries);
    }),
  }));
  const extraFields: DesignExtraField[] = orphanFields.map((field) => {
    fieldMeta.push({ formOid: field.formOid, oid: field.oid, ordinal: field.ordinal });
    return { formOid: field.formOid, field: toFieldSpec(field, design.dictionaries), ordinal: field.ordinal };
  });
  const dictionaries: DictionarySpec[] = design.dictionaries.map((dictionary) => ({
    name: dictionaryKey(dictionary),
    entries: dictionary.entries.map((entry, index) => ({
      codedData: entry.codedValue ?? '',
      ordinal: index + 1,
      userDataString: entry.userValue ?? '',
      specify: false,
    })),
  }));
  const draftMeta = emptyDraftMeta(design.draftVersion, design.date);
  draftMeta.formVisitCounts = Object.fromEntries(
    design.forms.map((form) => [form.oid, new Set(form.folderOids).size]),
  );
  return {
    project: design.project,
    draftName: design.draftName,
    logicMode: 'draft',
    edcFamily: design.edcFamily,
    forms,
    folders: folders.map((folder) => ({ oid: folder.oid, name: folder.name ?? '' })),
    matrices: [buildMatrix(folders, design)],
    dictionaries,
    draftMeta,
    designMeta: {
      folders: folders.map((folder) => ({ oid: folder.oid, ordinal: folder.ordinal })),
      forms: design.forms.map((form) => ({ oid: form.oid, ordinal: form.ordinal, isLog: form.isLog })),
      fields: fieldMeta,
      dictionaries: design.dictionaries.map((dictionary) => ({ name: dictionaryKey(dictionary), oid: dictionary.oid })),
      ...(extraFields.length ? { extraFields } : {}),
    },
  };
}
