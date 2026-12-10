import {afterEach,expect,it,vi} from 'vitest';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {AirtableEngine} from '../src/airtable/airtableEngine.js';
import {EventHub} from '../src/events/eventHub.js';
import {ROOT_ADMIN_PRINCIPAL as root} from '../src/auth/authTypes.js';
import {getTrash} from '../src/db/trashStore.js';
import {exportBaseSnapshot,importBaseSnapshot} from '../src/airtable/baseSnapshot.js';
import {attachSavedViews,listSavedViews} from '../src/mcp/savedViews.js';
const cleanup:Array<()=>unknown>=[];afterEach(async()=>{vi.restoreAllMocks();for(const close of cleanup.splice(0).reverse())await close();});
function fixture(){const store=new SqliteStore(':memory:'),hub=new EventHub(),at=new AirtableEngine(store,hub);cleanup.push(()=>{at.dispose();store.close();});return {store,hub,at};}
it('EGM-N02 restores every selected row including visible rowid=0 and cursor-property collisions, exactly once',()=>{
 const {store}=fixture();store.createTable('items',[{name:'id',type:'INTEGER',primaryKey:true},{name:'rowid',type:'INTEGER'},{name:'__archive_cursor__',type:'TEXT'},{name:'label',type:'TEXT'}]);
 for(let i=1;i<=130;i++)store.createRecord('items',{id:i,rowid:i-1,__archive_cursor__:'visible '+i,label:'México '+i});const original=store.readRecords('items',{limit:200}).rows;
 store.deleteRecords('items',{allowDeleteAll:true});const trash=getTrash(store.getDriver()),id=trash.list(root)[0].id;
 expect(store.restoreFromTrash(id,root,{table:'items',rowIds:[1,65,130]})).toMatchObject({restoredCount:3,remainingRowCount:127,restoredRowIds:[1,65,130]});
 expect(()=>store.restoreFromTrash(id,root,{table:'items',rowIds:[1]})).toThrow(/identificadores/);
 store.restoreFromTrash(id,root);expect(trash.list(root)).toHaveLength(0);expect(store.readRecords('items',{limit:200}).rows).toEqual(original);
});
it('EGM-N02 upgrades verified legacy partial coverage, preserves all rows, and detects subsequent tampering',()=>{
 const folder=mkdtempSync(join(tmpdir(),'egm-n02-'));cleanup.push(()=>rmSync(folder,{recursive:true,force:true}));const file=join(folder,'test.sqlite');let store=new SqliteStore(file);cleanup.push(()=>store.close());
 store.createTable('items',[{name:'id',type:'INTEGER',primaryKey:true},{name:'rowid',type:'INTEGER'},{name:'label',type:'TEXT'}]);store.createRecord('items',{id:1,rowid:0,label:'kept'});store.deleteRecords('items',{allowDeleteAll:true});
 const id=getTrash(store.getDriver()).list(root)[0].id;const saved=JSON.parse(store.getDriver().get<{payload:string}>('SELECT payload FROM _mcp_trash WHERE id=?',id)!.payload);
 for(const change of saved.changes)for(const image of [change.before,change.after])if(image){delete image.digestVersion;image.digest=createHash('sha256').digest('hex');}
 store.getDriver().run('UPDATE _mcp_trash SET payload=? WHERE id=?',JSON.stringify(saved),id);store.close();store=new SqliteStore(file);
 const current=JSON.parse(store.getDriver().get<{payload:string}>('SELECT payload FROM _mcp_trash WHERE id=?',id)!.payload);expect(current.changes[0].before.digestVersion).toBe(2);
 const archive=current.changes[0].before.archive;store.getDriver().run(`UPDATE "${archive}" SET label='changed'`);expect(()=>store.restoreFromTrash(id,root)).toThrow(/SHA-256/);expect(getTrash(store.getDriver()).list(root)).toHaveLength(1);
 store.getDriver().run(`UPDATE "${archive}" SET label='kept'`);expect(store.restoreFromTrash(id,root,{table:'items',rowIds:[1]})).toMatchObject({restoredCount:1,remainingRowCount:0});expect(store.getRecord('items',1)?.label).toBe('kept');
});
it('EGM-N09 physical CRUD uses an unshadowed identity and preserves user columns, defaults, postimages and event fields',()=>{
 const {store}=fixture();store.createTable('items',[{name:'id',type:'INTEGER',primaryKey:true,autoIncrement:true},{name:'rowid',type:'TEXT'},{name:'__mcp_rowid__',type:'TEXT'},{name:'label',type:'TEXT'}]);
 const created=store.createRecord('items',{rowid:'alpha',__mcp_rowid__:'mine',label:'Before'});expect(created.row).toMatchObject({id:1,rowid:'alpha',__mcp_rowid__:'mine'});
 const result=store.updateRecords('items',{id:1,data:{label:'After'}});expect(result.rows[0]).toMatchObject({id:1,rowid:'alpha',__mcp_rowid__:'mine',label:'After'});expect(result.events[0]).toMatchObject({before:{label:'Before'},after:{label:'After'},changedFields:['label']});
 expect(store.deleteRecords('items',{id:1}).deletedRows[0]).toEqual(result.rows[0]);
});
function snapshotFixture(at:AirtableEngine){at.createBase('origin','Origin');at.createBase('target','Target');at.createTable({baseId:'origin',slug:'parents',fields:[{name:'name',type:'text'}]});at.createTable({baseId:'origin',slug:'children',fields:[{name:'name',type:'text'},{name:'parent',type:'link',options:{targetTable:'parents'}}]});const row=at.createRecord('origin','parents',{name:'Parent'}).row;at.createRecord('origin','children',{name:'Child',parent:row.id});return exportBaseSnapshot({airtable:at},{baseId:'origin'}).snapshot;}
it('EGM-N03 rejects scalar/link and virtual type mismatch in merge before writes, including dry-run',()=>{
 const {at}=fixture(),snapshot=snapshotFixture(at);at.createTable({baseId:'target',slug:'children',fields:[{name:'name',type:'text'},{name:'parent',type:'text'}]});const before=at.getBaseSchema('target');
 for(const dryRun of [true,false])expect(()=>importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'target',mode:'merge',dryRun})).toThrow(/Conflicto de esquema/);expect(at.getBaseSchema('target')).toEqual(before);expect(at.readRecords('target','children').rows).toHaveLength(0);
});
it('EGM-N03 rejects a different link destination, preserving target rows atomically',()=>{
 const {at}=fixture(),snapshot=snapshotFixture(at);at.createTable({baseId:'target',slug:'other',fields:[{name:'name',type:'text'}]});at.createTable({baseId:'target',slug:'children',fields:[{name:'name',type:'text'},{name:'parent',type:'link',options:{targetTable:'other'}}]});expect(()=>importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'target',mode:'merge'})).toThrow(/Conflicto de esquema/);expect(at.listTables('target').map(t=>t.slug).sort()).toEqual(['children','other']);
});
it('EGM-N10 nested virtual lookup agrees with direct values and resolves physical self-links without false cycles',()=>{
 const {at}=fixture();at.createTable({slug:'a',fields:[{name:'amount',type:'number'}]});at.createTable({slug:'b',fields:[{name:'a',type:'link',options:{targetTable:'a'}},{name:'look',type:'lookup',options:{linkField:'a',targetField:'amount'}},{name:'total',type:'formula',options:{expression:'{look}+1'}}]});at.createTable({slug:'c',fields:[{name:'b',type:'link',options:{targetTable:'b'}},{name:'total',type:'lookup',options:{linkField:'b',targetField:'total'}}]});
 const a=at.createRecord('default','a',{amount:10}).row,b=at.createRecord('default','b',{a:a.id}).row,c=at.createRecord('default','c',{b:b.id}).row;expect(at.getRecord('default','b',b.id as number)?.total).toBe(11);expect(at.getRecord('default','c',c.id as number)?.total).toBe(11);
 at.addField('default','a',{name:'parent',type:'link',options:{targetTable:'a'}});at.addField('default','a',{name:'parent_amount',type:'lookup',options:{linkField:'parent',targetField:'amount'}});at.updateRecord('default','a',a.id as number,{parent:a.id});expect(at.getRecord('default','a',a.id as number)?.parent_amount).toBe(10);
});
it('EGM-N11 refuses populated link retarget and validates dependent fields on an empty retarget',()=>{
 const {at}=fixture();at.createTable({slug:'a',fields:[{name:'name',type:'text'}]});at.createTable({slug:'b',fields:[{name:'different',type:'text'}]});at.createTable({slug:'children',fields:[{name:'name',type:'text'},{name:'parent',type:'link',options:{targetTable:'a'}},{name:'label',type:'lookup',options:{linkField:'parent',targetField:'name'}}]});
 const a=at.createRecord('default','a',{name:'A'}).row;const row=at.createRecord('default','children',{name:'Child',parent:a.id}).row;expect(()=>at.updateField('default','children','parent',{options:{targetTable:'b'}})).toThrow(/enlace poblado/);expect(at.getRecord('default','children',row.id as number)?.label).toBe('A');at.updateRecord('default','children',row.id as number,{parent:null});expect(()=>at.updateField('default','children','parent',{options:{targetTable:'b'}})).toThrow(/destino inexistente/);
});
it('EGM-N12 formula-only and self-link-only schemas import through system-column staging',()=>{
 const {at}=fixture();at.createTable({slug:'computed',fields:[{name:'mirror',type:'formula',options:{expression:'{id}'}}]});at.createRecord('default','computed',{});const {snapshot}=exportBaseSnapshot({airtable:at},{baseId:'default'});expect(importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'clone',dryRun:true}).tablesCreated).toBe(1);expect(importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'clone'}).tablesCreated).toBe(1);expect(at.readRecords('clone','computed').rows[0].mirror).toBe(1);
 at.createTable({slug:'self',fields:[]});at.addField('default','self',{name:'parent',type:'link',options:{targetTable:'self'}});const exported=exportBaseSnapshot({airtable:at},{baseId:'default',tables:['self']});expect(importBaseSnapshot({airtable:at},{snapshot:exported.snapshot,targetBaseId:'selfclone'}).tablesCreated).toBe(1);
});
it('EGM-N13 canonical and legacy aliases list/export/delete the same comments without discarding unrelated text',()=>{
 const {at,store}=fixture();at.createTable({slug:'items',fields:[{name:'name',type:'text'}]});const row=at.createRecord('default','items',{name:'QA'}).row;const added=at.addComment('default','items','01','QA','new');expect(added.rowId).toBe(String(row.id));
 store.getDriver().run('UPDATE _mcp_comments SET row_id=? WHERE id=?','01',added.id);expect(at.listComments('default','items',1)).toHaveLength(1);expect(at.listComments('default','items','01')).toHaveLength(1);expect(exportBaseSnapshot({airtable:at},{baseId:'default',includeComments:true}).summary.commentCount).toBe(1);
 at.deleteRecord('default','items',1);expect(store.getDriver().get<{n:number}>('SELECT COUNT(*) n FROM _mcp_comments')!.n).toBe(0);const id=getTrash(store.getDriver()).list(root)[0].id;store.restoreFromTrash(id,root);expect(at.listComments('default','items',1)[0].body).toBe('new');
});
it('EGM-N14 refuses deletion of a field referenced by a saved query and preserves the usable view',async()=>{
 const {store,at,hub}=fixture();at.createTable({slug:'items',fields:[{name:'name',type:'text'},{name:'status',type:'text'}]});at.createRecord('default','items',{name:'QA',status:'open'});const tools=new Map<string,(args:any)=>any>();attachSavedViews({registerResource(){},registerTool(name:string,spec:any,fn:any){tools.set(name,args=>fn(spec.inputSchema.parse(args)));}} as any,store,hub,()=>root,at);
 await tools.get('saved_view_create')!({name:'Filtered',source:{table:'items'},query:{filters:[{field:'status',operator:'eq',value:'open'}]}});const id=listSavedViews(store,root)[0].id;expect(()=>at.deleteField('default','items','status')).toThrow(/referenciado/);expect((await tools.get('saved_view_open')!({id})).isError).not.toBe(true);expect(at.getRecord('default','items',1)?.status).toBe('open');
});

it('EGM-N02 upgrades old checksums that deleted the visible __archive_cursor__ value and stopped at64 rows',()=>{
 const folder=mkdtempSync(join(tmpdir(),'egm-legacy-cursor-'));cleanup.push(()=>rmSync(folder,{recursive:true,force:true}));const file=join(folder,'test.sqlite');let store=new SqliteStore(file);cleanup.push(()=>store.close());
 store.createTable('items',[{name:'id',type:'INTEGER',primaryKey:true},{name:'__archive_cursor__',type:'TEXT'},{name:'label',type:'TEXT'}]);for(let id=1;id<=130;id++)store.createRecord('items',{id,__archive_cursor__:'value_'+id,label:'row '+id});store.deleteRecords('items',{allowDeleteAll:true});
 const id=getTrash(store.getDriver()).list(root)[0].id,saved=JSON.parse(store.getDriver().get<{payload:string}>('SELECT payload FROM _mcp_trash WHERE id=?',id)!.payload);
 for(const change of saved.changes)for(const image of [change.before,change.after])if(image){const hash=createHash('sha256');const rows=store.getDriver().all<Record<string,unknown>>(`SELECT * FROM "${image.archive}" ORDER BY _rowid_ LIMIT 64`);for(const row of rows){delete row.__archive_cursor__;for(const key of [image.rowidName?'__recovery_rowid__':null,...image.columns].filter(Boolean)){const value=row[key],text=String(value);hash.update(`${typeof value}:${Buffer.byteLength(text)}:`);hash.update(text);hash.update('\0');}}delete image.digestVersion;image.digest=hash.digest('hex');}
 store.getDriver().run('UPDATE _mcp_trash SET payload=? WHERE id=?',JSON.stringify(saved),id);store.close();store=new SqliteStore(file);const restored=store.restoreFromTrash(id,root,{table:'items',rowIds:[1,65,130]});expect(restored).toMatchObject({restoredCount:3,remainingRowCount:127});store.restoreFromTrash(id,root);const rows=store.readRecords('items',{limit:200}).rows;expect(rows).toHaveLength(130);for(const row of rows)expect(row.__archive_cursor__).toBe('value_'+row.id);
});

it('EGM-N13 selective bulk restore includes legacy numeric comment aliases only for chosen rows',()=>{
 const {store,at}=fixture();at.createTable({slug:'items',fields:[{name:'name',type:'text'}]});for(let id=1;id<=2;id++){at.createRecord('default','items',{name:'item'+id});const comment=at.addComment('default','items',id,'QA','comment'+id);if(id===1)store.getDriver().run('UPDATE _mcp_comments SET row_id=? WHERE id=?','01',comment.id);}
 const trash=getTrash(store.getDriver());store.withTransaction(()=>trash.capture('record','bulk',()=>{at.deleteRecord('default','items',1);at.deleteRecord('default','items',2);},['default','items']));const id=trash.list(root)[0].id;
 expect(store.restoreFromTrash(id,root,{table:'items',rowIds:[1]})).toMatchObject({restoredCount:1,remainingRowCount:1});expect(at.listComments('default','items',1)).toMatchObject([{rowId:'1',body:'comment1'}]);expect(at.listComments('default','items',2)).toHaveLength(0);
 store.restoreFromTrash(id,root);expect(at.listComments('default','items',2)[0].body).toBe('comment2');expect(trash.list(root)).toHaveLength(0);
});
it('EGM-N11 combined rename and retarget validates the prospective renamed lookup dependencies',()=>{
 const {at}=fixture();at.createTable({slug:'a',fields:[{name:'name',type:'text'}]});at.createTable({slug:'b',fields:[{name:'different',type:'text'}]});at.createTable({slug:'children',fields:[{name:'name',type:'text'},{name:'parent',type:'link',options:{targetTable:'a'}},{name:'label',type:'lookup',options:{linkField:'parent',targetField:'name'}}]});
 const before=at.getTable('default','children');expect(()=>at.updateField('default','children','parent',{newName:'new_parent',options:{targetTable:'b'}})).toThrow(/destino inexistente/);expect(at.getTable('default','children')).toEqual(before);
});
it('EGM-N10 create/update and their events roll back when returning the hydrated postimage fails',()=>{
 const {at,store}=fixture();at.createTable({slug:'items',fields:[{name:'name',type:'text'}]});at.createRecord('default','items',{name:'Before'});const seq=store.getLatestSeq();const original=(at as any).hydrateTableRows.bind(at);
 vi.spyOn(at as any,'hydrateTableRows').mockImplementation((...args:any[])=>{if(args[4]===false)return original(...args);throw new Error('fixture hydration failed');});
 expect(()=>at.updateRecord('default','items',1,{name:'After'})).toThrow('fixture hydration failed');expect(()=>at.createRecord('default','items',{name:'Not committed'})).toThrow('fixture hydration failed');expect(store.getRecord('items',1)?.name).toBe('Before');expect(store.readRecords('items').total).toBe(1);expect(store.getLatestSeq()).toBe(seq);
});

it('EGM-N12 snapshot schedules lookup targets after their virtual formulas, including self-links',()=>{
 const {at}=fixture();at.createTable({slug:'nodes',fields:[{name:'mirror',type:'formula',options:{expression:'{id}'}}]});at.addField('default','nodes',{name:'parent',type:'link',options:{targetTable:'nodes'}});at.addField('default','nodes',{name:'parent_mirror',type:'lookup',options:{linkField:'parent',targetField:'mirror'}});at.createRecord('default','nodes',{});at.createRecord('default','nodes',{parent:1});const {snapshot}=exportBaseSnapshot({airtable:at},{baseId:'default'});
 expect(importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'clone',dryRun:true}).tablesCreated).toBe(1);expect(importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'clone'}).tablesCreated).toBe(1);expect(at.getRecord('clone','nodes',2)?.parent_mirror).toBe(1);
 const recursive=structuredClone(snapshot);recursive.tables[0].fields.find(field=>field.name==='mirror')!.options!.expression='{parent_mirror}+1';expect(importBaseSnapshot({airtable:at},{snapshot:recursive,targetBaseId:'tree'}).tablesCreated).toBe(1);expect(at.getRecord('tree','nodes',2)?.mirror).toBe(2);const broken=structuredClone(snapshot),mirror=broken.tables[0].fields.find(field=>field.name==='mirror')!;mirror.options!.expression='{cycle}';broken.tables[0].fields.push({...structuredClone(mirror),name:'cycle',options:{expression:'{mirror}'}});for(const dryRun of [true,false])expect(()=>importBaseSnapshot({airtable:at},{snapshot:broken,targetBaseId:'cycle',dryRun})).toThrow(/Ciclo/);expect(at.getBase('cycle')).toBeNull();
});
it('EGM-N11 self-retarget plus rename validates against the final self schema and rolls back',()=>{
 const {at}=fixture();at.createTable({slug:'a',fields:[{name:'name',type:'text'}]});at.createTable({slug:'b',fields:[{name:'parent',type:'text'}]});at.addField('default','a',{name:'parent',type:'link',options:{targetTable:'b'}});at.addField('default','a',{name:'value',type:'lookup',options:{linkField:'parent',targetField:'parent'}});const before=at.getTable('default','a');expect(()=>at.updateField('default','a','parent',{newName:'new_parent',options:{targetTable:'a'}})).toThrow(/destino inexistente/);expect(at.getTable('default','a')).toEqual(before);
});

it('EGM-N12 replaces default with recursive row hierarchies and rolls back a failed replacement',()=>{
 const {at,store}=fixture();at.createTable({slug:'nodes',fields:[{name:'mirror',type:'formula',options:{expression:'{id}'}}]});at.addField('default','nodes',{name:'parent',type:'link',options:{targetTable:'nodes'}});at.addField('default','nodes',{name:'parent_mirror',type:'lookup',options:{linkField:'parent',targetField:'mirror'}});at.createRecord('default','nodes',{});at.createRecord('default','nodes',{parent:1});const {snapshot}=exportBaseSnapshot({airtable:at},{baseId:'default'});snapshot.tables[0].fields.find(f=>f.name==='mirror')!.options!.expression='{parent_mirror}+1';
 for(let i=0;i<2;i++){importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'default',mode:'replace'});expect(at.getRecord('default','nodes',2)?.mirror).toBe(2);}
 expect(()=>at.deleteField('default','nodes','parent_mirror')).toThrow(/referencia/);
 const before={table:at.getTable('default','nodes'),rows:store.readRecords('nodes').rows,seq:store.getLatestSeq(),trash:getTrash(store.getDriver()).list(root)};vi.spyOn(at,'addVirtualFieldDefinitions').mockImplementation(()=>{throw Error('fixture replacement failed')});expect(()=>importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'default',mode:'replace'})).toThrow('fixture replacement failed');
 expect({table:at.getTable('default','nodes'),rows:store.readRecords('nodes').rows,seq:store.getLatestSeq(),trash:getTrash(store.getDriver()).list(root)}).toEqual(before);
});

it('EGM-N11 renames a self link while retaining both lookup references and values',()=>{
 const {at}=fixture();at.createTable({slug:'nodes',fields:[{name:'name',type:'text'}]});at.addField('default','nodes',{name:'parent',type:'link',options:{targetTable:'nodes'}});at.addField('default','nodes',{name:'grandparent',type:'lookup',options:{linkField:'parent',targetField:'parent'}});at.createRecord('default','nodes',{name:'root'});at.createRecord('default','nodes',{name:'child',parent:1});at.createRecord('default','nodes',{name:'grandchild',parent:2});
 at.updateField('default','nodes','parent',{newName:'new_parent'});expect(at.getTable('default','nodes').fields.find(f=>f.name==='grandparent')?.options).toMatchObject({linkField:'new_parent',targetField:'new_parent'});expect(at.getRecord('default','nodes',3)?.grandparent).toBe('1');
});
it('EGM-N14 replacement refuses retained consumers in dry-run and execution without changing data',async()=>{
 const {at,store,hub}=fixture();at.createTable({slug:'nodes',fields:[{name:'name',type:'text'},{name:'mirror',type:'formula',options:{expression:'{name}'}}]});at.createRecord('default','nodes',{name:'retained'});const tools=new Map<string,(args:any)=>any>();attachSavedViews({registerResource(){},registerTool(name:string,spec:any,fn:any){tools.set(name,args=>fn(spec.inputSchema.parse(args)));}} as any,store,hub,()=>root,at);await tools.get('saved_view_create')!({name:'Retained',source:{table:'nodes'},query:{filters:[{field:'mirror',operator:'eq',value:'retained'}]}});const viewId=listSavedViews(store,root)[0].id;
 const snapshot=exportBaseSnapshot({airtable:at},{baseId:'default'}).snapshot;snapshot.tables=[];snapshot.data={};const before={table:at.getTable('default','nodes'),rows:store.readRecords('nodes').rows,seq:store.getLatestSeq(),trash:getTrash(store.getDriver()).list(root)};for(const dryRun of [true,false])expect(()=>importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'default',mode:'replace',dryRun})).toThrow(/configuración|referenciado/);expect({table:at.getTable('default','nodes'),rows:store.readRecords('nodes').rows,seq:store.getLatestSeq(),trash:getTrash(store.getDriver()).list(root)}).toEqual(before);expect((await tools.get('saved_view_open')!({id:viewId})).isError).not.toBe(true);
});

it('EGM-N11 renames a recursively declared rollup without losing its own target reference',()=>{
 const {at}=fixture();at.createTable({slug:'nodes',fields:[{name:'name',type:'text'}]});at.addField('default','nodes',{name:'parent',type:'link',options:{targetTable:'nodes'}});at.addVirtualFieldDefinitions('default',[{tableSlug:'nodes',field:{name:'trail',type:'rollup',options:{linkField:'parent',targetField:'trail',aggregation:'array_unique'}}}]);at.createRecord('default','nodes',{name:'root'});at.createRecord('default','nodes',{name:'child',parent:1});at.createRecord('default','nodes',{name:'grandchild',parent:2});const before=at.getRecord('default','nodes',3)?.trail;expect(before).not.toEqual([]);at.updateField('default','nodes','trail',{newName:'lineage'});expect(at.getTable('default','nodes').fields.find(f=>f.name==='lineage')?.options.targetField).toBe('lineage');expect(at.getRecord('default','nodes',3)?.lineage).toEqual(before);const snapshot=exportBaseSnapshot({airtable:at},{baseId:'default'}).snapshot;importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'clone_rollup'});expect(at.getRecord('clone_rollup','nodes',3)?.lineage).toEqual(before);
});
it.each(['default','target'])('EGM-N14 protects implicit add_comment targets retained in another base (%s)',(targetBase)=>{
 const {at,store}=fixture();if(targetBase!=='default')at.createBase(targetBase,'Target');at.createTable({baseId:targetBase,slug:'items',fields:[{name:'name',type:'text'},{name:'amount',type:'number'}]});at.createRecord(targetBase,'items',{name:'target',amount:7});at.createBase('external','External');at.createTable({baseId:'external',slug:'items',fields:[{name:'name',type:'text'},{name:'amount',type:'number'}]});const auto=at.automations.createAutomation({baseId:'external',name:'Implicit comment',enabled:false,trigger:{table:'items',operations:['create']},actions:[{type:'add_comment',baseId:targetBase,body:'{{after.amount}}'}]});const snapshot=exportBaseSnapshot({airtable:at},{baseId:targetBase}).snapshot;const seq=store.getLatestSeq();for(const dryRun of [true,false])expect(()=>importBaseSnapshot({airtable:at},{snapshot,targetBaseId:targetBase,mode:'replace',dryRun})).toThrow(/configuración/);expect(at.getRecord(targetBase,'items',1)?.amount).toBe(7);expect(store.getLatestSeq()).toBe(seq);expect(at.automations.getAutomation(auto.id)).toEqual(auto);
});

it.each([['default','filter'],['default','changed'],['target','filter'],['target','changed']])('EGM-N14 replace preserves filtered wildcard subscriptions (%s %s)',(baseId,dependency)=>{
 const {at,store}=fixture();if(baseId!=='default')at.createBase(baseId,'Target');at.createTable({baseId,slug:'items',fields:[{name:'name',type:'text'},{name:'status',type:'text'}]});at.createRecord(baseId,'items',{name:'before',status:'open'});const sub=store.createSubscription({table:'*',operations:['update'],...(dependency==='filter'?{filters:[{column:'status',operator:'eq' as const,value:'open'}]}:{changedFields:['status']})});
 const snapshot=exportBaseSnapshot({airtable:at},{baseId}).snapshot;snapshot.tables[0].fields=snapshot.tables[0].fields.filter(f=>f.name!=='status');snapshot.data!.items=snapshot.data!.items.map(({status,...row})=>row);const before={table:at.getTable(baseId,'items'),rows:store.readRecords(baseId==='default'?'items':baseId+'__items').rows,seq:store.getLatestSeq(),trash:getTrash(store.getDriver()).list(root),subscription:store.getSubscription(sub.id)};
 for(const dryRun of [true,false])expect(()=>importBaseSnapshot({airtable:at},{snapshot,targetBaseId:baseId,mode:'replace',dryRun})).toThrow(/configuración/);expect({table:at.getTable(baseId,'items'),rows:store.readRecords(baseId==='default'?'items':baseId+'__items').rows,seq:store.getLatestSeq(),trash:getTrash(store.getDriver()).list(root),subscription:store.getSubscription(sub.id)}).toEqual(before);
});

it('EGM-N14 allows field-independent wildcard subscriptions to survive replacement',()=>{
 const {at,store}=fixture();at.createTable({slug:'items',fields:[{name:'name',type:'text'},{name:'status',type:'text'}]});at.createRecord('default','items',{name:'retained',status:'open'});const sub=store.createSubscription({table:'*',operations:['update']}),snapshot=exportBaseSnapshot({airtable:at},{baseId:'default'}).snapshot;snapshot.tables[0].fields=snapshot.tables[0].fields.filter(f=>f.name!=='status');snapshot.data!.items=snapshot.data!.items.map(({status,...row})=>row);importBaseSnapshot({airtable:at},{snapshot,targetBaseId:'default',mode:'replace'});expect(at.getRecord('default','items',1)?.name).toBe('retained');expect(at.getTable('default','items').fields.some(f=>f.name==='status')).toBe(false);expect(store.getSubscription(sub.id)).toEqual(sub);
});

it.each(['1','01'])('EGM-N13 deleting a historical comment notifies canonical and stored-alias subscribers (%s)',async(storedId)=>{
 const {at,store,hub}=fixture();at.createTable({slug:'items',fields:[{name:'name',type:'text'}]});at.createRecord('default','items',{name:'fixture'});const comment=at.addComment('default','items',1,'QA','history');store.getDriver().run('UPDATE _mcp_comments SET row_id=? WHERE id=?',storedId,comment.id);expect(at.getComment(comment.id)?.rowId).toBe('1');
 const canonical='sqlite://bases/default/tables/items/rows/1/comments',legacy='sqlite://bases/default/tables/items/rows/01/comments',canonicalNotifications:string[]=[],legacyNotifications:string[]=[];hub.attachLiveServer({isConnected:()=>true,server:{sendResourceUpdated:async({uri}:{uri:string})=>{canonicalNotifications.push(uri)}}} as any,uri=>new Set([canonical]).has(uri));hub.attachLiveServer({isConnected:()=>true,server:{sendResourceUpdated:async({uri}:{uri:string})=>{legacyNotifications.push(uri)}}} as any,uri=>new Set([legacy]).has(uri));
 expect(at.deleteComment(comment.id)).toBe(true);await Promise.resolve();expect(canonicalNotifications).toEqual([canonical]);expect(legacyNotifications).toEqual(storedId==='01'?[legacy]:[]);expect(at.listComments('default','items',1)).toEqual([]);
});
