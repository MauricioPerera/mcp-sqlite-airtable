import { App } from '@modelcontextprotocol/ext-apps';
import { mountUsers } from './users-ui.js';
const app = new App({name:'AgentBase · Usuarios y accesos',version:'1.0.0'});
const root=document.getElementById('root');let initialized=false;
app.ontoolresult=r=>{if(r.structuredContent?.users){initialized=true;mountUsers(root,app,r.structuredContent);}};
function context(ctx={}){if(ctx.styles?.variables)for(const [k,v]of Object.entries(ctx.styles.variables))document.documentElement.style.setProperty(k,String(v));if(ctx.theme)document.documentElement.dataset.theme=ctx.theme;}
app.onhostcontextchanged=context;
await app.connect();context(app.getHostContext());
if(!initialized){try{const r=await app.callServerTool({name:'agentbase_users_list',arguments:{}});if(r.isError)throw new Error('Solo un administrador global puede gestionar accesos.');if(!initialized)mountUsers(root,app,r.structuredContent);}catch(e){root.textContent=e.message;}}
