import {afterEach,expect,it} from 'vitest';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {AirtableEngine} from '../src/airtable/airtableEngine.js';
import {EventHub} from '../src/events/eventHub.js';
import {UiStore} from '../src/ui/uiStore.js';
import {AuthStore} from '../src/auth/authStore.js';
import {getTrash} from '../src/db/trashStore.js';
import {ROOT_ADMIN_PRINCIPAL as root,buildPermissionsFromRole} from '../src/auth/authTypes.js';
const disposals:Array<()=>void>=[];
afterEach(()=>{while(disposals.length)disposals.pop()!();});
function setup(){
 const store=new SqliteStore(':memory:');const hub=new EventHub();const at=new AirtableEngine(store,hub);const ui=new UiStore(store.getDriver());const auth=new AuthStore(store.getDriver());const trash=getTrash(store.getDriver());
 at.createBase('recoveryqa','Prueba');at.createTable({baseId:'recoveryqa',slug:'items',fields:[{name:'name',type:'text'},{name:'status',type:'text'}]});
 at.createRecord('recoveryqa','items',{name:'Uno',status:'open'});
 disposals.push(()=>{at.dispose();store.close();});return {store,at,ui,auth,trash};
}
function restore(trash:ReturnType<typeof getTrash>,kind:string){const item=trash.list(root).find(i=>i.kind===kind);expect(item).toBeDefined();expect(trash.restore(item!.id,root).restored).toBe(true);expect(trash.restore(item!.id,root).restored).toBe(false);}
it('restaura registros con comentarios y relaciones entrantes, y no toca otras filas',()=>{
 const {at,trash}=setup();at.createTable({baseId:'recoveryqa',slug:'links',fields:[{name:'name',type:'text'},{name:'item',type:'link',options:{targetTable:'items'}}]});
 const link=at.createRecord('recoveryqa','links',{name:'Vínculo',item:1}).row;
 const comment=at.addComment('recoveryqa','items',1,'QA','Comentario recuperable');
 at.deleteRecord('recoveryqa','items',1);expect(at.getRecord('recoveryqa','items',1)).toBeNull();
 at.createRecord('recoveryqa','items',{name:'Dos',status:'closed'});
 restore(trash,'record');expect(at.getRecord('recoveryqa','items',1)?.name).toBe('Uno');expect(at.readRecords('recoveryqa','items').rows).toHaveLength(2);
 expect(at.getRecord('recoveryqa','links',link.id as number)?.item).toBe('1');expect(at.listComments('recoveryqa','items',1).map(c=>c.id)).toContain(comment.id);
});
it.each(['field','table','base'] as const)('restaura %s con datos, índices, vistas y páginas',kind=>{
 const {store,at,ui,trash}=setup();const view=at.createView({baseId:'recoveryqa',tableSlug:'items',name:'Abiertos',visibleFields:['name','status']});
 const page=ui.createPage({slug:'recovery-qa-page',title:'Página QA',type:'table',baseId:'recoveryqa',table:'items',accessMode:'authenticated',viewId:view.id,visibleFields:['name','status']});
 if(kind==='field')at.deleteField('recoveryqa','items','status');if(kind==='table')at.deleteTable('recoveryqa','items');if(kind==='base')at.deleteBase('recoveryqa');
 restore(trash,kind);expect(at.getRecord('recoveryqa','items',1)?.status).toBe('open');expect(at.getView(view.id)).not.toBeNull();expect(ui.getPageById(page.id)?.viewId).toBe(view.id);expect(store.describeTable('recoveryqa__items').rowCount).toBe(1);
});
it('restaura vistas y páginas vinculadas, comentarios, automatizaciones, páginas y suscripciones',()=>{
 const {store,at,ui,trash}=setup();const view=at.createView({baseId:'recoveryqa',tableSlug:'items',name:'Vista'});const page=ui.createPage({slug:'recovery-qa',title:'Página',type:'table',baseId:'recoveryqa',table:'items',viewId:view.id,accessMode:'authenticated'});
 at.deleteView(view.id);restore(trash,'view');expect(ui.getPageById(page.id)?.viewId).toBe(view.id);
 const comment=at.addComment('recoveryqa','items',1,'QA','Texto');at.deleteComment(comment.id);restore(trash,'comment');expect(at.listComments('recoveryqa','items',1)).toHaveLength(1);
 const auto=at.automations.createAutomation({baseId:'recoveryqa',name:'QA',enabled:false,trigger:{table:'items',operations:['create']},actions:[]});at.automations.deleteAutomation(auto.id);restore(trash,'automation');expect(at.automations.getAutomation(auto.id)).not.toBeNull();
 ui.deletePage(page.id);restore(trash,'page');expect(ui.getPageById(page.id)).not.toBeNull();
 const sub=store.createSubscription({table:'recoveryqa__items'});store.deleteSubscription(sub.id);restore(trash,'subscription');expect(store.getSubscription(sub.id)).not.toBeNull();
});
it('restaura usuarios deshabilitados sin reactivar credenciales revocadas',()=>{
 const {auth,trash}=setup();const created=auth.createUser({name:'recoveryqa-user',role:'read_only',password:'qa-password-123'});auth.deleteUser(created.user.id);restore(trash,'user');expect(auth.getUserByNameOrId(created.user.id)?.enabled).toBe(false);expect(auth.authenticateToken(created.token)).toBeNull();
});
it('no sobrescribe conflictos, mantiene papelera y revierte todos los cambios parciales',()=>{
 const {at,trash,store}=setup();at.deleteRecord('recoveryqa','items',1);store.createRecord('recoveryqa__items',{id:1,name:'Nuevo',status:'closed',created_at:new Date().toISOString(),updated_at:new Date().toISOString()});const item=trash.list(root)[0];expect(()=>trash.restore(item.id,root)).toThrow(/Conflicto/);expect(at.getRecord('recoveryqa','items',1)?.name).toBe('Nuevo');expect(trash.list(root)).toHaveLength(1);
});
it('una restauración de campo conserva la papelera si hubo cambios posteriores de esquema o datos',()=>{
 const {at,trash}=setup();at.deleteField('recoveryqa','items','status');at.updateRecord('recoveryqa','items',1,{name:'Editado'});expect(()=>trash.restore(trash.list(root)[0].id,root)).toThrow(/Conflicto/);expect(at.getRecord('recoveryqa','items',1)?.name).toBe('Editado');
});
it('filtra la papelera por permisos y rechaza acceso directo con un id conocido',()=>{
 const {at,trash}=setup();at.deleteRecord('recoveryqa','items',1);const id=trash.list(root)[0].id;
 const denied={id:'denied',name:'denied',role:'custom' as const,isRootAdmin:false,permissions:buildPermissionsFromRole('custom',{actions:['read','create','update'],allowedBases:['other']})};expect(trash.list(denied)).toEqual([]);expect(()=>trash.restore(id,denied)).toThrow(/autorizado/);
 const allowed={...denied,permissions:buildPermissionsFromRole('custom',{actions:['read','create','update'],allowedBases:['recoveryqa'],allowedTables:['items']})};expect(trash.list(allowed)).toHaveLength(1);expect(trash.restore(id,allowed).restored).toBe(true);
});
it('preserva BLOBs y rowids de filas duplicadas sin clave primaria, y restaura tablas SQLite',()=>{
 const {store,trash}=setup();store.createTable('binaryqa',[{name:'value',type:'BLOB'}]);store.getDriver().run('INSERT INTO binaryqa (value) VALUES (?)',new Uint8Array([0,128,255]));store.getDriver().run('INSERT INTO binaryqa (value) VALUES (?)',new Uint8Array([0,128,255]));store.deleteRecords('binaryqa',{allowDeleteAll:true});restore(trash,'record');expect(store.describeTable('binaryqa').rowCount).toBe(2);expect([...store.getDriver().get<{value:Uint8Array}>('SELECT value FROM binaryqa')!.value]).toEqual([0,128,255]);store.dropTable('binaryqa');restore(trash,'table');expect(store.describeTable('binaryqa').rowCount).toBe(2);
});
it('no crea papelera por una eliminación fallida y emite eventos al restaurar',()=>{
 const {store,trash,at}=setup();expect(()=>at.deleteField('recoveryqa','items','id')).toThrow();expect(trash.list(root)).toHaveLength(0);store.deleteRecords('recoveryqa__items',{id:1});const before=store.getLatestSeq();store.restoreFromTrash(trash.list(root)[0].id,root);expect(store.getRecentEvents().filter(e=>e.seq>before).map(e=>e.operation)).toContain('create');
});
it('rechaza recuperar comentarios cuyo registro padre fue eliminado después',()=>{
 const {at,trash}=setup();const comment=at.addComment('recoveryqa','items',1,'QA','Padre');at.deleteComment(comment.id);const tombstone=trash.list(root)[0];at.deleteRecord('recoveryqa','items',1);expect(()=>trash.restore(tombstone.id,root)).toThrow(/Conflicto/);expect(at.listComments('recoveryqa','items',1)).toHaveLength(0);expect(trash.list(root).some(item=>item.id===tombstone.id)).toBe(true);
});
it('revierte toda la restauración cuando una restricción UNIQUE entra en conflicto',()=>{
 const {store,trash}=setup();store.createTable('uniqueqa',[{name:'id',type:'INTEGER',primaryKey:true},{name:'name',type:'TEXT',unique:true}]);store.createRecord('uniqueqa',{id:1,name:'a'});store.createRecord('uniqueqa',{id:2,name:'b'});store.deleteRecords('uniqueqa',{allowDeleteAll:true});store.createRecord('uniqueqa',{id:3,name:'b'});const id=trash.list(root)[0].id;expect(()=>trash.restore(id,root)).toThrow();expect(store.readRecords('uniqueqa').rows.map(r=>r.id)).toEqual([3]);expect(trash.list(root).some(item=>item.id===id)).toBe(true);
});
it('no permite recuperar automatizaciones que actúen sobre tablas fuera del permiso del usuario',()=>{
 const {at,trash}=setup();at.createTable({baseId:'recoveryqa',slug:'secret',fields:[{name:'name',type:'text'}]});
 const auto=at.automations.createAutomation({baseId:'recoveryqa',name:'Privada',trigger:{table:'items',operations:['create']},actions:[{type:'create_record',table:'secret',data:{name:'Privado'}}]});at.automations.deleteAutomation(auto.id);
 const scoped={id:'scoped',name:'scoped',role:'custom' as const,isRootAdmin:false,permissions:buildPermissionsFromRole('custom',{actions:['read','create','update','automations'],allowedBases:['recoveryqa'],allowedTables:['items']})};
 expect(trash.list(scoped)).toEqual([]);expect(()=>trash.restore(trash.list(root)[0].id,scoped)).toThrow(/autorizado/);
});
