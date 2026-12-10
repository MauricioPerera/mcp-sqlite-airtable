import {readFile,writeFile,readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve,relative} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {InMemoryTransport} from '@modelcontextprotocol/server';
import {SqliteStore} from '../dist/db/sqliteStore.js';
import {AirtableEngine} from '../dist/airtable/airtableEngine.js';
import {EventHub} from '../dist/events/eventHub.js';
import {AuthStore} from '../dist/auth/authStore.js';
import {OAuthStore} from '../dist/auth/oauthServer.js';
import {UiStore} from '../dist/ui/uiStore.js';
import {createSqliteMcpServer} from '../dist/mcp/createServer.js';
import {startWebhookOutbox} from '../dist/events/webhookOutbox.js';
import {NavigationStreams} from '../dist/mcp/navigationStreams.js';
const root=fileURLToPath(new URL('../',import.meta.url)),check=process.argv.includes('--check');
const modules=[];
async function walk(folder){for(const item of await readdir(folder,{withFileTypes:true})){const path=resolve(folder,item.name);if(item.isDirectory())await walk(path);else if(item.name.endsWith('.ts'))modules.push(relative(root,path).replaceAll('\\','/'));}}
await walk(resolve(root,'src'));modules.sort();
async function surface(runtime){
 const hub=new EventHub({supportsManagedWebhooks:runtime==='node'}),store=new SqliteStore(':memory:'),at=new AirtableEngine(store,hub),auth=new AuthStore(store.getDriver()),ui=new UiStore(store.getDriver());new OAuthStore(store.getDriver());
 const navigation=runtime==='node'?new NavigationStreams('https://inventory.invalid',hub,()=>({}),p=>p):undefined;
 const outbox=runtime==='node'?startWebhookOutbox(store,hub):undefined;
 const server=createSqliteMcpServer(store,hub,{runtime,airtable:at,authStore:auth,uiStore:ui,navigationStreams:navigation});
 const client=new Client({name:'inventory',version:'1'},{versionNegotiation:{mode:'auto'}});
 const [a,b]=InMemoryTransport.createLinkedPair();
 try{
  await server.connect(a);await client.connect(b);
  const tools=(await client.listTools()).tools.map(tool=>tool.name).sort();
  const resources=(await client.listResources()).resources.map(resource=>resource.uri).sort();
  const templates=(await client.listResourceTemplates()).resourceTemplates.map(resource=>resource.uriTemplate).sort();
  // Lazy cursor storage is part of the schema; initialize it with an empty scoped scan.
  const identity=auth.createUser({name:'inventory',role:'custom',permissions:{actions:['read','events'],allowedTables:['inventory_empty']}});
  store.pollEvents({principal:auth.authenticateToken(identity.token)});
  const tables=store.getDriver().all("SELECT name FROM sqlite_schema WHERE type='table' AND (name LIKE '_mcp_%' OR name='agentbase_alerts') ORDER BY name").map(row=>row.name);
  return{tools,resources,templates,tables};
 }finally{await client.close();await server.close();await outbox?.close();navigation?.close();at.dispose();store.close();}
}
const inventory={modules,node:await surface('node'),worker:await surface('worker')};
const lines=['# Inventario generado de AgentBase','','Generado desde src y discovery MCP real en dos bases SQLite aisladas. Sin datos ni credenciales de producción. El catálogo representa una instancia vacía: los tipos/vistas configurados pueden añadir herramientas y recursos. Las capacidades Worker se registran con su perfil; esto no equivale a desplegar un Worker.','','| Superficie | Node | Worker |','|---|---|---|',...['tools','resources','templates','tables'].map(key=>`| ${key} | ${inventory.node[key].length} | ${inventory.worker[key].length} |`),'',`## Módulos TypeScript (${modules.length})`,'',...modules.map(path=>`- [${path}](../${path})`)];
for(const runtime of ['node','worker'])for(const kind of ['tools','resources','templates','tables'])lines.push('',`## ${runtime}: ${kind}`,'',...inventory[runtime][kind].map(name=>`- \`${name}\``));
const outputs=[['docs/INVENTORY.md',lines.join('\n')+'\n'],['docs/inventory.json',JSON.stringify(inventory,null,2)+'\n']];
for(const [path,content] of outputs){const target=resolve(root,path);if(check){if(await readFile(target,'utf8').catch(()=>'')!==content)throw new Error(`Inventario desactualizado: ${path}`);}else await writeFile(target,content);}
console.log(JSON.stringify({modules:modules.length,nodeTools:inventory.node.tools.length,workerTools:inventory.worker.tools.length,checked:check}));
