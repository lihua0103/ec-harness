/** A01-02 r9/r10-S2：ALS Checks/CheckVariables 有向日期窗独立抽取 + 实写规则对照（§9 分层）。
 *
 *  r10-S2：deriveAlsDateWindows 增第三可选 actions 矩阵（CheckActions 原始行，含表头）；传入时
 *  时间语义原式经 als-temporal-expression 分类为 temporal?: TemporalSpec（变量级谓词，身份映射交
 *  下游），动作经 als-temporal-address 按 CheckOID 连 OpenQuery 并独立核目标地址与记录号
 *  （actionTarget/actionEvent/actionRow，不按变量猜）；旧两参日窗行为不变（temporal 未核/未知仍
 *  走原 UNRECOGNIZED 路径 fail-closed）。compareAlsDateWindows 原四参后加可选第 5/6 参
 *  parseTemporal/sameTemporal：含 temporal 窗而比较器缺位一律 COMPARATOR_MISSING 不得放行；
 *  targetField 须严格等于动作实际目标，visits 不得擅自扩 All、不得错 UN、未指定事件不得标 UN。
 *
 *  职责边界：本模块不做任何 IO——ALS sheet 发现/加载由 inputs 岗完成后，把含表头行的原始单元格
 *  行数组传入 deriveAlsDateWindows；抽取出的源窗口证据由 inputs 以 dateWindows?: AlsDateWindow[]
 *  随 inputExpectation 注入 write（write.ts 只消费，不改 inputs/coverage/index 类型）。
 *  compareAlsDateWindows 为纯对照：parse/same 由调用方注入（write 传另岗 date-window.js 的
 *  parseDateWindow/sameDateWindow，测试传替身），本模块不 import date-window.js 的运行时符号。
 *
 *  方言口径（r9 DM/QA 实证）：表达式=违反条件，合法窗=闭区间 [min,max]（端点在窗内）；
 *  compareDateTime(A,B)==1 ⇔ A<B、==-1 ⇔ A>B（R4/40/47「检查日期在访视日期前」）；操作数互换+符号
 *  反转为镜像（锚 Var2）；识别显式文法（结构归一），不做字符串同义词表，不硬编码脱敏函数名。
 *  9 条 1/1 恰次日为等值窗（min===max），与 48 条双界窗同构抽取、单独可辨（计数对账归另岗）。
 *  fail-closed：映射缺失/歧义、额外条件、未知语法（含 !=/单字段）、方向边界不符一律带 sourceRow
 *  的未核原因返回，由 write 以 COVERAGE_ALS_WINDOW_BLOCKED 结构化阻断 preview 与正式，不静默降绿。 */
import type { DateWindowSpec } from './date-window.js';
import type { TemporalSpec } from './time-window.js';
import { classifyAlsTemporalExpression } from './als-temporal-expression.js';
import { buildAlsOpenQueryActionIndex, buildAlsVariableAddressIndex } from './als-temporal-address.js';
import { bindTemporalSpec } from './als-temporal-binding.js';

export interface AlsDateWindow {
  /** Checks.OID（写簿侧经 anchorRef→anchor.ref 或规则 id 唯一映射）。 */
  ref: string;
  /** 1 基行号（含表头行计数，与 ALS 单元格行号一致：表头=1，首个数据行=2）。 */
  sourceRow: number;
  /** 解析成功时的有向窗口：start=锚变量身份（EventOID.FormOID.ItemOID），end=对照变量身份。 */
  spec?: DateWindowSpec;
  /** spec 缺失时的未核原因（结构化前缀；与 spec 互斥——有 reason 必无 spec）。 */
  reason?: string;
  /** r10-S2：时间语义变量级谓词（actions 模式下经 als-temporal-expression 分类；与 spec/reason 互斥）。 */
  temporal?: TemporalSpec;
  /** r10-S2：OpenQuery 动作解析出的查询目标地址（Event.Form.Item[.RN]/UNSPECIFIED.Form.Item.RN）。 */
  actionTarget?: string;
  /** r10-S2：动作行原始 EventOID（''=真实未指定，≠UN）。 */
  actionEvent?: string;
  /** r10-S2：动作在 CheckActions 的 1 基行号（含表头行计数）。 */
  actionRow?: number;
}

/** 实写规则候选（write 从四规则页归一后传入；ref=anchorRef 经清单解析出的 ALS ref，缺省回退 id）。 */
export interface AlsWindowWrittenRule {
  id: string;
  ref?: string;
  logic?: string;
  /** r10-S2：规则实际查询目标字段地址，须严格等于对应窗口的 actionTarget。 */
  targetField?: string;
  /** r10-S2：规则访视域（单个 UN；不得扩 All，未指定事件不得标 UN）。 */
  visits?: string;
}

export interface AlsWindowComparison {
  ok: boolean;
  /** 结构化阻断行：UNVERIFIED / MISSING / AMBIGUOUS / MISMATCH 前缀 + ref/row/reason。 */
  blocked: string[];
}

const DIALECT_FUNCS = new Set(['addday', 'comparedatetime']);
const norm = (value: unknown): string => String(value ?? '').trim();
const normKey = (value: unknown): string => norm(value).toLowerCase();
const normRef = (value: unknown): string => norm(value);

/** 表头行 → 规范化列名到列下标的映射（不区分大小写，取首个非空同名列）。 */
function headerIndex(row: readonly unknown[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < row.length; i++) {
    const key = normKey(row[i]);
    if (key !== '' && !map.has(key)) map.set(key, i);
  }
  return map;
}

const columnIndexes = (header: Map<string, number>, names: readonly string[]): number[] =>
  names.map((name) => header.get(name) ?? -1);

/** 按括号深度切分顶层连接符（不做同义词展开：& 与 | 为文法连接符）。 */
function splitTopLevel(text: string, separator: '&' | '|'): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === separator && depth === 0) { parts.push(current); current = ''; } else current += ch;
  }
  parts.push(current);
  return parts;
}

const hasTopLevel = (text: string, separator: '&' | '|'): boolean => splitTopLevel(text, separator).length > 1;

/** 剥掉整体包裹的括号（内部括号须配平才剥，防 (A) | (B) 被误剥）。 */
function unwrapParens(text: string): string {
  let t = text.trim();
  while (t.startsWith('(') && t.endsWith(')')) {
    const inner = t.slice(1, -1);
    let depth = 0;
    let wrapped = true;
    for (const ch of inner) {
      if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth < 0) { wrapped = false; break; } }
    }
    if (!wrapped || depth !== 0) break;
    t = inner.trim();
  }
  return t;
}

const RE_DIRECT = /^([^()]+?)\s*(>|<)\s*addDay\(\s*([^()]+?)\s*,\s*(-?\d+)\s*\)$/i;
const RE_CDT_DIFF_FIRST = /^compareDateTime\(\s*addDay\(\s*([^()]+?)\s*,\s*(-?\d+)\s*\)\s*,\s*([^()]+?)\s*\)\s*==\s*(-?1)\s*$/i;
const RE_CDT_DIFF_SECOND = /^compareDateTime\(\s*([^()]+?)\s*,\s*addDay\(\s*([^()]+?)\s*,\s*(-?\d+)\s*\)\s*\)\s*==\s*(-?1)\s*$/i;

/** 单个析取支的语义边界：anchor=锚变量（窗口减数）、other=对照变量；above=other 越上界、below=越下界。 */
interface DisjunctBound { anchor: string; other: string; side: 'above' | 'below'; n: number }

/** 结构化解析单个析取支；仅认三类显式文法，其余（含 !=、直接字段比较、未知函数）一律 null。 */
function parseDisjunct(text: string): DisjunctBound | null {
  const direct = RE_DIRECT.exec(text);
  if (direct) {
    const [, other, op, anchor, n] = direct;
    return { anchor: anchor.trim(), other: other.trim(), side: op === '>' ? 'above' : 'below', n: Number(n) };
  }
  const diffFirst = RE_CDT_DIFF_FIRST.exec(text);
  if (diffFirst) {
    const [, anchor, n, other, sign] = diffFirst;
    // compareDateTime(A,B)==1 ⇔ A<B：addDay(锚,n)<对照 ⇒ 对照>锚+n（越上界）；==-1 反之。
    return { anchor: anchor.trim(), other: other.trim(), side: sign === '1' ? 'above' : 'below', n: Number(n) };
  }
  const diffSecond = RE_CDT_DIFF_SECOND.exec(text);
  if (diffSecond) {
    const [, other, anchor, n, sign] = diffSecond;
    // 镜像（操作数互换）：compareDateTime(对照,addDay(锚,n))==1 ⇔ 对照<锚+n（越下界）；==-1 反之。
    return { anchor: anchor.trim(), other: other.trim(), side: sign === '1' ? 'below' : 'above', n: Number(n) };
  }
  return null;
}

/** 一元不透明守卫：单参调用且函数名不是方言函数（脱敏名不猜、不硬编码，只认结构）。 */
function opaqueGuardName(text: string): string | null {
  const m = /^([A-Za-z_]\w*)\s*\(\s*([^(),]*?)\s*\)$/.exec(text);
  if (!m) return null;
  const name = m[1].toLowerCase();
  if (DIALECT_FUNCS.has(name)) return null;
  return m[1];
}

type VarLookup =
  | { status: 'ok'; identity: string }
  | { status: 'missing' }
  | { status: 'ambiguous' }
  | { status: 'incomplete' };

/** CheckVariables 行 → (CheckOID,VariableName)→EventOID.FormOID.ItemOID 查找表（防歧义与重复）。 */
function buildVarMap(
  variables: readonly (readonly unknown[])[],
  invalid: (reason: string) => void,
): (checkOid: string, variable: string) => VarLookup {
  if (variables.length === 0) { invalid('VARIABLES_EMPTY'); return () => ({ status: 'missing' }); }
  const header = headerIndex(variables[0]);
  const [checkOidCol, variableCol, eventCol, formCol, itemCol] =
    columnIndexes(header, ['checkoid', 'variablename', 'eventoid', 'formoid', 'itemoid']);
  const missing = ['checkoid', 'variablename', 'eventoid', 'formoid', 'itemoid'].filter((_, i) =>
    [checkOidCol, variableCol, eventCol, formCol, itemCol][i] < 0);
  if (missing.length > 0) {
    invalid(`VARIABLES_COLUMN_MISSING:${missing.join(',')}`);
    return () => ({ status: 'missing' });
  }
  const identityOf = (row: readonly unknown[]): string =>
    `${norm(row[eventCol])}.${norm(row[formCol])}.${norm(row[itemCol])}`;
  const identities = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (let i = 1; i < variables.length; i++) {
    const row = variables[i];
    if (row.every((cell) => norm(cell) === '')) continue;
    const key = `${normKey(row[checkOidCol])}|${normKey(row[variableCol])}`;
    if (key === '|') continue;
    const identity = identityOf(row);
    if (norm(row[eventCol]) === '' || norm(row[formCol]) === '' || norm(row[itemCol]) === '') {
      // 键在但目标不全：记 incomplete（引用时报错），不静默丢弃行。
      if (!identities.has(key)) identities.set(key, '');
      continue;
    }
    const known = identities.get(key);
    if (known === undefined) identities.set(key, identity);
    else if (known !== identity) ambiguous.add(key);
  }
  return (checkOid: string, variable: string): VarLookup => {
    const key = `${normKey(checkOid)}|${normKey(variable)}`;
    if (ambiguous.has(key)) return { status: 'ambiguous' };
    const identity = identities.get(key);
    if (identity === undefined) return { status: 'missing' };
    if (identity === '') return { status: 'incomplete' };
    return { status: 'ok', identity };
  };
}

/** 表达式 → 窗口 spec；不可严格识别时返回未核原因（绝不造 spec）。 */
function parseWindowExpression(
  expression: string,
  lookupVar: (variable: string) => VarLookup,
): { spec?: DateWindowSpec; reason?: string } {
  if (!/\baddDay\s*\(/i.test(expression) && !/\bcompareDateTime\s*\(/i.test(expression)) {
    // 不含日期方言函数：不是日期窗候选（普通校验归另岗计数），不产窗口项。
    return {};
  }
  const conjuncts = splitTopLevel(expression, '&').map((part) => unwrapParens(part)).filter((part) => part !== '');
  let guardCount = 0;
  const windowGroups: string[] = [];
  const extra: string[] = [];
  for (const part of conjuncts) {
    if (hasTopLevel(part, '|')) windowGroups.push(part);
    else if (opaqueGuardName(part) !== null) guardCount++;
    else extra.push(part);
  }
  if (extra.length > 0) return { reason: `EXTRA_CONDITION:${extra.join(' & ')}（守卫 ${guardCount} 个，含义未核不入窗界）` };
  if (windowGroups.length !== 1) return { reason: `WINDOW_GROUP_COUNT:${windowGroups.length}` };
  const disjunctTexts = splitTopLevel(unwrapParens(windowGroups[0]), '|').map((part) => part.trim()).filter((part) => part !== '');
  if (disjunctTexts.length !== 2) return { reason: `DISJUNCT_COUNT:${disjunctTexts.length}` };
  const first = parseDisjunct(disjunctTexts[0]);
  const second = parseDisjunct(disjunctTexts[1]);
  if (!first || !second) {
    return { reason: `UNRECOGNIZED_WINDOW_SYNTAX:${[disjunctTexts[0], disjunctTexts[1]].filter((_, i) => (i === 0 ? !first : !second)).join(' | ')}` };
  }
  const samePair = normKey(first.anchor) === normKey(second.anchor) && normKey(first.other) === normKey(second.other);
  if (!samePair) return { reason: `DISJUNCT_PAIR_CONFLICT:${disjunctTexts.join(' | ')}` };
  if (normKey(first.anchor) === normKey(first.other)) return { reason: `SINGLE_FIELD:${disjunctTexts.join(' | ')}` };
  const above = first.side === 'above' ? first : second;
  const below = first.side === 'below' ? first : second;
  if (above.side !== 'above' || below.side !== 'below') return { reason: `DISJUNCT_DIRECTION_CONFLICT:${disjunctTexts.join(' | ')}` };
  const min = below.n;
  const max = above.n;
  if (min > max) return { reason: `BOUNDS_INVERTED:min=${min},max=${max}` };
  const anchorVar = lookupVar(first.anchor);
  const otherVar = lookupVar(first.other);
  for (const [name, lookup] of [[first.anchor, anchorVar], [first.other, otherVar]] as const) {
    if (lookup.status !== 'ok') {
      const tag = lookup.status.toUpperCase();
      return { reason: `VAR_MAP_${tag}:${name}` };
    }
  }
  // 合法窗=闭区间（违反条件为严格比较）；min===max 即恰次日等值窗（9 条 1/1），同构抽取、单独可辨。
  return {
    spec: {
      start: anchorVar.status === 'ok' ? anchorVar.identity : '',
      end: otherVar.status === 'ok' ? otherVar.identity : '',
      min,
      max,
      minInclusive: true,
      maxInclusive: true,
    },
  };
}

/** r10-RN v2（QA R3/R4）：三参 spec 路径统一变量解析——地址岗 lookup（保 RN、无 RN 时与旧三段身份
 *  逐字相同），unresolved 归约回原 VarLookup 族（missing/ambiguous/incomplete）不静默；
 *  DUPLICATE_VARIABLE_ADDRESS issue 判该键歧义。CheckVariables 结构性缺列（如旧方言簿无
 *  ItemGroupOID 等地址岗必需列）时回退原 buildVarMap 身份，保 R4 既有反例与旧簿兼容，不放宽地址岗。
 *  两参路径保留原 buildVarMap，行为不变。 */
function specLookupViaAddressIndex(
  ref: string,
  index: ReturnType<typeof buildAlsVariableAddressIndex>,
  fallbackLookup: (variable: string) => VarLookup,
): (variable: string) => VarLookup {
  const ambiguousKeys = new Set(index.issues
    .filter((issue) => issue.startsWith('DUPLICATE_VARIABLE_ADDRESS:'))
    .map((issue) => issue.slice('DUPLICATE_VARIABLE_ADDRESS:'.length).split(' ')[0] ?? ''));
  return (variable: string): VarLookup => {
    const resolved = index.lookup(ref, variable);
    if (resolved.status === 'ok') return { status: 'ok', identity: resolved.address };
    if (resolved.reason.startsWith('VARIABLES_COLUMN_MISSING')) return fallbackLookup(variable);
    if (resolved.reason.startsWith('VAR_MAP_MISSING')) return { status: 'missing' };
    if (ambiguousKeys.has(`${normKey(ref)}|${normKey(variable)}`)) return { status: 'ambiguous' };
    return { status: 'incomplete' };
  };
}

/** TemporalSpec 涉及的原始变量名（地址解析与目标端点核对用）。 */
function temporalFieldNames(spec: TemporalSpec): string[] {
  switch (spec.kind) {
    case 'order':
    case 'unequal':
      return [spec.left, spec.right];
    case 'minuteOrder':
    case 'minuteWindow':
      return [...spec.fields];
    case 'clockRange':
      return [spec.field];
  }
}

/** 从 ALS Checks/CheckVariables（及可选 CheckActions）原始行（均含表头行）独立抽取有向日期窗证据。
 *  结构性缺失（表头缺列/重复 OID/映射缺失歧义）产 reason 项而非静默跳过，write 据此阻断；
 *  actions 传入时时间语义原式分类为 temporal、动作目标/记录号独立核对（缺动作/多动作/目标不属
 *  窗端点/动作地址未核一律 reason，不静默、不按变量猜）。 */
export function deriveAlsDateWindows(
  checks: readonly (readonly unknown[])[],
  variables: readonly (readonly unknown[])[],
  actions?: readonly (readonly unknown[])[],
): AlsDateWindow[] {
  const out: AlsDateWindow[] = [];
  const invalid = (reason: string): void => { out.push({ ref: '', sourceRow: 1, reason }); };
  const lookupVar = buildVarMap(variables, invalid);
  // 地址索引惰性构建：仅相关时间变量按 lookup 逐项拒（缺列经 VAR_MAP_UNRESOLVED 传导），不牵连日窗路径。
  let addressIndex: ReturnType<typeof buildAlsVariableAddressIndex> | null = null;
  const ensureAddressIndex = (): ReturnType<typeof buildAlsVariableAddressIndex> =>
    addressIndex ?? (addressIndex = buildAlsVariableAddressIndex(variables));
  const actionIndex = actions === undefined ? null : buildAlsOpenQueryActionIndex(actions);
  // 产品QA：动作矩阵异常不建全局伪行；地址/列缺失只在引用动作的相关检查逐行 reason（attachAction）。
  /** 按 CheckOID 取唯一 OpenQuery 动作并解析目标地址；数量与地址不合规都拒。 */
  const attachAction = (ref: string): { reason?: string; actionTarget?: string; actionEvent?: string; actionRow?: number } => {
    const entries = actionIndex!.byCheck.get(normKey(ref)) ?? [];
    if (entries.length === 0) return { reason: 'ACTION_MISSING:无对应 OpenQuery 动作' };
    if (entries.length > 1) return { reason: `ACTION_AMBIGUOUS:openquery=${entries.length}` };
    const action = entries[0]!;
    if (action.address.status !== 'ok') return { reason: `ACTION_TARGET_UNRESOLVED:${action.address.reason}` };
    return { actionTarget: action.address.address, actionEvent: action.event, actionRow: action.sourceRow };
  };
  if (checks.length === 0) { invalid('CHECKS_EMPTY'); return out; }
  const header = headerIndex(checks[0]);
  const [oidCol, enableCol, preconditionCol] = columnIndexes(header, ['oid', 'enablestatus', 'precondition']);
  const missingColumns = ['oid', 'enablestatus', 'precondition'].filter((_, i) =>
    [oidCol, enableCol, preconditionCol][i] < 0);
  if (missingColumns.length > 0) { invalid(`CHECKS_COLUMN_MISSING:${missingColumns.join(',')}`); return out; }
  const seenOids = new Map<string, number>();
  for (let i = 1; i < checks.length; i++) {
    const row = checks[i];
    const sourceRow = i + 1;
    if (row.every((cell) => norm(cell) === '')) continue;
    const ref = normRef(row[oidCol]);
    const expression = norm(row[preconditionCol]);
    const active = normKey(row[enableCol]) === 'enable';
    if (!active || expression === '') continue;
    if (ref === '') { out.push({ ref: '', sourceRow, reason: 'CHECK_OID_MISSING' }); continue; }
    const known = seenOids.get(normKey(ref));
    if (known !== undefined) {
      out.push({ ref, sourceRow, reason: `DUPLICATE_CHECK_OID:first_row=${known}` });
      continue;
    }
    seenOids.set(normKey(ref), sourceRow);
    const classification = actionIndex === null ? null : classifyAlsTemporalExpression(expression);
    if (classification !== null && classification.status === 'temporal') {
      // r10-RN v2（AC08 出口单一全地址）：谓词变量操作数按 (CheckOID,VariableName) 逐槽解析为实际
      // 完整地址（地址岗统一段规则，保 RN），直接产出地址化 TemporalSpec——不加旁路字段、不改原文法。
      // 槽位缺失/歧义/同地址/分钟两端完整日期+时间对全同逐条未核（沿 VAR_MAP_ 族分原因）；
      // 动作必须属窗端点（.Rn 词形保留不剥），缺动作/歧义/错位逐条拒。
      const index = ensureAddressIndex();
      const bound = bindTemporalSpec(ref, classification.temporal, index.lookup, index.issues);
      if (bound.reason !== undefined || bound.bound === undefined) {
        out.push({ ref, sourceRow, reason: bound.reason ?? 'VAR_MAP_UNRESOLVED' });
        continue;
      }
      const boundSpec = bound.bound;
      const addresses = new Set<string>(temporalFieldNames(boundSpec).map((name) => normKey(name)));
      const action = attachAction(ref);
      if (action.reason !== undefined) { out.push({ ref, sourceRow, reason: action.reason }); continue; }
      if (action.actionTarget === undefined || !addresses.has(normKey(action.actionTarget))) {
        out.push({ ref, sourceRow, reason: `ACTION_TARGET_NOT_ENDPOINT:${action.actionTarget ?? ''}` });
        continue;
      }
      out.push({
        ref, sourceRow, temporal: boundSpec,
        actionTarget: action.actionTarget, actionEvent: action.actionEvent, actionRow: action.actionRow,
      });
      continue;
    }
    if (classification !== null && classification.status === 'unverified') {
      out.push({ ref, sourceRow, reason: classification.reason });
      continue;
    }
    // r10-RN v2（QA R3）：两参保留原 buildVarMap 三段身份；三参统一走地址岗解析（保 RN、
    // 无 RN 时与两参身份相同），并核对动作目标属窗端点（错位逐条拒，与 temporal 分支同口径）。
    const specLookup = actionIndex === null
      ? (variable: string): VarLookup => lookupVar(ref, variable)
      : specLookupViaAddressIndex(ref, ensureAddressIndex(), (variable) => lookupVar(ref, variable));
    const parsed = parseWindowExpression(expression, specLookup);
    if (parsed.reason !== undefined) out.push({ ref, sourceRow, reason: parsed.reason });
    else if (parsed.spec !== undefined) {
      const item: AlsDateWindow = { ref, sourceRow, spec: parsed.spec };
      if (actionIndex !== null) {
        const action = attachAction(ref);
        if (action.reason !== undefined) {
          out.push({ ref, sourceRow, reason: action.reason });
          continue;
        }
        if (action.actionTarget === undefined
          || (normKey(action.actionTarget) !== normKey(parsed.spec.start) && normKey(action.actionTarget) !== normKey(parsed.spec.end))) {
          out.push({ ref, sourceRow, reason: `ACTION_TARGET_NOT_ENDPOINT:${action.actionTarget ?? ''}` });
          continue;
        }
        item.actionTarget = action.actionTarget;
        item.actionEvent = action.actionEvent;
        item.actionRow = action.actionRow;
      }
      out.push(item);
    }
    // 不含日期方言函数的表达式：非窗口检查，不产窗口项（由另岗方言计数负责）。
  }
  return out;
}

/** 源窗口 ↔ 实写规则纯对照：id/ref/anchorRef 唯一映射（含无 pattern 规则，按 ref 逐条对账）；
 *  未核、缺写、歧义、不可解析（含 !=/单字段）、方向或边界不符逐条列 blocked（含 sourceRow），供
 *  write 以 COVERAGE_ALS_WINDOW_BLOCKED 结构化阻断。r10-S2：第 5/6 参可选注入 parseTemporal/
 *  sameTemporal——temporal 窗在比较器缺位时 COMPARATOR_MISSING 不得放行；动作模式下 targetField
 *  须严格等于 actionTarget，visits 不得扩 All、不得错 UN、未指定事件不得标 UN；reason 只带坐标
 *  与码，不带逻辑/原文。 */
export function compareAlsDateWindows(
  windows: readonly AlsDateWindow[],
  written: readonly AlsWindowWrittenRule[],
  parse: (logic: string) => DateWindowSpec | null,
  same: (a: DateWindowSpec, b: DateWindowSpec) => boolean,
  parseTemporal?: (logic: string) => TemporalSpec | null,
  sameTemporal?: (a: TemporalSpec, b: TemporalSpec) => boolean,
): AlsWindowComparison {
  const blocked: string[] = [];
  const refOf = (rule: AlsWindowWrittenRule): string => (rule.ref !== undefined && rule.ref !== '' ? rule.ref : rule.id);
  const byRef = new Map<string, AlsWindowWrittenRule[]>();
  for (const rule of written) {
    const key = refOf(rule);
    if (key === '') continue;
    const list = byRef.get(key);
    if (list === undefined) byRef.set(key, [rule]);
    else list.push(rule);
  }
  for (const window of windows) {
    const where = `ref=${window.ref} row=${window.sourceRow}`;
    // r10-RN v2（QA B1）：spec/temporal/reason 三载必须恰一；全无（SPEC_MISSING 沿原格式）与
    // 并存（双载绕过日期或时间对照，carrier_invalid）一律 UNVERIFIED 不放行——不静默择一、不降级。
    const carriers = (window.spec !== undefined ? 1 : 0) + (window.temporal !== undefined ? 1 : 0) + (window.reason !== undefined ? 1 : 0);
    if (carriers === 0) {
      blocked.push(`UNVERIFIED ${where} reason=SPEC_MISSING`);
      continue;
    }
    if (carriers > 1) {
      blocked.push(`UNVERIFIED ${where} kind=carrier_invalid spec=${window.spec !== undefined} temporal=${window.temporal !== undefined} reason=${window.reason !== undefined}`);
      continue;
    }
    if (window.spec === undefined && window.temporal === undefined) {
      // reason-only：未核窗在 MISSING/AMBIGUOUS 匹配之前先拦（未核优先于缺写，不冒充对账结论）。
      blocked.push(`UNVERIFIED ${where} reason=${window.reason ?? 'SPEC_MISSING'}`);
      continue;
    }
    const matches = byRef.get(window.ref) ?? [];
    if (matches.length === 0) {
      blocked.push(`MISSING ${where} reason=无对应实写规则（id/ref/anchorRef 均未命中）`);
      continue;
    }
    if (matches.length > 1) {
      blocked.push(`AMBIGUOUS ${where} rules=${matches.map((rule) => rule.id).join(',')}`);
      continue;
    }
    const rule = matches[0];
    if (rule.logic === undefined || rule.logic.trim() === '') {
      blocked.push(`MISMATCH ${where} kind=no_logic rule=${rule.id}`);
      continue;
    }
    if (window.temporal !== undefined) {
      if (parseTemporal === undefined || sameTemporal === undefined) {
        blocked.push(`COMPARATOR_MISSING ${where} rule=${rule.id} reason=时间比较器未注入，不得放行`);
        continue;
      }
      const actualTemporal = parseTemporal(rule.logic);
      if (actualTemporal === null) {
        blocked.push(`MISMATCH ${where} kind=not_parseable_as_temporal rule=${rule.id}`);
        continue;
      }
      if (!sameTemporal(actualTemporal, window.temporal)) {
        blocked.push(`MISMATCH ${where} kind=temporal_direction_or_bounds rule=${rule.id} kind_of=${window.temporal.kind}`);
        continue;
      }
    }
    if (window.actionTarget !== undefined) {
      if (rule.targetField === undefined || rule.targetField.trim() === '') {
        blocked.push(`MISMATCH ${where} kind=no_target_field rule=${rule.id}`);
        continue;
      }
      if (normKey(rule.targetField) !== normKey(window.actionTarget)) {
        blocked.push(`MISMATCH ${where} kind=target_field rule=${rule.id}`);
        continue;
      }
    }
    if (window.actionEvent !== undefined && rule.visits !== undefined && rule.visits.trim() !== '') {
      const visit = normKey(rule.visits);
      if (visit === 'all' || visit === 'allvisits' || visit === 'all visits') {
        blocked.push(`MISMATCH ${where} kind=visits_all rule=${rule.id}`);
        continue;
      }
      if (window.actionEvent === '') {
        blocked.push(`MISMATCH ${where} kind=visits_unspecified rule=${rule.id}`);
        continue;
      }
      if (visit !== normKey(window.actionEvent)) {
        blocked.push(`MISMATCH ${where} kind=visits_un rule=${rule.id}`);
        continue;
      }
    }
    if (window.temporal !== undefined) continue;
    // r10-RN v2（QA B2）：carriers==1 且无 temporal 时 spec 理应有值，但类型可选——显式收窄，不 cast。
    const spec = window.spec;
    if (spec === undefined) {
      blocked.push(`UNVERIFIED ${where} reason=SPEC_MISSING`);
      continue;
    }
    const actual = parse(rule.logic);
    if (actual === null) {
      blocked.push(`MISMATCH ${where} kind=not_parseable_as_window rule=${rule.id} logic=${JSON.stringify(rule.logic)}`);
      continue;
    }
    if (!same(actual, spec)) {
      blocked.push(`MISMATCH ${where} kind=direction_or_bounds rule=${rule.id} expected=${JSON.stringify(spec)} actual=${JSON.stringify(actual)}`);
    }
  }
  return { ok: blocked.length === 0, blocked };
}
