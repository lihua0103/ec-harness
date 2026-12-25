/** 跨访视日期窗口共享契约（§9 分层）：DateWindowSpec 规范表达 ↔ 可解析规则 logic 双向转换。
 *  语义（主控决议）：DateDiffDays(end, start) 为完整日历日期的有向日差，完整日历日间隔、不套 D1；
 *  触发条件 = 两字段非空守卫 AND (差越下界 OR 差越上界)。开闭界约定：minInclusive/maxInclusive=true
 *  表示边界值在窗内（越界条件用严格 < / >），false 表示边界值在窗外（越界条件用 <= / >=）。
 *  非完整日期的差未定义，不得当完整日期判满足窗口；本模块不含任何项目窗口常量（窗口数值全部来自调用方）。
 *  parseDateWindow 只认规范形状：恰好两条非空守卫（is not missing / not null）+ 恰好一对同目标
 *  DateDiffDays 下/上界比较；多余条件、坏守卫（守卫字段与窗口字段不一致）、异目标（两组函数参数不一致）、
 *  尾巴内容（TRAILING_TOKENS 降 freeform）一律返回 null——不识别不等于阻断，规则仍按既有管线校验。 */
import { DATE_DIFF_DAYS, parseLogic, type LogicAst, type Operand } from './firewhen.js';

export interface DateWindowSpec {
  /** 窗口起点字段（日差减数，保留访视前缀与字段原名，含空格字段名）。 */
  start: string;
  /** 窗口终点字段（日差被减数）。 */
  end: string;
  min: number;
  max: number;
  /** true=差等于 min 在窗内（越界条件 差<min）；false=差等于 min 越界（条件 差<=min）。 */
  minInclusive: boolean;
  /** true=差等于 max 在窗内（越界条件 差>max）；false=差等于 max 越界（条件 差>=max）。 */
  maxInclusive: boolean;
}

/** 生成完整可解析的窗口规则 logic（规范形状；是否加 fire when 前缀由调用方按模板习惯拼接）。 */
export function formatDateWindow(spec: DateWindowSpec): string {
  const lowerOp = spec.minInclusive ? '<' : '<=';
  const upperOp = spec.maxInclusive ? '>' : '>=';
  const diff = `${DATE_DIFF_DAYS}(${spec.end}, ${spec.start})`;
  return `${spec.start} is not missing and ${spec.end} is not missing and `
    + `(${diff} ${lowerOp} ${spec.min} or ${diff} ${upperOp} ${spec.max})`;
}

/** 从函数操作数取（end, start）字段对；非 DateDiffDays、参数非字段一律 null。 */
function asDiffPair(operand: Operand): { start: string; end: string } | null {
  if (operand.kind !== 'function' || operand.name !== DATE_DIFF_DAYS) return null;
  const args = operand.args ?? [];
  if (args.length !== 2) return null;
  const [end, start] = args;
  if (end.kind !== 'field' || start.kind !== 'field') return null;
  return { end: end.text, start: start.text };
}

function samePair(a: { start: string; end: string }, b: { start: string; end: string }): boolean {
  return a.start === b.start && a.end === b.end;
}

interface BoundComparison { kind: 'lower' | 'upper'; pair: { start: string; end: string }; inclusive: boolean; bound: number }

function matchWindowAst(ast: LogicAst): DateWindowSpec | null {
  // 结构 AC（CR-01）：顶层 AND 链必须恰好由两个非空守卫比较 + 一个 OR 构成；两个界比较必须整体位于
  // 该 OR 内（各恰一分支，同目标同向：一个下界、一个上界）。守卫不得混入 OR，边界不得落在顶层——
  // 不做全局收集代替结构分区；括号嵌套的 AND 仅按结合律展平（等价保持），其余形状一律 null。
  const conjuncts: LogicAst[] = [];
  const flattenAnd = (node: LogicAst): void => {
    if (node.kind === 'logical' && node.op === 'and') node.parts.forEach(flattenAnd);
    else conjuncts.push(node);
  };
  flattenAnd(ast);
  if (conjuncts.length !== 3) return null;
  const guards: string[] = [];
  let windowOr: LogicAst | null = null;
  for (const part of conjuncts) {
    if (part.kind === 'comparison' && part.right?.kind === 'null' && part.op === '!=' && part.left.kind === 'field') {
      guards.push(part.left.text);
      continue;
    }
    if (part.kind === 'logical' && part.op === 'or') {
      if (windowOr) return null;
      windowOr = part;
      continue;
    }
    return null;
  }
  if (!windowOr || guards.length !== 2) return null;
  if (windowOr.kind !== 'logical' || windowOr.parts.length !== 2) return null;
  // OR 分支只收窗口界比较：左值同目标 DateDiffDays，右值数值；< / > 记含边界，<= / >= 记不含边界。
  const readBound = (node: LogicAst): BoundComparison | null => {
    if (node.kind !== 'comparison') return null;
    const pair = asDiffPair(node.left);
    if (!pair) return null;
    if (node.right?.kind !== 'number') return null;
    const bound = Number(node.right.text);
    if (!Number.isFinite(bound)) return null;
    if (node.op === '<' || node.op === '<=') return { kind: 'lower', pair, inclusive: node.op === '<', bound };
    if (node.op === '>' || node.op === '>=') return { kind: 'upper', pair, inclusive: node.op === '>', bound };
    return null;
  };
  const bounds = windowOr.parts.map(readBound);
  if (bounds.length !== 2) return null;
  // 分支顺序不敏感：按方向选取下/上界（差>上界 or 差<下界 的位置互换同样等价接受）。
  const lower = bounds.find((b) => b !== null && b.kind === 'lower');
  const upper = bounds.find((b) => b !== null && b.kind === 'upper');
  if (!lower || !upper) return null;
  if (!samePair(lower.pair, upper.pair)) return null;
  const guardSet = new Set(guards);
  if (guardSet.size !== 2 || !guardSet.has(lower.pair.start) || !guardSet.has(lower.pair.end)) return null;
  if (lower.bound > upper.bound) return null;
  return {
    start: lower.pair.start,
    end: lower.pair.end,
    min: lower.bound,
    max: upper.bound,
    minInclusive: lower.inclusive,
    maxInclusive: upper.inclusive,
  };
}

/** 真实完整解析规则 logic 并匹配窗口规范形状；不匹配返回 null（不抛错、不降级造绿）。 */
export function parseDateWindow(logic: string): DateWindowSpec | null {
  const parsed = parseLogic(logic);
  if (parsed.status !== 'structured' || !parsed.ast) return null;
  return matchWindowAst(parsed.ast);
}

/** 逐字段严格相等比较两个窗口规范（字段名不做归一——访视前缀与原名参与比较）。 */
export function sameDateWindow(a: DateWindowSpec, b: DateWindowSpec): boolean {
  return a.start === b.start && a.end === b.end
    && a.min === b.min && a.max === b.max
    && a.minInclusive === b.minInclusive && a.maxInclusive === b.maxInclusive;
}
