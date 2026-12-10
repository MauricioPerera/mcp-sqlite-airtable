import {afterEach,expect,it} from 'vitest';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {AirtableEngine} from '../src/airtable/airtableEngine.js';
import {EventHub} from '../src/events/eventHub.js';
import {startHttpServer} from '../src/mcp/httpServer.js';
const cleanups:Array<()=>Promise<void>>=[];
afterEach(async()=>{while(cleanups.length)await cleanups.pop()!();});
async function setup(support=true){
 const store=new SqliteStore(':memory:');const hub=new EventHub();const at=new AirtableEngine(store,hub);at.createTable({slug:'formqa',fields:[{name:'name',type:'text'},{name:'status',type:'text'}]});
 const http=await startHttpServer({store,hub,airtable:at,host:'127.0.0.1',port:0});
 const client=new Client({name:'extended-form-qa',version:'1'},{versionNegotiation:{mode:'auto'},capabilities:support?{elicitation:{form:{}},extensions:{'openai/elicitation':{form:{}}}}:{}});
 cleanups.push(async()=>{await client.close();await http.close();at.dispose();store.close();});
 await client.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl)));
 return {client,at,store};
}
it('MRTR ofrece el esquema extendido y solo crea la vista después de aceptar',async()=>{
 const {client,at}=await setup();let forms=0;
 client.setRequestHandler('elicitation/create',async req=>{
   forms++;expect(at.listViews()).toHaveLength(0);
   expect(req.params.requestedSchema).toEqual({type:'object',properties:{}});
   const extended=(req.params._meta?.['openai/elicitation'] as {requestedSchema:any}).requestedSchema;
   expect(extended.properties.name['x-openai-suggestions']).toBeDefined();expect(extended.properties.type.oneOf[0].description).toBeDefined();
   return {action:'accept',content:{name:'Vista QA extendida',type:'kanban',columns:['name','status'],groupBy:'status'}};
 });
 const result=await client.callTool({name:'agentbase_create_view_form',arguments:{table:'formqa'}});
 expect(result.isError).not.toBe(true);expect(forms).toBe(1);expect(at.listViews()[0].name).toBe('Vista QA extendida');expect(at.queryView(at.listViews()[0].id).view.type).toBe('kanban');
});
it('cancelar conserva todo y no crea vistas',async()=>{
 const {client,at}=await setup();client.setRequestHandler('elicitation/create',async()=>({action:'cancel'}));
 const result=await client.callTool({name:'agentbase_create_view_form',arguments:{table:'formqa'}});expect(result.structuredContent).toMatchObject({cancelled:true});expect(at.listViews()).toHaveLength(0);
});
it('restaura un objeto elegido mediante el formulario extendido',async()=>{
 const {client,at}=await setup();const row=at.createRecord('default','formqa',{name:'Recuperar'}).row;at.deleteRecord('default','formqa',row.id as number);
 client.setRequestHandler('elicitation/create',async req=>{
   const schema=(req.params._meta?.['openai/elicitation'] as {requestedSchema:any}).requestedSchema;
   return {action:'accept',content:{id:schema.properties.id.oneOf[0].const}};
 });
 const result=await client.callTool({name:'agentbase_restore_form',arguments:{}});expect(result.structuredContent).toMatchObject({restored:true});expect(at.getRecord('default','formqa',row.id as number)?.name).toBe('Recuperar');
});
it('rechaza selecciones adulteradas y columnas que desaparecen durante el formulario',async()=>{
 const {client,at}=await setup();client.setRequestHandler('elicitation/create',async()=>{at.deleteField('default','formqa','status');return {action:'accept',content:{name:'Inválida',type:'grid',columns:['status']}};});
 const result=await client.callTool({name:'agentbase_create_view_form',arguments:{table:'formqa'}});expect(result.isError).toBe(true);expect(at.listViews()).toHaveLength(0);
});
it('un cliente sin formularios nativos recibe el formulario persistente de la app sin ejecutar la acción',async()=>{
 const {client,at}=await setup(false);const result=await client.callTool({name:'agentbase_create_view_form',arguments:{table:'formqa'}});expect(result.structuredContent).toMatchObject({form:{kind:'view'}});expect(at.listViews()).toHaveLength(0);const saved=await client.callTool({name:'agentbase_submit_view_form',arguments:{baseId:'default',table:'formqa',name:'Vista app',type:'list',columns:['name']}});expect(saved.structuredContent).toMatchObject({created:true});
});
