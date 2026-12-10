import {afterEach,expect,it} from 'vitest';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {AirtableEngine} from '../src/airtable/airtableEngine.js';
import {EventHub} from '../src/events/eventHub.js';
import {getTrash} from '../src/db/trashStore.js';
import {ROOT_ADMIN_PRINCIPAL as root,buildPermissionsFromRole} from '../src/auth/authTypes.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const cleanup:Array<()=>void>=[];afterEach(()=>{while(cleanup.length)cleanup.pop()!();});
function setup(){const store=new SqliteStore(':memory:');cleanup.push(()=>store.close());store.createTable('bulkqa',[{name:'id',type:'INTEGER',primaryKey:true},{name:'label',type:'TEXT'},{name:'body',type:'BLOB'}]);for(let i=1;i<=5;i++)store.createRecord('bulkqa',{id:i,label:`México🙂 ${i}`,body:new Uint8Array([0,255,i])});const original=store.readRecords('bulkqa').rows;store.deleteRecords('bulkqa',{allowDeleteAll:true});const trash=getTrash(store.getDriver()),id=trash.list(root)[0].id;return {store,trash,id,original};}
it('recupera solo los IDs elegidos, conservando los otros en la misma entrada',()=>{
 const {store,trash,id,original}=setup();expect(trash.listRecords(id,root,{table:'bulkqa',limit:2}).total).toBe(5);
 const result=store.restoreFromTrash(id,root,{table:'bulkqa',rowIds:[2,4]});expect(result).toMatchObject({restored:true,restoredCount:2,remainingRowCount:3,partial:true});expect(store.readRecords('bulkqa').rows).toEqual(original.filter(row=>[2,4].includes(row.id as number)));
 expect(trash.list(root)[0].id).toBe(id);expect(trash.listRecords(id,root,{table:'bulkqa'}).rows.map(row=>row!.id)).toEqual([1,3,5]);
 store.restoreFromTrash(id,root);expect(store.readRecords('bulkqa').rows).toEqual(original);expect(trash.list(root)).toHaveLength(0);
});
it('permite selecciones sucesivas y elimina la entrada al consumir el último registro',()=>{
 const {store,trash,id}=setup();store.restoreFromTrash(id,root,{table:'bulkqa',rowIds:[2]});store.restoreFromTrash(id,root,{table:'bulkqa',rowIds:[4,5]});const result=store.restoreFromTrash(id,root,{table:'bulkqa',rowIds:[1,3]});expect(result).toMatchObject({restoredCount:2,remainingRowCount:0,partial:false});expect(trash.list(root)).toHaveLength(0);expect(store.readRecords('bulkqa').rows).toHaveLength(5);
});
it('un conflicto seleccionado revierte toda la selección y conserva el respaldo original',()=>{
 const {store,trash,id}=setup();store.createRecord('bulkqa',{id:2,label:'nuevo'});const payload=store.getDriver().get<{payload:string}>('SELECT payload FROM _mcp_trash WHERE id=?',id)!.payload;
 expect(()=>store.restoreFromTrash(id,root,{table:'bulkqa',rowIds:[2,4]})).toThrow(/Conflicto/);expect(store.readRecords('bulkqa').rows.map(r=>r.id)).toEqual([2]);expect(store.getDriver().get<{payload:string}>('SELECT payload FROM _mcp_trash WHERE id=?',id)!.payload).toBe(payload);
 expect(store.restoreFromTrash(id,root,{table:'bulkqa',rowIds:[4]})).toMatchObject({restoredCount:1,remainingRowCount:4});expect(store.readRecords('bulkqa').rows.find(r=>r.id===2)!.label).toBe('nuevo');expect(trash.listRecords(id,root,{table:'bulkqa'}).rows.map(r=>r!.id)).toContain(2);
});
it('rechaza IDs ajenos, entradas de esquema, columnas inválidas e intentos sin permisos',()=>{
 const {store,trash,id}=setup();expect(()=>store.restoreFromTrash(id,root,{table:'bulkqa',rowIds:[2,999]})).toThrow(/identificadores/);expect(trash.listRecords(id,root,{table:'bulkqa'}).total).toBe(5);
 expect(()=>trash.listRecords(id,root,{table:'bulkqa',idColumn:'id); DROP TABLE bulkqa;--'})).toThrow(/columna/);
 const denied={id:'reader',name:'reader',role:'read_only' as const,isRootAdmin:false,permissions:buildPermissionsFromRole('read_only')};expect(()=>trash.listRecords(id,denied,{table:'bulkqa'})).toThrow(/autorizado/);expect(()=>store.restoreFromTrash(id,denied,{table:'bulkqa',rowIds:[2]})).toThrow(/autorizado/);
 store.createTable('schemaqa',[{name:'id',type:'INTEGER',primaryKey:true}]);store.dropTable('schemaqa');const schema=trash.list(root).find(i=>i.kind==='table')!;expect(()=>store.restoreFromTrash(schema.id,root,{table:'schemaqa',rowIds:[1]})).toThrow(/esquema/);
});
it('funciona con rowid y claves de texto, y no duplica registros en un reintento',()=>{
 const {store,trash,id}=setup();store.restoreFromTrash(id,root,{table:'bulkqa',rowIds:[2]});expect(()=>store.restoreFromTrash(id,root,{table:'bulkqa',rowIds:[2]})).toThrow(/identificadores/);expect(store.readRecords('bulkqa').rows).toHaveLength(1);
 store.createTable('textqa',[{name:'key',type:'TEXT',primaryKey:true},{name:'value',type:'TEXT'}]);for(const key of ['uno','dos','tres'])store.createRecord('textqa',{key,value:key});store.deleteRecords('textqa',{allowDeleteAll:true});const entry=trash.list(root).find(i=>i.label.includes('textqa'))!;expect(trash.listRecords(entry.id,root,{table:'textqa'}).idColumn).toBe('key');store.restoreFromTrash(entry.id,root,{table:'textqa',rowIds:['dos']});expect(store.readRecords('textqa').rows.map(row=>row.key)).toEqual(['dos']);
 store.createTable('rowqa',[{name:'value',type:'TEXT'}]);for(const value of ['a','b','c'])store.createRecord('rowqa',{value});store.deleteRecords('rowqa',{allowDeleteAll:true});const rowEntry=trash.list(root).find(i=>i.label.includes('rowqa'))!;expect(trash.listRecords(rowEntry.id,root,{table:'rowqa'}).idColumn).toBe('rowid');store.restoreFromTrash(rowEntry.id,root,{table:'rowqa',idColumn:'rowid',rowIds:[2]});expect(store.readRecords('rowqa').rows.map(row=>row.value)).toEqual(['b']);
});
it('conserva la selección pendiente y sus checksums después de reabrir SQLite',()=>{
 const dir=mkdtempSync(join(tmpdir(),'partial-trash-'));const path=join(dir,'data.sqlite');let store=new SqliteStore(path);
 try{store.createTable('items',[{name:'id',type:'INTEGER',primaryKey:true}]);for(let id=1;id<=3;id++)store.createRecord('items',{id});store.deleteRecords('items',{allowDeleteAll:true});const id=getTrash(store.getDriver()).list(root)[0].id;store.restoreFromTrash(id,root,{table:'items',rowIds:[2]});store.close();store=new SqliteStore(path);expect(getTrash(store.getDriver()).listRecords(id,root,{table:'items'}).rows.map(row=>row!.id)).toEqual([1,3]);store.restoreFromTrash(id,root,{table:'items',rowIds:[3]});expect(store.readRecords('items').rows.map(row=>row.id)).toEqual([2,3]);}finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
it('separa comentarios y enlaces compartidos sin reponer enlaces a registros pendientes',()=>{
 const store=new SqliteStore(':memory:'),at=new AirtableEngine(store,new EventHub());cleanup.push(()=>{at.dispose();store.close();});
 at.createTable({slug:'items',fields:[{name:'name',type:'text'}]});at.createTable({slug:'refs',fields:[{name:'name',type:'text'},{name:'single',type:'link',options:{targetTable:'items'}},{name:'multiple',type:'link',options:{targetTable:'items',multiple:true}}]});
 for(let id=1;id<=3;id++){at.createRecord('default','items',{name:`item${id}`});at.addComment('default','items',id,'QA',`comment${id}`);}at.createRecord('default','refs',{name:'shared',single:2,multiple:[1,2,3]});
 const trash=getTrash(store.getDriver());store.withTransaction(()=>trash.capture('record','bulk items',()=>{for(let id=1;id<=3;id++)at.deleteRecord('default','items',id);},['default','items']));const id=trash.list(root)[0].id;expect(trash.list(root)).toHaveLength(1);
 store.restoreFromTrash(id,root,{table:'items',rowIds:[2]});expect(at.readRecords('default','items').rows.map(r=>r.id)).toEqual([2]);expect(at.getRecord('default','refs',1)).toMatchObject({single:'2',multiple:['2']});expect(at.listComments('default','items',2).map(c=>c.body)).toEqual(['comment2']);expect(at.listComments('default','items',1)).toEqual([]);
 store.restoreFromTrash(id,root,{table:'items',rowIds:[3]});expect(at.getRecord('default','refs',1)?.multiple).toEqual(['2','3']);store.restoreFromTrash(id,root);expect(at.getRecord('default','refs',1)?.multiple).toEqual(['1','2','3']);expect(at.listComments('default','items',1).map(c=>c.body)).toEqual(['comment1']);
});
it('separa enlaces autorreferenciales dentro de la misma tabla',()=>{
 const store=new SqliteStore(':memory:'),at=new AirtableEngine(store,new EventHub());cleanup.push(()=>{at.dispose();store.close();});at.createTable({slug:'selfqa',fields:[{name:'name',type:'text'}]});at.addField('default','selfqa',{name:'parents',type:'link',options:{targetTable:'selfqa',multiple:true}});for(let i=0;i<3;i++)at.createRecord('default','selfqa',{name:`n${i}`});at.updateRecord('default','selfqa',3,{parents:[1,2]});const trash=getTrash(store.getDriver());store.withTransaction(()=>trash.capture('record','self bulk',()=>{at.deleteRecord('default','selfqa',1);at.deleteRecord('default','selfqa',2);},['default','selfqa']));const id=trash.list(root)[0].id;store.restoreFromTrash(id,root,{table:'selfqa',rowIds:[2]});expect(at.getRecord('default','selfqa',3)?.parents).toEqual(['2']);expect(trash.listRecords(id,root,{table:'selfqa'}).rows.map(row=>row!.id)).toEqual([1]);store.restoreFromTrash(id,root);expect(at.getRecord('default','selfqa',3)?.parents).toEqual(['1','2']);
});
it('rechaza cascadas de SQL que no pueda atribuir y no cambia datos ni papelera',()=>{
 const {store,trash}=setup();store.restoreFromTrash(trash.list(root)[0].id,root);store.getDriver().exec('CREATE TABLE extraqa(id INTEGER PRIMARY KEY,value TEXT); INSERT INTO extraqa VALUES (1,\'x\'); CREATE TRIGGER extraqa_delete AFTER DELETE ON bulkqa BEGIN DELETE FROM extraqa; END');store.deleteRecords('bulkqa',{allowDeleteAll:true});const id=trash.list(root)[0].id;expect(()=>store.restoreFromTrash(id,root,{table:'bulkqa',rowIds:[2]})).toThrow(/cascada/);expect(store.readRecords('bulkqa').rows).toHaveLength(0);expect(trash.listRecords(id,root,{table:'bulkqa'}).total).toBe(5);
});
