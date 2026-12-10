import {afterEach,expect,it} from 'vitest';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {AirtableEngine} from '../src/airtable/airtableEngine.js';
import {EventHub} from '../src/events/eventHub.js';
import {exportBaseSnapshot,importBaseSnapshot} from '../src/airtable/baseSnapshot.js';
import {recordSchema} from '../src/mcp/recordPresentation.js';
import {ROOT_ADMIN_PRINCIPAL as root} from '../src/auth/authTypes.js';
import {getTrash} from '../src/db/trashStore.js';
import {handleRestApiRequest} from '../src/api/restApi.js';
import {decodeCursor,encodeCursor} from '../src/types.js';
const cleanup:Array<()=>unknown>=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
function fixture(){const hub=new EventHub();let store:SqliteStore;store=new SqliteStore(':memory:',event=>hub.publishDbEvent(event,store.listSubscriptions()));const at=new AirtableEngine(store,hub);cleanup.push(()=>{at.dispose();store.close();});return{store,hub,at};}
function pair(type:'text'|'json'='text',value:unknown='old',reference?:string){
 const f=fixture();for(const base of ['a','b'])f.at.createBase(base,base);
 f.at.createTable({baseId:'a',slug:'sources',fields:[{name:'name',type:'text'},{name:'value',type}]});
 f.at.createTable({baseId:'b',slug:'targets',fields:[{name:'name',type:'text'},{name:'copied',type},{name:'source_ref',type:'link',options:{targetBaseId:'a',targetTable:'sources',onDelete:'clear'}}]});
 const rule=f.at.relations.create(root,{name:'Synthetic relation',source:{baseId:'a',table:'sources'},target:{baseId:'b',table:'targets'},linkField:'source_ref',mappings:[{sourceField:'value',targetField:'copied'}],onDelete:'clear',enabled:true});
 const source=f.at.createRecord('a','sources',{name:'source',value}).row;
 const target=f.at.createRecord('b','targets',{name:'target',source_ref:reference??source.id}).row;
 return{...f,source,target,rule};
}
it('EGM-06 remaps view, UI default and literal automation IDs while preserving templates',()=>{
 const f=fixture();f.at.createBase('original','Original');f.at.createTable({baseId:'original',slug:'items',fields:[{name:'name',type:'text'}]});
 for(const name of ['Removed','Expected','Different'])f.at.createRecord('original','items',{name});
 f.at.deleteRecord('original','items',1);
 f.at.createView({baseId:'original',tableSlug:'items',name:'Chosen',filters:[{column:'id',operator:'eq',value:2}]});
 f.at.automations.createAutomation({baseId:'original',name:'Literal target',enabled:false,trigger:{table:'items',operations:['update']},actions:[{type:'update_record',table:'items',rowId:2,data:{name:'{{after.name}}'}}]});
 const snapshot=exportBaseSnapshot({airtable:f.at},{baseId:'original'}).snapshot;
 importBaseSnapshot({airtable:f.at},{snapshot,targetBaseId:'copy'});
 expect(f.at.queryView(f.at.listViews('copy')[0].id).rows.map(r=>r.name)).toEqual(['Expected']);
 const action=f.at.automations.listAutomations('copy')[0].actions[0];expect(action).toMatchObject({rowId:'1',data:{name:'{{after.name}}'}});
});
it('EGM-07 and EGM-14 compute forward formulas and expose read-only semantic fields',()=>{
 const f=fixture();f.at.createTable({slug:'calc',fields:[{name:'x',type:'number'},{name:'second',type:'formula',options:{expression:'{first}*2'}},{name:'first',type:'formula',options:{expression:'{x}+1'}}]});
 const row=f.at.createRecord('default','calc',{x:5}).row;expect(f.at.getRecord('default','calc',row.id as number)?.second).toBe(12);
 expect(recordSchema(f.store,f.at,'calc').fields.find(field=>field.name==='second')).toMatchObject({type:'formula',readOnly:true});
 expect(()=>f.at.updateField('default','calc','first',{options:{expression:'{second}'}})).toThrow(/Ciclo/);
 expect(f.at.getRecord('default','calc',row.id as number)?.second).toBe(12);
 expect(()=>f.at.addField('default','calc',{name:'bad',type:'formula',options:{expression:'{unknown}+1'}})).toThrow(/inexistente/);
});
it.each(['123','true','plain','quotes " and\nnewline',{a:1},[1,'2'],0,false,null])('EGM-08 and EGM-28 preserve JSON value and type through relations and JSON/CSV/snapshot (%j)',value=>{
 const f=pair('json',value===null?null:JSON.stringify(value));
 expect(f.at.getRecord('b','targets',f.target.id as number)?.copied).toEqual(value);
 const json=f.at.exportTable('a','sources','json');f.at.importRecords('a','sources','json',json.content);
 expect(f.at.readRecords('a','sources').rows[1].value).toEqual(value);
 const csv=f.at.exportTable('a','sources','csv');f.at.importRecords('a','sources','csv',csv.content);
 expect(f.at.readRecords('a','sources').rows[2].value).toEqual(value);
 const snapshot=exportBaseSnapshot({airtable:f.at},{baseId:'a'}).snapshot;
 importBaseSnapshot({airtable:f.at},{snapshot,targetBaseId:'json_copy'});
 expect(f.at.readRecords('json_copy','sources').rows[0].value).toEqual(value);
});
it('EGM-08 roundtrips spreadsheet-safe negative numeric CSV',()=>{
 const f=fixture();f.at.createTable({slug:'numbers',fields:[{name:'amount',type:'number'}]});f.at.createRecord('default','numbers',{amount:-12.5});
 const csv=f.at.exportTable('default','numbers','csv');expect(csv.content).toContain("'-12.5");f.at.importRecords('default','numbers','csv',csv.content);
 expect(f.at.readRecords('default','numbers').rows.map(r=>r.amount)).toEqual([-12.5,-12.5]);
});
it.each(['=SUM(A1)','+value','@value',"'=original","'apostrophe",'\ttext'])('EGM-08 versioned CSV preserves protected text and original apostrophes (%j)',value=>{
 const f=fixture();f.at.createTable({slug:'csv_text',fields:[{name:'name',type:'text'}]});f.at.createRecord('default','csv_text',{name:value});const csv=f.at.exportTable('default','csv_text','csv');f.at.importRecords('default','csv_text','csv',csv.content);expect(f.at.readRecords('default','csv_text').rows[1].name).toBe(value);
});
it('EGM-09 imports a complete exported snapshot above 5000 total rows atomically',()=>{
 const f=fixture();f.at.createBase('large','Large');f.at.createTable({baseId:'large',slug:'items',fields:[{name:'name',type:'text'}]});
 f.store.getDriver().transaction(()=>{for(let i=0;i<5001;i++)f.store.getDriver().run('INSERT INTO large__items(name,created_at,updated_at) VALUES(?,?,?)',`dummy-${i}`,'2026-01-01','2026-01-01');});
 const snapshot=exportBaseSnapshot({airtable:f.at},{baseId:'large'}).snapshot;importBaseSnapshot({airtable:f.at},{snapshot,targetBaseId:'large_copy'});
 expect(f.at.readRecords('large_copy','items').total).toBe(5001);
});
it('EGM-10 replaces default despite dependent virtual fields and keeps recovery data',()=>{
 const f=fixture();f.at.createTable({slug:'prior',fields:[{name:'x',type:'number'},{name:'a',type:'formula',options:{expression:'{x}*2'}},{name:'b',type:'formula',options:{expression:'{a}*2'}}]});f.at.createRecord('default','prior',{x:7});
 f.at.createBase('template','Template');f.at.createTable({baseId:'template',slug:'new_items',fields:[{name:'name',type:'text'}]});
 importBaseSnapshot({airtable:f.at},{snapshot:exportBaseSnapshot({airtable:f.at},{baseId:'template'}).snapshot,targetBaseId:'default',mode:'replace'});
 expect(f.at.listTables('default').map(t=>t.slug)).toEqual(['new_items']);expect(getTrash(f.store.getDriver()).list(root).length).toBeGreaterThan(0);
});
it('EGM-10 replacement also supports an admitted virtual primary field',()=>{
 const f=fixture();f.at.createTable({slug:'virtual_primary',primaryField:'formula',fields:[{name:'value',type:'number'},{name:'formula',type:'formula',options:{expression:'{value}+1'}}]});f.at.createRecord('default','virtual_primary',{value:5});f.at.createBase('template','Template');f.at.createTable({baseId:'template',slug:'next',fields:[{name:'name',type:'text'}]});importBaseSnapshot({airtable:f.at},{snapshot:exportBaseSnapshot({airtable:f.at},{baseId:'template'}).snapshot,targetBaseId:'default',mode:'replace'});expect(f.at.listTables('default').map(t=>t.slug)).toEqual(['next']);
});
it('EGM-11 rejects identity changes before any data or event change',()=>{
 const f=fixture();f.store.createTable('raw_items',[{name:'id',type:'INTEGER',primaryKey:true,autoIncrement:true},{name:'name',type:'TEXT'}]);f.store.createRecord('raw_items',{name:'Keep'});const seq=f.store.getLatestSeq();
 expect(()=>f.store.updateRecords('raw_items',{id:1,data:{id:10}})).toThrow(/inmutables/);expect(f.store.getLatestSeq()).toBe(seq);expect(f.store.getRecord('raw_items',1)?.name).toBe('Keep');expect(f.store.getRecord('raw_items',10)).toBeNull();
});
it('EGM-15 advances across 10000 nonmatching events without skipping the following match',()=>{
 const f=fixture();f.store.createTable('rare',[{name:'id',type:'INTEGER',primaryKey:true,autoIncrement:true},{name:'name',type:'TEXT'}]);const cursor=encodeCursor(f.store.getLatestSeq());
 f.store.withTransaction(()=>{for(let i=0;i<10001;i++)f.store.createRecord('rare',{name:i===10000?'match':'other'});});
 const first=f.store.pollEvents({table:'rare',filters:[{column:'name',operator:'eq',value:'match'}],cursor});expect(first.occurrences).toHaveLength(0);expect(first.hasMore).toBe(true);expect(first.cursor).not.toBe(cursor);
 const next=f.store.pollEvents({table:'rare',filters:[{column:'name',operator:'eq',value:'match'}],cursor:first.cursor});expect(next.occurrences).toHaveLength(1);expect(next.occurrences[0].data.after?.name).toBe('match');
});
it('EGM-27 reconciles restored copies against current sources, including >100 restored rows',()=>{
 const f=pair();for(let i=0;i<101;i++)f.at.createRecord('b','targets',{name:`target-${i}`,source_ref:f.source.id});f.store.deleteRecords('b__targets',{allowDeleteAll:true});
 const tombstone=getTrash(f.store.getDriver()).list(root)[0].id;f.at.updateRecord('a','sources',f.source.id as number,{value:'new'});f.store.restoreFromTrash(tombstone,root);
 expect(f.at.readRecords('b','targets',{limit:200}).rows.every(row=>row.copied==='new')).toBe(true);
});
it('EGM-27 rejects a missing restored source without consuming its backup',()=>{
 const f=pair();f.at.deleteRecord('b','targets',f.target.id as number);const trash=getTrash(f.store.getDriver()),id=trash.list(root)[0].id;f.at.deleteRecord('a','sources',f.source.id as number);
 expect(()=>f.store.restoreFromTrash(id,root)).toThrow(/restauraci|enlazado/i);expect(f.at.getRecord('b','targets',f.target.id as number)).toBeNull();expect(trash.list(root).some(item=>item.id===id)).toBe(true);
});
it('EGM-29 keeps a lookup in the other base unchanged when identical table names exist',()=>{
 const f=fixture();for(const base of ['a','b']){f.at.createBase(base,base);f.at.createTable({baseId:base,slug:'customers',fields:[{name:'name',type:'text'}]});}
 const source=f.at.createRecord('b','customers',{name:'B customer'}).row;
 f.at.createTable({baseId:'a',slug:'orders',fields:[{name:'customer',type:'link',options:{targetBaseId:'b',targetTable:'customers'}},{name:'lookup',type:'lookup',options:{linkField:'customer',targetField:'name'}}]});
 const target=f.at.createRecord('a','orders',{customer:source.id}).row;f.at.updateField('a','customers','name',{newName:'renamed'});expect(f.at.getRecord('a','orders',target.id as number)?.lookup).toBe('B customer');
});
it('EGM-30 clears only all IDs in the current delete batch and restores selected origins',()=>{
 const f=fixture();f.at.createTable({slug:'parents',fields:[{name:'name',type:'text'}]});f.at.createTable({slug:'children',fields:[{name:'parents',type:'link',options:{targetTable:'parents',multiple:true,onDelete:'clear'}}]});
 const ids=['one','two','three'].map(name=>f.at.createRecord('default','parents',{name}).row.id as number);const child=f.at.createRecord('default','children',{parents:ids}).row;
 f.store.deleteRecords('parents',{filters:[{column:'id',operator:'in',value:ids.slice(0,2)}]});expect(f.at.getRecord('default','children',child.id as number)?.parents).toEqual(['3']);
 const id=getTrash(f.store.getDriver()).list(root)[0].id;f.store.restoreFromTrash(id,root,{table:'parents',rowIds:[ids[0]],idColumn:'id'});expect(f.at.getRecord('default','children',child.id as number)?.parents).toEqual(['1','3']);expect(f.at.getRecord('default','parents',ids[1])).toBeNull();f.store.restoreFromTrash(id,root,{table:'parents',rowIds:[ids[1]],idColumn:'id'});expect(f.at.getRecord('default','children',child.id as number)?.parents).toEqual(['1','2','3']);
});
it('EGM-31 delivers every committed relation/automation event in increasing REST SSE order',async()=>{
 const f=pair();f.at.createTable({baseId:'b',slug:'logs',fields:[{name:'name',type:'text'}]});f.at.automations.createAutomation({baseId:'a',name:'Synthetic log',trigger:{table:'sources',operations:['update']},actions:[{type:'create_record',baseId:'b',table:'logs',data:{name:'{{after.value}}'}}]});
 const before=f.store.getLatestSeq(),response=await handleRestApiRequest(new Request('http://localhost/api/v1/events/stream?table=*&heartbeatMs=0'),{store:f.store,hub:f.hub,airtable:f.at,principal:root}),reader=response.body!.getReader();cleanup.push(()=>reader.cancel());await reader.read();f.at.updateRecord('a','sources',f.source.id as number,{value:'new'});
 const received=[];for(let i=0;i<3;i++){const frame=new TextDecoder().decode((await reader.read()).value);const payload=JSON.parse(frame.split('\ndata: ')[1]);received.push(decodeCursor(payload.cursor));}
 const persisted=f.store.getDriver().all<{seq:number}>('SELECT seq FROM _mcp_events WHERE seq>? ORDER BY seq',before).map(row=>row.seq);expect(received).toEqual(persisted);expect(received).toHaveLength(3);
});
it('EGM-32 propagates, expands and clears legacy equivalent link identities',()=>{
 const f=pair('text','old','01');f.at.updateRecord('a','sources',f.source.id as number,{value:'new'});expect(f.at.getRecord('b','targets',f.target.id as number)?.copied).toBe('new');
 f.at.deleteRecord('a','sources',f.source.id as number);expect(f.at.getRecord('b','targets',f.target.id as number)?.source_ref).toBeNull();
});

it('EGM-08 versioned CSV distinguishes empty required text, null and a literal apostrophe',()=>{
 const f=fixture();f.at.createTable({slug:'emptytext',fields:[{name:'required_text',type:'text',required:true},{name:'optional_text',type:'text'}]});
 for(const optional_text of ['',null,"'"])f.at.createRecord('default','emptytext',{required_text:'',optional_text});
 f.at.createTable({slug:'emptycopy',fields:[{name:'required_text',type:'text',required:true},{name:'optional_text',type:'text'}]});
 f.at.importRecords('default','emptycopy','csv',f.at.exportTable('default','emptytext','csv').content);
 expect(f.at.readRecords('default','emptycopy').rows.map(r=>[r.required_text,r.optional_text])).toEqual([['',''],['',null],['',"'"]]);
});
it('EGM-06 remaps schema link defaults after cloning IDs with a gap',()=>{
 const f=fixture();f.at.createTable({slug:'parents',fields:[{name:'name',type:'text'}]});const one=f.at.createRecord('default','parents',{name:'removed'}).row;const expected=f.at.createRecord('default','parents',{name:'Expected'}).row;f.at.deleteRecord('default','parents',one.id as number);
 f.at.createTable({slug:'children',fields:[{name:'name',type:'text'},{name:'parent',type:'link',options:{targetTable:'parents'},defaultValue:String(expected.id).padStart(2,'0')}]});
 importBaseSnapshot({airtable:f.at},{snapshot:exportBaseSnapshot({airtable:f.at},{baseId:'default'}).snapshot,targetBaseId:'clone'});
 const row=f.at.createRecord('clone','children',{name:'New'}).row;expect(f.at.getRecord('clone','parents',String(row.parent))?.name).toBe('Expected');
});
it('EGM-13 protects intermediate JSON template path dependencies',()=>{
 const f=fixture();f.at.createTable({slug:'source',fields:[{name:'payload',type:'json'}]});f.at.createTable({slug:'destination',fields:[{name:'copied',type:'text'}]});
 f.at.automations.createAutomation({baseId:'default',name:'Nested template',trigger:{table:'source',operations:['create']},actions:[{type:'create_record',baseId:'default',table:'destination',data:{copied:'{{after.payload.customer}}'}}]});
 expect(()=>f.at.updateField('default','source','payload',{newName:'renamed'})).toThrow(/automatizaci/);
});
it('EGM-32 partial restore preserves legacy aliases and the surviving link',()=>{
 const f=fixture();f.at.createTable({slug:'parents',fields:[{name:'name',type:'text'}]});f.at.createTable({slug:'children',fields:[{name:'parents',type:'link',options:{targetTable:'parents',multiple:true,onDelete:'clear'}}]});for(const name of ['one','two','three'])f.at.createRecord('default','parents',{name});const child=f.at.createRecord('default','children',{parents:['01','02','03']}).row;
 // Simulate a backup created by the historical alias-preserving version.
 f.store.getDriver().run('UPDATE children SET parents=? WHERE id=?',JSON.stringify(['01','02','03']),child.id as number);
 f.store.deleteRecords('parents',{filters:[{column:'id',operator:'in',value:[1,2]}]});const id=getTrash(f.store.getDriver()).list(root)[0].id;
 f.store.restoreFromTrash(id,root,{table:'parents',rowIds:[1],idColumn:'id'});expect(f.at.getRecord('default','children',child.id as number)?.parents?.map((id:unknown)=>Number(id))).toEqual([1,3]);expect(f.at.getRecord('default','parents',2)).toBeNull();
 f.store.restoreFromTrash(id,root,{table:'parents',rowIds:[2],idColumn:'id'});expect(f.at.getRecord('default','children',child.id as number)?.parents?.map((id:unknown)=>Number(id))).toEqual([1,2,3]);
});
it('EGM-32 restrict ignores arrays pointing elsewhere when deleting integer zero',()=>{
 const f=fixture();f.at.createTable({slug:'parents',fields:[{name:'name',type:'text'}]});f.at.createTable({slug:'children',fields:[{name:'parents',type:'link',options:{targetTable:'parents',multiple:true,onDelete:'restrict'}}]});f.store.createRecord('parents',{id:0,name:'zero',created_at:'2026-01-01',updated_at:'2026-01-01'});const row=f.at.createRecord('default','parents',{name:'other'}).row;f.at.createRecord('default','children',{parents:[row.id]});f.at.createRecord('default','children',{parents:[]});f.store.getDriver().run('INSERT INTO children(parents,created_at,updated_at) VALUES(?,?,?)','','2026-01-01','2026-01-01');expect(()=>f.at.deleteRecord('default','parents',0)).not.toThrow();
});
it('EGM-15 REST SSE traverses a scan-only truncated page and delivers the next match',async()=>{
 const f=fixture();f.store.createTable('rare',[{name:'id',type:'INTEGER',primaryKey:true,autoIncrement:true},{name:'name',type:'TEXT'}]);const cursor=encodeCursor(f.store.getLatestSeq());f.store.withTransaction(()=>{for(let i=0;i<10001;i++)f.store.createRecord('rare',{name:i===10000?'match':'other'});});
 const query=new URLSearchParams({table:'rare',cursor,heartbeatMs:'0',filters:JSON.stringify([{column:'name',operator:'eq',value:'match'}])});const response=await handleRestApiRequest(new Request('http://localhost/api/v1/events/stream?'+query),{store:f.store,hub:f.hub,airtable:f.at,principal:root});const reader=response.body!.getReader();cleanup.push(()=>reader.cancel());await reader.read();const frame=new TextDecoder().decode((await reader.read()).value);expect(frame).toContain('db_event');expect(frame).toContain('match');
});

it.each([false,true])('EGM-06 merge remaps a legacy alias default to imported Expected rather than existing Different (multiple=%s)',multiple=>{
 const f=fixture();f.at.createBase('original','Original');f.at.createTable({baseId:'original',slug:'parents',fields:[{name:'name',type:'text'}]});f.at.createRecord('original','parents',{name:'Expected'});f.at.createTable({baseId:'original',slug:'children',fields:[{name:'name',type:'text'},{name:'parent',type:'link',options:{targetTable:'parents',multiple},defaultValue:multiple?'["01"]':'01'}]});
 f.at.createBase('merged','Merged');f.at.createTable({baseId:'merged',slug:'parents',fields:[{name:'name',type:'text'}]});f.at.createRecord('merged','parents',{name:'Different'});
 importBaseSnapshot({airtable:f.at},{snapshot:exportBaseSnapshot({airtable:f.at},{baseId:'original'}).snapshot,targetBaseId:'merged',mode:'merge'});const child=f.at.createRecord('merged','children',{name:'New'}).row;expect(f.at.getRecord('merged','parents',String(Array.isArray(child.parent)?child.parent[0]:child.parent))?.name).toBe('Expected');
});

it.each(['','   ',[]])('EGM-06 clones an optional empty single-link default (%j)',defaultValue=>{
 const f=fixture();f.at.createTable({slug:'parents',fields:[{name:'name',type:'text'}]});f.at.createTable({slug:'children',fields:[{name:'name',type:'text'},{name:'parent',type:'link',options:{targetTable:'parents'},defaultValue}]});importBaseSnapshot({airtable:f.at},{snapshot:exportBaseSnapshot({airtable:f.at},{baseId:'default'}).snapshot,targetBaseId:'empty_clone'});expect(f.at.createRecord('empty_clone','children',{name:'Empty'}).row.parent).toBeNull();
});
it('EGM-06 remaps static IDs inside a JSON-text multiple link while retaining its dynamic template',()=>{
 const f=fixture();f.at.createBase('original','Original');f.at.createTable({baseId:'original',slug:'parents',fields:[{name:'name',type:'text'}]});const removed=f.at.createRecord('original','parents',{name:'Removed'}).row;f.at.createRecord('original','parents',{name:'Expected'});f.at.createRecord('original','parents',{name:'Dynamic'});f.at.deleteRecord('original','parents',removed.id as number);
 f.at.createTable({baseId:'original',slug:'children',fields:[{name:'name',type:'text'},{name:'parents',type:'link',options:{targetTable:'parents',multiple:true}}]});f.at.createTable({baseId:'original',slug:'signals',fields:[{name:'parent',type:'number'}]});
 f.at.automations.createAutomation({baseId:'original',name:'Mixed references',trigger:{table:'signals',operations:['create']},actions:[{type:'create_record',baseId:'original',table:'children',data:{name:'Mixed',parents:'["02","{{after.parent}}"]'}}]});
 importBaseSnapshot({airtable:f.at},{snapshot:exportBaseSnapshot({airtable:f.at},{baseId:'original'}).snapshot,targetBaseId:'mixed_clone'});const dynamic=f.at.readRecords('mixed_clone','parents').rows.find(r=>r.name==='Dynamic')!;f.at.createRecord('mixed_clone','signals',{parent:dynamic.id});const row=f.at.readRecords('mixed_clone','children').rows[0];expect((row.parents as string[]).map(id=>f.at.getRecord('mixed_clone','parents',id)?.name)).toEqual(['Expected','Dynamic']);
});

it.each(['eq','neq','in','not_in'] as const)('EGM-06 remaps JSON-text multiple-link view %s filters during merge',operator=>{
 const f=fixture();f.at.createBase('original','Original');f.at.createTable({baseId:'original',slug:'parents',fields:[{name:'name',type:'text'}]});f.at.createRecord('original','parents',{name:'Expected parent'});f.at.createTable({baseId:'original',slug:'children',fields:[{name:'name',type:'text'},{name:'parents',type:'link',options:{targetTable:'parents',multiple:true}}]});f.at.createRecord('original','children',{name:'Expected child',parents:[1]});f.at.createView({baseId:'original',tableSlug:'children',name:'Chosen',filters:[{column:'parents',operator,value:['in','not_in'].includes(operator)?['["1"]']:'["1"]'}]});
 f.at.createBase('merged','Merged');f.at.createTable({baseId:'merged',slug:'parents',fields:[{name:'name',type:'text'}]});f.at.createRecord('merged','parents',{name:'Different parent'});f.at.createTable({baseId:'merged',slug:'children',fields:[{name:'name',type:'text'},{name:'parents',type:'link',options:{targetTable:'parents',multiple:true}}]});f.at.createRecord('merged','children',{name:'Different child',parents:[1]});
 importBaseSnapshot({airtable:f.at},{snapshot:exportBaseSnapshot({airtable:f.at},{baseId:'original'}).snapshot,targetBaseId:'merged',mode:'merge'});expect(f.at.queryView(f.at.listViews('merged')[0].id).rows.map(row=>row.name)).toEqual([['eq','in'].includes(operator)?'Expected child':'Different child']);
});
