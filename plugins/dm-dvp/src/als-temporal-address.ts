/** A01-02 r10-S2：ALS 变量级地址解析（主控决议键法，§9 纯函数、零 IO）。
 *
 *  键=(CheckOID, VariableName) 不变；地址段规则：Event 空=真实未指定（≠UN，不合并 All）→ Form.Item；
 *  有 Event → Event.Form.Item；源 RecordNo 单元格须正整数（不接纳 R 前缀编码词形），带记录号时
 *  第四段为编码词形 R+正整数 → Event.Form.Item.RN；空事件带记录号 → UNSPECIFIED.Form.Item.RN。
 *  （R 前缀编码使带记录地址可作规则谓词操作数：数字段 `.2` 会被 firewhen 词法断词拒，`.R2` 可过。）
 *  Form/Item 缺失、段值非合法标识符、真实事件撞保留字 UNSPECIFIED
 *  （忽略大小写）、同键异记录/异址、GetValueType 非 StandardValue、Scope/LogicalRecordPosition 非空
 *  一律 fail-closed（unresolved/结构 issues，仅相关时间变量按需拒绝，不靠词面猜语义）。
 *  CheckActions 只索引 OpenQuery 动作：动作地址用同一套段规则独立解析（目标与记录号按真实动作核，
 *  不按变量猜）。reason 只带码与坐标，不带逻辑/原文。 */
import { norm, normKey } from './als-temporal-expression.js';

export type AlsAddressResolution =
  | { status: 'ok'; address: string; event: string; recordNo?: number }
  | { status: 'unresolved'; reason: string };

export interface AlsVariableAddressIndex {
  lookup(checkOid: string, variable: string): AlsAddressResolution;
  issues: string[];
}

export interface AlsOpenQueryAction { sourceRow: number; event: string; address: AlsAddressResolution }

export interface AlsOpenQueryActionIndex {
  byCheck: Map<string, AlsOpenQueryAction[]>;
  issues: string[];
}

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_EVENT = 'unspecified';

const isPositiveInteger = (value: string): boolean => /^[1-9][0-9]*$/.test(value);

function headerIndexOf(row: readonly unknown[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < row.length; i++) {
    const key = normKey(row[i]);
    if (key !== '' && !map.has(key)) map.set(key, i);
  }
  return map;
}

/** 段规则统一解析（CheckVariables 与 CheckActions 行共用）：Form/Item 必填且须合法标识符；Event 可空
 *  （空=未指定）、非空须合法标识符且不得为保留字；RecordNo 可空、非空须正整数（源单元格仍为数字，
 *  不接纳 R 前缀编码词形），地址第四段按编码词形 R+正整数落笔。 */
export function resolveAlsAddressSegments(
  event: string, form: string, item: string, recordNo: string,
): AlsAddressResolution {
  if (form === '' || item === '') return { status: 'unresolved', reason: 'FORM_ITEM_MISSING' };
  for (const [name, value] of [['event', event], ['form', form], ['item', item]] as const) {
    if (value !== '' && !IDENTIFIER_PATTERN.test(value)) {
      return { status: 'unresolved', reason: `IDENTIFIER_INVALID:${name}=${value}` };
    }
  }
  if (event !== '' && normKey(event) === RESERVED_EVENT) {
    return { status: 'unresolved', reason: `RESERVED_EVENT:${event}` };
  }
  let rn: number | undefined;
  if (recordNo !== '') {
    if (!isPositiveInteger(recordNo)) return { status: 'unresolved', reason: `RECORDNO_INVALID:${recordNo}` };
    rn = Number(recordNo);
    if (!Number.isSafeInteger(rn)) return { status: 'unresolved', reason: `RECORDNO_INVALID:${recordNo}` };
  }
  const head = event === '' ? (rn === undefined ? `${form}.${item}` : `UNSPECIFIED.${form}.${item}`) : `${event}.${form}.${item}`;
  return { status: 'ok', address: rn === undefined ? head : `${head}.R${rn}`, event, ...(rn !== undefined ? { recordNo: rn } : {}) };
}

function columnIndexes(header: Map<string, number>, names: readonly string[]): number[] {
  return names.map((name) => header.get(name) ?? -1);
}

const cell = (row: readonly unknown[], index: number): string => (index < 0 ? '' : norm(row[index]));

/** CheckVariables → (CheckOID,VariableName) 查找表：逐行解析地址并记录未核原因（语义列仅相关时间
 *  变量按 lookup 拒）；同键二次出现地址/记录/原因不一致即结构 issue（同键异记录拒）。 */
export function buildAlsVariableAddressIndex(variables: readonly (readonly unknown[])[]): AlsVariableAddressIndex {
  const issues: string[] = [];
  const emptyLookup: AlsAddressResolution = { status: 'unresolved', reason: 'VARIABLES_EMPTY' };
  const emptyIndex: AlsVariableAddressIndex = { lookup: () => emptyLookup, issues };
  if (variables.length === 0) { issues.push('VARIABLES_EMPTY'); return emptyIndex; }
  const header = headerIndexOf(variables[0] ?? []);
  // 产品QA 口径：仅 6 必需列名缺失才全局拦；其余已知列存在才校验（严禁按列数切片假定缺列）。
  const required = ['checkoid', 'variablename', 'eventoid', 'formoid', 'itemgroupoid', 'itemoid'];
  const missing = required.filter((name) => !header.has(name));
  if (missing.length > 0) {
    issues.push(`VARIABLES_COLUMN_MISSING:${missing.join(',')}`);
    return { lookup: () => ({ status: 'unresolved', reason: `VARIABLES_COLUMN_MISSING:${missing.join(',')}` }), issues };
  }
  const colOf = (name: string): number => header.get(name) ?? -1;
  const oidCol = colOf('checkoid');
  const variableCol = colOf('variablename');
  const eventCol = colOf('eventoid');
  const formCol = colOf('formoid');
  const itemCol = colOf('itemoid');
  const recordNoCol = colOf('recordno');
  const valueTypeCol = colOf('getvaluetype');
  const scopeCol = colOf('scope');
  const lrpCol = colOf('logicalrecordposition');
  const table = new Map<string, { resolution: AlsAddressResolution; sourceRow: number; fingerprint: string }>();
  for (let i = 1; i < variables.length; i++) {
    const row = variables[i] ?? [];
    const sourceRow = i + 1;
    if (row.every((value) => norm(value) === '')) continue;
    const checkOid = cell(row, oidCol);
    const variable = cell(row, variableCol);
    if (checkOid === '' || variable === '') { issues.push(`KEY_INCOMPLETE:row=${sourceRow}`); continue; }
    const base = resolveAlsAddressSegments(cell(row, eventCol), cell(row, formCol), cell(row, itemCol), cell(row, recordNoCol));
    let resolution: AlsAddressResolution = base;
    // 语义列仅在列真实存在时校验（缺可选列不拦；15 列语义严格保留）。
    if (resolution.status === 'ok' && valueTypeCol >= 0 && cell(row, valueTypeCol) !== 'StandardValue') {
      resolution = { status: 'unresolved', reason: `VALUE_TYPE_UNVERIFIED:${cell(row, valueTypeCol)}` };
    }
    if (resolution.status === 'ok' && scopeCol >= 0 && cell(row, scopeCol) !== '') {
      resolution = { status: 'unresolved', reason: `SCOPE_UNVERIFIED:${cell(row, scopeCol)}` };
    }
    if (resolution.status === 'ok' && lrpCol >= 0 && cell(row, lrpCol) !== '') {
      resolution = { status: 'unresolved', reason: `LRP_UNVERIFIED:${cell(row, lrpCol)}` };
    }
    const key = `${normKey(checkOid)}|${normKey(variable)}`;
    const fingerprint = resolution.status === 'ok' ? `ok:${normKey(resolution.address)}` : `bad:${resolution.reason}`;
    const known = table.get(key);
    if (known === undefined) { table.set(key, { resolution, sourceRow, fingerprint }); continue; }
    if (known.fingerprint !== fingerprint) {
      issues.push(`DUPLICATE_VARIABLE_ADDRESS:${key} rows=${known.sourceRow},${sourceRow}`);
    }
  }
  return {
    lookup: (checkOid, variable) => {
      const known = table.get(`${normKey(checkOid)}|${normKey(variable)}`);
      if (known === undefined) return { status: 'unresolved', reason: `VAR_MAP_MISSING:${norm(variable)}@${norm(checkOid)}` };
      return known.resolution;
    },
    issues,
  };
}

/** CheckActions → CheckOID→OpenQuery 动作列表索引：动作地址独立解析（不按变量猜）；ActionType 非
 *  OpenQuery 不入索引；Scope/LogicalRecordPosition 非空属未证语义，仅对该动作地址记未核。 */
export function buildAlsOpenQueryActionIndex(actions: readonly (readonly unknown[])[]): AlsOpenQueryActionIndex {
  const issues: string[] = [];
  if (actions.length === 0) { issues.push('ACTIONS_EMPTY'); return { byCheck: new Map(), issues }; }
  const header = headerIndexOf(actions[0] ?? []);
  // 产品QA：仅连接必需两列（checkoid/actiontype）缺失才全局拦；地址/语义列缺位不全局拦，
  // 由 resolveAlsAddressSegments 得 FORM_ITEM_MISSING，attachAction 在相关时间检查逐行未核。
  const missing = ['checkoid', 'actiontype'].filter((name) => !header.has(name));
  if (missing.length > 0) {
    issues.push(`ACTIONS_COLUMN_MISSING:${missing.join(',')}`);
    return { byCheck: new Map(), issues };
  }
  const colOf = (name: string): number => header.get(name) ?? -1;
  const oidCol = colOf('checkoid');
  const eventCol = colOf('eventoid');
  const formCol = colOf('formoid');
  const itemCol = colOf('itemoid');
  const recordNoCol = colOf('recordno');
  const typeCol = colOf('actiontype');
  const scopeCol = colOf('scope');
  const lrpCol = colOf('logicalrecordposition');
  const byCheck = new Map<string, AlsOpenQueryAction[]>();
  for (let i = 1; i < actions.length; i++) {
    const row = actions[i] ?? [];
    const sourceRow = i + 1;
    if (row.every((value) => norm(value) === '')) continue;
    if (normKey(cell(row, typeCol)) !== 'openquery') continue;
    const checkOid = cell(row, oidCol);
    if (checkOid === '') { issues.push(`ACTION_KEY_INCOMPLETE:row=${sourceRow}`); continue; }
    let address: AlsAddressResolution = resolveAlsAddressSegments(cell(row, eventCol), cell(row, formCol), cell(row, itemCol), cell(row, recordNoCol));
    if (address.status === 'ok' && cell(row, scopeCol) !== '') address = { status: 'unresolved', reason: `SCOPE_UNVERIFIED:${cell(row, scopeCol)}` };
    if (address.status === 'ok' && cell(row, lrpCol) !== '') address = { status: 'unresolved', reason: `LRP_UNVERIFIED:${cell(row, lrpCol)}` };
    const list = byCheck.get(normKey(checkOid));
    const entry: AlsOpenQueryAction = { sourceRow, event: cell(row, eventCol), address };
    if (list === undefined) byCheck.set(normKey(checkOid), [entry]);
    else list.push(entry);
  }
  return { byCheck, issues };
}
