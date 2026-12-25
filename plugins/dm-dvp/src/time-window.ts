/** 跨访视时间规则共享契约（§9 分层）：TemporalSpec 规范表达 ↔ 可解析规则 logic 双向转换。
 *  语义（主控决议）：order=两字段单边先后（DATE_ORDER，左字段 op 右字段即触发，不造日窗）；
 *  unequal=两字段不等值（op 恒 '!='，等值不触发）；minuteOrder=有向分钟差
 *  TimeDiffMinutes(endDate, endTime, startDate, startTime) 与 0 的单边比较；minuteWindow=分钟差
 *  越界触发（OR 在外）；clockRange=纯时刻窗内触发（MinuteOfDay(field) 下界 AND 上界）。
 *  开闭界约定：minInclusive/maxInclusive=true 表示边界值在窗内。minuteWindow 为越界触发，
 *  true 用严格 < / >、false 用 <= / >=（与 date-window.ts 同约定）；clockRange 为窗内触发，
 *  true 用 >= / <=、false 用严格 > / <。时刻→分钟、跨午夜按日期进位的执行语义与不完整时刻
 *  fail-closed（PARTIAL_DATE）属用例/执行岗，本模块只管语法，不含任何项目窗口常量。
 *  parseTemporal 只认规范形状：每个涉及字段恰好一条顶层非空守卫（is not missing / not null）+
 *  恰好一个目标结构（字段↔字段单比较 / 分钟差与 0 比 / 分钟差 OR 双界 / MinuteOfDay AND 双界）；
 *  多余条件、守卫字段不一致、order/minuteOrder 上的非严格比较（<= / >=）、异目标、min>max、
 *  尾巴内容（TRAILING_TOKENS 降 freeform）一律返回 null——不识别不等于阻断，规则仍按既有管线校验。
 *  等价镜像（order/unequal 交换两侧、minuteOrder 交换 (end,start) 参数对并翻转方向、minuteWindow
 *  交换参数对并按 -d 翻转界与开闭标志）在 sameTemporal 中按 kind + 字段字典序正规化后比较。 */
import { MINUTE_OF_DAY, TIME_DIFF_MINUTES, parseLogic, type LogicAst, type Operand } from './firewhen.js';

export type TemporalSpec =
  | { kind: 'order'; left: string; right: string; op: '<' | '>' }
  | { kind: 'unequal'; left: string; right: string; op: '!=' }
  | { kind: 'minuteOrder'; fields: [string, string, string, string]; op: '<' | '>' }
  | { kind: 'minuteWindow'; fields: [string, string, string, string]; min: number; max: number; minInclusive: boolean; maxInclusive: boolean }
  | { kind: 'clockRange'; field: string; min: number; max: number; minInclusive: boolean; maxInclusive: boolean };

const guardClause = (field: string): string => `${field} is not missing`;

/** 生成完整可解析的时间规则 logic（规范形状；是否加 fire when 前缀由调用方按模板习惯拼接）。 */
export function formatTemporal(spec: TemporalSpec): string {
  switch (spec.kind) {
    case 'order':
      return `${guardClause(spec.left)} and ${guardClause(spec.right)} and ${spec.left} ${spec.op} ${spec.right}`;
    case 'unequal':
      return `${guardClause(spec.left)} and ${guardClause(spec.right)} and ${spec.left} != ${spec.right}`;
    case 'minuteOrder': {
      const diff = `${TIME_DIFF_MINUTES}(${spec.fields.join(', ')})`;
      return `${spec.fields.map(guardClause).join(' and ')} and ${diff} ${spec.op} 0`;
    }
    case 'minuteWindow': {
      const diff = `${TIME_DIFF_MINUTES}(${spec.fields.join(', ')})`;
      const lowerOp = spec.minInclusive ? '<' : '<=';
      const upperOp = spec.maxInclusive ? '>' : '>=';
      return `${spec.fields.map(guardClause).join(' and ')} and (${diff} ${lowerOp} ${spec.min} or ${diff} ${upperOp} ${spec.max})`;
    }
    case 'clockRange': {
      const minute = `${MINUTE_OF_DAY}(${spec.field})`;
      const lowerOp = spec.minInclusive ? '>=' : '>';
      const upperOp = spec.maxInclusive ? '<=' : '<';
      return `${guardClause(spec.field)} and ${minute} ${lowerOp} ${spec.min} and ${minute} ${upperOp} ${spec.max}`;
    }
  }
}

function flattenAnd(ast: LogicAst): LogicAst[] {
  const out: LogicAst[] = [];
  const walk = (node: LogicAst): void => {
    if (node.kind === 'logical' && node.op === 'and') node.parts.forEach(walk);
    else out.push(node);
  };
  walk(ast);
  return out;
}

/** 非空守卫：`X is not missing` / `X not null` 归一后的 `X != null` 比较。 */
function asGuard(node: LogicAst): string | null {
  if (node.kind === 'comparison' && node.op === '!=' && node.right?.kind === 'null' && node.left.kind === 'field') return node.left.text;
  return null;
}

function asDiffTuple(operand: Operand): [string, string, string, string] | null {
  if (operand.kind !== 'function' || operand.name !== TIME_DIFF_MINUTES) return null;
  const args = operand.args ?? [];
  const texts = args.map((arg) => (arg.kind === 'field' ? arg.text : null));
  if (args.length !== 4 || texts.some((text) => text === null)) return null;
  return texts as [string, string, string, string];
}

function asMinuteOfDay(operand: Operand): string | null {
  if (operand.kind !== 'function' || operand.name !== MINUTE_OF_DAY) return null;
  const args = operand.args ?? [];
  const first = args[0];
  if (args.length !== 1 || !first || first.kind !== 'field') return null;
  return first.text;
}

function sameTuple(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

interface Bound { side: 'lower' | 'upper'; inclusive: boolean; value: number }

/** 读分钟差越界一侧界比较（minuteWindow，约定同 date-window）：左值必须是同目标函数操作数，
 *  右值必须数值；diff < min 是下界、diff > max 是上界，< / > 记含边界，<= / >= 记不含。 */
function readMinuteBound(node: LogicAst, targetTuple: readonly string[]): Bound | null {
  if (node.kind !== 'comparison') return null;
  const tuple = asDiffTuple(node.left);
  if (!tuple || !sameTuple(tuple, targetTuple)) return null;
  const right = node.right;
  if (!right || right.kind !== 'number') return null;
  const value = Number(right.text);
  if (!Number.isFinite(value)) return null;
  if (node.op === '<' || node.op === '<=') return { side: 'lower', inclusive: node.op === '<', value };
  if (node.op === '>' || node.op === '>=') return { side: 'upper', inclusive: node.op === '>', value };
  return null;
}

/** 守卫集合必须与涉及字段一一对应：元组字段互异、无多余守卫。 */
function guardsMatchFields(guardSet: Set<string>, fields: readonly string[]): boolean {
  return new Set(fields).size === fields.length && guardSet.size === fields.length && fields.every((field) => guardSet.has(field));
}

function matchTemporalAst(ast: LogicAst): TemporalSpec | null {
  const conjuncts = flattenAnd(ast);
  const guards: string[] = [];
  const rest: LogicAst[] = [];
  for (const conjunct of conjuncts) {
    const guard = asGuard(conjunct);
    if (guard === null) rest.push(conjunct);
    else guards.push(guard);
  }
  const guardSet = new Set(guards);
  if (guardSet.size !== guards.length) return null;

  // 单比较族（order / unequal）：恰好 2 条守卫 + 1 个字段↔字段比较。
  if (guards.length === 2 && rest.length === 1) {
    const only = rest[0];
    if (only.kind !== 'comparison' || only.left.kind !== 'field' || only.right?.kind !== 'field') return null;
    const left = only.left.text;
    const right = only.right.text;
    if (!guardSet.has(left) || !guardSet.has(right)) return null;
    if (only.op === '!=') return { kind: 'unequal', left, right, op: '!=' };
    if (only.op === '<' || only.op === '>') return { kind: 'order', left, right, op: only.op };
    return null;
  }

  // 分钟差族（minuteOrder / minuteWindow）：恰好 4 条守卫 + 与 0 单边比较 或 OR 双界。
  if (guards.length === 4 && rest.length === 1) {
    const only = rest[0];
    if (only.kind === 'comparison') {
      const tuple = asDiffTuple(only.left);
      if (!tuple) return null;
      const right = only.right;
      if (!right || right.kind !== 'number') return null;
      const bound = Number(right.text);
      if (!Number.isFinite(bound) || bound !== 0) return null;
      if (only.op !== '<' && only.op !== '>') return null;
      if (!guardsMatchFields(guardSet, tuple)) return null;
      return { kind: 'minuteOrder', fields: tuple, op: only.op };
    }
    if (only.kind === 'logical' && only.op === 'or' && only.parts.length === 2) {
      const bounds: { tuple: [string, string, string, string]; bound: Bound }[] = [];
      for (const part of only.parts) {
        if (part.kind !== 'comparison') return null;
        const tuple = asDiffTuple(part.left);
        if (!tuple) return null;
        const bound = readMinuteBound(part, tuple);
        if (!bound) return null;
        bounds.push({ tuple, bound });
      }
      if (!sameTuple(bounds[0].tuple, bounds[1].tuple)) return null;
      const lower = bounds.find((entry) => entry.bound.side === 'lower')?.bound;
      const upper = bounds.find((entry) => entry.bound.side === 'upper')?.bound;
      if (!lower || !upper) return null;
      if (lower.value > upper.value) return null;
      if (!guardsMatchFields(guardSet, bounds[0].tuple)) return null;
      return {
        kind: 'minuteWindow', fields: bounds[0].tuple,
        min: lower.value, max: upper.value, minInclusive: lower.inclusive, maxInclusive: upper.inclusive,
      };
    }
    return null;
  }

  // 时刻窗族（clockRange）：恰好 1 条守卫 + 同一字段 MinuteOfDay 的下界 AND 上界。窗内触发，
  // 方向与 minuteWindow 相反：MinuteOfDay(field) > min 是下界、< max 是上界；
  // inclusive=true 用 >= / <=（边界在窗内），false 用严格 > / <。
  if (guards.length === 1 && rest.length === 2) {
    let field: string | null = null;
    for (const node of rest) {
      if (node.kind !== 'comparison') return null;
      const nodeField = asMinuteOfDay(node.left);
      if (nodeField === null) return null;
      if (field === null) field = nodeField;
      else if (field !== nodeField) return null;
    }
    if (field === null || !guardsMatchFields(guardSet, [field])) return null;
    let lower: { inclusive: boolean; value: number } | null = null;
    let upper: { inclusive: boolean; value: number } | null = null;
    for (const node of rest) {
      if (node.kind !== 'comparison') return null;
      if (asMinuteOfDay(node.left) !== field) return null;
      const right = node.right;
      if (!right || right.kind !== 'number') return null;
      const value = Number(right.text);
      if (!Number.isFinite(value)) return null;
      if (node.op === '>' || node.op === '>=') {
        if (lower) return null;
        lower = { inclusive: node.op === '>=', value };
      } else if (node.op === '<' || node.op === '<=') {
        if (upper) return null;
        upper = { inclusive: node.op === '<=', value };
      } else return null;
    }
    if (!lower || !upper) return null;
    if (lower.value > upper.value) return null;
    return {
      kind: 'clockRange', field,
      min: lower.value, max: upper.value, minInclusive: lower.inclusive, maxInclusive: upper.inclusive,
    };
  }

  return null;
}

/** 真实完整解析规则 logic 并匹配时间规范形状；不匹配返回 null（不抛错、不降级造绿）。 */
export function parseTemporal(logic: string): TemporalSpec | null {
  const parsed = parseLogic(logic);
  if (parsed.status !== 'structured' || !parsed.ast) return null;
  return matchTemporalAst(parsed.ast);
}

const flipOp = (op: '<' | '>'): '<' | '>' => (op === '<' ? '>' : '<');

function tupleCompare(a: readonly string[], b: readonly string[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

/** 等价镜像正规化：取字段字典序较小的形态为规范形态（order/unequal 交换两侧；minuteOrder 交换
 *  (end,start) 参数对并翻转方向；minuteWindow 交换参数对，min=-max、max=-min，开闭标志互换——
 *  分钟差取负时下界上界互换）。clockRange 无等价镜像（时刻反向是补集不是等价）。 */
function canonicalTemporal(spec: TemporalSpec): TemporalSpec {
  switch (spec.kind) {
    case 'order':
      if (spec.left <= spec.right) return spec;
      return { kind: 'order', left: spec.right, right: spec.left, op: flipOp(spec.op) };
    case 'unequal':
      if (spec.left <= spec.right) return spec;
      return { kind: 'unequal', left: spec.right, right: spec.left, op: '!=' };
    case 'minuteOrder': {
      const [endD, endT, startD, startT] = spec.fields;
      const mirror: [string, string, string, string] = [startD, startT, endD, endT];
      if (tupleCompare(spec.fields, mirror) <= 0) return spec;
      return { kind: 'minuteOrder', fields: mirror, op: flipOp(spec.op) };
    }
    case 'minuteWindow': {
      const [endD, endT, startD, startT] = spec.fields;
      const mirror: [string, string, string, string] = [startD, startT, endD, endT];
      if (tupleCompare(spec.fields, mirror) <= 0) return spec;
      return {
        kind: 'minuteWindow', fields: mirror,
        min: -spec.max, max: -spec.min,
        minInclusive: spec.maxInclusive, maxInclusive: spec.minInclusive,
      };
    }
    case 'clockRange':
      return spec;
  }
}

/** 逐字段严格相等比较两个时间规范（字段名不做归一——访视前缀与原名参与比较）；
 *  等价镜像先经 canonicalTemporal 正规化再比较。 */
export function sameTemporal(a: TemporalSpec, b: TemporalSpec): boolean {
  const ca = canonicalTemporal(a);
  const cb = canonicalTemporal(b);
  if (ca.kind !== cb.kind) return false;
  if (ca.kind === 'order' && cb.kind === 'order') return ca.left === cb.left && ca.right === cb.right && ca.op === cb.op;
  if (ca.kind === 'unequal' && cb.kind === 'unequal') return ca.left === cb.left && ca.right === cb.right;
  if (ca.kind === 'minuteOrder' && cb.kind === 'minuteOrder') return sameTuple(ca.fields, cb.fields) && ca.op === cb.op;
  if (ca.kind === 'minuteWindow' && cb.kind === 'minuteWindow') {
    return sameTuple(ca.fields, cb.fields) && ca.min === cb.min && ca.max === cb.max
      && ca.minInclusive === cb.minInclusive && ca.maxInclusive === cb.maxInclusive;
  }
  if (ca.kind === 'clockRange' && cb.kind === 'clockRange') {
    return ca.field === cb.field && ca.min === cb.min && ca.max === cb.max
      && ca.minInclusive === cb.minInclusive && ca.maxInclusive === cb.maxInclusive;
  }
  return false;
}
