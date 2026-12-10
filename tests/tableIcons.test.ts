import {afterEach,expect,it} from 'vitest';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {AirtableEngine} from '../src/airtable/airtableEngine.js';
import {EventHub} from '../src/events/eventHub.js';
import {ROOT_ADMIN_PRINCIPAL as root,type AuthPrincipal} from '../src/auth/authTypes.js';
import {attachListPresentation,getListUiConfig} from '../src/mcp/listPresentation.js';
import {readNavigation} from '../src/mcp/navigationCatalog.js';
import {getTrash} from '../src/db/trashStore.js';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {startHttpServer} from '../src/mcp/httpServer.js';

const cleanup:Array<()=>unknown>=[];
afterEach(async()=>{while(cleanup.length)await cleanup.pop()!();});
function fixture(){
 const store=new SqliteStore(':memory:'),hub=new EventHub(),at=new AirtableEngine(store,hub);
 at.createTable({slug:'posts',fields:[{name:'title',type:'text'}]});
 at.createTable({slug:'private',fields:[{name:'title',type:'text'}]});
 at.createRecord('default','posts',{title:'Preserve this record'});
 let actor:AuthPrincipal=root;
 const tools=new Map<string,(args:any)=>Promise<any>>();
 attachListPresentation({registerTool(name:string,spec:any,fn:any){tools.set(name,args=>Promise.resolve().then(()=>fn(spec.inputSchema.parse(args))));}} as any,store,hub,()=>actor,at);
 const notifications:string[]=[];const off=hub.addResourceListener(uri=>notifications.push(uri));
 cleanup.push(()=>{off();at.dispose();store.close();});
 return{store,hub,at,notifications,setActor:(p:AuthPrincipal)=>{actor=p;},call:(name:string,args:any)=>tools.get(name)!(args)};
}

it('saves each table icon independently, preserves list settings and record data, and publishes metadata once',async()=>{
 const f=fixture(),original=f.store.readRecords('posts').rows;
 await f.call('list_ui_configure',{table:'posts',config:{titleField:'title',columns:['title'],queryControls:{searchFields:['title']}}});
 f.notifications.length=0;
 await f.call('list_ui_configure',{table:'posts',config:{icon:'file-text'}});
 expect(getListUiConfig(f.store,'posts')).toMatchObject({icon:'file-text',titleField:'title',columns:['title'],queryControls:{searchFields:['title']}});
 expect(readNavigation(f.store,f.at,root).tables).toEqual(expect.arrayContaining([{name:'posts',icon:'file-text',destination:{table:'posts'}},{name:'private',icon:'table',destination:{table:'private'}}]));
 expect(f.notifications.filter(uri=>uri==='sqlite://content/catalog')).toHaveLength(1);
 expect(f.notifications.some(uri=>uri.startsWith('sqlite://tables/'))).toBe(false);
 await f.call('list_ui_configure',{table:'posts',config:{icon:'file-text'}});
 expect(f.notifications.filter(uri=>uri==='sqlite://content/catalog')).toHaveLength(1);
 expect(f.store.readRecords('posts').rows).toEqual(original);
});

it('validates identifiers and never accepts SVG, URLs, or unknown library names',async()=>{
 const f=fixture();
 for(const icon of ['<svg onload=alert(1)>','https://example.invalid/icon.svg','missing-icon','__proto__']){
  await expect(f.call('list_ui_configure',{table:'posts',config:{icon}})).rejects.toThrow();
 }
 expect(getListUiConfig(f.store,'posts').icon).toBeUndefined();
 expect(f.notifications).toEqual([]);
 const result=await f.call('list_ui_get',{table:'posts'});
 expect(result.structuredContent.icons).toContainEqual({id:'file-text',label:'Publicaciones'});
});

it('denies icon changes without schema permission and does not reveal hidden table metadata',async()=>{
 const f=fixture();f.setActor({...root,id:'reader',isRootAdmin:false,role:'read_only',permissions:{...root.permissions,actions:['read'],allowedTables:['posts']}});
 await expect(f.call('list_ui_configure',{table:'posts',config:{icon:'bell'}})).rejects.toThrow();
 expect(getListUiConfig(f.store,'posts').icon).toBeUndefined();
 const reader:AuthPrincipal={...root,isRootAdmin:false,role:'read_only',permissions:{...root.permissions,actions:['read'],allowedTables:['posts']}};
 expect(readNavigation(f.store,f.at,reader).tables.map(t=>t.name)).toEqual(['posts']);
});

it('resetting an icon publishes the default even when the rest of the list settings are reset',async()=>{
 const f=fixture();await f.call('list_ui_configure',{table:'posts',config:{icon:'file-text'}});f.notifications.length=0;
 await f.call('list_ui_configure',{table:'posts',config:{},reset:true});
 expect(readNavigation(f.store,f.at,root).tables.find(t=>t.name==='posts')?.icon).toBe('table');
 expect(f.notifications.filter(uri=>uri==='sqlite://content/catalog')).toHaveLength(1);
});

it('retains the icon and list configuration when the table is deleted and restored',async()=>{
 const f=fixture();await f.call('list_ui_configure',{table:'posts',config:{icon:'file-text',titleField:'title'}});
 f.at.deleteTable('default','posts');
 const trash=getTrash(f.store.getDriver()),item=trash.list(root).find(i=>i.kind==='table')!;
 expect(trash.restore(item.id,root).restored).toBe(true);
 expect(getListUiConfig(f.store,'posts')).toMatchObject({icon:'file-text',titleField:'title'});
 expect(f.store.readRecords('posts').rows[0].title).toBe('Preserve this record');
});

it('pushes icon changes over the existing authenticated SSE connection without polling or creating subscriptions',async()=>{
 const f=fixture();const http=await startHttpServer({store:f.store,airtable:f.at,hub:f.hub,host:'127.0.0.1',port:0,apiToken:'icon-fixture-token'});
 cleanup.push(()=>http.close());
 const client=new Client({name:'icon-sse-test',version:'1'},{versionNegotiation:{mode:'auto'}});
 await client.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl),{requestInit:{headers:{authorization:'Bearer icon-fixture-token'}}}));cleanup.push(()=>client.close());
 const ticket=await client.callTool({name:'agentbase_navigation_connect',arguments:{}}),url=new URL((ticket._meta as any).navigationStream.url);
 const abort=new AbortController();cleanup.push(()=>abort.abort());
 const stream=await fetch(new URL(url.pathname+url.search,http.url),{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(5000)])});expect(stream.headers.get('content-type')).toBe('text/event-stream');
 const reader=stream.body!.getReader(),decoder=new TextDecoder();let buffer='';
 async function navigation():Promise<any>{for(;;){const end=buffer.indexOf('\n\n');if(end>=0){const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);if(frame.includes('event: navigation\n'))return JSON.parse(frame.split('\ndata: ')[1]);}else{const part=await reader.read();if(part.done)throw new Error('SSE closed');buffer+=decoder.decode(part.value,{stream:true});}}}
 expect((await navigation()).tables.find((t:any)=>t.name==='posts').icon).toBe('table');
 const subscriptions=f.store.listSubscriptions().length;
 await f.call('list_ui_configure',{table:'posts',config:{icon:'file-text'}});
 expect((await navigation()).tables.find((t:any)=>t.name==='posts').icon).toBe('file-text');
 expect(f.store.listSubscriptions()).toHaveLength(subscriptions);
 abort.abort();
});
