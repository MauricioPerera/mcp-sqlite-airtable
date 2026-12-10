// One authenticated SSE connection. Timers retry broken connections only; they never read data.
export function connectWebhooksLive(app, { origin, onChange, onState, EventSourceImpl = globalThis.EventSource }) {
  let stopped = false, source = null, reconnectTimer = null, failures = 0;
  const closeSource = () => { source?.close(); source = null; };
  const stop = () => { stopped = true; clearTimeout(reconnectTimer); closeSource(); };
  function reconnect() {
    if (stopped || reconnectTimer !== null) return;
    closeSource(); onState('reconnecting');
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5));
    reconnectTimer = setTimeout(() => { reconnectTimer = null; void connect(); }, delay);
  }
  async function connect() {
    if (stopped) return;
    try {
      const result = await app.callServerTool({ name: 'agentbase_navigation_connect', arguments: {} });
      if (stopped) return;
      if (result.isError) throw new Error('No se pudo autenticar el canal en vivo.');
      const url = new URL(result._meta?.navigationStream?.url);
      if (url.origin !== new URL(origin).origin || url.pathname !== '/agentbase/navigation/stream') throw new Error('Canal en vivo inesperado.');
      const current = new EventSourceImpl(url.href); source = current;
      const active = () => !stopped && source === current;
      current.addEventListener('data_ready', () => { if (!active()) return; failures = 0; onState('live'); onChange({ connected: true }); });
      current.addEventListener('data_changed', event => { if (!active()) return; try { const data = JSON.parse(event.data); if (typeof data.table === 'string') onChange({ table: data.table }); } catch { /* Ignore malformed metadata. */ } });
      current.addEventListener('renew', () => { if (!active()) return; closeSource(); void connect(); });
      current.addEventListener('revoked', () => { if (!active()) return; stop(); onState('revoked'); });
      current.onerror = () => { if (active()) reconnect(); };
    } catch { if (!stopped) reconnect(); }
  }
  if (!origin || !EventSourceImpl) { onState('unavailable'); return stop; }
  onState('connecting'); void connect(); return stop;
}
