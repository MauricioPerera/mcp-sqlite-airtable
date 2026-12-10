import type { AirtableFieldDefinition, AirtableFieldType } from './types.js';
import { evaluateFormula, extractFormulaFieldRefs } from './formulaEngine.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isVirtualField(type: AirtableFieldType): boolean {
  return type === 'lookup' || type === 'rollup' || type === 'formula';
}

/** Resolve formula dependencies before evaluating, independently of display order. */
export function orderFormulaFields(fields:AirtableFieldDefinition[]):AirtableFieldDefinition[] {
 const byName=new Map(fields.map(f=>[f.name,f])),visiting=new Set<string>(),done=new Set<string>(),ordered:AirtableFieldDefinition[]=[];
 const visit=(field:AirtableFieldDefinition)=>{
  if(done.has(field.name))return;
  if(visiting.has(field.name))throw new Error(`Ciclo de fórmulas en ${field.name}.`);
  visiting.add(field.name);
  for(const ref of extractFormulaFieldRefs(field.options.expression??'')) {
   const dependency=byName.get(ref);
   if(!dependency){if(['id','created_at','updated_at'].includes(ref))continue;throw new Error(`La fórmula ${field.name} referencia el campo inexistente ${ref}.`);}
   if(dependency.type==='formula')visit(dependency);
  }
  visiting.delete(field.name);done.add(field.name);ordered.push(field);
 };
 for(const field of fields)if(field.type==='formula'&&field.options.expression)visit(field);
 return ordered;
}
/** Convert an already hydrated JSON value to the external JSON-text input contract. */
export function hydratedFieldInput(type:AirtableFieldType,value:unknown):unknown {
 return type==='json'&&value!==null&&value!==undefined?JSON.stringify(value):value;
}

export function fieldTypeToSqliteType(
  type: AirtableFieldType,
): 'TEXT' | 'INTEGER' | 'REAL' {
  switch (type) {
    case 'number':
    case 'currency':
    case 'percent':
      return 'REAL';
    case 'checkbox':
    case 'rating':
      return 'INTEGER';
    default:
      return 'TEXT';
  }
}

export function normalizeLinkIds(raw: unknown, multiple: boolean): string[] {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (multiple && trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((item) => String(item));
        }
      } catch {
        // fallback below
      }
    }
    return [trimmed];
  }
  return [String(raw)];
}

export function validateAndSerializeFieldValue(
  field: AirtableFieldDefinition,
  rawValue: unknown,
  lookupTargetExists?: (targetTable: string, id: string, targetBaseId?: string) => boolean,
): unknown {
  if (rawValue === null || rawValue === undefined) {
    if (field.required) {
      throw new Error(`El campo obligatorio "${field.name}" no puede ser nulo.`);
    }
    return null;
  }

  switch (field.type) {
    case 'text':
    case 'long_text':
    case 'phone': {
      return String(rawValue);
    }
    case 'number':
    case 'currency':
    case 'percent': {
      const num = typeof rawValue === 'number' ? rawValue : Number(rawValue);
      if (!Number.isFinite(num)) {
        throw new Error(`El campo "${field.name}" (${field.type}) requiere un número válido.`);
      }
      return num;
    }
    case 'checkbox': {
      if (typeof rawValue === 'boolean') return rawValue ? 1 : 0;
      if (rawValue === 1 || rawValue === 'true' || rawValue === '1') return 1;
      if (rawValue === 0 || rawValue === 'false' || rawValue === '0') return 0;
      throw new Error(`El campo "${field.name}" (checkbox) requiere un valor booleano.`);
    }
    case 'rating': {
      const num = typeof rawValue === 'number' ? rawValue : Number(rawValue);
      const max = field.options.max ?? 5;
      if (!Number.isInteger(num) || num < 1 || num > max) {
        throw new Error(
          `El campo "${field.name}" (rating) debe ser un entero entre 1 y ${max}.`,
        );
      }
      return num;
    }
    case 'email': {
      const val = String(rawValue).trim();
      if (!EMAIL_RE.test(val)) {
        throw new Error(`El campo "${field.name}" contiene un email inválido: "${val}".`);
      }
      return val;
    }
    case 'url': {
      const val = String(rawValue).trim();
      try {
        new URL(val);
      } catch {
        throw new Error(`El campo "${field.name}" contiene una URL inválida: "${val}".`);
      }
      return val;
    }
    case 'date': {
      const val = String(rawValue).trim();
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(val);
      if (m) {
        const y = Number(m[1]);
        const mo = Number(m[2]);
        const d = Number(m[3]);
        const dt = new Date(Date.UTC(y, mo - 1, d));
        if (
          dt.getUTCFullYear() !== y ||
          dt.getUTCMonth() !== mo - 1 ||
          dt.getUTCDate() !== d
        ) {
          throw new Error(`El campo "${field.name}" contiene una fecha de calendario inválida: "${val}".`);
        }
        return val;
      }
      if (!DATE_RE.test(val) || Number.isNaN(Date.parse(val))) {
        throw new Error(`El campo "${field.name}" requiere una fecha ISO válida (YYYY-MM-DD).`);
      }
      return val;
    }
    case 'datetime': {
      const val = String(rawValue).trim();
      if (Number.isNaN(Date.parse(val))) {
        throw new Error(`El campo "${field.name}" requiere una fecha/hora ISO válida.`);
      }
      return val;
    }
    case 'single_select': {
      const val = String(rawValue);
      const choices = field.options.choices;
      if (choices && choices.length > 0 && !choices.includes(val)) {
        throw new Error(
          `Valor "${val}" inválido para single_select "${field.name}". Opciones: ${choices.join(', ')}`,
        );
      }
      return val;
    }
    case 'multi_select': {
      const arr = Array.isArray(rawValue)
        ? rawValue.map((v) => String(v))
        : typeof rawValue === 'string'
          ? rawValue
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : null;
      if (!arr) {
        throw new Error(`El campo "${field.name}" (multi_select) requiere un arreglo de strings.`);
      }
      const choices = field.options.choices;
      if (choices && choices.length > 0) {
        for (const item of arr) {
          if (!choices.includes(item)) {
            throw new Error(
              `Opción "${item}" inválida para multi_select "${field.name}". Opciones: ${choices.join(', ')}`,
            );
          }
        }
      }
      return JSON.stringify(arr);
    }
    case 'json': {
      if (typeof rawValue === 'string') {
        JSON.parse(rawValue);
        return rawValue;
      }
      return JSON.stringify(rawValue);
    }
    case 'link': {
      const targetTable = field.options.targetTable;
      if (!targetTable) {
        throw new Error(`El campo link "${field.name}" no tiene targetTable configurado.`);
      }
      const multiple = Boolean(field.options.multiple);
      const ids = normalizeLinkIds(rawValue, multiple);
      if (!multiple && ids.length > 1) {
        throw new Error(
          `El campo link "${field.name}" no permite múltiples enlaces (multiple: false).`,
        );
      }
      if (lookupTargetExists) {
        for (const targetId of ids) {
          if (!lookupTargetExists(targetTable, targetId, field.options.targetBaseId)) {
            throw new Error(
              `Referencia inválida en "${field.name}": no existe el registro "${targetId}" en "${targetTable}".`,
            );
          }
        }
      }
      const canonical=ids.map(id=>{const n=Number(id);return Number.isSafeInteger(n)?String(n):id;});
      if (multiple) {
        return JSON.stringify(canonical);
      }
      return canonical.length === 0 ? null : canonical[0];
    }
    default:
      return rawValue;
  }
}

export function validateAndSerializeRecord(
  fields: AirtableFieldDefinition[],
  input: Record<string, unknown>,
  options: {
    mode: 'create' | 'update';
    lookupTargetExists?: (targetTable: string, id: string, targetBaseId?: string) => boolean;
  },
): Record<string, unknown> {
  const fieldMap = new Map<string, AirtableFieldDefinition>();
  for (const f of fields) {
    fieldMap.set(f.name, f);
  }

  for (const key of Object.keys(input)) {
    const field = fieldMap.get(key);
    if (!field) {
      throw new Error(`El campo "${key}" no existe en el esquema de la tabla.`);
    }
    if (isVirtualField(field.type)) {
      throw new Error(
        `El campo "${key}" es calculado (${field.type}) y no puede escribirse directamente.`,
      );
    }
  }

  const serialized: Record<string, unknown> = {};

  if (options.mode === 'create') {
    for (const field of fields) {
      if (isVirtualField(field.type)) continue;
      if (Object.prototype.hasOwnProperty.call(input, field.name)) {
        serialized[field.name] = validateAndSerializeFieldValue(
          field,
          input[field.name],
          options.lookupTargetExists,
        );
      } else if (field.defaultValue !== undefined) {
        serialized[field.name] = validateAndSerializeFieldValue(
          field,
          field.defaultValue,
          options.lookupTargetExists,
        );
      } else if (field.required) {
        throw new Error(`Falta el campo obligatorio "${field.name}".`);
      }
    }
  } else {
    for (const [key, val] of Object.entries(input)) {
      const field = fieldMap.get(key)!;
      serialized[key] = validateAndSerializeFieldValue(
        field,
        val,
        options.lookupTargetExists,
      );
    }
  }

  return serialized;
}

function hydratePhysicalField(
  field: AirtableFieldDefinition,
  rawVal: unknown,
): unknown {
  if (rawVal === null || rawVal === undefined) {
    if (field.type === 'multi_select') return [];
    if (field.type === 'link' && field.options.multiple) return [];
    return null;
  }

  switch (field.type) {
    case 'checkbox':
      return Boolean(rawVal);
    case 'multi_select': {
      if (Array.isArray(rawVal)) return rawVal;
      if (typeof rawVal === 'string') {
        try {
          const parsed: unknown = JSON.parse(rawVal);
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return [];
        }
      }
      return [];
    }
    case 'json': {
      if (typeof rawVal === 'string') {
        try {
          return JSON.parse(rawVal);
        } catch {
          return rawVal;
        }
      }
      return rawVal;
    }
    case 'link': {
      if (field.options.multiple) {
        return normalizeLinkIds(rawVal, true);
      }
      return String(rawVal);
    }
    default:
      return rawVal;
  }
}

export function hydrateRecords(
  rows: Record<string, unknown>[],
  fields: AirtableFieldDefinition[],
  options: {
    fetchLinkedRows?: (
      targetTable: string,
      ids: string[],
      targetBaseId?: string,
      requiredFields?: string[],
    ) => Map<string, Record<string, unknown>>;
    expandLinks?: boolean;
  } = {},
): Record<string, unknown>[] {
  if (rows.length === 0) return [];

  const fieldMap = new Map(fields.map((f) => [f.name, f]));
  const linkFields = fields.filter((f) => f.type === 'link');
  const lookupFields = fields.filter((f) => f.type === 'lookup');
  const rollupFields = fields.filter((f) => f.type === 'rollup');
  const formulaFields = orderFormulaFields(fields);

  // 1. Hydrate physical fields first
  const hydratedRows = rows.map((row) => {
    const out: Record<string, unknown> = { ...row };
    for (const field of fields) {
      if (!isVirtualField(field.type) && field.name in out) {
        out[field.name] = hydratePhysicalField(field, out[field.name]);
      }
    }
    return out;
  });

  // 2. Batch-fetch linked records if needed by expandLinks, lookup, or rollup
  const needsLinks =
    Boolean(options.expandLinks) ||
    lookupFields.length > 0 ||
    rollupFields.length > 0;

  const linkedRowsByTable = new Map<string, Map<string, Record<string, unknown>>>();

  if (needsLinks && options.fetchLinkedRows && linkFields.length > 0) {
    const neededIdsByTable = new Map<string, Set<string>>();

    for (const lf of linkFields) {
      if(!options.expandLinks&&![...lookupFields,...rollupFields].some(field=>field.options.linkField===lf.name))continue;
      const targetTable = lf.options.targetTable;
      if (!targetTable) continue;
      const targetKey = JSON.stringify([lf.options.targetBaseId ?? '',targetTable]);
      let idSet = neededIdsByTable.get(targetKey);
      if (!idSet) {
        idSet = new Set<string>();
        neededIdsByTable.set(targetKey, idSet);
      }
      for (const row of hydratedRows) {
        const val = row[lf.name];
        const ids = normalizeLinkIds(val, Boolean(lf.options.multiple));
        for (const id of ids) {
          idSet.add(id);
        }
      }
    }

    for (const [targetKey, idSet] of neededIdsByTable.entries()) {
      const [targetBaseId,targetTable]=JSON.parse(targetKey) as [string,string];
      if (idSet.size > 0) {
        linkedRowsByTable.set(
          targetKey,
          options.fetchLinkedRows(targetTable, [...idSet], targetBaseId || undefined,options.expandLinks?undefined:[...new Set([...lookupFields,...rollupFields].filter(field=>{
            const link=fieldMap.get(field.options.linkField??'');return link&&JSON.stringify([link.options.targetBaseId??'',link.options.targetTable])===targetKey;
          }).map(field=>field.options.targetField).filter((field):field is string=>!!field))]),
        );
      } else {
        linkedRowsByTable.set(targetKey, new Map());
      }
    }
  }

  // 3. Compute lookup, rollup, expandLinks, and formulas
  for (const row of hydratedRows) {
    const getLinkedObjects = (linkFieldName: string): Record<string, unknown>[] => {
      const lf = fieldMap.get(linkFieldName);
      if (!lf || lf.type !== 'link' || !lf.options.targetTable) return [];
      const tableMap = linkedRowsByTable.get(JSON.stringify([lf.options.targetBaseId ?? '',lf.options.targetTable]));
      if (!tableMap) return [];
      const ids = normalizeLinkIds(row[lf.name], Boolean(lf.options.multiple));
      return ids
        .map((id) => tableMap.get(id))
        .filter((r): r is Record<string, unknown> => r !== undefined);
    };

    for (const lf of lookupFields) {
      if (!lf.options.linkField || !lf.options.targetField) {
        row[lf.name] = null;
        continue;
      }
      const linked = getLinkedObjects(lf.options.linkField);
      const linkDef = fieldMap.get(lf.options.linkField);
      const values = linked.map((r) => r[lf.options.targetField!] ?? null);
      if (linkDef?.options.multiple) {
        row[lf.name] = values;
      } else {
        row[lf.name] = values[0] ?? null;
      }
    }

    for (const rf of rollupFields) {
      if (!rf.options.linkField || !rf.options.aggregation) {
        row[rf.name] = null;
        continue;
      }
      const linked = getLinkedObjects(rf.options.linkField);
      const agg = rf.options.aggregation;
      if (agg === 'count') {
        row[rf.name] = linked.length;
        continue;
      }
      const targetField = rf.options.targetField;
      const rawValues = targetField
        ? linked
            .map((r) => r[targetField])
            .filter((v) => v !== null && v !== undefined)
        : [];

      if (agg === 'array_unique') {
        const seen = new Set<string>();
        const unique: unknown[] = [];
        for (const v of rawValues) {
          const key = JSON.stringify(v);
          if (!seen.has(key)) {
            seen.add(key);
            unique.push(v);
          }
        }
        row[rf.name] = unique;
        continue;
      }

      const nums = rawValues
        .map((v) => (typeof v === 'number' ? v : Number(v)))
        .filter((n) => Number.isFinite(n));

      if (agg === 'sum') {
        row[rf.name] = nums.reduce((a, b) => a + b, 0);
      } else if (agg === 'avg') {
        row[rf.name] =
          nums.length === 0 ? null : nums.reduce((a, b) => a + b, 0) / nums.length;
      } else if (agg === 'min') {
        row[rf.name] = nums.length === 0 ? null : Math.min(...nums);
      } else if (agg === 'max') {
        row[rf.name] = nums.length === 0 ? null : Math.max(...nums);
      }
    }

    if (options.expandLinks) {
      for (const lf of linkFields) {
        const expanded = getLinkedObjects(lf.name);
        row[`${lf.name}_expanded`] = lf.options.multiple
          ? expanded
          : (expanded[0] ?? null);
      }
    }

    for (const ff of formulaFields) {
      if (!ff.options.expression) {
        row[ff.name] = null;
        continue;
      }
      try {
        row[ff.name] = evaluateFormula(ff.options.expression, row);
      } catch {
        row[ff.name] = null;
      }
    }
  }

  return hydratedRows;
}

// =========================================================================
// RFC-4180 CSV Serialization & Parsing
// =========================================================================

export const AGENTBASE_CSV_MARKER = '$agentbase.csv.v1';
export function decodeAgentbaseCsvCell(value:string):string{if(value==="'")return '';return /^'(['=+\-@\t\r])/.test(value)?value.slice(1):value;}
function escapeCsvCell(value: unknown, reversible=false): string {
  if (value === null || value === undefined) return '';
  if(reversible && value==='')return "'";
  const raw =
    typeof value === 'object' ? JSON.stringify(value) : String(value);
  // Neutralize spreadsheet formula injection (CWE-1236)
  const str = /^[=+\-@\t\r]/.test(raw) || (reversible && raw.startsWith("'")) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function serializeCsv(
  rows: Record<string, unknown>[],
  columns?: string[],
  options?:{escapeVersion?:1},
): string {
  const cols =
    columns && columns.length > 0
      ? columns
      : rows.length > 0
        ? Object.keys(rows[0])
        : [];
  if (cols.length === 0) return '';

  const versioned=options?.escapeVersion===1;
  const lines: string[] = [[...(versioned?[AGENTBASE_CSV_MARKER]:[]),...cols].map(c=>escapeCsvCell(c)).join(',')];
  for (const row of rows) {
    lines.push([...(versioned?['1']:[]),...cols.map(c=>escapeCsvCell(row[c],versioned))].join(','));
  }
  return lines.join('\n');
}

export function parseCsv(content: string): Record<string, string>[] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let cell = '';
  let inQuotes = false;
  let i = 0;

  while (i < content.length) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      cell += ch;
      i++;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      i++;
      continue;
    }

    if (ch === ',') {
      currentRow.push(cell);
      cell = '';
      i++;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && content[i + 1] === '\n') {
        i++;
      }
      currentRow.push(cell);
      cell = '';
      if (currentRow.some((c) => c !== '')) {
        rows.push(currentRow);
      }
      currentRow = [];
      i++;
      continue;
    }

    cell += ch;
    i++;
  }

  if (cell !== '' || currentRow.length > 0) {
    currentRow.push(cell);
    if (currentRow.some((c) => c !== '')) {
      rows.push(currentRow);
    }
  }

  if (rows.length === 0) return [];
  const headers = rows[0].map((h) => h.trim());
  const records: Record<string, string>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const record: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (!key) continue;
      record[key] = rows[r][c] ?? '';
    }
    records.push(record);
  }
  return records;
}
