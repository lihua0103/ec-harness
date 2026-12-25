/** EL-09/DEC1A 受限谓词规范化与比对：只覆盖 el-09-explicit-decisions.sql 的 CHECK 与局部索引谓词语法子集。
 *
 *  不是泛 SQL 解析器：只识别列、btrim(列)、字符串/整数常量、=、<>、>=、~、IS [NOT] NULL、
 *  IN 列表与 PG 反解析的 = ANY (ARRAY[...])、AND/OR 与括号；其它一切构造（其它函数、其它 cast、
 *  其它运算符、true 常量、子查询等）一律拒绝，返回 null。两侧表达式解析为同一规范结构后比对：
 *  字面量保留原大小写与字符，AND/OR 结合律等价、冗余括号忽略，布尔与或分组不可互换。
 *  已知转写仅：IN (...) ↔ = ANY (ARRAY[...]::text[])（ARRAY 可带 ::text[]）、字符串常量 ::text。 */

type PredicateToken =
  | { kind: 'word'; text: string }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: string }
  | { kind: 'symbol'; text: string };

const KEYWORDS = new Set(['AND', 'OR', 'IS', 'NULL', 'NOT', 'IN', 'ANY', 'ARRAY']);

const isKeyword = (text: string): boolean => KEYWORDS.has(text.toUpperCase());

const tokenizePredicate = (text: string): PredicateToken[] | null => {
  const tokens: PredicateToken[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index] as string;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = index + 1;
      while (end < text.length && /[A-Za-z0-9_]/.test(text[end] as string)) end += 1;
      tokens.push({ kind: 'word', text: text.slice(index, end) });
      index = end;
      continue;
    }
    if (/[0-9]/.test(char)) {
      let end = index + 1;
      while (end < text.length && /[0-9]/.test(text[end] as string)) end += 1;
      if (end < text.length && /[A-Za-z0-9_.]/.test(text[end] as string)) return null;
      tokens.push({ kind: 'number', value: text.slice(index, end) });
      index = end;
      continue;
    }
    if (char === "'") {
      let value = '';
      let end = index + 1;
      let closed = false;
      while (end < text.length) {
        const current = text[end] as string;
        if (current === "'") {
          if (text[end + 1] === "'") {
            value += "'";
            end += 2;
            continue;
          }
          closed = true;
          end += 1;
          break;
        }
        value += current;
        end += 1;
      }
      if (!closed) return null;
      tokens.push({ kind: 'string', value });
      index = end;
      continue;
    }
    const pair = text.slice(index, index + 2);
    if (pair === '<>' || pair === '>=' || pair === '::') {
      tokens.push({ kind: 'symbol', text: pair });
      index += 2;
      continue;
    }
    if ('=~(),[]'.includes(char)) {
      tokens.push({ kind: 'symbol', text: char });
      index += 1;
      continue;
    }
    return null;
  }
  return tokens;
};

type PredicateOperand =
  | { kind: 'column'; name: string }
  | { kind: 'text'; value: string }
  | { kind: 'integer'; value: string }
  | { kind: 'btrim'; column: string };

type PredicateNode =
  | { kind: 'or'; items: PredicateNode[] }
  | { kind: 'and'; items: PredicateNode[] }
  | { kind: 'compare'; op: string; left: PredicateOperand; right: PredicateOperand }
  | { kind: 'in'; column: string; values: string[] }
  | { kind: 'null'; column: string; negated: boolean };

const flatten = (items: readonly PredicateNode[], kind: 'and' | 'or'): PredicateNode[] => {
  const flat: PredicateNode[] = [];
  for (const item of items) {
    if (item.kind === kind) flat.push(...item.items);
    else flat.push(item);
  }
  return flat;
};

const isWord = (token: PredicateToken | undefined, word: string): boolean =>
  token !== undefined && token.kind === 'word' && token.text.toUpperCase() === word;

class PredicateParser {
  private pos = 0;

  constructor(private readonly tokens: readonly PredicateToken[]) {}

  parseExpression(): PredicateNode | null {
    const node = this.parseOr();
    if (node === null) return null;
    if (this.pos !== this.tokens.length) return null;
    return node;
  }

  private parseOr(): PredicateNode | null {
    const first = this.parseAnd();
    if (first === null) return null;
    const items: PredicateNode[] = [first];
    while (this.consumeWord('OR')) {
      const next = this.parseAnd();
      if (next === null) return null;
      items.push(next);
    }
    return items.length === 1 ? (items[0] as PredicateNode) : { kind: 'or', items: flatten(items, 'or') };
  }

  private parseAnd(): PredicateNode | null {
    const first = this.parseAtom();
    if (first === null) return null;
    const items: PredicateNode[] = [first];
    while (this.consumeWord('AND')) {
      const next = this.parseAtom();
      if (next === null) return null;
      items.push(next);
    }
    return items.length === 1 ? (items[0] as PredicateNode) : { kind: 'and', items: flatten(items, 'and') };
  }

  private parseAtom(): PredicateNode | null {
    if (this.consumeSymbol('(')) {
      const node = this.parseOr();
      if (node === null) return null;
      if (!this.consumeSymbol(')')) return null;
      return node;
    }
    return this.parsePredicate();
  }

  private parsePredicate(): PredicateNode | null {
    const token = this.peek();
    if (token === undefined || token.kind !== 'word' || isKeyword(token.text)) return null;
    if (isWord(token, 'BTRIM') && this.isSymbolAt(1, '(')) {
      const left = this.parseFunctionOperand();
      if (left === null) return null;
      const op = this.parseComparisonOperator();
      if (op === null) return null;
      const right = this.parseOperand();
      if (right === null) return null;
      return { kind: 'compare', op, left, right };
    }
    const column = token.text;
    this.pos += 1;
    if (this.consumeWord('IS')) {
      const negated = this.consumeWord('NOT');
      if (!this.consumeWord('NULL')) return null;
      return { kind: 'null', column, negated };
    }
    if (this.consumeWord('IN')) {
      const values = this.parseLiteralList();
      return values === null ? null : { kind: 'in', column, values };
    }
    if (this.isSymbolAt(0, '=') && isWord(this.tokenAt(1), 'ANY')) {
      this.pos += 2;
      const values = this.parseAnyArray();
      return values === null ? null : { kind: 'in', column, values };
    }
    const op = this.parseComparisonOperator();
    if (op === null) return null;
    const right = this.parseOperand();
    if (right === null) return null;
    return { kind: 'compare', op, left: { kind: 'column', name: column }, right };
  }

  private parseFunctionOperand(): PredicateOperand | null {
    if (!this.consumeWord('BTRIM')) return null;
    if (!this.consumeSymbol('(')) return null;
    const token = this.peek();
    if (token === undefined || token.kind !== 'word' || isKeyword(token.text)) return null;
    this.pos += 1;
    if (!this.consumeSymbol(')')) return null;
    if (this.peekSymbol('::')) return null;
    return { kind: 'btrim', column: token.text };
  }

  private parseComparisonOperator(): string | null {
    const token = this.peek();
    if (token === undefined || token.kind !== 'symbol') return null;
    if (token.text === '=' || token.text === '<>' || token.text === '>=' || token.text === '~') {
      this.pos += 1;
      return token.text;
    }
    return null;
  }

  private parseOperand(): PredicateOperand | null {
    const token = this.peek();
    if (token === undefined) return null;
    if (token.kind === 'string') {
      this.pos += 1;
      if (this.consumeSymbol('::')) {
        if (!this.consumeWord('TEXT')) return null;
      }
      return { kind: 'text', value: token.value };
    }
    if (token.kind === 'number') {
      this.pos += 1;
      if (this.peekSymbol('::')) return null;
      return { kind: 'integer', value: token.value };
    }
    if (token.kind === 'word' && !isKeyword(token.text)) {
      if (isWord(token, 'BTRIM') && this.isSymbolAt(1, '(')) return this.parseFunctionOperand();
      this.pos += 1;
      return { kind: 'column', name: token.text };
    }
    return null;
  }

  private parseLiteralList(): string[] | null {
    if (!this.consumeSymbol('(')) return null;
    const values: string[] = [];
    for (;;) {
      const value = this.parseTextLiteral();
      if (value === null) return null;
      values.push(value);
      if (!this.consumeSymbol(',')) break;
    }
    if (!this.consumeSymbol(')')) return null;
    return values;
  }

  private parseAnyArray(): string[] | null {
    if (!this.consumeSymbol('(')) return null;
    if (!this.consumeWord('ARRAY')) return null;
    if (!this.consumeSymbol('[')) return null;
    const values: string[] = [];
    for (;;) {
      const value = this.parseTextLiteral();
      if (value === null) return null;
      values.push(value);
      if (!this.consumeSymbol(',')) break;
    }
    if (!this.consumeSymbol(']')) return null;
    if (this.consumeSymbol('::')) {
      if (!this.consumeWord('TEXT')) return null;
      if (!this.consumeSymbol('[') || !this.consumeSymbol(']')) return null;
    }
    if (!this.consumeSymbol(')')) return null;
    return values;
  }

  private parseTextLiteral(): string | null {
    const token = this.peek();
    if (token === undefined || token.kind !== 'string') return null;
    this.pos += 1;
    if (this.consumeSymbol('::')) {
      if (!this.consumeWord('TEXT')) return null;
    }
    return token.value;
  }

  private peek(): PredicateToken | undefined {
    return this.tokens[this.pos];
  }

  private tokenAt(offset: number): PredicateToken | undefined {
    return this.tokens[this.pos + offset];
  }

  private peekSymbol(symbol: string): boolean {
    return this.isSymbolAt(0, symbol);
  }

  private isSymbolAt(offset: number, symbol: string): boolean {
    const token = this.tokenAt(offset);
    return token !== undefined && token.kind === 'symbol' && token.text === symbol;
  }

  private consumeSymbol(symbol: string): boolean {
    if (!this.peekSymbol(symbol)) return false;
    this.pos += 1;
    return true;
  }

  private consumeWord(word: string): boolean {
    if (!isWord(this.peek(), word)) return false;
    this.pos += 1;
    return true;
  }
}

const parseCanonical = (text: string): PredicateNode | null => {
  if (typeof text !== 'string') return null;
  const tokens = tokenizePredicate(text);
  if (tokens === null) return null;
  return new PredicateParser(tokens).parseExpression();
};

/** 受限语法下解析规范结构；无法解析（未知构造）返回 null。 */
export const canonicalExplicitDecisionPredicate = (text: string): string | null => {
  const node = parseCanonical(text);
  return node === null ? null : JSON.stringify(node);
};

/** 期望（迁移源语法）与实际（PG 反解析）两侧均须可解析且规范结构一致；任一侧未知即 false。 */
export const explicitDecisionPredicateMatches = (expected: string, actual: string): boolean => {
  const expectedCanonical = canonicalExplicitDecisionPredicate(expected);
  if (expectedCanonical === null) return false;
  const actualCanonical = canonicalExplicitDecisionPredicate(actual);
  return actualCanonical !== null && expectedCanonical === actualCanonical;
};
