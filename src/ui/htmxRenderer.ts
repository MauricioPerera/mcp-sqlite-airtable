import {formatDatetimeInput,datetimeMetadataName} from './dateTimeForm.js';
import { isVirtualField } from '../airtable/fieldEngine.js';
import type { AirtableEngine } from '../airtable/airtableEngine.js';
import type { AirtableFieldDefinition, AirtableTable } from '../airtable/types.js';
import { canPerform, type AuthPrincipal } from '../auth/authTypes.js';
import type { UiFormFieldConfig, UiPageRecord } from './uiTypes.js';

export function escapeHtml(raw: unknown): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeAttr(raw: unknown): string {
  return escapeHtml(raw);
}

export interface LinkOption {
  value: string;
  label: string;
}

export function loadLinkOptionsMap(
  airtable: AirtableEngine,
  baseId: string,
  fields: AirtableFieldDefinition[],
  principal?: AuthPrincipal | null,
): Map<string, LinkOption[]> {
  const out = new Map<string, LinkOption[]>();
  for (const field of fields) {
    if (field.type !== 'link' || !field.options.targetTable) continue;
    const targetBase=field.options.targetBaseId??baseId;
    if (principal && !canPerform(principal, 'read', { baseId:targetBase, table: field.options.targetTable })) {
      out.set(field.name, []);
      continue;
    }
    try {
      const targetTable = airtable.getTable(targetBase, field.options.targetTable);
      const res = airtable.readRecords(targetBase, field.options.targetTable, { limit: 200 });
      const opts: LinkOption[] = res.rows.map((row) => ({
        value: String(row.id ?? ''),
        label: String(
          row[targetTable.primaryField] ?? row.name ?? row.title ?? `#${String(row.id ?? '')}`,
        ),
      }));
      out.set(field.name, opts);
    } catch {
      out.set(field.name, []);
    }
  }
  return out;
}

function formatCellValue(field: AirtableFieldDefinition | undefined, value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return '<span class="muted">—</span>';
  }
  if (!field) {
    if (typeof value === 'object') {
      return `<code>${escapeHtml(JSON.stringify(value))}</code>`;
    }
    return escapeHtml(value);
  }

  switch (field.type) {
    case 'checkbox': {
      const truthy = value === true || value === 1 || value === '1' || value === 'true';
      return truthy
        ? '<span class="badge badge-ok">Sí</span>'
        : '<span class="badge badge-muted">No</span>';
    }
    case 'single_select':
      return `<span class="badge badge-accent">${escapeHtml(value)}</span>`;
    case 'multi_select': {
      const items = Array.isArray(value) ? value : [value];
      return items
        .map((item) => `<span class="badge badge-soft">${escapeHtml(item)}</span>`)
        .join(' ');
    }
    case 'currency': {
      const num = Number(value);
      const sym = field.options.currencySymbol ?? '$';
      if (!Number.isNaN(num)) {
        return `${escapeHtml(sym)}${escapeHtml(num.toLocaleString('en-US', { maximumFractionDigits: field.options.precision ?? 2 }))}`;
      }
      return escapeHtml(value);
    }
    case 'percent': {
      const num = Number(value);
      return Number.isNaN(num) ? escapeHtml(value) : `${escapeHtml(num)}%`;
    }
    case 'rating': {
      const n = Math.max(0, Math.min(10, Math.round(Number(value) || 0)));
      const max = field.options.max ?? 5;
      return `${'★'.repeat(Math.min(n, max))}${'☆'.repeat(Math.max(0, max - n))}`;
    }
    case 'url': {
      const rawUrl = String(value);
      if (/^https?:\/\//i.test(rawUrl)) {
        return `<a class="inline-link" href="${escapeAttr(rawUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(rawUrl)}</a>`;
      }
      return escapeHtml(rawUrl);
    }
    case 'json':
    case 'link':
    case 'lookup':
    case 'rollup': {
      if (Array.isArray(value)) {
        return value.map((item) => `<span class="badge badge-soft">${escapeHtml(item)}</span>`).join(' ');
      }
      if (typeof value === 'object') {
        return `<code>${escapeHtml(JSON.stringify(value))}</code>`;
      }
      return escapeHtml(value);
    }
    default:
      return escapeHtml(value);
  }
}

function renderFieldInput(
  field: AirtableFieldDefinition,
  cfg: UiFormFieldConfig | undefined,
  linkOptionsMap: Map<string, LinkOption[]>,
  idPrefix = 'f',
): string {
  const name = field.name;
  const inputId = `${idPrefix}_${name.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const label = cfg?.label ?? field.name;
  const required = cfg?.required ?? field.required;
  const reqAttr = required ? ' required' : '';
  const placeholderAttr = cfg?.placeholder ? ` placeholder="${escapeAttr(cfg.placeholder)}"` : '';
  const rawDefault = cfg&&Object.hasOwn(cfg,'defaultValue')?cfg.defaultValue:field.defaultValue;
  const defaultStr =
    rawDefault !== undefined && rawDefault !== null ? String(rawDefault) : '';

  let controlHtml = '';

  switch (field.type) {
    case 'long_text':
      controlHtml = `<textarea id="${escapeAttr(inputId)}" name="${escapeAttr(name)}" rows="4"${reqAttr}${placeholderAttr}>${escapeHtml(defaultStr)}</textarea>`;
      break;
    case 'json':
      controlHtml = `<textarea id="${escapeAttr(inputId)}" name="${escapeAttr(name)}" rows="3"${reqAttr}${placeholderAttr || ' placeholder="{}"'}>${escapeHtml(typeof rawDefault === 'object' && rawDefault !== null ? JSON.stringify(rawDefault) : defaultStr)}</textarea>`;
      break;
    case 'checkbox': {
      const checked = rawDefault === true || rawDefault === 1 || rawDefault === 'true';
      return `
        <label class="checkbox-field" for="${escapeAttr(inputId)}">
          <input type="hidden" name="${escapeAttr(name)}" value="false" />
          <input id="${escapeAttr(inputId)}" type="checkbox" name="${escapeAttr(name)}" value="true"${checked ? ' checked' : ''} />
          <span>${escapeHtml(label)}${required ? ' *' : ''}</span>
        </label>
        ${cfg?.helpText ? `<p class="help">${escapeHtml(cfg.helpText)}</p>` : ''}
      `;
    }
    case 'single_select': {
      const choices = field.options.choices ?? [];
      const opts = [
        `<option value="">Selecciona una opción...</option>`,
        ...choices.map(
          (choice) =>
            `<option value="${escapeAttr(choice)}"${defaultStr === choice ? ' selected' : ''}>${escapeHtml(choice)}</option>`,
        ),
      ].join('');
      controlHtml = `<select id="${escapeAttr(inputId)}" name="${escapeAttr(name)}"${reqAttr}>${opts}</select>`;
      break;
    }
    case 'multi_select': {
      const choices = field.options.choices ?? [];
      const defaults = Array.isArray(rawDefault) ? rawDefault.map(String) : [];
      const opts = choices
        .map(
          (choice) =>
            `<option value="${escapeAttr(choice)}"${defaults.includes(choice) ? ' selected' : ''}>${escapeHtml(choice)}</option>`,
        )
        .join('');
      controlHtml = `<input type="hidden" name="${escapeAttr(name)}" value="" /><select id="${escapeAttr(inputId)}" name="${escapeAttr(name)}" multiple size="${Math.min(5, Math.max(2, choices.length))}"${reqAttr}>${opts}</select>`;
      break;
    }
    case 'link': {
      const opts = linkOptionsMap.get(field.name) ?? [];
      const multiple = Boolean(field.options.multiple);
      const multiDefaults = multiple && Array.isArray(rawDefault) ? rawDefault.map(String) : [];
      const renderedOpts = [
        ...(multiple ? [] : [`<option value="">Selecciona un registro...</option>`]),
        ...opts.map((o) => {
          const isSelected = multiple ? multiDefaults.includes(o.value) : defaultStr === o.value;
          return `<option value="${escapeAttr(o.value)}"${isSelected ? ' selected' : ''}>${escapeHtml(o.label)}</option>`;
        }),
      ].join('');
      controlHtml = `${multiple?`<input type="hidden" name="${escapeAttr(name)}" value="" />`:""}<select id="${escapeAttr(inputId)}" name="${escapeAttr(name)}"${multiple ? ' multiple' : ''}${reqAttr}>${renderedOpts}</select>`;
      break;
    }
    case 'number':
    case 'currency':
    case 'percent':
      controlHtml = `<input id="${escapeAttr(inputId)}" type="number" step="any" name="${escapeAttr(name)}" value="${escapeAttr(defaultStr)}"${reqAttr}${placeholderAttr} />`;
      break;
    case 'rating': {
      const max = field.options.max ?? 5;
      controlHtml = `<input id="${escapeAttr(inputId)}" type="number" min="1" max="${max}" step="1" name="${escapeAttr(name)}" value="${escapeAttr(defaultStr)}"${reqAttr}${placeholderAttr} />`;
      break;
    }
    case 'email':
      controlHtml = `<input id="${escapeAttr(inputId)}" type="email" name="${escapeAttr(name)}" value="${escapeAttr(defaultStr)}"${reqAttr}${placeholderAttr} />`;
      break;
    case 'url':
      controlHtml = `<input id="${escapeAttr(inputId)}" type="url" name="${escapeAttr(name)}" value="${escapeAttr(defaultStr)}"${reqAttr}${placeholderAttr || ' placeholder="https://..."'} />`;
      break;
    case 'phone':
      controlHtml = `<input id="${escapeAttr(inputId)}" type="tel" name="${escapeAttr(name)}" value="${escapeAttr(defaultStr)}"${reqAttr}${placeholderAttr} />`;
      break;
    case 'date':
      controlHtml = `<input id="${escapeAttr(inputId)}" type="date" name="${escapeAttr(name)}" value="${escapeAttr(defaultStr)}"${reqAttr} />`;
      break;
    case 'datetime':
      controlHtml = `<input type="hidden" name="${escapeAttr(datetimeMetadataName(name))}" value="${escapeAttr(defaultStr)}" /><input id="${escapeAttr(inputId)}" type="datetime-local" step="0.001" name="${escapeAttr(name)}" value="${escapeAttr(formatDatetimeInput(rawDefault))}"${reqAttr} />`;
      break;
    default:
      controlHtml = `<input id="${escapeAttr(inputId)}" type="text" name="${escapeAttr(name)}" value="${escapeAttr(defaultStr)}"${reqAttr}${placeholderAttr} />`;
      break;
  }

  return `
    <div class="field-group">
      <label for="${escapeAttr(inputId)}">${escapeHtml(label)}${required ? ' <span class="req">*</span>' : ''}</label>
      ${controlHtml}
      ${cfg?.helpText ? `<p class="help">${escapeHtml(cfg.helpText)}</p>` : ''}
    </div>
  `;
}

function wrapDocument(opts: {
  basePath: string;
  title: string;
  accent: string;
  mode: 'dark' | 'light';
  body: string;
}): string {
  const isLight = opts.mode === 'light';
  const bg = isLight ? '#f8fafc' : '#090b10';
  const card = isLight ? '#ffffff' : '#121722';
  const elev = isLight ? '#f1f5f9' : '#0d111a';
  const border = isLight ? 'rgba(15, 23, 42, 0.12)' : 'rgba(148, 163, 184, 0.16)';
  const text = isLight ? '#0f172a' : '#f1f5f9';
  const muted = isLight ? '#475569' : '#94a3b8';
  const inputBg = isLight ? '#ffffff' : '#080b11';

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="htmx-config" content='{"responseHandling":[{"code":"204","swap":false},{"code":"[23]..","swap":true},{"code":"400","swap":true},{"code":"403","swap":true},{"code":"404","swap":true},{"code":"422","swap":true},{"code":"429","swap":true},{"code":"[45]..","swap":false,"error":true}]}' />
  <title>${escapeHtml(opts.title)}</title>
  <script src="${escapeAttr(opts.basePath)}/assets/live.js" defer></script>
  <script src="https://cdn.jsdelivr.net/npm/htmx.org@2.0.4/dist/htmx.min.js" defer></script>
  <script src="https://cdn.jsdelivr.net/npm/htmx-ext-sse@2.2.2/sse.js" defer></script>
  <style>
    :root {
      --bg: ${bg};
      --card: ${card};
      --elev: ${elev};
      --border: ${border};
      --text: ${text};
      --muted: ${muted};
      --input-bg: ${inputBg};
      --accent: ${escapeAttr(opts.accent)};
      --ok: #10b981;
      --danger: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .shell {
      max-width: 1120px;
      margin: 0 auto;
      padding: 28px 20px 56px;
    }
    .shell-narrow {
      max-width: 680px;
    }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-start;
      justify-content: space-between;
      gap: 14px;
      margin-bottom: 22px;
    }
    h1 {
      margin: 0 0 6px;
      font-size: 1.75rem;
      letter-spacing: -0.025em;
    }
    .subtitle {
      margin: 0;
      color: var(--muted);
      font-size: 0.95rem;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 22px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.16);
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 16px;
    }
    .search-box {
      flex: 1 1 260px;
      max-width: 420px;
    }
    .field-group {
      margin-bottom: 16px;
    }
    label {
      display: block;
      font-size: 0.88rem;
      font-weight: 600;
      margin-bottom: 6px;
    }
    .req { color: var(--accent); }
    .help {
      margin: 4px 0 0;
      font-size: 0.78rem;
      color: var(--muted);
    }
    input[type="text"], input[type="email"], input[type="url"], input[type="tel"],
    input[type="number"], input[type="date"], input[type="datetime-local"],
    input[type="search"], select, textarea {
      width: 100%;
      padding: 10px 12px;
      border-radius: 9px;
      border: 1px solid var(--border);
      background: var(--input-bg);
      color: var(--text);
      font: inherit;
      font-size: 0.94rem;
    }
    input:focus, select:focus, textarea:focus {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }
    .checkbox-field {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 14px;
      cursor: pointer;
    }
    .checkbox-field input {
      width: 18px;
      height: 18px;
      accent-color: var(--accent);
    }
    .hp-trap {
      position: absolute;
      left: -10000px;
      width: 1px;
      height: 1px;
      overflow: hidden;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 9px 16px;
      border-radius: 9px;
      border: 1px solid var(--border);
      background: var(--elev);
      color: var(--text);
      font: inherit;
      font-size: 0.88rem;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
    }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #090b10;
    }
    .btn-sm {
      padding: 5px 10px;
      font-size: 0.78rem;
      border-radius: 7px;
    }
    .btn-danger {
      border-color: rgba(239, 68, 68, 0.45);
      color: #fca5a5;
    }
    .alert {
      padding: 12px 14px;
      border-radius: 10px;
      margin-top: 14px;
      font-size: 0.9rem;
    }
    .alert-ok {
      background: rgba(16, 185, 129, 0.14);
      border: 1px solid rgba(16, 185, 129, 0.4);
      color: #6ee7b7;
    }
    .alert-err {
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(239, 68, 68, 0.45);
      color: #fca5a5;
    }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 600;
    }
    .badge-accent { background: rgba(243, 128, 32, 0.16); color: var(--accent); }
    .badge-ok { background: rgba(16, 185, 129, 0.16); color: #34d399; }
    .badge-soft { background: var(--elev); border: 1px solid var(--border); }
    .badge-muted { color: var(--muted); border: 1px solid var(--border); }
    .live-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 0.76rem;
      font-weight: 600;
      background: rgba(16, 185, 129, 0.12);
      border: 1px solid rgba(16, 185, 129, 0.35);
      color: #34d399;
    }
    .table-wrap { overflow-x: auto; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.9rem;
    }
    th, td {
      padding: 11px 12px;
      text-align: left;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th {
      font-size: 0.78rem;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
    }
    .kanban-board {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 14px;
      align-items: start;
    }
    .kanban-col {
      background: var(--elev);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px;
    }
    .kanban-col-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 10px;
      font-weight: 700;
      font-size: 0.92rem;
    }
    .kanban-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      margin-bottom: 10px;
    }
    .kanban-card-title {
      font-weight: 700;
      margin-bottom: 6px;
    }
    .kanban-card-meta {
      font-size: 0.8rem;
      color: var(--muted);
      display: grid;
      gap: 4px;
    }
    .card-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 10px;
    }
    .list-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 14px;
    }
    .list-item {
      background: var(--elev);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
    }
    .pager {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-top: 14px;
      font-size: 0.84rem;
      color: var(--muted);
    }
    .inline-link { color: var(--accent); }
    .muted { color: var(--muted); }
    details.quick-create { margin-bottom: 16px; }
    details.quick-create summary { cursor: pointer; font-weight: 600; color: var(--accent); }
  </style>
</head>
<body>
${opts.body}
</body>
</html>`;
}

function renderSessionBar(opts: {
  principal?: AuthPrincipal | null;
  basePath: string;
  logoutCsrfToken?: string;
  nextPath?: string;
}): string {
  if (opts.principal) {
    return `
      <span class="badge badge-ok">${escapeHtml(opts.principal.name)} · ${escapeHtml(opts.principal.role)}</span>
      ${
        opts.logoutCsrfToken
          ? `<form method="post" action="${escapeAttr(`${opts.basePath}/_logout`)}" style="display:inline;margin:0;"><input type="hidden" name="_csrf" value="${escapeAttr(opts.logoutCsrfToken)}" /><button type="submit" class="btn btn-sm">Cerrar sesión</button></form>`
          : ''
      }
    `;
  }
  const loginHref = opts.nextPath
    ? `${opts.basePath}/_login?next=${encodeURIComponent(opts.nextPath)}`
    : `${opts.basePath}/_login`;
  return `<a class="btn btn-sm" href="${escapeAttr(loginHref)}">Iniciar sesión</a>`;
}

export function renderLoginPage(opts: {
  basePath: string;
  csrfToken: string;
  nextPath: string;
  errorMessage?: string;
}): string {
  const { basePath, csrfToken, nextPath, errorMessage } = opts;
  const loginAction = `${basePath}/_login`;
  const body = `
    <main class="shell shell-narrow">
      <div class="topbar">
        <div>
          <h1>Iniciar sesión</h1>
          <p class="subtitle">Accede con tu usuario y contraseña o con un token emitido por MCP.</p>
        </div>
        <a class="btn btn-sm" href="${escapeAttr(basePath)}">← Volver</a>
      </div>

      ${errorMessage ? `<div class="alert alert-err" style="margin-bottom:16px;" role="alert">${escapeHtml(errorMessage)}</div>` : ''}

      <div class="card" style="margin-bottom:16px;">
        <h2 style="margin:0 0 12px;font-size:1.1rem;">Opción 1 · Usuario y contraseña</h2>
        <form method="post" action="${escapeAttr(loginAction)}">
          <input type="hidden" name="_csrf" value="${escapeAttr(csrfToken)}" />
          <input type="hidden" name="next" value="${escapeAttr(nextPath)}" />
          <div class="field-group">
            <label for="login_username">Usuario</label>
            <input id="login_username" type="text" name="username" autocomplete="username" required placeholder="Ej. ana" />
          </div>
          <div class="field-group">
            <label for="login_password">Contraseña</label>
            <input id="login_password" type="password" name="password" autocomplete="current-password" required style="width:100%;padding:10px 12px;border-radius:9px;border:1px solid var(--border);background:var(--input-bg);color:var(--text);font:inherit;" />
          </div>
          <button type="submit" class="btn btn-primary">Entrar con contraseña</button>
        </form>
      </div>

      <div class="card">
        <h2 style="margin:0 0 12px;font-size:1.1rem;">Opción 2 · Token de acceso (<code>mcp_u_...</code>)</h2>
        <form method="post" action="${escapeAttr(loginAction)}">
          <input type="hidden" name="_csrf" value="${escapeAttr(csrfToken)}" />
          <input type="hidden" name="next" value="${escapeAttr(nextPath)}" />
          <div class="field-group">
            <label for="login_token">Bearer Token</label>
            <input id="login_token" type="password" name="token" autocomplete="off" required placeholder="mcp_u_... o token raíz" style="width:100%;padding:10px 12px;border-radius:9px;border:1px solid var(--border);background:var(--input-bg);color:var(--text);font:inherit;" />
          </div>
          <button type="submit" class="btn">Entrar con token</button>
        </form>
      </div>
    </main>`;

  return wrapDocument({
    basePath,
    title: 'Iniciar sesión — AgentBase',
    accent: '#f38020',
    mode: 'dark',
    body,
  });
}

export function renderIndexPage(
  pages: UiPageRecord[],
  basePath: string,
  sessionOpts?: { principal?: AuthPrincipal | null; logoutCsrfToken?: string },
): string {
  const items = pages
    .map(
      (page) => `
      <a class="list-item" href="${escapeAttr(`${basePath}/${page.slug}`)}" style="text-decoration:none;color:inherit;display:block;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">
          <span class="badge badge-accent">${escapeHtml(page.type)}</span>
          <span class="badge badge-soft">${escapeHtml(page.accessMode)}</span>
        </div>
        <h3 style="margin:0 0 6px;">${escapeHtml(page.title)}</h3>
        ${page.description ? `<p class="subtitle">${escapeHtml(page.description)}</p>` : ''}
        <p class="help">${escapeHtml(page.baseId)}.${escapeHtml(page.tableSlug)}</p>
      </a>`,
    )
    .join('');

  return wrapDocument({
    basePath,
    title: 'AgentBase — Aplicaciones y Vistas',
    accent: '#f38020',
    mode: 'dark',
    body: `
      <main class="shell">
        <div class="topbar">
          <div>
            <h1>AgentBase · Vistas y Formularios</h1>
            <p class="subtitle">Interfaces HTMX generadas y gobernadas por agentes vía MCP sobre SQLite.</p>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <span class="badge badge-soft">${pages.length} activas</span>
            ${renderSessionBar({ principal: sessionOpts?.principal, basePath, logoutCsrfToken: sessionOpts?.logoutCsrfToken, nextPath: basePath })}
          </div>
        </div>
        ${
          pages.length === 0
            ? '<div class="card"><p class="subtitle">Aún no hay vistas ni formularios públicos habilitados. Pide a tu agente usar <code>ui_create_form</code> o <code>ui_create_page</code>, o inicia sesión para ver vistas privadas.</p></div>'
            : `<div class="list-grid">${items}</div>`
        }
      </main>`,
  });
}

export function renderFormFeedback(opts: {
  ok: boolean;
  message: string;
  rowId?: unknown;
}): string {
  if (opts.ok) {
    return `<div class="alert alert-ok" role="status">${escapeHtml(opts.message)}${opts.rowId !== undefined ? ` <span class="badge badge-ok">#${escapeHtml(opts.rowId)}</span>` : ''}</div>`;
  }
  return `<div class="alert alert-err" role="alert">${escapeHtml(opts.message)}</div>`;
}

export function renderFormPage(opts: {
  page: UiPageRecord;
  table: AirtableTable;
  airtable: AirtableEngine;
  csrfToken: string;
  basePath: string;
  principal?: AuthPrincipal | null;
  logoutCsrfToken?: string;
}): string {
  const { page, table, airtable, csrfToken, basePath, principal, logoutCsrfToken } = opts;
  const pageUrl = `${basePath}/${page.slug}`;
  const fieldByName = new Map(table.fields.map((f) => [f.name, f]));
  const formConfigs = page.fields ?? [];
  const resolvedFields: Array<{ def: AirtableFieldDefinition; cfg: UiFormFieldConfig }> = [];

  for (const cfg of formConfigs) {
    const def = fieldByName.get(cfg.name);
    if (!def || isVirtualField(def.type)) continue;
    resolvedFields.push({ def, cfg });
  }

  const linkOptions = loadLinkOptionsMap(
    airtable,
    page.baseId,
    resolvedFields.map((r) => r.def),
    principal,
  );

  const inputsHtml = resolvedFields
    .map(({ def, cfg }) => renderFieldInput(def, cfg, linkOptions, 'form'))
    .join('\n');

  const honeypotHtml = page.honeypot
    ? `<div class="hp-trap" aria-hidden="true"><label for="_hp_website">Website</label><input id="_hp_website" type="text" name="_hp_website" tabindex="-1" autocomplete="off" /></div>`
    : '';

  const body = `
    <main class="shell shell-narrow">
      <div class="topbar">
        <div>
          <h1>${escapeHtml(page.title)}</h1>
          ${page.description ? `<p class="subtitle">${escapeHtml(page.description)}</p>` : ''}
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <span class="badge badge-soft">${escapeHtml(page.baseId)}.${escapeHtml(page.tableSlug)}</span>
          ${renderSessionBar({ principal, basePath, logoutCsrfToken, nextPath: pageUrl })}
        </div>
      </div>
      <div class="card">
        <form
          method="post"
          action="${escapeAttr(`${pageUrl}/records`)}"
          hx-post="${escapeAttr(`${pageUrl}/records`)}"
          hx-target="#ui-form-feedback"
          hx-swap="innerHTML"
        >
          <input type="hidden" name="_csrf" value="${escapeAttr(csrfToken)}" />
          ${honeypotHtml}
          ${inputsHtml}
          <div style="display:flex;align-items:center;gap:12px;margin-top:18px;">
            <button type="submit" class="btn btn-primary">${escapeHtml(page.submitLabel)}</button>
            <span class="htmx-indicator muted" style="font-size:0.85rem;">Enviando...</span>
          </div>
          <div id="ui-form-feedback"></div>
        </form>
      </div>
    </main>`;

  return wrapDocument({
    basePath,
    title: page.title,
    accent: page.theme.accent,
    mode: page.theme.mode,
    body,
  });
}

function resolveDisplayFields(
  page: UiPageRecord,
  table: AirtableTable,
  viewVisibleFields?: string[],
): AirtableFieldDefinition[] {
  const fieldByName = new Map(table.fields.map((f) => [f.name, f]));
  const desired =
    page.visibleFields && page.visibleFields.length > 0
      ? page.visibleFields
      : viewVisibleFields;
  if (desired && desired.length > 0) {
    const selected: AirtableFieldDefinition[] = [];
    for (const name of desired) {
      const f = fieldByName.get(name);
      if (f) selected.push(f);
    }
    if (selected.length > 0) return selected;
  }
  return table.fields;
}

function renderInlineEditPanel(opts: {
  pageUrl: string;
  rowId: string;
  row: Record<string, unknown>;
  editableFields: AirtableFieldDefinition[];
  linkOptions: Map<string, LinkOption[]>;
  csrfToken: string;
}): string {
  const { pageUrl, rowId, row, editableFields, linkOptions, csrfToken } = opts;
  if (editableFields.length === 0) return '';
  const safePrefix = `edit_${rowId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const inputsHtml = editableFields
    .map((def) =>
      renderFieldInput(
        def,
        {
          name: def.name,
          defaultValue: row[def.name],
          required: false,
        },
        linkOptions,
        safePrefix,
      ),
    )
    .join('');

  return `
    <details style="display:inline-block;">
      <summary class="btn btn-sm" style="list-style:none;">Editar</summary>
      <form
        class="card"
        style="margin-top:8px;padding:12px;min-width:240px;"
        hx-patch="${escapeAttr(`${pageUrl}/records/${encodeURIComponent(rowId)}`)}"
        hx-target="#ui-region"
        hx-swap="outerHTML"
      >
        <input type="hidden" name="_csrf" value="${escapeAttr(csrfToken)}" />
        ${inputsHtml}
        <button type="submit" class="btn btn-sm btn-primary">Guardar cambios</button>
      </form>
    </details>`;
}

function renderQuickCreatePanel(opts: {
  page: UiPageRecord;
  table: AirtableTable;
  airtable: AirtableEngine;
  csrfToken: string;
  pageUrl: string;
  principal?: AuthPrincipal | null;
  writableFieldNames?: string[];
}): string {
  const { page, table, airtable, csrfToken, pageUrl, principal, writableFieldNames } = opts;
  if (!page.allowCreate || page.accessMode !== 'authenticated') {
    return '';
  }
  if (principal && !canPerform(principal, 'create', { baseId: page.baseId, table: page.tableSlug })) {
    return '';
  }
  const allowedSet = writableFieldNames ? new Set(writableFieldNames) : null;
  const writable = table.fields.filter(
    (f) => !isVirtualField(f.type) && (!allowedSet || allowedSet.has(f.name)),
  );
  if (writable.length === 0) {
    return '';
  }
  const linkOptions = loadLinkOptionsMap(airtable, page.baseId, writable, principal);
  const fieldsHtml = writable
    .map((def) => renderFieldInput(def, undefined, linkOptions, 'qc'))
    .join('');

  return `
    <details class="card quick-create">
      <summary>+ Crear nuevo registro en ${escapeHtml(table.name)}</summary>
      <form
        style="margin-top:14px;"
        hx-post="${escapeAttr(`${pageUrl}/records`)}"
        hx-target="#ui-region"
        hx-swap="outerHTML"
      >
        <input type="hidden" name="_csrf" value="${escapeAttr(csrfToken)}" />
        ${fieldsHtml}
        <button type="submit" class="btn btn-primary">Guardar registro</button>
      </form>
    </details>`;
}

export function renderViewFragment(opts: {
  page: UiPageRecord;
  table: AirtableTable;
  rows: Record<string, unknown>[];
  total: number;
  limit: number;
  offset: number;
  searchQuery: string;
  csrfToken: string;
  basePath: string;
  principal?: AuthPrincipal | null;
  viewVisibleFields?: string[];
  writableFieldNames?: string[];
  airtable?: AirtableEngine;
}): string {
  const {
    page,
    table,
    rows,
    total,
    limit,
    offset,
    searchQuery,
    csrfToken,
    basePath,
    principal,
    viewVisibleFields,
    writableFieldNames,
    airtable,
  } = opts;
  const pageUrl = `${basePath}/${page.slug}`;
  const displayFields = resolveDisplayFields(page, table, viewVisibleFields);
  const fieldByName = new Map(table.fields.map((f) => [f.name, f]));
  const canMutate = page.accessMode === 'authenticated';
  const canUpdateRow =
    canMutate &&
    page.allowUpdate &&
    (!principal || canPerform(principal, 'update', { baseId: page.baseId, table: page.tableSlug }));
  const canDeleteRow =
    canMutate &&
    page.allowDelete &&
    (!principal || canPerform(principal, 'delete', { baseId: page.baseId, table: page.tableSlug }));

  const allowedWritableSet = writableFieldNames ? new Set(writableFieldNames) : null;
  const editableFields = canUpdateRow
    ? table.fields.filter(
        (f) => !isVirtualField(f.type) && (!allowedWritableSet || allowedWritableSet.has(f.name)),
      )
    : [];
  const inlineLinkOptions =
    canUpdateRow && airtable && editableFields.length > 0
      ? loadLinkOptionsMap(airtable, page.baseId, editableFields, principal)
      : new Map<string, LinkOption[]>();

  if (page.type === 'kanban') {
    const groupFieldName =
      page.groupBy ??
      table.fields.find((f) => f.type === 'single_select')?.name ??
      table.primaryField;
    const groupField = fieldByName.get(groupFieldName);
    const configuredChoices = groupField?.options.choices ?? [];
    const seenValues = new Set<string>(configuredChoices);
    for (const row of rows) {
      const val = row[groupFieldName];
      seenValues.add(val === null || val === undefined || val === '' ? 'Sin asignar' : String(val));
    }
    const columns = [...seenValues];
    const canMoveKanban =
      canUpdateRow && (!allowedWritableSet || allowedWritableSet.has(groupFieldName));

    const colHtml = columns
      .map((colVal) => {
        const colRows = rows.filter((row) => {
          const val = row[groupFieldName];
          const normalized = val === null || val === undefined || val === '' ? 'Sin asignar' : String(val);
          return normalized === colVal;
        });

        const cardsHtml = colRows
          .map((row) => {
            const rowId = String(row.id ?? '');
            const titleVal = row[table.primaryField] ?? `#${rowId}`;
            const metaFields = displayFields
              .filter((f) => f.name !== table.primaryField && f.name !== groupFieldName)
              .slice(0, 4)
              .map(
                (f) =>
                  `<div><strong>${escapeHtml(f.name)}:</strong> ${formatCellValue(f, row[f.name])}</div>`,
              )
              .join('');

            const moveButtons =
              canMoveKanban && configuredChoices.length > 0
                ? configuredChoices
                    .filter((choice) => choice !== colVal)
                    .map((choice) => {
                      const vals = JSON.stringify({ _csrf: csrfToken, [groupFieldName]: choice });
                      return `<button type="button" class="btn btn-sm" hx-patch="${escapeAttr(`${pageUrl}/records/${encodeURIComponent(rowId)}`)}" hx-vals="${escapeAttr(vals)}" hx-target="#ui-region" hx-swap="outerHTML">→ ${escapeHtml(choice)}</button>`;
                    })
                    .join('')
                : '';

            const deleteBtn = canDeleteRow
              ? `<button type="button" class="btn btn-sm btn-danger" hx-delete="${escapeAttr(`${pageUrl}/records/${encodeURIComponent(rowId)}`)}" hx-vals="${escapeAttr(JSON.stringify({ _csrf: csrfToken }))}" hx-confirm="¿Eliminar este registro?" hx-target="#ui-region" hx-swap="outerHTML">Eliminar</button>`
              : '';

            return `
              <article class="kanban-card">
                <div class="kanban-card-title">${escapeHtml(titleVal)}</div>
                <div class="kanban-card-meta">${metaFields}</div>
                ${moveButtons || deleteBtn ? `<div class="card-actions">${moveButtons}${deleteBtn}</div>` : ''}
              </article>`;
          })
          .join('');

        return `
          <div class="kanban-col">
            <div class="kanban-col-head">
              <span>${escapeHtml(colVal)}</span>
              <span class="badge badge-soft">${colRows.length}</span>
            </div>
            ${cardsHtml || '<p class="help">Sin elementos</p>'}
          </div>`;
      })
      .join('');

    return `
      <div id="ui-region" hx-get="${escapeAttr(`${pageUrl}/fragment?limit=${limit}&offset=${offset}`)}" hx-trigger="sse:active, sse:db_event" hx-swap="outerHTML" hx-include="#ui-search-input">
        <div class="kanban-board">${colHtml}</div>
        ${renderPager({ pageUrl, total, limit, offset, count: rows.length, searchQuery })}
      </div>`;
  }

  if (page.type === 'list') {
    const cardsHtml = rows
      .map((row) => {
        const rowId = String(row.id ?? '');
        const titleVal = row[table.primaryField] ?? `#${rowId}`;
        const bodyFields = displayFields
          .filter((f) => f.name !== table.primaryField)
          .map(
            (f) =>
              `<div style="margin-top:6px;font-size:0.86rem;"><span class="muted">${escapeHtml(f.name)}:</span> ${formatCellValue(f, row[f.name])}</div>`,
          )
          .join('');
        const editPanel = canUpdateRow
          ? renderInlineEditPanel({
              pageUrl,
              rowId,
              row,
              editableFields,
              linkOptions: inlineLinkOptions,
              csrfToken,
            })
          : '';
        const deleteBtn = canDeleteRow
          ? `<button type="button" class="btn btn-sm btn-danger" hx-delete="${escapeAttr(`${pageUrl}/records/${encodeURIComponent(rowId)}`)}" hx-vals="${escapeAttr(JSON.stringify({ _csrf: csrfToken }))}" hx-confirm="¿Eliminar este registro?" hx-target="#ui-region" hx-swap="outerHTML">Eliminar</button>`
          : '';
        const actionsBar =
          editPanel || deleteBtn ? `<div class="card-actions">${editPanel}${deleteBtn}</div>` : '';
        return `
          <article class="list-item">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
              <h3 style="margin:0;font-size:1.02rem;">${escapeHtml(titleVal)}</h3>
              <span class="badge badge-soft">#${escapeHtml(rowId)}</span>
            </div>
            ${bodyFields}
            ${actionsBar}
          </article>`;
      })
      .join('');

    return `
      <div id="ui-region" hx-get="${escapeAttr(`${pageUrl}/fragment?limit=${limit}&offset=${offset}`)}" hx-trigger="sse:active, sse:db_event" hx-swap="outerHTML" hx-include="#ui-search-input">
        ${rows.length === 0 ? '<div class="card"><p class="subtitle">Sin registros para mostrar.</p></div>' : `<div class="list-grid">${cardsHtml}</div>`}
        ${renderPager({ pageUrl, total, limit, offset, count: rows.length, searchQuery })}
      </div>`;
  }

  // Default: 'table'
  const showActionsCol = (canUpdateRow && editableFields.length > 0) || canDeleteRow;
  const headCols = [
    '<th>ID</th>',
    ...displayFields.map((f) => `<th>${escapeHtml(f.name)}</th>`),
    ...(showActionsCol ? ['<th>Acciones</th>'] : []),
  ].join('');

  const bodyRows = rows
    .map((row) => {
      const rowId = String(row.id ?? '');
      const editPanel = canUpdateRow
        ? renderInlineEditPanel({
            pageUrl,
            rowId,
            row,
            editableFields,
            linkOptions: inlineLinkOptions,
            csrfToken,
          })
        : '';
      const deleteBtn = canDeleteRow
        ? `<button type="button" class="btn btn-sm btn-danger" hx-delete="${escapeAttr(`${pageUrl}/records/${encodeURIComponent(rowId)}`)}" hx-vals="${escapeAttr(JSON.stringify({ _csrf: csrfToken }))}" hx-confirm="¿Eliminar registro?" hx-target="#ui-region" hx-swap="outerHTML">Eliminar</button>`
        : '';
      const cells = [
        `<td><code>#${escapeHtml(rowId)}</code></td>`,
        ...displayFields.map((f) => `<td>${formatCellValue(f, row[f.name])}</td>`),
        ...(showActionsCol ? [`<td><div style="display:flex;flex-wrap:wrap;gap:6px;align-items:flex-start;">${editPanel}${deleteBtn}</div></td>`] : []),
      ].join('');
      return `<tr>${cells}</tr>`;
    })
    .join('');

  const totalCols = displayFields.length + 1 + (showActionsCol ? 1 : 0);

  return `
    <div id="ui-region" hx-get="${escapeAttr(`${pageUrl}/fragment?limit=${limit}&offset=${offset}`)}" hx-trigger="sse:active, sse:db_event" hx-swap="outerHTML" hx-include="#ui-search-input">
      <div class="card">
        <div class="table-wrap">
          <table>
            <thead><tr>${headCols}</tr></thead>
            <tbody>${bodyRows || `<tr><td colspan="${totalCols}" class="muted">Sin registros para mostrar.</td></tr>`}</tbody>
          </table>
        </div>
        ${renderPager({ pageUrl, total, limit, offset, count: rows.length, searchQuery })}
      </div>
    </div>`;
}

function renderPager(opts: {
  pageUrl: string;
  total: number;
  limit: number;
  offset: number;
  count: number;
  searchQuery: string;
}): string {
  const { pageUrl, total, limit, offset, count, searchQuery } = opts;
  const qParam = searchQuery ? `&q=${encodeURIComponent(searchQuery)}` : '';
  const prevOffset = Math.max(0, offset - limit);
  const nextOffset = offset + limit;
  const hasPrev = offset > 0;
  const hasNext = offset + count < total;

  return `
    <div class="pager">
      <span>Mostrando ${count} de ${total} registros</span>
      <div style="display:flex;gap:8px;">
        ${
          hasPrev
            ? `<button type="button" class="btn btn-sm" hx-get="${escapeAttr(`${pageUrl}/fragment?limit=${limit}&offset=${prevOffset}${qParam}`)}" hx-target="#ui-region" hx-swap="outerHTML">← Anterior</button>`
            : ''
        }
        ${
          hasNext
            ? `<button type="button" class="btn btn-sm" hx-get="${escapeAttr(`${pageUrl}/fragment?limit=${limit}&offset=${nextOffset}${qParam}`)}" hx-target="#ui-region" hx-swap="outerHTML">Siguiente →</button>`
            : ''
        }
      </div>
    </div>`;
}

export function renderViewPage(opts: {
  page: UiPageRecord;
  table: AirtableTable;
  airtable: AirtableEngine;
  rows: Record<string, unknown>[];
  total: number;
  limit: number;
  offset: number;
  searchQuery: string;
  csrfToken: string;
  basePath: string;
  principal?: AuthPrincipal | null;
  logoutCsrfToken?: string;
  viewVisibleFields?: string[];
  writableFieldNames?: string[];
}): string {
  const {
    page,
    table,
    airtable,
    rows,
    total,
    limit,
    offset,
    searchQuery,
    csrfToken,
    basePath,
    principal,
    logoutCsrfToken,
    viewVisibleFields,
    writableFieldNames,
  } = opts;
  const pageUrl = `${basePath}/${page.slug}`;
  const fragment = renderViewFragment({
    page,
    table,
    rows,
    total,
    limit,
    offset,
    searchQuery,
    csrfToken,
    basePath,
    principal,
    viewVisibleFields,
    writableFieldNames,
    airtable,
  });

  const liveAttr = page.liveSse ? ` hx-ext="sse" sse-connect="${escapeAttr(`${pageUrl}/events`)}"` : '';

  const body = `
    <main class="shell">
      <div class="topbar">
        <div>
          <h1>${escapeHtml(page.title)}</h1>
          ${page.description ? `<p class="subtitle">${escapeHtml(page.description)}</p>` : ''}
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          ${page.liveSse ? '<span class="live-pill">● En vivo SSE</span>' : ''}
          <span class="badge badge-soft">${escapeHtml(page.baseId)}.${escapeHtml(page.tableSlug)}</span>
          ${renderSessionBar({ principal, basePath, logoutCsrfToken, nextPath: pageUrl })}
        </div>
      </div>

      ${renderQuickCreatePanel({ page, table, airtable, csrfToken, pageUrl, principal, writableFieldNames })}

      <div class="toolbar">
        <div class="search-box">
          <input
            id="ui-search-input"
            type="search"
            name="q"
            value="${escapeAttr(searchQuery)}"
            placeholder="Buscar en ${escapeAttr(table.name)}..."
            hx-get="${escapeAttr(`${pageUrl}/fragment`)}"
            hx-trigger="input changed delay:250ms, search"
            hx-target="#ui-region"
            hx-swap="outerHTML"
          />
        </div>
        <button
          type="button"
          class="btn"
          hx-get="${escapeAttr(`${pageUrl}/fragment`)}"
          hx-target="#ui-region"
          hx-swap="outerHTML"
          hx-include="#ui-search-input"
        >
          Actualizar
        </button>
      </div>

      <div id="ui-view-feedback" style="margin-bottom:12px;"></div>

      <div id="ui-live-shell"${liveAttr}>
        ${fragment}
      </div>
    </main>`;

  return wrapDocument({
    basePath,
    title: page.title,
    accent: page.theme.accent,
    mode: page.theme.mode,
    body,
  });
}
