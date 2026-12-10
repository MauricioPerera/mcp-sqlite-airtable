export interface RenderSetupHtmlOptions {
  csrfToken: string;
  workerName: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeJsonEmbed(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function renderSetupHtml(options: RenderSetupHtmlOptions): string {
  const safeWorker = escapeHtml(options.workerName);
  const bootstrapJson = safeJsonEmbed({
    csrfToken: options.csrfToken,
    workerName: options.workerName,
  });

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Configuración Segura — AgentBase en Cloudflare</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b1020;
      --panel: #131a2e;
      --panel-alt: #19223c;
      --border: #2a375c;
      --text: #eef2ff;
      --muted: #9aa7c7;
      --accent: #f48120;
      --accent-hover: #ff943b;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #ef4444;
      --blue: #3b82f6;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 16px 48px;
      background: radial-gradient(circle at top right, #1b2547 0%, var(--bg) 55%);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
    }
    .container {
      max-width: 880px;
      margin: 0 auto;
      display: grid;
      gap: 18px;
    }
    .header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(244, 129, 32, 0.14);
      color: #ffb067;
      border: 1px solid rgba(244, 129, 32, 0.35);
    }
    h1 {
      margin: 0;
      font-size: 20px;
      font-weight: 700;
    }
    .subtitle {
      margin: 4px 0 0;
      color: var(--muted);
      font-size: 13px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 18px 20px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
    }
    .card-title {
      margin: 0 0 12px;
      font-size: 15px;
      font-weight: 600;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .status-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
      gap: 12px;
    }
    .stat {
      background: var(--panel-alt);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
    }
    .stat-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
    }
    .stat-value {
      margin-top: 4px;
      font-size: 14px;
      font-weight: 600;
      word-break: break-word;
    }
    .pill {
      display: inline-block;
      font-size: 11px;
      font-family: var(--mono);
      padding: 2px 8px;
      border-radius: 999px;
      margin: 2px 4px 2px 0;
      background: rgba(59, 130, 246, 0.16);
      border: 1px solid rgba(59, 130, 246, 0.35);
      color: #93c5fd;
    }
    .ok-text { color: var(--ok); }
    .warn-text { color: var(--warn); }
    .err-text { color: var(--err); }
    .form-grid {
      display: grid;
      gap: 14px;
    }
    label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 6px;
    }
    .hint {
      font-size: 12px;
      color: var(--muted);
      margin-top: 4px;
    }
    .input-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    input[type="text"],
    input[type="password"],
    select {
      flex: 1;
      min-width: 220px;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: #0c1224;
      color: var(--text);
      font-family: var(--mono);
      font-size: 13px;
      outline: none;
    }
    input[type="text"]:focus,
    input[type="password"]:focus,
    select:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px rgba(244, 129, 32, 0.2);
    }
    button {
      cursor: pointer;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 14px;
      font-size: 13px;
      font-weight: 600;
      color: var(--text);
      background: var(--panel-alt);
      transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
    }
    button:hover:not(:disabled) {
      border-color: #4b5d8f;
      background: #222d4f;
    }
    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #160c02;
    }
    .btn-primary:hover:not(:disabled) {
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }
    .btn-blue {
      background: #2563eb;
      border-color: #2563eb;
      color: #fff;
    }
    .btn-blue:hover:not(:disabled) {
      background: #3b82f6;
      border-color: #3b82f6;
    }
    .btn-danger {
      background: rgba(239, 68, 68, 0.14);
      border-color: rgba(239, 68, 68, 0.35);
      color: #fca5a5;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-top: 6px;
    }
    .check-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      cursor: pointer;
      user-select: none;
    }
    details {
      background: rgba(11, 16, 32, 0.45);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 14px;
    }
    summary {
      cursor: pointer;
      font-size: 13px;
      font-weight: 600;
      color: #cbd5e1;
    }
    .advanced-body {
      margin-top: 12px;
      display: grid;
      gap: 12px;
    }
    pre {
      margin: 0;
      padding: 12px;
      border-radius: 8px;
      background: #070b16;
      border: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 12px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .banner {
      padding: 10px 14px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 500;
      display: none;
    }
    .banner.show { display: block; }
    .banner.ok {
      background: rgba(34, 197, 94, 0.14);
      border: 1px solid rgba(34, 197, 94, 0.38);
      color: #86efac;
    }
    .banner.err {
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(239, 68, 68, 0.38);
      color: #fca5a5;
    }
    .strength {
      font-size: 12px;
      margin-top: 4px;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div>
        <div class="brand">
          <h1>AgentBase · Configurar Token MCP en Cloudflare</h1>
          <span class="badge">Solo localhost · 127.0.0.1</span>
        </div>
        <p class="subtitle">
          Define <code>MCP_API_TOKEN</code> en un formulario seguro sin exponerlo en historial de shell ni en el repositorio.
        </p>
      </div>
      <div class="input-row">
        <button id="refreshBtn" type="button">Actualizar estado</button>
        <button id="shutdownBtn" type="button" class="btn-danger">Cerrar interfaz</button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Estado del entorno</span>
        <span class="badge" id="workerBadge">${safeWorker}</span>
      </div>
      <div class="status-grid">
        <div class="stat">
          <div class="stat-label">Sesión Cloudflare (cf CLI)</div>
          <div class="stat-value" id="cfAuthStat">Consultando...</div>
        </div>
        <div class="stat">
          <div class="stat-label">Secretos vinculados al Worker</div>
          <div class="stat-value" id="cfSecretsStat">Consultando...</div>
        </div>
        <div class="stat">
          <div class="stat-label">Archivo local (.dev.vars)</div>
          <div class="stat-value" id="localStat">Consultando...</div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Configuración de secretos</span>
      </div>
      <form id="setupForm" class="form-grid" autocomplete="off">
        <div>
          <label for="tokenInput">MCP_API_TOKEN (mínimo 16 caracteres)</label>
          <div class="input-row">
            <input
              id="tokenInput"
              type="password"
              minlength="16"
              maxlength="512"
              required
              placeholder="Pega tu token o pulsa «Generar token seguro»"
              spellcheck="false"
            />
            <button id="toggleTokenBtn" type="button">Mostrar</button>
            <button id="generateTokenBtn" type="button">Generar token seguro (256-bit)</button>
            <button id="copyTokenBtn" type="button">Copiar token</button>
          </div>
          <div class="strength" id="strengthText">
            El token viaja por <code>127.0.0.1</code> directo a <code>wrangler secret put --stdin</code> o a <code>.dev.vars</code> (nunca por argumentos CLI ni al código fuente).
          </div>
        </div>

        <div>
          <label for="workerNameInput">Nombre del Worker</label>
          <input id="workerNameInput" type="text" value="${safeWorker}" pattern="[a-z0-9][a-z0-9\\-]{0,62}" required />
          <div class="hint">Detectado desde <code>cloudflare.config.ts</code>.</div>
        </div>

        <div id="accountRow" hidden>
          <label for="accountSelect">Cuenta de Cloudflare</label>
          <select id="accountSelect"></select>
          <div class="hint">Detectamos varias cuentas en tu sesión: se enviará <code>CLOUDFLARE_ACCOUNT_ID</code> al desplegar.</div>
        </div>

        <details>
          <summary>Opciones avanzadas (CORS, Hostnames, Webhooks)</summary>
          <div class="advanced-body">
            <div>
              <label for="originsInput">ALLOWED_ORIGINS (opcional)</label>
              <input id="originsInput" type="text" placeholder="Ej: https://app.tudominio.com,https://claude.ai o *" />
              <div class="hint">Lista separada por comas de orígenes web permitidos o <code>*</code>.</div>
            </div>
            <div>
              <label for="hostsInput">ALLOWED_HOSTNAMES (opcional)</label>
              <input id="hostsInput" type="text" placeholder="Ej: mcp.tudominio.com" />
            </div>
            <label class="check-row">
              <input id="privateWebhooksCheck" type="checkbox" />
              <span><code>ALLOW_PRIVATE_WEBHOOKS=true</code> (solo entornos controlados)</span>
            </label>
          </div>
        </details>

        <label class="check-row">
          <input id="alsoSaveLocalCheck" type="checkbox" />
          <span>Al subir/desplegar, guardar también una copia en <code>.dev.vars</code> (ignorado en git) para usar con <code>npm run cf:dev:local</code></span>
        </label>

        <div class="actions">
          <button id="saveLocalBtn" type="button">Guardar solo en .dev.vars (local)</button>
          <button id="pushSecretBtn" type="button" class="btn-blue">Subir secreto a Cloudflare</button>
          <button id="deployBtn" type="submit" class="btn-primary">Compilar y desplegar con secretos</button>
        </div>

        <div id="resultBanner" class="banner" role="status" aria-live="polite"></div>
      </form>
    </div>

    <div class="card" id="outputCard" hidden>
      <div class="card-title"><span>Registro de ejecución (secretos redactados)</span></div>
      <pre id="outputLog"></pre>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Cómo conectar tu cliente o agente MCP usando el token</span>
        <button id="copySnippetBtn" type="button">Copiar comando cliente</button>
      </div>
      <pre id="snippetBox"></pre>
      <p class="hint">
        Cuando termines de guardar o desplegar el token, pulsa <strong>Cerrar interfaz</strong> arriba para apagar este servidor local temporal.
      </p>
    </div>
  </div>

  <script>
    const BOOTSTRAP = ${bootstrapJson};
    const tokenInput = document.getElementById('tokenInput');
    const workerNameInput = document.getElementById('workerNameInput');
    const accountRow = document.getElementById('accountRow');
    const accountSelect = document.getElementById('accountSelect');
    let localOptionsInitialized=false;
    const originsInput = document.getElementById('originsInput');
    let availableAccounts = [];
    const hostsInput = document.getElementById('hostsInput');
    const privateWebhooksCheck = document.getElementById('privateWebhooksCheck');
    const alsoSaveLocalCheck = document.getElementById('alsoSaveLocalCheck');
    const strengthText = document.getElementById('strengthText');
    const resultBanner = document.getElementById('resultBanner');
    const outputCard = document.getElementById('outputCard');
    const outputLog = document.getElementById('outputLog');
    const snippetBox = document.getElementById('snippetBox');

    function randomBase64UrlToken() {
      const bytes = new Uint8Array(32);
      window.crypto.getRandomValues(bytes);
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/g, '');
    }

    function updateSnippet() {
      const worker = workerNameInput.value.trim() || 'mcp-sqlite-airtable';
      const hasTok = tokenInput.value.trim().length > 0;
      const masked = hasTok ? '<MCP_API_TOKEN_CONFIGURADO>' : '<TU_MCP_API_TOKEN>';
      snippetBox.textContent =
        '# Header HTTP para agentes MCP:\\n' +
        'Authorization: Bearer ' + masked + '\\n\\n' +
        '# Cliente de eventos en vivo conectado al Worker (workspace "crm"):\\n' +
        'npm run client -- --url https://' + worker + '.<tu-subdominio>.workers.dev/w/crm/mcp --mode stream';
    }

    function updateStrength() {
      const len = tokenInput.value.length;
      if (len === 0) {
        strengthText.textContent = 'Recomendación: usa al menos 32 caracteres aleatorios (256-bit).';
      } else if (len < 16) {
        strengthText.innerHTML = '<span class="err-text">Demasiado corto (' + len + '/16 mínimo).</span>';
      } else if (len < 32) {
        strengthText.innerHTML = '<span class="warn-text">Aceptable (' + len + ' caracteres). Se recomienda ≥ 32.</span>';
      } else {
        strengthText.innerHTML = '<span class="ok-text">Fuerte (' + len + ' caracteres).</span>';
      }
      updateSnippet();
    }

    function collectPayload() {
      return {
        token: tokenInput.value,
        workerName: workerNameInput.value.trim(),
        accountId: accountSelect.value.trim(),
        allowedOrigins: originsInput.value.trim(),
        allowedHostnames: hostsInput.value.trim(),
        allowPrivateWebhooks: privateWebhooksCheck.checked,
        alsoSaveLocal: alsoSaveLocalCheck.checked,
      };
    }

    function setBusy(busy) {
      for (const id of ['saveLocalBtn', 'pushSecretBtn', 'deployBtn', 'refreshBtn']) {
        document.getElementById(id).disabled = busy;
      }
    }

    function showBanner(ok, msg) {
      resultBanner.className = 'banner show ' + (ok ? 'ok' : 'err');
      resultBanner.textContent = msg;
    }

    async function refreshStatus() {
      try {
        const w = encodeURIComponent(workerNameInput.value.trim() || BOOTSTRAP.workerName);
        const acc = accountSelect.value.trim();
        const url = '/api/status?worker=' + w + (acc ? '&accountId=' + encodeURIComponent(acc) : '');
        const res = await fetch(url);
        const data = await res.json();
        document.getElementById('workerBadge').textContent = data.workerName;

        availableAccounts = Array.isArray(data.accounts) ? data.accounts : [];
        const prevAccount = accountSelect.value;
        accountSelect.textContent = '';
        if (availableAccounts.length > 0) {
          accountRow.hidden = availableAccounts.length <= 1;
          if (availableAccounts.length > 1) {
            const placeholder = document.createElement('option');
            placeholder.value = '';
            placeholder.textContent = '-- Selecciona una cuenta de Cloudflare --';
            accountSelect.appendChild(placeholder);
          }
          for (const a of availableAccounts) {
            const opt = document.createElement('option');
            opt.value = a.id;
            opt.textContent = a.name + ' (' + a.id.slice(0, 8) + '…)';
            accountSelect.appendChild(opt);
          }
          if (prevAccount && availableAccounts.some((a) => a.id === prevAccount)) {
            accountSelect.value = prevAccount;
          } else if (data.selectedAccountId) {
            accountSelect.value = data.selectedAccountId;
          } else if (availableAccounts.length === 1) {
            accountSelect.value = availableAccounts[0].id;
          }
        } else {
          accountRow.hidden = true;
        }

        const authEl = document.getElementById('cfAuthStat');
        authEl.textContent = '';
        if (data.authenticated) {
          const okSpan = document.createElement('span');
          okSpan.className = 'ok-text';
          okSpan.textContent = 'Autenticado';
          authEl.appendChild(okSpan);
          if (data.identity) {
            authEl.appendChild(document.createTextNode(' (' + data.identity + ')'));
          }
        } else {
          const warnSpan = document.createElement('span');
          warnSpan.className = 'warn-text';
          warnSpan.textContent = 'Sin sesión activa';
          const hintDiv = document.createElement('div');
          hintDiv.className = 'hint';
          hintDiv.textContent = data.cliError || 'Ejecuta cf auth login';
          authEl.appendChild(warnSpan);
          authEl.appendChild(hintDiv);
        }

        const secEl = document.getElementById('cfSecretsStat');
        secEl.textContent = '';
        if (Array.isArray(data.boundSecrets) && data.boundSecrets.length > 0) {
          for (const s of data.boundSecrets) {
            const span = document.createElement('span');
            span.className = 'pill';
            span.textContent = s;
            secEl.appendChild(span);
          }
        } else {
          const emptySpan = document.createElement('span');
          emptySpan.className = 'hint';
          emptySpan.textContent = 'Ninguno listado aún';
          secEl.appendChild(emptySpan);
        }

        const localEl = document.getElementById('localStat');
        localEl.textContent = '';
        if (data.local && data.local.hasToken) {
          const okSpan = document.createElement('span');
          okSpan.className = 'ok-text';
          okSpan.textContent = 'Token guardado ';
          const hintSpan = document.createElement('span');
          hintSpan.className = 'hint';
          hintSpan.textContent = data.local.tokenHint || '';
          localEl.appendChild(okSpan);
          localEl.appendChild(hintSpan);
        } else if (data.local && data.local.exists) {
          const warnSpan = document.createElement('span');
          warnSpan.className = 'warn-text';
          warnSpan.textContent = 'Existe .dev.vars sin MCP_API_TOKEN';
          localEl.appendChild(warnSpan);
        } else {
          const emptySpan = document.createElement('span');
          emptySpan.className = 'hint';
          emptySpan.textContent = 'Sin .dev.vars todavía';
          localEl.appendChild(emptySpan);
        }

        if (data.local && !localOptionsInitialized) {
          localOptionsInitialized=true;
          if (!originsInput.value && data.local.allowedOrigins) originsInput.value = data.local.allowedOrigins;
          if (!hostsInput.value && data.local.allowedHostnames) hostsInput.value = data.local.allowedHostnames;
          if (data.local.allowPrivateWebhooks) privateWebhooksCheck.checked = true;
        }
      } catch (err) {
        document.getElementById('cfAuthStat').innerHTML = '<span class="err-text">Error al consultar estado</span>';
      }
    }

    async function submitAction(endpoint, label) {
      if (tokenInput.value.length < 16) {
        showBanner(false, 'Introduce o genera un token de al menos 16 caracteres antes de continuar.');
        tokenInput.focus();
        return;
      }
      if (
        (endpoint === '/api/push-secret' || endpoint === '/api/deploy') &&
        availableAccounts.length > 1 &&
        !accountSelect.value.trim()
      ) {
        showBanner(false, 'Selecciona primero la cuenta de Cloudflare en el desplegable.');
        accountSelect.focus();
        return;
      }
      setBusy(true);
      showBanner(true, 'Ejecutando: ' + label + '...');
      outputCard.hidden = true;
      outputLog.textContent = '';

      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Setup-Csrf': BOOTSTRAP.csrfToken,
          },
          body: JSON.stringify(collectPayload()),
        });
        const data = await res.json();
        showBanner(Boolean(data.ok), data.message || data.error || 'Operación finalizada.');
        if (Array.isArray(data.steps) && data.steps.length > 0) {
          outputCard.hidden = false;
          outputLog.textContent = data.steps
            .map((s) => '$ ' + s.step + ' (exit ' + s.exitCode + ')\\n' + (s.output || '(sin salida)'))
            .join('\\n\\n');
        }
        await refreshStatus();
      } catch (err) {
        showBanner(false, 'Error de comunicación con el servidor local: ' + (err.message || err));
      } finally {
        setBusy(false);
      }
    }

    document.getElementById('toggleTokenBtn').addEventListener('click', () => {
      const hidden = tokenInput.type === 'password';
      tokenInput.type = hidden ? 'text' : 'password';
      document.getElementById('toggleTokenBtn').textContent = hidden ? 'Ocultar' : 'Mostrar';
    });

    document.getElementById('generateTokenBtn').addEventListener('click', () => {
      tokenInput.value = randomBase64UrlToken();
      updateStrength();
      showBanner(true, 'Token aleatorio de 256 bits generado localmente en tu navegador.');
    });

    document.getElementById('copyTokenBtn').addEventListener('click', async () => {
      if (!tokenInput.value) {
        showBanner(false, 'Primero genera o escribe un token para copiarlo.');
        return;
      }
      await navigator.clipboard.writeText(tokenInput.value);
      showBanner(true, 'Token copiado al portapapeles.');
    });

    document.getElementById('copySnippetBtn').addEventListener('click', async () => {
      const worker = workerNameInput.value.trim() || 'mcp-sqlite-airtable';
      const cmd = 'npm run client -- --url https://' + worker + '.<tu-subdominio>.workers.dev/w/crm/mcp --mode stream';
      await navigator.clipboard.writeText(cmd);
      showBanner(true, 'Comando cliente copiado al portapapeles.');
    });

    document.getElementById('saveLocalBtn').addEventListener('click', () => submitAction('/api/save-local', 'Guardar .dev.vars'));
    document.getElementById('pushSecretBtn').addEventListener('click', () => submitAction('/api/push-secret', 'Subir secreto a Cloudflare'));
    document.getElementById('setupForm').addEventListener('submit', (e) => {
      e.preventDefault();
      submitAction('/api/deploy', 'Compilar y desplegar con secretos');
    });

    document.getElementById('refreshBtn').addEventListener('click', refreshStatus);
    const shutdownBtn = document.getElementById('shutdownBtn');
    shutdownBtn.addEventListener('click', async () => {
      shutdownBtn.disabled = true;
      setBusy(true);
      await fetch('/api/shutdown', {
        method: 'POST',
        headers: { 'X-Setup-Csrf': BOOTSTRAP.csrfToken },
      }).catch(() => {});
      showBanner(true, 'Interfaz local cerrada de forma segura. Ya puedes cerrar esta pestaña.');
    });

    tokenInput.addEventListener('input', updateStrength);
    workerNameInput.addEventListener('input', updateSnippet);
    accountSelect.addEventListener('change', refreshStatus);

    updateStrength();
    refreshStatus();
  </script>
</body>
</html>
`;
}
