import type { SqlParam } from './sqlDriver.js';
import type { FilterCondition } from '../types.js';

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function validateIdentifier(
  name: string,
  options?: { allowInternal?: boolean },
): string {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(
      `Invalid SQL identifier "${name}". Use 1-64 alphanumeric/underscore characters starting with a letter or underscore.`,
    );
  }
  const lower = name.toLowerCase();
  if (lower.startsWith('sqlite_')) {
    throw new Error(`Reserved SQLite identifier is not allowed: "${name}".`);
  }
  if (
    !options?.allowInternal &&
    (lower.startsWith('_mcp_') || lower.startsWith('_cf_') || lower.startsWith('cf_agent'))
  ) {
    throw new Error(`Internal MCP/Cloudflare table or column identifier is not allowed: "${name}".`);
  }
  return name;
}

export function quoteIdent(name: string, options?: { allowInternal?: boolean }): string {
  const safe = validateIdentifier(name, options);
  return `"${safe}"`;
}

export function toSqlValue(value: unknown): SqlParam {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'bigint') {
    return value;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  return JSON.stringify(value);
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export function buildSqlWhere(
  filters: FilterCondition[],
  allowedColumns?: Set<string>,
): { clause: string; params: SqlParam[] } {
  if (filters.length === 0) {
    return { clause: '', params: [] };
  }

  const parts: string[] = [];
  const params: SqlParam[] = [];

  for (const filter of filters) {
    const col = validateIdentifier(filter.column);
    if (allowedColumns && !allowedColumns.has(col)) {
      throw new Error(`Unknown column "${col}" in filter.`);
    }
    const quoted = `"${col}"`;

    switch (filter.operator) {
      case 'eq': {
        if (filter.value === null || filter.value === undefined) {
          parts.push(`${quoted} IS NULL`);
        } else {
          parts.push(`${quoted} = ?`);
          params.push(toSqlValue(filter.value));
        }
        break;
      }
      case 'neq': {
        if (filter.value === null || filter.value === undefined) {
          parts.push(`${quoted} IS NOT NULL`);
        } else {
          parts.push(`(${quoted} != ? OR ${quoted} IS NULL)`);
          params.push(toSqlValue(filter.value));
        }
        break;
      }
      case 'gt': {
        parts.push(`${quoted} > ?`);
        params.push(toSqlValue(filter.value));
        break;
      }
      case 'gte': {
        parts.push(`${quoted} >= ?`);
        params.push(toSqlValue(filter.value));
        break;
      }
      case 'lt': {
        parts.push(`${quoted} < ?`);
        params.push(toSqlValue(filter.value));
        break;
      }
      case 'lte': {
        parts.push(`${quoted} <= ?`);
        params.push(toSqlValue(filter.value));
        break;
      }
      case 'contains': {
        const text = String(filter.value ?? '');
        parts.push(`${quoted} LIKE ? ESCAPE '\\'`);
        params.push(`%${escapeLikePattern(text)}%`);
        break;
      }
      case 'starts_with': {
        const text = String(filter.value ?? '');
        parts.push(`${quoted} LIKE ? ESCAPE '\\'`);
        params.push(`${escapeLikePattern(text)}%`);
        break;
      }
      case 'ends_with': {
        const text = String(filter.value ?? '');
        parts.push(`${quoted} LIKE ? ESCAPE '\\'`);
        params.push(`%${escapeLikePattern(text)}`);
        break;
      }
      case 'in': {
        if (!Array.isArray(filter.value)) {
          throw new Error(`Operator "in" for column "${col}" requires an array value.`);
        }
        if (filter.value.length === 0) {
          parts.push('1 = 0');
        } else {
          const placeholders = filter.value.map(() => '?').join(', ');
          parts.push(`${quoted} IN (${placeholders})`);
          for (const item of filter.value) {
            params.push(toSqlValue(item));
          }
        }
        break;
      }
      case 'not_in': {
        if (!Array.isArray(filter.value)) {
          throw new Error(`Operator "not_in" for column "${col}" requires an array value.`);
        }
        if (filter.value.length === 0) {
          parts.push('1 = 1');
        } else {
          const placeholders = filter.value.map(() => '?').join(', ');
          parts.push(`(${quoted} NOT IN (${placeholders}) OR ${quoted} IS NULL)`);
          for (const item of filter.value) {
            params.push(toSqlValue(item));
          }
        }
        break;
      }
      case 'is_null': {
        parts.push(`${quoted} IS NULL`);
        break;
      }
      case 'is_not_null': {
        parts.push(`${quoted} IS NOT NULL`);
        break;
      }
    }
  }

  return {
    clause: `WHERE ${parts.join(' AND ')}`,
    params,
  };
}

interface SqlToken {
  type: 'word' | 'string' | 'quoted_ident' | 'punct';
  value: string;
}

const DISALLOWED_SQL_KEYWORDS = new Set([
  'insert',
  'update',
  'delete',
  'replace',
  'create',
  'drop',
  'alter',
  'attach',
  'detach',
  'vacuum',
  'reindex',
  'begin',
  'commit',
  'rollback',
  'savepoint',
  'release',
  'analyze',
  'load_extension',
]);

const RESERVED_TABLE_PATTERNS = [
  /^_mcp_/i,
  /^_cf_/i,
  /^cf_agent/i,
  /^sqlite_/i,
  /^pragma_/i,
];

function isReservedIdentifierOrLiteral(name: string): boolean {
  return RESERVED_TABLE_PATTERNS.some((re) => re.test(name.trim()));
}

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];

    // Whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment -- ... \n
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') {
        i++;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) {
        throw new Error('Unclosed block comment in SQL query.');
      }
      i = end + 2;
      continue;
    }

    // Single-quoted string literal '...' (with '' escapes)
    if (ch === '\'') {
      let val = '';
      i++;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '\'') {
          if (sql[i + 1] === '\'') {
            val += '\'';
            i += 2;
            continue;
          }
          closed = true;
          i++;
          break;
        }
        val += sql[i];
        i++;
      }
      if (!closed) {
        throw new Error('Unclosed string literal in SQL query.');
      }
      tokens.push({ type: 'string', value: val });
      continue;
    }

    // Double-quoted or backtick identifier
    if (ch === '"' || ch === '`') {
      const quote = ch;
      let val = '';
      i++;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            val += quote;
            i += 2;
            continue;
          }
          closed = true;
          i++;
          break;
        }
        val += sql[i];
        i++;
      }
      if (!closed) {
        throw new Error('Unclosed quoted identifier in SQL query.');
      }
      tokens.push({ type: 'quoted_ident', value: val });
      continue;
    }

    // Bracket-quoted identifier [...]
    if (ch === '[') {
      const end = sql.indexOf(']', i + 1);
      if (end === -1) {
        throw new Error('Unclosed bracketed identifier in SQL query.');
      }
      tokens.push({ type: 'quoted_ident', value: sql.slice(i + 1, end) });
      i = end + 1;
      continue;
    }

    // Word (keyword, unquoted identifier, or number)
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let start = i;
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) {
        i++;
      }
      tokens.push({ type: 'word', value: sql.slice(start, i) });
      continue;
    }

    // Single-character punctuation
    tokens.push({ type: 'punct', value: ch });
    i++;
  }

  return tokens;
}

export function assertReadOnlySql(sql: string): void {
  const tokens = tokenizeSql(sql);
  if (tokens.length === 0) {
    throw new Error('SQL query cannot be empty.');
  }

  // Allow at most one trailing semicolon
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === 'punct' && tokens[i].value === ';') {
      if (i !== tokens.length - 1) {
        throw new Error('Multiple SQL statements are not allowed in read-only queries.');
      }
    }
  }

  const effectiveTokens =
    tokens[tokens.length - 1]?.type === 'punct' && tokens[tokens.length - 1]?.value === ';'
      ? tokens.slice(0, -1)
      : tokens;

  if (effectiveTokens.length === 0) {
    throw new Error('SQL query cannot be empty.');
  }

  const first = effectiveTokens[0];
  if (first.type !== 'word') {
    throw new Error(
      'Only read-only SELECT, WITH, EXPLAIN, or PRAGMA table_info/table_list queries are allowed.',
    );
  }

  const firstLower = first.value.toLowerCase();
  if (firstLower === 'pragma') {
    // Allow only PRAGMA table_info(<tableName>) or PRAGMA table_list
    const target = effectiveTokens[1];
    if (!target || target.type !== 'word') {
      throw new Error(
        'Only read-only SELECT, WITH, EXPLAIN, or PRAGMA table_info/table_list queries are allowed.',
      );
    }
    const pragmaName = target.value.toLowerCase();
    if (pragmaName !== 'table_info' && pragmaName !== 'table_list') {
      throw new Error(
        'Only read-only SELECT, WITH, EXPLAIN, or PRAGMA table_info/table_list queries are allowed.',
      );
    }
    if (effectiveTokens.some((t) => t.type === 'punct' && t.value === '=')) {
      throw new Error('Mutating PRAGMA assignments are not allowed.');
    }
    if (pragmaName === 'table_info') {
      const openParen = effectiveTokens[2];
      const argToken = effectiveTokens[3];
      const closeParen = effectiveTokens[4];
      if (
        openParen?.type !== 'punct' ||
        openParen.value !== '(' ||
        !argToken ||
        closeParen?.type !== 'punct' ||
        closeParen.value !== ')' ||
        effectiveTokens.length !== 5
      ) {
        throw new Error('PRAGMA table_info requires a single table argument.');
      }
      if (isReservedIdentifierOrLiteral(argToken.value)) {
        throw new Error('Direct SQL access to internal _mcp_* or catalog tables is not allowed.');
      }
    } else if (effectiveTokens.length !== 2 && !(effectiveTokens.length === 4 && effectiveTokens[2]?.value === '(' && effectiveTokens[3]?.value === ')')) {
      throw new Error('Invalid PRAGMA table_list syntax.');
    }
    return;
  }

  if (firstLower !== 'select' && firstLower !== 'with' && firstLower !== 'explain') {
    throw new Error(
      'Only read-only SELECT, WITH, EXPLAIN, or PRAGMA table_info/table_list queries are allowed.',
    );
  }

  for (let i = 0; i < effectiveTokens.length; i++) {
    const token = effectiveTokens[i];
    if (token.type === 'word') {
      const lower = token.value.toLowerCase();
      if (DISALLOWED_SQL_KEYWORDS.has(lower) || (i > 0 && lower === 'pragma')) {
        throw new Error(
          `Write or administrative SQL keyword "${token.value.toUpperCase()}" is not allowed in read-only queries.`,
        );
      }
      if (isReservedIdentifierOrLiteral(token.value)) {
        throw new Error('Direct SQL access to internal _mcp_* or catalog tables is not allowed.');
      }
    } else if (token.type === 'quoted_ident') {
      if (isReservedIdentifierOrLiteral(token.value)) {
        throw new Error('Direct SQL access to internal _mcp_* or catalog tables is not allowed.');
      }
    } else if (token.type === 'string') {
      const prev = effectiveTokens[i - 1];
      const prev2 = effectiveTokens[i - 2];
      if (
        prev?.type === 'punct' &&
        prev.value === '(' &&
        prev2?.type === 'word' &&
        /^pragma_/i.test(prev2.value) &&
        isReservedIdentifierOrLiteral(token.value)
      ) {
        throw new Error('Direct SQL access to internal _mcp_* or catalog tables is not allowed.');
      }
    }
  }
}

export function isPragmaTableListQuery(sql: string): boolean {
  try {
    const tokens = tokenizeSql(sql);
    const effective =
      tokens.length > 0 &&
      tokens[tokens.length - 1].type === 'punct' &&
      tokens[tokens.length - 1].value === ';'
        ? tokens.slice(0, -1)
        : tokens;
    if (
      effective.length < 2 ||
      effective[0]?.type !== 'word' ||
      effective[0].value.toUpperCase() !== 'PRAGMA'
    ) {
      return false;
    }
    if (effective[1]?.type === 'word' && effective[1].value.toUpperCase() === 'TABLE_LIST') {
      return true;
    }
    if (
      effective.length >= 4 &&
      effective[1]?.type === 'word' &&
      effective[2]?.type === 'punct' &&
      effective[2].value === '.' &&
      effective[3]?.type === 'word' &&
      effective[3].value.toUpperCase() === 'TABLE_LIST'
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const FROM_STOP_WORDS = new Set([
  'where',
  'group',
  'having',
  'order',
  'limit',
  'offset',
  'window',
  'values',
  'set',
  'on',
  'using',
  'union',
  'intersect',
  'except',
  'join',
  'inner',
  'left',
  'right',
  'full',
  'cross',
  'natural',
]);

export function extractSqlReferencedTables(sql: string): string[] {
  const tokens = tokenizeSql(sql);
  const effective =
    tokens.length > 0 &&
    tokens[tokens.length - 1].type === 'punct' &&
    tokens[tokens.length - 1].value === ';'
      ? tokens.slice(0, -1)
      : tokens;

  // 1. Collect CTE names defined at top level: WITH [RECURSIVE] cte AS (...), cte2 AS (...)
  const cteNames = new Set<string>();
  if (effective[0]?.type === 'word' && effective[0].value.toLowerCase() === 'with') {
    let i = 1;
    if (effective[i]?.type === 'word' && effective[i].value.toLowerCase() === 'recursive') {
      i++;
    }
    while (i < effective.length) {
      const nameTok = effective[i];
      if (!nameTok || (nameTok.type !== 'word' && nameTok.type !== 'quoted_ident')) {
        break;
      }
      i++;
      // Optional column list cte(a, b)
      if (effective[i]?.type === 'punct' && effective[i].value === '(') {
        let pDepth = 1;
        i++;
        while (i < effective.length && pDepth > 0) {
          if (effective[i].type === 'punct' && effective[i].value === '(') pDepth++;
          else if (effective[i].type === 'punct' && effective[i].value === ')') pDepth--;
          i++;
        }
      }
      if (effective[i]?.type === 'word' && effective[i].value.toLowerCase() === 'as') {
        cteNames.add(nameTok.value.toLowerCase());
        i++;
        if (effective[i]?.type === 'word' && (effective[i].value.toLowerCase() === 'materialized' || effective[i].value.toLowerCase() === 'not')) {
          while (i < effective.length && !(effective[i].type === 'punct' && effective[i].value === '(')) {
            i++;
          }
        }
        if (effective[i]?.type === 'punct' && effective[i].value === '(') {
          let pDepth = 1;
          i++;
          while (i < effective.length && pDepth > 0) {
            if (effective[i].type === 'punct' && effective[i].value === '(') pDepth++;
            else if (effective[i].type === 'punct' && effective[i].value === ')') pDepth--;
            i++;
          }
        }
        if (effective[i]?.type === 'punct' && effective[i].value === ',') {
          i++;
          continue;
        }
      }
      break;
    }
  }

  const referenced = new Set<string>();

  const readTableIdent = (
    startIdx: number,
  ): { name?: string; schemaQualified?: boolean; nextIdx: number } => {
    const t0 = effective[startIdx];
    if (!t0) return { nextIdx: startIdx };
    if (t0.type === 'punct' && t0.value === '(') {
      return { nextIdx: startIdx };
    }
    if (t0.type !== 'word' && t0.type !== 'quoted_ident' && t0.type !== 'string') {
      return { nextIdx: startIdx };
    }
    // schema.table -> reject non-main schemas and flag schema qualification so CTEs cannot shadow real tables
    if (
      effective[startIdx + 1]?.type === 'punct' &&
      effective[startIdx + 1].value === '.' &&
      effective[startIdx + 2] &&
      (effective[startIdx + 2].type === 'word' || effective[startIdx + 2].type === 'quoted_ident')
    ) {
      const schemaName = t0.value.toLowerCase();
      if (schemaName !== 'main' && schemaName !== 'temp') {
        throw new Error(`Schema "${t0.value}" is not allowed in read-only SQL queries.`);
      }
      return {
        name: effective[startIdx + 2].value,
        schemaQualified: true,
        nextIdx: startIdx + 3,
      };
    }
    return { name: t0.value, schemaQualified: false, nextIdx: startIdx + 1 };
  };

  const skipParenBlock = (openIdx: number): number => {
    let depth = 1;
    let p = openIdx + 1;
    while (p < effective.length && depth > 0) {
      if (effective[p].type === 'punct' && effective[p].value === '(') depth++;
      else if (effective[p].type === 'punct' && effective[p].value === ')') depth--;
      p++;
    }
    return p;
  };

  const FROM_ARG_FUNCS = new Set(['trim', 'extract', 'substring', 'overlay', 'position']);
  const isInsideFromArgFunction = (fromIdx: number): boolean => {
    let balance = 0;
    for (let j = fromIdx - 1; j >= 0; j--) {
      const prev = effective[j];
      if (prev.type === 'punct' && prev.value === ')') {
        balance++;
      } else if (prev.type === 'punct' && prev.value === '(') {
        if (balance === 0) {
          const fnTok = effective[j - 1];
          return Boolean(
            fnTok && fnTok.type === 'word' && FROM_ARG_FUNCS.has(fnTok.value.toLowerCase()),
          );
        }
        balance--;
      }
    }
    return false;
  };

  for (let i = 0; i < effective.length; i++) {
    const tok = effective[i];
    if (tok.type !== 'word') continue;
    const lower = tok.value.toLowerCase();

    if (
      lower === 'pragma' &&
      effective[i + 1]?.type === 'word' &&
      effective[i + 1].value.toLowerCase() === 'table_info' &&
      effective[i + 2]?.type === 'punct' &&
      effective[i + 2].value === '(' &&
      effective[i + 3]
    ) {
      const arg = effective[i + 3];
      if (!cteNames.has(arg.value)) {
        referenced.add(arg.value);
      }
      i += 4;
      continue;
    }

    if (lower === 'join') {
      const parsed = readTableIdent(i + 1);
      const isTableValuedFunc =
        effective[parsed.nextIdx]?.type === 'punct' && effective[parsed.nextIdx].value === '(';
      if (
        parsed.name &&
        !isTableValuedFunc &&
        (parsed.schemaQualified || !cteNames.has(parsed.name.toLowerCase()))
      ) {
        referenced.add(parsed.name);
      }
      continue;
    }

    if (lower === 'from') {
      if (isInsideFromArgFunction(i)) {
        continue;
      }
      const JOIN_KEYWORDS = new Set(['join', 'inner', 'left', 'right', 'full', 'outer', 'cross', 'natural']);
      const CLAUSE_END_WORDS = new Set([
        'where',
        'group',
        'having',
        'order',
        'limit',
        'offset',
        'window',
        'values',
        'set',
        'union',
        'intersect',
        'except',
        'returning',
      ]);
      let idx = i + 1;
      let sawJoinConstraint = false;

      while (idx < effective.length) {
        const cur = effective[idx];
        if (cur.type === 'punct' && (cur.value === ')' || cur.value === ';')) break;
        if (cur.type === 'word' && CLAUSE_END_WORDS.has(cur.value.toLowerCase())) break;

        if (cur.type === 'punct' && cur.value === '(') {
          // Skip balanced subquery parens; outer loop still inspects inside it
          idx = skipParenBlock(idx);
        } else {
          const parsed = readTableIdent(idx);
          const isTableValuedFunc =
            effective[parsed.nextIdx]?.type === 'punct' && effective[parsed.nextIdx].value === '(';
          if (
            parsed.name &&
            !isTableValuedFunc &&
            (parsed.schemaQualified || !cteNames.has(parsed.name.toLowerCase()))
          ) {
            referenced.add(parsed.name);
          }
          idx = parsed.nextIdx > idx ? parsed.nextIdx : idx + 1;
          // Skip table-valued function arguments e.g. FROM json_each('[1]'), other_table
          if (effective[idx]?.type === 'punct' && effective[idx].value === '(') {
            idx = skipParenBlock(idx);
          }
        }

        // Skip optional alias ([AS] alias)
        if (effective[idx]?.type === 'word' && effective[idx].value.toLowerCase() === 'as') {
          idx += 2;
        } else if (
          effective[idx]?.type === 'word' &&
          !FROM_STOP_WORDS.has(effective[idx].value.toLowerCase()) &&
          !JOIN_KEYWORDS.has(effective[idx].value.toLowerCase()) &&
          effective[idx].value.toLowerCase() !== 'not' &&
          effective[idx].value.toLowerCase() !== 'indexed'
        ) {
          idx += 1;
        }

        // Skip SQLite optional NOT INDEXED / INDEXED BY <index_name>
        if (
          effective[idx]?.type === 'word' &&
          effective[idx].value.toLowerCase() === 'not' &&
          effective[idx + 1]?.type === 'word' &&
          effective[idx + 1].value.toLowerCase() === 'indexed'
        ) {
          idx += 2;
        } else if (
          effective[idx]?.type === 'word' &&
          effective[idx].value.toLowerCase() === 'indexed' &&
          effective[idx + 1]?.type === 'word' &&
          effective[idx + 1].value.toLowerCase() === 'by' &&
          effective[idx + 2]
        ) {
          idx += 3;
        }

        // Skip optional JOIN constraint: USING (...) or ON <expr>
        if (sawJoinConstraint && effective[idx]?.type === 'word') {
          const kw = effective[idx].value.toLowerCase();
          if (kw === 'using') {
            idx++;
            if (effective[idx]?.type === 'punct' && effective[idx].value === '(') {
              idx = skipParenBlock(idx);
            }
          } else if (kw === 'on') {
            idx++;
            let onDepth = 0;
            while (idx < effective.length) {
              const t = effective[idx];
              if (t.type === 'punct') {
                if (t.value === '(') {
                  onDepth++;
                } else if (t.value === ')') {
                  if (onDepth === 0) break;
                  onDepth--;
                } else if (onDepth === 0 && (t.value === ';' || t.value === ',')) {
                  break;
                }
              } else if (onDepth === 0 && t.type === 'word') {
                const wl = t.value.toLowerCase();
                if (CLAUSE_END_WORDS.has(wl) || JOIN_KEYWORDS.has(wl)) {
                  break;
                }
              }
              idx++;
            }
          }
        }

        if (effective[idx]?.type === 'punct' && effective[idx].value === ',') {
          sawJoinConstraint = false;
          idx++;
          continue;
        }

        if (
          effective[idx]?.type === 'word' &&
          JOIN_KEYWORDS.has(effective[idx].value.toLowerCase())
        ) {
          while (
            idx < effective.length &&
            effective[idx].type === 'word' &&
            JOIN_KEYWORDS.has(effective[idx].value.toLowerCase())
          ) {
            const w = effective[idx].value.toLowerCase();
            idx++;
            if (w === 'join') break;
          }
          sawJoinConstraint = true;
          continue;
        }

        const nextTok = effective[idx];
        if (
          nextTok &&
          !(nextTok.type === 'punct' && (nextTok.value === ')' || nextTok.value === ';')) &&
          !(nextTok.type === 'word' && CLAUSE_END_WORDS.has(nextTok.value.toLowerCase()))
        ) {
          throw new Error('Ambiguous or unsupported FROM clause in read-only SQL query.');
        }
        break;
      }
    }
  }

  return [...referenced];
}

export function toPlainRow(
  row: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  if (!row) {
    return null;
  }
  const plain: Record<string, unknown> = {};
  for (const key of Object.keys(row)) {
    const val = row[key];
    if (typeof val === 'bigint') {
      plain[key] = Number.isSafeInteger(Number(val)) ? Number(val) : val.toString();
    } else if (val instanceof Uint8Array) {
      plain[key] = Buffer.from(val).toString('base64');
    } else if (val instanceof ArrayBuffer) {
      plain[key] = Buffer.from(new Uint8Array(val)).toString('base64');
    } else if (ArrayBuffer.isView(val)) {
      plain[key] = Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('base64');
    } else {
      plain[key] = val;
    }
  }
  return plain;
}
