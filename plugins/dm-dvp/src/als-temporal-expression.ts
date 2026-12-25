/** A01-02 r10-S1：ALS Checks PreCondition 时间语义源表达式分类（§9 小函数、纯内存、零 IO）。
 *
 *  职责边界：只识别 DM/QA 闭合的 5 类时间原式并产出变量级 TemporalSpec（类型来自 time-window 契约岗）；
 *  身份映射、实写对照、逐行留痕归下一步（als-date-window/write 岗），本模块不做 Var→OID 解析。
 *  addDay 日窗原分支归 als-date-window（本模块显式让位 status='daywindow'，不误吞）；
 *  无时间方言的行 status='plain'，不产候选、不拒（普通校验归另岗计数）。
 *
 *  方言口径（DM 实证闭合）：表达式=触发条件；compareDateTime(A,B)==1 ⇔ A<B、==-1 ⇔ A>B。
 *  5 类：order=字段↔字段单比较单边先后；minuteOrder=textDateTime 组合对单比较（R160/162 第一组合
 *  晚于第二组合触发 → op='>'）；unequal=同形同对 ==1 | ==-1（B10 原精度 != 触发）；
 *  minuteWindow=组合对 ==1 | (A,addMinutes(B,n))==-1（R161 差<0 或 >n 越界触发，min=0/max=n 含界）；
 *  clockRange=同字段 'HH:mm' 双比较 AND（R157 '12:00'==-1 & '24:00'==1 → 窗内触发，开界）。
 *  textDateTime 格式常量 'yyyy-MM-dd'/'HH:mm' 是方言文法（DM 闭合），不是项目数据。
 *
 *  QA 拒绝清单（全部 fail-closed 产 reason，绝不造 spec）：伪窗（TEMPORAL_UNRECOGNIZED）、
 *  错守卫（TEMPORAL_GUARD_INVALID / TEMPORAL_GUARD_FIELD_MISMATCH）、附加条件（TEMPORAL_EXTRA_CONDITION）、
 *  缺端（TEMPORAL_MISSING_BOUND）、重复（TEMPORAL_DUPLICATE）、自比（TEMPORAL_SELF_COMPARE）、
 *  同向两式（TEMPORAL_SAME_DIRECTION）、三比较（TEMPORAL_COMPARISON_COUNT）。
 *
 *  守卫纪律：只认单参不透明调用（名字不猜、不写死脱敏名，非方言名即可），守卫参数集必须与
 *  涉窗字段集严格一致（多、少、重都拒）。布尔文法：| 与 OR、& 与 AND 等价，AND 优先于 OR，
 *  括号按优先级整式递归消费，残留 token 一律拒。本模块不含任何项目窗口常量。 */
import type { TemporalSpec } from './time-window.js';

const DIALECT_CALLS = new Set(['comparedatetime', 'textdatetime', 'addminutes', 'addday']);
const CONNECTOR_WORDS = new Set(['and', 'or']);
const TEXTDATETIME_DATE_FORMAT = 'yyyy-MM-dd';
const TEXTDATETIME_TIME_FORMAT = 'HH:mm';
const ADDDAY_CALL = /\baddDay\s*\(/i;
const TEMPORAL_CALL = /\b(?:compareDateTime|textDateTime|addMinutes)\s*\(/i;

export const norm = (value: unknown): string => String(value ?? '').trim();
export const normKey = (value: unknown): string => norm(value).toLowerCase();

export type AlsTemporalClassification =
  | { status: 'temporal'; temporal: TemporalSpec }
  | { status: 'daywindow' }
  | { status: 'plain' }
  | { status: 'unverified'; reason: string };

const unverified = (reason: string): AlsTemporalClassification => ({ status: 'unverified', reason });

export interface AlsTemporalBlockedRow { ref: string; sourceRow: number; reason: string }

export interface AlsTemporalSummary {
  counts: { order: number; minuteOrder: number; unequal: number; minuteWindow: number; clockRange: number };
  daywindow: number;
  plain: number;
  blocked: AlsTemporalBlockedRow[];
}

class TemporalParseError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

interface Token { kind: 'lparen' | 'rparen' | 'comma' | 'amp' | 'pipe' | 'op' | 'number' | 'string' | 'word'; text: string; start: number }

const CONNECTORS = new Set(['and', 'or', 'null', 'true', 'false', 'is', 'missing', 'not', 'between', 'fire', 'when']);

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '(') { tokens.push({ kind: 'lparen', text: ch, start: i }); i += 1; continue; }
    if (ch === ')') { tokens.push({ kind: 'rparen', text: ch, start: i }); i += 1; continue; }
    if (ch === ',') { tokens.push({ kind: 'comma', text: ch, start: i }); i += 1; continue; }
    if (ch === '&') { tokens.push({ kind: 'amp', text: ch, start: i }); i += 1; continue; }
    if (ch === '|') { tokens.push({ kind: 'pipe', text: ch, start: i }); i += 1; continue; }
    if (ch === '\'' || ch === '"') {
      const end = input.indexOf(ch, i + 1);
      if (end < 0) throw new TemporalParseError('UNCLOSED_STRING', `第 ${i} 列引号未闭合`);
      tokens.push({ kind: 'string', text: input.slice(i + 1, end), start: i });
      i = end + 1; continue;
    }
    const two = input.slice(i, i + 2);
    if (two === '==' || two === '>=' || two === '<=' || two === '!=' || two === '<>') {
      tokens.push({ kind: 'op', text: two === '<>' ? '!=' : two, start: i }); i += 2; continue;
    }
    if (ch === '=' || ch === '<' || ch === '>') { tokens.push({ kind: 'op', text: ch, start: i }); i += 1; continue; }
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(input[i + 1] ?? ''))) {
      const match = /^-?[0-9]+(?:\.[0-9]+)?/.exec(input.slice(i));
      if (match) { tokens.push({ kind: 'number', text: match[0], start: i }); i += match[0].length; continue; }
    }
    const wordMatch = /^[A-Za-z_][A-Za-z0-9_.]*(?:[ \t]+[A-Za-z_][A-Za-z0-9_.]*)*/.exec(input.slice(i));
    if (!wordMatch) throw new TemporalParseError('UNEXPECTED_CHARACTER', `无法识别的字符 ${JSON.stringify(ch)} @${i}`);
    // 含空格字段名拆成单词 token，由 parseField 重组；连接词独立成 token 由布尔层消费。
    for (const word of wordMatch[0].trim().split(/[ \t]+/)) tokens.push({ kind: 'word', text: word, start: i });
    i += wordMatch[0].length;
  }
  return tokens;
}

/** textDateTime(D,T) 组合，或 addMinutes(组合,n)。裸字段与 'HH:mm' 钟点为独立形状。 */
type Combo = { shape: 'combo'; date: string; time: string };
type Operand =
  | { shape: 'field'; text: string }
  | Combo
  | { shape: 'comboPlus'; base: Combo; minutes: number }
  | { shape: 'clock'; minutes: number };

type CmpNode = { kind: 'cmp'; left: Operand; right: Operand; sign: 1 | -1 };
type GuardNode = { kind: 'guard'; name: string; param: string };
type ExtraNode = { kind: 'extra'; text: string };
type BoolNode = { kind: 'and' | 'or'; parts: Node[] };
type Node = BoolNode | CmpNode | GuardNode | ExtraNode;

const isCombo = (operand: Operand): operand is Combo => operand.shape === 'combo';

/** 操作数涉及的原始字段名（clock 无字段；comboPlus 取内层组合两字段）。 */
function operandFields(operand: Operand): string[] {
  switch (operand.shape) {
    case 'field': return [operand.text];
    case 'combo': return [operand.date, operand.time];
    case 'comboPlus': return [operand.base.date, operand.base.time];
    case 'clock': return [];
  }
}

/** 供重复/自比判定的比较文本（不依赖源排版空格）。 */
function cmpKey(cmp: CmpNode): string {
  const side = (operand: Operand): string => {
    switch (operand.shape) {
      case 'field': return normKey(operand.text);
      case 'combo': return `combo(${normKey(operand.date)},${normKey(operand.time)})`;
      case 'comboPlus': return `plus(${side(operand.base)},${operand.minutes})`;
      case 'clock': return `clock(${operand.minutes})`;
    }
  };
  return `compareDateTime(${side(cmp.left)},${side(cmp.right)})==${cmp.sign}`;
}

/** 解析单个钟点字面量 'HH:mm'（24:00 合法，24:01 非法；分钟必须两位）。 */
function parseClockLiteral(literal: string, offset: number): number {
  const match = /^([0-9]{1,2}):([0-9]{2})$/.exec(literal);
  if (!match) throw new TemporalParseError('CLOCK_LITERAL', `钟点字面量 ${JSON.stringify(literal)} @${offset} 不合 HH:mm`);
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 24 || minutes > 59 || (hours === 24 && minutes !== 0)) {
    throw new TemporalParseError('CLOCK_LITERAL', `钟点字面量 ${JSON.stringify(literal)} 越出 00:00–24:00`);
  }
  return hours * 60 + minutes;
}

class Parser {
  private pos = 0;
  constructor(private readonly tokens: readonly Token[], private readonly source: string) {}

  private peek(): Token | undefined { return this.tokens[this.pos]; }
  private next(): Token {
    const token = this.peek();
    if (!token) throw new TemporalParseError('UNEXPECTED_END', '表达式提前结束');
    this.pos += 1;
    return token;
  }
  private expect(kind: Token['kind'], what: string): Token {
    const token = this.next();
    if (token.kind !== kind) throw new TemporalParseError('EXPECTED_' + kind.toUpperCase(), `应有 ${what}，实为 ${JSON.stringify(token.text)}`);
    return token;
  }
  private atConnector(...kinds: Token['kind'][]): boolean {
    const token = this.peek();
    if (!token) return false;
    if (kinds.includes(token.kind)) return true;
    return token.kind === 'word' && CONNECTOR_WORDS.has(token.text.toLowerCase());
  }

  /** 连续词 token 重组为含空格字段名；连接词/关键字不得并入。 */
  private parseField(what: string): string {
    const first = this.next();
    if (first.kind !== 'word') throw new TemporalParseError('EXPECTED_WORD', `${what} 应为字段，实为 ${JSON.stringify(first.text)}`);
    if (CONNECTOR_WORDS.has(first.text.toLowerCase())) throw new TemporalParseError('FIELD_KEYWORD', `${what} 字段含连接词 ${first.text}`);
    let text = first.text;
    for (;;) {
      const token = this.peek();
      if (!token || token.kind !== 'word' || CONNECTOR_WORDS.has(token.text.toLowerCase())) break;
      text += ` ${token.text}`;
      this.pos += 1;
    }
    return text;
  }

  private parseOperand(what: string): Operand {
    const token = this.peek();
    if (!token) throw new TemporalParseError('UNEXPECTED_END', `${what} 操作数缺失`);
    if (token.kind === 'string') {
      this.next();
      return { shape: 'clock', minutes: parseClockLiteral(token.text, token.start) };
    }
    if (token.kind !== 'word') throw new TemporalParseError('UNEXPECTED_OPERAND', `${what} 操作数无法识别：${JSON.stringify(token.text)}`);
    const lower = token.text.toLowerCase();
    if (CONNECTOR_WORDS.has(lower) || lower === 'comparedatetime') {
      throw new TemporalParseError('UNEXPECTED_OPERAND', `${what} 操作数含方言/连接词 ${token.text}`);
    }
    if (lower === 'textdatetime') {
      this.next();
      this.expect('lparen', 'textDateTime(');
      const date = this.parseField('textDateTime 日期字段');
      this.expect('comma', 'textDateTime 参数逗号');
      const time = this.parseField('textDateTime 时刻字段');
      this.expect('comma', 'textDateTime 参数逗号');
      const formatDate = this.expect('string', 'textDateTime 日期格式').text;
      this.expect('comma', 'textDateTime 参数逗号');
      const formatTime = this.expect('string', 'textDateTime 时刻格式').text;
      this.expect('rparen', 'textDateTime)');
      if (formatDate !== TEXTDATETIME_DATE_FORMAT || formatTime !== TEXTDATETIME_TIME_FORMAT) {
        throw new TemporalParseError('TEXTDATETIME_FORMAT', `textDateTime 格式须为 ${TEXTDATETIME_DATE_FORMAT}/${TEXTDATETIME_TIME_FORMAT}，实为 ${JSON.stringify(formatDate)}/${JSON.stringify(formatTime)}`);
      }
      return { shape: 'combo', date, time };
    }
    if (lower === 'addminutes') {
      this.next();
      this.expect('lparen', 'addMinutes(');
      const base = this.parseOperand('addMinutes 基准');
      if (!isCombo(base)) throw new TemporalParseError('ADD_MINUTES_BASE', 'addMinutes 基准须为 textDateTime 组合');
      this.expect('comma', 'addMinutes 参数逗号');
      const minutesToken = this.expect('number', 'addMinutes 分钟数');
      const minutes = Number(minutesToken.text);
      if (!Number.isInteger(minutes) || minutes <= 0) {
        throw new TemporalParseError('MINUTES_INVALID', `addMinutes 分钟数须为正整数，实为 ${minutesToken.text}`);
      }
      this.expect('rparen', 'addMinutes)');
      return { shape: 'comboPlus', base, minutes };
    }
    return { shape: 'field', text: this.parseField(what) };
  }

  private parseComparison(): CmpNode {
    this.expect('lparen', 'compareDateTime(');
    const left = this.parseOperand('compareDateTime 左');
    this.expect('comma', 'compareDateTime 参数逗号');
    const right = this.parseOperand('compareDateTime 右');
    this.expect('rparen', 'compareDateTime)');
    const opToken = this.next();
    if (opToken.kind !== 'op' || (opToken.text !== '==' && opToken.text !== '=')) {
      throw new TemporalParseError('COMPARISON_OP', `compareDateTime 后应为 ==/=，实为 ${JSON.stringify(opToken.text)}`);
    }
    const signToken = this.expect('number', '比较结果 1/-1');
    if (signToken.text !== '1' && signToken.text !== '-1') {
      throw new TemporalParseError('RESULT_LITERAL', `比较结果须为 1/-1，实为 ${JSON.stringify(signToken.text)}`);
    }
    return { kind: 'cmp', left, right, sign: signToken.text === '1' ? 1 : -1 };
  }

  private parsePrimary(): Node {
    const token = this.peek();
    if (!token) throw new TemporalParseError('UNEXPECTED_END', '表达式提前结束');
    if (token.kind === 'lparen') {
      this.next();
      const node = this.parseOr();
      this.expect('rparen', ')');
      return node;
    }
    if (token.kind === 'word') {
      const lower = token.text.toLowerCase();
      if (CONNECTOR_WORDS.has(lower)) throw new TemporalParseError('MISPLACED_CONNECTOR', `连接词 ${token.text} 位置不合法`);
      const callLike = this.tokens[this.pos + 1]?.kind === 'lparen';
      if (!callLike) { this.next(); return { kind: 'extra', text: this.rawFrom(this.pos - 1, this.pos) }; }
      if (lower === 'comparedatetime') { this.next(); return this.parseComparison(); }
      // 守卫=单参不透明调用（名字不写死）；方言名（textDateTime/addMinutes）与多参/复杂参调用一律附加条件。
      const start = this.pos;
      this.next();
      this.expect('lparen', `${token.text}(`);
      if (!DIALECT_CALLS.has(lower) && this.peek()?.kind === 'word') {
        const guardStart = this.pos;
        const param = this.parseField('守卫参数');
        if (this.peek()?.kind === 'rparen') {
          this.next();
          return { kind: 'guard', name: token.text, param };
        }
        this.pos = guardStart;
      }
      let depth = 1;
      while (depth > 0) {
        const inner = this.next();
        if (inner.kind === 'lparen') depth += 1;
        else if (inner.kind === 'rparen') depth -= 1;
      }
      return { kind: 'extra', text: this.rawFrom(start, this.pos) };
    }
    throw new TemporalParseError('UNEXPECTED_PRIMARY', `无法识别的式子起始：${JSON.stringify(token.text)}`);
  }

  private rawFrom(from: number, to: number): string {
    const first = this.tokens[from];
    const last = this.tokens[to - 1];
    if (!first || !last) return '';
    return this.source.slice(first.start, last.start + last.text.length).trim();
  }

  private parseAnd(): Node {
    const parts: Node[] = [this.parsePrimary()];
    while (this.atConnector('amp')) { this.next(); parts.push(this.parsePrimary()); }
    return parts.length === 1 ? parts[0]! : { kind: 'and', parts };
  }
  private parseOr(): Node {
    const parts: Node[] = [this.parseAnd()];
    while (this.atConnector('pipe')) { this.next(); parts.push(this.parseAnd()); }
    return parts.length === 1 ? parts[0]! : { kind: 'or', parts };
  }
  parse(): Node {
    const node = this.parseOr();
    if (this.pos !== this.tokens.length) {
      throw new TemporalParseError('TRAILING_TOKENS', `整式未消费完，残留 ${JSON.stringify(this.rawFrom(this.pos, this.tokens.length))}`);
    }
    return node;
  }
}

interface Scan {
  cmps: CmpNode[];
  guards: GuardNode[];
  extras: ExtraNode[];
  orBranches: { cmps: CmpNode[] }[] | null;
}

function walk(node: Node, scan: Scan, branch: { cmps: CmpNode[] } | null): void {
  switch (node.kind) {
    case 'and':
      for (const part of node.parts) walk(part, scan, branch);
      return;
    case 'or':
      if (branch) throw new TemporalParseError('OR_NESTED', 'OR 嵌套于 OR 分支');
      if (scan.orBranches) throw new TemporalParseError('OR_GROUPS', '多于一个 OR 组');
      scan.orBranches = node.parts.map((part) => {
        const inner = { cmps: [] as CmpNode[] };
        walk(part, scan, inner);
        return inner;
      });
      return;
    case 'cmp':
      if (branch) branch.cmps.push(node);
      else scan.cmps.push(node);
      return;
    case 'guard':
      scan.guards.push(node);
      return;
    case 'extra':
      scan.extras.push(node);
      return;
  }
}

const pairKey = (date: string, time: string): string => `${normKey(date)}|${normKey(time)}`;

/** 结构校验 + 分类；任何不符 DM 闭合文法处产 fail-closed reason，绝不造 spec。 */
function classifyTree(root: Node): AlsTemporalClassification {
  const scan: Scan = { cmps: [], guards: [], extras: [], orBranches: null };
  walk(root, scan, null);
  if (scan.extras.length > 0) return unverified(`TEMPORAL_EXTRA_CONDITION:${scan.extras.map((extra) => extra.text).join(' & ')}`);
  const allCmps = [...scan.cmps, ...(scan.orBranches ?? []).flatMap((branch) => branch.cmps)];
  const seenCmp = new Set<string>();
  for (const cmp of allCmps) {
    const key = cmpKey(cmp);
    if (seenCmp.has(key)) return unverified(`TEMPORAL_DUPLICATE:${key}`);
    seenCmp.add(key);
  }
  for (const cmp of allCmps) {
    const self = normKey(cmp.left.shape) === normKey(cmp.right.shape)
      && cmpKey({ kind: 'cmp', left: cmp.left, right: cmp.left, sign: 1 }) === cmpKey({ kind: 'cmp', left: cmp.right, right: cmp.right, sign: 1 });
    if (self) return unverified(`TEMPORAL_SELF_COMPARE:${cmpKey(cmp)}`);
  }
  const seenGuard = new Set<string>();
  for (const guard of scan.guards) {
    const key = `${normKey(guard.name)}|${normKey(guard.param)}`;
    if (seenGuard.has(key)) return unverified(`TEMPORAL_DUPLICATE:guard ${key}`);
    seenGuard.add(key);
  }
  if (allCmps.length === 0) return unverified('TEMPORAL_UNRECOGNIZED:NO_COMPARISON（伪窗：只有守卫没有比较）');
  const involved = new Set<string>();
  for (const cmp of allCmps) for (const field of [...operandFields(cmp.left), ...operandFields(cmp.right)]) involved.add(normKey(field));
  const guardParams = new Set<string>();
  for (const guard of scan.guards) guardParams.add(normKey(guard.param));
  const sameSet = involved.size === guardParams.size && [...involved].every((field) => guardParams.has(field));
  if (!sameSet) {
    return unverified(`TEMPORAL_GUARD_FIELD_MISMATCH:守卫参数 [${[...guardParams].join(',')}] 与涉窗字段 [${[...involved].join(',')}] 不一致`);
  }

  if (scan.orBranches) {
    if (scan.cmps.length > 0) return unverified('TEMPORAL_UNRECOGNIZED:MIXED_ROOT（比较与 OR 组同级混排）');
    const branches = scan.orBranches;
    if (branches.length > 2) return unverified(`TEMPORAL_COMPARISON_COUNT:${branches.length}（三比较及以上不放行）`);
    const [first, second] = branches;
    if (!first || first.cmps.length !== 1 || !second || second.cmps.length !== 1) {
      return unverified(`TEMPORAL_COMPARISON_COUNT:${allCmps.length}（每 OR 支须恰一比较）`);
    }
    const c1 = first.cmps[0]!;
    const c2 = second.cmps[0]!;
    if (c1.left.shape === 'field' && c1.right.shape === 'field' && c2.left.shape === 'field' && c2.right.shape === 'field') {
      if (cmpKey(c1) === cmpKey(c2)) return unverified('TEMPORAL_UNRECOGNIZED:OR_IDENTICAL');
      const pair1 = `${normKey(c1.left.shape === 'field' ? c1.left.text : '')}|${normKey(c1.right.shape === 'field' ? c1.right.text : '')}`;
      const pair2 = `${normKey(c2.left.shape === 'field' ? c2.left.text : '')}|${normKey(c2.right.shape === 'field' ? c2.right.text : '')}`;
      if (pair1 !== pair2) return unverified(`TEMPORAL_UNRECOGNIZED:OR_PAIR_CONFLICT:${pair1} vs ${pair2}`);
      if (c1.sign === c2.sign) return unverified(`TEMPORAL_SAME_DIRECTION:${cmpKey(c1)} 与 ${cmpKey(c2)} 同向`);
      const left = c1.left as { shape: 'field'; text: string };
      const right = c1.right as { shape: 'field'; text: string };
      return { status: 'temporal', temporal: { kind: 'unequal', left: left.text, right: right.text, op: '!=' } };
    }
    // minuteWindow（R161 闭合形状）：组合对 ==1 | (同左组合, addMinutes(同右组合,n))==-1 → 差∈[0,n] 外触发。
    if (isCombo(c1.left) && isCombo(c1.right) && isCombo(c2.left) && c2.right.shape === 'comboPlus') {
      const c2Plus = c2.right as { shape: 'comboPlus'; base: Combo; minutes: number };
      const leftPair = pairKey(c1.left.date, c1.left.time);
      const rightPair = pairKey(c1.right.date, c1.right.time);
      if (c1.sign !== 1 || c2.sign !== -1) return unverified(`TEMPORAL_UNRECOGNIZED:MINUTE_WINDOW_SIGNS:${c1.sign}/${c2.sign}`);
      if (pairKey(c2.left.date, c2.left.time) !== leftPair || pairKey(c2Plus.base.date, c2Plus.base.time) !== rightPair) {
        return unverified('TEMPORAL_UNRECOGNIZED:MINUTE_WINDOW_FIELDS（两支组合对不一致）');
      }
      return {
        status: 'temporal',
        temporal: {
          kind: 'minuteWindow',
          fields: [c1.left.date, c1.left.time, c1.right.date, c1.right.time],
          min: 0, max: c2Plus.minutes, minInclusive: true, maxInclusive: true,
        },
      };
    }
    return unverified('TEMPORAL_UNRECOGNIZED:OR_SHAPE（OR 两支形状不符 unequal/minuteWindow 闭合文法）');
  }

  if (scan.cmps.length > 2) return unverified(`TEMPORAL_COMPARISON_COUNT:${scan.cmps.length}（三比较及以上不放行）`);
  if (scan.cmps.length === 2) {
    const [c1, c2] = scan.cmps as [CmpNode, CmpNode];
    const clockSide = (cmp: CmpNode): { field: string; bound: number; sign: 1 | -1 } | null => {
      if (cmp.left.shape === 'field' && cmp.right.shape === 'clock') {
        return { field: (cmp.left as { text: string }).text, bound: (cmp.right as { minutes: number }).minutes, sign: cmp.sign };
      }
      return null;
    };
    const s1 = clockSide(c1);
    const s2 = clockSide(c2);
    if (s1 && s2) {
      if (normKey(s1.field) !== normKey(s2.field)) return unverified(`TEMPORAL_FIELD_CONFLICT:${s1.field} vs ${s2.field}`);
      if (s1.sign === s2.sign) return unverified(`TEMPORAL_SAME_DIRECTION:${cmpKey(c1)} 与 ${cmpKey(c2)} 同向`);
      const lower = s1.sign === -1 ? s1 : s2!;
      const upper = s1.sign === -1 ? s2! : s1;
      if (lower.bound > upper.bound) return unverified(`TEMPORAL_UNRECOGNIZED:BOUNDS_INVERTED:${lower.bound}>${upper.bound}`);
      // 表达式=触发条件：==-1 ⇔ 字段>下界、==1 ⇔ 字段<上界 → 窗内触发、开界（time-window clockRange 约定）。
      return {
        status: 'temporal',
        temporal: { kind: 'clockRange', field: s1.field, min: lower.bound, max: upper.bound, minInclusive: false, maxInclusive: false },
      };
    }
    return unverified('TEMPORAL_UNRECOGNIZED:AND_SHAPE（AND 双比较仅支持同字段钟点双界闭合文法）');
  }
  const only = scan.cmps[0]!;
  const fieldPair = (cmp: CmpNode): { left: string; right: string } | null =>
    cmp.left.shape === 'field' && cmp.right.shape === 'field'
      ? { left: (cmp.left as { text: string }).text, right: (cmp.right as { text: string }).text }
      : null;
  const pair = fieldPair(only);
  if (pair) return { status: 'temporal', temporal: { kind: 'order', left: pair.left, right: pair.right, op: only.sign === 1 ? '<' : '>' } };
  if (isCombo(only.left) && isCombo(only.right)) {
    // ==1 ⇔ 第一组合早于第二组合（差<0 触发 → op='<'）；==-1 ⇔ 晚于（R160/162 → op='>'）。
    return {
      status: 'temporal',
      temporal: {
        kind: 'minuteOrder',
        fields: [only.left.date, only.left.time, only.right.date, only.right.time],
        op: only.sign === 1 ? '<' : '>',
      },
    };
  }
  if (only.left.shape === 'field' && only.right.shape === 'clock') {
    return unverified(`TEMPORAL_MISSING_BOUND:${(only.left as { text: string }).text}（钟点窗须 AND 下界与上界两式）`);
  }
  return unverified(`TEMPORAL_UNRECOGNIZED:SINGLE_SHAPE:${cmpKey(only)}（单比较含 addMinutes/混合形状不放行）`);
}

/** 顶层入口：先让位 addDay 日窗原分支与无时间方言行，再整式解析分类。 */
export function classifyAlsTemporalExpression(expression: string): AlsTemporalClassification {
  const text = norm(expression);
  if (text === '') return { status: 'plain' };
  if (!TEMPORAL_CALL.test(text) && !ADDDAY_CALL.test(text)) return { status: 'plain' };
  if (ADDDAY_CALL.test(text)) return { status: 'daywindow' };
  try {
    const root = new Parser(tokenize(text), text).parse();
    return classifyTree(root);
  } catch (error) {
    if (error instanceof TemporalParseError) return unverified(`TEMPORAL_UNRECOGNIZED:${error.code}:${error.message}`);
    throw error;
  }
}

function headerIndexOf(row: readonly unknown[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < row.length; i++) {
    const key = normKey(row[i]);
    if (key !== '' && !map.has(key)) map.set(key, i);
  }
  return map;
}

/** Checks 原始行（含表头）逐条分类汇总：5 类计数 + daywindow/plain + fail-closed 逐行 blocked（ref+sourceRow+reason）。
 *  列缺失/空表等结构异常产 blocked 行而非静默跳过；调用方据 blocked 非空停报，不得调低。 */
export function summarizeAlsTemporalChecks(checks: readonly (readonly unknown[])[]): AlsTemporalSummary {
  const summary: AlsTemporalSummary = {
    counts: { order: 0, minuteOrder: 0, unequal: 0, minuteWindow: 0, clockRange: 0 },
    daywindow: 0,
    plain: 0,
    blocked: [],
  };
  if (checks.length === 0) {
    summary.blocked.push({ ref: '', sourceRow: 1, reason: 'CHECKS_EMPTY' });
    return summary;
  }
  const header = headerIndexOf(checks[0] ?? []);
  const [oidCol, enableCol, preconditionCol] = headerIndexOrMinus1(header, ['oid', 'enablestatus', 'precondition']);
  const missing = ['oid', 'enablestatus', 'precondition'].filter((_, i) => [oidCol, enableCol, preconditionCol][i] < 0);
  if (missing.length > 0) {
    summary.blocked.push({ ref: '', sourceRow: 1, reason: `CHECKS_COLUMN_MISSING:${missing.join(',')}` });
    return summary;
  }
  for (let i = 1; i < checks.length; i++) {
    const row = checks[i] ?? [];
    const sourceRow = i + 1;
    if (row.every((cell) => norm(cell) === '')) continue;
    const ref = norm(row[oidCol]);
    const expression = norm(row[preconditionCol]);
    if (normKey(row[enableCol]) !== 'enable' || expression === '') continue;
    if (ref === '') {
      summary.blocked.push({ ref: '', sourceRow, reason: 'CHECK_OID_MISSING' });
      continue;
    }
    const result = classifyAlsTemporalExpression(expression);
    if (result.status === 'temporal') summary.counts[result.temporal.kind] += 1;
    else if (result.status === 'daywindow') summary.daywindow += 1;
    else if (result.status === 'plain') summary.plain += 1;
    else summary.blocked.push({ ref, sourceRow, reason: result.reason });
  }
  return summary;
}

function headerIndexOrMinus1(header: Map<string, number>, names: readonly string[]): number[] {
  return names.map((name) => header.get(name) ?? -1);
}
