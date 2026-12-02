type TokenType =
  | 'number'
  | 'string'
  | 'ident'
  | 'braced_ident'
  | 'op'
  | 'paren'
  | 'comma'
  | 'question'
  | 'colon';

interface Token {
  type: TokenType;
  value: string;
  pos: number;
}

type AstNode =
  | { kind: 'literal'; value: unknown }
  | { kind: 'field'; name: string }
  | { kind: 'unary'; op: '!' | '-' | '+'; arg: AstNode }
  | { kind: 'binary'; op: string; left: AstNode; right: AstNode }
  | { kind: 'ternary'; cond: AstNode; thenBranch: AstNode; elseBranch: AstNode }
  | { kind: 'call'; name: string; args: AstNode[] };

const MAX_AST_DEPTH = 64;

const ALLOWED_FUNCTIONS = new Set([
  'IF',
  'CONCAT',
  'UPPER',
  'LOWER',
  'TRIM',
  'LEN',
  'ROUND',
  'FLOOR',
  'CEIL',
  'ABS',
  'MIN',
  'MAX',
  'SUM',
  'COALESCE',
  'IS_BLANK',
]);

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < expr.length) {
    const ch = expr[i];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Braced field reference: {Field Name}
    if (ch === '{') {
      const end = expr.indexOf('}', i + 1);
      if (end === -1) {
        throw new Error(`Unclosed field reference "{" at position ${i}`);
      }
      const name = expr.slice(i + 1, end).trim();
      if (!name) {
        throw new Error(`Empty field reference "{}" at position ${i}`);
      }
      tokens.push({ type: 'braced_ident', value: name, pos: i });
      i = end + 1;
      continue;
    }

    // String literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let str = '';
      let j = i + 1;
      let closed = false;
      while (j < expr.length) {
        const c = expr[j];
        if (c === '\\' && j + 1 < expr.length) {
          const next = expr[j + 1];
          if (next === 'n') str += '\n';
          else if (next === 't') str += '\t';
          else if (next === 'r') str += '\r';
          else str += next;
          j += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          j++;
          break;
        }
        str += c;
        j++;
      }
      if (!closed) {
        throw new Error(`Unterminated string literal at position ${i}`);
      }
      tokens.push({ type: 'string', value: str, pos: i });
      i = j;
      continue;
    }

    // Number literal (supports decimals and scientific notation like 1e5, 2.5E-3)
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < expr.length && /[0-9]/.test(expr[i + 1]))) {
      let j = i;
      let seenDot = false;
      let seenExp = false;
      while (j < expr.length) {
        const c = expr[j];
        if (c === '.' && !seenDot && !seenExp) {
          seenDot = true;
          j++;
        } else if ((c === 'e' || c === 'E') && !seenExp) {
          const next = expr[j + 1];
          const afterNext = expr[j + 2];
          if (/[0-9]/.test(next ?? '')) {
            seenExp = true;
            j++;
          } else if ((next === '+' || next === '-') && /[0-9]/.test(afterNext ?? '')) {
            seenExp = true;
            j += 2;
          } else {
            break;
          }
        } else if (/[0-9]/.test(c)) {
          j++;
        } else {
          break;
        }
      }
      tokens.push({ type: 'number', value: expr.slice(i, j), pos: i });
      i = j;
      continue;
    }

    // Multi-char operators
    const two = expr.slice(i, i + 2);
    if (two === '==' || two === '!=' || two === '>=' || two === '<=' || two === '&&' || two === '||') {
      tokens.push({ type: 'op', value: two, pos: i });
      i += 2;
      continue;
    }

    if ('+-*/%><!'.includes(ch)) {
      tokens.push({ type: 'op', value: ch, pos: i });
      i++;
      continue;
    }

    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'paren', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === '?') {
      tokens.push({ type: 'question', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === ':') {
      tokens.push({ type: 'colon', value: ch, pos: i });
      i++;
      continue;
    }

    // Identifier
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j])) {
        j++;
      }
      tokens.push({ type: 'ident', value: expr.slice(i, j), pos: i });
      i = j;
      continue;
    }

    throw new Error(`Unexpected character "${ch}" at position ${i} in formula`);
  }

  return tokens;
}

class Parser {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    return this.tokens[this.pos++];
  }

  parse(): AstNode {
    if (this.tokens.length === 0) {
      throw new Error('Formula expression cannot be empty');
    }
    const node = this.parseTernary(0);
    if (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      throw new Error(`Unexpected token "${tok.value}" at position ${tok.pos}`);
    }
    return node;
  }

  private checkDepth(depth: number): void {
    if (depth > MAX_AST_DEPTH) {
      throw new Error('Formula exceeds maximum nesting depth');
    }
  }

  private parseTernary(depth: number): AstNode {
    this.checkDepth(depth);
    const cond = this.parseOr(depth + 1);
    const next = this.peek();
    if (next?.type === 'question') {
      this.consume();
      const thenBranch = this.parseTernary(depth + 1);
      const colon = this.peek();
      if (colon?.type !== 'colon') {
        throw new Error('Expected ":" in ternary expression');
      }
      this.consume();
      const elseBranch = this.parseTernary(depth + 1);
      return { kind: 'ternary', cond, thenBranch, elseBranch };
    }
    return cond;
  }

  private parseOr(depth: number): AstNode {
    this.checkDepth(depth);
    let left = this.parseAnd(depth + 1);
    while (this.peek()?.type === 'op' && this.peek()?.value === '||') {
      const op = this.consume().value;
      const right = this.parseAnd(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseAnd(depth: number): AstNode {
    this.checkDepth(depth);
    let left = this.parseEquality(depth + 1);
    while (this.peek()?.type === 'op' && this.peek()?.value === '&&') {
      const op = this.consume().value;
      const right = this.parseEquality(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseEquality(depth: number): AstNode {
    this.checkDepth(depth);
    let left = this.parseComparison(depth + 1);
    while (
      this.peek()?.type === 'op' &&
      (this.peek()?.value === '==' || this.peek()?.value === '!=')
    ) {
      const op = this.consume().value;
      const right = this.parseComparison(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseComparison(depth: number): AstNode {
    this.checkDepth(depth);
    let left = this.parseAdditive(depth + 1);
    while (
      this.peek()?.type === 'op' &&
      ['>', '>=', '<', '<='].includes(this.peek()!.value)
    ) {
      const op = this.consume().value;
      const right = this.parseAdditive(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseAdditive(depth: number): AstNode {
    this.checkDepth(depth);
    let left = this.parseMultiplicative(depth + 1);
    while (
      this.peek()?.type === 'op' &&
      (this.peek()?.value === '+' || this.peek()?.value === '-')
    ) {
      const op = this.consume().value;
      const right = this.parseMultiplicative(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseMultiplicative(depth: number): AstNode {
    this.checkDepth(depth);
    let left = this.parseUnary(depth + 1);
    while (
      this.peek()?.type === 'op' &&
      ['*', '/', '%'].includes(this.peek()!.value)
    ) {
      const op = this.consume().value;
      const right = this.parseUnary(depth + 1);
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseUnary(depth: number): AstNode {
    this.checkDepth(depth);
    const next = this.peek();
    if (next?.type === 'op' && (next.value === '!' || next.value === '-' || next.value === '+')) {
      const op = this.consume().value as '!' | '-' | '+';
      const arg = this.parseUnary(depth + 1);
      return { kind: 'unary', op, arg };
    }
    return this.parsePrimary(depth + 1);
  }

  private parsePrimary(depth: number): AstNode {
    this.checkDepth(depth);
    const tok = this.peek();
    if (!tok) {
      throw new Error('Unexpected end of formula expression');
    }

    if (tok.type === 'number') {
      this.consume();
      return { kind: 'literal', value: Number(tok.value) };
    }

    if (tok.type === 'string') {
      this.consume();
      return { kind: 'literal', value: tok.value };
    }

    if (tok.type === 'braced_ident') {
      this.consume();
      return { kind: 'field', name: tok.value };
    }

    if (tok.type === 'paren' && tok.value === '(') {
      this.consume();
      const inner = this.parseTernary(depth + 1);
      const closing = this.peek();
      if (closing?.type !== 'paren' || closing.value !== ')') {
        throw new Error(`Expected ")" to match "(" at position ${tok.pos}`);
      }
      this.consume();
      return inner;
    }

    if (tok.type === 'ident') {
      this.consume();
      const lower = tok.value.toLowerCase();

      if (this.peek()?.type === 'paren' && this.peek()?.value === '(') {
        const fnName = tok.value.toUpperCase();
        if (!ALLOWED_FUNCTIONS.has(fnName)) {
          throw new Error(`Unsupported formula function "${tok.value}"`);
        }
        this.consume(); // '('
        const args: AstNode[] = [];
        if (!(this.peek()?.type === 'paren' && this.peek()?.value === ')')) {
          while (true) {
            args.push(this.parseTernary(depth + 1));
            if (this.peek()?.type === 'comma') {
              this.consume();
              continue;
            }
            break;
          }
        }
        const closing = this.peek();
        if (closing?.type !== 'paren' || closing.value !== ')') {
          throw new Error(`Expected ")" after arguments of ${fnName}()`);
        }
        this.consume();
        return { kind: 'call', name: fnName, args };
      }

      if (lower === 'true') return { kind: 'literal', value: true };
      if (lower === 'false') return { kind: 'literal', value: false };
      if (lower === 'null') return { kind: 'literal', value: null };
      return { kind: 'field', name: tok.value };
    }

    throw new Error(`Unexpected token "${tok.value}" at position ${tok.pos}`);
  }
}

function toNumeric(val: unknown): number {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (typeof val === 'boolean') return val ? 1 : 0;
  const num = Number(val);
  return Number.isFinite(num) ? num : 0;
}

function flattenNumericArgs(args: unknown[]): number[] {
  const out: number[] = [];
  for (const arg of args) {
    if (Array.isArray(arg)) {
      for (const item of arg) {
        if (item !== null && item !== undefined && item !== '') {
          const n = Number(item);
          if (Number.isFinite(n)) out.push(n);
        }
      }
    } else if (arg !== null && arg !== undefined && arg !== '') {
      const n = Number(arg);
      if (Number.isFinite(n)) out.push(n);
    }
  }
  return out;
}

function isBlank(val: unknown): boolean {
  if (val === null || val === undefined) return true;
  if (typeof val === 'string') return val.trim() === '';
  if (Array.isArray(val)) return val.length === 0;
  return false;
}

function evalAst(node: AstNode, row: Record<string, unknown>): unknown {
  switch (node.kind) {
    case 'literal':
      return node.value;
    case 'field':
      return Object.hasOwn(row, node.name) ? (row[node.name] ?? null) : null;
    case 'unary': {
      const val = evalAst(node.arg, row);
      if (node.op === '!') return !val;
      if (node.op === '-') return -toNumeric(val);
      return +toNumeric(val);
    }
    case 'ternary': {
      const cond = evalAst(node.cond, row);
      return cond ? evalAst(node.thenBranch, row) : evalAst(node.elseBranch, row);
    }
    case 'binary': {
      if (node.op === '&&') {
        const l = evalAst(node.left, row);
        return l ? evalAst(node.right, row) : l;
      }
      if (node.op === '||') {
        const l = evalAst(node.left, row);
        return l ? l : evalAst(node.right, row);
      }

      const left = evalAst(node.left, row);
      const right = evalAst(node.right, row);

      switch (node.op) {
        case '+': {
          if (typeof left === 'string' || typeof right === 'string') {
            return `${left ?? ''}${right ?? ''}`;
          }
          return toNumeric(left) + toNumeric(right);
        }
        case '-':
          return toNumeric(left) - toNumeric(right);
        case '*':
          return toNumeric(left) * toNumeric(right);
        case '/': {
          const denom = toNumeric(right);
          return denom === 0 ? null : toNumeric(left) / denom;
        }
        case '%': {
          const denom = toNumeric(right);
          return denom === 0 ? null : toNumeric(left) % denom;
        }
        case '==': {
          if (left === null || left === undefined || right === null || right === undefined) {
            return (left === null || left === undefined) && (right === null || right === undefined);
          }
          if (typeof left === 'boolean' && typeof right === 'number') {
            return (left ? 1 : 0) === right;
          }
          if (typeof left === 'number' && typeof right === 'boolean') {
            return left === (right ? 1 : 0);
          }
          return left === right;
        }
        case '!=': {
          if (left === null || left === undefined || right === null || right === undefined) {
            return !((left === null || left === undefined) && (right === null || right === undefined));
          }
          if (typeof left === 'boolean' && typeof right === 'number') {
            return (left ? 1 : 0) !== right;
          }
          if (typeof left === 'number' && typeof right === 'boolean') {
            return left !== (right ? 1 : 0);
          }
          return left !== right;
        }
        case '>':
          if (left === null || left === undefined || right === null || right === undefined) return false;
          return (left as number | string) > (right as number | string);
        case '>=':
          if (left === null || left === undefined || right === null || right === undefined) return false;
          return (left as number | string) >= (right as number | string);
        case '<':
          if (left === null || left === undefined || right === null || right === undefined) return false;
          return (left as number | string) < (right as number | string);
        case '<=':
          if (left === null || left === undefined || right === null || right === undefined) return false;
          return (left as number | string) <= (right as number | string);
        default:
          throw new Error(`Unsupported binary operator "${node.op}"`);
      }
    }
    case 'call': {
      if (node.name === 'IF') {
        if (node.args.length < 2 || node.args.length > 3) {
          throw new Error('IF() requires 2 or 3 arguments');
        }
        const cond = evalAst(node.args[0], row);
        if (cond) {
          return evalAst(node.args[1], row);
        }
        return node.args[2] ? evalAst(node.args[2], row) : null;
      }

      const args = node.args.map((a) => evalAst(a, row));
      switch (node.name) {
        case 'CONCAT':
          return args.map((v) => (v === null || v === undefined ? '' : String(v))).join('');
        case 'UPPER':
          return args[0] === null || args[0] === undefined ? '' : String(args[0]).toUpperCase();
        case 'LOWER':
          return args[0] === null || args[0] === undefined ? '' : String(args[0]).toLowerCase();
        case 'TRIM':
          return args[0] === null || args[0] === undefined ? '' : String(args[0]).trim();
        case 'LEN': {
          const v = args[0];
          if (v === null || v === undefined) return 0;
          if (Array.isArray(v)) return v.length;
          return String(v).length;
        }
        case 'ROUND': {
          const num = toNumeric(args[0]);
          const decimals = args[1] !== undefined ? Math.max(0, Math.min(10, Math.trunc(toNumeric(args[1])))) : 0;
          const factor = 10 ** decimals;
          return Math.round(num * factor) / factor;
        }
        case 'FLOOR':
          return Math.floor(toNumeric(args[0]));
        case 'CEIL':
          return Math.ceil(toNumeric(args[0]));
        case 'ABS':
          return Math.abs(toNumeric(args[0]));
        case 'SUM':
          return flattenNumericArgs(args).reduce((acc, n) => acc + n, 0);
        case 'MIN': {
          const nums = flattenNumericArgs(args);
          return nums.length === 0 ? null : Math.min(...nums);
        }
        case 'MAX': {
          const nums = flattenNumericArgs(args);
          return nums.length === 0 ? null : Math.max(...nums);
        }
        case 'COALESCE': {
          for (const item of args) {
            if (item !== null && item !== undefined) return item;
          }
          return null;
        }
        case 'IS_BLANK':
          return isBlank(args[0]);
        default:
          throw new Error(`Unsupported formula function "${node.name}"`);
      }
    }
  }
}

function collectAstFieldRefs(node: AstNode, out: Set<string>): void {
  switch (node.kind) {
    case 'field':
      out.add(node.name);
      return;
    case 'unary':
      collectAstFieldRefs(node.arg, out);
      return;
    case 'binary':
      collectAstFieldRefs(node.left, out);
      collectAstFieldRefs(node.right, out);
      return;
    case 'ternary':
      collectAstFieldRefs(node.cond, out);
      collectAstFieldRefs(node.thenBranch, out);
      collectAstFieldRefs(node.elseBranch, out);
      return;
    case 'call':
      for (const arg of node.args) {
        collectAstFieldRefs(arg, out);
      }
      return;
  }
}

export function extractFormulaFieldRefs(expression: string): Set<string> {
  const tokens = tokenize(expression);
  const ast = new Parser(tokens).parse();
  const refs = new Set<string>();
  collectAstFieldRefs(ast, refs);
  return refs;
}

export function renameFormulaFieldRef(
  expression: string,
  oldName: string,
  newName: string,
): string {
  // Rewrite string-safe braced refs `{oldName}` and unbraced identifier field refs
  let out = '';
  let i = 0;
  while (i < expression.length) {
    const ch = expression[i];
    if (ch === '"' || ch === '\'') {
      const quote = ch;
      let j = i + 1;
      while (j < expression.length) {
        if (expression[j] === '\\' && j + 1 < expression.length) {
          j += 2;
          continue;
        }
        if (expression[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      out += expression.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '{') {
      const end = expression.indexOf('}', i + 1);
      if (end !== -1) {
        const inner = expression.slice(i + 1, end).trim();
        out += inner === oldName ? `{${newName}}` : expression.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < expression.length && /[A-Za-z0-9_]/.test(expression[j])) {
        j++;
      }
      const word = expression.slice(i, j);
      // Do not rewrite function calls (followed by '(') or true/false/null literals
      let k = j;
      while (k < expression.length && /\s/.test(expression[k])) k++;
      const isCall = expression[k] === '(';
      const isLiteral = word === 'true' || word === 'false' || word === 'null';
      if (!isCall && !isLiteral && word === oldName) {
        out += newName;
      } else {
        out += word;
      }
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function validateFormula(expression: string): void {
  const tokens = tokenize(expression);
  new Parser(tokens).parse();
}

export function evaluateFormula(
  expression: string,
  row: Record<string, unknown>,
): unknown {
  const tokens = tokenize(expression);
  const ast = new Parser(tokens).parse();
  return evalAst(ast, row);
}
