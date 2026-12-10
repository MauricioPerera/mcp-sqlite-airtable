import {afterEach,expect,it} from 'vitest';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {EventHub} from '../src/events/eventHub.js';
import {startHttpServer} from '../src/mcp/httpServer.js';
import type {DbEventRecord} from '../src/types.js';

const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{while(cleanup.length)await cleanup.pop()!();});
it('expone ambas herramientas por HTTP y restaura solo la selección de un único borrado masivo',async()=>{
  const events:DbEventRecord[]=[],store=new SqliteStore(':memory:',event=>events.push(event));
  const http=await startHttpServer({store,hub:new EventHub(),host:'127.0.0.1',port:0});
  const client=new Client({name:'bulk-partial-mcp-test',version:'1'},{versionNegotiation:{mode:'auto'}});
  cleanup.push(async()=>{await client.close();await http.close();store.close();});
  await client.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl)));
  const tools=await client.listTools();
  expect(tools.tools.map(t=>t.name)).toEqual(expect.arrayContaining(['trash_list_records','trash_restore_records']));
  async function call(name:string,args:Record<string,unknown>={}){
    const result=await client.callTool({name,arguments:args});
    expect(result.isError,JSON.stringify(result.content)).not.toBe(true);
    return result.structuredContent as any;
  }
  await call('sqlite_create_table',{table:'bulk_http',columns:[{name:'id',type:'INTEGER',primaryKey:true},{name:'name',type:'TEXT'},{name:'amount',type:'REAL'}]});
  for(let id=1;id<=5;id++)await call('sqlite_create_record',{table:'bulk_http',data:{id,name:`Original México ${id}`,amount:id===2?0:id+0.25}});
  const original=(await call('sqlite_read_records',{table:'bulk_http'})).rows;
  await call('sqlite_delete_records',{table:'bulk_http',filters:[{column:'id',operator:'in',value:[1,2,3,4,5]}]});
  const entries=(await call('trash_list')).trash;expect(entries).toHaveLength(1);const id=entries[0].id;
  expect(await call('trash_list_records',{id,table:'bulk_http',columns:['name'],limit:2,offset:1})).toMatchObject({total:5,idColumn:'id',rows:[{id:2,name:'Original México 2'},{id:3,name:'Original México 3'}]});
  events.length=0;
  const restored=await call('trash_restore_records',{id,table:'bulk_http',rowIds:[2,4]});
  expect(restored).toMatchObject({restored:true,restoredCount:2,remainingRowCount:3,partial:true,restoredRowIds:[2,4]});
  expect((await call('sqlite_read_records',{table:'bulk_http'})).rows).toEqual(original.filter((row:any)=>[2,4].includes(row.id)));
  expect(events.filter(e=>e.table==='bulk_http').map(e=>[e.operation,e.rowId])).toEqual([['create','2'],['create','4']]);
  expect((await call('trash_list')).trash.map((e:any)=>e.id)).toEqual([id]);
  expect((await call('trash_list_records',{id,table:'bulk_http'})).rows.map((r:any)=>r.id)).toEqual([1,3,5]);
  const invalid=await client.callTool({name:'trash_restore_records',arguments:{id,table:'bulk_http',rowIds:[1,999]}});expect(invalid.isError).toBe(true);
  expect((await call('trash_list_records',{id,table:'bulk_http'})).total).toBe(3);
  await call('trash_restore_records',{id,table:'bulk_http',rowIds:[3]});
  expect((await call('trash_list_records',{id,table:'bulk_http'})).rows.map((r:any)=>r.id)).toEqual([1,5]);
  await call('trash_restore',{id});
  expect((await call('sqlite_read_records',{table:'bulk_http'})).rows).toEqual(original);
  expect((await call('trash_list')).trash).toHaveLength(0);
});
