import {afterEach,describe,expect,it} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {AirtableEngine} from '../src/airtable/airtableEngine.js';
import {EventHub} from '../src/events/eventHub.js';
import {AuthStore} from '../src/auth/authStore.js';
import {ROOT_ADMIN_PRINCIPAL as root,buildPermissionsFromRole} from '../src/auth/authTypes.js';
import {runWithPrincipal} from '../src/auth/authContext.js';
import {startHttpServer} from '../src/mcp/httpServer.js';
import {getTrash} from '../src/db/trashStore.js';
import type {DbEventRecord} from '../src/types.js';
import type {RelationInput} from '../src/airtable/relationsEngine.js';
import {exportBaseSnapshot,importBaseSnapshot} from '../src/airtable/baseSnapshot.js';

const cleanup:Array<()=>unknown>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
function fixture(file=':memory:'){
  const events:DbEventRecord[]=[];const hub=new EventHub();
  const store=new SqliteStore(file,event=>events.push(event));const at=new AirtableEngine(store,hub),auth=new AuthStore(store.getDriver());
  cleanup.push(()=>{at.dispose();store.close();});return{store,at,auth,hub,events};
}
function schema(at:AirtableEngine,unique=false){
  at.createBase('crm','CRM');at.createBase('sales','Sales');
  at.createTable({baseId:'crm',slug:'customers',fields:[{name:'name',type:'text'},{name:'credit',type:'number'},{name:'active',type:'checkbox'},{name:'metadata',type:'json'}]});
  at.createTable({baseId:'sales',slug:'orders',fields:[
    {name:'title',type:'text'},
    {name:'customer',type:'link',options:{targetBaseId:'crm',targetTable:'customers',onDelete:'clear'}},
    {name:'customer_name',type:'text',unique},{name:'customer_credit',type:'number'},{name:'customer_active',type:'checkbox'},{name:'customer_metadata',type:'json'},
    {name:'live_name',type:'lookup',options:{linkField:'customer',targetField:'name'}},
    {name:'label',type:'formula',options:{expression:'CONCAT({title}, ":", {live_name})'}},
  ]});
  at.createTable({baseId:'sales',slug:'shipments',fields:[{name:'order',type:'link',options:{targetTable:'orders'}},{name:'name_copy',type:'text'}]});
}
function config(overrides:Partial<RelationInput>={}):RelationInput{return{name:'Customer → order',source:{baseId:'crm',table:'customers'},target:{baseId:'sales',table:'orders'},linkField:'customer',mappings:[{sourceField:'name',targetField:'customer_name'},{sourceField:'credit',targetField:'customer_credit'},{sourceField:'active',targetField:'customer_active'},{sourceField:'metadata',targetField:'customer_metadata'}],onDelete:'restrict',enabled:true,...overrides};}

describe('Atomic relations across tables and logical bases',()=>{
 it('resolves identical table slugs in different bases, lookup, rollup and expansion without collisions',()=>{
  const {at}=fixture();schema(at);at.createBase('other','Other');at.createTable({baseId:'other',slug:'customers',fields:[{name:'name',type:'text'},{name:'credit',type:'number'}]});
  const one=at.createRecord('crm','customers',{name:'CRM',credit:7}).row,other=at.createRecord('other','customers',{name:'Other',credit:11}).row;
  at.addField('sales','orders',{name:'alternative',type:'link',options:{targetBaseId:'other',targetTable:'customers'}});
  at.addField('sales','orders',{name:'other_name',type:'lookup',options:{linkField:'alternative',targetField:'name'}});
  at.addField('sales','orders',{name:'total',type:'rollup',options:{linkField:'alternative',targetField:'credit',aggregation:'sum'}});
  const row=at.createRecord('sales','orders',{title:'Order',customer:one.id,alternative:other.id},{expandLinks:true}).row;
  expect(row).toMatchObject({live_name:'CRM',other_name:'Other',total:11,label:'Order:CRM',customer_expanded:{name:'CRM'},alternative_expanded:{name:'Other'}});
  expect(()=>at.createRecord('sales','orders',{customer:999})).toThrow(/Referencia/);
  expect(()=>at.deleteBase('crm')).toThrow(/enlaces/);
  expect(()=>at.deleteField('crm','customers','name')).toThrow(/dependencias/);
 });
 it('propagates physical values through two bases and a second table, preserves zero/false/null/JSON and emits committed events in sequence',()=>{
  const {at,events}=fixture();schema(at);at.relations.create(root,config());
  at.relations.create(root,config({name:'Order → shipment',source:{baseId:'sales',table:'orders'},target:{baseId:'sales',table:'shipments'},linkField:'order',mappings:[{sourceField:'customer_name',targetField:'name_copy'}]}));
  const customer=at.createRecord('crm','customers',{name:'First',credit:8,active:true,metadata:{key:'old'}}).row;
  const order=at.createRecord('sales','orders',{title:'QA',customer:customer.id}).row;
  expect(order).toMatchObject({customer_name:'First',customer_credit:8,customer_active:true,customer_metadata:{key:'old'}});
  const shipment=at.createRecord('sales','shipments',{order:order.id}).row;expect(shipment.name_copy).toBe('First');events.length=0;
  at.updateRecord('crm','customers',String(customer.id),{name:'Nuevo ñ',credit:0,active:false,metadata:null});
  expect(at.getRecord('sales','orders',String(order.id))).toMatchObject({customer_name:'Nuevo ñ',live_name:'Nuevo ñ',label:'QA:Nuevo ñ',customer_credit:0,customer_active:false,customer_metadata:null});
  expect(at.getRecord('sales','shipments',String(shipment.id))?.name_copy).toBe('Nuevo ñ');
  expect(events.map(e=>e.seq)).toEqual(events.map(e=>e.seq).sort((a,b)=>a-b));
  expect(events.filter(e=>e.table==='sales__shipments')).toHaveLength(1);
 });
 it('rolls back the source, earlier batch changes, all destinations and pending events when a destination constraint fails',()=>{
  const {at,store,events}=fixture();schema(at,true);at.relations.create(root,config());
  const a=at.createRecord('crm','customers',{name:'A'}).row,b=at.createRecord('crm','customers',{name:'B'}).row;
  at.createRecord('sales','orders',{customer:a.id});at.createRecord('sales','orders',{customer:b.id});events.length=0;
  const seq=store.getLatestSeq();
  expect(()=>at.batchUpdateRecords('crm','customers',[{id:a.id as number,data:{name:'X'}},{id:b.id as number,data:{name:'X'}}])).toThrow(/revierte/);
  expect(at.readRecords('crm','customers').rows.map(r=>r.name)).toEqual(['A','B']);
  expect(at.readRecords('sales','orders').rows.map(r=>r.customer_name)).toEqual(['A','B']);expect(events).toHaveLength(0);expect(store.getLatestSeq()).toBe(seq);
 });
 it('rejects propagation cycles, overlapping destinations and conflicting edits; archives/restores paused and reconciles explicitly',()=>{
  const {at,store}=fixture();schema(at);const relation=at.relations.create(root,config());
  const customer=at.createRecord('crm','customers',{name:'A'}).row,order=at.createRecord('sales','orders',{customer:customer.id}).row;
  expect(()=>at.updateRecord('sales','orders',String(order.id),{customer_name:'Manual'})).toThrow(/solo lectura/);
  expect(()=>at.relations.create(root,config())).toThrow(/Otro vínculo/);
  expect(()=>at.updateField('sales','orders','customer_name',{newName:'renamed'})).toThrow(/Archiva/);
  expect(()=>store.dropTable('sales__orders')).toThrow(/Archiva/);
  at.addField('crm','customers',{name:'order',type:'link',options:{targetBaseId:'sales',targetTable:'orders'}});
  expect(()=>at.relations.create(root,config({source:{baseId:'sales',table:'orders'},target:{baseId:'crm',table:'customers'},linkField:'order',mappings:[{sourceField:'customer_name',targetField:'name'}]}))).toThrow(/ciclo/);
  at.relations.archive(root,relation.id);at.updateRecord('crm','customers',String(customer.id),{name:'Paused'});
  expect(at.getRecord('sales','orders',String(order.id))?.customer_name).toBe('A');expect(at.relations.restore(root,relation.id).enabled).toBe(false);
  at.relations.configure(root,relation.id,true);expect(at.relations.reconcile(root,relation.id)).toMatchObject({updated:1,atomic:true});
  expect(at.getRecord('sales','orders',String(order.id))?.customer_name).toBe('Paused');
 });
 it('restricts referenced deletion; explicit clear keeps destination rows and is recoverable through the existing trash',()=>{
  const {at,store}=fixture();schema(at);const relation=at.relations.create(root,config());
  const customer=at.createRecord('crm','customers',{name:'A'}).row,order=at.createRecord('sales','orders',{customer:customer.id}).row;
  expect(()=>at.deleteRecord('crm','customers',String(customer.id))).toThrow(/dependientes/);expect(at.getRecord('crm','customers',String(customer.id))).not.toBeNull();
  at.relations.archive(root,relation.id);at.relations.create(root,config({onDelete:'clear'}));
  at.deleteRecord('crm','customers',String(customer.id));expect(at.getRecord('sales','orders',String(order.id))).toMatchObject({customer:null,customer_name:null});
  const trash=getTrash(store.getDriver());const item=trash.list(root).find(x=>x.kind==='record')!;expect(item).toBeDefined();store.restoreFromTrash(item.id,root);
  expect(at.getRecord('crm','customers',String(customer.id))?.name).toBe('A');expect(at.getRecord('sales','orders',String(order.id))).toMatchObject({customer:'1',customer_name:'A'});
 });
 it('restores selected deleted sources with their cross-base copies and chained effects, keeping other sources deleted',()=>{
  const {at,store}=fixture();schema(at);at.relations.create(root,config({onDelete:'clear'}));
  at.relations.create(root,config({name:'Order → shipment',source:{baseId:'sales',table:'orders'},target:{baseId:'sales',table:'shipments'},linkField:'order',mappings:[{sourceField:'customer_name',targetField:'name_copy'}]}));
  for(let i=1;i<=3;i++){at.createRecord('crm','customers',{name:'C'+i});at.createRecord('sales','orders',{customer:i});at.createRecord('sales','shipments',{order:i});}
  const trash=getTrash(store.getDriver());store.withTransaction(()=>trash.capture('record','Related bulk deletion',()=>{for(let id=1;id<=3;id++)at.deleteRecord('crm','customers',id);},['crm','customers']));
  const id=trash.list(root)[0].id;store.restoreFromTrash(id,root,{table:'crm__customers',rowIds:[2]});
  expect(at.readRecords('crm','customers').rows.map(r=>r.id)).toEqual([2]);
  expect(at.readRecords('sales','orders').rows.map(r=>r.customer_name)).toEqual([null,'C2',null]);
  expect(at.readRecords('sales','shipments').rows.map(r=>r.name_copy)).toEqual([null,'C2',null]);
  store.restoreFromTrash(id,root);expect(at.readRecords('sales','shipments').rows.map(r=>r.name_copy)).toEqual(['C1','C2','C3']);
 });
 it('authorizes both endpoints, keeps lookup values private, and stops propagation immediately after the owner is revoked',()=>{
  const {at,auth}=fixture();schema(at);
  const owner=auth.createUser({name:'relation-owner',role:'admin'});const ownerPrincipal=auth.getPrincipalById(owner.user.id)!;
  at.relations.create(ownerPrincipal,config());const customer=at.createRecord('crm','customers',{name:'A'}).row;at.createRecord('sales','orders',{customer:customer.id});
  const limited={...root,id:'limited',isRootAdmin:false,permissions:buildPermissionsFromRole('custom',{actions:['read','update','admin'],allowedBases:['sales'],allowedTables:['orders']})};
  expect(()=>at.relations.create(limited,config())).toThrow();
  expect(()=>runWithPrincipal(limited,()=>at.readRecords('sales','orders'))).toThrow();
  auth.updateUser(owner.user.id,{enabled:false});expect(()=>at.updateRecord('crm','customers',String(customer.id),{name:'Denied'})).toThrow(/inactivo/);
  expect(at.getRecord('crm','customers',String(customer.id))?.name).toBe('A');
 });
 it('enforces propagation and reference validity for raw CRUD as well as REST/MCP, including lookup permission checks without expandLinks',async()=>{
  const {at,store,hub,auth}=fixture();schema(at);at.relations.create(root,config());const c=at.createRecord('crm','customers',{name:'A'}).row;const o=at.createRecord('sales','orders',{customer:c.id}).row;
  const http=await startHttpServer({store,airtable:at,hub,authStore:auth,host:'127.0.0.1',port:0,apiToken:'relations-root'});cleanup.push(()=>http.close());
  const edited=await fetch(http.url+'/api/v1/bases/crm/tables/customers/records/'+c.id,{method:'PATCH',headers:{authorization:'Bearer relations-root','content-type':'application/json'},body:JSON.stringify({data:{name:'REST'}})});expect(edited.status).toBe(200);
  expect(at.getRecord('sales','orders',String(o.id))?.customer_name).toBe('REST');
  store.updateRecords('crm__customers',{id:c.id as number,data:{name:'Raw'}});expect(at.getRecord('sales','orders',String(o.id))?.customer_name).toBe('Raw');
  expect(()=>store.updateRecords('sales__orders',{id:o.id as number,data:{customer:'999'}})).toThrow(/Referencia/);
  expect(()=>store.updateRecords('crm__customers',{id:c.id as number,data:{id:99}})).toThrow(/inmutables/);expect(at.getRecord('crm','customers',String(c.id))?.name).toBe('Raw');
  const reader=auth.createUser({name:'relation-limited',role:'read_only',permissions:{allowedBases:['sales'],allowedTables:['orders']}});
  const client=new Client({name:'relations-qa',version:'1'},{versionNegotiation:{mode:'auto'}});await client.connect(new StreamableHTTPClientTransport(new URL(http.mcpUrl),{requestInit:{headers:{Authorization:'Bearer '+reader.token}}}));cleanup.push(()=>client.close());
  const result=await client.callTool({name:'at_read_records',arguments:{baseId:'sales',table:'orders'}});expect(result.isError).toBe(true);
  const listed=await client.callTool({name:'at_relations_list',arguments:{}});expect(listed.structuredContent).toMatchObject({relations:[]});
  expect((await fetch(http.url+'/api/v1/bases/sales/tables/orders/records',{headers:{authorization:'Bearer '+reader.token}})).status).toBe(403);
 });
 it('rejects unsafe cross-base snapshot remapping before any writes',()=>{
  const {at}=fixture();schema(at);const c=at.createRecord('crm','customers',{name:'Original'}).row;at.createRecord('sales','orders',{customer:c.id});
  const {snapshot}=exportBaseSnapshot({airtable:at},{baseId:'sales',includeData:true});
  expect(()=>importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'unsafe_clone'})).toThrow(/referencias externas/);
  expect(at.getBase('unsafe_clone')).toBeNull();expect(at.getRecord('crm','customers',String(c.id))?.name).toBe('Original');
 });
 it('persists the rule and resumes atomic propagation after closing and reopening SQLite without a polling worker',()=>{
  const directory=mkdtempSync(join(tmpdir(),'agentbase-relations-'));cleanup.push(()=>rmSync(directory,{recursive:true,force:true}));
  const file=join(directory,'data.sqlite');let store=new SqliteStore(file),hub=new EventHub(),at=new AirtableEngine(store,hub);
  schema(at);const r=at.relations.create(root,config());const c=at.createRecord('crm','customers',{name:'Before'}).row;at.createRecord('sales','orders',{customer:c.id});at.dispose();store.close();
  store=new SqliteStore(file);hub=new EventHub();at=new AirtableEngine(store,hub);cleanup.push(()=>{at.dispose();store.close();});
  expect(at.relations.list(root).map(x=>x.id)).toContain(r.id);at.updateRecord('crm','customers',String(c.id),{name:'After restart'});expect(at.readRecords('sales','orders').rows[0].customer_name).toBe('After restart');
 });
});
