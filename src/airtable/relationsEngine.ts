import {randomUUID} from 'node:crypto';
import * as z from 'zod/v4';
import type {SqliteStoreCore} from '../db/sqliteStoreCore.js';
import type {SqlDriver} from '../db/sqlDriver.js';
import type {DbEventRecord} from '../types.js';
import {AuthStore} from '../auth/authStore.js';
import {assertPermission,ROOT_ADMIN_PRINCIPAL,type AuthPrincipal} from '../auth/authTypes.js';
import {getActivePrincipal,runWithPrincipal} from '../auth/authContext.js';
import {hydrateRecords,isVirtualField,hydratedFieldInput} from './fieldEngine.js';
import type {AirtableEngine} from './airtableEngine.js';
import type {AirtableTable,AirtableFieldDefinition} from './types.js';

const identifier=z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
export const RelationEndpointSchema=z.object({baseId:identifier.default('default'),table:identifier}).strict();
export const RelationInputSchema=z.object({
  name:z.string().min(1).max(120),source:RelationEndpointSchema,target:RelationEndpointSchema,
  linkField:identifier,mappings:z.array(z.object({sourceField:identifier,targetField:identifier}).strict()).min(1).max(50),
  onDelete:z.enum(['restrict','clear']).default('restrict'),enabled:z.boolean().default(true),
}).strict();
export type RelationInput=z.infer<typeof RelationInputSchema>;
export type Relation=RelationInput&{id:string;ownerId:string;archived:boolean;createdAt:string;updatedAt:string};
type RawRelation=Record<string,unknown>&{id:string;name:string;source_base:string;source_table:string;target_base:string;target_table:string;link_field:string;mapping_json:string;on_delete:'restrict'|'clear';enabled:number;owner_id:string;archived_at:string|null;created_at:string;updated_at:string};
type Context={depth:number;written:number;applying:Set<string>;tables:Map<string,AirtableTable>};
const MAX_WRITES=5000;
const tableKey=(e:{baseId:string;table:string})=>`${e.baseId}.${e.table}`;
const equal=(a:unknown,b:unknown)=>JSON.stringify(a??null)===JSON.stringify(b??null);

/** Synchronous propagation participates in the source mutation's SQLite transaction. */
export class RelationsEngine {
  private readonly db:SqlDriver;
  private readonly auth:AuthStore;
  private readonly unsubscribe:()=>void;
  private context:Context|undefined;
  constructor(private readonly store:SqliteStoreCore,private readonly engine:AirtableEngine){
    this.db=store.getDriver();this.auth=new AuthStore(this.db);
    this.db.exec(`CREATE TABLE IF NOT EXISTS _mcp_relations (
      id TEXT PRIMARY KEY,name TEXT NOT NULL,source_base TEXT NOT NULL,source_table TEXT NOT NULL,
      target_base TEXT NOT NULL,target_table TEXT NOT NULL,link_field TEXT NOT NULL,mapping_json TEXT NOT NULL,
      on_delete TEXT NOT NULL,enabled INTEGER NOT NULL,owner_id TEXT NOT NULL,archived_at TEXT,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS _idx_relations_source ON _mcp_relations(source_base,source_table);
      CREATE INDEX IF NOT EXISTS _idx_relations_target ON _mcp_relations(target_base,target_table);
      CREATE TABLE IF NOT EXISTS _mcp_relation_runs(id TEXT PRIMARY KEY,relation_id TEXT NOT NULL,event_id TEXT,target_rows INTEGER NOT NULL,executed_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS _idx_relation_runs ON _mcp_relation_runs(relation_id,executed_at);`);
    const unwrite=store.addEventWriter(event=>this.onEvent(event));
    const undrop=store.addDropTableGuard(physical=>{const table=this.db.get<{base_id:string;slug:string}>('SELECT base_id,slug FROM _mcp_tables WHERE physical_table=?',physical);if(table){this.guardSchema(table.base_id,table.slug);for(const field of this.db.all<{options_json:string}>("SELECT options_json FROM _mcp_fields WHERE type='link' AND base_id!=?",table.base_id)){const opts=JSON.parse(field.options_json);if(opts.targetBaseId===table.base_id&&opts.targetTable===table.slug)throw new Error('La tabla tiene enlaces entrantes desde otra base.');}}});
    const unrestore=store.addRestoreValidator((tables,rows)=>this.validateRestoration(tables,rows));
    this.unsubscribe=()=>{unwrite();undrop();unrestore();};
  }
  dispose(){this.unsubscribe();}
  private parse(r:RawRelation):Relation{return{id:r.id,name:r.name,source:{baseId:r.source_base,table:r.source_table},target:{baseId:r.target_base,table:r.target_table},linkField:r.link_field,mappings:JSON.parse(r.mapping_json),onDelete:r.on_delete,enabled:Boolean(r.enabled),ownerId:r.owner_id,archived:Boolean(r.archived_at),createdAt:r.created_at,updatedAt:r.updated_at};}
  private all(includeArchived=false){return this.db.all<RawRelation>('SELECT * FROM _mcp_relations'+(includeArchived?'':' WHERE archived_at IS NULL')+' ORDER BY created_at,id').map(r=>this.parse(r));}
  private get(id:string){const raw=this.db.get<RawRelation>('SELECT * FROM _mcp_relations WHERE id=?',id);if(!raw)throw new Error('Relación inexistente.');return this.parse(raw);}
  private access(p:AuthPrincipal,r:RelationInput){
    for(const endpoint of [r.source,r.target]){assertPermission(p,'admin',endpoint);assertPermission(p,'read',endpoint);}
    assertPermission(p,'update',r.target);
  }
  private owner(r:Relation){const p=r.ownerId==='root'?ROOT_ADMIN_PRINCIPAL:this.auth.getPrincipalById(r.ownerId);if(!p)throw new Error(`La relación ${r.id} tiene su propietario inactivo; se revierte la operación.`);try{this.access(p,r);}catch{throw new Error(`La relación ${r.id} tiene permisos revocados; se revierte la operación.`);}return p;}
  private table(e:{baseId:string;table:string}){const key=tableKey(e);let t=this.context?.tables.get(key);if(!t){t=this.engine.getTable(e.baseId,e.table);this.context?.tables.set(key,t);}return t;}
  private validate(r:RelationInput,excludeId?:string){
    const source=this.table(r.source),target=this.table(r.target);
    if(source.physicalTable===target.physicalTable)throw new Error('Una regla de copia no puede apuntar a su propia tabla.');
    const link=target.fields.find(f=>f.name===r.linkField);
    if(!link||link.type!=='link'||link.options.multiple||link.options.targetTable!==r.source.table||(link.options.targetBaseId??r.target.baseId)!==r.source.baseId)throw new Error('linkField debe ser un enlace simple desde la tabla destino hacia la tabla origen.');
    if(r.onDelete==='clear'&&(link.required||link.options.onDelete==='restrict'))throw new Error('Para clear, el enlace debe ser opcional y permitir onDelete:clear.');
    const seen=new Set<string>();
    for(const mapping of r.mappings){
      const from=source.fields.find(f=>f.name===mapping.sourceField),to=target.fields.find(f=>f.name===mapping.targetField);
      if(!from||!to||isVirtualField(from.type)||isVirtualField(to.type)||from.type==='link'||to.type==='link'||to.name===r.linkField)throw new Error('Los mapeos requieren campos físicos existentes; no admiten enlaces ni campos calculados.');
      if(from.type!==to.type)throw new Error('Cada par de campos debe tener el mismo tipo.');
      if(to.required)throw new Error('Los campos destino administrados deben ser opcionales para poder inicializar y desvincular registros.');
      if(seen.has(to.name))throw new Error('Un campo destino no puede aparecer dos veces.');seen.add(to.name);
    }
    for(const other of this.all())if(other.id!==excludeId&&tableKey(other.target)===tableKey(r.target)&&other.mappings.some(m=>seen.has(m.targetField)))throw new Error('Otro vínculo ya administra alguno de los campos destino.');
    if(r.enabled){
      const graph=new Map<string,string[]>();
      for(const edge of [...this.all().filter(x=>x.enabled&&x.id!==excludeId),r])graph.set(tableKey(edge.source),[...(graph.get(tableKey(edge.source))??[]),tableKey(edge.target)]);
      const visiting=new Set<string>(),done=new Set<string>();
      const visit=(key:string)=>{if(visiting.has(key))throw new Error('La regla produciría un ciclo de propagación entre tablas.');if(done.has(key))return;visiting.add(key);for(const next of graph.get(key)??[])visit(next);visiting.delete(key);done.add(key);};
      for(const key of graph.keys())visit(key);
    }
  }
  list(p:AuthPrincipal,includeArchived=false){return this.all(includeArchived).filter(r=>{try{this.access(p,r);return true;}catch{return false;}});}
  create(p:AuthPrincipal,input:RelationInput){return this.store.withTransaction(()=>{const r=RelationInputSchema.parse(input);this.access(p,r);this.validate(r);const id='rel_'+randomUUID().replaceAll('-',''),now=new Date().toISOString();this.db.run('INSERT INTO _mcp_relations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',id,r.name,r.source.baseId,r.source.table,r.target.baseId,r.target.table,r.linkField,JSON.stringify(r.mappings),r.onDelete,r.enabled?1:0,p.id,null,now,now);return this.get(id);});}
  configure(p:AuthPrincipal,id:string,enabled:boolean){return this.store.withTransaction(()=>{const r=this.get(id);this.access(p,r);if(r.archived)throw new Error('Primero restaura la relación archivada.');this.validate({...r,enabled},id);if(enabled)this.owner(r);this.db.run('UPDATE _mcp_relations SET enabled=?,updated_at=? WHERE id=?',enabled?1:0,new Date().toISOString(),id);return this.get(id);});}
  archive(p:AuthPrincipal,id:string){const r=this.get(id);this.access(p,r);const now=new Date().toISOString();this.db.run('UPDATE _mcp_relations SET enabled=0,archived_at=?,updated_at=? WHERE id=?',now,now,id);return{archived:true,recoverable:true,id,restore:'at_relations_restore'};}
  restore(p:AuthPrincipal,id:string){const r=this.get(id);this.access(p,r);this.validate({...r,enabled:false},id);this.db.run('UPDATE _mcp_relations SET enabled=0,archived_at=NULL,updated_at=? WHERE id=?',new Date().toISOString(),id);return this.get(id);}
  runs(p:AuthPrincipal,id:string,limit=50){this.access(p,this.get(id));return this.db.all('SELECT id,event_id,target_rows,executed_at FROM _mcp_relation_runs WHERE relation_id=? ORDER BY executed_at DESC,id DESC LIMIT ?',id,Math.min(limit,100));}
  guardSchema(baseId:string,table?:string,field?:string){for(const r of this.all()){
    const source=r.source.baseId===baseId&&(!table||r.source.table===table),target=r.target.baseId===baseId&&(!table||r.target.table===table);
    if((source&&(!field||r.mappings.some(m=>m.sourceField===field)))||(target&&(!field||r.linkField===field||r.mappings.some(m=>m.targetField===field))))throw new Error(`Archiva primero la relación ${r.id} antes de cambiar su estructura.`);
  }}
  private canonicalId(value:unknown):string {const text=String(value),n=Number(text);return Number.isSafeInteger(n)?String(n):text;}
  private ids(value:unknown,multiple:boolean):string[]{if(value===null||value===undefined||value==='')return[];if(!multiple)return[this.canonicalId(value)];const parsed=typeof value==='string'?JSON.parse(value):value;if(!Array.isArray(parsed))throw new Error('El enlace múltiple debe contener una lista de IDs.');return parsed.map(value=>this.canonicalId(value));}
  private referencing(table:AirtableTable,field:AirtableFieldDefinition,id:string){
    const col='"'+field.name+'"';
    const predicate=field.options.multiple?`EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(${col}) THEN ${col} ELSE '[]' END) WHERE trim(CAST(value AS TEXT))<>'' AND CAST(value AS NUMERIC)=CAST(? AS NUMERIC)) OR (NOT json_valid(${col}) AND trim(${col})<>'' AND CAST(${col} AS NUMERIC)=CAST(? AS NUMERIC))`:`trim(${col})<>'' AND CAST(${col} AS NUMERIC)=CAST(? AS NUMERIC)`;
    const rows=this.db.all(`SELECT * FROM "${table.physicalTable}" WHERE (${predicate}) LIMIT ${MAX_WRITES+1}`,...(field.options.multiple?[id,id]:[id]));
    if(rows.length>MAX_WRITES)throw new Error('La propagación supera 5000 destinos; divide la operación antes de continuar.');return rows;
  }
  private countWrite(){if(!this.context||++this.context.written>MAX_WRITES)throw new Error('La propagación supera 5000 cambios; se revierte la operación completa.');}
  private apply(r:Relation,row:Record<string,unknown>,clear=false){
    const owner=this.owner(r),sourceTable=this.table(r.source),target=this.table(r.target);
    const sourceId=row[r.linkField];const raw=!clear&&sourceId!==null&&sourceId!==undefined?this.store.getRecord(sourceTable.physicalTable,String(sourceId),'id'):null;
    if(!clear&&sourceId!==null&&sourceId!==undefined&&!raw)throw new Error('La relación apunta a un registro inexistente.');
    const hydrated=raw?hydrateRecords([raw],sourceTable.fields.filter(f=>!isVirtualField(f.type)))[0]:null;
    const data:Record<string,unknown>=Object.create(null);
    for(const m of r.mappings){const value=hydrated?.[m.sourceField]??null;const current=hydrateRecords([row],target.fields.filter(f=>f.name===m.targetField))[0][m.targetField];if(!equal(current,value))data[m.targetField]=hydratedFieldInput(target.fields.find(f=>f.name===m.targetField)!.type,value);}
    if(clear&&row[r.linkField]!==null)data[r.linkField]=null;
    if(!Object.keys(data).length)return 0;
    this.countWrite();const flag=r.id+'/'+String(row.id);this.context!.applying.add(flag);
    try{runWithPrincipal(owner,()=>this.engine.updateRecord(r.target.baseId,r.target.table,String(row.id),data));}
    catch{throw new Error(`No se pudo actualizar la relación ${r.id}. Se revierte el cambio original; revisa valores, permisos y restricciones del destino.`);}
    finally{this.context!.applying.delete(flag);}return 1;
  }
  private log(r:Relation,eventId:string|null,count:number){this.db.run('INSERT INTO _mcp_relation_runs VALUES(?,?,?,?,?)','rr_'+randomUUID(),r.id,eventId,count,new Date().toISOString());this.db.run('DELETE FROM _mcp_relation_runs WHERE relation_id=? AND id NOT IN (SELECT id FROM _mcp_relation_runs WHERE relation_id=? ORDER BY executed_at DESC,id DESC LIMIT 1000)',r.id,r.id);}
  reconcile(p:AuthPrincipal,id:string){const r=this.get(id);this.access(p,r);if(!r.enabled||r.archived)throw new Error('La relación debe estar activa.');this.validate(r,id);this.owner(r);return this.store.withTransaction(()=>this.inContext(()=>{
    const table=this.table(r.target),rows=this.db.all(`SELECT * FROM "${table.physicalTable}" LIMIT ${MAX_WRITES+1}`);if(rows.length>MAX_WRITES)throw new Error('La reconciliación supera 5000 registros; utiliza una relación o tabla de menor alcance.');let changed=0;for(const row of rows)changed+=this.apply(r,row);this.log(r,null,changed);return{relationId:id,examined:rows.length,updated:changed,atomic:true};
  }));}
  private inContext<T>(fn:()=>T):T{const root=!this.context;if(root)this.context={depth:0,written:0,applying:new Set(),tables:new Map()};if(++this.context!.depth>32){if(root)this.context=undefined;throw new Error('Se superó la profundidad segura de relaciones.');}try{return fn();}finally{if(this.context)this.context.depth--;if(root)this.context=undefined;}}
  private validateRestoration(tables:string[],rows:(table:string)=>Iterable<Record<string,unknown>>){
    this.inContext(()=>{
      const rules=this.all().filter(r=>r.enabled);
      for(const physical of tables){
        const meta=this.db.get<{base_id:string;slug:string}>('SELECT base_id,slug FROM _mcp_tables WHERE physical_table=?',physical);
        if(!meta)continue;
        const endpoint={baseId:meta.base_id,table:meta.slug},table=this.table(endpoint);
        for(const row of rows(physical)){
          for(const field of table.fields.filter(f=>f.type==='link'&&f.options.targetTable)){
            const target=this.table({baseId:field.options.targetBaseId??meta.base_id,table:field.options.targetTable!});
            for(const id of this.ids(row[field.name],Boolean(field.options.multiple))) if(!this.store.getRecord(target.physicalTable,id,'id'))throw new Error('Conflicto de restauración: falta un registro enlazado. La papelera se conserva.');
          }
          for(const r of rules.filter(r=>tableKey(r.target)===tableKey(endpoint)))this.apply(r,row);
          for(const r of rules.filter(r=>tableKey(r.source)===tableKey(endpoint))){
            const target=this.table(r.target),field=target.fields.find(f=>f.name===r.linkField)!;
            for(const linked of this.referencing(target,field,String(row.id)))this.apply(r,linked);
          }
        }
      }
    });
  }
  private onEvent(event:DbEventRecord){
    if(this.store.isRestoringRecords)return;
    const meta=this.db.get<{base_id:string;slug:string}>('SELECT base_id,slug FROM _mcp_tables WHERE physical_table=?',event.table);if(!meta)return;
    this.inContext(()=>{
      if(event.operation==='update'&&event.before&&(!event.after||String(event.before.id)!==String(event.after.id)||!this.store.getRecord(event.table,event.rowId,'id')))throw new Error('Los IDs de registros de Airtable son inmutables.');
      const endpoint={baseId:meta.base_id,table:meta.slug},table=this.table(endpoint),rules=this.all().filter(r=>r.enabled);
      if(event.after)for(const field of table.fields.filter(f=>f.type==='link'&&f.options.targetTable)){
        if(event.operation==='update'&&!event.changedFields.includes(field.name))continue;
        const target={baseId:field.options.targetBaseId??meta.base_id,table:field.options.targetTable!};const rawValue=event.after[field.name];const parsed=field.options.multiple?(typeof rawValue==='string'?JSON.parse(rawValue):rawValue):[rawValue];const ids=(Array.isArray(parsed)?parsed:[]).filter(id=>id!==null&&id!==undefined&&id!=='').map(String);
        if(ids.length){assertPermission(getActivePrincipal(),'read',target);const targetTable=this.table(target);for(const id of ids)if(!this.store.getRecord(targetTable.physicalTable,id,'id'))throw new Error('Referencia inválida: el registro enlazado no existe.');}
      }
      for(const r of rules.filter(r=>tableKey(r.target)===tableKey(endpoint))){
        const internal=this.context!.applying.has(r.id+'/'+event.rowId);
        if(!internal&&event.operation==='update'&&r.mappings.some(m=>event.changedFields.includes(m.targetField)))throw new Error('Los campos administrados por una relación activa son de solo lectura; modifica el origen o pausa la relación.');
        if(!internal&&event.after&&(event.operation==='create'||event.changedFields.includes(r.linkField))){const count=this.apply(r,event.after);this.log(r,event.eventId,count);}
      }
      for(const r of rules.filter(r=>tableKey(r.source)===tableKey(endpoint))){
        if(event.operation==='update'&&!r.mappings.some(m=>event.changedFields.includes(m.sourceField)))continue;
        const target=this.table(r.target),field=target.fields.find(f=>f.name===r.linkField);if(!field)throw new Error('La estructura de una relación requiere reparación.');const rows=this.referencing(target,field,event.rowId);
        if(rows.length)this.owner(r);
        if(event.operation==='delete'&&rows.length&&r.onDelete==='restrict')throw new Error('El registro tiene relaciones dependientes; no puede eliminarse mientras esté enlazado.');
        let count=0;for(const row of rows)count+=this.apply(r,row,event.operation==='delete');this.log(r,event.eventId,count);
      }
      if(event.operation==='delete')this.cleanupLinks(endpoint,event.rowId);
    });
  }
  private cleanupLinks(endpoint:{baseId:string;table:string},id:string){
    const rows=this.db.all<{base_id:string;table_slug:string;name:string;options_json:string}>("SELECT base_id,table_slug,name,options_json FROM _mcp_fields WHERE type='link'");
    for(const raw of rows){const options=JSON.parse(raw.options_json);if(options.targetTable!==endpoint.table||(options.targetBaseId??raw.base_id)!==endpoint.baseId)continue;
      const table=this.table({baseId:raw.base_id,table:raw.table_slug}),field=table.fields.find(f=>f.name===raw.name)!;
      for(const row of this.referencing(table,field,id)){
        const policy=options.onDelete??(raw.base_id===endpoint.baseId?'clear':'restrict');if(policy==='restrict'||field.required)throw new Error('El registro sigue referenciado por un enlace con borrado restringido.');
        this.countWrite();const deleted=this.store.getDeletingIds(this.table(endpoint).physicalTable);
        const value=field.options.multiple?JSON.stringify(this.ids(row[field.name],true).filter(x=>x!==id&&!deleted.has(x))):null;
        this.store.updateRecords(table.physicalTable,{id:String(row.id),idColumn:'id',data:{[field.name]:value}});
      }
    }
  }
}
