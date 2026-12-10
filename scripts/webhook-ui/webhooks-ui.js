import { connectWebhooksLive } from './webhooks-live.js';
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; };
const field = (label, control, help) => { const n = el('label', undefined, 'wh-field'); n.append(el('span', label), control); if (help) n.append(el('small', help)); return n; };
const input = (value = '', type = 'text') => { const n = el('input'); n.type = type; n.value = value; return n; };
const select = (options, value) => { const n = el('select'); for (const [v, label] of options) { const o = el('option', label); o.value = v; n.append(o); } n.value = value; return n; };
const date = value => value ? new Date(value).toLocaleString() : '—';
const states = { pending: 'Pendiente', inflight: 'En curso', retry: 'Reintento programado', delivered: 'Entregada', blocked: 'Bloqueada', failed: 'Fallida', archived: 'Archivada' };
const names = { stripe: 'Stripe', standard: 'Standard Webhooks', hmac: 'HMAC' };
const listValues = value => [...new Set(value.split(/[,\n]/).map(s => s.trim()).filter(Boolean))];
async function confirmChange(title, text, action = 'Confirmar') {
  return new Promise(resolve => {
    const d = el('dialog', undefined, 'wh-dialog'); d.setAttribute('aria-label', title); const h = el('h2', title); const actions = el('div', undefined, 'wh-actions');
    for (const [label, value] of [['Cancelar', ''], [action, 'yes']]) { const b = el('button', label, value ? 'wh-primary' : ''); b.type = 'button'; b.onclick = () => d.close(value); actions.append(b); }
    d.append(h, el('p', text), actions); d.onclose = () => { const accepted = d.returnValue === 'yes'; d.remove(); resolve(accepted); }; document.body.append(d); d.showModal();
  });
}

export function mountWebhooks(root, app, initial, close) {
  let data = initial, selected = null, direction = 'all', query = '', busy = false, dirty = false, disposed = false, page = 0, tab = 'config', filter = '', selectedDelivery = null, pendingLiveId = null, renderVersion = 0;
  const shell = el('section', undefined, 'wh-panel'); root.replaceChildren(shell);
  const header = el('header', undefined, 'wh-header'), heading = el('div'), actions = el('div', undefined, 'wh-actions');
  heading.append(el('div', 'AGENTBASE · INTEGRACIONES', 'wh-eyebrow'), el('h1', 'Webhooks'), el('p', 'Recibe datos, envía eventos y sigue cada entrega.'));
  const liveStatus = el('span', 'Conectando…', 'wh-live'); liveStatus.setAttribute('role', 'status'); liveStatus.setAttribute('aria-label', 'Estado de actualización en vivo'); heading.append(liveStatus);
  const status = el('p', '', 'wh-status'); status.setAttribute('role', 'status');
  const layout = el('div', undefined, 'wh-layout'), aside = el('aside', undefined, 'wh-aside'), editor = el('section', undefined, 'wh-editor');
  editor.setAttribute('aria-label', 'Detalle del webhook');
  const alive = () => !disposed && root.isConnected && root.contains(shell);
  const announce = (text, error = false) => { if (!alive()) return; status.textContent = text; status.className = error ? 'wh-status wh-error' : 'wh-status'; status.setAttribute('role', error ? 'alert' : 'status'); };
  const call = async (name, args = {}) => { const r = await app.callServerTool({ name, arguments: args }); if (r.isError) throw new Error(r.content?.find(c => c.type === 'text')?.text || 'No se pudo completar la operación.'); return r; };
  const btn = (text, fn, cls = '') => { const n = el('button', text, cls); n.type = 'button'; n.onclick = () => { if (!busy) void fn(); }; return n; };
  async function run(fn) {
    if (busy || !alive()) return; busy = true; shell.setAttribute('aria-busy', 'true'); announce('');
    const controls = [...shell.querySelectorAll('button,input,select,textarea')].map(n => [n, n.disabled]); controls.forEach(([n]) => { n.disabled = true; });
    try { return await fn(); } catch (e) { announce(e.message || 'No se pudo completar la operación. Actualiza para comprobar el resultado.', true); }
    finally { busy = false; if (alive()) shell.removeAttribute('aria-busy'); for (const [n, disabled] of controls) if (n.isConnected) n.disabled = disabled; if (pendingLiveId) queueMicrotask(flushLiveRefresh); }
  }
  async function flushLiveRefresh() {
    if (!alive() || busy || !pendingLiveId) return;
    if (selected?.id !== pendingLiveId || tab !== 'receipts') { pendingLiveId = null; return; }
    pendingLiveId = null;
    await run(async () => { await drawEditor(); announce('Eventos actualizados en vivo.'); });
  }
  function liveChange(event) {
    if (!alive() || selected?.direction !== 'incoming' || !selected.id || tab !== 'receipts') return;
    if (event.connected || event.table === selected.table_name) { pendingLiveId = selected.id; void flushLiveRefresh(); }
  }
  const canLeave = async () => !dirty || await confirmChange('Hay cambios sin guardar', '¿Descartar este borrador para continuar?', 'Descartar borrador');
  function context() { try { const r = app.updateModelContext?.({ structuredContent: { section: 'webhooks', webhookId: selected?.id ?? null, name: selected?.name ?? null, direction: selected?.direction ?? null, tab, deliveryId: selectedDelivery ?? null } }); r?.catch?.(() => {}); } catch {} }
  async function reload() { const r = await call('agentbase_webhooks_list'); if (!alive()) return; data = r.structuredContent; if (selected?.id) selected = data.webhooks.find(h => h.id === selected.id) ?? null; drawList(); }
  async function refresh() { if (!await canLeave()) return; await run(async () => { dirty = false; await reload(); await drawEditor(); announce('Conexiones actualizadas.'); }); }
  function showSecret(value) {
    if (!value || !alive()) return;
    const d = el('dialog', undefined, 'wh-dialog'); d.setAttribute('aria-label', 'Guarda el secreto de firma'); const secret = input(value, 'password'); secret.readOnly = true; secret.autocomplete = 'off'; secret.setAttribute('aria-label', 'Secreto de firma generado');
    const row = el('div', undefined, 'wh-actions');
    const copy = el('button', 'Copiar secreto'); copy.type = 'button'; copy.onclick = async () => { try { await navigator.clipboard.writeText(secret.value); copy.textContent = 'Copiado'; } catch { copy.textContent = 'No se pudo copiar'; } };
    const done = el('button', 'He guardado el secreto', 'wh-primary'); done.type = 'button'; done.onclick = () => d.close();
    row.append(copy, done); d.append(el('h2', 'Guarda el secreto de firma'), el('p', 'Se muestra una sola vez. Configúralo en el servicio conectado y guárdalo en un lugar seguro.'), secret, row);
    d.onclose = () => { secret.value = ''; value = ''; d.remove(); }; document.body.append(d); d.showModal();
  }
  async function choose(h) { if (!await canLeave()) return; selected = h; dirty = false; tab = 'config'; page = 0; selectedDelivery = null; drawList(); await drawEditor(); }
  async function create(kind) { if (!await canLeave()) return; selected = { direction: kind }; dirty = false; tab = 'config'; selectedDelivery = null; drawList(); drawConfig(); context(); }
  actions.append(btn('Actualizar', refresh), btn('Nuevo entrante', () => create('incoming'), 'wh-primary'), btn('Nuevo saliente', () => create('outgoing')));
  if (close) actions.append(btn('Volver al explorador', async () => { if (await canLeave()) { dispose(); close(); } }));
  header.append(heading, actions); shell.append(header, status, layout); layout.append(aside, editor);
  const typeFilter = select([['all', 'Todas las conexiones'], ['incoming', 'Entrantes'], ['outgoing', 'Salientes']], direction); typeFilter.setAttribute('aria-label', 'Filtrar conexiones por dirección');
  const search = input(); search.placeholder = 'Buscar conexión'; search.setAttribute('aria-label', 'Buscar conexión');
  const count = el('p', '', 'wh-muted'), list = el('div', undefined, 'wh-connections');
  aside.append(typeFilter, search, count, list); typeFilter.onchange = () => { direction = typeFilter.value; drawList(); }; search.oninput = () => { query = search.value.toLowerCase(); drawList(); };
  function drawList() {
    list.replaceChildren(); const visible = data.webhooks.filter(h => (direction === 'all' || h.direction === direction) && `${h.name} ${h.table_name} ${h.provider}`.toLowerCase().includes(query));
    count.textContent = `${visible.length} conexiones · ${data.webhooks.filter(h => h.enabled).length} activas`;
    for (const h of visible) { const b = btn('', () => run(() => choose(h)), `wh-connection${h.id === selected?.id ? ' wh-selected' : ''}`); b.append(el('strong', h.name), el('small', `${h.direction === 'incoming' ? '↙ Entrante' : '↗ Saliente'} · ${names[h.provider] || h.provider}`), el('span', h.enabled ? 'Activa' : 'Pausada', 'wh-badge ' + (h.enabled ? 'wh-ok' : 'wh-idle'))); list.append(b); }
    if (!visible.length) list.append(el('p', 'No hay conexiones con este filtro.', 'wh-muted'));
  }
  async function drawEditor() {
    if (!alive()) return; renderVersion++; context(); editor.replaceChildren();
    if (!selected) { const empty = el('div', undefined, 'wh-empty'); empty.append(el('div', '↙  ↗', 'wh-empty-icon'), el('h2', 'Conecta tus servicios'), el('p', 'Crea un receptor para guardar eventos como los de Stripe o envía cambios de tus tablas a otro servicio.')); editor.append(empty); return; }
    const h = el('div', undefined, 'wh-detail-head'); h.append(el('h2', selected.name || (selected.direction === 'incoming' ? 'Nuevo webhook entrante' : 'Nuevo webhook saliente')));
    if (selected.id) h.append(el('span', selected.enabled ? 'Activa' : 'Pausada', 'wh-badge ' + (selected.enabled ? 'wh-ok' : 'wh-idle'))); editor.append(h);
    if (selected.id) {
      const nav = el('nav', undefined, 'wh-tabs'); nav.setAttribute('aria-label', 'Secciones de la conexión');
      for (const [key, title] of [['config', 'Configuración'], [selected.direction === 'incoming' ? 'receipts' : 'deliveries', selected.direction === 'incoming' ? 'Eventos recibidos' : 'Entregas']]) nav.append(btn(title, async () => { if (!await canLeave()) return; dirty = false; tab = key; page = 0; await run(drawEditor); }, tab === key ? 'wh-tab-active' : ''));
      editor.append(nav);
    }
    if (tab === 'receipts') return drawReceipts();
    if (tab === 'deliveries') return drawDeliveries();
    drawConfig(false);
  }
  function drawConfig(clear = true) {
    if (clear) editor.replaceChildren(); if (!selected) return;
    const existing = Boolean(selected.id), incoming = selected.direction === 'incoming';
    if (!existing) editor.append(el('h2', incoming ? 'Nuevo webhook entrante' : 'Nuevo webhook saliente'));
    const form = el('form', undefined, 'wh-form'), grid = el('div', undefined, 'wh-grid');
    const name = input(selected.name || ''); name.required = true; name.maxLength = 120;
    const provider = select([['stripe', 'Stripe'], ['standard', 'Standard Webhooks'], ['hmac', 'HMAC genérico']], selected.provider || 'stripe'); provider.disabled = existing;
    const options = data.targetTables.filter(t => incoming ? t.canReceive : t.canSend);
    const table = select([...(incoming && data.canCreateInbox ? [['', 'Crear una tabla para estos eventos']] : []), ...options.map(t => [t.name, t.name.replace('__', ' · ')])], selected.table_name || (incoming && data.canCreateInbox ? '' : options[0]?.name || ''));
    table.disabled = existing; if (!incoming || !data.canCreateInbox) table.required = true;
    grid.append(field('Nombre de la conexión', name)); if (incoming) grid.append(field('Proveedor', provider));
    grid.append(field(incoming ? 'Guardar eventos en' : 'Tabla que envía eventos', table));
    const url = input(selected.url || ''); url.type = 'url'; url.placeholder = 'https://servicio.example/webhook'; url.required = !incoming; url.readOnly = existing;
    if (!incoming) grid.append(field('URL de destino', url));
    if (incoming && selected.endpointUrl) { const endpoint = input(selected.endpointUrl); endpoint.readOnly = true; grid.append(field('URL para registrar en el proveedor', endpoint)); }
    const secret = input('', 'password'); secret.autocomplete = 'new-password'; secret.minLength = 16; secret.maxLength = 512;
    const secretHelp = el('small', '', 'wh-muted'); const secretField = field(existing ? 'Sustituir secreto de firma' : 'Secreto de firma', secret); secretField.append(secretHelp); grid.append(secretField);
    const enabled = input('', 'checkbox'); enabled.checked = existing ? selected.enabled : false;
    grid.append(field('Conexión activa', enabled, 'Puedes guardar la conexión pausada y activarla cuando el proveedor esté configurado.'));
    const types = el('textarea'); types.rows = 3; types.value = (selected.eventTypes || []).join('\n'); types.placeholder = 'checkout.session.completed\npayment_intent.succeeded';
    if (incoming) grid.append(field('Tipos de eventos aceptados', types, 'Uno por línea. Vacío acepta todos.'));
    const ops = {}; if (!incoming) { const box = el('fieldset', undefined, 'wh-operations'); box.append(el('legend', 'Enviar cuando haya'));
      for (const [key, title] of [['create', 'Creaciones'], ['update', 'Ediciones'], ['delete', 'Eliminaciones']]) { const n = input('', 'checkbox'); n.checked = (selected.operations || ['create', 'update', 'delete']).includes(key); n.disabled = existing; ops[key] = n; box.append(field(title, n)); } grid.append(box); }
    const advanced = el('details', undefined, 'wh-advanced'); advanced.append(el('summary', incoming ? 'Asignación de campos' : 'Filtros de eventos'));
    const payloadColumn = select([], selected.payloadColumn || 'payload'), mapping = el('textarea'), filters = el('textarea'); mapping.rows = 5; filters.rows = 5;
    mapping.value = JSON.stringify(selected.mapping || {}, null, 2); mapping.placeholder = '{"importe":"/data/object/amount_total"}'; filters.value = JSON.stringify(selected.filters || [], null, 2);
    mapping.readOnly = existing; filters.readOnly = existing; payloadColumn.disabled = existing;
    function payloadOptions() { payloadColumn.replaceChildren(); const columns = options.find(t => t.name === table.value)?.columns || [{ name: 'payload', type: 'TEXT' }]; for (const c of columns) { const o = el('option', c.name); o.value = c.name; payloadColumn.append(o); } payloadColumn.value = columns.some(c => c.name === (selected.payloadColumn || 'payload')) ? selected.payloadColumn || 'payload' : columns.find(c => /TEXT|JSON/i.test(c.type))?.name || columns[0]?.name || ''; }
    payloadOptions(); table.onchange = () => { dirty = true; payloadOptions(); };
    if (incoming) advanced.append(field('Columna con el evento completo', payloadColumn), field('Campos extraídos del evento (JSON)', mapping, 'Ejemplo: {"importe":"/data/object/amount_total"}. La tabla debe tener esas columnas.'));
    else advanced.append(field('Condiciones (JSON)', filters, 'Ejemplo: [{"column":"estado","operator":"eq","value":"pagado"}]. Vacío [] envía todos.'));
    function providerHelp() { secret.required = incoming && provider.value === 'stripe' && enabled.checked && !selected.hasSecret; secretHelp.textContent = existing ? 'Déjalo vacío para conservar el secreto actual.' : incoming && provider.value === 'stripe' ? 'Puedes guardar sin secreto, registrar la URL en Stripe y volver con su whsec_. No uses una API key.' : 'Vacío genera uno nuevo que recibirás una sola vez.'; }
    provider.onchange = () => { dirty = true; providerHelp(); }; enabled.onchange = () => { dirty = true; providerHelp(); }; providerHelp();
    form.oninput = () => { dirty = true; }; form.append(grid, advanced);
    const row = el('div', undefined, 'wh-actions'); const save = el('button', existing ? 'Guardar configuración' : 'Crear conexión', 'wh-primary'); save.type = 'submit'; row.append(save); form.append(row);
    form.onsubmit = e => { e.preventDefault(); if (!form.reportValidity()) return; void run(async () => {
      let parsedMapping, parsedFilters;
      try { if (!existing) { if (incoming) { parsedMapping = JSON.parse(mapping.value || '{}'); if (!parsedMapping || Array.isArray(parsedMapping) || typeof parsedMapping !== 'object') throw new Error(); } else { parsedFilters = JSON.parse(filters.value || '[]'); if (!Array.isArray(parsedFilters)) throw new Error(); } } } catch { throw new Error('Revisa el JSON de asignación o filtros. Tu borrador se conserva.'); }
      const values = { name: name.value.trim(), enabled: enabled.checked, ...(secret.value ? { secret: secret.value } : {}), ...(incoming ? { eventTypes: listValues(types.value) } : {}) };
      let result;
      if (existing) result = await call('agentbase_webhooks_save', { id: selected.id, expectedRevision: selected.revision, ...values });
      else result = await call('agentbase_webhooks_create', { direction: selected.direction, ...values, ...(incoming ? { provider: provider.value, ...(table.value ? { table: table.value, payloadColumn: payloadColumn.value, mapping: parsedMapping } : {}) } : { table: table.value, url: url.value, operations: Object.keys(ops).filter(k => ops[k].checked), filters: parsedFilters }) });
      secret.value = ''; if (!alive()) return; dirty = false; selected = result.structuredContent.webhook; await reload(); await drawEditor(); announce(existing ? 'Configuración guardada.' : 'Conexión creada.'); showSecret(result._meta?.issuedSecret);
    }); };
    editor.append(form);
    if (existing) {
      const manage = el('div', undefined, 'wh-manage'), buttons = el('div', undefined, 'wh-actions');
      const act = async action => {
        if (!await canLeave()) return;
        if (action === 'trash' && !await confirmChange('Enviar a la papelera', 'La conexión se pausará y podrás restaurarla. Los eventos recibidos y las entregas se conservan.', 'Enviar a papelera')) return;
        if (action === 'test' && !await confirmChange('Probar envío', 'Se enviará un evento sintético al destino configurado.', 'Enviar prueba')) return;
        await run(async () => { const r = await call('agentbase_webhooks_action', { id: selected.id, expectedRevision: selected.revision, action }); dirty = false; if (action === 'trash') selected = null; await reload(); if (action === 'test') { tab = 'deliveries'; selectedDelivery = r.structuredContent.deliveryId || null; page = 0; } await drawEditor(); announce(action === 'trash' ? 'Conexión enviada a la papelera.' : action === 'test' ? r.structuredContent.delivered ? 'Prueba entregada.' : 'Prueba registrada. Revisa su entrega e intentos.' : 'Estado actualizado.'); });
      };
      buttons.append(btn(selected.enabled ? 'Pausar conexión' : 'Activar conexión', () => act(selected.enabled ? 'pause' : 'resume')));
      if (!incoming) { const test = btn('Probar envío', () => act('test')); test.disabled = !selected.enabled; buttons.append(test); }
      buttons.append(btn('Enviar a papelera', () => act('trash'), 'wh-danger')); manage.append(el('h3', 'Administrar conexión'), buttons, el('p', selected.id, 'wh-code')); editor.append(manage);
    }
  }
  function tableView(columns, rows) { const wrap = el('div', undefined, 'wh-table-wrap'), t = el('table'), head = el('thead'), tr = el('tr'), body = el('tbody'); columns.forEach(c => { const th = el('th', c); th.scope = 'col'; tr.append(th); }); head.append(tr); t.append(head, body); for (const row of rows) { const r = el('tr'); for (const value of row) { const td = el('td'); if (value instanceof Node) td.append(value); else td.textContent = String(value ?? '—'); r.append(td); } body.append(r); } wrap.append(t); return wrap; }
  function pager(length, redraw) { const n = el('div', undefined, 'wh-pager'); const prev = btn('Anterior', () => run(async () => { page--; await redraw(); })), next = btn('Siguiente', () => run(async () => { page++; await redraw(); })); prev.disabled = page === 0; next.disabled = length < 25; n.append(prev, el('span', `Página ${page + 1}`), next); return n; }
  async function drawReceipts() {
    const version = renderVersion, selectedId = selected.id;
    const r = await call('webhooks_receipts', { id: selectedId, limit: 25, offset: page * 25 }); if (!alive() || version !== renderVersion || selected?.id !== selectedId || tab !== 'receipts') return;
    const rows = r.structuredContent.receipts; editor.append(el('p', 'Cada evento firmado se guarda una sola vez. Los reintentos del proveedor no crean filas adicionales.', 'wh-muted'));
    editor.append(btn('Actualizar eventos', () => run(drawEditor)));
    editor.append(tableView(['Evento', 'Tipo', 'Resultado', 'Registro', 'Recibido', 'Datos'], rows.map(r => [r.event_id, r.event_type, r.status === 'stored' ? 'Guardado' : 'Ignorado', r.row_id, date(r.received_at), btn('Ver datos', () => run(() => showReceipt(r.event_id)))])));
    editor.append(el('p', `${rows.length} eventos en esta página`, 'wh-muted'));
    if (!rows.length) editor.append(el('p', 'Todavía no hay eventos recibidos.', 'wh-empty')); editor.append(pager(rows.length, drawEditor));
  }
  async function showReceipt(eventId) {
    const webhookId = selected.id;
    const response = await call('agentbase_webhooks_receipt_data', { id: webhookId, eventId });
    if (!alive() || selected?.id !== webhookId || tab !== 'receipts') return;
    const data = response._meta?.receiptData; if (!data) throw new Error('No se pudieron cargar los datos del evento.');
    const dialog = el('dialog', undefined, 'wh-dialog wh-event-dialog'); dialog.setAttribute('aria-label', 'Datos del evento recibido');
    const title = el('h2', 'Datos del evento'), close = el('button', 'Cerrar', 'wh-primary'); close.type = 'button'; close.onclick = () => dialog.close();
    const top = el('div', undefined, 'wh-detail-head'); top.append(title, close); dialog.append(top, el('p', eventId, 'wh-code'), el('p', `${data.receipt.event_type} · Registro ${data.receipt.row_id ?? '—'} · ${date(data.receipt.received_at)}`, 'wh-muted'));
    if (!data.record) dialog.append(el('p', data.receipt.status === 'stored' ? 'El registro ya no está en la tabla. El recibo se conserva; revisa la papelera si fue eliminado.' : 'Este evento fue ignorado y no creó un registro.'));
    else {
      dialog.append(el('h3', 'Evento completo guardado'), el('pre', JSON.stringify(data.payload, null, 2), 'wh-json'));
      const fields = Object.entries(data.record).filter(([name]) => name !== data.payloadColumn);
      const details = el('details', undefined, 'wh-advanced'); details.append(el('summary', 'Campos del registro guardado'), tableView(['Campo', 'Valor'], fields.map(([name, value]) => [name, typeof value === 'object' ? JSON.stringify(value) : value]))); dialog.append(details);
    }
    dialog.onclose = () => { dialog.replaceChildren(); dialog.remove(); }; document.body.append(dialog); dialog.showModal();
  }
  async function drawDeliveries() {
    const toolbar = el('div', undefined, 'wh-actions'), stateFilter = select([['', 'Todos los estados'], ...Object.entries(states)], filter); stateFilter.setAttribute('aria-label', 'Filtrar entregas por estado');
    stateFilter.onchange = () => { filter = stateFilter.value; page = 0; void run(drawEditor); }; toolbar.append(stateFilter, btn('Actualizar entregas', () => run(drawEditor))); editor.append(toolbar);
    const r = await call('webhooks_deliveries', { subscriptionId: selected.id, ...(filter ? { state: filter } : {}), limit: 25, offset: page * 25 }); if (!alive()) return;
    const rows = r.structuredContent.deliveries;
    editor.append(tableView(['Evento', 'Estado', 'Intentos', 'HTTP', 'Próximo intento', 'Detalle'], rows.map(d => [d.event_id, states[d.state], d.attempts, d.last_status, ['pending', 'retry'].includes(d.state) ? date(d.due_at) : '—', btn('Ver intentos', () => run(() => showDelivery(d.id)))])));
    if (!rows.length) editor.append(el('p', 'No hay entregas con este filtro.', 'wh-empty')); editor.append(pager(rows.length, drawEditor));
    const detail = el('section', undefined, 'wh-delivery-detail'); detail.setAttribute('aria-label', 'Historial de intentos'); editor.append(detail);
    if (selectedDelivery) await showDelivery(selectedDelivery);
  }
  async function showDelivery(id) {
    const response = await call('webhooks_delivery_status', { id }); if (!alive() || tab !== 'deliveries') return;
    selectedDelivery = id; context(); const d = response.structuredContent.delivery, attempts = response.structuredContent.attempts;
    const detail = editor.querySelector('.wh-delivery-detail'); if (!detail) return; detail.replaceChildren(el('h3', 'Historial de intentos'), el('p', `${states[d.state]} · ${d.attempts} intentos`, 'wh-delivery-state'), el('p', d.event_id, 'wh-code'));
    detail.append(tableView(['Intento', 'Inicio', 'Final', 'HTTP', 'Resultado'], attempts.map(a => [a.attempt, date(a.started_at), date(a.finished_at), a.http_status, a.error_code || (a.finished_at ? 'Confirmada' : 'Sin confirmación')])));
    if (d.state === 'failed') detail.append(btn('Reintentar entrega', async () => {
      if (!await confirmChange('Reintentar entrega fallida', 'Se conservarán el evento y su historial. El receptor podría haber recibido un intento sin confirmación; deduplica por identificador.', 'Reintentar')) return;
      await run(async () => { await call('agentbase_webhooks_retry', { id, expectedAttempts: d.attempts }); await drawEditor(); announce('Reintento programado. Actualiza las entregas para ver el resultado.'); });
    }, 'wh-primary'));
    if (d.resolution) { detail.append(el('h3', 'Resolución'), el('p', d.resolution.reason, 'wh-delivery-state'), el('p', `${date(d.resolution.created_at)} · ${d.resolution.actor}`, 'wh-muted')); }
    if (d.last_error) detail.append(el('p', d.last_error, 'wh-muted'));
  }
  drawList(); void drawEditor();
  const stopLive = connectWebhooksLive(app, { origin: data.realtimeOrigin, onChange: liveChange, onState: state => {
    if (!alive()) return; liveStatus.dataset.state = state;
    liveStatus.textContent = { connecting: 'Conectando actualización en vivo…', live: 'En vivo', reconnecting: 'Reconectando actualización en vivo…', revoked: 'Acceso al canal en vivo revocado', unavailable: 'Actualización en vivo no disponible' }[state];
  } });
  const lifecycle = new MutationObserver(() => { if (!alive()) dispose(); }); lifecycle.observe(document.body, { childList: true, subtree: true });
  function dispose() { disposed = true; stopLive(); lifecycle.disconnect(); window.removeEventListener('pagehide', dispose); }
  window.addEventListener('pagehide', dispose, { once: true });
  return { dispose() { dispose(); root.replaceChildren(); } };
}
