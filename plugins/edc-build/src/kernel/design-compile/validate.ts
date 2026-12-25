/** 设计 JSON 输入校验：
 *  - strict（designToSpreadsheetML）：任何命名/引用/格式问题都抛 DESIGN_ 前缀错误；
 *  - lenient（normalizeAlsWorkbook）：命名、dataFormat、未定义引用等只记 warnings、不丢对象，
 *    只有 OID 为空的对象与 formOid 为空的字段才丢弃。 */
import { EdcBuildError } from '../../errors.js';
import type { AlsDictionary, AlsDictionaryEntry, AlsField, AlsFolder, AlsForm } from '../../model/als-design.js';
import { draftNameOf } from '../conventions.js';
import type { ValidatedDesign } from './types.js';

export type ValidationMode = 'strict' | 'lenient';

const IDENTIFIER_OID = /^[A-Z0-9_]+$/;
// 2026-12-19 依据 9 个真实人工 ALS：表单 OID 普遍为「域代码+序号数字」（PR4、LB10、VS2 等），
// 原 ^[A-Z]{2,6}$ 会误拒人工件；放宽为全大写字母开头、其后大写字母/数字、总长不超过 8。
const FORM_OID = /^[A-Z][A-Z0-9]{0,7}$/;
const DRAFT_TOKEN = /^[A-Za-z0-9._-]+$/;
const MAX_OID_LENGTH = 8;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 适配器可透传、真实导出中出现过的格式写法的日期时间 token（Rave 与 xlsx 导出两种占位写法）。 */
const DATE_TIME_TOKENS = new Set([
  'yyyyu', 'yyyy', 'MMMu', 'MMM', 'MMu', 'MM', 'ddu', 'dd',
  'HHu', 'HH', 'mmu', 'mm', 'nnu', 'nn', 'ssu', 'ss',
]);
const DATA_FORMAT_NAMES = new Set(['date', 'datetime', 'time', 'integer', 'float', 'double', 'text', 'string', 'numeric']);

export function isValidIdentifierOid(value: string): boolean {
  return value.length > 0 && value.length <= MAX_OID_LENGTH && IDENTIFIER_OID.test(value);
}

export function isValidFormOid(value: string): boolean {
  return value.length > 0 && value.length <= MAX_OID_LENGTH && FORM_OID.test(value);
}

/** dataFormat 白名单：$n（文本宽度）、数字宽度/精度（1、5.2、12.5）、语义名（date/datetime/integer/float 等）、
 *  以及仅由日期时间 token 与分隔符组成的模式（dd MMM yyyy、HH:nn、{yyyy}-{MM}-{dd} 等）。 */
export function isSupportedDataFormat(raw: string): boolean {
  const value = raw.trim();
  if (!value) return false;
  if (/^\$\d+$/.test(value)) return true;
  if (/^\d+(?:\.\d+)?$/.test(value)) return true;
  if (DATA_FORMAT_NAMES.has(value.toLowerCase())) return true;
  const tokens = value.replace(/[{}]/g, '').split(/[\s\-/:.,]+/).filter(Boolean);
  return tokens.length > 0 && tokens.every((token) => DATE_TIME_TOKENS.has(token));
}

function fail(code: string, message: string): never {
  throw new EdcBuildError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail('DESIGN_INPUT_INVALID', `${path} 必须是对象`);
  return value;
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail('DESIGN_INPUT_INVALID', `${path} 必须是数组`);
  return value;
}

function textField(value: unknown, path: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('DESIGN_INPUT_INVALID', `${path} 必须是字符串或 null`);
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function nameField(value: unknown, path: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') fail('DESIGN_INPUT_INVALID', `${path} 必须是字符串`);
  return value.trim();
}

function booleanField(value: unknown, path: string): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean') fail('DESIGN_INPUT_INVALID', `${path} 必须是布尔值或 null`);
  return value;
}

function ordinalField(value: unknown, path: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('DESIGN_INPUT_INVALID', `${path} 必须是数字或 null`);
  return value;
}

function oidField(value: unknown, kind: string, path: string, form = false): string {
  if (typeof value !== 'string') fail('DESIGN_INPUT_INVALID', `${path} 必须是字符串`);
  const oid = value.trim();
  if (!oid) fail('DESIGN_OID_EMPTY', `${kind} ${path} OID 为空`);
  if (oid.length > MAX_OID_LENGTH) fail('DESIGN_OID_TOO_LONG', `${kind} ${path} OID「${oid}」超过 ${MAX_OID_LENGTH} 字符`);
  if (form && !FORM_OID.test(oid)) {
    fail('DESIGN_OID_INVALID', `${kind} ${path} 表单 OID「${oid}」须符合 ^[A-Z][A-Z0-9]{0,7}$（大写字母开头，其后大写字母或数字，≤8 字符）`);
  }
  if (!IDENTIFIER_OID.test(oid)) fail('DESIGN_OID_INVALID', `${kind} ${path} OID「${oid}」须为全大写字母数字下划线`);
  return oid;
}

function todayIso(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

function isValidDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function validateMeta(input: Record<string, unknown>): { project: string; draftVersion: string; date: string; draftName: string } {
  if (input.edcFamily !== 'rave') {
    fail('DESIGN_EDC_FAMILY_UNSUPPORTED', `edcFamily 仅支持 rave，收到「${String(input.edcFamily)}」`);
  }
  if (typeof input.project !== 'string' || !input.project.trim()) fail('DESIGN_PROJECT_INVALID', 'project 必填');
  const project = input.project.trim();
  if (!DRAFT_TOKEN.test(project)) fail('DESIGN_PROJECT_INVALID', `project「${project}」含白名单 [A-Za-z0-9._-] 之外的字符`);

  let draftVersion = '0.1';
  if (input.draftVersion !== undefined && input.draftVersion !== null) {
    if (typeof input.draftVersion !== 'string') fail('DESIGN_DRAFT_VERSION_INVALID', 'draftVersion 必须是字符串');
    const trimmed = input.draftVersion.trim();
    if (trimmed) draftVersion = trimmed;
  }
  if (!DRAFT_TOKEN.test(draftVersion)) {
    fail('DESIGN_DRAFT_VERSION_INVALID', `draftVersion「${draftVersion}」含白名单 [A-Za-z0-9._-] 之外的字符`);
  }

  let date = todayIso();
  if (input.date !== undefined && input.date !== null) {
    if (typeof input.date !== 'string') fail('DESIGN_DATE_INVALID', 'date 必须是 yyyy-mm-dd 字符串');
    const trimmed = input.date.trim();
    if (trimmed) date = trimmed;
  }
  if (!isValidDate(date)) fail('DESIGN_DATE_INVALID', `date 必须是合法的 yyyy-mm-dd，收到「${date}」`);
  const draftName = draftNameOf(project, draftVersion, date);
  if (!draftName) fail('DESIGN_DATE_INVALID', `无法生成草稿名：project=${project} draftVersion=${draftVersion} date=${date}`);
  return { project, draftVersion, date, draftName };
}

// ---------- strict ----------

function strictFolders(raw: unknown[]): { folders: AlsFolder[]; oids: Set<string> } {
  const folders: AlsFolder[] = [];
  const oids = new Set<string>();
  raw.forEach((value, index) => {
    const path = `folders[${index}]`;
    const record = requireObject(value, path);
    const oid = oidField(record.oid, '文件夹', `${path}.oid`);
    if (oids.has(oid)) fail('DESIGN_OID_DUPLICATE', `文件夹 ${path}.oid 重复：「${oid}」`);
    oids.add(oid);
    folders.push({
      oid,
      name: nameField(record.name, `${path}.name`),
      ordinal: ordinalField(record.ordinal, `${path}.ordinal`),
      eventType: textField(record.eventType, `${path}.eventType`),
    });
  });
  return { folders, oids };
}

function strictForms(raw: unknown[], folderOids: ReadonlySet<string>): { forms: AlsForm[]; oids: Set<string> } {
  const forms: AlsForm[] = [];
  const oids = new Set<string>();
  raw.forEach((value, index) => {
    const path = `forms[${index}]`;
    const record = requireObject(value, path);
    const oid = oidField(record.oid, '表单', `${path}.oid`, true);
    if (oids.has(oid)) fail('DESIGN_OID_DUPLICATE', `表单 ${path}.oid 重复：「${oid}」`);
    oids.add(oid);
    const folderListRaw = requireArray(record.folderOids, `${path}.folderOids`);
    const formFolders: string[] = [];
    folderListRaw.forEach((entry, folderIndex) => {
      if (typeof entry !== 'string') fail('DESIGN_INPUT_INVALID', `${path}.folderOids[${folderIndex}] 必须是字符串`);
      const folderOid = entry.trim();
      if (!folderOid || !folderOids.has(folderOid)) {
        fail('DESIGN_FOLDER_REF_MISSING', `表单 ${oid} 的 folderOids 引用了未定义文件夹「${folderOid || entry}」`);
      }
      if (!formFolders.includes(folderOid)) formFolders.push(folderOid);
    });
    forms.push({
      oid,
      name: nameField(record.name, `${path}.name`) || oid,
      folderOids: formFolders,
      active: booleanField(record.active, `${path}.active`),
      isLog: booleanField(record.isLog, `${path}.isLog`),
      ordinal: ordinalField(record.ordinal, `${path}.ordinal`),
    });
  });
  return { forms, oids };
}

function strictDictionaries(raw: unknown[]): { dictionaries: AlsDictionary[]; refs: Set<string> } {
  const dictionaries: AlsDictionary[] = [];
  const oids = new Set<string>();
  const refs = new Set<string>();
  raw.forEach((value, index) => {
    const path = `dictionaries[${index}]`;
    const record = requireObject(value, path);
    const oid = oidField(record.oid, '码表', `${path}.oid`);
    if (oids.has(oid)) fail('DESIGN_OID_DUPLICATE', `码表 ${path}.oid 重复：「${oid}」`);
    oids.add(oid);
    refs.add(oid);
    const name = textField(record.name, `${path}.name`);
    if (name) refs.add(name);
    const entriesRaw = requireArray(record.entries, `${path}.entries`);
    const codedValues = new Set<string>();
    const entries: AlsDictionaryEntry[] = [];
    entriesRaw.forEach((entryValue, entryIndex) => {
      const entryPath = `${path}.entries[${entryIndex}]`;
      const entry = requireObject(entryValue, entryPath);
      if (typeof entry.codedValue !== 'string') {
        fail('DESIGN_DICTIONARY_ENTRY_INVALID', `码表 ${oid} 的 ${entryPath}.codedValue 必填且为字符串`);
      }
      const codedValue = entry.codedValue.trim();
      if (!codedValue) fail('DESIGN_DICTIONARY_ENTRY_INVALID', `码表 ${oid} 的 ${entryPath}.codedValue 为空`);
      if (codedValues.has(codedValue)) {
        fail('DESIGN_DICTIONARY_ENTRY_INVALID', `码表 ${oid} 的 ${entryPath}.codedValue 重复：「${codedValue}」`);
      }
      codedValues.add(codedValue);
      entries.push({ codedValue, userValue: textField(entry.userValue, `${entryPath}.userValue`) });
    });
    dictionaries.push({ oid, name, entries });
  });
  return { dictionaries, refs };
}

function strictDictionaryRef(value: unknown, fieldName: string, formOid: string, fieldOid: string, refs: ReadonlySet<string>): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('DESIGN_INPUT_INVALID', `字段 ${formOid}.${fieldOid} 的 ${fieldName} 必须是字符串或 null`);
  const ref = value.trim();
  if (!ref) return null;
  if (!refs.has(ref)) {
    fail('DESIGN_DICTIONARY_REF_MISSING', `字段 ${formOid}.${fieldOid} 的 ${fieldName} 引用了未定义码表「${ref}」`);
  }
  return ref;
}

function strictFields(
  raw: unknown[],
  formOids: ReadonlySet<string>,
  dictionaryRefs: ReadonlySet<string>,
  warnings: string[],
): AlsField[] {
  const fields: AlsField[] = [];
  const keys = new Set<string>();
  raw.forEach((value, index) => {
    const path = `fields[${index}]`;
    const record = requireObject(value, path);
    if (typeof record.formOid !== 'string') fail('DESIGN_INPUT_INVALID', `${path}.formOid 必须是字符串`);
    const formOid = record.formOid.trim();
    if (!formOid || !formOids.has(formOid)) {
      fail('DESIGN_FORM_REF_MISSING', `字段 ${path} 的 formOid 引用了未定义表单「${formOid || record.formOid}」`);
    }
    const oid = oidField(record.oid, '字段', `${path}.oid`);
    const key = `${formOid}\u0000${oid}`;
    if (keys.has(key)) fail('DESIGN_OID_DUPLICATE', `表单 ${formOid} 内字段 OID 重复：「${oid}」（${path}.oid）`);
    keys.add(key);
    if (typeof record.dataFormat !== 'string') {
      fail('DESIGN_DATA_FORMAT_INVALID', `字段 ${formOid}.${oid} 的 dataFormat 必填且为字符串`);
    }
    const dataFormat = record.dataFormat.trim();
    if (!dataFormat) fail('DESIGN_DATA_FORMAT_INVALID', `字段 ${formOid}.${oid} 的 dataFormat 为空`);
    if (!isSupportedDataFormat(dataFormat)) {
      fail('DESIGN_DATA_FORMAT_INVALID', `字段 ${formOid}.${oid} 的 dataFormat「${dataFormat}」不在支持白名单内`);
    }
    const label = textField(record.label, `${path}.label`);
    if (!label) warnings.push(`字段 ${formOid}.${oid} (${path}) label 为空`);
    fields.push({
      formOid,
      oid,
      ordinal: ordinalField(record.ordinal, `${path}.ordinal`),
      label,
      dataFormat,
      controlType: textField(record.controlType, `${path}.controlType`),
      required: booleanField(record.required, `${path}.required`),
      active: booleanField(record.active, `${path}.active`),
      dictionary: strictDictionaryRef(record.dictionary, 'dictionary', formOid, oid, dictionaryRefs),
      unitDictionary: strictDictionaryRef(record.unitDictionary, 'unitDictionary', formOid, oid, dictionaryRefs),
      variable: textField(record.variable, `${path}.variable`),
      sasLabel: textField(record.sasLabel, `${path}.sasLabel`),
    });
  });
  return fields;
}

function validateStrict(input: Record<string, unknown>): ValidatedDesign {
  const meta = validateMeta(input);
  const foldersRaw = requireArray(input.folders, 'folders');
  const formsRaw = requireArray(input.forms, 'forms');
  const dictionariesRaw = requireArray(input.dictionaries, 'dictionaries');
  const fieldsRaw = requireArray(input.fields, 'fields');
  const { folders, oids: folderOids } = strictFolders(foldersRaw);
  const { forms, oids: formOids } = strictForms(formsRaw, folderOids);
  const { dictionaries, refs: dictionaryRefs } = strictDictionaries(dictionariesRaw);
  const warnings: string[] = [];
  const fields = strictFields(fieldsRaw, formOids, dictionaryRefs, warnings);
  return { ...meta, edcFamily: 'rave', folders, forms, fields, dictionaries, warnings };
}

// ---------- lenient ----------

interface WarningBucket { count: number; samples: string[]; }

class BucketMap {
  private readonly buckets = new Map<string, WarningBucket>();
  add(category: string, sample: string): void {
    const bucket = this.buckets.get(category) ?? { count: 0, samples: [] };
    bucket.count += 1;
    if (bucket.samples.length < 5) bucket.samples.push(sample);
    this.buckets.set(category, bucket);
  }
  emit(warnings: string[]): void {
    for (const category of LENIENT_ORDER) {
      const bucket = this.buckets.get(category);
      if (!bucket) continue;
      warnings.push(LENIENT_MESSAGES[category]!(bucket.count, bucket.samples));
    }
  }
}

const LENIENT_ORDER = [
  'folder.oidEmpty', 'folder.oid', 'folder.duplicate',
  'form.oidEmpty', 'form.oid', 'form.duplicate', 'form.folderRef',
  'dictionary.oidEmpty', 'dictionary.oid', 'dictionary.duplicate', 'dictionary.entries',
  'field.formOidEmpty', 'field.oidEmpty', 'field.formRef', 'field.oid', 'field.duplicate',
  'field.dataFormat', 'field.dictRef', 'field.unitRef',
] as const;

const LENIENT_MESSAGES: Record<(typeof LENIENT_ORDER)[number], (count: number, samples: string[]) => string> = {
  'folder.oidEmpty': (count) => `folder OID 为空，已丢弃: ${count}`,
  'folder.oid': (count, samples) => `folder OID 命名不合规: ${count}（${samples.join(', ')}）`,
  'folder.duplicate': (count, samples) => `folder OID 重复: ${count}（${samples.join(', ')}）`,
  'form.oidEmpty': (count) => `form OID 为空，已丢弃: ${count}`,
  'form.oid': (count, samples) => `form OID 命名不合规: ${count}（${samples.join(', ')}）`,
  'form.duplicate': (count, samples) => `form OID 重复: ${count}（${samples.join(', ')}）`,
  'form.folderRef': (count, samples) => `form folderOids 引用未定义文件夹: ${count}（${samples.join(', ')}）`,
  'dictionary.oidEmpty': (count) => `dictionary OID 为空，已丢弃: ${count}`,
  'dictionary.oid': (count, samples) => `dictionary OID 命名不合规: ${count}（${samples.join(', ')}）`,
  'dictionary.duplicate': (count, samples) => `dictionary OID 重复: ${count}（${samples.join(', ')}）`,
  'dictionary.entries': (count, samples) => `dictionary 条目 codedValue 为空或重复: ${count}（${samples.join(', ')}）`,
  'field.formOidEmpty': (count) => `field formOid 为空，已丢弃: ${count}`,
  'field.oidEmpty': (count) => `field OID 为空，已丢弃: ${count}`,
  'field.formRef': (count, samples) => `field formOid 引用未定义表单: ${count}（${samples.join(', ')}）`,
  'field.oid': (count, samples) => `field OID 命名不合规: ${count}（${samples.join(', ')}）`,
  'field.duplicate': (count, samples) => `field OID 在同一表单内重复: ${count}（${samples.join(', ')}）`,
  'field.dataFormat': (count, samples) => `field dataFormat 为空或不在白名单: ${count}（${samples.join(', ')}）`,
  'field.dictRef': (count, samples) => `field dictionary 引用未定义码表: ${count}（${samples.join(', ')}）`,
  'field.unitRef': (count, samples) => `field unitDictionary 引用未定义码表: ${count}（${samples.join(', ')}）`,
};

function lenientFolders(raw: unknown[], buckets: BucketMap): { folders: AlsFolder[]; oids: Set<string> } {
  const folders: AlsFolder[] = [];
  const oids = new Set<string>();
  raw.forEach((value, index) => {
    const path = `folders[${index}]`;
    const record = requireObject(value, path);
    if (typeof record.oid !== 'string') fail('DESIGN_INPUT_INVALID', `${path}.oid 必须是字符串`);
    const oid = record.oid.trim();
    if (!oid) {
      buckets.add('folder.oidEmpty', path);
      return;
    }
    if (!isValidIdentifierOid(oid)) buckets.add('folder.oid', oid);
    if (oids.has(oid)) buckets.add('folder.duplicate', oid);
    oids.add(oid);
    folders.push({
      oid,
      name: nameField(record.name, `${path}.name`),
      ordinal: ordinalField(record.ordinal, `${path}.ordinal`),
      eventType: textField(record.eventType, `${path}.eventType`),
    });
  });
  return { folders, oids };
}

function lenientDictionaries(raw: unknown[], buckets: BucketMap): { dictionaries: AlsDictionary[]; refs: Set<string> } {
  const dictionaries: AlsDictionary[] = [];
  const oids = new Set<string>();
  const refs = new Set<string>();
  raw.forEach((value, index) => {
    const path = `dictionaries[${index}]`;
    const record = requireObject(value, path);
    if (typeof record.oid !== 'string') fail('DESIGN_INPUT_INVALID', `${path}.oid 必须是字符串`);
    const oid = record.oid.trim();
    if (!oid) {
      buckets.add('dictionary.oidEmpty', path);
      return;
    }
    if (!isValidIdentifierOid(oid)) buckets.add('dictionary.oid', oid);
    if (oids.has(oid)) buckets.add('dictionary.duplicate', oid);
    oids.add(oid);
    refs.add(oid);
    const name = textField(record.name, `${path}.name`);
    if (name) refs.add(name);
    const entriesRaw = requireArray(record.entries, `${path}.entries`);
    const codedValues = new Set<string>();
    const entries: AlsDictionaryEntry[] = [];
    entriesRaw.forEach((entryValue, entryIndex) => {
      const entryPath = `${path}.entries[${entryIndex}]`;
      const entry = requireObject(entryValue, entryPath);
      let codedValue: string | null = null;
      if (entry.codedValue !== undefined && entry.codedValue !== null) {
        if (typeof entry.codedValue !== 'string') fail('DESIGN_INPUT_INVALID', `${entryPath}.codedValue 必须是字符串或 null`);
        codedValue = entry.codedValue.trim() || null;
      }
      if (!codedValue) {
        buckets.add('dictionary.entries', `${oid}:(empty)`);
      } else if (codedValues.has(codedValue)) {
        buckets.add('dictionary.entries', `${oid}:${codedValue}`);
      } else {
        codedValues.add(codedValue);
      }
      entries.push({ codedValue, userValue: textField(entry.userValue, `${entryPath}.userValue`) });
    });
    dictionaries.push({ oid, name, entries });
  });
  return { dictionaries, refs };
}

function lenientForms(raw: unknown[], folderOids: ReadonlySet<string>, buckets: BucketMap): { forms: AlsForm[]; oids: Set<string> } {
  const forms: AlsForm[] = [];
  const oids = new Set<string>();
  raw.forEach((value, index) => {
    const path = `forms[${index}]`;
    const record = requireObject(value, path);
    if (typeof record.oid !== 'string') fail('DESIGN_INPUT_INVALID', `${path}.oid 必须是字符串`);
    const oid = record.oid.trim();
    if (!oid) {
      buckets.add('form.oidEmpty', path);
      return;
    }
    if (!isValidFormOid(oid)) buckets.add('form.oid', oid);
    if (oids.has(oid)) buckets.add('form.duplicate', oid);
    oids.add(oid);
    const folderListRaw = requireArray(record.folderOids, `${path}.folderOids`);
    const formFolders: string[] = [];
    folderListRaw.forEach((entry, folderIndex) => {
      if (typeof entry !== 'string') fail('DESIGN_INPUT_INVALID', `${path}.folderOids[${folderIndex}] 必须是字符串`);
      const folderOid = entry.trim();
      if (!folderOid) return;
      if (!folderOids.has(folderOid)) buckets.add('form.folderRef', `${oid}->${folderOid}`);
      if (!formFolders.includes(folderOid)) formFolders.push(folderOid);
    });
    forms.push({
      oid,
      name: nameField(record.name, `${path}.name`) || oid,
      folderOids: formFolders,
      active: booleanField(record.active, `${path}.active`),
      isLog: booleanField(record.isLog, `${path}.isLog`),
      ordinal: ordinalField(record.ordinal, `${path}.ordinal`),
    });
  });
  return { forms, oids };
}

function lenientDictionaryRef(
  value: unknown,
  fieldName: string,
  formOid: string,
  fieldOid: string,
  refs: ReadonlySet<string>,
  buckets: BucketMap,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('DESIGN_INPUT_INVALID', `字段 ${formOid}.${fieldOid} 的 ${fieldName} 必须是字符串或 null`);
  const ref = value.trim();
  if (!ref) return null;
  if (!refs.has(ref)) buckets.add(fieldName === 'dictionary' ? 'field.dictRef' : 'field.unitRef', `${formOid}.${fieldOid}->${ref}`);
  return ref;
}

function lenientFields(
  raw: unknown[],
  formOids: ReadonlySet<string>,
  dictionaryRefs: ReadonlySet<string>,
  buckets: BucketMap,
  warnings: string[],
): AlsField[] {
  const fields: AlsField[] = [];
  const keys = new Set<string>();
  raw.forEach((value, index) => {
    const path = `fields[${index}]`;
    const record = requireObject(value, path);
    if (typeof record.formOid !== 'string') fail('DESIGN_INPUT_INVALID', `${path}.formOid 必须是字符串`);
    const formOid = record.formOid.trim();
    if (!formOid) {
      buckets.add('field.formOidEmpty', path);
      return;
    }
    if (typeof record.oid !== 'string') fail('DESIGN_INPUT_INVALID', `${path}.oid 必须是字符串`);
    const oid = record.oid.trim();
    if (!oid) {
      buckets.add('field.oidEmpty', path);
      return;
    }
    if (!formOids.has(formOid)) buckets.add('field.formRef', `${formOid}.${oid}`);
    if (!isValidIdentifierOid(oid)) buckets.add('field.oid', `${formOid}.${oid}`);
    const key = `${formOid}\u0000${oid}`;
    if (keys.has(key)) buckets.add('field.duplicate', `${formOid}.${oid}`);
    keys.add(key);
    let dataFormat: string | null = null;
    if (record.dataFormat !== undefined && record.dataFormat !== null) {
      if (typeof record.dataFormat !== 'string') fail('DESIGN_INPUT_INVALID', `${path}.dataFormat 必须是字符串或 null`);
      dataFormat = record.dataFormat.trim() || null;
    }
    if (!dataFormat || !isSupportedDataFormat(dataFormat)) buckets.add('field.dataFormat', `${formOid}.${oid}=${dataFormat || '(empty)'}`);
    const label = textField(record.label, `${path}.label`);
    if (!label) warnings.push(`字段 ${formOid}.${oid} (${path}) label 为空`);
    fields.push({
      formOid,
      oid,
      ordinal: ordinalField(record.ordinal, `${path}.ordinal`),
      label,
      dataFormat,
      controlType: textField(record.controlType, `${path}.controlType`),
      required: booleanField(record.required, `${path}.required`),
      active: booleanField(record.active, `${path}.active`),
      dictionary: lenientDictionaryRef(record.dictionary, 'dictionary', formOid, oid, dictionaryRefs, buckets),
      unitDictionary: lenientDictionaryRef(record.unitDictionary, 'unitDictionary', formOid, oid, dictionaryRefs, buckets),
      variable: textField(record.variable, `${path}.variable`),
      sasLabel: textField(record.sasLabel, `${path}.sasLabel`),
    });
  });
  return fields;
}

function validateLenient(input: Record<string, unknown>): ValidatedDesign {
  const meta = validateMeta(input);
  const foldersRaw = requireArray(input.folders, 'folders');
  const formsRaw = requireArray(input.forms, 'forms');
  const dictionariesRaw = requireArray(input.dictionaries, 'dictionaries');
  const fieldsRaw = requireArray(input.fields, 'fields');
  const buckets = new BucketMap();
  const warnings: string[] = [];
  const { folders, oids: folderOids } = lenientFolders(foldersRaw, buckets);
  const { dictionaries, refs: dictionaryRefs } = lenientDictionaries(dictionariesRaw, buckets);
  const { forms, oids: formOids } = lenientForms(formsRaw, folderOids, buckets);
  const fields = lenientFields(fieldsRaw, formOids, dictionaryRefs, buckets, warnings);
  buckets.emit(warnings);
  return { ...meta, edcFamily: 'rave', folders, forms, fields, dictionaries, warnings };
}

export function validateDesign(input: unknown, mode: ValidationMode = 'strict'): ValidatedDesign {
  if (!isRecord(input)) fail('DESIGN_INPUT_INVALID', '设计输入必须是 JSON 对象');
  return mode === 'lenient' ? validateLenient(input) : validateStrict(input);
}
