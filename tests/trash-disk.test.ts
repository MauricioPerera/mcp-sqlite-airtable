import {afterEach,expect,it} from 'vitest';
import {SqliteStore} from '../src/db/sqliteStore.js';
import {getTrash,type TrashAlert} from '../src/db/trashStore.js';
import {ROOT_ADMIN_PRINCIPAL as root} from '../src/auth/authTypes.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const stores:SqliteStore[]=[];afterEach(()=>{while(stores.length)stores.pop()!.close();});
const setup=()=>{const s=new SqliteStore(':memory:');stores.push(s);s.createTable('diskqa',[{name:'id',type:'INTEGER',primaryKey:true},{name:'value',type:'TEXT'}]);s.createRecord('diskqa',{id:1,value:'conservar'});return s;};
it('un fallo real del respaldo revierte la operación y emite alerta después del rollback',async()=>{
 const s=setup(),d=s.getDriver(),exec=d.exec.bind(d),alerts:TrashAlert[]=[];getTrash(d).setReporter(a=>alerts.push(a));
 d.exec=sql=>{if(sql.startsWith('CREATE TABLE "_mcp_trash_data_'))throw new Error('SQLITE_FULL: injected backup failure');exec(sql);};
 expect(()=>s.dropTable('diskqa')).toThrow(/SQLITE_FULL/);d.exec=exec;await Promise.resolve();expect(s.readRecords('diskqa').rows[0].value).toBe('conservar');expect(getTrash(d).list(root)).toHaveLength(0);expect(alerts.map(a=>a.code)).toContain('disk_pressure');
});
it('espacio insuficiente bloquea antes de modificar y produce un evento persistido',async()=>{
 const s=setup();s.getDriver().storageStats=()=>({availableBytes:1});expect(()=>s.dropTable('diskqa')).toThrow(/Espacio/);await Promise.resolve();expect(s.readRecords('diskqa').rows).toHaveLength(1);expect(s.readRecords('agentbase_alerts').rows[0].code).toBe('disk_pressure');
});
it('el listado de papelera no carga filas archivadas y no copia tablas ajenas',()=>{
 const s=setup();s.createTable('untouched',[{name:'id',type:'INTEGER',primaryKey:true}]);s.dropTable('diskqa');const item=getTrash(s.getDriver()).list(root)[0];const saved=JSON.parse(s.getDriver().get<{payload:string}>('SELECT payload FROM _mcp_trash WHERE id=?',item.id)!.payload);expect(saved.changes.map((c:{table:string})=>c.table)).toEqual(['diskqa']);expect(saved.changes[0].before.rows).toBeUndefined();expect(saved.changes[0].before.count).toBe(1);
});
it('los agentes no pueden falsificar, modificar o eliminar las alertas del monitor',()=>{
 const s=setup();expect(()=>s.createRecord('agentbase_alerts',{code:'fake'})).toThrow(/solo lectura/);expect(()=>s.dropTable('agentbase_alerts')).toThrow(/solo lectura/);expect(()=>s.deleteRecords('agentbase_alerts',{allowDeleteAll:true})).toThrow(/solo lectura/);
});
it('migra papelera v1 conservando datos binarios y los identificadores de recuperación',()=>{
 const dir=mkdtempSync(join(tmpdir(),'trash-legacy-')),path=join(dir,'db.sqlite');let s=new SqliteStore(path);
 try{
   s.createTable('legacyqa',[{name:'id',type:'INTEGER',primaryKey:true},{name:'body',type:'BLOB'}]);
   const info=s.getDriver().get<{sql:string}>("SELECT sql FROM sqlite_master WHERE name='legacyqa'")!;
   const image={sql:info.sql,indexes:[],columns:['id','body'],keys:['id']};
   const old={id:'legacy-saved-id',kind:'record',label:'legacy',deletedAt:'2026-12-08T00:00:00Z',actor:'root',scopes:[{physicalTable:'legacyqa'}],changes:[{table:'legacyqa',before:{...image,rows:[{id:1,body:{$bytes:[0,255,128]}}]},after:{...image,rows:[]}}]};
   s.getDriver().run('INSERT INTO _mcp_trash VALUES (?,?,?)',old.id,JSON.stringify(old),old.deletedAt);s.close();s=new SqliteStore(path);
   expect(getTrash(s.getDriver()).list(root)[0].id).toBe(old.id);expect(s.restoreFromTrash(old.id,root).restored).toBe(true);expect([...s.getDriver().get<{body:Uint8Array}>('SELECT body FROM legacyqa')!.body]).toEqual([0,255,128]);
 }finally{s.close();rmSync(dir,{recursive:true,force:true});}
});
it('restaura índices y la secuencia AUTOINCREMENT sin reutilizar IDs eliminados',()=>{
 const s=setup();s.createTable('sequenceqa',[{name:'id',type:'INTEGER',primaryKey:true,autoIncrement:true},{name:'value',type:'TEXT'}]);s.createRecord('sequenceqa',{id:1,value:'a'});s.createRecord('sequenceqa',{id:10,value:'b'});s.deleteRecords('sequenceqa',{id:10});s.dropTable('sequenceqa');const item=getTrash(s.getDriver()).list(root).find(i=>i.kind==='table')!;s.restoreFromTrash(item.id,root);expect(s.createRecord('sequenceqa',{value:'c'}).row.id).toBe(11);
});
it('la restauración no vuelve a ejecutar triggers SQL ni duplica sus efectos',()=>{
 const s=setup();s.getDriver().exec('CREATE TABLE auditqa(id INTEGER PRIMARY KEY,value TEXT); CREATE TRIGGER auditqa_insert AFTER INSERT ON diskqa BEGIN INSERT INTO auditqa(value) VALUES (NEW.value); END');s.deleteRecords('diskqa',{id:1});const item=getTrash(s.getDriver()).list(root)[0];s.restoreFromTrash(item.id,root);expect(s.getDriver().all('SELECT * FROM auditqa')).toEqual([]);expect(s.getDriver().get("SELECT name FROM sqlite_master WHERE type='trigger'")).toBeDefined();
});
it('detecta alteraciones del archivo y conserva la papelera sin restaurar datos corruptos',async()=>{
 const s=setup();s.dropTable('diskqa');const item=getTrash(s.getDriver()).list(root)[0];const saved=JSON.parse(s.getDriver().get<{payload:string}>('SELECT payload FROM _mcp_trash WHERE id=?',item.id)!.payload);s.getDriver().run(`UPDATE "${saved.changes[0].before.archive}" SET value=?`,'alterado');expect(()=>s.restoreFromTrash(item.id,root)).toThrow(/SHA-256/);expect(getTrash(s.getDriver()).list(root)).toHaveLength(1);await Promise.resolve();expect(s.readRecords('agentbase_alerts').rows.some(row=>row.code==='backup_verification_failed')).toBe(true);
});
