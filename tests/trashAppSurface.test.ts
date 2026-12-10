import {afterEach,expect,it} from 'vitest';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {EventHub} from '../src/events/eventHub.js';
import {startHttpServer} from '../src/mcp/httpServer.js';
import {TRASH_WIDGET_URI,TRASH_THREAD_URI} from '../src/mcp/trashAppSurface.js';
const cleanup:Array<()=>Promise<void>|void>=[];afterEach(async()=>{while(cleanup.length)await cleanup.pop()!();});
it('sirve la papelera completa con superficies independientes sin restaurar datos al abrirlas',async()=>{
  const store=new SqliteStore(':memory:');
  store.createTable('surfaceqa',[{name:'id',type:'INTEGER',primaryKey:true},{name:'name',type:'TEXT'}]);
  for(let id=1;id<=3;id++)store.createRecord('surfaceqa',{id,name:`Original ${id}`});
  store.deleteRecords('surfaceqa',{allowDeleteAll:true});
  const http=await startHttpServer({store,hub:new EventHub(),host:'127.0.0.1',port:0});
  const client=new Client({name:'Dot-surface-contract-test',version:'1'},{versionNegotiation:{mode:'auto'},capabilities:{elicitation:{}}});
  cleanup.push(async()=>{await client.close();await http.close();store.close();});
  await client.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl)));
  const tools=(await client.listTools()).tools;
  const widget=tools.find(t=>t.name==='agentbase_show_trash')!,panel=tools.find(t=>t.name==='agentbase_trash_panel')!;
  expect(widget._meta).toMatchObject({ui:{resourceUri:TRASH_WIDGET_URI},'openai/ui':{entrypoints:[]}});
  expect(panel._meta).toMatchObject({ui:{resourceUri:TRASH_THREAD_URI},'openai/ui':{entrypoints:[{type:'thread'}]}});
  for(const tool of [widget,panel]){
    expect(tool.annotations?.readOnlyHint).toBe(true);
    const output=await client.callTool({name:tool.name,arguments:{}});
    expect(output.isError).not.toBe(true);
    expect((output.structuredContent as any).trash[0]).toMatchObject({kind:'record',recordTables:[{table:'surfaceqa',total:3}]});
    const resource=(await client.readResource({uri:(tool._meta!.ui as any).resourceUri})).contents[0] as any;
    expect(resource.mimeType).toBe('text/html;profile=mcp-app');
    expect(resource.text).toContain('Restaurar seleccionados');
    expect(resource._meta.ui.prefersBorder).toBe(true);
    expect(resource._meta['openai/ui'].preferredDisplayMode).toBe(tool===widget?'inline':'fullscreen');
  }
  expect(store.readRecords('surfaceqa').rows).toEqual([]);
  const item=((await client.callTool({name:'trash_list',arguments:{}})).structuredContent as any).trash[0];
  const backup=(await client.callTool({name:'trash_list_records',arguments:{id:item.id,table:'surfaceqa'}})).structuredContent as any;
  expect(backup.rows.map((r:any)=>r.id)).toEqual([1,2,3]);
});
