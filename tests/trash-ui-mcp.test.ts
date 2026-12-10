import {afterEach,expect,it} from 'vitest';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {EventHub} from '../src/events/eventHub.js';
import {startHttpServer} from '../src/mcp/httpServer.js';
import {getTrash} from '../src/db/trashStore.js';
import {ROOT_ADMIN_PRINCIPAL as root,buildPermissionsFromRole} from '../src/auth/authTypes.js';
import {AGENTBASE_UI_URI} from '../src/mcp/appSurface.js';

const cleanup:Array<()=>Promise<void>|void>=[];afterEach(async()=>{while(cleanup.length)await cleanup.pop()!();});
it('descubre las tablas con filas eliminadas y genera una vista previa sin modificar el respaldo completo',()=>{
  const store=new SqliteStore(':memory:');cleanup.push(()=>store.close());
  store.createTable('previewqa',[{name:'id',type:'INTEGER',primaryKey:true},{name:'notes',type:'TEXT'},{name:'body',type:'BLOB'}]);
  store.createRecord('previewqa',{id:1,notes:'<script>alert(1)</script>'+'México'.repeat(100),body:new Uint8Array(1024*1024)});
  const original=store.readRecords('previewqa').rows;
  store.deleteRecords('previewqa',{allowDeleteAll:true});const trash=getTrash(store.getDriver()),id=trash.list(root)[0].id;
  expect(trash.listRecordTables(id,root)).toEqual([{table:'previewqa',label:'previewqa',idColumn:'id',total:1}]);
  const preview=trash.listRecords(id,root,{table:'previewqa',preview:true});
  expect(preview).toMatchObject({mode:'trash-records',preview:true,total:1});
  expect(preview.rows[0]!.notes).toHaveLength(241);expect(preview.rows[0]!.body).toBe('[Binario: 1048576 bytes]');
  expect(preview.rows[0]!.notes).toContain('<script>');
  store.restoreFromTrash(id,root,{table:'previewqa',rowIds:[1]});expect(store.readRecords('previewqa').rows).toEqual(original);
});
it('mantiene permisos de restauración también para los metadatos de selección',()=>{
  const store=new SqliteStore(':memory:');cleanup.push(()=>store.close());store.createTable('privateqa',[{name:'id',type:'INTEGER',primaryKey:true}]);store.createRecord('privateqa',{id:1});store.deleteRecords('privateqa',{allowDeleteAll:true});const trash=getTrash(store.getDriver()),id=trash.list(root)[0].id;
  const reader={id:'reader',name:'Reader',role:'read_only' as const,isRootAdmin:false,permissions:buildPermissionsFromRole('read_only')};
  expect(()=>trash.listRecordTables(id,reader)).toThrow(/autorizado/);expect(()=>trash.listRecords(id,reader,{table:'privateqa',preview:true})).toThrow(/autorizado/);
});
it('distingue el rowid interno de una columna visible que también se llama rowid',()=>{
  const store=new SqliteStore(':memory:');cleanup.push(()=>store.close());store.createTable('shadowqa',[{name:'rowid',type:'TEXT',primaryKey:true},{name:'name',type:'TEXT'}]);
  store.createRecord('shadowqa',{rowid:'a',name:'Primero'});store.createRecord('shadowqa',{rowid:'b',name:'Segundo'});store.deleteRecords('shadowqa',{allowDeleteAll:true});
  const trash=getTrash(store.getDriver()),id=trash.list(root)[0].id,preview=trash.listRecords(id,root,{table:'shadowqa',preview:true});
  expect(preview).toMatchObject({idColumn:'rowid',rowIdKey:'__recovery_rowid__'});expect(preview.rows[1]).toMatchObject({__recovery_rowid__:2,rowid:'b'});
  store.restoreFromTrash(id,root,{table:'shadowqa',idColumn:preview.idColumn,rowIds:[2]});expect(store.readRecords('shadowqa').rows).toEqual([{rowid:'b',name:'Segundo'}]);
});
it('publica la UI actual y devuelve pendientes actualizados después de recuperar una selección',async()=>{
  const store=new SqliteStore(':memory:'),http=await startHttpServer({store,hub:new EventHub(),host:'127.0.0.1',port:0});
  const client=new Client({name:'trash-picker-ui-test',version:'1'},{versionNegotiation:{mode:'auto'}});cleanup.push(async()=>{await client.close();await http.close();store.close();});await client.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl)));
  const tools=(await client.listTools()).tools;
  for(const name of ['trash_list','trash_list_records'])expect(tools.find(t=>t.name===name)?._meta?.ui).toMatchObject({resourceUri:AGENTBASE_UI_URI});
  const resource=await client.readResource({uri:AGENTBASE_UI_URI});expect((resource.contents[0] as {text:string}).text).toContain('Restaurar seleccionados');
  store.createTable('pickerqa',[{name:'id',type:'INTEGER',primaryKey:true}]);for(let id=1;id<=3;id++)store.createRecord('pickerqa',{id});store.deleteRecords('pickerqa',{allowDeleteAll:true});
  const entries=(await client.callTool({name:'trash_list',arguments:{}})).structuredContent as any;const item=entries.trash[0];expect(item.recordTables[0]).toMatchObject({table:'pickerqa',total:3});
  await client.callTool({name:'trash_restore_records',arguments:{id:item.id,table:'pickerqa',rowIds:[2]}});
  const pending=(await client.callTool({name:'trash_list_records',arguments:{id:item.id,table:'pickerqa',preview:true}})).structuredContent as any;
  expect(pending.mode).toBe('trash-records');expect(pending.rows.map((r:any)=>r.id)).toEqual([1,3]);
  expect(((await client.callTool({name:'trash_list',arguments:{}})).structuredContent as any).trash[0]).toMatchObject({id:item.id,recordTables:[{total:2}]});
});
