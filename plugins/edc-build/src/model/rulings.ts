/** 行级裁决类型：一条矩阵行如何编译（kind）＋编译后施加在表单/规格上的操作（ops）。
 *  每型只定义本插件用得到的字段；结构非法（未知 kind/op、缺关键键、payload 形状不对）一律 fail-closed。 */
import type { DictionarySpec, FieldSpec } from './build-spec.js';
import { assertNewOid } from './build-spec.js';
import { EdcBuildError } from '../errors.js';

export type RulingKind = 'M' | 'C' | 'X' | 'N';
/** M=按 OID 整表迁移；C=按 src 跨 OID 同义迁移；X=同义但参考库无同名表（仍需 src）；N=无参考新建空表。 */
export const RULING_KINDS: readonly RulingKind[] = ['M', 'C', 'X', 'N'];

/** 把字段级/表单级单元格值落到位：键是 FormSpec 属性（name/active）时作用于表单，
 *  其余按 FieldSpec 属性名作用于该表单全部字段；oid/variableOid 类键受新建 OID 硬约束。 */
export interface SetCellsOp { op: 'set_cells'; cells: Record<string, string> }
/** 在指定文案范围（缺省 all=preText/sasLabel/headerText/helpText）内做字面替换。 */
export interface ReplaceTextOp { op: 'replace_text'; find: string; replaceWith: string; scope?: 'preText' | 'sasLabel' | 'headerText' | 'helpText' | 'all' }
/** 追加一个新字段（compile 侧仍受新建 OID ≤8 硬约束）。 */
export interface AppendFieldOp { op: 'append_field'; field: FieldSpec }
/** 按 VariableOID 剔除字段。 */
export interface DropFieldsOp { op: 'drop_fields'; variableOids: string[] }
/** 以同名码表整体替换（不存在则视同 add）。 */
export interface ReplaceDictOp { op: 'replace_dict'; dictionary: DictionarySpec }
/** 追加码表；同名已存在时保持原表不变（幂等）。 */
export interface AddDictOp { op: 'add_dict'; dictionary: DictionarySpec }
/** 重命名码表，并同步改写引用它的字段的 dictionary。 */
export interface RenameDictOp { op: 'rename_dict'; from: string; to: string }
/** 在编译前剔除指定矩阵行（按行号），行号不匹配的行照常编译。 */
export interface DropRowsOp { op: 'drop_rows'; rows: number[] }

export type Op = SetCellsOp | ReplaceTextOp | AppendFieldOp | DropFieldsOp | ReplaceDictOp | AddDictOp | RenameDictOp | DropRowsOp;
export type OpType = Op['op'];

export interface RowRuling {
  /** 对应 parseMatrix 所得 MatrixRow.row（工作簿行号）。 */
  row: number;
  /** 该行编译出的表单 OID（kind=C/X/N 时是新建 OID，kind=M 时必须等于参考表 OID）。 */
  oid: string;
  kind: RulingKind;
  /** kind=C/X 必填：参考 ALS 中的来源表单 OID。 */
  src?: string;
  ops: Op[];
}

const OP_TYPES: readonly OpType[] = ['set_cells', 'replace_text', 'append_field', 'drop_fields', 'replace_dict', 'add_dict', 'rename_dict', 'drop_rows'];
/** set_cells 允许写入的键：表单级 name/active＋字段级属性；oid/variableOid 受 assertNewOid 约束。 */
const SET_CELLS_FORM_KEYS: readonly string[] = ['name', 'active'];
const SET_CELLS_FIELD_KEYS: readonly string[] = ['oid', 'variableOid', 'preText', 'sasLabel', 'headerText', 'helpText', 'controlType', 'dataFormat', 'dictionary', 'unit', 'helpNote', 'required'];
const REPLACE_TEXT_SCOPES: readonly string[] = ['preText', 'sasLabel', 'headerText', 'helpText', 'all'];

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function requireString(entry: Record<string, unknown>, key: string, row: number): string {
  const value = entry[key];
  if (!isString(value) || !value.trim()) throw new EdcBuildError('RULING_OP_PAYLOAD_INVALID', `行 ${row} 的 ${entry['op'] as string} 操作缺合法 ${key}`);
  return value;
}

/** 归一化外部传入的裁决 JSON：形状不合法直接抛 RULINGS_INVALID/RULING_* 码，不做静默修复。
 *  op payload 逐型校验：set_cells 键走白名单（oid/variableOid 过 assertNewOid），未知键 fail-closed；
 *  同一行号多条裁决 fail-closed（RULING_DUPLICATE_ROW）——只应用第一条等于静默丢弃其余。 */
export function normalizeRulings(value: unknown): RowRuling[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new EdcBuildError('RULINGS_INVALID', '裁决必须是数组');
  const seenRows = new Set<number>();
  return value.map((entry): RowRuling => {
    if (!entry || typeof entry !== 'object') throw new EdcBuildError('RULINGS_INVALID', '裁决条目必须是对象');
    const raw = entry as Record<string, unknown>;
    const row = raw.row;
    if (typeof row !== 'number' || !Number.isSafeInteger(row) || row < 1) {
      throw new EdcBuildError('RULING_ROW_INVALID', `裁决行号必须是正整数：${String(row)}`);
    }
    if (seenRows.has(row)) throw new EdcBuildError('RULING_DUPLICATE_ROW', `行 ${row} 出现多条裁决（同一行号只允许一条）`);
    seenRows.add(row);
    if (typeof raw.oid !== 'string' || !raw.oid.trim()) throw new EdcBuildError('RULING_OID_INVALID', `行 ${row} 裁决缺 OID`);
    if (!RULING_KINDS.includes(raw.kind as RulingKind)) {
      throw new EdcBuildError('RULING_KIND_INVALID', `行 ${row} 裁决 kind 非法：${String(raw.kind)}`);
    }
    if ((raw.kind === 'C' || raw.kind === 'X') && (typeof raw.src !== 'string' || !raw.src.trim())) {
      throw new EdcBuildError('RULING_SRC_REQUIRED', `行 ${row} kind=${String(raw.kind)} 必须携带 src（参考表 OID）`);
    }
    const ops = raw.ops === undefined ? [] : raw.ops;
    if (!Array.isArray(ops)) throw new EdcBuildError('RULINGS_INVALID', `行 ${row} 的 ops 必须是数组`);
    for (const op of ops) {
      if (!op || typeof op !== 'object') throw new EdcBuildError('RULING_OP_PAYLOAD_INVALID', `行 ${row} 的操作必须是对象`);
      const type = (op as Record<string, unknown>)['op'];
      if (!OP_TYPES.includes(type as OpType)) {
        throw new EdcBuildError('RULING_OP_INVALID', `行 ${row} 出现未知操作类型：${String(type)}`);
      }
      validateOpPayload(op as Record<string, unknown>, row);
    }
    return { row, oid: raw.oid.trim(), kind: raw.kind as RulingKind, src: typeof raw.src === 'string' ? raw.src : undefined, ops: ops as Op[] };
  });
}

function validateOpPayload(op: Record<string, unknown>, row: number): void {
  switch (op['op']) {
    case 'set_cells': {
      const cells = op['cells'];
      if (!cells || typeof cells !== 'object' || Array.isArray(cells)) {
        throw new EdcBuildError('RULING_OP_PAYLOAD_INVALID', `行 ${row} 的 set_cells 缺 cells 对象`);
      }
      for (const [key, value] of Object.entries(cells)) {
        if (!SET_CELLS_FORM_KEYS.includes(key) && !SET_CELLS_FIELD_KEYS.includes(key)) {
          throw new EdcBuildError('SET_CELLS_KEY_INVALID', `行 ${row} 的 set_cells 键不在白名单：${key}`);
        }
        if (!isString(value)) throw new EdcBuildError('RULING_OP_PAYLOAD_INVALID', `行 ${row} 的 set_cells[${key}] 必须是字符串`);
        if (key === 'oid' || key === 'variableOid') assertNewOid(value, `行 ${row} set_cells.${key}`);
      }
      return;
    }
    case 'replace_text': {
      requireString(op, 'find', row);
      requireString(op, 'replaceWith', row);
      const scope = op['scope'];
      if (scope !== undefined && !REPLACE_TEXT_SCOPES.includes(scope as string)) {
        throw new EdcBuildError('RULING_OP_PAYLOAD_INVALID', `行 ${row} 的 replace_text.scope 非法：${String(scope)}`);
      }
      return;
    }
    case 'append_field': {
      const field = op['field'];
      if (!field || typeof field !== 'object' || !isString((field as Record<string, unknown>)['oid']) || !isString((field as Record<string, unknown>)['variableOid'])) {
        throw new EdcBuildError('RULING_OP_PAYLOAD_INVALID', `行 ${row} 的 append_field 缺带 oid/variableOid 的 field 对象`);
      }
      return;
    }
    case 'drop_fields': {
      const variableOids = op['variableOids'];
      if (!Array.isArray(variableOids) || !variableOids.length || !variableOids.every(isString)) {
        throw new EdcBuildError('RULING_OP_PAYLOAD_INVALID', `行 ${row} 的 drop_fields 缺非空 variableOids 字符串数组`);
      }
      return;
    }
    case 'replace_dict':
    case 'add_dict': {
      const dictionary = op['dictionary'];
      const entries = dictionary && typeof dictionary === 'object' ? (dictionary as Record<string, unknown>)['entries'] : undefined;
      if (!dictionary || typeof dictionary !== 'object' || !isString((dictionary as Record<string, unknown>)['name']) || !Array.isArray(entries)) {
        throw new EdcBuildError('RULING_OP_PAYLOAD_INVALID', `行 ${row} 的 ${op['op'] as string} 缺带 name/entries 的 dictionary 对象`);
      }
      return;
    }
    case 'rename_dict': {
      requireString(op, 'from', row);
      requireString(op, 'to', row);
      return;
    }
    case 'drop_rows': {
      const rows = op['rows'];
      if (!Array.isArray(rows) || !rows.length || !rows.every((entry) => typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 1)) {
        throw new EdcBuildError('RULING_OP_PAYLOAD_INVALID', `行 ${row} 的 drop_rows 缺非空正整数 rows 数组`);
      }
      return;
    }
    default:
      throw new EdcBuildError('RULING_OP_INVALID', `行 ${row} 出现未知操作类型：${String(op['op'])}`);
  }
}
