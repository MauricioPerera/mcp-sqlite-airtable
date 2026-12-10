import {applyHostTheme} from '../../app-theme.js';
import { App } from '@modelcontextprotocol/ext-apps';
import { mountWebhooks } from './webhooks-ui.js';
const app = new App({ name: 'AgentBase · Webhooks', version: '1.0.0' });
const root = document.getElementById('root'); let initialized = false;
function mount(r) { if (!initialized && r?.structuredContent?.mode === 'webhooks') { initialized = true; mountWebhooks(root, app, r.structuredContent); } }
app.ontoolresult = mount;
function theme(ctx={}){applyHostTheme(ctx);}
app.onhostcontextchanged = theme;
await app.connect(); theme(app.getHostContext());
if (!initialized) try { const r = await app.callServerTool({ name: 'agentbase_webhooks_list', arguments: {} }); if (r.isError) throw new Error('No tienes permiso para administrar webhooks.'); mount(r); } catch (e) { root.textContent = e.message; }
