import {afterEach,expect,it} from 'vitest';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {EventHub} from '../src/events/eventHub.js';
import {startHttpServer} from '../src/mcp/httpServer.js';
import {createNativeTrashPicker} from '../src/mcp/nativeTrashForms.js';
import {getTrash} from '../src/db/trashStore.js';
import {ROOT_ADMIN_PRINCIPAL as root,buildPermissionsFromRole} from '../src/auth/authTypes.js';

const cleanup:Array<()=>Promise<void>|void>=[];afterEach(async()=>{while(cleanup.length)await cleanup.pop()!();});
function fixture(){
  const store=new SqliteStore(':memory:');cleanup.push(()=>store.close());store.createTable('nativeqa',[{name:'id',type:'INTEGER',primaryKey:true},{name:'name',type:'TEXT'}]);for(let id=1;id<=5;id++)store.createRecord('nativeqa',{id,name:`Original México ${id}`});const original=store.readRecords('nativeqa').rows;store.deleteRecords('nativeqa',{allowDeleteAll:true});const trash=getTrash(store.getDriver()),id=trash.list(root)[0].id;
  let current=root;
  const pick=createNativeTrashPicker(store,()=>current,(id,selection,commit)=>store.withTransaction(()=>{const r=store.restoreFromTrash(id,current,selection);commit(r);return r;}));
  const args={id,table:'nativeqa',limit:2,offset:0};return {store,trash,id,original,pick,args,setPrincipal(p:any){current=p;}};
}
const form=(output:any)=>{expect(output.resultType).toBe('input_required');const key=Object.keys(output.inputRequests)[0];return {key,schema:output.inputRequests[key].params.requestedSchema,message:output.inputRequests[key].params.message,requestState:output.requestState};};
const accept=(output:any,content:Record<string,unknown>)=>{const f=form(output);return {requestState:f.requestState,inputResponses:{[f.key]:{action:'accept',content}}};};
it('conserva casillas entre páginas y recupera únicamente los IDs aceptados',()=>{
  const {store,trash,id,original,pick,args}=fixture();const first=pick(args,{});expect(form(first).schema.properties.r1.title).toContain('Registro 2');
  const second=pick(args,accept(first,{r1:true,action:'next'}));expect(form(second).message).toContain('1 seleccionados');
  const back=pick(args,accept(second,{r1:true,action:'previous'}));expect(form(back).schema.properties.r1.default).toBe(true);expect(form(back).message).toContain('2 seleccionados');
  const done=pick(args,accept(back,{action:'restore'})) as any;expect(done.structuredContent).toMatchObject({restored:true,nativeForm:true,restoredCount:2,remainingRowCount:3});expect(store.readRecords('nativeqa').rows).toEqual(original.filter(r=>[2,4].includes(r.id as number)));expect(trash.listRecords(id,root,{table:'nativeqa'}).rows.map(r=>r!.id)).toEqual([1,3,5]);
  const events=store.getLatestSeq();const repeated=pick(args,accept(back,{action:'restore'})) as any;expect(repeated.structuredContent).toEqual(done.structuredContent);expect(store.getLatestSeq()).toBe(events);
});
it('elegir un borrado y cancelar el selector no recupera ningún registro',()=>{
  const {store,pick}=fixture(),args={limit:25,offset:0};const first=pick(args,{}),f=form(first);const rows=pick(args,accept(first,{target:f.schema.properties.target.oneOf[0].const}));const next=form(rows);
  const cancelled=pick(args,{requestState:next.requestState,inputResponses:{[next.key]:{action:'cancel'}}}) as any;expect(cancelled.structuredContent).toMatchObject({cancelled:true,restored:false});expect(store.readRecords('nativeqa').rows).toEqual([]);
});
it('una selección vacía vuelve al formulario sin modificar datos',()=>{
  const {store,pick,args}=fixture();const again=pick(args,accept(pick(args,{}),{action:'restore'}));expect(form(again).message).toContain('Marca entre 1 y 1000');expect(store.readRecords('nativeqa').rows).toEqual([]);
});
it('un conflicto revierte toda la operación y conserva las casillas hasta corregirlas',()=>{
  const {store,pick,args}=fixture();args.limit=5;const first=pick(args,{});store.createRecord('nativeqa',{id:2,name:'Nuevo'});
  const failed=pick(args,accept(first,{r1:true,r3:true,action:'restore'}));expect(form(failed).message).toContain('Conflicto');expect(form(failed).schema.properties.r1.default).toBe(true);expect(form(failed).schema.properties.r3.default).toBe(true);expect(store.readRecords('nativeqa').rows).toEqual([{id:2,name:'Nuevo'}]);
  const done=pick(args,accept(failed,{r1:false,action:'restore'})) as any;expect(done.structuredContent).toMatchObject({restoredCount:1,remainingRowCount:4});expect(store.readRecords('nativeqa').rows.map(r=>r.id)).toEqual([2,4]);
});
it('rechaza estados falsificados, otro principal, expiración y controles ajenos',()=>{
  const {store,pick,args,setPrincipal}=fixture(),first=pick(args,{}),f=form(first);
  expect(()=>pick(args,{requestState:'inventado'})).toThrow(/autorizado/);
  const reader={id:'reader',name:'Reader',role:'read_only',isRootAdmin:false,permissions:buildPermissionsFromRole('read_only')};setPrincipal(reader);expect(()=>pick(args,{requestState:f.requestState})).toThrow(/autorizado/);setPrincipal(root);
  expect(()=>pick(args,accept(first,{r999:true,action:'restore'}))).toThrow(/ajenos/);
  expect(()=>pick(args,accept(first,{r1:null,action:'restore'}))).toThrow(/inválida/);
  store.getDriver().run('UPDATE _mcp_trash_forms SET expires_at=? WHERE id=?','2000-01-01T00:00:00Z',f.requestState);expect(()=>pick(args,{requestState:f.requestState})).toThrow(/caducó/);expect(store.readRecords('nativeqa').rows).toHaveLength(0);
});
it('un fallo al guardar el recibo revierte también los registros recuperados',()=>{
  const {store,trash,id,args}=fixture(),db=store.getDriver();let fail=true;
  const pick=createNativeTrashPicker(store,()=>root,(id,selection,commit)=>store.withTransaction(()=>{const r=store.restoreFromTrash(id,root,selection);commit(r);if(fail)throw new Error('recibo QA fallido');return r;}));
  const first=pick(args,{});const retry=pick(args,accept(first,{r1:true,action:'restore'}));expect(form(retry).message).toContain('recibo QA');expect(store.readRecords('nativeqa').rows).toHaveLength(0);expect(trash.listRecords(id,root,{table:'nativeqa'}).total).toBe(5);expect(db.get<{result_json:string|null}>('SELECT result_json FROM _mcp_trash_forms')!.result_json).toBeNull();
  fail=false;expect((pick(args,accept(retry,{action:'restore'})) as any).structuredContent.restoredCount).toBe(1);
});
it('el cliente real MCP con elicitation:{} recibe casillas nativas y completa el flujo MRTR HTTP',async()=>{
  const {store,id}=fixture(),http=await startHttpServer({store,hub:new EventHub(),host:'127.0.0.1',port:0});
  const client=new Client({name:'Dot-core-form-test',version:'1'},{versionNegotiation:{mode:'auto'},capabilities:{elicitation:{}}});cleanup.push(async()=>{await client.close();await http.close();});await client.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl)));
  let forms=0;client.setRequestHandler('elicitation/create',async request=>{forms++;const schema=request.params.requestedSchema as any;expect(schema.properties.r1.type).toBe('boolean');expect(request.params._meta?.['openai/elicitation']).toBeUndefined();return {action:'accept',content:{r1:true,r3:true,action:'restore'}};});
  const result=await client.callTool({name:'agentbase_restore_records_form',arguments:{id,table:'nativeqa',limit:5}});expect(result.isError).not.toBe(true);expect(result.structuredContent).toMatchObject({nativeForm:true,restoredCount:2,remainingRowCount:3});expect(forms).toBe(1);expect(store.readRecords('nativeqa').rows.map(r=>r.id)).toEqual([2,4]);
});
